import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "../../shared/agent-ipc.ts";
import type { SessionRecord } from "../../shared/session.ts";
import type { ToolTranscriptItem, TranscriptItem } from "@earendil-works/pi-protocol";
import { SessionStore } from "../session/store.ts";
import { MobileTails } from "./tails.ts";

const ID = "a7f3c1d2-4b8e-4f21-9c3a-0d1e2f3a4b5c";
let dir = "";
let log = "";
let store: SessionStore;
let tails: MobileTails;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-mobile-tails-"));
  await mkdir(join(dir, "sessions"), { recursive: true });
  log = join(dir, "sessions", `${ID}.jsonl`);
  store = new SessionStore(join(dir, "sessions"));
  tails = new MobileTails({ tailWindow: (id, options) => store.tailWindow(id, options), tailStat: (id) => store.tailStat(id) });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const user = (id: string, text = "问"): Extract<TranscriptItem, { role: "user" }> => ({ id, role: "user", content: [{ type: "text", text }], timestamp: 1 });
const assistant = (id: string, text = "答", toolCalls = 0): Exclude<Extract<TranscriptItem, { role: "assistant" }>, { status: "streaming" }> => ({
  id,
  role: "assistant",
  timestamp: 1,
  status: "complete",
  stopReason: toolCalls > 0 ? "toolUse" : "stop",
  model: { provider: "p", id: "m" },
  content: [
    ...(text === "" ? [] : [{ type: "text" as const, text }]),
    ...Array.from({ length: toolCalls }, (_, index) => ({ type: "toolCall" as const, toolCallId: `${id}-${index}`, toolName: "bash", input: {} })),
  ],
});
const tool = (id: string, output = "ok"): ToolTranscriptItem => ({
  id,
  role: "tool",
  toolCallId: id,
  toolName: "bash",
  input: {},
  content: [{ type: "text", text: output }],
  status: "complete",
  isError: false,
  timestamp: 1,
});
/** 指定名字 / 入参 / 输出的一条工具记录（计划与脱敏测试用） */
const toolOf = (id: string, toolName: string, output = "ok", input: unknown = {}, isError = false): ToolTranscriptItem => ({
  id,
  role: "tool",
  toolCallId: id,
  toolName,
  input: input as ToolTranscriptItem["input"],
  content: [{ type: "text", text: output }],
  status: "complete",
  isError: isError as false,
  timestamp: 1,
});
const put = async (records: readonly SessionRecord[]): Promise<void> => {
  await writeFile(log, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
};
const waitFlush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 500));

describe("手机尾部分页（真实 JSONL）", () => {
  test("文件不存在是空页；首页 rev 是文件字节数", async () => {
    assert.deepEqual(await tails.load(ID), { entries: [], hasMore: false, rev: 0 });
    await put([user("u1"), assistant("a1")]);
    const page = await tails.load(ID);
    assert.ok(page);
    assert.deepEqual(page.entries.map((entry) => entry.id), ["u1", "a1"]);
    assert.equal(page.rev, (await store.tailStat(ID))?.size);
    assert.equal(page.hasMore, false);
    assert.equal(tails.revOf(ID), page.rev);
  });

  test("单条记录比默认窗口还大：翻倍窗口后仍能读到，不丢首轮", async () => {
    // 首轮带图时 user 行会内联 base64；这里用 2 MB 文本模拟同一形状
    await put([user("u1", "图".repeat(700_000)), assistant("a1", "答")]);
    const page = await tails.load(ID);
    assert.ok(page);
    assert.deepEqual(page.entries.map((entry) => entry.id), ["u1", "a1"]);
    assert.equal(page.hasMore, false);
  });

  test("180 条跨多个窗口：每页 60 条，before 不重叠、不回空页", async () => {
    const records = Array.from({ length: 180 }, (_, index) => user(`u${index}`, `第 ${index} 条 ${"内容".repeat(300)}`));
    await put(records);
    const first = await tails.load(ID);
    assert.ok(first);
    assert.equal(first.entries.length, 60);
    assert.equal(first.entries[0]?.id, "u120");
    assert.equal(first.hasMore, true);
    const second = await tails.load(ID, first.entries[0]?.id);
    assert.ok(second);
    assert.equal(second.entries.length, 60);
    assert.equal(second.entries[0]?.id, "u60");
    assert.equal(second.entries.at(-1)?.id, "u119");
    const third = await tails.load(ID, second.entries[0]?.id);
    assert.ok(third);
    assert.equal(third.entries.length, 60);
    assert.equal(third.entries[0]?.id, "u0");
    assert.equal(third.hasMore, false);
    assert.equal(await tails.load(ID, "不存在的锚点"), null);
  });

  test("工具调用串跨窗口仍折成一条 process；回退后的旧对话不给", async () => {
    const calls = Array.from({ length: 10 }, (_, index) => tool(`t${index}`, "x".repeat(35_000)));
    await put([user("u1"), assistant("a1", "", 10), ...calls, assistant("a2", "做完了")]);
    const page = await tails.load(ID);
    assert.ok(page);
    assert.deepEqual(
      page.entries.map((entry) => [entry.kind, entry.id, entry.steps]),
      [["user", "u1", undefined], ["process", "t9", 10], ["assistant", "a2", undefined]],
    );

    await put([
      user("old"),
      assistant("old-answer", "已经撤回的话"),
      { role: "revert", id: "revert-1", targetMessageId: "old", restored: [], timestamp: 2 },
      user("new", "重新问"),
      assistant("new-answer", "新回答"),
    ]);
    const effective = await tails.load(ID);
    assert.ok(effective);
    assert.deepEqual(effective.entries.map((entry) => entry.id), ["new", "new-answer"]);
  });
});

describe("tail.anchor：从搜索结果定位到那条", () => {
  test("锚点命中：以它开头给一页；hasMore 是「锚点之前还有条目」", async () => {
    const records = Array.from({ length: 180 }, (_, index) => user(`u${index}`, `第 ${index} 条 ${"内容".repeat(300)}`));
    await put(records);
    const middle = await tails.load(ID, undefined, "u100");
    assert.ok(middle);
    assert.equal(middle.entries[0]?.id, "u100");
    assert.equal(middle.entries.length, 60);
    assert.equal(middle.entries.at(-1)?.id, "u159");
    assert.equal(middle.hasMore, true);
    assert.equal(middle.rev, (await store.tailStat(ID))?.size);

    // 锚点靠尾：这一页到最新一条为止，条数不足 60；它之前仍有条目
    const nearTail = await tails.load(ID, undefined, "u130");
    assert.ok(nearTail);
    assert.equal(nearTail.entries[0]?.id, "u130");
    assert.equal(nearTail.entries.at(-1)?.id, "u179");
    assert.equal(nearTail.entries.length, 50);
    assert.equal(nearTail.hasMore, true);

    // 最老那一条：前面没有条目了
    const oldest = await tails.load(ID, undefined, "u0");
    assert.ok(oldest);
    assert.equal(oldest.entries[0]?.id, "u0");
    assert.equal(oldest.entries.length, 60);
    assert.equal(oldest.hasMore, false);
  });

  test("锚点落在过程条目上（一串工具调用的折叠 id）也给同一页", async () => {
    const calls = Array.from({ length: 10 }, (_, index) => tool(`t${index}`));
    await put([user("u1"), assistant("a1", "", 10), ...calls, assistant("a2", "做完了")]);
    const page = await tails.load(ID, undefined, "t9");
    assert.ok(page);
    assert.deepEqual(page.entries.map((entry) => [entry.kind, entry.id]), [["process", "t9"], ["assistant", "a2"]]);
    assert.equal(page.hasMore, true);
  });

  test("找不到锚点、文件不存在：都回 null（server 映射 not_found）", async () => {
    assert.equal(await tails.load(ID, undefined, "u0"), null, "文件不存在");
    const records = Array.from({ length: 180 }, (_, index) => user(`u${index}`, `第 ${index} 条 ${"内容".repeat(300)}`));
    await put(records);
    assert.equal(await tails.load(ID, undefined, "不存在的锚点"), null);
    // 回退掉的旧对话不在折叠后的条目里
    await put([user("old"), assistant("old-answer", "已撤回"), { role: "revert", id: "revert-1", targetMessageId: "old", restored: [], timestamp: 2 }, user("new")]);
    assert.equal(await tails.load(ID, undefined, "old"), null);
    assert.ok(await tails.load(ID, undefined, "new"));
  });

  test("锚点在 8 个窗口之外：不从头扫，回 null", async () => {
    // 每条约 12 KB，一窗（256 KB）只收得下二十几条；8 窗到不了文件头
    const records = Array.from({ length: 300 }, (_, index) => user(`u${index}`, `第 ${index} 条 ${"内容".repeat(2000)}`));
    await put(records);
    assert.equal(await tails.load(ID, undefined, "u0"), null);
    // 最近的那一窗里找得到
    const recent = await tails.load(ID, undefined, "u299");
    assert.ok(recent);
    assert.equal(recent.entries[0]?.id, "u299");
  });
});

describe("只读加法：计划清单与工具短摘要", () => {
  test("process 条目带最近一次 update_plan 的清单；steps / failed 语义不变", async () => {
    const planInput = {
      items: [
        { text: "读一下现有实现", status: "done" },
        { text: "改契约", status: "in_progress" },
        { text: "等你确认端口", status: "waiting", waitingFor: "等你确认" },
        { text: "补测试", status: "bogus" },
      ],
    };
    await put([
      user("u1"),
      assistant("a1", "", 3),
      toolOf("t1", "read", "读取完成"),
      toolOf("t2", "update_plan", "已更新计划", planInput),
      toolOf("t3", "bash", "命令失败了", {}, true),
      assistant("a2", "计划写好了"),
    ]);
    const page = await tails.load(ID);
    assert.ok(page);
    const process = page.entries.find((entry) => entry.kind === "process");
    assert.ok(process !== undefined);
    assert.equal(process.steps, 3, "工具条数不变");
    assert.equal(process.failed, 1, "失败数不变");
    assert.deepEqual(process.plan, {
      items: [
        { text: "读一下现有实现", status: "done" },
        { text: "改契约", status: "in_progress" },
        { text: "等你确认端口", status: "waiting", waitingFor: "等你确认" },
      ],
      waitingFor: "等你确认",
    });
  });

  test("工具摘要：只给名字 / 状态 / 安全首行；路径、URL、密钥字样一律不给", async () => {
    await put([
      user("u1"),
      assistant("a1", "", 5),
      toolOf("t1", "read_pdf", "读了 12 页，没有图表"),
      toolOf("t2", "read", "打开 /Users/dama/secret.txt 失败"),
      toolOf("t3", "browser_navigate", "打开 https://example.com 完成"),
      toolOf("t4", "bash", "export API_KEY=sk-live-123 成功"),
      toolOf("t5", "grep", "没找到匹配项".repeat(30)),
      assistant("a2", "好了"),
    ]);
    const page = await tails.load(ID);
    assert.ok(page);
    const tools = page.entries.find((entry) => entry.kind === "process")?.tools;
    assert.ok(tools !== undefined);
    assert.deepEqual(tools[0], { name: "read_pdf", status: "done", summary: "读了 12 页，没有图表" });
    assert.deepEqual(tools[1], { name: "read", status: "done" }, "带路径：只给 name / status");
    assert.deepEqual(tools[2], { name: "browser_navigate", status: "done" }, "带 URL：不给摘要");
    assert.deepEqual(tools[3], { name: "bash", status: "done" }, "带 key 字样：不给摘要");
    const long = tools[4]?.summary ?? "";
    assert.equal([...long].length, 60, "超长截到 60 个字符（含省略号）");
    assert.ok(long.endsWith("…"));
    // 原始结果正文一个字都不该出现在条目里
    const serialized = JSON.stringify(page.entries);
    assert.ok(!serialized.includes("secret.txt"));
    assert.ok(!serialized.includes("sk-live-123"));
  });
});

describe("assistant.delta：只给 tail.watch 了这条会话的连接", () => {
  const delta = (messageId: string, text: string): AgentEvent => ({
    type: "progress",
    sessionId: ID,
    progress: { type: "assistant_delta", messageId, contentIndex: 0, kind: "text", delta: text },
  });
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  test("50ms 合并：一次窗口只发一帧，seq 从 1 起；换 messageId 重置 seq", async () => {
    const frames: { messageId: string; seq: number; delta: string }[] = [];
    const unwatch = tails.watch(ID, () => undefined, (_id, messageId, seq, text) => frames.push({ messageId, seq, delta: text }));
    tails.onAgentEvent(delta("m1", "你"));
    tails.onAgentEvent(delta("m1", "好"));
    tails.onAgentEvent(delta("m1", "呀"));
    await wait(80);
    assert.deepEqual(frames, [{ messageId: "m1", seq: 1, delta: "你好呀" }], "三帧合并成一帧");
    tails.onAgentEvent(delta("m1", "再"));
    await wait(80);
    assert.deepEqual(frames[1], { messageId: "m1", seq: 2, delta: "再" });
    tails.onAgentEvent(delta("m2", "新"));
    await wait(80);
    assert.deepEqual(frames[2], { messageId: "m2", seq: 1, delta: "新" }, "换了一条回答，seq 重新从 1 起");
    unwatch();
  });

  test("没人看这条会话、或只是 thinking 增量：都不发", async () => {
    const frames: number[] = [];
    // 没有任何 watch：不攒、不发
    tails.onAgentEvent(delta("m1", "没人看"));
    await wait(80);
    assert.equal(frames.length, 0);
    const unwatch = tails.watch(ID, () => undefined, () => frames.push(1));
    tails.onAgentEvent({ type: "progress", sessionId: ID, progress: { type: "assistant_delta", messageId: "m1", contentIndex: 0, kind: "thinking", delta: "想" } });
    await wait(80);
    assert.equal(frames.length, 0, "思考增量不发");
    unwatch();
  });

  test("回答落定时先把攒着的尾巴发掉（不等 50ms），终态仍以 tail.changed 为准", async () => {
    const frames: string[] = [];
    const revs: number[] = [];
    const unwatch = tails.watch(
      ID,
      (_id, rev) => revs.push(rev),
      (_id, _messageId, _seq, text) => frames.push(text),
    );
    await put([user("u1")]);
    const settled = assistant("a1", "最终回答");
    await appendFile(log, `${JSON.stringify(settled)}\n`);
    tails.onAgentEvent(delta("m1", "最终回"));
    tails.onAgentEvent({ type: "progress", sessionId: ID, progress: { type: "item_finished", item: settled } });
    assert.deepEqual(frames, ["最终回"], "不等 50ms，落定前先发掉");
    await wait(500);
    assert.equal(revs.length, 1, "tail.changed 照旧发一次真实的 rev");
    unwatch();
  });
});

describe("tail.changed：只对真正落盘的尾部变化推新 rev", () => {
  test("title / stats 不造 rev；终态记录后按文件大小推；重复事件不重复推", async () => {
    await put([user("u1")]);
    const initial = await tails.load(ID);
    assert.ok(initial);
    const pushes: number[] = [];
    const unwatch = tails.watch(ID, (_id, rev) => pushes.push(rev));

    tails.onAgentEvent({ type: "title", sessionId: ID, title: "改名" });
    await waitFlush();
    assert.deepEqual(pushes, []);
    const appended = assistant("a1", "新回答");
    await appendFile(log, `${JSON.stringify(appended)}\n`);
    // stats 本身不是转录记录：即使文件恰好变了，也只标脏由终态事件负责，避免无 record 的 stats 推空变化
    tails.onAgentEvent({ type: "stats", sessionId: ID, stats: {} } as AgentEvent);
    await waitFlush();
    assert.deepEqual(pushes, []);

    tails.onAgentEvent({ type: "progress", sessionId: ID, progress: { type: "item_finished", item: appended } });
    await waitFlush();
    assert.deepEqual(pushes, [(await store.tailStat(ID))?.size]);
    tails.onAgentEvent({ type: "progress", sessionId: ID, progress: { type: "item_finished", item: appended } });
    await waitFlush();
    assert.equal(pushes.length, 1);

    const nextUser = user("u2", "下一句");
    await appendFile(log, `${JSON.stringify(nextUser)}\n`);
    tails.onAgentEvent({ type: "progress", sessionId: ID, progress: { type: "item_started", item: nextUser } });
    await waitFlush();
    assert.equal(pushes.length, 2);
    assert.equal(pushes[1], (await store.tailStat(ID))?.size);
    unwatch();
  });
});
