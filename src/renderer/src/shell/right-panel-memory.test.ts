import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { RIGHT_PANEL_MEMORY_MAX_ENTRIES } from "../../../shared/right-panel-memory.ts";
import {
  panelForMode,
  automationSubOf,
  composeEntry,
  contextSubOf,
  forgetMissing,
  hasEntry,
  hasSubLayer,
  intentSubOf,
  mergeLoaded,
  panelFromHome,
  parseAutomationSub,
  parseContextSub,
  parseEntry,
  parseIntentSub,
  parseMemoryFile,
  parsePluginsSub,
  parseReviewSub,
  parseSubSessionsSub,
  pathOf,
  recallEntry,
  rememberEntry,
  resolveAutomationSub,
  resolvePluginsSub,
  resolveSubSessionsSub,
  reviewSubOf,
  subOf,
  taskTabOf,
  toMemoryFile,
  type PanelEntry,
  type PanelMemory,
  withPanelRoot,
} from "./right-panel-memory.ts";

/**
 * 右栏按会话记忆（right-panel-memory.ts）。覆盖：记 / 取、各面板第二层的解析与坏数据回退、
 * 上限淘汰、会话删除清理、落盘往返、旧格式（只有面板种类）兼容、拿活数据再核一次。
 */

const files: PanelEntry = { panel: "files" };
const pluginDetail: PanelEntry = { panel: "plugins", subs: { plugins: { selected: "plugin:demo@ws1" } } };

describe("rememberEntry / recallEntry：记、取、互不串", () => {
  it("A 的路径记下，回到 A 原样取回（含第二层）", () => {
    const memory = rememberEntry(new Map(), "a", pluginDetail);
    deepStrictEqual(recallEntry(memory, "a"), pluginDetail);
  });

  it("A、B 各记各的：B 停在列表，不拿 A 的详情", () => {
    let memory: PanelMemory = rememberEntry(new Map(), "a", pluginDetail);
    memory = rememberEntry(memory, "b", { panel: "plugins" });
    deepStrictEqual(recallEntry(memory, "a"), pluginDetail);
    deepStrictEqual(recallEntry(memory, "b"), { panel: "plugins" });
  });

  it("同一条会话再次记：覆盖；关着也记（不回退到更早的）", () => {
    let memory: PanelMemory = rememberEntry(new Map(), "a", pluginDetail);
    memory = rememberEntry(memory, "a", { panel: null });
    deepStrictEqual(recallEntry(memory, "a"), { panel: null });
  });

  it("没记过的会话 / 首页（null）：恢复成关着，且 hasEntry 为假", () => {
    deepStrictEqual(recallEntry(new Map(), "fresh"), { panel: null });
    deepStrictEqual(recallEntry(rememberEntry(new Map(), "a", files), null), { panel: null });
    strictEqual(hasEntry(new Map(), "fresh"), false);
    strictEqual(hasEntry(new Map(), null), false);
  });

  it("首页不记：原 Map 原样返回", () => {
    const memory = rememberEntry(new Map(), "a", files);
    strictEqual(rememberEntry(memory, null, files), memory);
  });

  it("内容没变且已是最近的一条：原样返回（引用不变，调用方据此不重复落盘）", () => {
    const memory = rememberEntry(new Map(), "a", pluginDetail);
    strictEqual(rememberEntry(memory, "a", { panel: "plugins", subs: { plugins: { selected: "plugin:demo@ws1" } } }), memory);
  });

  it("记 / 取之间不改入参 Map", () => {
    const base: PanelMemory = new Map();
    rememberEntry(base, "a", files);
    strictEqual(base.size, 0);
  });
});

describe("上限淘汰与会话删除清理", () => {
  it("超过上限：淘汰最久没用的；再次用到的会话挪到最近", () => {
    let memory: PanelMemory = new Map();
    for (let i = 0; i < RIGHT_PANEL_MEMORY_MAX_ENTRIES; i += 1) memory = rememberEntry(memory, `s${i}`, files);
    memory = rememberEntry(memory, "s0", { panel: "terminal" }); // s0 挪到最近
    memory = rememberEntry(memory, "new", files);
    strictEqual(memory.size, RIGHT_PANEL_MEMORY_MAX_ENTRIES);
    strictEqual(memory.has("s0"), true);
    strictEqual(memory.has("s1"), false);
    strictEqual(memory.has("new"), true);
  });

  it("forgetMissing：删掉不在 alive 里的；全在则原样返回", () => {
    let memory: PanelMemory = rememberEntry(new Map(), "a", files);
    memory = rememberEntry(memory, "b", files);
    strictEqual(forgetMissing(memory, new Set(["a", "b", "c"])), memory);
    const pruned = forgetMissing(memory, new Set(["a"]));
    deepStrictEqual([...pruned.keys()], ["a"]);
  });
});

describe("各面板第二层的解析：坏数据丢字段、默认值不落盘", () => {
  it("plugins：保留 selected / board / ws / draft；board 没有 selected 时无意义；坏字段丢", () => {
    deepStrictEqual(parsePluginsSub({ selected: "p", board: true, ws: { kind: "workspace", id: "w" } }), {
      selected: "p",
      board: true,
      ws: { kind: "workspace", id: "w" },
    });
    deepStrictEqual(parsePluginsSub({ board: true }), undefined);
    deepStrictEqual(parsePluginsSub({ selected: 3, ws: { kind: "nope" }, draft: { path: "" } }), undefined);
    deepStrictEqual(parsePluginsSub({ draft: { path: "/x/y", workspaceId: null } }), { draft: { path: "/x/y", workspaceId: null } });
    deepStrictEqual(parsePluginsSub({ selected: "x".repeat(601) }), undefined);
    strictEqual(parsePluginsSub("junk"), undefined);
  });

  it("automation：detail + 范围 all；默认范围不记", () => {
    deepStrictEqual(parseAutomationSub({ detail: "a1", scope: "all" }), { detail: "a1", scope: "all" });
    deepStrictEqual(parseAutomationSub({ scope: "workspace" }), undefined);
    deepStrictEqual(automationSubOf(null, "workspace"), undefined);
    deepStrictEqual(automationSubOf("a1", "all"), { detail: "a1", scope: "all" });
  });

  it("review：页签与来源，默认值（改动 / 任务）不记，非法来源丢", () => {
    deepStrictEqual(parseReviewSub({ tab: "excerpts", source: "staged" }), { tab: "excerpts", source: "staged" });
    deepStrictEqual(parseReviewSub({ tab: "changes", source: "task" }), undefined);
    deepStrictEqual(parseReviewSub({ tab: "x", source: "x" }), undefined);
    deepStrictEqual(reviewSubOf("memory", "task"), { tab: "memory" });
    deepStrictEqual(reviewSubOf("changes", "task"), undefined);
  });

  it("context：视野与折叠组；折叠集等于默认（只 rules）时不记；未知组丢；按显示顺序排", () => {
    deepStrictEqual(parseContextSub({ scope: "task", collapsed: ["web", "bogus", "rules", "web"] }), { scope: "task", collapsed: ["rules", "web"] });
    deepStrictEqual(parseContextSub({ collapsed: ["rules"] }), undefined);
    deepStrictEqual(parseContextSub({ collapsed: [] }), { collapsed: [] });
    deepStrictEqual(contextSubOf("turn", new Set(["rules"])), undefined);
    deepStrictEqual(contextSubOf("task", new Set(["files", "rules"])), { scope: "task", collapsed: ["rules", "files"] });
  });

  it("subsessions：只认非空 sessionId", () => {
    deepStrictEqual(parseSubSessionsSub({ sessionId: "c1" }), { sessionId: "c1" });
    deepStrictEqual(parseSubSessionsSub({ sessionId: "" }), undefined);
    deepStrictEqual(parseSubSessionsSub(null), undefined);
  });

  it("intent：轮次必须是正整数；视图默认 slots 不记", () => {
    deepStrictEqual(parseIntentSub({ round: 3, view: "questions" }), { round: 3, view: "questions" });
    deepStrictEqual(parseIntentSub({ round: 0 }), undefined);
    deepStrictEqual(parseIntentSub({ round: 1.5, view: "slots" }), undefined);
    deepStrictEqual(intentSubOf(null, "slots"), undefined);
    deepStrictEqual(intentSubOf(2, "questions"), { round: 2, view: "questions" });
  });
});

describe("parseEntry：整条校验与旧格式兼容", () => {
  it("认识的面板 + 第二层 + 页签", () => {
    deepStrictEqual(parseEntry({ panel: "context", subs: { context: { scope: "task" } }, taskTab: "context" }), {
      panel: "context",
      subs: { context: { scope: "task" } },
      taskTab: "context",
    });
    strictEqual(taskTabOf({ panel: null, taskTab: "context" }), "context");
    strictEqual(taskTabOf({ panel: null }), "progress");
  });

  it("旧格式：只有面板种类的字符串 / null 当作没有第二层", () => {
    deepStrictEqual(parseEntry("plugins"), { panel: "plugins" });
    deepStrictEqual(parseEntry(null), { panel: null });
  });

  it("不认识的面板 / 非对象：整条丢；无第二层的面板带了 sub：sub 被丢弃", () => {
    strictEqual(parseEntry({ panel: "bogus" }), null);
    strictEqual(parseEntry(42), null);
    deepStrictEqual(parseEntry({ panel: "files", sub: { x: 1 }, subs: { bogus: { x: 1 } } }), { panel: "files" });
  });

  it("sub 全是坏字段：退成「面板根」而不是报错", () => {
    deepStrictEqual(parseEntry({ panel: "automation", subs: { automation: { detail: 5, scope: "mars" } } }), { panel: "automation" });
  });

  it("v1 旧格式：条目上的 sub 归到它那个面板名下（subs[panel]）；v2 同名项优先", () => {
    deepStrictEqual(parseEntry({ panel: "plugins", sub: { selected: "p1", board: true } }), {
      panel: "plugins",
      subs: { plugins: { selected: "p1", board: true } },
    });
    deepStrictEqual(parseEntry({ panel: "automation", sub: { detail: "a1" }, taskTab: "context" }), {
      panel: "automation",
      subs: { automation: { detail: "a1" } },
      taskTab: "context",
    });
    deepStrictEqual(parseEntry({ panel: "plugins", sub: { selected: "old" }, subs: { plugins: { selected: "new" } } }), {
      panel: "plugins",
      subs: { plugins: { selected: "new" } },
    });
  });

  it("subs 里每个面板各自校验：好的留、坏的丢，键序规范（落盘比较稳）", () => {
    const entry = parseEntry({
      panel: null,
      subs: { intent: { round: 2 }, plugins: { selected: 9 }, automation: { detail: "a1" }, review: "junk" },
    });
    deepStrictEqual(entry, { panel: null, subs: { automation: { detail: "a1" }, intent: { round: 2 } } });
    strictEqual(JSON.stringify(entry), JSON.stringify({ panel: null, subs: { automation: { detail: "a1" }, intent: { round: 2 } } }));
  });
});

describe("落盘往返", () => {
  it("toMemoryFile → parseMemoryFile：顺序（旧→新）与内容不变；关着且无页签偏好的不落盘", () => {
    let memory: PanelMemory = rememberEntry(new Map(), "a", pluginDetail);
    memory = rememberEntry(memory, "closed", { panel: null });
    memory = rememberEntry(memory, "tab", { panel: null, taskTab: "context" });
    memory = rememberEntry(memory, "b", { panel: "review", subs: { review: { tab: "excerpts" } } });
    memory = rememberEntry(memory, "away", { panel: "docs", subs: { plugins: { selected: "p1", board: true } } });
    const file = toMemoryFile(memory);
    strictEqual(file.version, 2);
    strictEqual(file.entries.length, 4);
    const back = parseMemoryFile(JSON.parse(JSON.stringify(file)));
    deepStrictEqual([...back.keys()], ["a", "tab", "b", "away"]);
    deepStrictEqual(recallEntry(back, "a"), pluginDetail);
    deepStrictEqual(recallEntry(back, "b"), { panel: "review", subs: { review: { tab: "excerpts" } } });
    // 开着别的面板、只留着插件面板位置的条目也要落盘（不是「关着」）
    deepStrictEqual(recallEntry(back, "away"), { panel: "docs", subs: { plugins: { selected: "p1", board: true } } });
  });

  it("读回的坏条目丢掉、好的保留；null（文件不在）= 空记忆；旧的 [id, 面板] 二元组也认", () => {
    strictEqual(parseMemoryFile(null).size, 0);
    // v1 整份文件：旧条目迁成 v2 的形状
    const migrated = parseMemoryFile({ version: 1, entries: [{ id: "m", panel: "plugins", sub: { selected: "p1" } }] });
    deepStrictEqual(recallEntry(migrated, "m"), { panel: "plugins", subs: { plugins: { selected: "p1" } } });
    strictEqual(toMemoryFile(migrated).version, 2);
    const back = parseMemoryFile({
      version: 1,
      entries: [{ id: "a", panel: "bogus" }, { panel: "files" }, 7, ["old", "terminal"], { id: "ok", panel: "files" }],
    });
    deepStrictEqual([...back.keys()], ["old", "ok"]);
    deepStrictEqual(recallEntry(back, "old"), { panel: "terminal" });
  });

  it("mergeLoaded：启动读回的旧记忆在下，本次运行已记下的覆盖在上", () => {
    const loaded: PanelMemory = rememberEntry(rememberEntry(new Map(), "a", files), "b", files);
    const current: PanelMemory = rememberEntry(new Map(), "a", { panel: "terminal" });
    const merged = mergeLoaded(loaded, current);
    deepStrictEqual(recallEntry(merged, "a"), { panel: "terminal" });
    deepStrictEqual(recallEntry(merged, "b"), files);
    strictEqual([...merged.keys()].pop(), "a");
  });
});

describe("拿活数据再核一次：指向已不存在的东西 → 回列表", () => {
  it("plugins：selected 不在列表里 → 去掉 selected / board，其余（选择条的档）保留；列表没读回来时不动", () => {
    const sub = { selected: "gone", board: true as const, ws: { kind: "global" } as const };
    deepStrictEqual(resolvePluginsSub(sub, new Set(["other"])), { ws: { kind: "global" } });
    strictEqual(resolvePluginsSub(sub, new Set(["gone"])), sub);
    strictEqual(resolvePluginsSub(sub, null), sub);
    strictEqual(resolvePluginsSub({ selected: "gone" }, new Set()), undefined);
    strictEqual(resolvePluginsSub(undefined, new Set()), undefined);
  });

  it("automation：detail 不在 → 回列表，范围保留", () => {
    deepStrictEqual(resolveAutomationSub({ detail: "x", scope: "all" }, new Set(["y"])), { scope: "all" });
    strictEqual(resolveAutomationSub({ detail: "x" }, new Set(["y"])), undefined);
  });

  it("subsessions：打开的不是这个母会话的子会话 → 列表", () => {
    strictEqual(resolveSubSessionsSub({ sessionId: "c1" }, new Set(["c2"])), undefined);
    const keep = { sessionId: "c1" };
    strictEqual(resolveSubSessionsSub(keep, new Set(["c1"])), keep);
    strictEqual(resolveSubSessionsSub(keep, null), keep);
  });
});

describe("hasSubLayer：哪些面板有第二层", () => {
  it("六个带第二层；文件 / 终端 / 辅助对话 / 关着没有", () => {
    for (const kind of ["plugins", "automation", "review", "context", "subsessions", "intent"] as const) strictEqual(hasSubLayer(kind), true);
    for (const kind of ["files", "terminal", "drawer", null] as const) strictEqual(hasSubLayer(kind), false);
  });
});

describe("composeEntry：App 写穿时拼出的完整条目", () => {
  const base = { openedDraft: null, subSessionId: null, taskTab: "progress" as const };

  it("插件面板：面板报的第二层 + App 持有的草稿；过期路径里带的旧草稿不算", () => {
    const entry = composeEntry({
      ...base,
      rightPanel: "plugins",
      path: { panel: "plugins", sub: { selected: "p1", draft: { path: "/old", workspaceId: null } } },
      openedDraft: { path: "/new", workspaceId: "w" },
    });
    deepStrictEqual(entry, { panel: "plugins", subs: { plugins: { selected: "p1", draft: { path: "/new", workspaceId: "w" } } } });
    // 草稿被放下后：旧草稿不会从路径里复活
    deepStrictEqual(
      composeEntry({ ...base, rightPanel: "plugins", path: { panel: "plugins", sub: { selected: "p1", draft: { path: "/old", workspaceId: null } } } }),
      { panel: "plugins", subs: { plugins: { selected: "p1" } } },
    );
  });

  it("路径属于别的面板（刚换面板、还没来得及报）：这一拍不改任何 sub，原有的原样带着", () => {
    const prev: PanelEntry = { panel: "plugins", subs: { plugins: { selected: "p1", board: true } } };
    deepStrictEqual(composeEntry({ ...base, rightPanel: "review", path: { panel: "plugins", sub: { selected: "p1" } } }, prev), {
      panel: "review",
      subs: { plugins: { selected: "p1", board: true } },
    });
    // 换回插件面板、面板还没报：同样不把「没报」当成「回到列表」
    deepStrictEqual(composeEntry({ ...base, rightPanel: "plugins", path: { panel: "docs" } }, { panel: "docs", subs: prev.subs }), {
      panel: "plugins",
      subs: { plugins: { selected: "p1", board: true } },
    });
  });

  it("切换面板各记各的：插件 → 文档 → 自动化 → 回插件，插件与自动化的位置都在", () => {
    let entry = composeEntry({ ...base, rightPanel: "plugins", path: { panel: "plugins", sub: { selected: "p1", board: true } } });
    entry = composeEntry({ ...base, rightPanel: "docs", path: { panel: "docs" } }, entry);
    deepStrictEqual(entry, { panel: "docs", subs: { plugins: { selected: "p1", board: true } } });
    entry = composeEntry({ ...base, rightPanel: "automation", path: { panel: "automation", sub: { detail: "a1" } } }, entry);
    deepStrictEqual(entry, { panel: "automation", subs: { plugins: { selected: "p1", board: true }, automation: { detail: "a1" } } });
    // 回到插件面板：取回插件那一份，自动化那一份仍在
    deepStrictEqual(pathOf(entry, "plugins"), { panel: "plugins", sub: { selected: "p1", board: true } });
    entry = composeEntry({ ...base, rightPanel: "plugins", path: pathOf(entry, "plugins") }, entry);
    deepStrictEqual(entry, { panel: "plugins", subs: { plugins: { selected: "p1", board: true }, automation: { detail: "a1" } } });
    deepStrictEqual(pathOf(entry, "automation"), { panel: "automation", sub: { detail: "a1" } });
  });

  it("主动退回列表：面板报空 sub，这个面板的位置清掉，其他面板的不动", () => {
    const prev: PanelEntry = { panel: "plugins", subs: { plugins: { selected: "p1", board: true }, automation: { detail: "a1" } } };
    const entry = composeEntry({ ...base, rightPanel: "plugins", path: { panel: "plugins" } }, prev);
    deepStrictEqual(entry, { panel: "plugins", subs: { automation: { detail: "a1" } } });
    // 草稿关掉（openedDraft 空、面板报上来的也没有）：同理清掉，回列表
    const withDraft: PanelEntry = { panel: "plugins", subs: { plugins: { draft: { path: "/d", workspaceId: null } } } };
    deepStrictEqual(composeEntry({ ...base, rightPanel: "plugins", path: { panel: "plugins" } }, withDraft), { panel: "plugins" });
    // 全清空：subs 字段也不留
    deepStrictEqual(composeEntry({ ...base, rightPanel: "automation", path: { panel: "automation" } }, entry), { panel: "automation" });
  });

  it("子会话面板：第二层来自 App 的子会话层；这条任务页签随条目记（面板关着也记）", () => {
    deepStrictEqual(composeEntry({ ...base, rightPanel: "subsessions", path: { panel: null }, subSessionId: "c1" }), {
      panel: "subsessions",
      subs: { subsessions: { sessionId: "c1" } },
    });
    deepStrictEqual(composeEntry({ ...base, rightPanel: null, path: { panel: null }, taskTab: "context" }), { panel: null, taskTab: "context" });
  });

  it("关掉右栏：开着的面板记成关着，各面板的位置还在（重开接着看）", () => {
    const prev: PanelEntry = { panel: "plugins", subs: { plugins: { selected: "p1", board: true } } };
    deepStrictEqual(composeEntry({ ...base, rightPanel: null, path: { panel: null } }, prev), { panel: null, subs: prev.subs });
  });

  it("没有第二层的面板：只记种类，路径里的 sub 被丢", () => {
    deepStrictEqual(composeEntry({ ...base, rightPanel: "files", path: { panel: "files" } }), { panel: "files" });
  });
});

describe("pathOf / withPanelRoot / subOf", () => {
  const entry: PanelEntry = { panel: "docs", subs: { plugins: { selected: "p1" }, intent: { round: 2 } }, taskTab: "context" };

  it("pathOf：取某个面板自己那份 sub；没记过 = 根；无第二层面板只有 panel", () => {
    deepStrictEqual(pathOf(entry, "plugins"), { panel: "plugins", sub: { selected: "p1" } });
    deepStrictEqual(pathOf(entry, "review"), { panel: "review" });
    deepStrictEqual(pathOf(entry), { panel: "docs" });
    deepStrictEqual(pathOf({ panel: null }), { panel: null });
    deepStrictEqual(subOf(entry, "intent"), { round: 2 });
    strictEqual(subOf(undefined, "intent"), undefined);
  });

  it("withPanelRoot：换成目标面板并让它从根开（清它自己的 sub），其余 sub 与页签保留", () => {
    deepStrictEqual(withPanelRoot(entry, "plugins"), { panel: "plugins", subs: { intent: { round: 2 } }, taskTab: "context" });
    deepStrictEqual(withPanelRoot(entry, "slides"), { panel: "slides", subs: entry.subs, taskTab: "context" });
    deepStrictEqual(withPanelRoot({ panel: "files" }, "docs"), { panel: "docs" });
  });
});

describe("panelFromHome：首页开着文档 / 演示文稿面板时发第一句，面板留着（S2）", () => {
  it("首页 → 新会话（没记过面板）：docs / slides 留着", () => {
    strictEqual(panelFromHome(new Map(), "", "s1", "docs"), "docs");
    strictEqual(panelFromHome(new Map(), "", "s1", "slides"), "slides");
  });

  it("文件面板等其它面板维持原来的外壳行为（新会话关着）", () => {
    strictEqual(panelFromHome(new Map(), "", "s1", "files"), null);
    strictEqual(panelFromHome(new Map(), "", "s1", "review"), null);
    strictEqual(panelFromHome(new Map(), "", "s1", null), null);
  });

  it("不适用：不是从首页来、目标不是会话、目标会话自己有记忆", () => {
    strictEqual(panelFromHome(new Map(), "a", "b", "docs"), null);
    strictEqual(panelFromHome(new Map(), "", null, "docs"), null);
    strictEqual(panelFromHome(new Map<string, PanelEntry>([["s1", { panel: "files" }]]), "", "s1", "docs"), null);
  });
});

describe("docs / slides 是普通面板：按会话记、落盘往返都不丢", () => {
  it("composeEntry / parseEntry：记成自己，不被当成未知面板退回关着", () => {
    const base = { openedDraft: null, subSessionId: null, taskTab: "progress" as const };
    for (const kind of ["docs", "slides"] as const) {
      deepStrictEqual(composeEntry({ ...base, rightPanel: kind, path: { panel: kind } }), { panel: kind });
      deepStrictEqual(parseEntry({ panel: kind, sub: { x: 1 } }), { panel: kind });
      strictEqual(hasSubLayer(kind), false);
    }
  });

  it("落盘往返：docs 条目读回来仍是 docs", () => {
    const memory = rememberEntry(new Map(), "a", { panel: "docs" });
    deepStrictEqual(recallEntry(parseMemoryFile(toMemoryFile(memory)), "a"), { panel: "docs" });
  });
});

describe("panelForMode：这个形态里还能开着哪块面板", () => {
  it("单智能体下「编排」面板收起（它没有内容可画，开着就是一块空白框）；编排下照旧", () => {
    strictEqual(panelForMode("orchestra", false), null);
    strictEqual(panelForMode("orchestra", true), "orchestra");
  });
  it("别的面板两种形态都不动，关着的仍是关着", () => {
    for (const panel of ["files", "galaxy", "subsessions", "docs"] as const) {
      strictEqual(panelForMode(panel, false), panel);
      strictEqual(panelForMode(panel, true), panel);
    }
    strictEqual(panelForMode(null, false), null);
  });
  it("关着的功能（设置 › 功能）的面板收起，别的面板不动", () => {
    strictEqual(panelForMode("automation", false, ["automation"]), null);
    strictEqual(panelForMode("subsessions", true, ["sub-sessions"]), null);
    strictEqual(panelForMode("docs", false, ["docs-slides"]), null);
    strictEqual(panelForMode("slides", false, ["docs-slides"]), null);
    strictEqual(panelForMode("terminal", false, ["terminal"]), null);
    strictEqual(panelForMode("terminal", false, ["browser"]), "terminal");
    strictEqual(panelForMode("files", false, ["paper", "office", "memory"]), "files");
    strictEqual(panelForMode("review", false, ["memory"]), "review");
  });
});
