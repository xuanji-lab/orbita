/**
 * 功能开关在界面上的入口：每个入口都要读自己那张卡的开关。
 *
 * 组件是 .tsx，node --test 载不进来；这里钉住源码里的判断式，谁把某个入口的开关判断删掉或换错了卡，
 * 这里就红。设置面两张页的版式（功能页是卡片墙、偏好页是设置行）也一并钉住。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readSource } from "../../shared/source-text.test-util.ts";

const read = (path: string): string => readSource(new URL(path, import.meta.url));

const app = read("./App.tsx");
const sidebar = read("./shell/Sidebar.tsx");
const rightRail = read("./shell/RightRail.tsx");
const wakeLine = read("./features/automation/AutomationWakeLine.tsx");
const toolLine = read("./features/automation/AutomationToolLine.tsx");
const memoryLibrary = read("./features/memory/MemoryLibraryView.tsx");
const settingsView = read("./features/settings/SettingsView.tsx");
const chatView = read("./features/chat/ChatView.tsx");
const chatStatus = read("./features/context/ChatStatus.tsx");
const filesPanel = read("./features/files/FilesPanel.tsx");
const reviewPanel = read("./features/review/ReviewPanel.tsx");
const onboarding = read("./features/onboarding/OnboardingView.tsx");
const board = read("./features/board/BoardWeekView.tsx");
const featuresPage = read("./features/settings/FeaturesSettings.tsx");
const preferencesPage = read("./features/settings/PreferencesSettings.tsx");

/** 判断式后面紧跟的那一段源码里要出现 marker（入口确实挂在这个判断下） */
function gated(source: string, guard: RegExp, marker: string, within = 400): void {
  const match = guard.exec(source);
  assert.ok(match, `没找到判断式 ${guard}`);
  const after = source.slice(match.index, match.index + within);
  assert.ok(after.includes(marker), `${guard} 后面没有 ${marker}`);
}

describe("可见终端关了：设置里的「在终端里跑」退回复制", () => {
  it("RunInTerminalContext 只在终端开着时给出运行函数", () => {
    assert.match(app, /<RunInTerminalContext\.Provider value=\{terminalOn \? runCommandInTerminal : null\}>/);
    assert.match(app, /const terminalOn = featureOn\(settings, "terminal"\);/);
  });
  it("聊天页的运行按钮也跟着终端开关", () => {
    assert.match(app, /\{\.\.\.\(terminalOn \? \{ onRunInTerminal: runInTerminal \} : \{\}\)\}/);
  });
  it("工作台状态里的终端行跟着开关", () => {
    assert.match(chatStatus, /const terminals = useFeature\("terminal"\) \? liveTerminals : \[\];/);
  });
});

describe("自动化关了：没有通往自动化面板的按钮", () => {
  it("唤醒行的「看自动化」", () => {
    assert.match(wakeLine, /const automationOn = useFeature\("automation"\);/);
    gated(wakeLine, /\{foreign === null && automationOn && \(/, "ui.openPanel(automationId)");
  });
  it("工具行的「打开面板」", () => {
    assert.match(toolLine, /const automationOn = useFeature\("automation"\);/);
    gated(toolLine, /\{automationOn && \(/, "ui.openPanel(card.id)");
  });
  it("工作台状态与看板的计划项", () => {
    assert.match(chatStatus, /const automations = useFeature\("automation"\) \? sessionAutomations : \[\];/);
    assert.match(board, /const automationOn = useFeature\("automation"\);/);
    assert.match(board, /automationOn \? day : \{ \.\.\.day, planned: \[\] \}/);
    assert.match(board, /exit=\{automationOn \? \{ label: t\.openAutomation/);
  });
  it("App 在自动化关着时不打开自动化面板", () => {
    assert.match(app, /const automationOn = featureOn\(settings, "automation"\);[\s\S]{0,200}if \(!automationOn\) return;\s*\n\s*setRightPanel\("automation"\);/);
  });
});

describe("子会话关了：编排入口不见", () => {
  it("侧栏只藏「编排」，聊天和智能体两枚还在", () => {
    assert.match(sidebar, /const subSessionsOn = useFeature\("sub-sessions"\);/);
    gated(sidebar, /\{subSessionsOn && \(/, 'switchMode("orchestrate")');
    const chips = sidebar.slice(sidebar.indexOf('switchMode("agent")') - 400, sidebar.indexOf('switchMode("agent")'));
    assert.ok(!chips.includes("subSessionsOn"), "聊天/智能体两枚不该挂在子会话开关下");
  });
  it("聊天页的子会话列表入口", () => {
    assert.match(app, /\{\.\.\.\(subSessionsOn \? \{ onOpenSubSessionsList: openSubSessionsList \} : \{\}\)\}/);
  });
  it("设置里子会话模型那一节", () => {
    gated(settingsView, /\{featureOn\(props\.settings, "sub-sessions"\) && \(/, "<");
  });
});

describe("记忆关了：记忆库只剩已有的条目和打开提示", () => {
  it("「从历史生成」按钮与导入块", () => {
    assert.match(memoryLibrary, /const memoryOn = useFeature\("memory"\);/);
    gated(memoryLibrary, /\{memoryOn && \(\s*\n\s*<WallButton/, 'icon="history"');
    assert.match(memoryLibrary, /\{memoryOn && \(props\.historyOpen \|\| historyActive\(history\)\) && \(/);
  });
  it("设置页只在记忆关着时把「打开记忆」提示放进墙里", () => {
    assert.match(settingsView, /featureOn\(props\.settings, "memory"\) \? undefined : \(\s*\n\s*<MemoryOffNotice/);
    assert.match(memoryLibrary, /\{props\.notice\}/);
  });
  it("聊天页、工作台状态、审查面板", () => {
    assert.match(chatView, /memoryView=\{memoryOn \? memorySession\.data : null\}/);
    assert.match(chatStatus, /\{memoryOn && usedMemory\.length \+ remembered\.length > 0 && \(/);
    assert.match(reviewPanel, /const memoryOn = useFeature\("memory"\);/);
    assert.match(reviewPanel, /\{memoryOn && \(/);
  });
});

describe("论文、文档与演示、Office、浏览器", () => {
  it("文件面板的论文条与新建文档菜单", () => {
    assert.match(filesPanel, /const paperOn = useFeature\("paper"\);/);
    assert.match(filesPanel, /const docsSlidesOn = useFeature\("docs-slides"\);/);
    assert.match(filesPanel, /\{docsSlidesOn && \(/);
  });
  it("新手引导里的「试一试」", () => {
    assert.match(onboarding, /\(page\.open === undefined \|\| docsSlidesOn\) && \(/);
  });
  it("设置 › Office 文件里 Word 导出与 Office 两节，各跟自己的开关", () => {
    const officePage = read("./features/settings/OfficeFilesSettings.tsx");
    assert.match(officePage, /officeTabGroups\(\{ paper: featureOn\(props\.settings, "paper"\), office: featureOn\(props\.settings, "office"\) \}\)/);
    assert.match(officePage, /<WordExportSettings /);
    assert.match(officePage, /<OfficeCliSection /);
  });
  it("右栏按开关过滤面板，设置导航按开关过滤页签", () => {
    assert.match(rightRail, /items\.filter\(\(item\) => !panelSwitchedOff\(item\.id, off\)\)/);
    assert.match(sidebar, /settingsTabShown\(tab\.id, \{ computerUse, paper: paperOn, office: officeOn, browser: browserOn \}\)/);
    assert.match(settingsView, /settingsTabShown\(tab\.id, \{ computerUse, paper: paperOn, office: officeOn, browser: browserOn \}\)/);
  });
  it("论文版式只在论文开着时可切", () => {
    assert.match(app, /\{\.\.\.\(paperOn \? \{ onTogglePaperLayout: togglePaperLayout \} : \{\}\)\}/);
  });
});

describe("设置面版式：功能页是卡片墙，偏好页是设置行", () => {
  it("功能页用墙的配方，不另起一套卡片", () => {
    assert.match(featuresPage, /className="wall-page feat-page"/);
    assert.match(featuresPage, /className="wall"/);
    assert.match(featuresPage, /className="pv-wall-group"/);
    assert.match(featuresPage, /className="pv-cards large feat-cards"/);
    assert.match(featuresPage, /className="pv-vcard feat-card"/);
    assert.doesNotMatch(featuresPage, /pv-logo-tile|chevron|<select/);
  });
  it("偏好页是设置行，没有下拉三角", () => {
    assert.match(preferencesPage, /className="set-page pref-page"/);
    assert.match(preferencesPage, /<SettingGroup label=\{copy\.global\}>/);
    assert.match(preferencesPage, /<SettingGroup label=\{copy\.workspaces\}>/);
    assert.match(preferencesPage, /<SettingRow/);
    assert.doesNotMatch(preferencesPage, /chevron|<select/);
  });
});

describe("互联关了：入口照「没配互联」那样不出现，设置 › 互联留着一句和打开它的键", () => {
  const cloudLinks = read("./shell/use-cloud-links.ts");
  const cloudSettings = read("./features/remote/CloudSettings.tsx");
  const pluginsView = read("./features/plugins/PluginsView.tsx");
  const pluginDetail = read("./features/plugins/PluginDetail.tsx");
  it("侧栏、输入框、会话菜单读的快照关着时是 null；开着的远程会话与抽屉收起", () => {
    assert.match(app, /const interconnectOn = featuresKnown && featureOn\(settings, "interconnect"\);\s*const remoteSnapshot = interconnectOn \? syncedSnapshot : null;/);
    gated(app, /if \(interconnectOn\) return;/, "setRemoteChat(null);\n    setDrawerReading(null);", 120);
  });
  it("共享着的工作区标记：关着时一个都不算", () => {
    assert.match(cloudLinks, /const on = useFeature\("interconnect"\);/);
    assert.match(cloudLinks, /return on \? links : NONE;/);
  });
  it("设置 › 互联：关着时换成只有一句与「打开互联」的页，键在页面工具条的右端，一个请求都不发", () => {
    assert.match(settingsView, /featureOn\(props\.settings, "interconnect"\) \? \(\s*<CloudSettingsView providers=\{props\.providers\} \/>\s*\) : \(\s*<CloudSettingsOff onTurnOn=\{\(\) => props\.onSettingsChange\(\{ features: \{ interconnect: true \} \}\)\} \/>/);
    const off = cloudSettings.slice(cloudSettings.indexOf("export function CloudSettingsOff"), cloudSettings.indexOf("export function CloudSettingsView"));
    assert.match(off, /<WallToolbar label=\{t\.cloud\.title\}>\s*<span className="cl-toolbar-end">\s*<WallButton icon=\{FEATURE_ICON\.interconnect\} label=\{t\.cloud\.turnOn\} onClick=\{props\.onTurnOn\} \/>/);
    assert.match(off, /<p className="cl-lead">\{t\.cloud\.off\}<\/p>/);
    assert.doesNotMatch(off, /api\.|useEffect/);
  });
  it("能力页：互联那一行的开关与详情里的范围改的是功能卡，详情里没有「只在某些工作区」", () => {
    gated(pluginsView, /const feature = parsed === null \|\| parsed\.origin !== "plugin" \? null : switchedByFeature\(parsed\.key\);/, "props.onFeature(feature, scope.kind !== \"off\");", 300);
    assert.match(pluginsView, /await setScope\(view\.id, toggleTarget\(view\)\);/);
    assert.match(pluginsView, /onScope=\{\(scope\) => setScope\(selected\.id, scope\)\}/);
    assert.match(pluginDetail, /global=\{isInterconnectView\(view\)\}/);
    assert.match(settingsView, /onFeature=\{\(id, on\) => props\.onSettingsChange\(\{ features: \{ \[id\]: on \} \}\)\}/);
    assert.match(app, /onFeature=\{\(id, on\) => changeSettings\(\{ features: \{ \[id\]: on \} \}\)\}/);
  });
});
