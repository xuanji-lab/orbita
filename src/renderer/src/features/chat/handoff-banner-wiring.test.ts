/**
 * 全局交接 banner 的**接线门**（PR7，方案 1）。
 *
 * 为什么不渲染组件：renderer 的 node --test 不加载 .tsx（与其它组件测试同一约束）。
 * 状态机在 session-states.test.ts 里逐条测；这里只钉住「事件 → 状态 → banner →
 * answerHandoff IPC」这条链没有一处断掉——独立验收会做真实 Electron/CDP。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { HANDOFF_RESULT_VISIBLE_MS, handoffResultRemainingMs } from "./handoff-result-visibility.ts";

const here = dirname(fileURLToPath(import.meta.url));

async function source(name: string): Promise<string> {
  return readFile(join(here, name), "utf8");
}

describe("沙箱交接 banner 的接线", () => {
  test("ChatView 把当前会话的 handoff / result / answer 传给 banner（输入框上方，不依赖 ToolLine）", async () => {
    const view = await source("ChatView.tsx");
    assert.match(view, /<ComputerUseHandoffBanner/);
    assert.match(view, /handoff=\{session\.computerUseHandoff\}/);
    assert.match(view, /result=\{session\.computerUseHandoffResult\}/);
    assert.match(view, /onAnswer=\{session\.answerComputerUseHandoff\}/);
    // 它在 composer 之前、和 ConsentStatusLine 同一块「输入框上方」区域
    const banner = view.indexOf("<ComputerUseHandoffBanner");
    const composer = view.indexOf("{composer}", banner);
    assert.ok(banner >= 0 && composer > banner, "banner 必须在 composer 之前渲染");
  });

  test("结局只在事件 at 之后 4 秒内新鲜；过期后切回旧会话不再重放", () => {
    assert.equal(HANDOFF_RESULT_VISIBLE_MS, 4_000);
    const at = 1_000;
    assert.equal(handoffResultRemainingMs(at, at), 4_000);
    assert.equal(handoffResultRemainingMs(at, at + 3_999), 1);
    assert.equal(handoffResultRemainingMs(at, at + 4_000), 0);
    assert.equal(handoffResultRemainingMs(at, at + 60_000), 0);
    // 时钟回拨不把窗口放大到超过 4 秒
    assert.equal(handoffResultRemainingMs(at, at - 500), 4_000);
  });

  test("banner 用 result.at + Date.now() 算剩余时间，过期不显示；剩余时间交给定时器", async () => {
    const banner = await source("ComputerUseHandoffBanner.tsx");
    assert.match(banner, /handoffResultRemainingMs\(props\.result\.at, Date\.now\(\)\)/);
    assert.match(banner, /if \(remaining <= 0\)/);
    assert.match(banner, /setTimeout\([\s\S]*?, remaining\)/);
    // 新卡挂起时优先渲染新卡（不会被旧结局覆盖）
    assert.match(banner, /const showResult = pending === null && result !== null/);
  });

  test("banner 的按钮分别调用 onAnswer(done) / onAnswer(cancelled)", async () => {
    const banner = await source("ComputerUseHandoffBanner.tsx");
    assert.match(banner, /onAnswer\(pending\.handoffId, "done"\)/);
    assert.match(banner, /onAnswer\(pending\.handoffId, "cancelled"\)/);
    assert.match(banner, /handoffWaiting/);
    assert.match(banner, /handoffHandedBack/);
  });

  test("useChatSession 把回答送到 answerHandoff IPC，并把两个槽位暴露给视图", async () => {
    const hook = await source("useChatSession.ts");
    assert.match(hook, /api\.computerUse\.answerHandoff\(handoffId, answer\)/);
    assert.match(hook, /computerUseHandoff: entry\.computerUseHandoff/);
    assert.match(hook, /computerUseHandoffResult: entry\.computerUseHandoffResult/);
    assert.match(hook, /answerComputerUseHandoff: engine\.answerComputerUseHandoff/);
  });
});
