import { deepStrictEqual, doesNotMatch, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { CloudComputer, CloudMember, CloudProbe } from "@shared/remote-setup";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  invitesAfterUnsentWithdraw,
  unsentInviteOf,
  loginStateOf,
  needsName,
  osOf,
  retentionRowOf,
  roleOf,
  rosterStateOf,
  shortDate,
  statusDotOf,
  statusFactOf,
  statusLineOf,
  viewerOf,
} from "./cloud-view.ts";
import { osMarkOf } from "./os-mark.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const ZHOU = "c".repeat(32);
const JORDAN = "d".repeat(32);

const member = (id: string, name: string, over: Partial<CloudMember> = {}): CloudMember => ({ id, name, manager: false, mayInvite: false, hasKey: false, ...over });
const me = member(ME, "Alex Lin", { manager: true });
const sam = member(SAM, "Sam Lee", { mayInvite: true, hasKey: true });
const zhou = member(ZHOU, "周航");
const jordan = member(JORDAN, "jordan");

const base: Extract<CloudProbe, { reachable: true }> = {
  reachable: true,
  me: { id: ME, name: "Alex Lin" },
  people: [me, sam],
  home: "/home/a",
  claudePath: "/home/a/.local/bin/claude",
  python3: true,
  os: "linux",
  loginDirs: [{ dir: "/home/a/.claude", state: "usable", expiresAt: 100 }],
  loginDir: { dir: "/home/a/.claude", state: "usable", expiresAt: 100 },
};
const offline: CloudProbe = { reachable: false, reason: "timeout", detail: "" };
const computer = (over: Partial<CloudComputer> = {}): CloudComputer => ({
  id: "gpubox",
  name: "gpubox",
  ssh: "dev@gpubox",
  claudeConfigDir: null,
  me: { id: ME, name: "Alex Lin" },
  roster: null,
  ...over,
});

describe("互联电脑状态：一件事、一个小点、一句话", () => {
  it("先后：还在连 → 连不上 → 没有 python3 → 还没起名 → 没装 Claude Code → 登录过期 → 看不出 → 一切正常", () => {
    strictEqual(statusFactOf(undefined).kind, "checking");
    deepStrictEqual(statusFactOf(offline), { kind: "offline", reason: "timeout", slow: false });
    strictEqual(statusFactOf({ ...base, python3: false, me: null }).kind, "python3");
    strictEqual(statusFactOf({ ...base, me: null, claudePath: null }).kind, "unnamed");
    strictEqual(statusFactOf({ ...base, claudePath: null }).kind, "claude");
    const expired: typeof base = { ...base, loginDirs: [{ dir: "/x", state: "expired", expiresAt: 5 }, { dir: "/y", state: "expired", expiresAt: 9 }], loginDir: null };
    strictEqual(statusFactOf(expired).kind, "login-expired");
    deepStrictEqual(loginStateOf(expired), { kind: "expired", latest: { dir: "/y", state: "expired", expiresAt: 9 } });
    const keychain: typeof base = { ...base, loginDirs: [{ dir: "/h", state: "unknown", expiresAt: null }], loginDir: { dir: "/h", state: "unknown", expiresAt: null } };
    strictEqual(statusFactOf(keychain).kind, "login-unknown");
    strictEqual(statusFactOf({ ...base, loginDirs: [], loginDir: null }).kind, "login-unknown");
    strictEqual(statusFactOf(base).kind, "ok");
  });
  it("小点：连不上红，要处理的琥珀；一切正常、还在连、登录看不出不画", () => {
    strictEqual(statusDotOf({ kind: "offline", reason: "refused", slow: false }), "red");
    for (const kind of ["unnamed", "claude", "login-expired"] as const) strictEqual(statusDotOf({ kind }), "amber", kind);
    for (const mac of [false, true]) strictEqual(statusDotOf({ kind: "python3", mac }), "amber", String(mac));
    for (const kind of ["ok", "checking", "login-unknown"] as const) {
      strictEqual(statusDotOf({ kind }), null, kind);
    }
  });
  it("一句话站在看的人的位置：管理员说该做什么，成员说该告诉谁；连不上说原因；都不再报这台的名字或地址（中英原样）", () => {
    strictEqual(statusLineOf({ kind: "ok" }, "member", "周航", "dev@x", "gpubox", zh), "状态：一切正常");
    strictEqual(statusLineOf({ kind: "login-expired" }, "manager", "", "dev@x", "gpubox", zh), "Claude Code 登录过期了：到那边重新登录");
    strictEqual(statusLineOf({ kind: "login-expired" }, "member", "周航", "dev@x", "gpubox", zh), "Claude Code 登录过期了，请告诉管理员周航");
    strictEqual(statusLineOf({ kind: "claude" }, "member", "Sam Lee", "dev@x", "gpubox", zh), "那边没有装 Claude Code，请告诉管理员 Sam Lee");
    strictEqual(statusLineOf({ kind: "claude" }, "member", "", "dev@x", "gpubox", zh), zh.cloud.status.self.claude("gpubox"));
    strictEqual(statusLineOf({ kind: "unnamed" }, "member", "周航", "dev@x", "gpubox", zh), zh.cloud.status.self.unnamed("gpubox"));
    strictEqual(statusLineOf({ kind: "offline", reason: "timeout", slow: false }, "member", "周航", "dev@x", "gpubox", zh), "连不上：连接超时。");
    const slow = statusFactOf({ reachable: false, reason: "timeout", detail: "Connection timed out during banner exchange" });
    deepStrictEqual(slow, { kind: "offline", reason: "timeout", slow: true });
    strictEqual(statusLineOf(slow, "manager", "", "dev@x", "gpubox", zh), zh.cloud.reason.timeout("dev@x", true));
    strictEqual(statusLineOf({ kind: "login-expired" }, "member", "Sam Lee", "dev@x", "gpubox", en), en.cloud.status.tell["login-expired"]("Sam Lee"));
  });
});

describe("我是谁、谁管、谁能邀请", () => {
  it("角色：没起名 unnamed；名册看不出谁管按管理员；否则按我那一条的标记", () => {
    strictEqual(roleOf(null, [me]), "unnamed");
    strictEqual(roleOf({ id: SAM, name: "Sam Lee" }, null), "manager");
    strictEqual(roleOf({ id: SAM, name: "Sam Lee" }, [member(SAM, "Sam Lee")]), "manager");
    strictEqual(roleOf({ id: ME, name: "Alex Lin" }, [me, sam]), "manager");
    strictEqual(roleOf({ id: SAM, name: "Sam Lee" }, [me, sam]), "member");
  });
  it("看的人：成员、名册里已经有人时还没起名的人按成员；其余按管理员", () => {
    strictEqual(viewerOf("member", "people"), "member");
    strictEqual(viewerOf("unnamed", "people"), "member");
    strictEqual(viewerOf("unnamed", "empty"), "manager");
    strictEqual(viewerOf("unnamed", "unreadable"), "manager");
    strictEqual(viewerOf("manager", "people"), "manager");
    strictEqual(rosterStateOf(null), "unreadable");
    strictEqual(rosterStateOf({ people: [] }), "empty");
  });
});

describe("列表的一行", () => {
  it("系统：连上读到的为准；没有 python3（问不到）、还没连上过是 unknown；四个系统与 unknown 都有图标", () => {
    strictEqual(osOf(computer({ roster: { people: [], seenAt: 1, os: "linux" } }), { ...base, os: "macos" }), "macos");
    strictEqual(osOf(computer(), { ...base, python3: false, os: "unknown" }), "unknown");
    strictEqual(osOf(computer({ roster: { people: [], seenAt: 1, os: "windows" } }), { ...base, python3: false, os: "unknown" }), "windows");
    strictEqual(osOf(computer(), undefined), "unknown");
    deepStrictEqual((["linux", "macos", "windows", "harmony"] as const).map(osMarkOf), ["linux", "apple", "windows", "other"]);
    for (const os of ["linux", "macos", "windows", "harmony", "unknown"] as const) {
      strictEqual(zh.cloud.os[os].length > 0 && en.cloud.os[os].length > 0, true, os);
    }
    strictEqual(zh.cloud.os.harmony, "鸿蒙");
    strictEqual(en.cloud.os.unknown, "Unknown system");
  });
});

describe("零散", () => {
  it("在这台电脑上还没起名才催；连不上 / 没有 python3 时不催（问不到名册）", () => {
    strictEqual(needsName(base), false);
    strictEqual(needsName({ ...base, me: null }), true);
    strictEqual(needsName({ ...base, me: null, python3: false }), false);
    strictEqual(needsName(offline), false);
    strictEqual(needsName(undefined), false);
  });
  it("日期写法", () => {
    const now = new Date(2026, 11, 5).getTime();
    strictEqual(shortDate(new Date(2026, 11, 26).getTime(), now), "12-26");
    strictEqual(shortDate(new Date(2027, 0, 3).getTime(), now), "2027-01-03");
  });
});

describe("Mac 当互联电脑：缺 python3 说命令行工具、登录看不出说钥匙串", () => {
  const mac: typeof base = { ...base, os: "macos" };
  const unknownLogin = { loginDirs: [{ dir: "/Users/a/.claude", state: "unknown" as const, expiresAt: null }], loginDir: { dir: "/Users/a/.claude", state: "unknown" as const, expiresAt: null } };
  it("没有能跑的 python3：macOS 带 mac，别的系统不带；都是琥珀色、给再试一次", () => {
    deepStrictEqual(statusFactOf({ ...mac, python3: false }), { kind: "python3", mac: true });
    deepStrictEqual(statusFactOf({ ...base, python3: false }), { kind: "python3", mac: false });
    deepStrictEqual(statusFactOf({ ...base, python3: false, os: "unknown" }), { kind: "python3", mac: false });
    strictEqual(statusDotOf(statusFactOf({ ...mac, python3: false })), "amber");
  });

  it("python3 那一句：Mac 上说命令行工具与 xcode-select --install（管理员）/ 告诉管理员（成员）；Linux 照旧", () => {
    const fact = statusFactOf({ ...mac, python3: false });
    strictEqual(
      statusLineOf(fact, "manager", "", "alex@mac-mini", "mac-mini", zh),
      "那边没有能用的 python3，Orbita 用不了它：Mac 上的 python3 随命令行工具一起装，在那边运行 xcode-select --install 后再试一次",
    );
    strictEqual(
      statusLineOf(fact, "manager", "", "alex@mac-mini", "mac-mini", en),
      "It has no working python3, so Orbita can't use it. On a Mac, python3 comes with the Command Line Tools: run xcode-select --install there, then try again",
    );
    strictEqual(
      statusLineOf(fact, "member", "周航", "alex@mac-mini", "mac-mini", zh),
      "那边没有能用的 python3，Orbita 用不了它（Mac 上它随命令行工具一起装），请告诉管理员周航",
    );
    strictEqual(
      statusLineOf(fact, "member", "Sam Lee", "alex@mac-mini", "mac-mini", en),
      "It has no working python3, so Orbita can't use it (on a Mac it comes with the Command Line Tools). Please tell Sam Lee, who manages it",
    );
    strictEqual(statusLineOf(fact, "member", "", "alex@mac-mini", "mac-mini", en), en.cloud.status.self.python3Mac("mac-mini"));
    strictEqual(statusLineOf(statusFactOf({ ...base, python3: false }), "manager", "", "dev@gpubox", "gpubox", en), en.cloud.status.self.python3("gpubox"));
  });

  it("登录看不出（Mac 上没有凭据文件）：不挡、没有小点", () => {
    for (const probe of [{ ...mac, ...unknownLogin }, { ...mac, loginDirs: [], loginDir: null }]) {
      const fact = statusFactOf(probe);
      strictEqual(fact.kind, "login-unknown");
      strictEqual(statusDotOf(fact), null);
    }
    strictEqual(statusDotOf(statusFactOf({ ...base, ...unknownLogin })), null);
  });

  it("Mac 上文件明确说的照旧：有效到哪天是 ok，过期是 login-expired（琥珀色）", () => {
    strictEqual(statusFactOf(mac).kind, "ok");
    const expired: typeof base = { ...mac, loginDirs: [{ dir: "/Users/a/.claude", state: "expired", expiresAt: 5 }], loginDir: null };
    strictEqual(statusFactOf(expired).kind, "login-expired");
    strictEqual(statusDotOf(statusFactOf(expired)), "amber");
  });

  it("钥匙串那一句与加电脑时那一句（中英）", () => {
    strictEqual(
      zh.cloud.loginUnknownKeychain("mac-mini"),
      "从这里看不出 Claude Code 是否已登录：Mac 上它把登录存在钥匙串里。如果在那边对话失败，经 ssh 登上去运行 claude doctor，看有没有钥匙串的警告。",
    );
    strictEqual(
      en.cloud.loginUnknownKeychain("mac-mini"),
      "Can't tell from here whether Claude Code is signed in: on a Mac it keeps the login in the Keychain. If chats there fail, run claude doctor there over ssh and look for a Keychain warning.",
    );
    strictEqual(
      zh.cloud.connect.python3Mac("工作室"),
      "连上了，但那边没有能用的 python3，Orbita 要用它。Mac 上的 python3 随命令行工具一起装：在那边运行 xcode-select --install，装好之后再试一次。",
    );
    strictEqual(
      en.cloud.connect.python3Mac("studio"),
      "Connected, but it has no working python3, which Orbita needs. On a Mac, python3 comes with the Command Line Tools: run xcode-select --install there, then try again.",
    );
  });
});

describe("会话保留：一行，管理员多一个「保留更久」", () => {
  it("没设过（Claude Code 默认 30 天）：谁都看得到「30 天后删除」，只有管理员有按钮", () => {
    deepStrictEqual(retentionRowOf({ dir: "/h/.claude", days: "default" }, "manager"), { value: { kind: "days", days: 30 }, longer: true });
    deepStrictEqual(retentionRowOf({ dir: "/h/.claude", days: "default" }, "member"), { value: { kind: "days", days: 30 }, longer: false });
    deepStrictEqual(retentionRowOf({ dir: "/h/.claude", days: 14 }, "manager"), { value: { kind: "days", days: 14 }, longer: true });
  });

  it("已经够长：照实写天数，没有按钮", () => {
    deepStrictEqual(retentionRowOf({ dir: "/h/.claude", days: 3650 }, "manager"), { value: { kind: "days", days: 3650 }, longer: false });
  });

  it("读不出：写读不出，没有按钮；旧版助手不报这一项：不出这一行", () => {
    for (const viewer of ["manager", "member"] as const) deepStrictEqual(retentionRowOf({ dir: "/h/.claude", days: "unknown" }, viewer), { value: { kind: "unknown" }, longer: false });
    strictEqual(retentionRowOf(undefined, "manager"), null);
  });

  it("文案：标签、值、按钮", () => {
    deepStrictEqual([zh.cloud.retention.label, zh.cloud.retention.value(30), zh.cloud.retention.longer], ["会话保留", "30 天后删除", "保留更久"]);
    deepStrictEqual([en.cloud.retention.label, en.cloud.retention.value(30), en.cloud.retention.longer], ["Session retention", "Deleted after 30 days", "Keep them longer"]);
  });

  it("界面：按钮默认收着，打开的才是原来那一块（为什么、谁来跑、命令）", () => {
    const source = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    ok(source.includes("const [longer, setLonger] = useState(false);"));
    ok(source.includes("retention.longer && longer &&") && source.includes("<RetentionDetail"));
  });
});

describe("成员那一块：行本身不可点就没有悬停；有事可做的行「⋯」一直在，没事可做的行没有", () => {
  const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
  const rules = (selector: RegExp): string[] => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => selector.test(m[1] ?? "")).map((m) => `${m[1]}{${m[2]}}`);

  it("cloud.css 里成员行没有 :hover / :focus-within，「⋯」平时不藏", () => {
    deepStrictEqual(rules(/\.cloud-person[^-\w]*:(hover|focus-within)/), []);
    for (const rule of rules(/\.cloud-person-more/)) doesNotMatch(rule, /opacity\s*:\s*0|visibility\s*:\s*hidden|display\s*:\s*none/);
  });

});

describe("互联设置各页：字只有四种、动作都是按钮、没有下划线", () => {
  const css = ["cloud.css", "join.css", "route.css"].map((file) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8")).join("\n");

  it("字号只有 base 与 sm，字重只有常规与半粗，字体只多一个等宽", () => {
    deepStrictEqual([...new Set([...css.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]))].sort(), ["var(--font-size-base)", "var(--font-size-sm)"]);
    deepStrictEqual([...new Set([...css.matchAll(/font-weight:\s*([^;]+);/g)].map((m) => m[1]))].sort(), ["var(--weight-regular)", "var(--weight-semibold)"]);
    deepStrictEqual([...new Set([...css.matchAll(/font-family:\s*([^;]+);/g)].map((m) => m[1]))].sort(), ["var(--font-family-base)", "var(--font-family-mono)"]);
  });

  it("没有下划线；没有文字按钮 notice-exit", () => {
    doesNotMatch(css, /text-decoration\s*:\s*underline/);
    const pages = ["CloudSettings.tsx", "JoinCloudComputer.tsx", "ConnectHelp.tsx", "SetupGuide.tsx", "InviteSheet.tsx", "RouteGuide.tsx", "ErrorActions.tsx", "LineMeasure.tsx", "LinesPanel.tsx", "StepList.tsx", "CardWall.tsx", "OsMark.tsx", "TeamBlock.tsx"];
    const uses = pages.flatMap((file) => [...readFileSync(new URL(`./${file}`, import.meta.url), "utf8").matchAll(/className="notice-exit[^"]*"/g)].map((m) => `${file}: ${m[0]}`));
    deepStrictEqual(uses, []);
  });

  it("详情里的「保存」、「移除」与它的确认、出错时的「再试一次」都是带框的按钮；名字、地址是框本身", () => {
    const source = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    const field = source.slice(source.indexOf("function InlineField("), source.indexOf("function NameField("));
    ok(field.includes('<button type="button" className="pv-btn line" data-role="save"'));
    ok(field.includes('className="pv-input cl-field"'));
    ok(source.includes("<NameField "));
    ok(!source.includes("<AddressField "), "地址只读：线路由「线路」那一页管");
    ok(!source.includes("<MeField "), "名字跟着团队，不按电脑改");
    ok(source.includes('<button type="button" className="pv-btn line" data-remove onClick={() => setArmed(true)}>'));
    ok(source.includes('className="pv-btn danger-solid"'));
    ok(readFileSync(new URL("./ErrorActions.tsx", import.meta.url), "utf8").includes('<button type="button" className="pv-btn line" data-focus data-retry'));
  });
});

describe("互联设置各页：按钮看起来就是按钮", () => {
  const pages = ["CloudSettings.tsx", "JoinCloudComputer.tsx", "ConnectHelp.tsx", "SetupGuide.tsx", "InviteSheet.tsx", "RouteGuide.tsx", "ErrorActions.tsx", "LineMeasure.tsx", "LinesPanel.tsx", "StepList.tsx", "CardWall.tsx", "OsMark.tsx", "TeamBlock.tsx"];
  const FRAMED = new Set(["line", "accent", "danger-solid"]);
  /** 收起的卡（整张是一个按钮）、分段键的一段、做完可点回去的步骤行、团队的成员条、⋯ */
  const ALLOWED = new Set(["cl-card", "cl-tab", "cl-step-reopen", "cl-team-strip", "cl-more"]);

  /** 从 from 起读一个 JSX 属性值或整个开标签：花括号里的 > 不算结束 */
  function readUntil(source: string, from: number, stop: (ch: string) => boolean): string {
    let depth = 0;
    for (let i = from; i < source.length; i++) {
      const ch = source[i] ?? "";
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      if (depth === 0 && i > from && stop(ch)) return source.slice(from, i + 1);
    }
    return source.slice(from);
  }

  function classChoices(value: string): string[] {
    if (value.startsWith('"')) return [value.slice(1, value.indexOf('"', 1))];
    if (value.startsWith("{`")) {
      const body = value.slice(2);
      const cut = body.search(/\$\{|`/);
      return [cut < 0 ? body : body.slice(0, cut)];
    }
    return [...value.replace(/[=!]==\s*"[^"]*"/g, "").matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
  }

  function buttonsOf(source: string): { at: string; choices: string[] }[] {
    return [...source.matchAll(/<button\b/g)].map((m) => {
      const start = m.index ?? 0;
      const tag = readUntil(source, start, (ch) => ch === ">");
      const at = tag.indexOf("className=");
      const value = at < 0 ? "" : tag.startsWith('"', at + 10) ? readUntil(tag, at + 10, (ch) => ch === '"') : readUntil(tag, at + 10, (ch) => ch === "}");
      return { at: `:${source.slice(0, start).split("\n").length}`, choices: value === "" ? [] : classChoices(value) };
    });
  }

  it("每个 <button> 都带框（line / accent / danger-solid），或者在短短的放行单上", () => {
    const bare: string[] = [];
    for (const file of pages) {
      for (const button of buttonsOf(readFileSync(new URL(`./${file}`, import.meta.url), "utf8"))) {
        const ok = button.choices.length > 0 && button.choices.every((choice) => {
          const tokens = choice.split(/\s+/);
          return (tokens.includes("pv-btn") && tokens.some((token) => FRAMED.has(token))) || tokens.some((token) => ALLOWED.has(token));
        });
        if (!ok) bare.push(`${file}${button.at}: ${button.choices.join(" | ") || "(没有 className)"}`);
      }
    }
    deepStrictEqual(bare, []);
  });

  /** SelectButton 是设置页的下拉触发键（settings/SettingControls.tsx），WallButton 是卡片墙页工具栏和组头的键（settings/WallToolbar.tsx），画出来都是带框的 <button> */
  it("点击只挂在 <button> 上：不拿 div / span / li 当按钮", () => {
    const misuse: string[] = [];
    for (const file of pages) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      for (const m of source.matchAll(/\sonClick=/g)) {
        const before = source.slice(0, m.index ?? 0);
        const tag = /<([A-Za-z][\w.]*)\b[^<]*$/.exec(before)?.[1];
        if (tag !== "button" && tag !== "SelectButton" && tag !== "WallButton") misuse.push(`${file}:${before.split("\n").length}: <${tag ?? "?"}>`);
      }
    }
    deepStrictEqual(misuse, []);
  });

  it("收起的卡与点开那张的卡头里只有系统记号、字和格子：没有别的按钮、三角、图标上的点", () => {
    const source = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    for (const [head, end] of [['className="pv-vcard cl-card" data-row', "</button>"], ['<div className="cl-card-head-main">', "</div>"]] as const) {
      const at = source.indexOf(head);
      ok(at > 0, head);
      const inside = source.slice(at + head.length, source.indexOf(end, at));
      const tags = [...inside.matchAll(/<([A-Za-z][\w.]*)/g)].map((m) => m[1]);
      deepStrictEqual([...new Set(tags)].sort(), ["Squares", "SystemMark", "span"], head);
      ok(inside.includes("{stateLine}"), head);
      doesNotMatch(inside, /cloud-dot|cl-dot|<Icon /);
    }
    const mark = source.slice(source.indexOf("function SystemMark("), source.indexOf("function Squares("));
    ok(mark.includes('<span className="pv-logo-tile cl-mark" data-pending aria-hidden="true" />'));
    ok(mark.includes("<OsMark os={os.os} size={22} label={t.cloud.os[os.os]} />"));
  });;

  it("点开那张的卡头不是按钮：收起只有右上角那个带框的键，焦点落在它上面", () => {
    const source = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    doesNotMatch(source, /<button[^>]*className="cl-card-head-main"/);
    ok(source.includes('<button type="button" ref={headRef} className="pv-btn line cl-icon-btn" data-collapse aria-expanded'));
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    const head = css.slice(css.indexOf(".cl-card-head-main {"), css.indexOf("}", css.indexOf(".cl-card-head-main {")));
    doesNotMatch(head, /cursor: pointer/);
  });

  it("系统记号只是一块底色，不是一个框", () => {
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    const mark = css.slice(css.indexOf(".pv-logo-tile.cl-mark {"), css.indexOf("}", css.indexOf(".pv-logo-tile.cl-mark {")));
    ok(mark.includes("border-color: transparent"));
    ok(mark.includes("background: var(--color-bg-muted)"));
    doesNotMatch(css, /\.cl-mark\[data-pending\]/);
  });

  it("详情 / 线路是一个带框的分段键，选中的那段铺底", () => {
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    const tabs = css.slice(css.indexOf(".cl-tabs {"), css.indexOf("}", css.indexOf(".cl-tabs {")));
    ok(tabs.includes("border: 1px solid var(--color-border-default)"));
    const on = css.slice(css.indexOf('.cl-tab[aria-selected="true"] {'), css.indexOf("}", css.indexOf('.cl-tab[aria-selected="true"] {')));
    ok(on.includes("background: var(--color-bg-active)"));
    ok(css.includes(".cl-tab:hover {\n  background: var(--option-hover-bg);"));
  });

  it("成员条带框、贴着内容，右端有三角", () => {
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    const strip = css.slice(css.indexOf(".cl-team-strip {"), css.indexOf("}", css.indexOf(".cl-team-strip {")));
    ok(strip.includes("border: 1px solid var(--color-border-default)"));
    ok(strip.includes("flex: 0 1 auto"));
    doesNotMatch(strip, /margin-left/);
    const block = readFileSync(new URL("./TeamBlock.tsx", import.meta.url), "utf8");
    ok(block.includes('<Icon name={open ? "chevron-up" : "chevron-down"}'));
  });

  it("还在等的那台不能点：虚线框、不跟悬停", () => {
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    const waiting = css.slice(css.indexOf(".pv-cards.large .cl-card-waiting {"), css.indexOf("}", css.indexOf(".pv-cards.large .cl-card-waiting {")));
    ok(waiting.includes("border-style: dashed"));
    ok(waiting.includes("cursor: default"));
    ok(css.includes(".pv-cards.large .cl-card-waiting:hover {\n  border-color: var(--color-border-subtle);\n  box-shadow: none;"));
  });

  it("做完可以点回去的那一步：右端一个三角，悬停铺底", () => {
    const list = readFileSync(new URL("./StepList.tsx", import.meta.url), "utf8");
    const reopen = list.slice(list.indexOf('className="cl-step-row cl-step-reopen"'), list.indexOf("</button>", list.indexOf('className="cl-step-row cl-step-reopen"')));
    ok(reopen.includes('<Icon name="chevron-down"'));
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    ok(css.includes(".cl-step-reopen:hover {\n  background: var(--option-hover-bg);"));
  });

  it("用户点名的几个：填邀请码时的取消、「显示指纹」、展开键都带框", () => {
    const join = readFileSync(new URL("./JoinCloudComputer.tsx", import.meta.url), "utf8");
    ok(join.includes('<button type="button" className="pv-btn line" onClick={props.onCancel}>'));
    ok(readFileSync(new URL("./ConnectHelp.tsx", import.meta.url), "utf8").includes('"pv-btn line cloud-disclosure"'));
    ok(readFileSync(new URL("./SetupGuide.tsx", import.meta.url), "utf8").includes("className={`pv-btn line cloud-disclosure"));
  });;
});


describe("关上邀请窗时撤掉没人收到的那份", () => {
  const invite = { id: "a".repeat(32) };
  it("复制过（按钮或在框里选中复制）：留着", () => {
    strictEqual(unsentInviteOf({ invite, copied: true }), null);
  });
  it("一次都没复制：撤这一份", () => {
    strictEqual(unsentInviteOf({ invite, copied: false }), invite.id);
  });
  it("没开出码（旧助手、没开成）：没什么可撤", () => {
    strictEqual(unsentInviteOf({ invite: null, copied: false }), null);
  });
  it("撤成了：列表换成那边回的；撤不成：那一行不动（照样会到期，也能手动撤）", () => {
    deepStrictEqual(invitesAfterUnsentWithdraw({ ok: true, invites: [{ id: "b".repeat(32), expiresAt: 5 }] }), [{ id: "b".repeat(32), expiresAt: 5 }]);
    strictEqual(invitesAfterUnsentWithdraw({ ok: false, failure: "offline", detail: "timeout" }), null);
  });
});
