import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { SessionMeta } from "@shared/session";
import { collapseTaskTags } from "../../../../shared/task-ref.ts";
import { zh } from "../../messages-zh.ts";
import { chatHandoffBlock, handoffAnchorOf, handoffMarksOf, handoffPrompt } from "./chat-handoff.ts";

const CHAT = "aaaaaaaa-1111-4111-8111-111111111111";

function user(id: string, text: string): TranscriptItem {
  return { id, role: "user", content: [{ type: "text", text }], timestamp: 0 } as TranscriptItem;
}

function said(id: string, text: string, status = "complete"): TranscriptItem {
  return { id, role: "assistant", content: [{ type: "text", text }], timestamp: 0, status } as TranscriptItem;
}

function meta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: id,
    titleSource: "user",
    cwd: "/w",
    workspaceId: "ws",
    providerId: "p",
    modelId: "m",
    mode: "skip",
    thinkingLevel: "medium",
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    stats: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe("聊天转交", () => {
  test("锚点是最后一条落定的回答；还在回答、或还没有回答时没有锚点", () => {
    const done = [user("u1", "问"), said("a1", "答"), user("u2", "再问"), said("a2", "再答")];
    assert.equal(handoffAnchorOf(done, false), "a2");
    assert.equal(handoffAnchorOf([user("u1", "问")], false), null);
    assert.equal(handoffAnchorOf([...done, user("u3", "三问"), said("a3", "流", "streaming")], true), "a2");
    assert.equal(handoffAnchorOf([], false), null);
  });

  test("聊天有工具活动：读文件那一步落定之后的那条回答是锚点，调用还没回来的那条不是", () => {
    const call = (id: string, text: string, callId: string): TranscriptItem =>
      ({ id, role: "assistant", content: [{ type: "text", text }, { type: "toolCall", toolCallId: callId, toolName: "read_pdf", input: { path: "/a.pdf" } }], timestamp: 0, status: "complete" }) as TranscriptItem;
    const result = (id: string, callId: string): TranscriptItem =>
      ({ id, role: "tool", toolCallId: callId, toolName: "read_pdf", input: { path: "/a.pdf" }, content: [{ type: "text", text: "p1" }], timestamp: 0, status: "complete", isError: false }) as TranscriptItem;
    const settled = [user("u1", "读附件"), call("a1", "先读一下。", "c1"), result("t1", "c1"), said("a2", "第 3 节讲的是…")];
    assert.equal(handoffAnchorOf(settled, false), "a2");
    assert.equal(handoffAnchorOf([user("u1", "读附件"), call("a1", "先读一下。", "c1")], false), null);
    assert.equal(handoffAnchorOf([user("u1", "读附件"), call("a1", "读完了，结论在下面。", "c1"), result("t1", "c1")], false), "a1", "与回答下面那一行同一个锚点");
  });

  test("第一句是聊天的引用加补的那句；气泡里折回一个引用胶囊；没补就用兜底句", () => {
    const chat = { id: CHAT, title: "要不要换数据库" };
    const text = handoffPrompt(chat, "  先列出迁移要动的表 ", "接着做");
    assert.match(text, new RegExp(`<referenced_task id="${CHAT}" title="要不要换数据库" />`));
    assert.match(text, /先列出迁移要动的表$/);
    const collapsed = collapseTaskTags(text);
    assert.deepEqual(collapsed.tasks, [chat]);
    assert.match(handoffPrompt(chat, "   ", "接着做"), /接着做$/);
  });

  test("转交记号按回答分组、组内按先后；别的聊天转出来的、普通任务都不算", () => {
    const sessions = [
      meta("t2", { createdAt: 20, fromChat: { chatId: CHAT, afterItemId: "a1" } }),
      meta("t1", { createdAt: 10, fromChat: { chatId: CHAT, afterItemId: "a1" } }),
      meta("t3", { createdAt: 30, fromChat: { chatId: CHAT, afterItemId: "a2" } }),
      meta("other", { fromChat: { chatId: "bbbbbbbb-2222-4222-8222-222222222222", afterItemId: "a1" } }),
      meta("plain"),
    ];
    const marks = handoffMarksOf(sessions, CHAT);
    assert.deepEqual([...marks.keys()].sort(), ["a1", "a2"]);
    assert.deepEqual(marks.get("a1")?.map((m) => m.id), ["t1", "t2"]);
    assert.deepEqual(marks.get("a2")?.map((m) => m.id), ["t3"]);
  });
});

describe("侧栏菜单里转交点不点得了", () => {
  test("开着的那条：找得到回答就能点；还在回答 / 一条回答都没有就说原因", () => {
    assert.equal(chatHandoffBlock({ open: true, anchor: "a1", replying: false }, zh), null);
    assert.equal(chatHandoffBlock({ open: true, anchor: null, replying: true }, zh), zh.chat.handoffWaitReply);
    assert.equal(chatHandoffBlock({ open: true, anchor: null, replying: false }, zh), zh.chat.handoffNeedsReply);
  });

  test("没开着的：正在回答就灰；有没有回答看不到，放行（打开后小表自己在找到回答前不让确认）", () => {
    assert.equal(chatHandoffBlock({ open: false, anchor: null, replying: true }, zh), zh.chat.handoffWaitReply);
    assert.equal(chatHandoffBlock({ open: false, anchor: null, replying: false }, zh), null);
  });
});
