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
