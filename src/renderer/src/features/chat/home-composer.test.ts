import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { TextQuote } from "../../../../shared/quote.ts";
import { askQuoteOf, seedAskDraft, type AskCard } from "../remote/ask-orbita.ts";
import { homeKeyOf, nextHomeComposer } from "./home-composer.ts";

const PREFILL = "这一步报了这个错，怎么办？";
const card = (text: string, hasError = true): AskCard => ({ title: "互联 · 线路", text, hasError });
const seed = (next: AskCard) => (current: { draft: string; quotes: readonly TextQuote[] }) => seedAskDraft(current, next, [PREFILL], PREFILL);
const other: TextQuote = { text: "别的引用", messageId: "m1", role: "assistant" };

describe("首页输入框按问璇玑的卡改写", () => {
  it("第一次：空的首页放进卡与预填，写回首页自己的键", () => {
    const next = nextHomeComposer("drawer", new Map(), new Map(), seed(card("电脑：gpu-lab")));
    strictEqual(next.key, homeKeyOf("drawer"));
    strictEqual(next.key, "home:drawer");
    strictEqual(next.draft, PREFILL);
    deepStrictEqual(next.quotes, [askQuoteOf(card("电脑：gpu-lab"))]);
  });

  it("再点一次、还没发：旧卡换成新卡，人写的字与别的引用不动", () => {
    const key = homeKeyOf("drawer");
    const drafts = new Map([[key, { text: "我按提示填好了，还是不行" }]]);
    const quotes = new Map([[key, [other, askQuoteOf(card("旧的"))]]]);
    const next = nextHomeComposer("drawer", drafts, quotes, seed(card("新的")));
    strictEqual(next.draft, "我按提示填好了，还是不行");
    deepStrictEqual(next.quotes, [other, askQuoteOf(card("新的"))]);
  });

  it("再点一次、草稿还是原样的预填：照这一页有没有错换（没错就清空）", () => {
    const key = homeKeyOf("drawer");
    const next = nextHomeComposer("drawer", new Map([[key, { text: PREFILL }]]), new Map([[key, [askQuoteOf(card("旧的"))]]]), seed(card("没错了", false)));
    strictEqual(next.draft, "");
    deepStrictEqual(next.quotes, [askQuoteOf(card("没错了", false))]);
  });

  it("上一段已经发出去（首页的草稿与引用随发送清空）：拿到的是一段全新的，只有这张卡", () => {
    const sentSessionDraft = new Map([["s-123", { text: "" }]]);
    const next = nextHomeComposer("drawer", sentSessionDraft, new Map(), seed(card("这次的")));
    strictEqual(next.draft, PREFILL);
    deepStrictEqual(next.quotes, [askQuoteOf(card("这次的"))]);
  });

  it("只读本槽首页的键：别的槽、别的会话的草稿不掺进来", () => {
    const drafts = new Map([["home:main", { text: "主槽的字" }], ["s-1", { text: "会话里的字" }]]);
    const next = nextHomeComposer("drawer", drafts, new Map([["home:main", [other]]]), seed(card("卡")));
    strictEqual(next.draft, PREFILL);
    deepStrictEqual(next.quotes, [askQuoteOf(card("卡"))]);
  });
});
