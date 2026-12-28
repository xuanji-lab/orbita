/**
 * 设置面根栅格的列宽：必须显式 minmax(0,1fr)。
 *
 * 缺省是隐式 auto 列，下限是页签内容的 min-content；右栏打开、主槽变窄时这一列不缩，
 * 内容溢出主槽、画到右栏底下（2026-11-07 用户报：模型服务页被右栏盖住）。布局问题单测
 * 量不到真实宽度，这里钉住源码里这一行，防止以后重写根容器时把它丢掉。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync(new URL("./SettingsView.tsx", import.meta.url), "utf8");

describe("设置面根栅格", () => {
  it("显式写了 gridTemplateColumns: minmax(0,1fr)，主槽变窄时内容跟着缩、不溢出到右栏下", () => {
    assert.match(source, /gridTemplateColumns:\s*"minmax\(0,\s*1fr\)"/);
  });
});

/**
 * 设置页里「只定义行、不定义列」的 grid：隐式 auto 列下限是内容的固有宽，列被右栏挤窄时撑出去。
 * 2026-11-07 Windows 验收：语音页 1200 宽右栏开，经典滚动条占 10px 后 clientWidth 502 < scrollWidth 506，
 * 输入框右边框被裁——根因是 .set-row-ctl 的隐式列被 320px 的输入框撑到 320，而控件列只有 306
 * （Mac overlay 滚动条下同样超出 14px，只是落在 20px 内边距里量不出来）。同类：模型服务页 .pv-wall
 * 被工具条撑出 26px。
 */
const settingsCss = readFileSync(new URL("./settings-view.css", import.meta.url), "utf8");
const providersCss = readFileSync(new URL("./providers-view.css", import.meta.url), "utf8");
const wallCss = readFileSync(new URL("./card-wall.css", import.meta.url), "utf8");

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `找不到规则 ${selector}`);
  return match[1] ?? "";
}

describe("设置页内部 grid 的列宽可收", () => {
  it(".set-row-ctl（每个设置行的控件列）单列 minmax(0, 1fr)", () => {
    assert.match(ruleBody(settingsCss, ".set-row-ctl"), /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });

  it(".wall（卡片墙页签的外壳）/ .pv-wall-group（模型服务页）单列 minmax(0, 1fr)", () => {
    assert.match(ruleBody(wallCss, ".wall"), /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(ruleBody(providersCss, ".pv-wall-group"), /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
});

/**
 * 新手引导 / LaTeX 论文 / 迁移三个页签与通用 / 浏览器 / 语音同一套行版式（2026-12-26 用户：
 * 「只有通用、浏览器、语音的版式是对的……全都要像那三页」）。真实宽度单测量不到，这里钉住
 * 决定几何的那几处源码；量出来的 x 见验收报告。
 */
const guideSource = readFileSync(new URL("./GuideSettings.tsx", import.meta.url), "utf8");
const latexSource = readFileSync(new URL("./LatexSettings.tsx", import.meta.url), "utf8");
const migrationSource = readFileSync(new URL("./MigrationView.tsx", import.meta.url), "utf8");
const migrationParts = ["./MigrationView.tsx", "./MigrationSkills.tsx", "./MigrationMcp.tsx", "./MigrationStep.tsx"].map(
  (path) => readFileSync(new URL(path, import.meta.url), "utf8"),
);
const migrationCss = readFileSync(new URL("./migration-view.css", import.meta.url), "utf8");
const settingsView = source;

function rulesOf(css: string): { selector: string; body: string }[] {
  const out: { selector: string; body: string }[] = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    out.push({ selector: (match[1] ?? "").trim(), body: match[2] ?? "" });
  }
  return out;
}

describe("三个行页签：骨架", () => {
  it("新手引导、LaTeX 论文、迁移都套 .set-page，分组走 SettingGroup（组名在左栏）", () => {
    for (const [name, text] of [["GuideSettings", guideSource], ["LatexSettings", latexSource], ["MigrationView", migrationSource]] as const) {
      assert.match(text, /className="set-page[" ]/, `${name} 没套 .set-page`);
      assert.match(text, /<SettingGroup /, `${name} 没用 SettingGroup`);
    }
  });

  it("三页的滚动区预留滚动条的位置：滚不滚得动，左右边都与通用页同一个 x", () => {
    assert.match(latexSource, /className="scroll" style=\{\{[^}]*scrollbarGutter: "stable"/);
    assert.match(migrationSource, /className="scroll" style=\{\{[^}]*scrollbarGutter: "stable"/);
    assert.match(settingsView, /props\.tab === "guide" \? \(\s*<div className="scroll" style=\{\{[^}]*scrollbarGutter: "stable"/);
  });

  it("LaTeX 页不自带页名：没有一组的组名是「LaTeX 论文」，也不再有三列的自查网格与带框的提示词", () => {
    assert.doesNotMatch(latexSource, /texts\.title\b/);
    assert.doesNotMatch(latexSource, /latex-env-row|<pre\b|border:/);
    assert.doesNotMatch(settingsCss, /\.latex-env-row/);
  });

  it("新手引导：「从头看」是第一组里的一行、普通按钮（不是页顶的主色键）", () => {
    assert.doesNotMatch(guideSource, /btn-accent|set-guide-head|set-guide-lead/);
    const firstGroup = guideSource.indexOf("<SettingGroup");
    const firstRow = guideSource.indexOf("<SettingRow", firstGroup);
    const start = guideSource.indexOf("t.settings.guideStart");
    assert.ok(firstGroup >= 0 && firstRow > firstGroup && start > firstRow, "从头看要在第一组的第一行里");
    assert.match(guideSource.slice(firstRow, start), /<PanelButton/);
  });

  it("行里的按钮一律是 PanelButton（28 高、14 字、12 内边距）：三页不再用 quiet-control / mg-btn / 圆形图标键 / 主色键", () => {
    for (const text of [guideSource, latexSource, ...migrationParts]) {
      assert.doesNotMatch(text, /quiet-control|mg-btn|mg-textbtn|PanelIconButton|btn-accent|notice-exit/);
    }
  });
});

describe("三个行页签：行的竖向留白与分隔同参考页", () => {
  it("章节行（整行是按钮）上下留白 = 参考行的 space-2，不画自己的发丝线；左右让出 space-2 再用负边距找回", () => {
    const rule = rulesOf(settingsCss).find((r) => r.selector.includes(".set-guide-row") && !r.selector.includes(":hover"));
    assert.ok(rule, "找不到章节行的规则");
    assert.match(rule.body, /padding:\s*var\(--space-2\);/);
    assert.match(rule.body, /margin-inline:\s*calc\(-1 \* var\(--space-2\)\)/);
    assert.match(rule.body, /width:\s*calc\(100% \+ var\(--space-4\)\)/);
    assert.doesNotMatch(rule.body, /linear-gradient|border-bottom/);
    // 优先级必须压过两栏版式里 `.set-page > .set-group > .set-row` 的 padding（:root 嵌套里那条）
    assert.match(rule.selector, /^:root \.set-page > \.set-group > \.set-row\.set-guide-row$/);
  });

  it("章号在行尾，与说明同一种字（不另起等宽小字）", () => {
    assert.ok(guideSource.indexOf("set-guide-no") > guideSource.indexOf("set-row-head"), "章号要排在名字之后");
    const rule = rulesOf(settingsCss).find((r) => r.selector === ".set-guide-no");
    assert.ok(rule);
    assert.match(rule.body, /font-size:\s*var\(--font-size-sm\)/);
    assert.match(rule.body, /color:\s*var\(--color-text-tertiary\)/);
    assert.doesNotMatch(rule.body, /font-family/);
  });
});

describe("迁移页：不画框，字样不超过四种", () => {
  it("migration-view.css 里没有框与底色：没有 border / box-shadow / 非透明背景（路径盒、卡片都去掉了）", () => {
    for (const { selector, body } of rulesOf(migrationCss)) {
      for (const border of body.matchAll(/(?:^|[;\s])border(?:-[a-z]+)?\s*:\s*([^;]+)/g)) {
        assert.equal(border[1]?.trim(), "0", `${selector} 画了边框`);
      }
      assert.doesNotMatch(body, /box-shadow\s*:/, `${selector} 画了阴影框`);
      const bg = /background(-color)?\s*:\s*([^;]+)/.exec(body);
      if (bg !== null) assert.equal(bg[2]?.trim(), "transparent", `${selector} 铺了底色`);
    }
  });

  it("只给图标与记号上色；字号只改一处——行里的下拉与按钮同为 14；不另设字体与字重", () => {
    for (const { selector, body } of rulesOf(migrationCss)) {
      if (/(^|[;\s])color\s*:/.test(body) && !/color:\s*inherit/.test(body)) {
        assert.match(selector, /\.mg-mark|icon/, `${selector} 给字上了色（多一种字样）`);
      }
      assert.doesNotMatch(body, /font-family|font-weight/, `${selector} 另设了字体 / 字重`);
      if (/font-size/.test(body)) {
        assert.equal(selector, ".mg-page .select-control");
        assert.match(body, /font-size:\s*var\(--font-size-base\)/);
      }
    }
    assert.match(migrationSource, /className="set-page mg-page"/);
  });

  it("出错的那一句只给三角上色，字仍是说明的字样（AlertText）", () => {
    const alert = rulesOf(settingsCss).filter((r) => r.selector.startsWith(".set-row-alert"));
    assert.ok(alert.length >= 2);
    for (const { selector, body } of alert) {
      if (/color\s*:/.test(body)) assert.match(selector, /\.orbita-icon/);
    }
    assert.doesNotMatch([...migrationParts, latexSource].join("\n"), /set-row-error|mg-danger/);
  });

  it("子行缩进 = chevron 宽 + 间距，名字与上一行的名字文字对齐", () => {
    const rule = rulesOf(migrationCss).find((r) => r.selector.includes(".set-row.mg-kid > .set-row-head"));
    assert.ok(rule);
    assert.match(rule.body, /padding-left:\s*calc\(var\(--space-4\) \+ var\(--space-0-5\)\)/);
    assert.match(migrationParts[3] ?? "", /<Icon name="chevron-right" size=\{14\}/);
  });
});

/**
 * 主题行：行里放得下「名字 + 间距 + 四张卡」就排一行，放不下只退成 2×2。单测量不到真实宽度
 * （量法是验收时的 CDP 脚本），这里钉住决定它的三处：名字列只留名字的宽、卡两张一组折行、
 * 列数不挂在页宽断点上。
 */
const themeSource = readFileSync(new URL("./ThemeCard.tsx", import.meta.url), "utf8");

describe("主题行：四张卡放得下就一行", () => {
  it("主题行挂 set-theme-row，名字列下限是名字本身的宽，不是 150px 保底", () => {
    assert.match(settingsView, /<SettingRow name=\{t\.settings\.theme\} className="set-theme-row">/);
    assert.match(
      ruleBody(settingsCss, ".set-row.set-theme-row"),
      /grid-template-columns:\s*minmax\(max-content,\s*1fr\)\s+minmax\(0,\s*auto\)/,
    );
  });

  it("卡片两张一组，组与组之间 flex 折行：只会 4×1 或 2×2，不出 3+1", () => {
    assert.match(themeSource, /THEME_PAIRS = \[THEME_PREFERENCES\.slice\(0, 2\), THEME_PREFERENCES\.slice\(2\)\]/);
    assert.match(themeSource, /THEME_PAIRS\.map\([\s\S]*className="theme-pair"[\s\S]*pair\.map\(/);
    const grid = ruleBody(settingsCss, ".theme-grid");
    assert.match(grid, /display:\s*flex/);
    assert.match(grid, /flex-wrap:\s*wrap/);
    assert.match(grid, /justify-content:\s*flex-end/);
    assert.doesNotMatch(grid, /grid-template-columns/);
    const pair = ruleBody(settingsCss, ".theme-pair");
    assert.match(pair, /display:\s*flex/);
    assert.doesNotMatch(pair, /flex-wrap:\s*wrap/);
  });

  it("没有任何 @container 断点去改主题卡的排法（页宽的一栏 / 两栏切换只管节名）", () => {
    for (const block of settingsCss.matchAll(/@container[^{]*\{([\s\S]*?)\n\}/g)) {
      assert.doesNotMatch(block[1] ?? "", /theme-/);
    }
  });
});

/**
 * 设置页一栏 / 两栏的切换点 = 两栏时主题行还放得下「行名 + 间距 + 四张卡」的最小整数页宽。
 * 行名取更宽的 en「Theme」：Manrope 500 14px 实测 45.23px（字体随应用打包，Mac 上同宽）。
 * 节名栏、间距、卡宽从 CSS 与 token 里读，任何一项改了而断点没跟着改，这里就报。
 */
const spacingCss = readFileSync(new URL("../../../../../design-system/tokens/spacing.css", import.meta.url), "utf8");
const EN_THEME_NAME_PX = 45.23;

function px(value: string): number {
  const token = /^var\((--[\w-]+)\)$/.exec(value.trim());
  if (token !== null) {
    const decl = new RegExp(`${token[1]}:\\s*([\\d.]+)px;`).exec(spacingCss);
    assert.ok(decl, `找不到 token ${token[1]}`);
    return Number(decl[1]);
  }
  const plain = /^([\d.]+)px$/.exec(value.trim());
  assert.ok(plain, `不是 px 值：${value}`);
  return Number(plain[1]);
}

function declOf(body: string, prop: string): string {
  const match = new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+);`).exec(body);
  assert.ok(match, `找不到 ${prop}`);
  return match[1] ?? "";
}

describe("设置页一栏 / 两栏的切换点", () => {
  it("只有一条 setpage 断点，值是两栏主题行放得下四张卡的最小整数页宽", () => {
    const queries = [...settingsCss.matchAll(/@container setpage \(width < (\d+)px\)/g)];
    assert.equal(queries.length, 1);
    assert.equal([...settingsCss.matchAll(/@container setpage/g)].length, 1);
    const rules = rulesOf(settingsCss);
    const group = rules.find((r) => r.selector === ".set-page > .set-group" && r.body.includes("120px"));
    assert.ok(group, "找不到两栏版式的节规则");
    const labelColumn = px(/^([\d.]+px)/.exec(declOf(group.body, "grid-template-columns"))?.[1] ?? "");
    const labelGap = px(declOf(group.body, "column-gap"));
    const rowGap = px(declOf(ruleBody(settingsCss, ".set-row"), "gap"));
    const cardWidth = px(declOf(ruleBody(settingsCss, ".theme-card"), "width"));
    const cardGap = px(declOf(ruleBody(settingsCss, ".theme-grid"), "gap"));
    assert.equal(px(declOf(ruleBody(settingsCss, ".theme-pair"), "gap")), cardGap);
    const needed = labelColumn + labelGap + EN_THEME_NAME_PX + rowGap + 4 * cardWidth + 3 * cardGap;
    assert.equal(Number(queries[0]?.[1]), Math.ceil(needed));
  });

  it("设置页的样式与组件里不再有写死 620px 的地方", () => {
    assert.doesNotMatch(settingsCss, /620px/);
    assert.doesNotMatch(settingsView, /620px/);
  });
});

/**
 * 路径 + 按钮的行（数据目录、下载位置）：路径让位——单行、从左截、悬停看全路径；按钮与路径同一行；
 * 说明先让：名字与说明这一列下限 200px（别的行 150px），控件列取剩下的全部，路径只在说明保不住 200px 时才截。
 */
describe("路径行：路径让位，说明不被挤成窄条", () => {
  it("两条路径行都挂 set-path-row，路径带 title 看全路径", () => {
    assert.equal([...settingsView.matchAll(/className="set-path-row"/g)].length, 2);
    assert.equal([...settingsView.matchAll(/<code className="data-dir-path" title=\{dir\.path\}>/g)].length, 2);
    for (const name of ["t.settings.dataDirectory", "t.settings.downloadDirectory"]) {
      const at = settingsView.indexOf(`name={${name}}`);
      assert.ok(at >= 0, `找不到 ${name} 那一行`);
      assert.match(settingsView.slice(at, at + 200), /className="set-path-row"/, `${name} 没挂 set-path-row`);
    }
  });

  it("名字与说明列下限 200px、控件列 auto：说明先让到 200，再不够才截路径", () => {
    const body = ruleBody(settingsCss, ".set-row.set-path-row");
    const columns = /grid-template-columns:\s*minmax\((\d+)px,\s*1fr\)\s+minmax\(0,\s*auto\);/.exec(body);
    assert.ok(columns, ".set-path-row 的列定义变了");
    assert.equal(Number(columns[1]), 200);
    assert.doesNotMatch(body, /fit-content|%/);
    const base = /grid-template-columns:\s*minmax\((\d+)px,/.exec(ruleBody(settingsCss, ".set-row"));
    assert.ok(Number(columns[1]) > Number(base?.[1]), "路径行的说明下限要高于普通行");
    assert.equal([...settingsCss.matchAll(/minmax\(200px/g)].length, 1, "200 只写在一处");
  });

  it("按钮不折到路径下面；路径单行、可收到 0、溢出出省略号", () => {
    assert.match(ruleBody(settingsCss, ".set-path-row .set-inline"), /flex-wrap:\s*nowrap/);
    const path = ruleBody(settingsCss, ".data-dir-path");
    assert.match(path, /min-width:\s*0;/);
    assert.match(path, /overflow:\s*hidden;/);
    assert.match(path, /white-space:\s*nowrap;/);
    assert.match(path, /text-overflow:\s*ellipsis;/);
    assert.doesNotMatch(path, /max-width/, "路径自己不再设宽度上限：截不截只由行里给说明留下 200px 之后的余量决定");
  });
});

/**
 * 设置页的三种版式：行（SettingRow）、卡片墙（WallToolbar + .wall）、图选（PicturedQuestion）。
 * 三种共用页框（.set-page 与 SettingGroup 的组名栏），各自只认自己那套部件。
 */
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const PAGE_TYPES = {
  rows: ["./GuideSettings.tsx", "./PreferencesSettings.tsx", "./LatexSettings.tsx", "./OfficeFilesSettings.tsx", "./MigrationView.tsx"],
  wall: ["./FeaturesSettings.tsx", "./ProvidersView.tsx", "../plugins/PluginsView.tsx", "../memory/MemoryLibraryView.tsx"],
  pictured: ["./LayoutSettings.tsx"],
} as const;
const pickSource = read("./PicturedChoice.tsx");
const pickCss = read("./pictured-choice.css");

describe("设置页的三种版式", () => {
  it("每页只用自己版式的部件：行页用 SettingRow，墙页用 WallToolbar，图选页用 PicturedQuestion", () => {
    for (const path of PAGE_TYPES.rows) {
      const text = read(path);
      assert.match(text, /<SettingRow\b/, `${path} 是行页`);
      assert.doesNotMatch(text, /<WallToolbar\b|<PicturedQuestion\b/, path);
    }
    for (const path of PAGE_TYPES.wall) {
      const text = read(path);
      assert.match(text, /<WallToolbar\b/, `${path} 是墙页`);
      assert.doesNotMatch(text, /<PicturedQuestion\b/, path);
    }
    for (const path of PAGE_TYPES.pictured) {
      const text = read(path);
      assert.match(text, /<PicturedQuestion\b/, `${path} 是图选页`);
      assert.doesNotMatch(text, /<SettingRow\b|<WallToolbar\b/, path);
    }
  });

  it("图选页与行页同一个页框：套 .set-page，分组走 SettingGroup（组名进左栏、同一种字）", () => {
    for (const path of PAGE_TYPES.pictured) {
      const text = read(path);
      assert.match(text, /<div className="set-page">/);
      assert.match(text, /<SettingGroup /);
    }
  });

  it("图选的问题名与行名同一种字（.set-row-name），独占一行；下面的格子列数 = 选项数、等宽铺满", () => {
    assert.match(pickSource, /<div className="pick-question">\s*<span className="set-row-name">\{props\.name\}<\/span>\s*<div\s+className="pick-grid"/);
    assert.match(pickSource, /"--pick-columns": props\.options\.length/);
    const question = ruleBody(pickCss, ".pick-question");
    assert.match(question, /display:\s*grid/);
    assert.doesNotMatch(question, /grid-template-columns/);
    assert.match(ruleBody(pickCss, ".pick-grid"), /grid-template-columns:\s*repeat\(var\(--pick-columns\),\s*minmax\(0,\s*1fr\)\)/);
  });

  it("页上唯一的框是图：问题与格子不画边、不铺底、不加阴影", () => {
    for (const selector of [".pick-question", ".pick-grid", ".pick-card"]) {
      const body = ruleBody(pickCss, selector);
      assert.doesNotMatch(body, /box-shadow|border(-[a-z]+)?:\s*(?!0[;\s])[^\s;]/, `${selector} 画了框`);
      const bg = /background(-color)?:\s*([^;]+)/.exec(body);
      if (bg !== null) assert.equal(bg[2]?.trim(), "transparent", `${selector} 铺了底色`);
    }
  });

  it("图区至少 180 高、三行同高；图里的字不接指针、不进读屏，卡的名字只剩选项名", () => {
    const picture = ruleBody(pickCss, ".pick-picture");
    const height = Number(/(?:^|[;\s])height:\s*(\d+)px/.exec(picture)?.[1]);
    assert.ok(height >= 180, `图高 ${height}`);
    assert.equal([...pickCss.matchAll(/(?:^|[;\s])height:\s*\d+px/g)].length, 2, "图高只写一处（另一处是勾）");
    assert.match(picture, /pointer-events:\s*none/);
    assert.match(pickSource, /<span className="pick-picture" aria-hidden="true">/);
    assert.match(pickSource, /<span className="pick-check" aria-hidden="true">/);
    assert.match(pickSource, /<span className="pick-name">\{option\.name\}<\/span>/);
  });

  it("选中 = accent 细环 + 勾；悬停只改自己的边色，不加会漫到邻卡的阴影；卡间距大于勾的外伸", () => {
    assert.match(pickSource, /aria-pressed=\{props\.value === option\.value\}/);
    assert.match(pickSource, /onClick=\{\(\) => props\.onChange\(option\.value\)\}/);
    assert.match(ruleBody(pickCss, '.pick-card[aria-pressed="true"] .pick-picture'), /0 0 0 1px var\(--color-accent\)/);
    assert.match(ruleBody(pickCss, '.pick-card[aria-pressed="true"] .pick-check'), /display:\s*inline-flex/);
    const hover = ruleBody(pickCss, ".pick-card:hover .pick-picture");
    assert.doesNotMatch(hover, /box-shadow|transform|outline/);
    const reach = Number(/right:\s*-(\d+)px/.exec(ruleBody(pickCss, ".pick-check"))?.[1]);
    assert.ok(reach > 0 && px(declOf(ruleBody(pickCss, ".pick-grid"), "gap")) > reach);
  });

  it("主题行（通用）仍是 100×64 的小卡，不跟图选共用样式", () => {
    assert.match(ruleBody(settingsCss, ".theme-card-thumb"), /width:\s*100px;[\s\S]*height:\s*64px;/);
    assert.doesNotMatch(pickCss, /theme-/);
    assert.doesNotMatch(pickSource, /theme-card|PictureCard/);
  });
});
