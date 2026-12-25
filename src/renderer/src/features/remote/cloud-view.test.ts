import { deepStrictEqual, doesNotMatch, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { CloudComputer, CloudMember, CloudProbe } from "@shared/remote-setup";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  invitesAfterUnsentWithdraw,
  invitesShownOf,
  unsentInviteOf,
  cloudRowOf,
  loginStateOf,
  mayInviteOf,
  memberCaptionOf,
  memberMenuOf,
  memberOrderOf,
  needsName,
  osOf,
  pendingMemberOf,
  retentionRowOf,
  roleOf,
  rosterStateOf,
  shortDate,
  statusDetailsOf,
  statusDotOf,
  statusFactOf,
  statusLineOf,
  statusStartsOpen,
  viewerOf,
} from "./cloud-view.ts";
import { osIconOf } from "./os-mark.ts";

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
  it("小点：连不上红，要处理的琥珀；一切正常、还在连、登录看不出不画；有小点的状态卡一打开就展开", () => {
    strictEqual(statusDotOf({ kind: "offline", reason: "refused", slow: false }), "red");
    for (const kind of ["unnamed", "claude", "login-expired"] as const) strictEqual(statusDotOf({ kind }), "amber", kind);
    for (const mac of [false, true]) strictEqual(statusDotOf({ kind: "python3", mac }), "amber", String(mac));
    for (const kind of ["ok", "checking", "login-unknown"] as const) {
      strictEqual(statusDotOf({ kind }), null, kind);
      strictEqual(statusStartsOpen({ kind }), false, kind);
    }
    strictEqual(statusStartsOpen({ kind: "offline", reason: "timeout", slow: false }), true);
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

describe("状态那一块展开后只补头一行没说的", () => {
  const expired: typeof base = { ...base, loginDirs: [{ dir: "/x", state: "expired", expiresAt: 5 }], loginDir: null };
  const keychain: typeof base = { ...base, loginDirs: [{ dir: "/h", state: "unknown", expiresAt: null }], loginDir: { dir: "/h", state: "unknown", expiresAt: null } };
  const details = (probe: CloudProbe | undefined, viewer: "manager" | "member" = "manager") => statusDetailsOf(statusFactOf(probe), probe, viewer);
  it("一切正常：登录一行写有效到哪天，没有 Claude Code 一行、没有再试一次", () => {
    deepStrictEqual(details(base), { claude: false, login: "full", retry: false });
  });
  it("连不上、还在连：都不出（原因的下一步、原话、再试一次在连不上的说明里）", () => {
    deepStrictEqual(details(offline), { claude: false, login: null, retry: false });
    deepStrictEqual(details(undefined), { claude: false, login: null, retry: false });
  });
  it("没有 python3：只在头一行说，不再出 Claude Code 那一行的「缺 python3」，也没有登录一行；给再试一次", () => {
    deepStrictEqual(details({ ...base, python3: false }), { claude: false, login: null, retry: true });
    deepStrictEqual(details({ ...base, python3: false, claudePath: null }), { claude: true, login: null, retry: true });
  });
  it("没装 Claude Code：头一行说的就是它，不出那一行", () => {
    deepStrictEqual(details({ ...base, claudePath: null }), { claude: false, login: "full", retry: true });
  });
  it("登录过期：只补哪天与目录；看不出：只补目录，没有目录就不出", () => {
    deepStrictEqual(details(expired), { claude: false, login: "expired-on", retry: true });
    deepStrictEqual(details(keychain), { claude: false, login: "dir", retry: false });
    deepStrictEqual(details({ ...base, loginDirs: [], loginDir: null }), { claude: false, login: null, retry: false });
  });
  it("还没起名：头一行说起名，登录照常写，不给再试一次；成员看不到维护的几行", () => {
    deepStrictEqual(details({ ...base, me: null }), { claude: false, login: "full", retry: false });
    deepStrictEqual(details(expired, "member"), { claude: false, login: null, retry: true });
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
  it("邀请同事：管理员总能；成员要有「可以邀请」；没起名不出", () => {
    strictEqual(mayInviteOf("manager", { id: ME, name: "Alex Lin" }, [me]), true);
    strictEqual(mayInviteOf("member", { id: SAM, name: "Sam Lee" }, [me, sam]), true);
    strictEqual(mayInviteOf("member", { id: ZHOU, name: "周航" }, [me, zhou]), false);
    // 本机记着名字、名册里没有了
    strictEqual(mayInviteOf("unnamed", null, [me]), false);
    strictEqual(mayInviteOf("unnamed", null, null), false);
  });
});

describe("列表的一行", () => {
  it("只有人数、邀请同事、小点与系统；连不上时用本机记着的名册与系统，不出邀请", () => {
    deepStrictEqual(cloudRowOf(computer(), base), { os: "linux", count: 2, invite: true, dot: null });
    const asMember: CloudProbe = { ...base, me: { id: ZHOU, name: "周航" }, people: [me, zhou] };
    deepStrictEqual(cloudRowOf(computer({ me: { id: ZHOU, name: "周航" } }), asMember), { os: "linux", count: 2, invite: false, dot: null });
    const cached = computer({ roster: { people: [me, sam, jordan], seenAt: 5, os: "macos" } });
    deepStrictEqual(cloudRowOf(cached, offline), { os: "macos", count: 3, invite: false, dot: "red" });
    deepStrictEqual(cloudRowOf(computer(), undefined), { os: "unknown", count: null, invite: false, dot: null });
    strictEqual(cloudRowOf(computer({ me: null }), { ...base, me: null, people: [] }).count, null);
    strictEqual(cloudRowOf(computer({ me: null, roster: { people: [], seenAt: 1, os: "linux" } }), offline).count, null);
  });
  it("系统：连上读到的为准；没有 python3（问不到）、还没连上过是 unknown；四个系统与 unknown 都有图标", () => {
    strictEqual(osOf(computer({ roster: { people: [], seenAt: 1, os: "linux" } }), { ...base, os: "macos" }), "macos");
    strictEqual(osOf(computer(), { ...base, python3: false, os: "unknown" }), "unknown");
    strictEqual(osOf(computer({ roster: { people: [], seenAt: 1, os: "windows" } }), { ...base, python3: false, os: "unknown" }), "windows");
    strictEqual(osOf(computer(), undefined), "unknown");
    for (const os of ["linux", "macos", "windows", "harmony", "unknown"] as const) {
      strictEqual(osIconOf(os), "server", os);
      strictEqual(zh.cloud.os[os].length > 0 && en.cloud.os[os].length > 0, true, os);
    }
    strictEqual(zh.cloud.os.harmony, "鸿蒙");
    strictEqual(en.cloud.os.unknown, "Unknown system");
  });
});

describe("成员卡", () => {
  it("顺序：我、管理员、其余；同档照名册顺序", () => {
    const people = [jordan, member(ZHOU, "周航", { manager: true }), sam, me];
    deepStrictEqual(
      memberOrderOf(people, ME).map((p) => p.name),
      ["Alex Lin", "周航", "jordan", "Sam Lee"],
    );
  });
  it("一行小字：你 / 管理员 / 可以邀请；管理员不写可以邀请", () => {
    deepStrictEqual(memberCaptionOf(me, ME), ["you", "manager"]);
    deepStrictEqual(memberCaptionOf(sam, ME), ["mayInvite"]);
    deepStrictEqual(memberCaptionOf(member(SAM, "Sam Lee", { manager: true, mayInvite: true }), ME), ["manager"]);
    deepStrictEqual(memberCaptionOf(jordan, ME), []);
  });
  it("管理员看别人：设为 / 取消管理员、让他邀请 / 不再让他邀请（管理员不列）、移除", () => {
    const people = [me, sam, jordan];
    deepStrictEqual(memberMenuOf(sam, people, ME, "manager", true).map((i) => i.kind), ["make-manager", "revoke-invite", "remove"]);
    deepStrictEqual(memberMenuOf(jordan, people, ME, "manager", true).map((i) => i.kind), ["make-manager", "grant-invite", "remove"]);
    const boss = member(SAM, "Sam Lee", { manager: true, mayInvite: true });
    deepStrictEqual(memberMenuOf(boss, [me, boss], ME, "manager", true).map((i) => i.kind), ["unset-manager", "remove"]);
  });
  it("成员看别人没有菜单；连不上（旧名单）谁都没有菜单；没起名没有菜单", () => {
    const people = [member(ZHOU, "周航", { manager: true }), member(ME, "Alex Lin"), sam];
    deepStrictEqual(memberMenuOf(sam, people, ME, "member", true), []);
    deepStrictEqual(memberMenuOf(sam, [me, sam], ME, "manager", false), []);
    deepStrictEqual(memberMenuOf(me, [me, sam], ME, "manager", false), []);
    deepStrictEqual(memberMenuOf(sam, [me, sam], null, "unnamed", true), []);
  });
  it("我自己：改我的名字；管理员另有取消我的管理员，唯一的一位照样列出但点不了；从不移除自己", () => {
    deepStrictEqual(memberMenuOf(me, [me, sam], ME, "manager", true).map((i) => i.kind), ["rename-me", "picture-me", "step-down-blocked"]);
    const other = member(SAM, "Sam Lee", { manager: true });
    deepStrictEqual(memberMenuOf(me, [me, other], ME, "manager", true).map((i) => i.kind), ["rename-me", "picture-me", "step-down"]);
    deepStrictEqual(memberMenuOf(member(ME, "Alex Lin"), [other, member(ME, "Alex Lin")], ME, "member", true).map((i) => i.kind), ["rename-me", "picture-me"]);
  });
  it("等着确认的那一件：名单变了、连不上、他不在了就作废", () => {
    const other = member(SAM, "Sam Lee", { manager: true });
    const stepDown = { kind: "step-down" as const, personId: ME };
    deepStrictEqual(pendingMemberOf(stepDown, [me, other], ME, "manager", true), stepDown);
    strictEqual(pendingMemberOf(stepDown, [me, sam], ME, "manager", true), null);
    const remove = { kind: "remove" as const, personId: SAM };
    deepStrictEqual(pendingMemberOf(remove, [me, sam], ME, "manager", true), remove);
    strictEqual(pendingMemberOf(remove, [me, sam], ME, "manager", false), null);
    strictEqual(pendingMemberOf(remove, [me], ME, "manager", true), null);
    strictEqual(pendingMemberOf(remove, [me, sam], ME, "member", true), null);
    strictEqual(pendingMemberOf(null, [me], ME, "manager", true), null);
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
  const details = (probe: CloudProbe, viewer: "manager" | "member" = "manager") => statusDetailsOf(statusFactOf(probe), probe, viewer);

  it("没有能跑的 python3：macOS 带 mac，别的系统不带；都是琥珀色、给再试一次", () => {
    deepStrictEqual(statusFactOf({ ...mac, python3: false }), { kind: "python3", mac: true });
    deepStrictEqual(statusFactOf({ ...base, python3: false }), { kind: "python3", mac: false });
    deepStrictEqual(statusFactOf({ ...base, python3: false, os: "unknown" }), { kind: "python3", mac: false });
    strictEqual(statusDotOf(statusFactOf({ ...mac, python3: false })), "amber");
    deepStrictEqual(details({ ...mac, python3: false }), { claude: false, login: null, retry: true });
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

  it("登录看不出（Mac 上没有凭据文件）：不挡、没有小点、不自动展开；详情补钥匙串那一句（有没有目录都补）", () => {
    for (const probe of [{ ...mac, ...unknownLogin }, { ...mac, loginDirs: [], loginDir: null }]) {
      const fact = statusFactOf(probe);
      strictEqual(fact.kind, "login-unknown");
      strictEqual(statusDotOf(fact), null);
      strictEqual(statusStartsOpen(fact), false);
      deepStrictEqual(details(probe), { claude: false, login: "keychain", retry: false });
      deepStrictEqual(details(probe, "member"), { claude: false, login: null, retry: false });
    }
    // API key 一类的登录没有凭据文件
    deepStrictEqual(details({ ...base, ...unknownLogin }), { claude: false, login: "dir", retry: false });
    strictEqual(statusDotOf(statusFactOf({ ...base, ...unknownLogin })), null);
  });

  it("Mac 上文件明确说的照旧：有效到哪天是 ok，过期是 login-expired（琥珀色）", () => {
    strictEqual(statusFactOf(mac).kind, "ok");
    deepStrictEqual(details(mac), { claude: false, login: "full", retry: false });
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

  it("「⋯」有没有只看菜单里有没有东西", () => {
    const source = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    ok(source.includes("{items.length > 0 && busy !== person.id && ("));
  });

  it("谁看到什么：管理员对别人、对自己都有；成员只对自己有；连不上、我还没起名时谁都没有", () => {
    const me = member(ME, "Alex Lin", { manager: true });
    const sam = member(SAM, "Sam Lee");
    const people = [me, sam];
    ok(memberMenuOf(sam, people, ME, "manager", true).length > 0);
    ok(memberMenuOf(me, people, ME, "manager", true).length > 0);
    ok(memberMenuOf(sam, [member(ME, "Alex Lin"), sam], ME, "member", true).length === 0);
    ok(memberMenuOf(member(ME, "Alex Lin"), [member(ME, "Alex Lin"), sam], ME, "member", true).length > 0);
    for (const person of people) {
      strictEqual(memberMenuOf(person, people, ME, "manager", false).length, 0);
      strictEqual(memberMenuOf(person, people, null, "unnamed", true).length, 0);
    }
  });
});

describe("互联设置各页：字只有四种、动作都是按钮、没有下划线", () => {
  const css = ["cloud.css", "join.css", "route.css"].map((file) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8")).join("\n");

  it("字号只有 base 与 sm，字重只有常规与半粗，字体只多一个等宽", () => {
    deepStrictEqual([...new Set([...css.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]))].sort(), ["var(--font-size-base)", "var(--font-size-sm)"]);
    deepStrictEqual([...new Set([...css.matchAll(/font-weight:\s*([^;]+);/g)].map((m) => m[1]))].sort(), ["var(--weight-regular)", "var(--weight-semibold)"]);
    deepStrictEqual([...new Set([...css.matchAll(/font-family:\s*([^;]+);/g)].map((m) => m[1]))].sort(), ["var(--font-family-base)", "var(--font-family-mono)"]);
  });

  it("没有下划线；文字按钮 notice-exit 只剩「在等对方」那一行句尾的出口", () => {
    doesNotMatch(css, /text-decoration\s*:\s*underline/);
    const pages = ["CloudSettings.tsx", "JoinCloudComputer.tsx", "ConnectHelp.tsx", "SetupGuide.tsx", "InviteSheet.tsx", "RouteGuide.tsx", "UnfinishedRow.tsx"];
    const uses = pages.flatMap((file) => [...readFileSync(new URL(`./${file}`, import.meta.url), "utf8").matchAll(/className="notice-exit[^"]*"/g)].map((m) => `${file}: ${m[0]}`));
    deepStrictEqual(uses, ['JoinCloudComputer.tsx: className="notice-exit join-check"']);
  });

  it("状态那一块：编辑、移除、线路那一行的「选一条」都是带框的按钮", () => {
    const source = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    ok(source.includes('<button type="button" className="pv-btn line" onClick={props.onEdit}>'));
    ok(source.includes('<button type="button" className="pv-btn line cloud-remove" onClick={() => setArmed(true)}>'));
    ok(source.includes('<button type="button" className="pv-btn line route-fact-link" onClick={props.onRoute}>'));
  });
});

describe("互联设置各页：按钮看起来就是按钮", () => {
  const pages = ["CloudSettings.tsx", "JoinCloudComputer.tsx", "ConnectHelp.tsx", "SetupGuide.tsx", "InviteSheet.tsx", "RouteGuide.tsx", "UnfinishedRow.tsx"];
  const FRAMED = new Set(["line", "accent", "danger-solid"]);
  /** 图标按钮、顶上的返回行、整行可点的展开头，和留给设计规则分支的那一个 notice-exit */
  const ALLOWED = new Set(["cloud-dot", "cloud-row-toggle", "cloud-person-picture", "cloud-person-more", "cloud-status-head", "join-back", "join-check"]);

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

  it("点击只挂在 <button> 上：不拿 div / span / li 当按钮", () => {
    const misuse: string[] = [];
    for (const file of pages) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      for (const m of source.matchAll(/\sonClick=/g)) {
        const before = source.slice(0, m.index ?? 0);
        const tag = /<([A-Za-z][\w.]*)\b[^<]*$/.exec(before)?.[1];
        if (tag !== "button") misuse.push(`${file}:${before.split("\n").length}: <${tag ?? "?"}>`);
      }
    }
    deepStrictEqual(misuse, []);
  });

  it("用户点名的几个：第 4 步的取消、「我自己来」、「显示指纹」、展开键都带框", () => {
    const join = readFileSync(new URL("./JoinCloudComputer.tsx", import.meta.url), "utf8");
    ok(join.includes('className="pv-btn line cloud-self"'));
    ok(join.includes('<button type="button" className="pv-btn line" disabled={props.busy} onClick={props.onCancel}>'));
    ok(readFileSync(new URL("./ConnectHelp.tsx", import.meta.url), "utf8").includes('"pv-btn line cloud-disclosure"'));
    ok(readFileSync(new URL("./SetupGuide.tsx", import.meta.url), "utf8").includes("className={`pv-btn line cloud-disclosure"));
  });
});


describe("成员卡里的邀请中", () => {
  const NOW = Date.UTC(2026, 11, 25, 12);
  const at = (hours: number): number => NOW + hours * 3_600_000;
  it("按到期先后列，剩几小时往下取整；不到 1 小时是 0（说「不到 1 小时」）；到了期的不列", () => {
    deepStrictEqual(
      invitesShownOf([{ id: "b", expiresAt: at(23.4) }, { id: "a", expiresAt: at(0.5) }, { id: "c", expiresAt: at(0) }, { id: "d", expiresAt: at(-1) }], true, NOW),
      [{ id: "a", hoursLeft: 0 }, { id: "b", hoursLeft: 23 }],
    );
    deepStrictEqual(invitesShownOf([{ id: "e", expiresAt: at(24) }], true, NOW), [{ id: "e", hoursLeft: 24 }]);
  });
  it("不能邀请的人、那边的助手不报邀请（旧版）：一行都没有", () => {
    deepStrictEqual(invitesShownOf([{ id: "b", expiresAt: at(3) }], false, NOW), []);
    deepStrictEqual(invitesShownOf(undefined, true, NOW), []);
  });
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
