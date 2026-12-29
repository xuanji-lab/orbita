import { describe, it } from "node:test";
import { deepStrictEqual, equal, ok, strictEqual } from "node:assert/strict";
import type { CloudProbe, CloudSignInFacts } from "../../../../shared/remote-setup.ts";
import type { LinkedAgentId } from "../../../../shared/remote-agent.ts";
import type { AgentUpdateRefusal, AgentUpdateState, AgentVersion } from "../../../../shared/remote-cli-agents.ts";
import type { RemoteSnapshot, RemoteWorkspace } from "../../../../shared/remote-sessions.ts";
import { zh } from "../../messages-zh.ts";
import { en } from "../../messages-en.ts";
import {
  agentCommandOf,
  agentLineOf,
  agentsTabOf,
  copiesLineOf,
  homeShort,
  installChoicesOf,
  installOrderOf,
  loginConfirmBody,
  loginConfirmOf,
  orbitaLineOf,
  orbitaStateOf,
  type AgentRow,
  type AgentsTabInput,
  type AgentsTabRow,
} from "./agents-tab.ts";
import { agentSignInRemote } from "./linked-agent.ts";
import { onComputerAgents, openComputerAgents, takeComputerAgents } from "./agents-open.ts";
import { runningTurnsOf, runningTurnsStore } from "./running-turns.ts";
import { cardTabOf } from "./card-wall.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

const HOME = "/home/orbita-1a2b3c4d";
const NOW = new Date(2026, 11, 27, 18, 0).getTime();
const AT = new Date(2026, 11, 27, 9, 30).getTime();
const LAST_YEAR = new Date(2025, 10, 3, 9, 30).getTime();

function probe(extra: Partial<Reachable> = {}): Reachable {
  return {
    reachable: true,
    me: { id: "p-me", name: "小林" },
    people: [],
    home: HOME,
    claudePath: null,
    python3: true,
    os: "linux",
    loginDirs: [],
    loginDir: null,
    agents: { tools: [], runner: false },
    ...extra,
  };
}

const signed = (record: { personId: string; name: string; at: number } | null, extra: Partial<CloudSignInFacts> = {}): CloudSignInFacts => ({
  signedIn: true,
  fileAt: record?.at ?? AT,
  record,
  ...extra,
});

/** 四种都装着，Claude Code 两份 */
function full(signIns: Reachable["signIns"] = {}): Reachable {
  return probe({
    claudePath: "/usr/bin/claude",
    agents: {
      tools: ["codex", "kimi", "antigravity"],
      runner: true,
      copies: {
        "claude-code": ["/usr/bin/claude", `${HOME}/.local/bin/claude`],
        codex: [`${HOME}/.local/bin/codex`],
        kimi: [`${HOME}/.kimi-code/bin/kimi`],
        antigravity: [`${HOME}/.local/bin/agy`],
      },
    },
    signIns,
  });
}

function tab(extra: Partial<AgentsTabInput> & { probe: Reachable }, t = zh): AgentsTabRow[] {
  return agentsTabOf(
    { versions: [], updates: new Map(), refusals: new Map(), busy: false, orbita: "absent", pickerAbove: false, loginDirs: false, ...extra },
    t,
  );
}

function agentRow(rows: AgentsTabRow[], id: LinkedAgentId): AgentRow {
  const found = rows.find((row): row is AgentRow => row.kind === "agent" && row.id === id);
  ok(found !== undefined, id);
  return found;
}

const kinds = (rows: AgentsTabRow[]): string[] => rows.map((row) => ("id" in row ? `${row.kind}:${row.id}` : row.kind));

describe("「智能体」页摆哪几行", () => {
  it("装着的一种一行，不知道装上的先后时顺序 Claude Code、Codex、Kimi、Antigravity、Orbita；两份的下面多一行；最后是装", () => {
    deepStrictEqual(kinds(tab({ probe: full(), orbita: "there" })), [
      "agent:claude-code",
      "copies:claude-code",
      "agent:codex",
      "agent:kimi",
      "agent:antigravity",
      "orbita",
      "install-other",
    ]);
  });

  it("没装的没有行；只有一份时没有那一行", () => {
    const one = probe({ claudePath: "/usr/bin/claude", agents: { tools: ["kimi"], runner: false, copies: { "claude-code": ["/usr/bin/claude"], kimi: [`${HOME}/.kimi-code/bin/kimi`] } } });
    deepStrictEqual(kinds(tab({ probe: one })), ["agent:claude-code", "agent:kimi", "install"]);
  });

  it("旧的探测没有 copies：Claude Code 看 claudePath，别的看 tools / paths", () => {
    const old = probe({ claudePath: "/opt/claude", agents: { tools: ["codex"], runner: false, paths: { codex: "/opt/codex" } } });
    const rows = tab({ probe: old });
    deepStrictEqual(kinds(rows), ["agent:claude-code", "agent:codex", "install"]);
    equal(agentRow(rows, "claude-code").path, "/opt/claude");
    equal(agentRow(rows, "codex").path, "/opt/codex");
    const noPath = tab({ probe: probe({ agents: { tools: ["kimi"], runner: false } }) });
    equal(agentRow(noPath, "kimi").path, null);
  });

  it("「Claude Code 登录目录」紧跟 Claude Code 的几行（含两份那一行）；条件同今天", () => {
    deepStrictEqual(kinds(tab({ probe: full(), loginDirs: true, orbita: "there" })).slice(0, 4), ["agent:claude-code", "copies:claude-code", "login-dir", "agent:codex"]);
    ok(!kinds(tab({ probe: full(), loginDirs: false })).includes("login-dir"));
    ok(!kinds(tab({ probe: probe({ agents: { tools: ["codex"], runner: false } }), loginDirs: true })).includes("login-dir"));
  });

  it("没更新成：紧挨在那一行下面，在两份那一行之前", () => {
    const updates = new Map<LinkedAgentId, AgentUpdateState>([["claude-code", { state: "failed", detail: "boom" }]]);
    const rows = tab({ probe: full(), updates, orbita: "there" });
    deepStrictEqual(kinds(rows).slice(0, 3), ["agent:claude-code", "failed:claude-code", "copies:claude-code"]);
    deepStrictEqual(rows[1], { kind: "failed", id: "claude-code", sentence: "Claude Code 没更新成。", detail: "boom" });
  });

  it("两份那一行：家目录写成 ~，在用的标出来，路径一个不少", () => {
    const rows = tab({ probe: full(), orbita: "there" });
    const copies = rows.find((row): row is Extract<AgentsTabRow, { kind: "copies" }> => row.kind === "copies");
    ok(copies !== undefined);
    deepStrictEqual(copiesLineOf(copies, zh), {
      title: "这台上有两份 Claude Code",
      lines: [
        { dirs: ["/", "usr/", "bin/"], last: "claude（在用）" },
        { dirs: ["~/", ".local/", "bin/"], last: "claude" },
      ],
    });
    const enLines = copiesLineOf(copies, en);
    equal(enLines.title, "Two copies of Claude Code on this computer");
    equal(enLines.lines[0]?.last, "claude (in use)");
    const three = copiesLineOf({ ...copies, copies: [...copies.copies, { path: "/opt/claude", inUse: false }] }, zh);
    equal(three.title, "这台上有 3 份 Claude Code");
    deepStrictEqual(three.lines.map((line) => line.dirs.join("") + line.last), ["/usr/bin/claude（在用）", "~/.local/bin/claude", "/opt/claude"]);
  });

  it("家目录：只换开头那一段，换整段目录名，不换半截", () => {
    equal(homeShort(`${HOME}/.local/bin/claude`, HOME), "~/.local/bin/claude");
    equal(homeShort(`${HOME}x/bin/claude`, HOME), `${HOME}x/bin/claude`);
    equal(homeShort(HOME, `${HOME}/`), "~");
    equal(homeShort("/usr/bin/claude", HOME), "/usr/bin/claude");
  });
});

describe("按装上这台的先后排", () => {
  it("早装的在前；知道时刻的在前，不知道的照 Claude Code、Codex、Kimi、Antigravity、Orbita", () => {
    deepStrictEqual(installOrderOf(["claude-code", "codex", "orbita"], { orbita: 100, "claude-code": 300, codex: 200 }), ["orbita", "codex", "claude-code"]);
    deepStrictEqual(installOrderOf(["orbita", "kimi", "claude-code", "codex"], { kimi: 500 }), ["kimi", "claude-code", "codex", "orbita"]);
    deepStrictEqual(installOrderOf(["orbita", "antigravity", "kimi", "codex", "claude-code"], {}), ["claude-code", "codex", "kimi", "antigravity", "orbita"]);
    deepStrictEqual(installOrderOf(["codex", "claude-code"], { codex: 5, "claude-code": 5 }), ["claude-code", "codex"]);
  });

  it("页上的行跟着排，两份那一行、登录目录那一行跟在自己那一种下面", () => {
    const p = full();
    const timed = { ...p, agents: { ...p.agents, tools: p.agents?.tools ?? [], runner: true, installedAt: { orbita: 1, codex: 2, "claude-code": 3 } } };
    deepStrictEqual(kinds(tab({ probe: timed, orbita: "there", loginDirs: true })), [
      "orbita",
      "agent:codex",
      "agent:claude-code",
      "copies:claude-code",
      "login-dir",
      "agent:kimi",
      "agent:antigravity",
      "install-other",
    ]);
    const orbitaRow = tab({ probe: timed, orbita: "there" }).find((row) => row.kind === "orbita");
    deepStrictEqual(orbitaRow, { kind: "orbita", state: "there", at: 1 });
  });

  it("Orbita 那一行的第二行：在 · 哪天放上的；旧版时说下次发话换成新的", () => {
    strictEqual(orbitaLineOf({ kind: "orbita", state: "there", at: null }, zh, NOW), "已放在这台上");
    ok(orbitaLineOf({ kind: "orbita", state: "there", at: NOW - 86_400_000 }, zh, NOW).startsWith("已放在这台上 · "));
    ok(orbitaLineOf({ kind: "orbita", state: "older", at: null }, zh, NOW).endsWith("是旧版，下次在这台上发话时换成新的"));
  });
});

describe("最下面的「装」", () => {
  it("只列还没有的：装了的命令行智能体不再列，Orbita 列到执行器放好为止，「其他」一直在", () => {
    deepStrictEqual(installChoicesOf(new Set(), false), ["orbita", "claude-code", "codex", "kimi", "antigravity", "other"]);
    deepStrictEqual(installChoicesOf(new Set<LinkedAgentId>(["claude-code", "kimi"]), false), ["orbita", "codex", "antigravity", "other"]);
    deepStrictEqual(installChoicesOf(new Set<LinkedAgentId>(["claude-code", "kimi"]), true), ["codex", "antigravity", "other"]);
  });

  it("装了一种就问「再装一种」；一种都没有（Orbita 也没有）照原来的问法", () => {
    const some = tab({ probe: probe({ agents: { tools: ["codex"], runner: false } }) }).at(-1);
    deepStrictEqual(some, { kind: "install", choices: ["orbita", "claude-code", "kimi", "antigravity", "other"], again: true });
    const orbitaOnly = tab({ probe: probe(), orbita: "there" }).at(-1);
    deepStrictEqual(orbitaOnly, { kind: "install", choices: ["claude-code", "codex", "kimi", "antigravity", "other"], again: true });
    deepStrictEqual(tab({ probe: probe() }), [{ kind: "install", choices: ["orbita", "claude-code", "codex", "kimi", "antigravity", "other"], again: false }]);
  });

  it("有 Orbita 那一行（在、旧版、正在放、没放成）时「装」不再列它；没有、也没在放时照旧列", () => {
    const codex = probe({ agents: { tools: ["codex"], runner: false } });
    for (const state of ["there", "older", "installing", "failed"] as const) {
      deepStrictEqual(tab({ probe: codex, orbita: state }).at(-1), { kind: "install", choices: ["claude-code", "kimi", "antigravity", "other"], again: true }, state);
      ok(tab({ probe: codex, orbita: state }).some((row) => row.kind === "orbita" && row.state === state), state);
    }
    deepStrictEqual(tab({ probe: codex, orbita: "absent" }).at(-1), { kind: "install", choices: ["orbita", "claude-code", "kimi", "antigravity", "other"], again: true });
    ok(!tab({ probe: codex, orbita: "absent" }).some((row) => row.kind === "orbita"));
    deepStrictEqual(tab({ probe: probe(), orbita: "installing" }), [
      { kind: "orbita", state: "installing", at: null },
      { kind: "install", choices: ["claude-code", "codex", "kimi", "antigravity", "other"], again: true },
    ]);
    deepStrictEqual(tab({ probe: full(), orbita: "installing" }).at(-1), { kind: "install-other" });
  });

  it("执行器的样子：正在放、没放成以这次为准；探到这个应用的那一份、或这次刚放好算在；只有旧的算旧版", () => {
    const with_ = (runner: boolean, runnerOther?: boolean) => probe({ agents: { tools: [], runner, ...(runnerOther === undefined ? {} : { runnerOther }) } });
    strictEqual(orbitaStateOf(with_(false), "installing"), "installing");
    strictEqual(orbitaStateOf(with_(true), "installing"), "installing");
    strictEqual(orbitaStateOf(with_(true), null), "there");
    strictEqual(orbitaStateOf(with_(false), "ready"), "there");
    strictEqual(orbitaStateOf(with_(false), "failed"), "failed");
    strictEqual(orbitaStateOf(with_(true), "failed"), "there");
    strictEqual(orbitaStateOf(with_(false, true), null), "older");
    strictEqual(orbitaStateOf(with_(false), null), "absent");
    strictEqual(orbitaStateOf(probe(), null), "absent");
  });

  it("只剩「其他」：不画只有一个选择的选择器，换成「装别的智能体」一行", () => {
    deepStrictEqual(tab({ probe: full(), orbita: "there" }).at(-1), { kind: "install-other" });
    ok(tab({ probe: full(), orbita: "absent" }).some((row) => row.kind === "install"));
  });

  it("卡上方的状态块已经摆着整个选择器时，这一页不再摆第二个；什么都没有时说一句「还没有装智能体」", () => {
    deepStrictEqual(tab({ probe: probe(), pickerAbove: true }), [{ kind: "none" }]);
    const rows = tab({ probe: probe({ agents: { tools: ["codex"], runner: false } }), pickerAbove: true });
    deepStrictEqual(kinds(rows), ["agent:codex"]);
    ok(!tab({ probe: full(), pickerAbove: true, orbita: "there" }).some((row) => row.kind === "install-other"));
  });
});

describe("第二行：谁登录的 · 什么时候 · 版本", () => {
  const line = (signIns: Reachable["signIns"], extra: Partial<AgentsTabInput> = {}, id: LinkedAgentId = "claude-code", t = zh) =>
    agentLineOf(agentRow(tab({ probe: full(signIns), orbita: "there", ...extra }, t), id), t, NOW);
  const versions: AgentVersion[] = [{ agent: "claude-code", path: "/usr/bin/claude", version: "2.1.4" }];

  it("队友登录的：名字 · 短日期 · 版本", () => {
    equal(line({ "claude-code": signed({ personId: "p-kai", name: "Kai", at: AT }) }, { versions }), "Kai 登录的 · 12-27 · 2.1.4");
    equal(line({ "claude-code": signed({ personId: "p-kai", name: "Kai", at: AT }) }, { versions }, "claude-code", en), "Signed in by Kai · 12-27 · 2.1.4");
  });

  it("我登录的：按名册里的 id 认，不按名字", () => {
    equal(line({ "claude-code": signed({ personId: "p-me", name: "改过的名字", at: AT }) }, { versions }), "你登录的 · 12-27 · 2.1.4");
    equal(line({ "claude-code": signed({ personId: "p-other", name: "小林", at: AT }) }, { versions }), "小林登录的 · 12-27 · 2.1.4");
  });

  it("日期：今年的只写月日，不是今年的带年", () => {
    equal(line({ "claude-code": signed({ personId: "p-kai", name: "Kai", at: LAST_YEAR }) }), "Kai 登录的 · 2025-11-03");
  });

  it("未登录；在 Orbita 外面登的（没有记录）；看不见的（Antigravity）", () => {
    equal(line({ "claude-code": { signedIn: false, fileAt: null, record: null } }, { versions }), "未登录 · 2.1.4");
    equal(line({ "claude-code": signed(null) }, { versions }), "已登录，不知道是谁登录的 · 2.1.4");
    equal(line({ antigravity: { signedIn: null, fileAt: null, record: null } }, {}, "antigravity"), "登录情况看不到");
    equal(line({ antigravity: { signedIn: null, fileAt: null, record: null } }, {}, "antigravity", en), "Sign-in can't be seen");
  });

  it("登录文件比记录晚五分钟以上（不是同一个账号）：说不知道是谁", () => {
    const later = signed({ personId: "p-kai", name: "Kai", at: AT }, { fileAt: AT + 6 * 60_000 });
    equal(line({ "claude-code": later }), "已登录，不知道是谁登录的");
  });

  it("旧助手不回「谁」：照今天的探测只说已登录 / 未登录 / 看不到", () => {
    const old = (login: Reachable["loginDir"], dirs: Reachable["loginDirs"]) =>
      agentLineOf(agentRow(tab({ probe: probe({ claudePath: "/usr/bin/claude", loginDir: login, loginDirs: dirs }) }), "claude-code"), zh, NOW);
    const dir = `${HOME}/.claude`;
    equal(old({ dir, state: "usable", expiresAt: null }, [{ dir, state: "usable", expiresAt: null }]), "已登录");
    equal(old(null, [{ dir, state: "expired", expiresAt: null }]), "未登录");
    equal(old({ dir, state: "unknown", expiresAt: null }, [{ dir, state: "unknown", expiresAt: null }]), "登录情况看不到");
  });

  it("版本还不知道就不写；到了接在最后，不换前面的字", () => {
    const signIns = { "claude-code": signed({ personId: "p-kai", name: "Kai", at: AT }) };
    const before = line(signIns);
    const after = line(signIns, { versions });
    equal(before, "Kai 登录的 · 12-27");
    ok(after.startsWith(before));
    equal(line(signIns, { versions: [{ agent: "claude-code", path: "/usr/bin/claude", version: null }] }), before);
  });

  it("版本按在用的那一份取，不拿另一份的", () => {
    const other: AgentVersion[] = [{ agent: "claude-code", path: `${HOME}/.local/bin/claude`, version: "9.9.9" }];
    equal(line({ "claude-code": { signedIn: false, fileAt: null, record: null } }, { versions: other }), "未登录");
  });

  it("更新的那一句接在第二行末尾；有会话在跑时顶替版本", () => {
    const signIns = { "claude-code": signed({ personId: "p-kai", name: "Kai", at: AT }) };
    const state = (s: AgentUpdateState) => new Map<LinkedAgentId, AgentUpdateState>([["claude-code", s]]);
    equal(line(signIns, { versions, busy: true }), "Kai 登录的 · 12-27 · 有会话在跑，跑完再更新");
    equal(line(signIns, { versions, updates: state({ state: "updated", from: "2.1.4", to: "2.1.9" }) }), "Kai 登录的 · 12-27 · 已更新到 2.1.9");
    equal(line(signIns, { versions, updates: state({ state: "current", version: "2.1.4" }) }), "Kai 登录的 · 12-27 · 已是最新 2.1.4");
    equal(line(signIns, { versions, updates: state({ state: "failed", detail: "" }) }), "Kai 登录的 · 12-27 · 2.1.4");
    equal(line(signIns, { versions, updates: state({ state: "failed", detail: "" }) }, "claude-code", en), "Signed in by Kai · 12-27 · 2.1.4");
    equal(line(signIns, { versions, busy: true, updates: state({ state: "failed", detail: "" }) }), "Kai 登录的 · 12-27 · 有会话在跑，跑完再更新");
    const refusals = new Map<LinkedAgentId, AgentUpdateRefusal>([["claude-code", "unreachable"]]);
    equal(line(signIns, { versions, refusals }), "Kai 登录的 · 12-27 · 2.1.4 · 这台电脑现在连不上");
  });

  it("中文的第二行里除了名字与版本没有拉丁字母（16 个字的名字照样整个写出）", () => {
    const long = "一二三四五六七八九十一二三四五六";
    const text = line({ "claude-code": signed({ personId: "p-x", name: long, at: AT }) }, { versions });
    equal(text, `${long}登录的 · 12-27 · 2.1.4`);
  });
});

describe("「登录」要不要先问", () => {
  it("别人登录的、不知道是谁的、旧助手只说已登录的：先问；我的、没登录的、看不见的：直接开终端", () => {
    const confirm = (signIns: Reachable["signIns"], id: LinkedAgentId = "claude-code") => agentRow(tab({ probe: full(signIns), orbita: "there" }), id).confirm;
    deepStrictEqual(confirm({ "claude-code": signed({ personId: "p-kai", name: "Kai", at: AT }) }), { name: "Kai" });
    deepStrictEqual(confirm({ "claude-code": signed(null) }), { name: null });
    equal(confirm({ "claude-code": signed({ personId: "p-me", name: "小林", at: AT }) }), null);
    equal(confirm({ "claude-code": { signedIn: false, fileAt: null, record: null } }), null);
    equal(confirm({ antigravity: { signedIn: null, fileAt: null, record: null } }, "antigravity"), null);
    deepStrictEqual(loginConfirmOf({ kind: "signed-in" }), { name: null });
  });

  it("问的那句：两句话，名字与智能体都在；不知道是谁时说「原来的」", () => {
    equal(
      loginConfirmBody("claude-code", { name: "Kai" }, zh),
      "这台上的 Claude Code 现在用的是 Kai 的登录。你登录完成后，团队在这台上的 Claude Code 会话都改用你的登录；中途退出，还是 Kai 的。",
    );
    equal(
      loginConfirmBody("claude-code", { name: null }, zh),
      "这台上的 Claude Code 已经有人登录了，不知道是谁。你登录完成后，团队在这台上的 Claude Code 会话都改用你的登录；中途退出，还是原来的。",
    );
    equal(zh.cloud.agentsTab.confirm.title, "换成你的登录？");
    deepStrictEqual([zh.cloud.agentsTab.confirm.cancel, zh.cloud.agentsTab.confirm.go], ["取消", "继续登录"]);
    ok(loginConfirmBody("codex", { name: "Kai" }, en).includes("Kai's sign-in"));
  });

  it("登录开的终端：就是装完打开的那一个，Claude Code 带着不是默认的登录目录，退出后打出标记；起不来（126 / 127）不打", () => {
    equal(agentSignInRemote("claude-code", "/usr/bin/claude", `${HOME}/.claude`, HOME), "{ /usr/bin/claude || case $? in 126|127) false ;; esac; } && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)");
    equal(agentSignInRemote("claude-code", "/usr/bin/claude", "/srv/team claude", HOME), "{ CLAUDE_CONFIG_DIR='/srv/team claude' /usr/bin/claude || case $? in 126|127) false ;; esac; } && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)");
    equal(agentSignInRemote("codex", `${HOME}/.local/bin/codex`, "/srv/x", HOME), `{ ${HOME}/.local/bin/codex || case $? in 126|127) false ;; esac; } && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)`);
    deepStrictEqual((["claude-code", "codex", "kimi", "antigravity"] as const).map(agentCommandOf), ["claude", "codex", "kimi", "agy"]);
    equal(
      agentSignInRemote("claude-code", "/usr/bin/claude", null, HOME, zh.cloud.agentsTab.switchHint["claude-code"]),
      "printf '%s\\n' '这台上已经有登录。进去以后输入 /login 换成你的。'; { /usr/bin/claude || case $? in 126|127) false ;; esac; } && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)",
    );
    equal(agentSignInRemote("claude-code", "/usr/bin/claude", null, HOME, "it's"), "printf '%s\\n' 'it'\\''s'; { /usr/bin/claude || case $? in 126|127) false ;; esac; } && echo orbita-agent-install-$(echo done) || echo orbita-agent-install-$(echo stopped)");
  });

  it("已经有人登录时终端里先说怎么换：只给认得命令的那一种（Claude Code 的 /login），别的不猜", () => {
    deepStrictEqual(Object.keys(zh.cloud.agentsTab.switchHint), ["claude-code"]);
    deepStrictEqual(Object.keys(en.cloud.agentsTab.switchHint), ["claude-code"]);
    ok(en.cloud.agentsTab.switchHint["claude-code"].includes("/login"));
    const panel = readSource(new URL("./AgentsPanel.tsx", import.meta.url));
    ok(panel.includes('row.signIn.kind === "signed-out" || row.signIn.kind === "hidden" ? null'));
  });
});

describe("这台上有没有会话在跑（侧栏「N 条在跑」的同一份快照）", () => {
  const ws = (host: string, states: ("running" | "idle")[], extra: Partial<RemoteWorkspace> = {}): RemoteWorkspace => ({
    id: `w-${host}`,
    host,
    dir: "/srv/w",
    name: "w",
    me: "p-me",
    connection: { status: "online", syncedAt: 1 },
    sessions: states.map((state, index) => ({ host, dir: "/srv/w", id: `s${String(index)}`, title: "", author: null, state, lastActiveAt: 1 })),
    notes: { items: [], truncated: false, people: [] },
    ...extra,
  });

  it("按电脑名数在跑的；连不上的那份不算；别人本机会话的副本不算", () => {
    const mirror = ws("gpubox", ["running"]);
    const first = mirror.sessions[0];
    ok(first !== undefined);
    mirror.sessions = [{ ...first, origin: { kind: "mirror", linkId: "l", syncedAt: 1, ownerOnline: true, readable: true } }];
    const snapshot: RemoteSnapshot = {
      workspaces: [ws("gpubox", ["running", "idle", "running"]), ws("studio", ["running"], { connection: { status: "offline", triedAt: 1, reason: "timeout", syncedAt: null } }), mirror, ws("gpubox", ["running"])],
    };
    deepStrictEqual([...runningTurnsOf(snapshot)], [["gpubox", 3]]);
    deepStrictEqual([...runningTurnsOf(null)], []);
    deepStrictEqual([...runningTurnsOf("loading")], []);
  });

  it("store：一样的就不换对象", () => {
    let calls = 0;
    const off = runningTurnsStore.subscribe(() => calls++);
    runningTurnsStore.set(new Map([["a", 1]]));
    const held = runningTurnsStore.get();
    runningTurnsStore.set(new Map([["a", 1]]));
    equal(runningTurnsStore.get(), held);
    runningTurnsStore.set(new Map());
    off();
    equal(calls, 2);
  });
});

describe("从别处打开这一页", () => {
  it("开在「智能体」：请求只拿一次，听的人会被叫到", () => {
    let heard = 0;
    const off = onComputerAgents(() => heard++);
    openComputerAgents("c-1");
    off();
    equal(heard, 1);
    equal(takeComputerAgents(), "c-1");
    equal(takeComputerAgents(), null);
    equal(cardTabOf("agents"), "agents");
    equal(cardTabOf("line"), "lines");
    equal(cardTabOf(null), "details");
  });
});

describe("页面：照卡上已有的行、键与样子", () => {
  const panel = readSource(new URL("./AgentsPanel.tsx", import.meta.url));
  const page = readSource(new URL("./CloudSettings.tsx", import.meta.url));

  it("每一行都是「从团队里去掉」那一种：cl-row，字在 cl-row-text，键在 cl-row-end；没有别的行", () => {
    ok(!panel.includes("DetailRow"));
    ok(!panel.includes("set-row"));
    for (const match of panel.matchAll(/className="(cl-row[^"]*)"/g)) ok(["cl-row", "cl-row-text", "cl-row-name", "cl-row-name cl-agent-name", "cl-row-desc cloud-secondary", "cl-row-end", "cl-row-under"].includes(match[1] ?? ""), match[1]);
  });

  it("没有三角与折叠箭头：「看原话」是个普通键，字不变", () => {
    ok(!panel.includes("Disclosure"));
    ok(!panel.includes("chevron"));
    const raw = panel.slice(panel.indexOf('data-role="raw"'), panel.indexOf("</button>", panel.indexOf('data-role="raw"')));
    ok(raw.includes("{t.cloud.showDetail}"));
    ok(!raw.includes("hideDetail"));
  });

  it("「登录」在前、「更新」在后；「更新」按最宽的字排", () => {
    ok(panel.indexOf('data-role="login"') < panel.indexOf("<UpdateButton"));
    ok(panel.includes("agentUpdateLabels(t).map"));
  });

  it("问「换成你的登录？」用设置里已有的弹窗（pv-modal），不是行里的二段确认", () => {
    ok(panel.includes('className="pv-modal"'));
    ok(panel.includes('className="pv-modal-foot"'));
  });

  it("三段：详情 | 线路 | 智能体；详情里不再有「智能体」与「Claude Code 登录目录」", () => {
    ok(page.includes('const order: CardTab[] = ["details", "lines", "agents"];'));
    const details = page.slice(page.indexOf("function DetailsPanel("), page.indexOf("/** 没改过时 Esc 不在这里吞掉"));
    ok(!details.includes("AgentsRow"));
    ok(!details.includes("LoginChoice"));
    ok(!details.includes("login-dir"));
  });

  it("「更新」的几个字叠在同一格，只露当前那个：键的宽度从一开始就是最宽的字", () => {
    const css = readSource(new URL("./cloud.css", import.meta.url));
    ok(/\.cl-agent-update > span \{\s*grid-area: 1 \/ 1;\s*visibility: hidden;\s*\}/.test(css));
    ok(/\.cl-agent-update > span\[data-shown\] \{\s*visibility: visible;\s*\}/.test(css));
  });

  it("「更新」不被 .pv-btn 的 inline-flex 盖掉（样式表先后不定）：两个类的规则把它排成一格、字居中、没有空隙", () => {
    const css = readSource(new URL("./cloud.css", import.meta.url));
    const at = css.indexOf(".pv-btn.cl-agent-update {");
    ok(at >= 0);
    const rule = css.slice(at, css.indexOf("}", at));
    ok(/display: inline-grid;/.test(rule) && /gap: 0;/.test(rule) && /justify-items: center;/.test(rule));
    ok(!/^\.cl-agent-update \{/m.test(css));
  });

  it("选择器只列给它的那几种，三个一排，「装」在最后一排的右端", () => {
    const picker = readSource(new URL("./AgentPicker.tsx", import.meta.url));
    ok(picker.includes("{ only: props.only }"));
    ok(readSource(new URL("./agent-choices.ts", import.meta.url)).includes("only.includes(choice.id)"));
    ok(picker.includes("{index === rows.length - 1 &&"));
  });

  it("Orbita 没放成时「重试」「问璇玑」换到下一行，不把名字挤成一字一行", () => {
    const css = readSource(new URL("./cloud.css", import.meta.url));
    ok(/\.cl-row\[data-agent="orbita"\] > \.cl-row-text \{\s*flex-basis: 16em;/.test(css));
  });

  it("电脑卡上那块「装哪种智能体」也是一条规矩：Orbita 那一行就在眼前（开着「智能体」页）才不列 Orbita，进度与出错只在那一行上；别的页、加电脑的流程里看不到那一行，选择器自己说、自己重试", () => {
    const settings = readSource(new URL("./CloudSettings.tsx", import.meta.url));
    ok(/<AgentTeachStep [^>]*\borbitaRow=\{tab === "agents"\}[^>]*\/>/.test(settings), "电脑卡上那块只在开着「智能体」页时说有 Orbita 那一行");
    ok(/\{tab === "agents" && \(\s*<AgentsPanel/.test(settings), "Orbita 那一行只在「智能体」页上");
    const panel = readSource(new URL("./AgentsPanel.tsx", import.meta.url));
    ok(/<AgentPicker[^>]*\n\s*orbitaRow\n/.test(panel), "「智能体」页里的选择器要说有 Orbita 那一行");
    const join = readSource(new URL("./JoinCloudComputer.tsx", import.meta.url));
    const flow = join.slice(join.indexOf("<AgentTeachStep"), join.indexOf("/>", join.indexOf("<AgentTeachStep")));
    ok(!flow.includes("orbitaRow"), "加电脑的流程里没有 Orbita 那一行");
    ok(join.includes("orbitaRow={props.orbitaRow === true}"));
    const picker = readSource(new URL("./AgentPicker.tsx", import.meta.url));
    const body = picker.slice(picker.indexOf("export function AgentPicker("));
    ok(body.includes("orbitaRow: props.orbitaRow === true"));
    ok(/view\.orbita === "failed" && [^\n]*<StepSay bad>\{installFailedText\(install, computer, supply, t\)\}<\/StepSay>/.test(body), "没放成的原因在选择下面一行");
    ok(/view\.orbita === "installing" && [^\n]*progressText\(install, computer, t\)/.test(body), "正在放的进度在选择下面一行");
    ok(/const run = \(\): void => \{\s*if \(chosen === "orbita"\) \{\s*prepare\(\);/.test(body), "同一个「装」对 Orbita 就是再放一次");
    ok(/disabled=\{!view\.install\.enabled\} onClick=\{run\}/.test(body));
    ok(body.includes("onPick={(clicked) => setPicked(pickInView(view, clicked.id))}"), "点一下从眼前当选的那个算起（pickInView）");
  });

  it("跑完的更新在卡收起时才告诉主进程看过了", () => {
    const saved = page.slice(page.indexOf("function SavedBody("), page.indexOf("function KeyToSend("));
    ok(/return \(\) => \{\s*for \(const agent of shown\) void agentsIpc\.updateSeen/.test(saved));
  });
});
