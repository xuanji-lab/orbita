import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

/** 从当前工作目录读真实源：同一测试在 main 上必须红，证明不是永远为真的静态检查。 */
const read = (path: string): string => readFileSync(join(process.cwd(), "src/renderer/src", path), "utf8");

describe("chat tabs：真实调用链", () => {
  it("App 的活动会话来自标签槽，设置页只挂起重型视图而不卸标签", () => {
    const app = read("App.tsx");
    assert.match(app, /<ChatTabs/);
    assert.match(app, /chatTabViewStore\.get\(activeChatTabKey\)/);
    assert.match(app, /suspended=\{overlay !== null\}/);
    assert.match(app, /mainSession=\{mainSession\}/);
  });

  it("每枚额外标签一个查看槽，离屏只留轻量列壳，横滚与滑块用共用件", () => {
    const tabs = read("features/chat/ChatTabs.tsx");
    const top = read("features/chat/ChatTopTabs.tsx");
    assert.match(tabs, /useSessionView\(props\.engine, `chat-tab:\$\{props\.tab\.key\}`\)/);
    assert.match(tabs, /useHScroll\(null, \[order, columns\], \{ wheel: "shift" \}\)/);
    assert.match(tabs, /<HScrollBar target=\{contentScroll\.element\}/);
    assert.match(tabs, /index >= range\.start && index < range\.end/);
    assert.match(tabs, /activeIndex: tabs\.findIndex/);
    assert.match(tabs, /<CollapsedChatTab/);
    assert.match(tabs, /<ChatTopTabsPortal/);
    assert.doesNotMatch(tabs, /className="chat-tabs-bar"/, "标签不再占 ChatView 内容内部一行");
    assert.match(top, /searchPlaceholder=\{t\.chatTabs\.searchTasks\}/);
  });
});
