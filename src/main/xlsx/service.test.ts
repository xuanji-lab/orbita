/**
 * xlsx 解析 / 写回线程（service.ts）的账：
 *   - 同一文件（realpath 归一）的读写严格串行（两次并发写不会同时在途）；
 *   - 不同文件各有线程、可并行，一个文件慢 / 超时 / 崩溃 / OOM 不牵连别的文件；
 *   - 超时 / 崩溃只拒这份文件在途与排队的请求、丢弃并重建它的线程、清掉它的
 *     `.<basename>.<12 位小写 hex>.orbita-tmp`（不碰兄弟文件的临时文件）；
 *   - 旧线程迟到的 exit 不能牵连新线程的在途请求；内存上限传给 Worker；
 *   - 完全空闲一段时间后回收线程并从 files map 摘除，新请求照常重建。
 *
 * `node:worker_threads` 整个换成假线程：这里要验的是「谁给谁结账」的时序，不是真解析
 * （真解析在 read.test.ts / edit.test.ts 里对着真文件跑）。假线程是 EventEmitter：
 * 测试自己 emit `error` / `exit` / `message`，时序完全可控。
 */
import { describe, test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// service.ts 用 __dirname 定位打包产物；测试以 ESM 加载它时没有这个绑定，
// 而自由变量会落到 globalThis 上——生产里主进程 bundle 是 CJS，__dirname 本来就有。
(globalThis as unknown as { __dirname: string }).__dirname = HERE;

class FakeWorker extends EventEmitter {
  static created: FakeWorker[] = [];
  readonly workerPath: string;
  readonly sent: { id: number; kind: string; path: string }[] = [];
  readonly options: unknown;
  terminated = false;
  terminateCalls = 0;
  /** 可控的 terminate：测试挂起它来验证「清理不早于 terminate」 */
  terminateGate: Promise<void> | null = null;
  terminateError: Error | null = null;

  constructor(path: string, options?: unknown) {
    super();
    this.workerPath = path;
    this.options = options;
    FakeWorker.created.push(this);
  }

  postMessage(message: { id: number; kind: string; path: string }): void {
    this.sent.push(message);
  }

  async terminate(): Promise<number> {
    this.terminateCalls += 1;
    if (this.terminateGate !== null) await this.terminateGate;
    this.terminated = true;
    if (this.terminateError !== null) throw this.terminateError;
    return 0;
  }
}

mock.module("node:worker_threads", { namedExports: { Worker: FakeWorker } });
const service = await import("./service.ts");

/** 等一个 tick，让 promise 的 then/catch 与 realpath 都跑过 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

let caseId = 0;
/** 每个用例独立的文件路径，避免共享模块里的 per-file 状态互相影响 */
const freshPath = (name: string): string => `/tmp/xlsx-svc-${process.pid}-${caseId++}-${name}.xlsx`;

const workersSince = (base: number): FakeWorker[] => FakeWorker.created.slice(base);
/** realpath 在 Windows 上对不存在路径要几十毫秒，等线程真的起来再断言 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const workerFor = async (path: string, base: number): Promise<FakeWorker> => {
  for (let waited = 0; waited < 1000; waited += 5) {
    const found = workersSince(base).find((worker) => worker.sent.some((message) => message.path === path));
    if (found !== undefined) return found;
    await sleep(5);
  }
  throw new Error(`没有为 ${path} 创建线程`);
};
const lastRequestId = (worker: FakeWorker): number => {
  const message = worker.sent.at(-1);
  assert.ok(message !== undefined, "没有发出请求");
  return message.id;
};

const preview = { kind: "unreadable", reason: "corrupt", detail: "x", size: 1, modifiedAt: 0 } as const;
const writeResult = { kind: "ok", cells: 1, size: 9, modifiedAt: 8 } as const;

describe("readXlsxInWorker / writeXlsxInWorker（按文件隔离）", () => {
  test("回执按 id 对号：resolve 预览结果；Worker 带堆上限", async () => {
    const base = FakeWorker.created.length;
    const file = freshPath("reply");
    const promise = service.readXlsxInWorker(file, 0);
    await flush();
    const worker = await workerFor(file, base);
    assert.deepEqual(worker.options, {
      resourceLimits: { maxOldGenerationSizeMb: service.XLSX_WORKER_HEAP_MB },
    });
    worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
    assert.deepEqual(await promise, preview);
  });

  test("同一文件的并发读写严格串行：第二条回执前不会发给线程", async () => {
    const base = FakeWorker.created.length;
    const file = freshPath("serial");
    const first = service.writeXlsxInWorker(file, [{ sheet: "S", row: 1, col: 1, value: 1 }]);
    const second = service.readXlsxInWorker(file, 0);
    const third = service.writeXlsxInWorker(file, [{ sheet: "S", row: 2, col: 1, value: 2 }]);
    await flush();
    const workers = workersSince(base).filter((worker) => worker.sent.some((m) => m.path === file));
    assert.equal(workers.length, 1, "同一文件只有一条线程");
    const worker = workers[0] as FakeWorker;
    assert.equal(worker.sent.length, 1, "前一条没回执，后两条必须排队");
    assert.equal(worker.sent[0]?.kind, "edit");

    worker.emit("message", { id: lastRequestId(worker), ok: true, result: writeResult });
    assert.deepEqual(await first, writeResult);
    await flush();
    assert.equal(worker.sent.length, 2, "第一条完成才发第二条");
    assert.equal(worker.sent[1]?.kind, "read");
    worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
    assert.deepEqual(await second, preview);
    await flush();
    assert.equal(worker.sent.length, 3);
    worker.emit("message", { id: lastRequestId(worker), ok: true, result: writeResult });
    assert.deepEqual(await third, writeResult);
  });

  test("同一 realpath 的不同写法（子目录 ..）共用同一条队列", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-real-"));
    try {
      await mkdir(join(dir, "sub"));
      const file = join(dir, "book.xlsx");
      const alias = join(dir, "sub", "..", "book.xlsx");
      const base = FakeWorker.created.length;
      const first = service.readXlsxInWorker(file, 0);
      const second = service.readXlsxInWorker(alias, 0);
      const worker = await workerFor(file, base);
      const workers = workersSince(base);
      assert.equal(workers.length, 1, "realpath 相同只起一条线程");
      assert.equal(worker.sent.length, 1, "同一 realpath 的第二条请求排队");
      worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
      await first;
      await flush();
      assert.equal(worker.sent.length, 2);
      worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
      await second;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("不同文件可并行：各自线程，互不等待", async () => {
    const base = FakeWorker.created.length;
    const fileA = freshPath("parallel-a");
    const fileB = freshPath("parallel-b");
    const a = service.readXlsxInWorker(fileA, 0);
    const b = service.readXlsxInWorker(fileB, 0);
    await flush();
    const workerA = await workerFor(fileA, base);
    const workerB = await workerFor(fileB, base);
    assert.notEqual(workerA, workerB, "不同文件各用各的线程");
    assert.equal(workerA.sent.length, 1);
    assert.equal(workerB.sent.length, 1, "慢文件不阻塞无关文件");
    workerA.emit("message", { id: lastRequestId(workerA), ok: true, preview });
    assert.deepEqual(await a, preview);
    let bSettled = false;
    void b.then(() => (bSettled = true), () => (bSettled = true));
    await flush();
    assert.equal(bSettled, false, "A 的回执不影响 B 的在途请求");
    workerB.emit("message", { id: lastRequestId(workerB), ok: true, preview });
    assert.deepEqual(await b, preview);
  });

  test("超时只拒该文件（在途 + 排队）、丢弃其线程并重建，其它文件继续完成；清掉该文件的 .orbita-tmp", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-tmp-"));
    try {
      const fileA = join(dir, "a.xlsx");
      const fileB = join(dir, "b.xlsx");
      await writeFile(fileA, "ORIGINAL-A");
      await writeFile(fileB, "ORIGINAL-B");
      const staleA = join(dir, ".a.xlsx.0f1e2d3c4b5a.orbita-tmp");
      const keepB = join(dir, ".b.xlsx.a1b2c3d4e5f6.orbita-tmp");
      const unrelated = join(dir, ".a.xlsx.not-tmp");
      await writeFile(staleA, "bad");
      await writeFile(keepB, "b-tmp");
      await writeFile(unrelated, "keep");

      const base = FakeWorker.created.length;
      const slow = service.readXlsxInWorker(fileA, 0, 20);
      const queuedA = service.readXlsxInWorker(fileA, 0, 20);
      const other = service.readXlsxInWorker(fileB, 0);
      await flush();
      const workerA = await workerFor(fileA, base);
      const workerB = await workerFor(fileB, base);
      assert.equal(workerA.sent.length, 1, "A 的第二条请求先排队");

      await assert.rejects(slow, /解析超时/);
      await assert.rejects(queuedA, /xlsx worker timed out/);
      assert.equal(workerA.terminated, true, "超时线程被丢弃");
      assert.equal(workerB.terminated, false, "超时不影响其它文件的线程");

      const names = await readdir(dir);
      assert.equal(names.includes(".a.xlsx.0f1e2d3c4b5a.orbita-tmp"), false, "该文件的临时文件被清理");
      assert.equal(names.includes(".b.xlsx.a1b2c3d4e5f6.orbita-tmp"), true, "不删别的文件的临时文件");
      assert.equal(names.includes(".a.xlsx.not-tmp"), true, "只删精确的 orbita-tmp 模式");
      assert.equal(await readFile(fileA, "utf8"), "ORIGINAL-A", "原文件不被坏产物覆盖");

      // 其它文件的在途请求照常完成
      workerB.emit("message", { id: lastRequestId(workerB), ok: true, preview });
      assert.deepEqual(await other, preview);

      // 下一次对 A 的请求重建新线程
      const again = service.readXlsxInWorker(fileA, 0);
      await flush();
      const rebuilt = await workerFor(fileA, base + 2);
      assert.notEqual(rebuilt, workerA);
      rebuilt.emit("message", { id: lastRequestId(rebuilt), ok: true, preview });
      assert.deepEqual(await again, preview);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("worker error 只结该文件的账并重建：旧线程迟到的 exit 不牵连新线程", async () => {
    const base = FakeWorker.created.length;
    const fileA = freshPath("crash-a");
    const fileB = freshPath("crash-b");
    const doomed = service.readXlsxInWorker(fileA, 0);
    const queuedA = service.readXlsxInWorker(fileA, 0);
    const other = service.readXlsxInWorker(fileB, 0);
    const failures: string[] = [];
    doomed.catch((cause: Error) => failures.push(cause.message));
    queuedA.catch((cause: Error) => failures.push(cause.message));
    await flush();
    const oldWorker = await workerFor(fileA, base);
    const workerB = await workerFor(fileB, base);

    oldWorker.emit("error", new Error("heap out of memory"));
    // failFile 先 await terminate（+ 清临时文件）再 reject，一个 tick 不够：等两笔都结算
    await Promise.allSettled([doomed, queuedA]);
    assert.equal(failures.length, 2, "崩溃线程上的在途与排队请求都要被拒");
    assert.ok(failures.every((message) => /xlsx worker failed: heap out of memory/.test(message)));
    assert.equal(workerB.terminated, false, "别的文件线程不受影响");

    // 别的文件在途请求继续完成
    workerB.emit("message", { id: lastRequestId(workerB), ok: true, preview });
    assert.deepEqual(await other, preview);

    // 新线程接住下一条请求
    const fresh = service.readXlsxInWorker(fileA, 0);
    await flush();
    const newWorker = await workerFor(fileA, base + 2);
    assert.notEqual(newWorker, oldWorker);
    // 旧线程的 exit 晚到：不能把新线程的请求结掉
    oldWorker.emit("exit", 1);
    await flush();
    let settled = false;
    void fresh.then(
      () => (settled = true),
      () => (settled = true),
    );
    await flush();
    assert.equal(settled, false, "新线程的请求不该被旧线程的 exit 结算");
    newWorker.emit("message", { id: lastRequestId(newWorker), ok: true, preview });
    assert.deepEqual(await fresh, preview);
  });

  test("worker exit 只影响该文件：其它文件继续；该文件下一次重建", async () => {
    const base = FakeWorker.created.length;
    const fileA = freshPath("exit-a");
    const fileB = freshPath("exit-b");
    const doomed = service.writeXlsxInWorker(fileA, [{ sheet: "S", row: 1, col: 1, value: 1 }]);
    const other = service.readXlsxInWorker(fileB, 0);
    await flush();
    const workerA = await workerFor(fileA, base);
    const workerB = await workerFor(fileB, base);
    workerA.emit("exit", 134);
    await assert.rejects(doomed, /xlsx worker exited \(134\)/);
    let bSettled = false;
    void other.then(() => (bSettled = true), () => (bSettled = true));
    await flush();
    assert.equal(bSettled, false);
    workerB.emit("message", { id: lastRequestId(workerB), ok: true, preview });
    assert.deepEqual(await other, preview);

    const next = service.readXlsxInWorker(fileA, 0);
    await flush();
    const replacement = await workerFor(fileA, base + 2);
    assert.notEqual(replacement, workerA);
    replacement.emit("message", { id: lastRequestId(replacement), ok: true, preview });
    assert.deepEqual(await next, preview);
  });

  test("failFile 先等 terminate 完成再清临时文件，再 reject 在途与排队请求", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-term-"));
    try {
      const file = join(dir, "book.xlsx");
      await writeFile(file, "ORIGINAL");
      const stale = join(dir, ".book.xlsx.ba9876543210.orbita-tmp");
      await writeFile(stale, "tmp");
      const base = FakeWorker.created.length;
      const active = service.readXlsxInWorker(file, 0);
      const queued = service.readXlsxInWorker(file, 0);
      let activeSettled = false;
      let queuedSettled = false;
      void active.then(
        () => (activeSettled = true),
        () => (activeSettled = true),
      );
      void queued.then(
        () => (queuedSettled = true),
        () => (queuedSettled = true),
      );
      await flush();
      const worker = await workerFor(file, base);
      let release: () => void = () => undefined;
      worker.terminateGate = new Promise<void>((resolve) => {
        release = resolve;
      });

      worker.emit("error", new Error("boom"));
      await flush();
      assert.equal(worker.terminateCalls, 1, "failFile 启动了 terminate");
      assert.equal(worker.terminated, false, "terminate 还挂着");
      assert.equal((await readdir(dir)).includes(".book.xlsx.ba9876543210.orbita-tmp"), true, "terminate 没完成前不能先清临时文件");
      assert.equal(activeSettled, false, "清理之前不能 reject 在途请求");
      assert.equal(queuedSettled, false, "清理之前不能 reject 排队请求");

      release();
      await assert.rejects(active, /xlsx worker failed: boom/);
      await assert.rejects(queued, /xlsx worker failed: boom/);
      assert.equal(worker.terminated, true);
      assert.equal((await readdir(dir)).includes(".book.xlsx.ba9876543210.orbita-tmp"), false, "terminate 完成后清掉临时文件");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("terminate 失败（reject）也继续清临时文件并 reject 请求", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-term-fail-"));
    try {
      const file = join(dir, "book.xlsx");
      await writeFile(file, "ORIGINAL");
      const stale = join(dir, ".book.xlsx.c0ffee123456.orbita-tmp");
      await writeFile(stale, "tmp");
      const base = FakeWorker.created.length;
      const active = service.readXlsxInWorker(file, 0);
      const queued = service.readXlsxInWorker(file, 0);
      await flush();
      const worker = await workerFor(file, base);
      worker.terminateError = new Error("terminate failed");

      worker.emit("error", new Error("boom"));
      await assert.rejects(active, /xlsx worker failed: boom/);
      await assert.rejects(queued, /xlsx worker failed: boom/);
      assert.equal((await readdir(dir)).includes(".book.xlsx.c0ffee123456.orbita-tmp"), false, "terminate 失败也要清临时文件");

      // 清理结账后下一次请求仍能用新线程继续
      const next = service.readXlsxInWorker(file, 0);
      await flush();
      const rebuilt = await workerFor(file, base + 1);
      assert.notEqual(rebuilt, worker);
      rebuilt.emit("message", { id: lastRequestId(rebuilt), ok: true, preview });
      assert.deepEqual(await next, preview);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("worker 回执 ok:false：reject 带原因", async () => {
    const base = FakeWorker.created.length;
    const file = freshPath("bad");
    const promise = service.readXlsxInWorker(file, 0);
    await flush();
    const worker = await workerFor(file, base);
    worker.emit("message", { id: lastRequestId(worker), ok: false, error: "坏了" });
    await assert.rejects(promise, /坏了/);
  });

  test("写请求 kind=edit 带 expected；回执对不上（给了读的回执）→ reject", async () => {
    const base = FakeWorker.created.length;
    const file = freshPath("write");
    const promise = service.writeXlsxInWorker(
      file,
      [{ sheet: "Sheet1", row: 2, col: 2, value: 42, before: "5" }],
      { mtimeMs: 1, size: 2 },
    );
    await flush();
    const worker = await workerFor(file, base);
    const message = worker.sent.at(-1);
    assert.equal(message?.kind, "edit");
    assert.deepEqual((message as unknown as { expected?: unknown }).expected, { mtimeMs: 1, size: 2 });
    worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
    await assert.rejects(promise, /对不上/);

    const file2 = freshPath("write-ok");
    const okay = service.writeXlsxInWorker(file2, [{ sheet: "S", row: 1, col: 1, value: 1 }]);
    await flush();
    const w2 = await workerFor(file2, base);
    w2.emit("message", { id: lastRequestId(w2), ok: true, result: writeResult });
    assert.deepEqual(await okay, writeResult);
  });

  test("完全空闲 idleMs 后回收线程并从 map 摘除：新请求重建可用，旧线程迟到的 exit / message 不干扰", async () => {
    const previous = service.setXlsxIdleMsForTest(20);
    const base = FakeWorker.created.length;
    const file = freshPath("idle");
    try {
      const first = service.readXlsxInWorker(file, 0);
      await flush();
      const worker = await workerFor(file, base);
      worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
      assert.deepEqual(await first, preview);
      assert.equal(worker.terminated, false, "刚用完还不该回收");

      await sleep(80);
      assert.equal(worker.terminated, true, "空闲超过 idleMs 后线程被 terminate");

      // 回收后新请求重建新线程与新 state
      const again = service.readXlsxInWorker(file, 0);
      await flush();
      const rebuilt = await workerFor(file, base + 1);
      assert.notEqual(rebuilt, worker, "新请求拿到新线程");

      // 旧线程迟到的 exit / message：不能结新线程的账
      worker.emit("exit", 0);
      worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
      await flush();
      let settled = false;
      void again.then(
        () => (settled = true),
        () => (settled = true),
      );
      await flush();
      assert.equal(settled, false, "旧线程迟到的事件不影响新请求");
      assert.equal(rebuilt.terminated, false, "新线程没被回收误杀");

      rebuilt.emit("message", { id: lastRequestId(rebuilt), ok: true, preview });
      assert.deepEqual(await again, preview);
    } finally {
      service.setXlsxIdleMsForTest(previous);
    }
  });

  test("空闲回收不杀在途 / 排队请求：两笔都完成后才回收", async () => {
    const previous = service.setXlsxIdleMsForTest(20);
    const base = FakeWorker.created.length;
    const file = freshPath("idle-busy");
    try {
      const active = service.readXlsxInWorker(file, 0);
      const queued = service.readXlsxInWorker(file, 0);
      await flush();
      const worker = await workerFor(file, base);

      await sleep(80);
      assert.equal(worker.terminated, false, "有在途 / 排队请求时不回收");
      assert.equal(worker.sent.length, 1, "排队请求不被提前发出");

      worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
      assert.deepEqual(await active, preview);
      await flush();
      await sleep(80);
      assert.equal(worker.terminated, false, "第二条还在途，仍不回收");

      worker.emit("message", { id: lastRequestId(worker), ok: true, preview });
      assert.deepEqual(await queued, preview);
      await sleep(80);
      assert.equal(worker.terminated, true, "全部完成后才回收");
    } finally {
      service.setXlsxIdleMsForTest(previous);
    }
  });

  test("通过 failFile 清理期间不空闲回收：清理完了用新线程接住后到的请求，之后照常回收", async () => {
    const previous = service.setXlsxIdleMsForTest(15);
    const dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-idle-clean-"));
    try {
      const file = join(dir, "book.xlsx");
      await writeFile(file, "ORIGINAL");
      const base = FakeWorker.created.length;
      const doomed = service.readXlsxInWorker(file, 0);
      await flush();
      const worker = await workerFor(file, base);
      let release: () => void = () => undefined;
      worker.terminateGate = new Promise<void>((resolve) => {
        release = resolve;
      });

      worker.emit("error", new Error("boom"));
      await flush();
      // 清理（terminate）还挂着的期间到来：必须留在队列里，不被空闲回收或失败清理误杀
      const survived = service.readXlsxInWorker(file, 0);
      await sleep(60);
      assert.equal(workersSince(base).length, 1, "清理期间既不重建也不另起线程");
      let survivedSettled = false;
      void survived.then(
        () => (survivedSettled = true),
        () => (survivedSettled = true),
      );
      await flush();
      assert.equal(survivedSettled, false, "后到的请求不该被失败清理拒掉");

      release();
      await assert.rejects(doomed, /xlsx worker failed: boom/);
      assert.equal(worker.terminated, true);
      await flush();
      const rebuilt = await workerFor(file, base + 1);
      assert.notEqual(rebuilt, worker, "清理完成后为新请求建线程");
      assert.equal(rebuilt.terminated, false, "空闲回收不能误杀刚建的线程");

      rebuilt.emit("message", { id: lastRequestId(rebuilt), ok: true, preview });
      assert.deepEqual(await survived, preview);

      await sleep(60);
      assert.equal(rebuilt.terminated, true, "新线程空闲后同样回收，不留悬空计时器");
    } finally {
      service.setXlsxIdleMsForTest(previous);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("临时文件清理只认自己的 12 位小写 hex：兄弟文件与不合规名字都保留", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-tmp-scope-"));
    try {
      const book = join(dir, "book.xlsx");
      await writeFile(book, "ORIGINAL");
      const own = [
        ".book.xlsx.0123456789ab.orbita-tmp",
        ".book.xlsx.ffffffffffff.orbita-tmp",
      ];
      const keep = [
        // 兄弟文件 book.xlsx.child.xlsx 自己的临时文件（前缀相同，必须保留）
        ".book.xlsx.child.xlsx.fedcba987654.orbita-tmp",
        // 位数不对 / 大写 / 尾巴不完全是 orbita-tmp：都不是本实现写出来的名字
        ".book.xlsx.abc123.orbita-tmp",
        ".book.xlsx.ABCDEF123456.orbita-tmp",
        ".book.xlsx.0123456789ab.orbita-tmp.bak",
      ];
      for (const name of [...own, ...keep]) await writeFile(join(dir, name), "tmp");

      const base = FakeWorker.created.length;
      const doomed = service.readXlsxInWorker(book, 0);
      await flush();
      const worker = await workerFor(book, base);
      worker.emit("error", new Error("boom"));
      await assert.rejects(doomed, /boom/);

      const names = await readdir(dir);
      for (const name of own) assert.equal(names.includes(name), false, `${name} 应被清理`);
      for (const name of keep) assert.equal(names.includes(name), true, `${name} 不应被清理`);
      assert.equal(await readFile(book, "utf8"), "ORIGINAL");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("basename 带正则元字符时按字面量匹配：+ / 点不会被当成通配", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-tmp-meta-"));
    try {
      const book = join(dir, "a+b.v2.xlsx");
      await writeFile(book, "ORIGINAL");
      const own = ".a+b.v2.xlsx.0011223344ff.orbita-tmp";
      // `+` 若被当正则量词会匹配到 aab...；点若被当任意字符会匹配到 a+bXv2
      const keep = [".aa+b.v2.xlsx.fedcba987654.orbita-tmp", ".a+bXv2.xlsx.fedcba987654.orbita-tmp"];
      for (const name of [own, ...keep]) await writeFile(join(dir, name), "tmp");

      const base = FakeWorker.created.length;
      const doomed = service.readXlsxInWorker(book, 0);
      await flush();
      const worker = await workerFor(book, base);
      worker.emit("error", new Error("boom"));
      await assert.rejects(doomed, /boom/);

      const names = await readdir(dir);
      assert.equal(names.includes(own), false, "自己的临时文件被清理");
      for (const name of keep) assert.equal(names.includes(name), true, `${name} 不应被清理`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
