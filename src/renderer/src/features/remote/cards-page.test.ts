import { doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const read = (path: string): string => readSource(new URL(path, import.meta.url));
const MARKS = "../../../../../design-system/assets/os-marks/";

describe("系统记号：公开图标集里的三枚，单色跟着字色", () => {
  for (const name of ["linux", "apple", "windows"]) {
    it(`${name}.svg：一条 path、currentColor、没有别的颜色和标题`, () => {
      const svg = read(`${MARKS}${name}.svg`);
      match(svg, /^<svg [^>]*viewBox="[\d. ]+"/);
      match(svg, /fill="currentColor"/);
      doesNotMatch(svg, /#[0-9a-fA-F]{3,6}\b|rgb\(/);
      doesNotMatch(svg, /<title|<script|href=/);
    });
  }
  it("LICENSE 记下出处、版本、许可证与改了什么", () => {
    const licence = read(`${MARKS}LICENSE`);
    match(licence, /simple-icons/);
    match(licence, /CC0/);
    match(licence, /devicon/);
    match(licence, /MIT/);
    match(licence, /currentColor/);
  });
  it("设计系统说明的图标一节写到它们", () => {
    match(read("../../../../../design-system/readme.md"), /assets\/os-marks\//);
  });
  it("OsMark 用的就是这三个文件；没认出的系统不画记号", () => {
    const source = read("./OsMark.tsx");
    for (const name of ["linux", "apple", "windows"]) match(source, new RegExp(`os-marks/${name}\\.svg\\?raw`));
    doesNotMatch(source, /<path /);
  });
});

describe("卡片墙：一次只开一张，关上焦点回到那张卡", () => {
  const source = read("./CloudSettings.tsx");
  it("和模型服务、实验功能同一种墙：wall-page > wall，组头用 WallGroupHead，不再有左边的标签栏", () => {
    match(source, /className="wall-page cloud-page"/);
    match(source, /<div className="wall">/);
    match(source, /<WallToolbar label=\{t\.cloud\.title\}>/);
    ok(source.indexOf("<WallToolbar") < source.indexOf('<p className="cl-lead">'), "工具栏在最上面，和别的墙页一样");
    match(read("./TeamBlock.tsx"), /<WallGroupHead\s+title=\{team\.name\}/);
    doesNotMatch(source, /SettingGroup|set-page/);
    doesNotMatch(read("../settings/SettingsView.tsx"), /<div className="scroll"[^>]*>\s*<CloudSettingsView \/>/);
  });
  it("组头右端的槽：不传就还是原来那一个 h3，别的墙页不受影响", () => {
    const head = read("../settings/WallToolbar.tsx");
    const fn = head.slice(head.indexOf("export function WallGroupHead("), head.indexOf("export function", head.indexOf("export function WallGroupHead(") + 10));
    match(fn, /if \(props\.end === undefined \|\| props\.end === null \|\| props\.end === false\) return heading;/);
    match(fn, /<span className="wall-heading-end">\{props\.end\}<\/span>/);
  });
  it("卡片墙的列与模型服务同一条规则：不在 cloud.css 里另定 grid-template-columns", () => {
    doesNotMatch(read("./cloud.css"), /grid-template-columns/);
  });
  it("每一组各记着开着哪张；在一组里点开另一张就换成它", () => {
    match(source, /const \[open, setOpen\] = useState<OpenCards>\(\{\}\)/);
    match(source, /onOpen=\{\(\) => setOpen\(\(current\) => openIn\(current, group, key\)\)\}/);
    match(source, /openKey=\{openOf\(open, team\.id\)\}/);
  });
  it("关上时记下是哪张，画完把焦点放回那张收起的卡", () => {
    match(source, /focusBack\.current = key/);
    match(source, /querySelector<HTMLElement>\("\.cl-card"\)\?\.focus\(/);
  });
  it("点开的卡滚进视野里，动画前就滚好", () => {
    const wall = read("./CardWall.tsx");
    const scroll = wall.indexOf("scrollIntoView");
    ok(scroll > 0);
    ok(scroll < wall.indexOf("wallMotionMs(reducedMotion())"));
  });
});

describe("菜单里的二段式确认", () => {
  it("一排「⋯」菜单里别的那几个关着也会报 open=false：只清自己那一行的确认", () => {
    match(read("./LinesPanel.tsx"), /setAsking\(\(was\) => \(was === row\.address \? null : was\)\)/);
    doesNotMatch(read("./CloudSettings.tsx"), /if \(!open\) setAsked\(null\)/);
    doesNotMatch(read("./LinesPanel.tsx"), /if \(!open\) setAsking\(null\)/);
  });
});

describe("卡里的样子", () => {
  const css = read("./cloud.css");
  const block = (selector: string): string => {
    const at = css.indexOf(`${selector} {`);
    ok(at >= 0, selector);
    return css.slice(at, css.indexOf("}", at));
  };
  it("并排的按钮之间留 12px：聚焦环 2px 外还剩 8px 以上", () => {
    for (const selector of [".cl-step-actions", ".cl-actions", ".cl-row-end", ".cl-actions-why"]) match(block(selector), /gap: var\(--space-3\)/);
  });
  it("出错那一行：字留得下 12em 才和按钮同一行，不然按钮整组换到下一行，宽不过格子", () => {
    match(block(".cl-problem-row > .cl-row-text"), /flex: 1 1 12em;/);
    match(block(".cl-problem-row > .cl-row-end"), /max-width: 100%;/);
    match(block(".cl-row-end"), /margin-left: auto;/);
    match(block(".cl-actions"), /flex-wrap: wrap;[\s\S]*justify-content: flex-end;/);
    match(read("./CloudSettings.tsx"), /<div className="cl-row cl-problem-row">\s*<span className="cl-row-text">[\s\S]*?<span className="cl-row-end">\s*<ErrorActions/);
  });
  it("出错那一句不另起一种字色：和步骤里的话同一种", () => {
    doesNotMatch(css, /\.cl-step-say\[data-bad\]/);
  });
  it("黑底绿字的终端没了：文件删掉，页面里不再引它", () => {
    ok(!existsSync(new URL("./Terminal.tsx", import.meta.url)));
    ok(!existsSync(new URL("./terminal.css", import.meta.url)));
    for (const file of ["./CloudSettings.tsx", "./JoinCloudComputer.tsx", "./LinesPanel.tsx", "./ConnectHelp.tsx"]) doesNotMatch(read(file), /from "\.\/Terminal\.tsx"|terminal\.css/);
  });
});

describe("文案", () => {
  it("移除电脑时还在等着删的副本：一句短话，连得上先删、连不上留着", () => {
    strictEqual(zh.cloud.removeAskWaiting("gpubox", 2), "另有 2 个停止共享的工作区，副本还在 gpubox 上：连得上就先删，连不上就留在那边。");
    strictEqual(en.cloud.removeAskWaiting("gpubox", 1), " One unshared workspace still has its copy on gpubox: deleted first if reachable, otherwise left there.");
    strictEqual(en.cloud.removeAskWaiting("gpubox", 3), " 3 unshared workspaces still have copies on gpubox: deleted first if reachable, otherwise left there.");
  });
  it("没加完、差名字：收起的卡上读得通", () => {
    strictEqual(zh.cloud.cards.unfinished(zh.cloud.cards.need.named), "还没加完：要起个名字，队友在这台上看到的就是它");
    match(en.cloud.cards.need.named, /^needs your name/);
  });
  it("这一页加的字用「队友」", () => {
    strictEqual(zh.cloud.invite.action, "邀请队友");
    strictEqual(en.cloud.invite.action, "Invite a teammate");
  });
  it("「让智能体帮我配」那一套不在了", () => {
    for (const file of ["./CloudSettings.tsx", "./JoinCloudComputer.tsx"]) doesNotMatch(read(file), /agentSetupPrompt|AgentSheet/);
    ok(!("agent" in zh.cloud));
  });
});
