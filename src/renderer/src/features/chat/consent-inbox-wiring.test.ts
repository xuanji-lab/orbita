/**
 * G 全局待答提示的接线门（与 handoff-banner-wiring.test.ts 同一条纪律）：
 * 纯状态机 / 纯函数在各自测试里测；这里钉住「事件 → 槽 → 全局提示 → 切会话」这条链
 * 没有一处断掉——真实 Electron/CDP 验收另做。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const appFile = join(here, "..", "..", "App.tsx");

async function source(name: string): Promise<string> {
  return readFile(join(here, name), "utf8");
}

describe("后台会话授权提问的全局待答提示", () => {
  test("App 从引擎全量槽汇总待答项，渲染在 pane-main 顶层（不随视图切换消失）", async () => {
    const app = await readFile(appFile, "utf8");
    assert.match(app, /pendingConsentAsks as pendingConsentAsksOf/);
    assert.match(app, /pendingConsentAsksOf\(engine\.states\)/);
    assert.match(app, /<ComputerUseConsentInbox/);
    assert.match(app, /pending=\{pendingConsentItems\}/);
    const inbox = app.indexOf("<ComputerUseConsentInbox");
    const popHost = app.indexOf("pane-pop-host", inbox);
    assert.ok(inbox >= 0 && popHost > inbox, "全局提示在主槽里、与当前会话内容无关");
  });

  test("点「去处理」会退出设置盖层并切到那条会话（排队逐条回答）", async () => {
    const app = await readFile(appFile, "utf8");
    const idx = app.indexOf("<ComputerUseConsentInbox");
    const block = app.slice(idx, idx + 400);
    assert.match(block, /setOverlay\(null\)/);
    assert.match(block, /session\.openSession\(id\)/);
  });

  test("全局提示列出每条待答会话、标注当前会话，非当前项可切换", async () => {
    const inbox = await source("ComputerUseConsentInbox.tsx");
    assert.match(inbox, /role="status"/);
    assert.match(inbox, /aria-live="polite"/);
    assert.match(inbox, /props\.pending\.map/);
    assert.match(inbox, /props\.onOpen\(item\.sessionId\)/);
    assert.match(inbox, /consentInboxCurrent/);
    assert.match(inbox, /consentInboxTitle\(props\.pending\.length\)/);
  });

  test("当前会话仍保留输入框上方的兜底确认行（切过去就能答，不会静默超时）", async () => {
    const view = await source("ChatView.tsx");
    assert.match(view, /<ComputerUseConsentAskFallback\s*\/>/);
    assert.match(view, /ask: consentAsk/);
  });
});
