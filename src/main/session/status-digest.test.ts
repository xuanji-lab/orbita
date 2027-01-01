/**
 * StatusDigestStore 的测试（src/main/session/status-digest.ts）：补算 / 增量 / 回退重算 /
 * 坏摘要文件 / 摘要比日志旧 / 空会话 / 已删会话 / 导入更新失效 / 分支播种 / 删除清理 / 批量取。
 * 对账基准：同一份日志用 SessionStore.load 出生效视图，再 foldStatusRecords 折一遍——
 * 两条路径（流式扫盘 vs 内存全量折）必须给出同一个摘要。
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, writeFile, appendFile, stat, symlink } from "node:fs/promises";
import { appendFileSync, constants as fsConstants, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatusDigestStore, type OutputDigest } from "./status-digest.ts";
import { SessionStore } from "./store.ts";
import {
  digestChildActivity,
  digestOutputs,
  digestTerminals,
  foldStatusRecords,
  type StatusDigestState,
} from "../../shared/status-digest.ts";
import type { SessionRecord } from "../../shared/session.ts";
import { missingTool, NO_SYMLINKS } from "../../shared/test-env.test-util.ts";
import { NO_FIFO, READ_FLAGS, makeFifo, releaseFifo, streamClosingFd, watchOpens, within } from "../fifo.test-util.ts";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";

/** 上传产出要的回答是一份摘要（不是 null / undefined / unknown / blank） */
const isState = (digest: OutputDigest | undefined): digest is StatusDigestState => digest !== null && digest !== undefined && digest !== "unknown" && digest !== "blank";

const ID = "a7f3c1d2-4b8e-4f21-9c3a-0d1e2f3a4b5c";
const CHILD = "b1c2d3e4-5f60-4a71-8b92-0c1d2e3f4a5b";

let seq = 0;
const rid = () => `rec-${++seq}`;

const user = (text: string, at: number): SessionRecord =>
  ({ role: "user", id: rid(), timestamp: at, content: [{ type: "text", text }] }) as unknown as SessionRecord;
const assistant = (blocks: unknown[], at: number): SessionRecord =>
  ({ role: "assistant", id: rid(), timestamp: at, content: blocks, status: "complete" }) as unknown as SessionRecord;
const toolCall = (toolCallId: string, toolName: string, input: unknown): unknown => ({ type: "toolCall", toolCallId, toolName, input });
const tool = (toolCallId: string, toolName: string, status: string, at: number, extra: Record<string, unknown> = {}): SessionRecord =>
  ({ role: "tool", id: rid(), toolCallId, toolName, input: {}, content: [], timestamp: at, status, isError: status === "error", ...extra }) as unknown as SessionRecord;
const fileTurn = (paths: string[], at: number): SessionRecord =>
  ({
    role: "file-turn",
    id: rid(),
    timestamp: at,
    changes: paths.map((path) => ({ path, before: { kind: "absent" }, after: { kind: "absent" }, added: 1, removed: 0 })),
  }) as unknown as SessionRecord;
const revert = (targetMessageId: string, at: number): SessionRecord =>
  ({ role: "revert", id: rid(), targetMessageId, restored: [], timestamp: at }) as unknown as SessionRecord;

/** 写一份日志（JSONL）+ 最小 meta（load 要它），返回日志字节数 */
async function writeLog(dir: string, id: string, records: readonly SessionRecord[]): Promise<number> {
  const text = records.map((record) => JSON.stringify(record)).join("\n") + (records.length > 0 ? "\n" : "");
  await writeFile(join(dir, `${id}.jsonl`), text, "utf8");
  await writeFile(
    join(dir, `${id}.meta.json`),
    JSON.stringify({ id, title: "", cwd: "/repo/x", providerId: "zai", modelId: "glm-5.3", createdAt: 1000 }),
    "utf8",
  );
  return Buffer.byteLength(text);
}

/** 别的日志的摘要（产出 /w/stale.md），连同给定的偏移写成旧 status.json；print 给了才带 logPrint */
async function writeStale(dir: string, offset: number, print?: string): Promise<void> {
  const state = foldStatusRecords([assistant([{ type: "text", text: "写了 /w/stale.md" }], 900), fileTurn(["/w/stale.md"], 901)]);
  assert.ok(digestOutputs(state).some((item) => JSON.stringify(item).includes("stale.md")), "旧摘要里确有旧产出");
  await writeFile(join(dir, `${ID}.status.json`), JSON.stringify({ version: 1, logOffset: offset, ...(print === undefined ? {} : { logPrint: print }), state }));
}

/** 期望摘要：SessionStore 的生效视图（回退折叠后）全量折一遍 */
async function expectedState(dir: string, id: string): Promise<StatusDigestState> {
  const store = new SessionStore(dir);
  const detail = await store.load(id);
  return foldStatusRecords(detail?.transcript ?? []);
}

/** 摘要的「内容面」深等（meta.records 不比：扫描路径把跳过解析的大行也计数，见 store 注释） */
function assertSameDigest(actual: StatusDigestState, expected: StatusDigestState, label: string): void {
  assert.deepEqual(digestOutputs(actual), digestOutputs(expected), `${label}：产物`);
  assert.deepEqual(digestChildActivity(actual), digestChildActivity(expected), `${label}：在跑什么`);
  assert.deepEqual(digestTerminals(actual), digestTerminals(expected), `${label}：终端`);
  assert.deepEqual(actual.slim, expected.slim, `${label}：slim`);
  assert.equal(actual.meta.lastId, expected.meta.lastId, `${label}：lastId`);
}

describe("StatusDigestStore", () => {
  let dir = "";
  let store: StatusDigestStore;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-digest-"));
    store = new StatusDigestStore(dir, { persistDelayMs: 5 });
  });
  afterEach(async () => {
    await store.flush();
    await rm(dir, { recursive: true, force: true });
  });

  test("旧会话首次补算：流式扫盘与内存全量折同一本摘要（含回退折叠）", async () => {
    const u1 = user("做个页面", 1000);
    const records = [
      u1,
      assistant([toolCall("c1", "write", { path: "/w/a.html" })], 1001),
      tool("c1", "write", "complete", 1002),
      assistant([{ type: "text", text: "写好了 /w/a.html" }], 1003),
      fileTurn(["/w/a.html"], 1004),
      // 回退到 u1 之前：u1 之后的全折掉，界碑留下
      revert(u1.id, 1005),
      user("换个说法", 1006),
    ];
    await writeLog(dir, ID, records);
    const map = await store.digests([ID]);
    const expected = await expectedState(dir, ID);
    assertSameDigest(map[ID]!, expected, "补算");
    // 回退生效：u1 之后的 write 产物不在摘要里
    assert.equal(digestOutputs(map[ID]!).length, 0);
  });

  test("增量：touch 之后新记录折进摘要", async () => {
    await writeLog(dir, ID, [user("第一句", 1000)]);
    await store.digests([ID]);
    const more = assistant([toolCall("c9", "bash", { command: "ls" })], 1001);
    await appendFile(join(dir, `${ID}.jsonl`), `${JSON.stringify(more)}\n`, "utf8");
    store.touch(ID);
    const map = await store.digests([ID]);
    assertSameDigest(map[ID]!, await expectedState(dir, ID), "增量");
    assert.deepEqual(digestChildActivity(map[ID]!), { toolName: "bash", input: { command: "ls" }, since: 1001 });
  });

  test("回退：追加 revert 记录后重算，摘要与生效视图一致", async () => {
    const u1 = user("第一句", 1000);
    await writeLog(dir, ID, [u1, assistant([{ type: "text", text: "回答 /w/x.md" }], 1001), fileTurn(["/w/x.md"], 1002)]);
    const before = await store.digests([ID]);
    assert.equal(digestOutputs(before[ID]!).length, 1);
    // 回退到 u1：u1 及之后全撤（界碑留下）
    await appendFile(join(dir, `${ID}.jsonl`), `${JSON.stringify(revert(u1.id, 1003))}\n`, "utf8");
    store.touch(ID);
    const after = await store.digests([ID]);
    assertSameDigest(after[ID]!, await expectedState(dir, ID), "回退");
    assert.equal(digestOutputs(after[ID]!).length, 0);
  });

  test("坏摘要文件：status.json 是垃圾 → 重算", async () => {
    await writeLog(dir, ID, [user("你好", 1000), assistant([{ type: "text", text: "你好" }], 1001)]);
    await writeFile(join(dir, `${ID}.status.json`), "not json{", "utf8");
    const map = await store.digests([ID]);
    assertSameDigest(map[ID]!, await expectedState(dir, ID), "坏文件");
  });

  test("摘要比日志旧（崩在落盘前）：重启后按 logOffset 增量补齐", async () => {
    await writeLog(dir, ID, [user("第一句", 1000)]);
    await store.digests([ID]);
    await store.flush(); // status.json 落盘（只覆盖第一句）
    // 模拟「追加落盘了但摘要没来得及折就崩了」：直接往日志里加，不 touch
    const more = assistant([toolCall("c7", "terminal_execute", { command: "bun dev" })], 1001);
    const moreResult = tool("c7", "terminal_execute", "complete", 1002, {
      input: { command: "bun dev" },
      content: [{ type: "text", text: "opened visible terminal term-9 (zsh)" }],
    });
    await appendFile(join(dir, `${ID}.jsonl`), `${JSON.stringify(more)}\n${JSON.stringify(moreResult)}\n`, "utf8");
    // 新 store（= 重启）：从 status.json 的 offset 补扫
    const reopened = new StatusDigestStore(dir, { persistDelayMs: 5 });
    const map = await reopened.digests([ID]);
    assertSameDigest(map[ID]!, await expectedState(dir, ID), "补扫");
    assert.deepEqual(digestTerminals(map[ID]!), [{ id: "term-9", command: "bun dev", since: 1002 }]);
    await reopened.flush();
  });

  test("空会话（有 meta 没日志）= 空摘要；连 meta 都没有 = null", async () => {
    await writeFile(join(dir, `${ID}.meta.json`), JSON.stringify({ id: ID, title: "新会话" }), "utf8");
    const map = await store.digests([ID, CHILD]);
    assert.notEqual(map[ID], null);
    assert.equal(map[ID]!.meta.records, 0);
    assert.equal(map[ID]!.meta.lastId, null);
    assert.equal(map[CHILD], null);
  });

  test("导入更新（日志整份替换）：invalidate 后重算", async () => {
    await writeLog(dir, ID, [user("旧内容", 1000), assistant([{ type: "text", text: "旧回答 /w/old.md" }], 1001), fileTurn(["/w/old.md"], 1002)]);
    const before = await store.digests([ID]);
    assert.equal(digestOutputs(before[ID]!).length, 1);
    await writeLog(dir, ID, [user("新内容", 2000)]);
    store.invalidate(ID);
    const after = await store.digests([ID]);
    assertSameDigest(after[ID]!, await expectedState(dir, ID), "替换");
    assert.equal(digestOutputs(after[ID]!).length, 0);
  });

  test("分支播种：seed 的摘要与全量折一致，之后的增量从播种偏移接着走", async () => {
    const prefix = [user("前缀", 1000), assistant([{ type: "text", text: "前缀回答" }], 1001)];
    const bytes = await writeLog(dir, ID, prefix);
    store.seed(ID, prefix, bytes);
    const seeded = await store.digests([ID]);
    assertSameDigest(seeded[ID]!, await expectedState(dir, ID), "播种");
    // 播种后继续写：增量补扫从播种偏移接着走
    const more = assistant([toolCall("c3", "read", { path: "/a" })], 1002);
    await appendFile(join(dir, `${ID}.jsonl`), `${JSON.stringify(more)}\n`, "utf8");
    store.touch(ID);
    const after = await store.digests([ID]);
    assertSameDigest(after[ID]!, await expectedState(dir, ID), "播种后增量");
  });

  test("删除：status.json 一并删掉", async () => {
    await writeLog(dir, ID, [user("你好", 1000)]);
    await store.digests([ID]);
    await store.flush();
    await stat(join(dir, `${ID}.status.json`)); // 在
    await store.remove(ID);
    await assert.rejects(stat(join(dir, `${ID}.status.json`)));
  });

  test("批量取：主会话与子会话一次取回；status.json 节流落盘", async () => {
    await writeLog(dir, ID, [user("母", 1000)]);
    await writeLog(dir, CHILD, [user("子", 1000), assistant([toolCall("c1", "bash", { command: "sleep 1" })], 1001)]);
    const map = await store.digests([ID, CHILD]);
    assertSameDigest(map[ID]!, await expectedState(dir, ID), "母");
    assertSameDigest(map[CHILD]!, await expectedState(dir, CHILD), "子");
    assert.deepEqual(digestChildActivity(map[CHILD]!), { toolName: "bash", input: { command: "sleep 1" }, since: 1001 });
    const persisted = join(dir, `${CHILD}.status.json`);
    const until = Date.now() + 5000;
    while (!(await stat(persisted).then(() => true, () => false))) {
      assert.ok(Date.now() < until, "节流的定时器到了之后 status.json 在盘上");
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const onDisk = JSON.parse(await readFile(persisted, "utf8")) as { state: StatusDigestState };
    assertSameDigest(onDisk.state, await expectedState(dir, CHILD), "落盘");
  });
});

describe("StatusDigestStore：读不出来的那一次不记下，之后每一次都还是不知道，直到读得出来", () => {
  const fsc = createRequire(import.meta.url)("node:fs") as typeof Fs;
  const realCreateReadStream = fsc.createReadStream;
  /** 日志路径 → 读它时报的错；afterBytes = 先照实给出这么多字节再报（读到一半坏了） */
  const failing = new Map<string, { error: () => Error; afterBytes?: number }>();
  const reads = new Map<string, number>();
  const ioError = (code: string, path: string): Error => Object.assign(new Error(`${code}: resource busy or locked, read '${path}'`), { code, syscall: "read", path });
  const breakRead = (path: string, how: { error: () => Error; afterBytes?: number }): void => {
    failing.set(path, how);
    fsc.createReadStream = ((path: Parameters<typeof realCreateReadStream>[0], options?: Parameters<typeof realCreateReadStream>[1]) => {
      const key = String(path);
      reads.set(key, (reads.get(key) ?? 0) + 1);
      const fault = failing.get(key);
      if (fault === undefined) return realCreateReadStream(path, options);
      const start = typeof options === "object" && typeof options.start === "number" ? options.start : 0;
      const head = fault.afterBytes === undefined ? Buffer.alloc(0) : readFileSync(key).subarray(start, start + fault.afterBytes);
      let given = head.length === 0;
      return streamClosingFd(options, {
        read() {
          if (!given) {
            given = true;
            this.push(head);
            return;
          }
          this.destroy(fault.error());
        },
      });
    }) as typeof realCreateReadStream;
    syncBuiltinESMExports();
  };
  const mend = (): void => {
    failing.clear();
    fsc.createReadStream = realCreateReadStream;
    syncBuiltinESMExports();
  };

  let dir = "";
  let store: StatusDigestStore;
  const logOf = (id: string): string => join(dir, `${id}.jsonl`);
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-unknown-"));
    store = new StatusDigestStore(dir, { persistDelayMs: 5 });
    reads.clear();
  });
  afterEach(async () => {
    mend();
    await store.flush().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  test("空日志、没有 status.json、读的时候被独占（EBUSY）：连着两次都是 unknown，状态卡两次都报错，不是空摘要；放开后同一个 store 回真的摘要", async () => {
    await writeLog(dir, ID, []);
    breakRead(logOf(ID), { error: () => ioError("EBUSY", logOf(ID)) });
    assert.equal((await store.outputDigests([ID]))[ID], "unknown");
    assert.equal((await store.outputDigests([ID]))[ID], "unknown", "第二次也不知道");
    store.touch(ID);
    assert.equal((await store.outputDigests([ID]))[ID], "unknown", "touch 之后也不知道");
    await assert.rejects(store.digests([ID]), /EBUSY/);
    await assert.rejects(store.digests([ID]), /EBUSY/, "状态卡第二次也不是空摘要");
    assert.ok((reads.get(logOf(ID)) ?? 0) >= 4, "每一次都重新去读");
    mend();
    const records = [user("放开之后", 1000), assistant([{ type: "text", text: "写了 /w/a.md" }], 1001), fileTurn(["/w/a.md"], 1002)];
    await writeLog(dir, ID, records);
    const back = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(back));
    assertSameDigest(back, await expectedState(dir, ID), "放开之后");
  });

  test("顶替的读错（一开始就错、读到一半错）也把交给它的句柄关上", async () => {
    await writeLog(dir, ID, [user("有内容", 1000), fileTurn(["/w/b.md"], 1001)]);
    const watched = watchOpens(logOf(ID));
    try {
      breakRead(logOf(ID), { error: () => ioError("EBUSY", logOf(ID)) });
      assert.equal((await store.outputDigests([ID]))[ID], "unknown");
      breakRead(logOf(ID), { error: () => ioError("EIO", logOf(ID)), afterBytes: 10 });
      assert.equal((await store.outputDigests([ID]))[ID], "unknown");
      assert.ok(watched.handles.length >= 2, "两次都经 open 拿了句柄");
      assert.equal(await watched.open(), 0);
    } finally {
      watched.restore();
    }
  });

  test("meta 与日志都确实不在：null（这条会话没了）", async () => {
    for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], null, `第 ${String(round)} 次`);
  });

  for (const [how, dangling] of [
    ["日志是一条断了的软链、meta 不在", ["jsonl"]],
    ["meta 是一条断了的软链、日志不在", ["meta.json"]],
    ["两份都是断了的软链", ["jsonl", "meta.json"]],
  ] as const) test(`${how}：那里有东西、只是读不到，回 unknown，不是 null`, { skip: NO_SYMLINKS }, async () => {
    for (const suffix of dangling) await symlink(join(dir, `gone-away.${suffix}`), join(dir, `${ID}.${suffix}`));
    for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], "unknown", `第 ${String(round)} 次`);
  });

  test("非空日志被独占：两次都是 unknown；放开后回真的摘要", async () => {
    await writeLog(dir, ID, [user("有内容", 1000), fileTurn(["/w/b.md"], 1001)]);
    breakRead(logOf(ID), { error: () => ioError("EBUSY", logOf(ID)) });
    assert.equal((await store.outputDigests([ID]))[ID], "unknown");
    assert.equal((await store.outputDigests([ID]))[ID], "unknown");
    mend();
    const back = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(back));
    assertSameDigest(back, await expectedState(dir, ID), "放开之后");
    assert.equal(back.meta.records, 2);
  });

  for (const offset of [0, 64, 4096]) test(`日志的位置上是个目录，旧 status.json 记着偏移 ${offset}（ext4 / APFS / NTFS 上目录报的 size 各是 4096 / 64 / 0，这里直接写进去，不取平台报的）：连着两次 unknown；换回日志后两次都回真的摘要，记下的旧产出不留`, async () => {
    for (const withStatus of [false, true]) {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      const fresh = new StatusDigestStore(dir, { persistDelayMs: 5 });
      await writeLog(dir, ID, []);
      await rm(logOf(ID));
      await mkdir(logOf(ID));
      const label = `${withStatus ? "status.json 在" : "status.json 没有"}，偏移 ${offset}`;
      if (withStatus) await writeStale(dir, offset);
      assert.equal((await fresh.outputDigests([ID]))[ID], "unknown", `${label}：第一次`);
      assert.equal((await fresh.outputDigests([ID]))[ID], "unknown", `${label}：第二次`);
      await rm(logOf(ID), { recursive: true });
      const size = await writeLog(dir, ID, [user("回来了", 1000), assistant([{ type: "text", text: "写了 /w/c.md" }], 1001), fileTurn(["/w/c.md"], 1002)]);
      assert.ok(size > 64 && size < 4096, "日志比 64 长、比 4096 短：两边都走到");
      for (const round of ["换回日志之后第一次", "第二次"]) {
        const back = (await fresh.outputDigests([ID]))[ID];
        assert.ok(isState(back), `${label}：${round}`);
        assertSameDigest(back, await expectedState(dir, ID), `${label}：${round}`);
        assert.ok(!digestOutputs(back).some((item) => JSON.stringify(item).includes("stale.md")), `${label}：${round}：旧产出不留`);
      }
      await fresh.flush();
    }
  });

  test("日志被独占（EBUSY），旧 status.json 记着这份日志中间的偏移：两次 unknown；放开后两次都回真的摘要，旧产出不留", async () => {
    await writeLog(dir, ID, [user("有内容", 1000), assistant([{ type: "text", text: "写了 /w/d.md" }], 1001), fileTurn(["/w/d.md"], 1002)]);
    await writeStale(dir, 10);
    breakRead(logOf(ID), { error: () => ioError("EBUSY", logOf(ID)) });
    assert.equal((await store.outputDigests([ID]))[ID], "unknown");
    assert.equal((await store.outputDigests([ID]))[ID], "unknown");
    mend();
    for (const round of ["放开之后第一次", "第二次"]) {
      const back = (await store.outputDigests([ID]))[ID];
      assert.ok(isState(back), round);
      assertSameDigest(back, await expectedState(dir, ID), round);
      assert.ok(!digestOutputs(back).some((item) => JSON.stringify(item).includes("stale.md")), `${round}：旧产出不留`);
    }
  });

  test("增量补扫读到一半坏了：之后读得出来时摘要恰好等于日志，折了一半的那几行不重复算", async () => {
    await writeLog(dir, ID, [user("第一句", 1000)]);
    await store.outputDigests([ID]);
    const first = (await stat(logOf(ID))).size;
    const more = [fileTurn(["/w/one.md"], 1001), user("又一句", 1002), fileTurn(["/w/two.md"], 1003)];
    const text = more.map((record) => JSON.stringify(record)).join("\n") + "\n";
    await appendFile(logOf(ID), text, "utf8");
    breakRead(logOf(ID), { error: () => ioError("EIO", logOf(ID)), afterBytes: Buffer.byteLength(JSON.stringify(more[0])) + 1 });
    assert.equal((await store.outputDigests([ID]))[ID], "unknown");
    mend();
    const back = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(back));
    const expected = await expectedState(dir, ID);
    assertSameDigest(back, expected, "坏了一半之后");
    assert.equal(back.meta.records, expected.meta.records, "记录数不重复");
    assert.ok(first > 0);
  });

  test("读的时候出的是程序错（TypeError，不是 errno）：照抛，不吞成 unknown", async () => {
    await writeLog(dir, ID, [user("你好", 1000)]);
    breakRead(logOf(ID), { error: () => new TypeError("chunk.indexOf is not a function") });
    await assert.rejects(store.outputDigests([ID]), TypeError);
    await assert.rejects(store.outputDigests([ID]), TypeError);
  });
});

describe("StatusDigestStore：记下的摘要只在属于这份日志（到它记的偏移为止）时才用，否则全量重算", () => {
  const fsc = createRequire(import.meta.url)("node:fs") as typeof Fs;
  const realCreateReadStream = fsc.createReadStream;
  /** 每次读日志的起止（end 没有 = 读到文件尾） */
  const scans: { start: number; end: number | undefined }[] = [];
  let dir = "";
  const logOf = (): string => join(dir, `${ID}.jsonl`);
  /** 同样的行长、不同的内容：tag 换成另一个同样长的就是「另一份日志」，行界一个不差 */
  const lines = (tag: string): string[] => [
    JSON.stringify({ role: "user", id: `${tag}-0001`, timestamp: 1000, content: [{ type: "text", text: "做一份报告" }] }),
    JSON.stringify({ role: "assistant", id: `${tag}-0002`, timestamp: 1001, status: "complete", content: [{ type: "text", text: `写了 /w/${tag}.md` }] }),
    JSON.stringify({ role: "file-turn", id: `${tag}-0003`, timestamp: 1002, changes: [{ path: `/w/${tag}.md`, before: { kind: "absent" }, after: { kind: "absent" }, added: 1, removed: 0 }] }),
    JSON.stringify({ role: "user", id: `${tag}-0004`, timestamp: 1003, content: [{ type: "text", text: "再改改" }] }),
  ];
  const text = (rows: readonly string[]): string => rows.map((row) => `${row}\n`).join("");
  const setLog = async (rows: readonly string[]): Promise<number> => {
    await writeLog(dir, ID, []);
    await writeFile(logOf(), text(rows), "utf8");
    return Buffer.byteLength(text(rows));
  };
  /** 产品自己写下的 status.json（真的指纹）：只覆盖 rows 这几行 */
  const persisted = async (rows: readonly string[]): Promise<{ logOffset: number; logPrint?: string }> => {
    await setLog(rows);
    const writer = new StatusDigestStore(dir, { persistDelayMs: 0 });
    await writer.digests([ID]);
    await writer.flush();
    return JSON.parse(await readFile(join(dir, `${ID}.status.json`), "utf8")) as { logOffset: number; logPrint?: string };
  };
  const outputsOf = (state: StatusDigestState): string => JSON.stringify(digestOutputs(state));
  /** 新开一个 store（= 重启后第一次摸），连着取两次：两次都等于日志本身，记下的旧产出一个不留 */
  const twiceTrue = async (label: string): Promise<void> => {
    const fresh = new StatusDigestStore(dir, { persistDelayMs: 5 });
    for (const round of ["第一次", "第二次"]) {
      const got = (await fresh.digests([ID]))[ID];
      assert.ok(got !== null && got !== undefined, `${label}：${round}`);
      assertSameDigest(got, await expectedState(dir, ID), `${label}：${round}`);
      assert.ok(!outputsOf(got).includes("stale.md") && !outputsOf(got).includes("/w/aaaa.md"), `${label}：${round}：旧产出不留`);
    }
    await fresh.flush();
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-belongs-"));
    scans.length = 0;
    fsc.createReadStream = ((path: Parameters<typeof realCreateReadStream>[0], options?: Parameters<typeof realCreateReadStream>[1]) => {
      if (String(path) === logOf() && typeof options === "object") scans.push({ start: options.start ?? 0, end: options.end });
      return realCreateReadStream(path, options);
    }) as typeof realCreateReadStream;
    syncBuiltinESMExports();
  });
  afterEach(async () => {
    fsc.createReadStream = realCreateReadStream;
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  });

  test("偏移落在第一条记录中间（没有指纹 / 指纹随便写一个）：重算", async () => {
    const rows = lines("bbbb");
    await setLog(rows);
    const inside = Buffer.byteLength(rows[0]!) - 5;
    for (const print of [undefined, "0".repeat(64)]) {
      await writeStale(dir, inside, print);
      await twiceTrue(`偏移 ${inside}、${print === undefined ? "没有指纹" : "假指纹"}`);
    }
  });

  test("偏移落在行界上、却是另一份日志（换了内容，行长一样）：比它长、和它一样长都重算", async () => {
    const recorded = await persisted(lines("aaaa"));
    assert.ok(typeof recorded.logPrint === "string" && recorded.logOffset > 0, "产品写下了指纹");
    for (const rows of [[...lines("bbbb"), JSON.stringify({ role: "user", id: "bbbb-0005", timestamp: 1004, content: [{ type: "text", text: "又一句" }] })], lines("bbbb")]) {
      const raw = await readFile(join(dir, `${ID}.status.json`), "utf8");
      await setLog(rows);
      await writeFile(join(dir, `${ID}.status.json`), raw);
      const at = Buffer.from(text(rows)).subarray(recorded.logOffset - 1, recorded.logOffset).toString();
      assert.equal(at, "\n", "记的偏移在新日志里也恰好是行界");
      await twiceTrue(rows.length > 4 ? "另一份日志、比它长" : "另一份日志、一样长");
    }
  });

  test("偏移超过日志：重算", async () => {
    const size = await setLog(lines("bbbb"));
    await writeStale(dir, size + 100);
    await twiceTrue("超过日志");
  });

  test("偏移恰好等于日志长度、记下的是别的内容（没有指纹）：重算", async () => {
    const size = await setLog(lines("bbbb"));
    await writeStale(dir, size);
    await twiceTrue("等于长度");
  });

  test("偏移是 0、却记着旧产出：重算，不在旧摘要上从头再折一遍", async () => {
    await setLog(lines("bbbb"));
    await writeStale(dir, 0);
    await twiceTrue("偏移 0");
  });

  test("旧版本写的 status.json（没有 logPrint），偏移恰在行界上：不信，重算一次，之后写下带指纹的", async () => {
    const rows = lines("bbbb");
    await setLog(rows);
    await writeStale(dir, Buffer.byteLength(text(rows.slice(0, 2))));
    await twiceTrue("旧格式");
    const after = JSON.parse(await readFile(join(dir, `${ID}.status.json`), "utf8")) as { version?: number; logPrint?: unknown };
    assert.equal(after.version, 1, "版本号不变：旧版本的应用照样读得懂");
    assert.equal(typeof after.logPrint, "string");
  });

  test("产品自己写下的、属于这份日志的：照用，只从偏移往后补，不全量重读；第二次连补都不用", async () => {
    const rows = lines("bbbb");
    const recorded = await persisted(rows.slice(0, 2));
    await setLog(rows);
    scans.length = 0;
    const fresh = new StatusDigestStore(dir, { persistDelayMs: 5 });
    for (const round of ["第一次", "第二次"]) {
      const got = (await fresh.digests([ID]))[ID];
      assert.ok(got !== null && got !== undefined);
      assertSameDigest(got, await expectedState(dir, ID), round);
    }
    assert.ok(scans.length > 0);
    assert.ok(scans.every((scan) => scan.end !== undefined || scan.start === recorded.logOffset), `没有从头读到尾的那一遍：${JSON.stringify(scans)}`);
    assert.ok(scans.every((scan) => scan.end === undefined || scan.end - scan.start < 256), "认指纹只读两小段");
    await fresh.flush();
  });

  test("播种给的偏移不在行界上：写下的 status.json 不带指纹，重启后重算，不从半行接着折", async () => {
    const rows = lines("bbbb");
    await setLog(rows);
    const seeded = new StatusDigestStore(dir, { persistDelayMs: 0 });
    seeded.seed(ID, [JSON.parse(rows[0]!) as SessionRecord], Buffer.byteLength(text(rows.slice(0, 1))) + 10);
    await seeded.flush();
    const written = JSON.parse(await readFile(join(dir, `${ID}.status.json`), "utf8")) as { logPrint?: unknown };
    assert.equal(written.logPrint, undefined, "不在行界上不写指纹");
    await twiceTrue("播种偏移在半行");
  });

  test("日志长度暂时是 0（正被重写）、旧 status.json 记着别的：两次都是空摘要；写回来之后两次都回真的摘要，旧产出不留", async () => {
    await setLog([]);
    await writeStale(dir, 300);
    const fresh = new StatusDigestStore(dir, { persistDelayMs: 5 });
    for (const round of ["第一次", "第二次"]) {
      const got = (await fresh.digests([ID]))[ID];
      assert.ok(got !== null && got !== undefined, round);
      assert.equal(outputsOf(got), "[]", `${round}：空的日志就是空摘要，不是旧的`);
    }
    await writeFile(logOf(), text(lines("bbbb")), "utf8");
    for (const round of ["写回来之后第一次", "第二次"]) {
      const got = (await fresh.digests([ID]))[ID];
      assert.ok(got !== null && got !== undefined, round);
      assertSameDigest(got, await expectedState(dir, ID), round);
      assert.ok(!outputsOf(got).includes("stale.md"), `${round}：旧产出不留`);
    }
    await fresh.flush();
  });

  test("记下的摘要与日志只有开头不同（偏移前那一段一字不差）：重算", async () => {
    const long = JSON.stringify({ role: "user", id: "same-0003", timestamp: 1002, content: [{ type: "text", text: "长".repeat(200) }] });
    const rows = (tag: string): string[] => [lines(tag)[1]!, lines(tag)[2]!, long];
    const recorded = await persisted(rows("aaaa"));
    assert.ok(Buffer.byteLength(long) + 1 > 256, "偏移前的那一段整个落在相同的最后一行里");
    const raw = await readFile(join(dir, `${ID}.status.json`), "utf8");
    await setLog(rows("bbbb"));
    await writeFile(join(dir, `${ID}.status.json`), raw);
    assert.equal(Buffer.byteLength(text(rows("bbbb"))), recorded.logOffset);
    await twiceTrue("只有开头不同");
  });

  test("记下的摘要与日志只在开头之后、偏移之前不同（开头那一段一字不差）：重算", async () => {
    const long = JSON.stringify({ role: "user", id: "same-0001", timestamp: 1000, content: [{ type: "text", text: "长".repeat(200) }] });
    const rows = (tag: string): string[] => [long, lines(tag)[1]!, lines(tag)[2]!];
    await persisted(rows("aaaa"));
    const raw = await readFile(join(dir, `${ID}.status.json`), "utf8");
    await setLog(rows("bbbb"));
    await writeFile(join(dir, `${ID}.status.json`), raw);
    await twiceTrue("只在中间不同");
  });

  test("装载过之后日志不见了、再回来的是另一份：重新认，不从内存里的偏移接着折", async () => {
    await persisted(lines("aaaa"));
    const same = new StatusDigestStore(dir, { persistDelayMs: 5 });
    assert.ok(outputsOf((await same.digests([ID]))[ID]!).includes("/w/aaaa.md"));
    await rm(logOf());
    await same.digests([ID]);
    await writeFile(logOf(), text([...lines("bbbb"), JSON.stringify({ role: "user", id: "bbbb-0005", timestamp: 1004, content: [{ type: "text", text: "又一句" }] })]), "utf8");
    for (const round of ["回来之后第一次", "第二次"]) {
      const got = (await same.digests([ID]))[ID];
      assert.ok(got !== null && got !== undefined, round);
      assertSameDigest(got, await expectedState(dir, ID), round);
      assert.ok(!outputsOf(got).includes("/w/aaaa.md"), `${round}：旧产出不留`);
    }
    await same.flush();
  });

  test("第一次看日志时它刚好不在、紧接着被放回的是另一份（同一次取摘要里）：不从记下的偏移接着折", async () => {
    await persisted(lines("aaaa"));
    await writeFile(logOf(), text([...lines("bbbb"), JSON.stringify({ role: "user", id: "bbbb-0005", timestamp: 1004, content: [{ type: "text", text: "又一句" }] })]), "utf8");
    const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof FsPromises;
    const realStat = fsp.stat;
    let hidden = 1;
    fsp.stat = (async (path: Parameters<typeof realStat>[0], options?: Parameters<typeof realStat>[1]) => {
      if (String(path) === logOf() && hidden > 0) {
        hidden -= 1;
        throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${logOf()}'`), { code: "ENOENT", syscall: "stat", path: logOf() });
      }
      return realStat(path, options);
    }) as typeof realStat;
    syncBuiltinESMExports();
    try {
      const fresh = new StatusDigestStore(dir, { persistDelayMs: 5 });
      const first = (await fresh.digests([ID]))[ID];
      assert.equal(hidden, 0, "第一次 stat 报了不在");
      assert.ok(first !== null && first !== undefined && !outputsOf(first).includes("bbbb"), "那一次只显示记下的，不拿新日志的后半截叠上去");
      await fresh.flush();
      const second = new StatusDigestStore(dir, { persistDelayMs: 5 });
      const restarted = (await second.digests([ID]))[ID];
      await second.flush();
      assert.ok(restarted !== null && restarted !== undefined);
      assertSameDigest(restarted, await expectedState(dir, ID), "紧接着重启：盘上没有拿新日志的指纹配旧摘要");
      const got = (await fresh.digests([ID]))[ID];
      assert.ok(got !== null && got !== undefined);
      assertSameDigest(got, await expectedState(dir, ID), "下一次");
      assert.ok(!outputsOf(got).includes("/w/aaaa.md"), "旧产出不留");
      await fresh.flush();
    } finally {
      fsp.stat = realStat;
      syncBuiltinESMExports();
    }
  });

  test("日志暂时不在时拿记下的摘要显示；日志换了一份回来：重新认，不从记下的偏移接着折", async () => {
    await persisted(lines("aaaa"));
    await rm(logOf());
    const fresh = new StatusDigestStore(dir, { persistDelayMs: 5 });
    assert.ok(outputsOf((await fresh.digests([ID]))[ID]!).includes("/w/aaaa.md"), "日志不在时显示记下的那份");
    await writeFile(logOf(), text([...lines("bbbb"), JSON.stringify({ role: "user", id: "bbbb-0005", timestamp: 1004, content: [{ type: "text", text: "又一句" }] })]), "utf8");
    for (const round of ["回来之后第一次", "第二次"]) {
      const got = (await fresh.digests([ID]))[ID];
      assert.ok(got !== null && got !== undefined, round);
      assertSameDigest(got, await expectedState(dir, ID), round);
      assert.ok(!outputsOf(got).includes("/w/aaaa.md"), `${round}：旧产出不留`);
    }
    await fresh.flush();
  });
});

describe("StatusDigestStore：全量重算途中追加的记录不丢（两遍都只扫开头那一刻的长度，后面的留给增量补扫）", () => {
  const fsc = createRequire(import.meta.url)("node:fs") as typeof Fs;
  const realCreateReadStream = fsc.createReadStream;
  let dir = "";
  afterEach(async () => {
    fsc.createReadStream = realCreateReadStream;
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * 下一次全量重算的两遍之间往日志里追加 extra：第一遍的读扣到它读完，追加，再放第二遍去读。
   * 全量重算的两遍是带结束位置的整段扫（scanJsonlLines 的 highWaterMark）；落盘时认指纹的那两小段读（readRange）、增量补扫不算，
   * 落盘的定时器什么时候到都挪不动这一下。回这一下前后发生了什么，测试据此确认确实落在两遍之间
   */
  function appendBetweenPasses(log: string, extra: readonly SessionRecord[]): string[] {
    const events: string[] = [];
    let passes = 0;
    fsc.createReadStream = ((path: Parameters<typeof realCreateReadStream>[0], options?: Parameters<typeof realCreateReadStream>[1]) => {
      const stream = realCreateReadStream(path, options);
      const pass = String(path) === log && typeof options === "object" && options.highWaterMark !== undefined && typeof options.end === "number";
      if (!pass) return stream;
      passes += 1;
      if (passes === 1) {
        events.push("pass 1 opened");
        stream.once("end", () => events.push("pass 1 read to its end"));
      } else if (passes === 2) {
        appendFileSync(log, extra.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
        events.push("appended", "pass 2 opened");
      }
      return stream;
    }) as typeof realCreateReadStream;
    syncBuiltinESMExports();
    return events;
  }

  for (const how of ["第一次摸（没有 status.json）", "增量补扫见到回退之后的重算"] as const) test(`${how}：两遍之间追加的回答与文件账都折进来；落盘后新开的 store 读到的也是全的`, async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-recompute-"));
    const log = join(dir, `${ID}.jsonl`);
    const u1 = user("第一句", 1000);
    const late = [assistant([{ type: "text", text: "写了 /w/late.md" }], 1010), fileTurn(["/w/late.md"], 1011)];
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    let events: string[];
    if (how === "第一次摸（没有 status.json）") {
      await writeLog(dir, ID, [u1, assistant([{ type: "text", text: "好" }], 1001)]);
      events = appendBetweenPasses(log, late);
    } else {
      await writeLog(dir, ID, [u1, assistant([{ type: "text", text: "好" }], 1001), user("第二句", 1002)]);
      await store.digests([ID]);
      await appendFile(log, `${JSON.stringify(revert(u1.id, 1003))}\n${JSON.stringify(user("回退之后", 1004))}\n`, "utf8");
      events = appendBetweenPasses(log, late);
    }
    store.touch(ID);
    const got = (await store.digests([ID]))[ID];
    assert.deepEqual(events, ["pass 1 opened", "pass 1 read to its end", "appended", "pass 2 opened"], "追加恰好落在两遍之间");
    assert.ok(got !== null && got !== undefined);
    const expected = await expectedState(dir, ID);
    assertSameDigest(got, expected, how);
    assert.ok(JSON.stringify(digestOutputs(got)).includes("late.md"), "两遍之间追加的那份产出在");
    await store.flush();
    fsc.createReadStream = realCreateReadStream;
    syncBuiltinESMExports();
    const second = new StatusDigestStore(dir, { persistDelayMs: 5 });
    const reopened = (await second.digests([ID]))[ID];
    await second.flush();
    assert.ok(reopened !== null && reopened !== undefined);
    assertSameDigest(reopened, expected, "新开的 store");
    assert.equal(reopened.meta.records, expected.meta.records, "记录数一条不少");
  });
});

describe("StatusDigestStore：日志被截成 0 字节、而它有过内容——给上传产出的是 unknown，不是「没有产出」；状态卡照旧是空摘要", () => {
  let dir = "";
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const known of ["status.json 记着它有过内容", "只有这一进程读过它（status.json 不在了）"] as const) test(`${known}：第一、二、三次都是 unknown，状态卡是空摘要，盘上记着的不改；内容回来后回真的摘要`, async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-emptied-"));
    const log = join(dir, `${ID}.jsonl`);
    await writeLog(dir, ID, [user("做一份报告", 1000), assistant([{ type: "text", text: "写了 /w/a.md" }], 1001), fileTurn(["/w/a.md"], 1002)]);
    const content = await readFile(log);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    const first = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(first) && JSON.stringify(digestOutputs(first)).includes("/w/a.md"));
    await store.flush();
    const statusPath = join(dir, `${ID}.status.json`);
    if (known === "只有这一进程读过它（status.json 不在了）") await rm(statusPath);
    const recorded = await readFile(statusPath, "utf8").catch(() => null);
    await writeFile(log, "");
    const stores = known === "status.json 记着它有过内容" ? [store, new StatusDigestStore(dir, { persistDelayMs: 0 })] : [store];
    for (const reader of stores) {
      for (const round of [1, 2, 3]) {
        assert.equal((await reader.outputDigests([ID]))[ID], "unknown", `第 ${String(round)} 次`);
        const shown = (await reader.digests([ID]))[ID];
        assert.ok(shown !== null && shown !== undefined);
        assert.deepEqual(digestOutputs(shown), [], `第 ${String(round)} 次：状态卡是空的日志的空摘要`);
      }
      await reader.flush();
      assert.equal(await readFile(statusPath, "utf8").catch(() => null), recorded, "盘上记着的不被空摘要盖掉");
    }
    await writeFile(log, content);
    for (const reader of stores) {
      const back = (await reader.outputDigests([ID]))[ID];
      assert.ok(isState(back), "内容回来了");
      assertSameDigest(back, await expectedState(dir, ID), "内容回来了");
      await reader.flush();
    }
  });

  test("老实的新会话：日志 0 字节、从没有过内容（没有 status.json）——给上传产出的是 blank（不是 unknown），状态卡是空摘要", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-emptied-"));
    await writeLog(dir, ID, []);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    for (const round of [1, 2]) {
      assert.equal((await store.outputDigests([ID]))[ID], "blank", `第 ${String(round)} 次`);
      const shown = (await store.digests([ID]))[ID];
      assert.ok(shown !== null && shown !== undefined);
      assert.deepEqual(digestOutputs(shown), [], "the status card shows an empty digest");
    }
    await store.flush();
  });

  test("读这份日志失败过一次（位置上成了目录）、没有 status.json：之后它被截成 0 字节，仍是 unknown——失败的那一次不抹掉它有过内容", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-emptied-"));
    const log = join(dir, `${ID}.jsonl`);
    await writeLog(dir, ID, [user("做一份报告", 1000), assistant([{ type: "text", text: "写了 /w/a.md" }], 1001), fileTurn(["/w/a.md"], 1002)]);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    const first = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(first));
    await store.flush();
    await rm(join(dir, `${ID}.status.json`));
    await rm(log);
    await mkdir(log);
    assert.equal((await store.outputDigests([ID]))[ID], "unknown", "the failed read");
    await rm(log, { recursive: true });
    await writeFile(log, "");
    for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], "unknown", `第 ${String(round)} 次`);
    await store.flush();
  });

  test("从 0 字节装载过的新会话，之后补扫读到了内容（没有 status.json）：日志被截成 0 字节，是 unknown", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-emptied-"));
    const log = join(dir, `${ID}.jsonl`);
    await writeLog(dir, ID, []);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    assert.equal((await store.outputDigests([ID]))[ID], "blank");
    await appendFile(log, [user("做一份报告", 1000), assistant([{ type: "text", text: "写了 /w/a.md" }], 1001), fileTurn(["/w/a.md"], 1002)].map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
    store.touch(ID);
    const caught = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(caught) && JSON.stringify(digestOutputs(caught)).includes("/w/a.md"), "caught up");
    await store.flush();
    await rm(join(dir, `${ID}.status.json`));
    await writeFile(log, "");
    for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], "unknown", `第 ${String(round)} 次`);
    await store.flush();
  });

  test("分支 / 导入播种的会话（这一进程只经播种知道它有多长）：日志被截成 0 字节，是 unknown", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-emptied-"));
    const records = [user("做一份报告", 1000), assistant([{ type: "text", text: "写了 /w/a.md" }], 1001), fileTurn(["/w/a.md"], 1002)];
    const bytes = await writeLog(dir, ID, records);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    store.seed(ID, records, bytes);
    const seeded = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(seeded) && JSON.stringify(digestOutputs(seeded)).includes("/w/a.md"));
    await writeFile(join(dir, `${ID}.jsonl`), "");
    for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], "unknown", `第 ${String(round)} 次`);
    await store.flush();
  });
});

describe("StatusDigestStore：日志的位置上不是普通文件、或末尾一行还没写完", () => {
  let dir = "";
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("补扫到一条整的 JSON、换行还没落：不折它、偏移停在它前面；换行落了之后只折一次（与全量重算的记录数一样）", async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-half-"));
    const log = join(dir, `${ID}.jsonl`);
    await writeLog(dir, ID, [user("做一份报告", 1000)]);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    await store.outputDigests([ID]);
    await appendFile(log, JSON.stringify(assistant([{ type: "text", text: "写了 /w/a.md" }], 1001)), "utf8");
    store.touch(ID);
    const half = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(half));
    assert.equal(half.meta.records, 1, "the half-written line is not folded yet");
    await appendFile(log, "\n", "utf8");
    store.touch(ID);
    const whole = (await store.outputDigests([ID]))[ID];
    assert.ok(isState(whole));
    const expected = await expectedState(dir, ID);
    assertSameDigest(whole, expected, "after the newline");
    assert.equal(whole.meta.records, expected.meta.records, "folded once");
    await store.flush();
  });

  test("日志的位置上成了目录、目录报出的 size 正好等于记下的偏移：是 unknown，不把目录的 size 当日志长度", async (t) => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-dir-"));
    const probe = join(dir, "probe");
    await mkdir(probe);
    const size = (await stat(probe)).size;
    await rm(probe, { recursive: true });
    const log = join(dir, `${ID}.jsonl`);
    if (size === 0) await writeLog(dir, ID, []);
    else {
      const pad = size - Buffer.byteLength(`${JSON.stringify(user("", 1000))}\n`);
      if (pad < 0) return t.skip(`这个卷上空目录的 size 是 ${String(size)}，写不出一样长的日志`);
      await writeLog(dir, ID, [user("x".repeat(pad), 1000)]);
    }
    assert.equal((await stat(log)).size, size);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    const first = (await store.outputDigests([ID]))[ID];
    if (size === 0) assert.equal(first, "blank", "a 0-byte log holds no record");
    else assert.ok(isState(first) && first.meta.records === 1, "the padded log is one record");
    await store.flush();
    await rm(log);
    await mkdir(log);
    assert.equal((await stat(log)).size, size, "the directory reports the same size as the log had");
    for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], "unknown", `第 ${String(round)} 次`);
    await rm(log, { recursive: true });
    await writeLog(dir, ID, [user("回来了", 1000)]);
    await store.flush();
  });

  const noFifo = process.platform === "win32" ? "Windows 的盘上没有 FIFO" : missingTool("mkfifo");
  test("stat 时还是普通文件、读的时候成了 FIFO（真的 mkfifo；stat 注入成那一刻看到的样子）：两秒内回 unknown，不等写的那一头", { skip: noFifo }, async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-fifo-"));
    const log = join(dir, `${ID}.jsonl`);
    await writeLog(dir, ID, [user("做一份报告", 1000)]);
    const seen = await stat(log);
    await rm(log);
    execFileSync("mkfifo", [log]);
    const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof FsPromises;
    const realStat = fsp.stat;
    fsp.stat = (async (...args: Parameters<typeof realStat>) => (String(args[0]) === log ? seen : realStat(...args))) as typeof realStat;
    syncBuiltinESMExports();
    let timer: NodeJS.Timeout | undefined;
    try {
      const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
      const bound = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the digest is still waiting on the FIFO after 2 s")), 2000);
      });
      const got = await Promise.race([store.outputDigests([ID]), bound]);
      assert.equal(got[ID], "unknown");
    } finally {
      clearTimeout(timer);
      fsp.stat = realStat;
      syncBuiltinESMExports();
      await open(log, fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0)).then((handle) => handle.close(), () => undefined);
    }
  });
});

describe("StatusDigestStore：status.json 与指纹那两小段也不等 FIFO", () => {
  let dir = "";
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  /** 写一份日志、取一次摘要、落盘：status.json 记着与日志相符的偏移与指纹 */
  async function recorded(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-fifo-"));
    await writeLog(dir, ID, [user("做一份报告", 1000), assistant([{ type: "text", text: "写了 /w/a.md" }], 1001), fileTurn(["/w/a.md"], 1002)]);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    await store.outputDigests([ID]);
    await store.flush();
    return join(dir, `${ID}.jsonl`);
  }

  test("status.json 的位置上是 FIFO（真的 mkfifo）：两秒内照日志重算出真的摘要，不等写的那一头", { skip: NO_FIFO }, async () => {
    await recorded();
    const statusPath = join(dir, `${ID}.status.json`);
    await rm(statusPath);
    makeFifo(statusPath);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    try {
      const got = (await within(2000, "status.json is a FIFO", store.outputDigests([ID])))[ID];
      assert.ok(isState(got));
      assertSameDigest(got, await expectedState(dir, ID), "recomputed from the log");
    } finally {
      await releaseFifo(statusPath);
      await store.flush();
    }
  });

  test("认指纹时日志成了 FIFO（stat 注入成那一刻看到的普通文件；status.json 记着与它相符的指纹）：两秒内回 unknown", { skip: NO_FIFO }, async () => {
    const log = await recorded();
    const seen = await stat(log);
    await rm(log);
    makeFifo(log);
    const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof FsPromises;
    const realStat = fsp.stat;
    fsp.stat = (async (...args: Parameters<typeof realStat>) => (String(args[0]) === log ? seen : realStat(...args))) as typeof realStat;
    syncBuiltinESMExports();
    try {
      const got = await within(2000, "the fingerprint read meets a FIFO", new StatusDigestStore(dir, { persistDelayMs: 0 }).outputDigests([ID]));
      assert.equal(got[ID], "unknown");
    } finally {
      fsp.stat = realStat;
      syncBuiltinESMExports();
      await releaseFifo(log);
    }
  });

  test("（注入的 open，各平台都跑）新开的 store 读 status.json、认指纹：都经 openRegularFile 打开、带「不等」、都关上", async () => {
    const log = await recorded();
    const statusPath = join(dir, `${ID}.status.json`);
    for (const [path, least] of [[statusPath, 1], [log, 2]] as const) {
      const watched = watchOpens(path);
      try {
        const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
        const got = (await store.outputDigests([ID]))[ID];
        assert.ok(isState(got));
        await store.flush();
        assert.ok(watched.flags.length >= least, `${path}: opened through openRegularFile (${String(watched.flags.length)})`);
        assert.ok(watched.flags.every((flags) => flags === READ_FLAGS), `${path}: ${JSON.stringify(watched.flags)}`);
        assert.equal(await watched.open(), 0, `${path}: every handle closed`);
      } finally {
        watched.restore();
      }
    }
  });
});

describe("StatusDigestStore 守卫：读盘只经 refresh 一处，读失败的那一次在那里整个忘掉", () => {
  const source = readFileSync(new URL("./status-digest.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  /** 类里每个成员（两格缩进的方法签名起头）到下一个成员之前的源码 */
  const members = new Map<string, string>();
  let current: string | null = null;
  for (const line of source.split("\n")) {
    const head = /^  (?:private |static |readonly )*(?:async )?([A-Za-z]\w*)\(/.exec(line);
    if (head?.[1] !== undefined) {
      current = head[1];
      members.set(current, "");
    }
    if (current !== null) members.set(current, `${members.get(current) ?? ""}${line}\n`);
  }
  const callers = (callee: string): string[] => [...members].filter(([name, body]) => name !== callee && body.includes(`this.${callee}(`)).map(([name]) => name).sort();

  test("ensureLoaded 只由 refresh 调；catchUp 只由 refresh 与 ensureLoaded（装载里的补扫）调；recompute 只在装载与补扫里", () => {
    assert.ok(members.size > 10, "认出了类的成员");
    assert.deepEqual(callers("ensureLoaded"), ["refresh"]);
    assert.deepEqual(callers("catchUp"), ["ensureLoaded", "refresh"]);
    assert.deepEqual(callers("recompute"), ["catchUp", "ensureLoaded"]);
  });

  test("对外取摘要的入口都走 refresh；refresh 的 catch 把这条会话打回没装载过再抛", () => {
    for (const name of ["touch", "digests", "outputDigests"]) assert.ok(members.get(name)?.includes("this.refresh("), name);
    const refresh = members.get("refresh") ?? "";
    const caught = refresh.slice(refresh.indexOf("catch"));
    assert.ok(caught.includes("entry.loaded = false") && caught.includes("throw"), "catch 里忘掉并照抛");
  });

  test("outputDigests 只把系统报的读错当成 unknown（ioErrorCode），不是一律吞", () => {
    const body = members.get("outputDigests") ?? "";
    assert.ok(body.includes("ioErrorCode("));
    assert.ok(!/catch\s*\{/.test(body), "没有不看原因的 catch");
  });
});

describe("StatusDigestStore：日志读得出、却一条完整的记录都没有（不论有几个字节）——给上传产出的是 blank", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-status-blank-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const statusPath = (): string => join(dir, `${ID}.status.json`);
  /** 先有一份真的日志、它的 status.json 落了盘；再按 how 改 status.json */
  async function persisted(how: string): Promise<void> {
    await writeLog(dir, ID, [user("做一份报告", 1000), assistant([{ type: "text", text: "写了 /w/a.md" }], 1001), fileTurn(["/w/a.md"], 1002)]);
    const first = new StatusDigestStore(dir, { persistDelayMs: 0 });
    assert.ok(isState((await first.outputDigests([ID]))[ID]));
    await first.flush();
    await stat(statusPath());
    if (how === "missing") await rm(statusPath());
    else if (how === "damaged") await writeFile(statusPath(), "{not json");
    else if (how === "offset 0") await writeFile(statusPath(), JSON.stringify({ ...(JSON.parse(await readFile(statusPath(), "utf8")) as object), logOffset: 0 }));
  }
  const contents: readonly (readonly [string, string, readonly string[]])[] = [
    ["0 字节", "", ["missing", "damaged", "offset 0"]],
    ["一个换行", "\n", ["missing", "damaged", "offset 0", "present"]],
    ["几个空格加换行", "   \n", ["missing", "damaged", "offset 0", "present"]],
    ["一行坏 JSON", "{bad json}\n", ["missing", "damaged", "offset 0", "present"]],
    ["半行、没有换行", '{"id":', ["missing"]],
  ];
  for (const [what, content, hows] of contents) for (const how of hows) {
    test(`${what} · status.json ${how === "present" ? "在、指纹对不上了" : how}：连着两次都是 blank`, async () => {
      await persisted(how);
      await writeFile(join(dir, `${ID}.jsonl`), content);
      const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
      for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], "blank", `第 ${String(round)} 次`);
      await store.flush();
    });
  }

  test("同一个 store 里日志被换成一个换行（它记得日志有过内容，可长度不是 0）：blank", async () => {
    await writeLog(dir, ID, [user("做一份报告", 1000), fileTurn(["/w/a.md"], 1001)]);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    assert.ok(isState((await store.outputDigests([ID]))[ID]));
    await writeFile(join(dir, `${ID}.jsonl`), "\n");
    store.touch(ID);
    for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], "blank", `第 ${String(round)} 次`);
    await store.flush();
  });

  test("同一个 store 里日志被换成一个换行、又换回原来的那份（更长）：摘要从头算，同原来的一样，不当是接着那个换行写的", async () => {
    await writeLog(dir, ID, [assistant([{ type: "text", text: "写了 /w/a.md" }], 1000), fileTurn(["/w/a.md"], 1001), user("好", 1002)]);
    const original = await readFile(join(dir, `${ID}.jsonl`));
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    assert.ok(isState((await store.outputDigests([ID]))[ID]));
    await writeFile(join(dir, `${ID}.jsonl`), "\n");
    store.touch(ID);
    assert.equal((await store.outputDigests([ID]))[ID], "blank");
    await writeFile(join(dir, `${ID}.jsonl`), original);
    store.touch(ID);
    for (const round of [1, 2]) {
      const back = (await store.outputDigests([ID]))[ID];
      assert.ok(isState(back), `第 ${String(round)} 次`);
      assertSameDigest(back, await expectedState(dir, ID), `第 ${String(round)} 次`);
      assert.equal(back.meta.records, 3);
    }
    await store.flush();
  });

  test("0 字节、status.json 记着它有过内容：是 unknown（被截空优先），不是 blank", async () => {
    await persisted("present");
    await writeFile(join(dir, `${ID}.jsonl`), "");
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    for (const round of [1, 2]) assert.equal((await store.outputDigests([ID]))[ID], "unknown", `第 ${String(round)} 次`);
    await store.flush();
  });

  for (const how of ["missing", "present"]) test(`有完整的记录、前后夹着坏行 · status.json ${how}：是摘要，不是 blank`, async () => {
    await persisted(how);
    const records = [assistant([{ type: "text", text: "写了 /w/b.md" }], 2000), fileTurn(["/w/b.md"], 2001)];
    await writeFile(join(dir, `${ID}.jsonl`), `{bad json}\n   \n${JSON.stringify(records[0])}\n\n${JSON.stringify(records[1])}\n{"id":`);
    const store = new StatusDigestStore(dir, { persistDelayMs: 0 });
    for (const round of [1, 2]) {
      const got = (await store.outputDigests([ID]))[ID];
      assert.ok(isState(got), `第 ${String(round)} 次`);
      assert.equal(got.meta.records, 2);
      assert.ok(digestOutputs(got).some((item) => JSON.stringify(item).includes("/w/b.md")));
    }
    await store.flush();
  });
});
