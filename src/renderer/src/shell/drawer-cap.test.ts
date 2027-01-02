/**
 * 辅助对话的页头住顶部右栏胶囊（2026-11-07）的结构守卫：面板里不再有自己的标签行与
 * 卡内标题行，会话信息（名字 / 改名）仍然可达——只是搬到了胶囊里，
 * 且与主会话胶囊用的是同一批组件，不是另造一套。标签增删的纯逻辑在 drawer-state.test.ts，
 * 滚轮换算在 h-scroll.test.ts。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSource } from "../../../shared/source-text.test-util.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): string => readSource(join(HERE, name));

const drawer = read("Drawer.tsx");
const cap = read("DrawerCap.tsx");
const session = read("SessionCapsule.tsx");
const css = read("toolbar.css");

test("面板里不再画自己的标签行；ChatView 去掉卡内标题行", () => {
  assert.ok(!drawer.includes("drawer-tabs"), "Drawer 又画了 .drawer-tabs 一行");
  assert.ok(!read("../styles.css").includes(".drawer-tab"), "styles.css 里还留着 .drawer-tab* 的死样式");
  assert.match(drawer, /<ChatView[\s\S]*?\bbareHeader\b[\s\S]*?\/>/, "辅助对话的 ChatView 没传 bareHeader");
});

test("标题信息仍可达：胶囊用主会话胶囊同一批组件（改名、拖标题）；会话 id 哪儿都不摆", () => {
  assert.match(cap, /<CapTitle[\s\S]*?onRename=/, "DrawerCap 没接改名");
  assert.match(cap, /<CapTitle[\s\S]*?drag=/, "DrawerCap 的标题拖不动");
  assert.doesNotMatch(cap, /CapSessionId|shortId/, "DrawerCap 又摆了会话 id");
  assert.doesNotMatch(session, /CapSessionId|shortId/, "SessionCapsule 又摆了会话 id");
  assert.doesNotMatch(css, /\.cap-sid\b|\.cap-toast\b/, "toolbar.css 里还留着会话 id 的死样式");
  assert.doesNotMatch(cap, /CapCompletion/, "完成键已删，DrawerCap 不该再摆");
  // 主会话胶囊是同一批组件的另一个消费者——不是复制粘贴
  assert.match(session, /<CapTitle /, "SessionCapsule 没用 CapTitle");
  assert.match(session, /<CapTitle [^>]*drag=/, "SessionCapsule 的标题拖不动");
  assert.doesNotMatch(session, /CapCompletion/, "完成键已删，SessionCapsule 不该再摆");
  // Drawer 把改名接到抽屉槽上
  assert.match(drawer, /renameSession\(realTab, title\)/, "Drawer 没把改名接到抽屉槽");
});

test("胶囊里的标签区：横滚走共用 hook，「+」在滚动区外永远可见，激活的有自己的关闭出口", () => {
  assert.match(cap, /useHScroll\(/);
  assert.match(cap, /className="cap-dtabs h-scroll/);
  // 「+」在标签区（overflow）之外
  assert.match(cap, /<\/div>\s*\)\}\s*<PanelIconButton title=\{t\.drawer\.newTab\}/, "「+」被放进了滚动区里");
  assert.match(cap, /onClick=\{props\.onCloseActive\}/);
  // 悬停才显形的 × 必须在左段里（挤的是标题），不能在标签区左边挤标签区
  assert.match(cap, /<div className="cap-dseg no-drag">[\s\S]*?cap-dclose[\s\S]*?<\/div>\s*<span className="cap-grow"/, "关闭当前这条的 × 跑出了左段，悬停会把标签区挤歪");
  assert.match(css, /\.cap-dtabs\s*\{[^}]*flex:\s*0 0 auto/s, "标签区又会 shrink 了——悬停显形小键会让它的宽度变化");
  // 窄栏让位顺序：左段保底 72、标签区封顶 38%
  assert.match(css, /\.cap-dtabs\s*\{[^}]*max-width:\s*38%/s);
  assert.match(css, /\.cap-dseg\s*\{[^}]*min-width:\s*72px/s);
});

test("工作区选择条与胶囊标签区共用一份滚动 hook", () => {
  assert.match(read("WorkspaceFilterBar.tsx"), /useHScroll\(/);
});

test("新任务：激活即回首页；拿到真 id 以「正激活新任务页」为判据（占位从不落盘，按占位判永远不触发）", () => {
  assert.match(drawer, /if \(tab === NEW_TASK_TAB\) \{[\s\S]*?props\.view\.newTask\(\)/, "激活新任务页没让抽屉槽回首页");
  assert.match(drawer, /activeTab !== NEW_TASK_TAB\) return;\s*props\.onDockedChange\(adoptNewTab\(props\.docked, id\)\)/);
  assert.ok(!/docked\.includes\(NEW_TASK_TAB\)\) return;/.test(drawer), "又按「docked 里有 new 占位」判了——占位被 onDockedChange 滤掉，这一步永远不触发");
});

test("右栏与子会话面板里的 ChatView 也接上打开引用：气泡里的引用块与主区一样点得开", () => {
  assert.match(drawer, /<ChatView[\s\S]*?onOpenLinkedSession=\{props\.onOpenLinkedSession\}[\s\S]*?\/>/, "辅助对话的 ChatView 没接 onOpenLinkedSession");
  const sub = read("../features/chat/SubSessionsPanel.tsx");
  assert.match(sub, /<ChatView[\s\S]*?onOpenLinkedSession=\{props\.onOpenLinkedSession\}[\s\S]*?\/>/, "子会话面板的 ChatView 没接 onOpenLinkedSession");
  const app = read("../App.tsx");
  const element = (name: string): string => {
    const start = app.indexOf(`<${name}\n`);
    assert.ok(start >= 0, `App 里找不到 <${name}`);
    return app.slice(start, app.indexOf("\n                />", start));
  };
  assert.match(element("Drawer"), /onOpenLinkedSession=\{openLinkedSession\}/, "App 没把 openLinkedSession 交给 Drawer");
  assert.match(element("SubSessionsPanel"), /onOpenLinkedSession=\{openLinkedSession\}/, "App 没把 openLinkedSession 交给子会话面板");
});
