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
