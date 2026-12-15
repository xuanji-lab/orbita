/**
 * docx 的盘上监听 —— 外部改动要在大约 2 秒内变成一条 `DocxChangedEvent`。
 *
 * 与文档面板的 `DocWatchers` 同一思路（`main/doc-panel/service.ts`）：**监听所在目录**
 * 而不是文件本身——原子写是 rename 换 inode，直接监听文件的 watcher 在 Orbita 自己
 * 第一次保存之后就聋了；再留一条定时轮询兜住网络盘 / 个别平台丢掉的 fs 事件。
 *
 * 不同的一点是**指纹必须包含内容 hash**。markdown 面板只比 `mtimeMs:size`，因为
 * 它的写入路径固定；docx 会被 Word / 同步盘 / 脚本整体替换，`mtime` 与 `size` 都可能
 * 保持原样（copy 后 utimes 还原、同尺寸模板覆盖），只比 stat 就会把「文件已经被换掉」
 * 当成「没变化」，用户接着保存就覆盖掉别人的改动。代价是每次轮询要读一遍文件；
 * **上限是 `DOCX_MAX_BYTES`（50 MB），先把 stat 比一遍，超了就只报「太大」、不读字节**——
 * 外部换成 60 MB 文件时每 1.5 秒整份读进内存，会让主进程 RSS 常年锯齿。
 *
 * 回声与去重：
 * - **自己保存**：主进程保存成功后调 `acknowledge(real, 新 hash)`，基线跟着走，fs 事件
 *   与下一轮轮询看到的都是「和基线一样」，不会报成外部改动；
 * - **ack 与在途检查的竞态**：读一 20 MB 文件要几十毫秒，这期间保存通道可能已经
 *   `acknowledge` 了。手里那份 snapshot 是 ack **之前**的世界，拿它和 ack 之后的新基线
 *   比，必然把旧内容报成外部改动（验收 harness：30/30 次自己保存后留下清不掉的假冲突）。
 *   所以每次 ack 让 `generation` +1，开读时记下代数，读回来代数变了就整份作废并重读；
 * - **重复事件**：报过一次就把基线换成新 hash，同一份内容不再报第二次；
 * - **renderer 侧**另有 `externalConflictFor` 以自己手里的 hash 再挡一次，两道都失效
 *   才会误报。
 *
 * 这个模块不 import electron（`node --test` 直接加载）；事件的发送在 `ipc.ts`。
 */
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  DOCX_MAX_BYTES,
  DOCX_WATCH_POLL_MS,
  type DocxChangedEvent,
  type DocxInvalidReason,
} from "../../shared/docx.ts";
import { isNotFound } from "../fs-errors.ts";
import { classifyDocxBytes, sha256Hex } from "./read.ts";

/** fs.watch 一次保存常带 2–3 个事件：合并成一次判定（与文档面板相同的 60 ms） */
const DEFAULT_DEBOUNCE_MS = 60;

/**
 * 读到 0 字节时等多久再读一次（见 readSnapshot）：Word / 同步盘 truncate → 写 的中间态
 * 只持续几十毫秒；250 ms 足够把「正在写」和「真的被截空」分开，总延迟仍远小于 2 秒。
 */
const DEFAULT_ZERO_BYTE_RECHECK_MS = 250;

export interface DocxWatchersOptions {
  /** 兜底轮询间隔（测试注入小值） */
  pollMs?: number;
  /** fs 事件去抖（测试注入小值） */
  debounceMs?: number;
  /** 测试注入：关掉 fs.watch，只验证「轮询 + 内容 hash」那条兜底 */
  fsWatch?: boolean;
  /** 单份文件的读取上限（默认 DOCX_MAX_BYTES）；超过就只报「太大」，不读一个字节 */
  maxBytes?: number;
  /** 测试注入：读整份字节（用它模拟大文件的慢读，复现 ack 与在途检查的竞态） */
  readBytes?: (path: string) => Promise<Buffer>;
  /** 读到 0 字节后的复检延迟（测试注入小值；默认 250 ms） */
  zeroByteRecheckMs?: number;
}

/**
 * 一次读盘的三种结论。`too-large` 是**没读字节**的那一种：大小先由 stat 判，
 * 不能把 60 MB 读进内存再丢掉。
 */
type Snapshot =
  | { kind: "missing" }
  /** 读的期间文件还在变（Word 就地写 / 同步盘边下边写）：这一份不是稳定快照，不下结论 */
  | { kind: "unstable" }
  | { kind: "too-large"; size: number; modifiedAt: number }
  | { kind: "file"; hash: string; size: number; modifiedAt: number; bytes: Buffer };

interface WatchEntry {
  real: string;
  /** 建这次监听的那次 mount；unwatch 只收自己那个 */
  watchId: string;
  close: () => void;
  acknowledge: (hash: string) => void;
}

/**
 * 读一次盘：**先 stat**。文件不在了回 missing（与「读不出来」区分开），超过上限回
 * too-large 且一个字节都不读。读之前与读完之后各 stat 一次：size / mtime 变了就是
 * 读到了半截（Word 就地写、同步盘），这一份不能当结论——半截内容的 hash 既不是旧版
 * 也不是新版，报出去会让界面挂上一条永远不会自己消失的假冲突。
 *
 * **0 字节有两种世界**：truncate 之后还没写完的中间态，和真的被人截成了空文件。前者
 * 等一个短延迟再读一次就好（`zeroByteRecheckMs`），后者必须报出来——修完 P0-5 之前
 * 它被永远当成 unstable，13 秒都没有一句提示。两次都读到 0 字节才按稳定空文件下结论，
 * 交给上层当「打不开的包」（invalid: not-docx）报 changed。
 */
async function readSnapshot(
  path: string,
  maxBytes: number,
  readBytes: (path: string) => Promise<Buffer>,
  zeroByteRecheckMs: number,
  recheckingZero = false,
): Promise<Snapshot> {
  let before;
  try {
    before = await stat(path);
  } catch (error) {
    if (isNotFound(error)) return { kind: "missing" };
    throw error;
  }
  if (before.size > maxBytes) return { kind: "too-large", size: before.size, modifiedAt: before.mtimeMs };
  let bytes: Buffer;
  try {
    bytes = await readBytes(path);
  } catch (error) {
    if (isNotFound(error)) return { kind: "missing" };
    throw error;
  }
  // stat 之后又长大了（同步盘边下边写）：按读到的字节数再判一次，别把超大内容往 zip 里送
  if (bytes.byteLength > maxBytes) {
    return { kind: "too-large", size: bytes.byteLength, modifiedAt: before.mtimeMs };
  }
  if (bytes.byteLength === 0 && !recheckingZero) {
    // 可能是 truncate → 写 的中间态：隔一小会儿再读一次，别把空文件的 hash 当外部改动报出去。
    // 复检仍是 0 字节时不再递归，走下面的 stat 比对：size / mtime 都没动就是一份稳定的空文件。
    await new Promise((resolve) => setTimeout(resolve, zeroByteRecheckMs));
    return readSnapshot(path, maxBytes, readBytes, zeroByteRecheckMs, true);
  }
  let after;
  try {
    after = await stat(path);
  } catch (error) {
    if (isNotFound(error)) return { kind: "missing" };
    throw error;
  }
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.size !== bytes.byteLength) {
    return { kind: "unstable" };
  }
  return { kind: "file", hash: sha256Hex(bytes), size: bytes.byteLength, modifiedAt: after.mtimeMs, bytes };
}

/** 这份新内容打不开的原因；能当 docx 打开就是 null。只在 hash 变了时调用（要解 zip） */
async function invalidReasonOf(bytes: Uint8Array): Promise<DocxInvalidReason | null> {
  const classified = await classifyDocxBytes(bytes);
  return "invalid" in classified ? classified.invalid : null;
}

export class DocxWatchers {
  private readonly entries = new Map<string, WatchEntry>();
  private readonly pollMs: number;
  private readonly debounceMs: number;
  private readonly useFsWatch: boolean;
  private readonly maxBytes: number;
  private readonly zeroByteRecheckMs: number;
  private readonly readBytes: (path: string) => Promise<Buffer>;

  constructor(options: DocxWatchersOptions = {}) {
    this.pollMs = options.pollMs ?? DOCX_WATCH_POLL_MS;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.useFsWatch = options.fsWatch ?? true;
    this.maxBytes = options.maxBytes ?? DOCX_MAX_BYTES;
    this.zeroByteRecheckMs = options.zeroByteRecheckMs ?? DEFAULT_ZERO_BYTE_RECHECK_MS;
    this.readBytes = options.readBytes ?? ((path) => readFile(path));
  }

  /**
   * @param key 调用方定的键（**窗口 id + watchId**）：文件被外部删掉后 realpath 就解析不出来了，
   *   所以键不能含路径；同一个 key 重复 watch 是换新的，不叠加
   * @param real 文档的 realpath（白名单在主进程已经校验过）
   * @param baselineHash renderer 打开 / 上次保存时拿到的 hash —— 第一条基线
   * @param onChange 盘上的内容与基线不同（或被删）时回调；回调里拿到的是事实
   * @param watchId 这一次监听的 id；旧 mount 的 unwatch 靠它不误拆新的
   */
  async watch(
    key: string,
    real: string,
    baselineHash: string,
    onChange: (event: DocxChangedEvent) => void,
    watchId: string,
  ): Promise<void> {
    this.unwatch(key);
    const name = basename(real);
    let baseline: string | null = baselineHash;
    let missing = false;
    /** 已经报过的「太大」大小；同一份超大内容不每 1.5 秒重报一次 */
    let tooLargeSize: number | null = null;
    let closed = false;
    let checking = false;
    let checkAgain = false;
    let timer: NodeJS.Timeout | null = null;
    /**
     * ack 代数。读盘是 async 的，而 ack 只改基线——开读时记下代数，读回来发现变过，
     * 手里这份 snapshot 就是「ack 之前的世界」，整份作废（见文件顶注释）。
     */
    let generation = 0;

    const emitMissing = (): void => {
      onChange({
        path: real,
        kind: "missing",
        hash: null,
        size: 0,
        modifiedAt: 0,
        invalid: null,
        tooLarge: null,
      });
    };

    const runCheck = async (): Promise<void> => {
      if (closed) return;
      if (checking) {
        checkAgain = true;
        return;
      }
      checking = true;
      try {
        do {
          checkAgain = false;
          const genBefore = generation;
          /** 读回之后是否已经 ack 过：是就重读（最多两次，免得与连续 ack 死循环） */
          let retries = 0;
          const stale = (): boolean => {
            if (generation === genBefore) return false;
            if (retries < 2) {
              retries += 1;
              checkAgain = true;
            }
            return true;
          };
          let snapshot: Snapshot;
          try {
            snapshot = await readSnapshot(real, this.maxBytes, this.readBytes, this.zeroByteRecheckMs);
          } catch {
            // 网络盘 / 杀软瞬时锁住：不当成结论，下一轮再看
            continue;
          }
          if (closed) return;
          if (stale()) continue;
          if (snapshot.kind === "unstable") {
            // 半截快照：不报，下一轮再看（连续写就连续跳过，写完那一轮自然会对上）
            continue;
          }
          if (snapshot.kind === "missing") {
            if (!missing) {
              missing = true;
              baseline = null;
              tooLargeSize = null;
              emitMissing();
            }
            continue;
          }
          missing = false;
          if (snapshot.kind === "too-large") {
            // 没读字节就没有 hash：基线置空，等它变小了再重新比。不是 corrupt：
            // 一个字节都没看，不能下「包坏了」的结论。
            baseline = null;
            if (tooLargeSize === null) {
              tooLargeSize = snapshot.size;
              onChange({
                path: real,
                kind: "changed",
                hash: null,
                size: snapshot.size,
                modifiedAt: snapshot.modifiedAt,
                invalid: null,
                tooLarge: snapshot.size,
              });
            }
            continue;
          }
          tooLargeSize = null;
          if (snapshot.hash === baseline) continue;
          const invalid = await invalidReasonOf(snapshot.bytes);
          if (closed) return;
          // 解 zip 也是 async 的：这期间 ack 过的话，这份结论同样不属于新基线
          if (stale()) continue;
          baseline = snapshot.hash;
          onChange({
            path: real,
            kind: "changed",
            hash: snapshot.hash,
            size: snapshot.size,
            modifiedAt: snapshot.modifiedAt,
            invalid,
            tooLarge: null,
          });
        } while (checkAgain && !closed);
      } finally {
        checking = false;
      }
    };

    const schedule = (): void => {
      if (closed || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void runCheck();
      }, this.debounceMs);
    };

    let watcher: FSWatcher | null = null;
    if (this.useFsWatch) {
      try {
        watcher = watch(dirname(real), { persistent: false }, (_event, filename) => {
          // filename 缺失（个别平台）当作「可能是它」；目录里别的文件不管
          if (filename === null || filename === undefined || filename.toString() === name) schedule();
        });
        watcher.on("error", () => undefined);
      } catch {
        // 目录监听建不起来：只靠轮询兜底
      }
    }

    const poll = setInterval(() => {
      void runCheck();
    }, this.pollMs);
    poll.unref();

    this.entries.set(key, {
      real,
      watchId,
      acknowledge: (hash: string) => {
        generation += 1;
        baseline = hash;
        missing = false;
        tooLargeSize = null;
      },
      close: () => {
        closed = true;
        if (timer !== null) clearTimeout(timer);
        clearInterval(poll);
        watcher?.close();
      },
    });
  }

  /**
   * Orbita 自己刚写成功：把基线换成新 hash。默认可按窗口限定（`senderId`）——
   * 同一个窗口里这份保存不是外部改动；另一个窗口看着同一份文档时，它确实该被通知
   * 「盘上变了」（它的编辑与 expectedHash 都已经过期）。
   */
  acknowledge(real: string, hash: string, senderId?: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.real !== real) continue;
      if (senderId !== undefined && !key.startsWith(`${senderId}:`)) continue;
      entry.acknowledge(hash);
    }
  }

  /**
   * 解除一次监听。给了 `watchId` 就只在它仍是当前那次时生效——重新打开同一份文档时，
   * 旧 mount 的 unwatch 可能比新 mount 的 watch 晚到（两条 IPC 并发），不加这个判据
   * 会把刚建好的监听拆掉，之后的外部改动再也不会报。
   */
  unwatch(key: string, watchId?: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    if (watchId !== undefined && entry.watchId !== watchId) return;
    entry.close();
    this.entries.delete(key);
  }

  /** 窗口关了就收掉这个窗口的全部监听（`<窗口 id>:`） */
  unwatchPrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.unwatch(key);
  }

  get size(): number {
    return this.entries.size;
  }
}
