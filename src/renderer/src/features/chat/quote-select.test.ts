import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { findQuoteSource, locateQuote, nthUserMessageId, quoteFromSelection } from "./quote-select.ts";
import { composeQuotedMessage } from "../../../../shared/quote.ts";
import { QUOTE_MAX_CHARS } from "../../../../shared/quote.ts";

const user = (id: string): TranscriptItem => ({ id, role: "user", content: [{ type: "text", text: "q" }], timestamp: 1 });
const reply = (id: string, status: "complete" | "streaming" = "complete"): TranscriptItem =>
  ({
    id,
    role: "assistant",
    content: [{ type: "text", text: "a" }],
    model: { provider: "p", id: "m" },
    timestamp: 2,
    status,
    ...(status === "complete" ? { stopReason: "stop" } : {}),
  }) as TranscriptItem;

const transcript = [user("u1"), reply("a1"), user("u2"), reply("a2"), reply("a3", "streaming")];

describe("quoteFromSelection", () => {
  test("轮号按用户消息计：用户消息是自己那轮，回复属于前一条用户消息的轮", () => {
    assert.equal(quoteFromSelection(transcript, "u1", "user", "x")?.turn, 1);
    assert.equal(quoteFromSelection(transcript, "a1", "assistant", "x")?.turn, 1);
    assert.equal(quoteFromSelection(transcript, "u2", "user", "x")?.turn, 2);
    assert.equal(quoteFromSelection(transcript, "a2", "assistant", "x")?.turn, 2);
  });

  test("流式中的回复、不在转录里的消息、角色对不上、空选区都不成引用", () => {
    assert.equal(quoteFromSelection(transcript, "a3", "assistant", "x"), null);
    assert.equal(quoteFromSelection(transcript, "nope", "assistant", "x"), null);
    assert.equal(quoteFromSelection(transcript, "u1", "assistant", "x"), null);
    assert.equal(quoteFromSelection(transcript, "a1", "assistant", "  \n "), null);
  });

  test("文本规整并截到上限，截过的带标记", () => {
    const quote = quoteFromSelection(transcript, "a1", "assistant", `  ${"字".repeat(QUOTE_MAX_CHARS + 1)}  `);
    assert.equal(quote?.truncated, true);
    assert.equal(Array.from(quote?.text ?? "").length, QUOTE_MAX_CHARS);
    assert.equal(quoteFromSelection(transcript, "a1", "assistant", "短")?.truncated, undefined);
  });
});

describe("locateQuote", () => {
  test("跨文本节点、忽略空白差异地找到起止", () => {
    // DOM 里是「标题」「\n  」「第一段正文」三个节点，划选规整后是「标题\n第一段」
    const at = locateQuote(["标题", "\n  ", "第一段正文"], "标题\n第一段");
    assert.deepEqual(at, { start: { node: 0, offset: 0 }, end: { node: 2, offset: 3 } });
  });

  test("找不到或引用全是空白时返回 null", () => {
    assert.equal(locateQuote(["abc"], "xyz"), null);
    assert.equal(locateQuote(["abc"], "  "), null);
  });
});

describe("findQuoteSource", () => {
  const u = (id: string, text: string): TranscriptItem => ({ id, role: "user", content: [{ type: "text", text }], timestamp: 1 });
  const a = (id: string, text: string): TranscriptItem =>
    ({
      id,
      role: "assistant",
      content: [{ type: "text", text }],
      model: { provider: "p", id: "m" },
      timestamp: 2,
      status: "complete",
      stopReason: "stop",
    }) as TranscriptItem;
  const log = [
    u("u1", "第一问"),
    a("a1", "同一句话 出现在第一轮"),
    u("u2", composeQuotedMessage([{ text: "同一句话", messageId: "", role: "assistant", turn: 1 }], "1. 为什么")),
    a("a2", "同一句话 也出现在第二轮"),
  ];

  test("输入框里带着的 id 在转录里就直接用", () => {
    assert.equal(findQuoteSource(log, { text: "随便", messageId: "a2", role: "assistant", turn: 2 }), "a2");
  });

  test("没有 id 按轮号 + 角色 + 原文找；同一句话出现在两轮时，轮号决定是哪条", () => {
    assert.equal(findQuoteSource(log, { text: "同一句话", messageId: "", role: "assistant", turn: 2 }), "a2");
    assert.equal(findQuoteSource(log, { text: "同一句话", messageId: "", role: "assistant", turn: 1 }), "a1");
  });

  test("空白差异不影响；用户消息只比用户自己的话，不把引用的引用当出处", () => {
    assert.equal(findQuoteSource(log, { text: "出现在\n第一轮", messageId: "", role: "assistant", turn: 1 }), "a1");
    assert.equal(findQuoteSource(log, { text: "同一句话", messageId: "", role: "user", turn: 2 }), null);
    assert.equal(findQuoteSource(log, { text: "为什么", messageId: "", role: "user", turn: 2 }), "u2");
  });

  test("找不到、文件引用都返回 null", () => {
    assert.equal(findQuoteSource(log, { text: "没说过", messageId: "", role: "assistant" }), null);
    assert.equal(findQuoteSource(log, { text: "同一句话", messageId: "", role: "user", filePath: "/a.md" }), null);
  });
});

describe("nthUserMessageId", () => {
  test("按用户消息数轮，越界与非法轮号返回 null", () => {
    assert.equal(nthUserMessageId(transcript, 1), "u1");
    assert.equal(nthUserMessageId(transcript, 2), "u2");
    assert.equal(nthUserMessageId(transcript, 3), null);
    assert.equal(nthUserMessageId(transcript, 0), null);
    assert.equal(nthUserMessageId(transcript, 1.5), null);
  });
});

describe("findQuoteSource：不是这条对话里的引用不在这里找", () => {
  test("出自我另一条对话、出自队友会话的，哪怕这里有一样的话也不跳", () => {
    const transcript: TranscriptItem[] = [{ id: "u1", role: "user", content: [{ type: "text", text: "先跑小样本" }], timestamp: 1 }];
    const base = { text: "先跑小样本", messageId: "", role: "user" as const, turn: 1 };
    assert.equal(findQuoteSource(transcript, base), "u1");
    assert.equal(findQuoteSource(transcript, { ...base, task: { id: "s-2", title: "t" } }), null);
    assert.equal(findQuoteSource(transcript, { ...base, session: { ref: "cloud:h/w/s", owner: null, title: "t" } }), null);
  });
});
