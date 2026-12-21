/**
 * xlsx 解析 / 写回线程的持有者（`fs:read-xlsx` / `fs:write-xlsx` 都只经过它，不直接碰文件）。
 *
 * **每份文件（realpath 归一后）一条常驻线程 + 一条文件内串行队列**：
 *   - 同一份文件的读与写都在同一条队列里排队、发给同一条线程——ExcelJS 与 JSZip 的
 *     解析 / 打包都是 CPU 活，同一份文件两次保存并发就会「两次 ok 只落最后一笔」。
 *   - 不同文件各用各的线程，慢文件 / 崩溃文件不阻塞无关文件（以前是一条全局线程，
 *     任一超时就 discard + failPending 把所有文件的在途请求一起拒掉）。
 *   - 线程死了（OOM、打包漏了 worker 文件）只结**这份文件**的账（在途 + 已排队的），
 *     并清掉这份文件遗留的 `.<basename>.<12 位小写 hex>.orbita-tmp`；下一次请求重建线程。
 *   - **空闲回收**：这份文件无在途 / 无排队 / 无清理并持续空闲 `XLSX_WORKER_IDLE_MS` 后，
 *     把它的线程 terminate 掉并从 map 摘除（12 份文件就是 12 条线程、+300 MB，不能永远挂着）。
 *     新请求取消回收并照常建线程；回收后迟到的 exit / message 不影响新状态。
 *   - **旧线程的迟到 exit / error / message 不影响新线程**：事件处理器先核对
 *     `state.worker === created`，失败时也把 `state.worker` 置空、换新 state 前先让位。
 *   - 有内存上限与总超时：50 MB 限的是压缩后大小，病态工作簿解压后可以吃掉几个 GB。
 *
 * 线程入口是打包产物 `out/main/xlsx-worker.js`（与本文件同目录），不是 `worker.ts`
 * 源码：dev 与打包后都是「主进程 bundle 的邻居」。
 */
import { realpathSync } from "node:fs";
import { readdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import type { XlsxCellEdit, XlsxFingerprint, XlsxPreview, XlsxWriteResult } from "../../shared/xlsx.ts";

/** worker 的一条请求：读一份工作簿，或把一批单元格改动写回去 */
export type XlsxWorkerRequest =
  | { id: number; kind: "read"; path: string; sheet: number }
  | { id: number; kind: "edit"; path: string; edits: XlsxCellEdit[]; expected?: XlsxFingerprint };

/** worker 的回执：成功带预览结果（读）或写回结论（写），失败带一句可读原因 */
export type XlsxWorkerReply =
  | { id: number; ok: true; preview: XlsxPreview }
  | { id: number; ok: true; result: XlsxWriteResult }
  | { id: number; ok: false; error: string };

type SuccessReply = Extract<XlsxWorkerReply, { ok: true }>;

/** 文件内排队的一条请求（还没发给线程） */
interface QueuedJob {
  build: (id: number) => XlsxWorkerRequest;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  pick: (reply: SuccessReply) => unknown;
  timeoutMs: number;
  label: string;
}

/** 已发给线程、等回执的一条请求 */
interface PendingRequest {
  id: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  pick: (reply: SuccessReply) => unknown;
}

interface FileState {
  /** 归一后的真实路径（清临时文件用） */
  path: string;
  worker: Worker | null;
  active: PendingRequest | null;
  queue: QueuedJob[];
  /** 失败清理临时文件期间：新入队的请求等它清完再起新线程，避免误删新请求的临时文件 */
  cleaning: Promise<void> | null;
  /** 空闲回收计时器（见 scheduleIdle）；有请求进来就取消 */
  idle: ReturnType<typeof setTimeout> | null;
}

/**
 * 一次解析的总时限。本机 20000×60、8 MB 的工作簿实测 2.2–2.3 s；60 s 是给病态文件
 * 留的余量——到点就丢线程，不让「这个功能到重启都不可用」。
 */
export const XLSX_PARSE_TIMEOUT_MS = 60_000;

/** 解析线程的堆上限（MB）：正常工作簿远用不到；撞上就是病态文件，丢掉重建 */
export const XLSX_WORKER_HEAP_MB = 1024;

/**
 * 线程空闲多久后回收。12 份文件 = 12 条线程 + ~300 MB RSS，而这些线程只在文件被
 * 重新读取 / 保存时才用得上；30 s 足够盖住「连着翻几张表、连着改几个格」的间隔。
 */
export const XLSX_WORKER_IDLE_MS = 30_000;

let idleMs = XLSX_WORKER_IDLE_MS;

/** 只为测试注入更短的空闲阈值（生产走常量）；返回旧值便于恢复 */
export function setXlsxIdleMsForTest(ms: number): number {
  const previous = idleMs;
  idleMs = ms;
  return previous;
}

let nextId = 1;
const files = new Map<string, FileState>();

const failMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * 队列键：realpath 归一（同一文件的软链接 / `..` / 不同大小写都落到同一条队列）。
 * **同步**算键：键必须在入队前就有，否则同一文件的两次调用会按 realpath 的完成顺序
 * 入队（两次保存可能调换顺序）。realpath 失败（文件刚被删等）保守回退到 resolve 后的
 * 原路径；Windows 路径大小写不敏感，键上统一折叠。
 */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const keyOf = (canonical: string): string =>
  process.platform === "win32" ? canonical.toLowerCase() : canonical;

/**
 * 清掉这份文件遗留的原子写临时文件（edit.ts 写的是 `.<basename>.<randomBytes(6) 的
 * 12 位小写 hex>.orbita-tmp`）。**必须精确匹配这整条模式**：只按前缀 `.<basename>.`
 * 匹配会把兄弟文件 `book.xlsx.child.xlsx` 的临时文件也当成自己的，删掉它正在写的产物。
 * basename 用字面量比较（不走正则），不需要额外转义。
 */
async function cleanupTemps(path: string): Promise<void> {
  const dir = dirname(path);
  const prefix = `.${basename(path)}.`;
  const suffix = ".orbita-tmp";
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const ownTemp = (name: string): boolean => {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
    const token = name.slice(prefix.length, name.length - suffix.length);
    return /^[0-9a-f]{12}$/.test(token);
  };
  await Promise.all(
    names.filter(ownTemp).map((name) => unlink(join(dir, name)).catch(() => undefined)),
  );
}

/** 取消空闲回收（有请求进来 / 线程已换新时） */
function cancelIdle(state: FileState): void {
  if (state.idle === null) return;
  clearTimeout(state.idle);
  state.idle = null;
}

/**
 * 空闲回收：这份文件完全空闲时起一个计时器，到点 terminate 线程并把 state 从 map
 * 摘掉。之后迟到的 exit / message 都因为 `state.worker` 已置空而被忽略（新请求拿到
 * 的是新的 FileState）。
 *
 * 只在「无在途 / 无排队 / 无清理」时布点：failFile 的清理链还在跑时不能回收，否则
 * 它会和新线程抢同一份文件；清理链结束后自己会回到 drain → 这里。
 * 没有线程可回收（刚失败、还没重建）就直接摘掉 state，下次请求重建。
 */
function scheduleIdle(key: string, state: FileState): void {
  if (state.active !== null || state.queue.length > 0 || state.cleaning !== null) return;
  if (state.idle !== null) return;
  if (state.worker === null) {
    if (files.get(key) === state) files.delete(key);
    return;
  }
  const timer = setTimeout(() => {
    state.idle = null;
    if (files.get(key) !== state) return;
    if (state.active !== null || state.queue.length > 0 || state.cleaning !== null) return;
    const worker = state.worker;
    // 先让位再终止：exit / message 处理器核对 state.worker 时已对不上，一律丢弃
    state.worker = null;
    files.delete(key);
    if (worker !== null) void worker.terminate().catch(() => undefined);
  }, idleMs);
  // 空闲回收不该撑住事件循环（Electron 主进程本来常驻，这里只为测试进程能退出）
  if (typeof timer.unref === "function") timer.unref();
  state.idle = timer;
}

function ensureWorker(key: string, state: FileState): Worker {
  if (state.worker !== null) return state.worker;
  const created = new Worker(join(__dirname, "xlsx-worker.js"), {
    resourceLimits: { maxOldGenerationSizeMb: XLSX_WORKER_HEAP_MB },
  });
  // 常驻线程 unref 掉，空闲时不撑住事件循环（有在途请求时计时器仍兜着）；
  // Electron 主进程本身常驻，不影响运行
  if (typeof created.unref === "function") created.unref();
  created.on("message", (reply: XlsxWorkerReply) => {
    // 旧线程的迟到回执：它已经不是这份文件的当前线程，丢掉
    if (state.worker !== created) return;
    const active = state.active;
    if (active === null || active.id !== reply.id) return;
    clearTimeout(active.timer);
    state.active = null;
    if (reply.ok) {
      const value = active.pick(reply);
      if (value === undefined) active.reject(new Error("xlsx worker 的回执与请求对不上（读 / 写混了）"));
      else active.resolve(value);
    } else {
      active.reject(new Error(reply.error));
    }
    drain(key, state);
  });
  // 线程死了：只有它还是这份文件的「当前线程」时才结账；失败只结这份文件的账。
  created.on("error", (cause: Error) => {
    if (state.worker !== created) return;
    failFile(key, state, created, `xlsx worker failed: ${failMessage(cause)}`);
  });
  created.on("exit", (code: number) => {
    if (state.worker !== created) return;
    failFile(key, state, created, `xlsx worker exited (${code})`);
  });
  state.worker = created;
  return created;
}

/**
 * 这份文件的当前线程不可信了（超时 / 崩溃 / 撞内存上限 / postMessage 失败）：
 * 拒掉它还在途与排着队的请求、丢弃并终止线程、清掉遗留临时文件。新到的请求留在
 * 队列里，等清理完用新线程继续。只影响这一份文件。
 *
 * 顺序固定：**先等 `terminate()` 完成，再清临时文件，最后才 reject 请求**。
 * 时间线反了会留下竞态：被丢弃的线程可能还在收尾写出 `.<basename>.*.orbita-tmp`，
 * 清理先跑就会漏掉它；terminate 失败也同样要继续清理并结账，不能把请求悬着。
 */
function failFile(key: string, state: FileState, dead: Worker, reason: string, activeError?: Error): void {
  if (state.worker !== dead) return;
  cancelIdle(state);
  state.worker = null;
  const active = state.active;
  state.active = null;
  if (active !== null) clearTimeout(active.timer);
  const queued = state.queue.splice(0);
  // 接在已有清理之后（正常路径下 cleaning 时不会有当前线程，这里只防御并发失败）：
  // 这条链最后负责清掉 cleaning 标记并启动下一条请求；前一条链看到标记已换就不先 drain
  const previous = state.cleaning ?? Promise.resolve();
  const chain: Promise<void> = previous
    .then(async () => {
      try {
        await dead.terminate();
      } catch {
        // 线程可能已经死了 / 端口已关：终止失败不拦清理与结账
      }
      await cleanupTemps(state.path);
    })
    .then(() => {
      if (active !== null) active.reject(activeError ?? new Error(reason));
      for (const job of queued) job.reject(new Error(reason));
    })
    .catch(() => undefined)
    .then(() => {
      if (state.cleaning !== chain) return;
      state.cleaning = null;
      drain(key, state);
    });
  state.cleaning = chain;
}

function drain(key: string, state: FileState): void {
  if (state.active !== null || state.cleaning !== null) return;
  const job = state.queue.shift();
  if (job === undefined) {
    scheduleIdle(key, state);
    return;
  }
  cancelIdle(state);
  const worker = ensureWorker(key, state);
  const id = nextId++;
  const pending: PendingRequest = {
    id,
    timer: setTimeout(() => {
      if (state.active !== pending) return;
      const seconds = Math.round(job.timeoutMs / 1000);
      failFile(
        key,
        state,
        worker,
        `xlsx worker timed out after ${seconds}s`,
        new Error(`${job.label}超时（${seconds} 秒），这个工作簿可能太大了`),
      );
    }, job.timeoutMs),
    resolve: job.resolve,
    reject: job.reject,
    pick: job.pick,
  };
  state.active = pending;
  try {
    worker.postMessage(job.build(id));
  } catch (cause) {
    failFile(key, state, worker, `xlsx worker failed: ${failMessage(cause)}`);
  }
}

/**
 * 在解析线程里读一份 .xlsx（调用方已过白名单并确认扩展名）。
 * `timeoutMs` 只为测试注入更短的时限（同 read.ts 的 maxRows 一类），生产走常量。
 */
export function readXlsxInWorker(
  path: string,
  sheet: number,
  timeoutMs: number = XLSX_PARSE_TIMEOUT_MS,
): Promise<XlsxPreview> {
  return post(
    path,
    (id) => ({ id, kind: "read", path, sheet }),
    (reply) => ("preview" in reply ? reply.preview : undefined),
    timeoutMs,
    "解析",
  );
}

/**
 * 在同一个线程里把一批单元格改动写回去（见 `edit.ts`）。
 *
 * 走线程而不是主进程：写回要重新打包整份 zip（50 MB 的工作簿要几秒），在主进程里就是
 * 窗口卡住；同一份文件的读与写在同一条队列里串行（同一 realpath 的两次保存不会并发
 * 落盘）；不同文件各有线程，互不阻塞。
 */
export function writeXlsxInWorker(
  path: string,
  edits: readonly XlsxCellEdit[],
  expected?: XlsxFingerprint,
  timeoutMs: number = XLSX_PARSE_TIMEOUT_MS,
): Promise<XlsxWriteResult> {
  return post(
    path,
    (id) => ({ id, kind: "edit", path, edits: [...edits], ...(expected === undefined ? {} : { expected }) }),
    (reply) => ("result" in reply ? reply.result : undefined),
    timeoutMs,
    "保存",
  );
}

function post<T>(
  path: string,
  build: (id: number) => XlsxWorkerRequest,
  pick: (reply: SuccessReply) => T | undefined,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const canonical = canonicalPath(path);
  const key = keyOf(canonical);
  let state = files.get(key);
  if (state === undefined) {
    state = { path: canonical, worker: null, active: null, queue: [], cleaning: null, idle: null };
    files.set(key, state);
  }
  const target = state;
  // 新请求取消空闲回收：赶在计时器到点前把这份文件「叫醒」
  cancelIdle(target);
  return new Promise<T>((resolve, reject) => {
    target.queue.push({
      build,
      pick: pick as (reply: SuccessReply) => unknown,
      timeoutMs,
      label,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    drain(key, target);
  });
}
