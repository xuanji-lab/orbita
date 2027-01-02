import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { MemoryScopeSummary } from "@shared/memory";
import type { Workspace } from "@shared/workspace";
import { matchesQuery, memoryScopeOptions, panelUsageItems, selectedOption, wallFilterItems, workspaceFilterOptions } from "./wall-toolbar.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

describe("wallFilterItems：筛选选项 → 菜单行", () => {
  it("当前档打勾、条数写右侧、第二行小字走 subLabel，点哪行回哪个 id", () => {
    const picked: string[] = [];
    const items = wallFilterItems(
      [
        { id: "all", label: "全部", count: 7, icon: "layers" },
        { id: "w", label: "论文", count: 2, note: "已不在" },
        { id: "t", label: "类型" },
      ],
      "w",
      (id) => picked.push(id),
    );
    deepStrictEqual(items.map((item) => item.checked), [false, true, false]);
    deepStrictEqual(items.map((item) => item.hint), ["7", "2", undefined]);
    strictEqual(items[1]?.subLabel, "已不在");
    strictEqual(items[0]?.icon, "layers");
    items[2]?.onSelect?.();
    items[0]?.onSelect?.();
    deepStrictEqual(picked, ["t", "all"]);
  });

  it("selectedOption：找不到当前档退回第一档，没有选项是 null", () => {
    const options = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
    strictEqual(selectedOption(options, "b")?.label, "B");
    strictEqual(selectedOption(options, "gone")?.label, "A");
    strictEqual(selectedOption([], "a"), null);
  });
});

describe("memoryScopeOptions：记忆库的范围变成工具条的筛选", () => {
  const labels = { all: "全部", user: "所有工作区", missingNote: (path: string) => `已不在：${path}` };
  it("第一档全部（各层之和），其后照主进程的次序；所有工作区用界面文案，已不在的带说明", () => {
    const scopes: MemoryScopeSummary[] = [
      { token: "user", kind: "user", name: "写死的中文", count: 5 },
      { token: "w1", kind: "workspace", name: "论文第四节", count: 2 },
      { token: "m1", kind: "missing", name: "old", path: "/x/old", count: 1 },
    ];
    const options = memoryScopeOptions(scopes, labels);
    deepStrictEqual(
      options.map((option) => [option.id, option.label, option.count, option.icon]),
      [
        ["all", "全部", 8, "layers"],
        ["user", "所有工作区", 5, "user"],
        ["w1", "论文第四节", 2, "folder"],
        ["m1", "old", 1, "archive"],
      ],
    );
    strictEqual(options[3]?.note, "已不在：/x/old");
    strictEqual(options[2]?.note, undefined);
  });

  it("作用域还没读回来：只有「全部」一档、不写数", () => {
    deepStrictEqual(memoryScopeOptions(null, labels), [{ id: "all", label: "全部", icon: "layers" }]);
  });
});

describe("workspaceFilterOptions：能力页的工作区胶囊收进筛选菜单", () => {
  it("次序与条数照原选项，id 是 filterKey，工作区写名字", () => {
    const workspaces = [{ id: "a", name: "论文第四节" }] as unknown as Workspace[];
    const options = workspaceFilterOptions(
      [
        { filter: { kind: "all" }, count: 8 },
        { filter: { kind: "workspace", id: "a" }, count: 3 },
        { filter: { kind: "tasks" }, count: 1 },
        { filter: { kind: "global" }, count: 5 },
      ],
      workspaces,
      { all: "全部", tasks: "任务", global: "全局" },
    );
    deepStrictEqual(
      options.map((option) => [option.id, option.label, option.count, option.icon]),
      [
        ["all", "全部", 8, "layers"],
        ["ws:a", "论文第四节", 3, "folder"],
        ["tasks", "任务", 1, undefined],
        ["global", "全局", 5, "globe"],
      ],
    );
  });
});

describe("matchesQuery：实验功能按词筛", () => {
  it("空词全留；名字或说明里含词（不分大小写、去两端空白）", () => {
    ok(matchesQuery("  ", "意图系统", "召回"));
    ok(matchesQuery("intent", "意图系统", "走本机 Intent-lab 服务"));
    ok(matchesQuery(" 电脑 ", "电脑使用", ""));
    ok(!matchesQuery("看板", "意图系统", "召回"));
  });
});

describe("panelUsageItems：面板打开次数收进只读菜单", () => {
  it("标题行在前、每个面板一行事实（次序照给的）、分隔线、最后是统计起点", () => {
    const items = panelUsageItems(
      [
        { key: "settings", count: 22 },
        { key: "memory", count: 0 },
      ],
      { title: "每个面板打开了几次", nameOf: (key) => (key === "settings" ? "设置" : "记忆库"), since: "12月25日起" },
    );
    deepStrictEqual(
      items.map((item) => [item.label, item.hint, item.header === true, item.fact === true, item.rule === true]),
      [
        ["每个面板打开了几次", undefined, true, false, false],
        ["设置", "22", false, true, false],
        ["记忆库", "0", false, true, false],
        ["", undefined, false, false, true],
        ["12月25日起", undefined, false, true, false],
      ],
    );
    ok(items.every((item) => item.onSelect === undefined), "事实菜单里没有能点的行");
  });
});

/**
 * 四个页签同一条工具条、同一种组头、同一张卡：排法只在 CSS 与 JSX 里，单测量不到像素，
 * 这里钉住决定几何的那几条规则与四个页签各自的接线（截图量过的数在提交说明里）。
 */
const here = (path: string): string => readSource(new URL(path, import.meta.url));
const wallCss = here("./card-wall.css").replace(/\/\*[\s\S]*?\*\//g, "");
const memoryCss = here("../memory/memory.css").replace(/\/\*[\s\S]*?\*\//g, "");
const providersCss = here("./providers-view.css").replace(/\/\*[\s\S]*?\*\//g, "");
const pluginsCss = here("../plugins/plugins.css").replace(/\/\*[\s\S]*?\*\//g, "");
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  ok(found !== null, `找不到规则 ${selector}`);
  return found[1] ?? "";
}

describe("card-wall.css：工具条、组头、外壳的几何", () => {
  it("外壳：四个页签同一个上边距与左右边，滚动槽常留（要滚与不滚的页右缘对齐）", () => {
    const page = rule(wallCss, ".wall-page");
    match(page, /padding:\s*var\(--space-4\)\s+var\(--space-6\)\s+var\(--space-6\)/);
    match(page, /scrollbar-gutter:\s*stable/);
    match(rule(wallCss, ".wall"), /gap:\s*var\(--space-3\)/);
  });

  it("搜索框、键、大 / 小都是 32 高；键的字与卡片说明同档（sm / regular）", () => {
    match(rule(wallCss, ".wall-search"), /height:\s*var\(--control-height-md\)/);
    const btn = rule(wallCss, ".wall-btn");
    match(btn, /height:\s*var\(--control-height-md\)/);
    match(btn, /font-size:\s*var\(--font-size-sm\)/);
    match(btn, /font-weight:\s*var\(--weight-regular\)/);
    match(rule(wallCss, ".seg-control.wall-size"), /height:\s*var\(--control-height-md\)/);
    match(rule(wallCss, ".seg-control.wall-size > button"), /height:\s*var\(--control-height-sm\)/);
  });

  it("焦点环画在框里：工具条的键、卡片的环都不向外伸", () => {
    match(rule(wallCss, ".wall-btn:focus-visible,\n.wall-size > button:focus-visible"), /outline-offset:\s*-2px/);
    match(rule(wallCss, ".pv-vcard:focus-visible"), /outline-offset:\s*-1px/);
  });

  it("组头与卡片名同一档：base / 半粗 / 主墨", () => {
    const heading = rule(wallCss, ".wall-heading");
    const name = rule(wallCss, ".pv-vcard-name");
    match(heading, /font-size:\s*var\(--font-size-base\)/);
    match(name, /font-size:\s*var\(--font-size-base\)/);
    match(heading, /font-weight:\s*var\(--weight-semibold\)/);
    match(name, /font-weight:\s*var\(--weight-semibold\)/);
    match(heading, /color:\s*var\(--color-text-primary\)/);
  });

  it("一页最多四种字：键的悬停 / 按下只换底，墙页里的分段选中不加粗，角标与说明同档", () => {
    for (const selector of [".wall-btn:hover", ".wall-btn[aria-pressed=\"true\"],\n.wall-btn[aria-expanded=\"true\"]"]) {
      const body = rule(wallCss, selector);
      ok(!/(?:^|[\s;])(?:color|font-weight):/.test(body), `${selector} 不该换字色或字重`);
    }
    const seg = rule(wallCss, ".wall-page .seg-control > button:hover,\n.wall-page .seg-control > button[aria-pressed=\"true\"]");
    match(seg, /font-weight:\s*var\(--weight-regular\)/);
    match(seg, /color:\s*var\(--color-text-secondary\)/);
    ok(!/(?:^|[\s;])color:/.test(rule(wallCss, ".wall-btn:disabled")), "不可用的键整只淡下去，不另换字色");
    for (const [css, selector] of [[wallCss, ".pv-added-badge"], [wallCss, ".pv-closed-badge"], [providersCss, ".pv-untested-badge"]] as const) {
      const body = rule(css, selector);
      match(body, /font-size:\s*var\(--font-size-sm\)/, selector);
      match(body, /font-weight:\s*var\(--weight-regular\)/, selector);
      match(body, /color:\s*var\(--color-text-secondary\)/, selector);
    }
    match(rule(wallCss, ".wall-page .set-row-name"), /font-weight:\s*var\(--weight-regular\)/);
    ok(!/\.pl-vcard\[data-active="false"\]/.test(pluginsCss), "停用的插件名不该换颜色");
  });

  it("卡片外形没动：大卡内边距 12、圆角 lg、发丝框，大卡列 minmax(240px, 1fr)、间距 8", () => {
    const card = rule(wallCss, ".pv-vcard");
    match(card, /border:\s*1px solid var\(--color-border-subtle\)/);
    match(card, /border-radius:\s*var\(--radius-lg\)/);
    match(rule(wallCss, ".pv-cards.large .pv-vcard"), /padding:\s*var\(--space-3\)/);
    match(rule(wallCss, ".pv-cards.large"), /minmax\(240px,\s*1fr\)/);
    match(rule(wallCss, ".pv-cards"), /gap:\s*var\(--space-2\)/);
  });
});

describe("memory.css：记忆库的条目行用设置行的量度", () => {
  it("上下 12、最矮 48、行间一根发丝；末行不画", () => {
    const row = rule(memoryCss, ".mem-lib .mem-entry");
    match(row, /padding:\s*var\(--space-3\)\s+0/);
    match(row, /min-height:\s*var\(--list-item-rich\)/);
    match(row, /border-bottom:\s*1px solid var\(--color-border-subtle\)/);
    match(rule(memoryCss, ".mem-lib .mem-entry:last-child"), /border-bottom:\s*0/);
  });

  it("「还没用过」与用过几次都是说明那一档，停用的正文不换色；添加面板标题同组头", () => {
    match(rule(memoryCss, ".mem-lib .mem-entry-tail,\n.mem-lib .mem-entry-tail[data-tone=\"warn\"]"), /color:\s*var\(--color-text-secondary\)/);
    match(rule(memoryCss, ".mem-lib .mem-entry[data-state=\"muted\"] .mem-entry-text,\n.mem-lib .mem-entry[data-state=\"stale\"] .mem-entry-text"), /color:\s*var\(--color-text-primary\)/);
    const title = rule(memoryCss, ".mem-lib .mem-form-title");
    match(title, /font-size:\s*var\(--font-size-base\)/);
    match(title, /font-weight:\s*var\(--weight-semibold\)/);
  });

  it("记忆库里的安静键（收起、去通用设置）也有框，审查面板不受影响", () => {
    match(rule(memoryCss, ".mem-lib .mem-btn.quiet"), /border-color:\s*var\(--color-border-default\)/);
    match(rule(memoryCss, ".mem-btn.quiet"), /border-color:\s*transparent/);
  });

  it("悬停底上下收进 4（不贴发丝）、左右探出 8；行本身不再铺底", () => {
    match(rule(memoryCss, ".mem-lib .mem-entry:not([data-open]):hover::before"), /inset:\s*var\(--space-1\)\s+calc\(-1 \* var\(--space-2\)\)/);
    match(rule(memoryCss, ".mem-lib .mem-entry:not([data-open]):hover"), /background:\s*transparent/);
  });
});

describe("四个页签的接线", () => {
  const providers = here("./ProvidersView.tsx");
  const plugins = here("../plugins/PluginsView.tsx");
  const memory = here("../memory/MemoryLibraryView.tsx");
  const settings = here("./SettingsView.tsx");

  it("都用同一条工具条与同一种组头，外壳是 .wall-page > .wall", () => {
    for (const [name, source] of [["模型服务", providers], ["能力", plugins], ["记忆库", memory], ["实验功能", settings]] as const) {
      match(source, /<WallToolbar\b/, `${name} 没用 WallToolbar`);
      match(source, /<WallSearch\b/, `${name} 没用 WallSearch`);
      match(source, /<WallGroupHead\b/, `${name} 没用 WallGroupHead`);
      match(source, /className="wall-page[^"]*"/, `${name} 没用 .wall-page`);
    }
  });

  it("能力的工作区筛选在工具条里（WallFilter），不再有页头那一排胶囊；模型服务与能力的大 / 小是 WallSize", () => {
    match(plugins, /<WallFilter\b/);
    ok(!/className="pl-wsbar">/.test(plugins), "全屏版不该再画那一排胶囊");
    match(providers, /<WallSize\b/);
    match(plugins, /<WallSize\b/);
  });

  it("记忆库：没有第二条侧栏、没有页标题；范围与类型是筛选，向量模型是工具条上的键", () => {
    ok(!/mem-nav|mem-page-title|<h2/.test(memory));
    strictEqual(memory.match(/<WallFilter\b/g)?.length, 2);
    match(memory, /label=\{t\.memory\.vector\}/);
    ok(!/<WallGroupHead[^>]*count=/.test(memory), "记忆库的组头不带条数（范围筛选里已经有）");
  });

  it("实验功能：一张卡一个开关，开关在卡片右上的角标位（同自定义服务商卡）；面板打开次数在工具条的菜单里", () => {
    match(settings, /<span className="pv-vcard-top">[\s\S]*?<span className="pv-card-marks">\s*<span className="pv-card-switch">\s*<Switch/);
    match(settings, /<WallFactsMenu\b/);
    ok(!/panel-usage-line/.test(settings));
  });
});
