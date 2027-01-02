import { deepStrictEqual, doesNotMatch, equal, match, notEqual, ok } from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import { CHAT_ICON } from "../features/remote/remote-chat.ts";
import { FEATURE_ICON } from "./feature-icons.ts";
import { remoteSessionKindOf, remoteStaysOnMode, sessionKindIcon, sessionKindOf } from "./session-kind.ts";
import { readSource } from "../../../shared/source-text.test-util.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const RENDERER_SRC = join(HERE, "..");
const read = (path: string): string => readSource(join(RENDERER_SRC, path));

const MIRROR = { linkId: "l", owner: "o", mine: true, readable: true, ownerOnline: true, syncedAt: 0 };

function sources(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sources(full, exts));
    else if (exts.includes(extname(name)) && !name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/** KindMark 组件的源码段 */
function kindMarkSource(): string {
  const capsule = read("shell/SessionCapsule.tsx");
  const start = capsule.indexOf("export function KindMark(");
  ok(start >= 0, "SessionCapsule.tsx 里找不到 KindMark");
  const end = capsule.indexOf("\n}\n", start);
  return capsule.slice(start, end);
}

describe("标题前的类别图标：一个函数决定", () => {
  it("聊天是 message-circle（队友行、同伴页、右栏页签上认聊天的那枚），智能体任务是会话图标（会话胶囊、辅助对话）", () => {
    equal(sessionKindIcon("chat"), CHAT_ICON);
    equal(sessionKindIcon("chat"), "message-circle");
    equal(sessionKindIcon("agent"), FEATURE_ICON.taskRef);
    equal(sessionKindIcon("agent"), "message-square");
    notEqual(sessionKindIcon("chat"), sessionKindIcon("agent"));
  });

  it("本机会话按 kind 分；互联电脑上的按镜像的 chat 记号分", () => {
    equal(sessionKindOf({ kind: "chat" }), "chat");
    equal(sessionKindOf({}), "agent");
    equal(remoteSessionKindOf({ mirror: { ...MIRROR, chat: true } }), "chat");
    equal(remoteSessionKindOf({ mirror: MIRROR }), "agent");
    equal(remoteSessionKindOf({}), "agent");
  });

  it("KindMark 画的就是 sessionKindIcon 给的那枚", () => {
    match(kindMarkSource(), /<Icon name=\{sessionKindIcon\(props\.kind\)\}/);
  });

  it("主栏会话胶囊：类别图标是标题的前缀，画在标题之前", () => {
    const capsule = read("shell/SessionCapsule.tsx");
    match(capsule, /<CapTitle\b[^>]*leading=\{<KindMark kind=\{props\.kind\} \/>\}/, "SessionCapsule 没把类别图标交给标题");
    const capTitle = capsule.slice(capsule.indexOf("export function CapTitle("));
    ok(capTitle.indexOf("{props.leading}") >= 0 && capTitle.indexOf("{props.leading}") < capTitle.indexOf("<InlineName"), "类别图标不在标题之前");
  });

  it("App：本机会话按是否在看聊天给类别，互联电脑上的会话按镜像给", () => {
    const app = read("App.tsx");
    const capsules = app.split("<SessionCapsule").slice(1);
    equal(capsules.length, 2);
    match((capsules[0] ?? "").split("/>")[0] ?? "", /^ title=\{capsule\.title\} kind=\{remoteSessionKindOf\(remoteChat\)\}/);
    match((capsules[1] ?? "").split("crumb={")[0] ?? "", /\n {8}kind=\{viewingChat \? "chat" : "agent"\}\n/);
  });

  it("辅助对话的标题同一个规矩：本机会话画类别图标，新任务占位算智能体任务", () => {
    const cap = read("shell/DrawerCap.tsx");
    match(cap, /"kind" in props\.active\.mark \? \(\s*<KindMark kind=\{props\.active\.mark\.kind\}/);
    match(read("shell/Drawer.tsx"), /mark: \{ kind: activeMeta === null \? "agent" : sessionKindOf\(activeMeta\) \}/);
  });
});

describe("编排与队友的会话不加类别图标", () => {
  it("编排页头的会话标题前不挂类别图标，主智能体的头像还在", () => {
    const capsule = read("shell/WorkspaceCapsule.tsx");
    const title = capsule.match(/<CapTitle\b[^>]*\/>/)?.[0] ?? "";
    ok(title !== "", "WorkspaceCapsule 里找不到 CapTitle");
    doesNotMatch(title, /\bleading=|\bkind=/, "编排页头的会话标题挂了类别图标");
    doesNotMatch(capsule, /KindMark/);
    match(capsule, /<StarFigure\b/, "编排页头的主智能体头像不见了");
  });

  it("右栏里读队友的会话：标题前还是原来那枚（聊天 message-circle，任务 user），不换成类别图标", () => {
    const drawer = read("shell/Drawer.tsx");
    match(drawer, /icon: remoteKindIcon\(reading\.target\) \?\? "user"/);
    match(drawer, /mark: \{ icon: readingCap\.icon \}/);
  });
});

describe("类别文字标签与标题下拉都没有了", () => {
  it("渲染层里没有 cap-kind 标签、sessionKindLabel、标题下拉的组件与文案", () => {
    for (const file of sources(RENDERER_SRC, [".ts", ".tsx", ".css"])) {
      const text = readSource(file);
      const where = relative(RENDERER_SRC, file);
      doesNotMatch(text, /\bcap-kind\b(?!-mark)|sessionKindLabel|TitleAfter|cap-menu|cap-after/, `${where} 里还留着类别标签或标题下拉`);
    }
    equal("sessionMenu" in en.chat, false);
    equal("sessionMenu" in zh.chat, false);
  });
});

describe("类别图标是记号，不是控件", () => {
  it("一个 span：不可聚焦、不接点击、不带悬停说明；读屏读出类别名（中英）", () => {
    const mark = kindMarkSource();
    match(mark, /<span\b/);
    match(mark, /role="img"/);
    match(mark, /aria-label=\{props\.kind === "chat" \? t\.sidebar\.chatMode : t\.sidebar\.agentMode\}/);
    doesNotMatch(mark, /tabIndex|onClick|onPointer|onMouse|\btitle=|<button/);
    deepStrictEqual([zh.sidebar.chatMode, zh.sidebar.agentMode, en.sidebar.chatMode, en.sidebar.agentMode], ["聊天探索", "智能体任务", "Chat", "Agent"]);
  });

  it("默认指针、次级墨，没有任何悬停样式，也不带字样（不给顶栏添文字样式）", () => {
    const css = read("shell/toolbar.css");
    const rule = css.match(/\.cap-kind-mark \{([^}]*)\}/)?.[1] ?? "";
    match(rule, /cursor:\s*default/);
    match(rule, /color:\s*var\(--color-text-secondary\)/);
    doesNotMatch(rule, /font|border|box-shadow|background/);
    for (const file of sources(RENDERER_SRC, [".css"])) {
      doesNotMatch(readSource(file), /\.cap-kind-mark[^{}]*:(?:hover|focus)/, `${relative(RENDERER_SRC, file)} 给类别图标加了悬停 / 聚焦样式`);
    }
  });
});

describe("顶栏只有图标与标题：「转交给智能体」搬进侧栏聊天行的菜单", () => {
  it("会话胶囊不再收标题右边的动作，App 也不再往顶栏放转交键", () => {
    const capsule = read("shell/SessionCapsule.tsx");
    doesNotMatch(capsule, /trailing|cap-sr/, "会话胶囊又能在标题后挂动作了");
    const app = read("App.tsx");
    doesNotMatch(app, /cap-handoff|trailing=\{/, "顶栏又挂回了转交键");
    for (const file of sources(RENDERER_SRC, [".css"])) {
      doesNotMatch(readSource(file), /\.cap-handoff\b/, `${relative(RENDERER_SRC, file)} 还留着顶栏转交键的样式`);
    }
    equal("handoffTip" in en.chat, false);
  });

  it("侧栏组头的「起名字」落在灰底上，框用 default 发丝；面板上的 .notice-exit 仍是 subtle", () => {
    const css = read("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const frames = [...css.matchAll(/([^{}]*)\{([^}]*)\}/g)]
      .filter((rule) => (rule[1] ?? "").split(",").some((selector) => selector.trim() === ".notice-exit.shared-name-link"))
      .map((rule) => (rule[2] ?? "").match(/box-shadow:\s*([^;]+);/)?.[1] ?? "")
      .filter((value) => value !== "");
    deepStrictEqual(frames, ["inset 0 0 0 1px var(--color-border-default)"], "「起名字」的框又回到了灰底上看不见的那一档");
    match(css, /\n\.notice-exit \{[^}]*box-shadow:\s*inset 0 0 0 1px var\(--color-border-subtle\)/, "面板上的 .notice-exit 本身不该跟着变");
  });
});

describe("开着互联 / 队友会话时新建或切形态：先离开那条会话", () => {
  const agentTarget = { mirror: MIRROR };
  const chatTarget = { mirror: { ...MIRROR, chat: true as const } };

  it("切进聊天探索：开着的任务会话收起，开着的共享聊天留着；切回任务 / 编排反过来", () => {
    equal(remoteStaysOnMode(agentTarget, "chat"), false);
    equal(remoteStaysOnMode(chatTarget, "chat"), true);
    equal(remoteStaysOnMode(agentTarget, "agent"), true);
    equal(remoteStaysOnMode(agentTarget, "orchestrate"), true);
    equal(remoteStaysOnMode(chatTarget, "agent"), false);
    equal(remoteStaysOnMode({}, "chat"), false, "没有副本信息的互联会话是任务");
  });

  it("App 切形态时按它收起互联会话", () => {
    match(read("App.tsx"), /const changeAppMode = \(next: AppMode\): void => \{\s*changeSettings\(\{ appMode: next \}\);\s*if \(remoteChat !== null && !remoteStaysOnMode\(remoteChat, next\)\) setRemoteChat\(null\);/);
  });

  it("侧栏里每个新建入口（新聊天、新任务、工作区组的新任务、星系的新任务页）都走 startNew，先收起互联会话", () => {
    const sidebar = read("shell/Sidebar.tsx");
    match(sidebar, /const startNew = \(create: \(\) => void\): void => \{\s*props\.remoteChat\.onClose\(\);/);
    const calls = [...sidebar.matchAll(/session\.newTask(?:In)?\(/g)].length;
    const wrapped = [...sidebar.matchAll(/startNew\(\(\) => [^\n]*session\.newTask(?:In)?\(/g)].length;
    ok(calls > 0);
    equal(wrapped, 4, "四个新建入口都包在 startNew 里");
    equal(calls, 5, "第五处是星系那一行里 newTask / newTaskIn 二选一，同在一个 startNew 里");
    match(sidebar, /addLabel=\{t\.sidebar\.newChat\}\s*addIcon="plus"\s*onAdd=\{\(\) => startNew\(\(\) => session\.newTask\(\)\)\}/);
  });

  it("点开一条聊天行同样先收起互联会话（open）；顶栏的大「+」走 startNewTaskFromTools，也收起", () => {
    match(read("shell/Sidebar.tsx"), /const open = \(id: string\) => \{\s*props\.remoteChat\.onClose\(\);/);
    match(read("App.tsx"), /const startNewTaskFromTools = \(\): void => \{[\s\S]*?setRemoteChat\(null\);/);
    match(read("App.tsx"), /onNewTask=\{startNewTaskFromTools\}/);
  });
});
