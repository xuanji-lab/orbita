/**
 * 没等到结果的工具调用的措辞（unanswered-calls.ts）：三种说法各是什么；不提供 context 时（本地会话）与以前一字不差。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleContext } from "../../locale.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { unansweredWording, UnansweredCallsContext, useUnansweredWording, type UnansweredCalls } from "./unanswered-calls.ts";

describe("unansweredWording", () => {
  test("by-you：同以前——「被你打断」「已中断 · 未执行」「N 个已中断」，划掉的圈", () => {
    for (const t of [en, zh]) {
      const w = unansweredWording("by-you", t);
      assert.equal(w.head, t.chat.processInterrupted);
      assert.equal(w.step, t.chat.toolInterrupted);
      assert.equal(w.count(3), t.chat.interruptedCount(3));
      assert.equal(w.icon, "circle-off");
    }
    assert.equal(unansweredWording("by-you", zh).head, "被你打断");
    assert.equal(unansweredWording("by-you", en).head, "Interrupted by you");
  });

  test("ended：断了，但不说是你——组头「已中断」，没有「你」", () => {
    assert.equal(unansweredWording("ended", zh).head, "已中断");
    assert.equal(unansweredWording("ended", en).head, "Interrupted");
    for (const t of [en, zh]) {
      const w = unansweredWording("ended", t);
      assert.ok(w.head !== null && !w.head.includes("你") && !/\byou\b/i.test(w.head));
      assert.ok(!w.step.includes("你") && !/\byou\b/i.test(w.step));
      assert.equal(w.icon, "circle-off");
    }
  });

  test("unseen：不说怎么收场——组头没有那一句，那一步是「上次看到时还没有结果」，虚线圈", () => {
    const z = unansweredWording("unseen", zh);
    assert.equal(z.head, null);
    assert.equal(z.step, "上次看到时还没有结果");
    assert.equal(z.icon, "circle-dashed");
    const e = unansweredWording("unseen", en);
    assert.equal(e.head, null);
    for (const w of [z, e]) {
      for (const text of [w.step, w.count(2)]) {
        assert.ok(!/中断|打断|interrupt/i.test(text), text);
        assert.ok(!text.includes("你") && !/\byou\b/i.test(text), text);
      }
    }
  });
});

describe("UnansweredCallsContext", () => {
  function Probe(): ReturnType<typeof createElement> {
    const w = useUnansweredWording();
    return createElement("span", null, `${w.head ?? "-"}|${w.step}|${w.count(2)}|${w.icon}`);
  }
  const render = (locale: "en" | "zh", mode: UnansweredCalls | null): string => {
    const probe = createElement(Probe);
    const inner = mode === null ? probe : createElement(UnansweredCallsContext.Provider, { value: mode }, probe);
    return renderToStaticMarkup(createElement(LocaleContext.Provider, { value: locale }, inner));
  };

  test("本地会话不提供 context：取 by-you，渲染出来与以前的文案一字不差", () => {
    assert.equal(render("zh", null), `<span>被你打断|${zh.chat.toolInterrupted}|${zh.chat.interruptedCount(2)}|circle-off</span>`);
    assert.equal(render("en", null), `<span>Interrupted by you|${en.chat.toolInterrupted}|${en.chat.interruptedCount(2)}|circle-off</span>`);
    assert.equal(render("zh", null), render("zh", "by-you"));
  });

  test("远程会话提供什么就说什么", () => {
    assert.equal(render("zh", "unseen"), `<span>-|上次看到时还没有结果|${zh.chat.unseenCount(2)}|circle-dashed</span>`);
    assert.ok(render("zh", "ended").startsWith("<span>已中断|"));
  });
});
