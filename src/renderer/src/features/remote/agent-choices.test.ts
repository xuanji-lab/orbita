import { describe, it } from "node:test";
import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import type { CloudProbe } from "../../../../shared/remote-setup.ts";
import type { RunnerInstallState, RunnerSupply } from "../../../../shared/remote-agent.ts";
import { zh } from "../../messages-zh.ts";
import { en } from "../../messages-en.ts";
import {
  AGENT_LOGOS,
  AGENT_CHOICES,
  agentPickerOf,
  agentsFoundOf,
  agentTerminalRemote,
  claudeMarkOf,
  installRunning,
  pickAgentAfter,
  type AgentChoiceId,
} from "./agent-choices.ts";
import { applyRunnerInstall, runnerInstallOf, watchRunnerInstall } from "./runner-install-store.ts";
import type { RunnerInstallUpdate } from "../../../../shared/remote-agent.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

function probe(extra: Partial<Reachable> = {}): Reachable {
  return {
    reachable: true,
    me: null,
    people: [],
    home: "/home/orbita-1a2b3c4d",
    claudePath: null,
    python3: true,
    os: "linux",
    loginDirs: [],
    loginDir: null,
    agents: { tools: [], runner: false },
    ...extra,
  };
}

const BUILDS: RunnerSupply = { kind: "builds" };
const LINUX_ONLY: RunnerSupply = { kind: "bundled", targets: ["linux-arm64", "linux-x64"] };
const UPLOADING: RunnerInstallState = { phase: "uploading", sent: 10, total: 100 };

function marks(view: ReturnType<typeof agentPickerOf>): Record<string, string | null> {
  return Object.fromEntries(view.choices.map((choice) => [choice.id, choice.mark]));
}

describe("装哪种智能体：六个选择", () => {
  it("顺序固定：Orbita、Claude Code、Codex、Kimi、Antigravity、其他；什么都没装时都不标、都能选，「装」灰着", () => {
    const view = agentPickerOf({ probe: probe(), supply: BUILDS, picked: null, install: null });
    deepStrictEqual(
      view.choices.map((choice) => choice.id),
      ["orbita", "claude-code", "codex", "kimi", "antigravity", "other"],
    );
    ok(view.choices.every((choice) => choice.mark === null && choice.blocked === null && !choice.picked));
    deepStrictEqual(view.install, { enabled: false, spinning: false });
    equal(view.blocked, null);
  });

  it("选了一个，「装」就能按；只有选中的那个算选中", () => {
    for (const id of AGENT_CHOICES) {
      const view = agentPickerOf({ probe: probe(), supply: BUILDS, picked: id, install: null });
      deepStrictEqual(view.install, { enabled: true, spinning: false }, id);
      deepStrictEqual(
        view.choices.filter((choice) => choice.picked).map((choice) => choice.id),
        [id],
      );
    }
  });

  it("已经在那边的标「已装」：Codex / Kimi / Antigravity 按命令在不在，Orbita 按执行器放没放过", () => {
    const view = agentPickerOf({ probe: probe({ agents: { tools: ["codex", "antigravity"], runner: true } }), supply: BUILDS, picked: null, install: null });
    deepStrictEqual(marks(view), { orbita: "installed", "claude-code": null, codex: "installed", kimi: null, antigravity: "installed", other: null });
    deepStrictEqual(marks(agentPickerOf({ probe: probe({ agents: { tools: ["kimi"], runner: false } }), supply: BUILDS, picked: null, install: null })).kimi, "installed");
  });

  it("没看过（合成数据里没写、老的探测）就都不标", () => {
    const { agents: _agents, ...old } = probe();
    const view = agentPickerOf({ probe: old, supply: BUILDS, picked: null, install: null });
    ok(view.choices.every((choice) => choice.mark === null));
  });

  it("这次运行里刚放好 Orbita：探测还没回来也标「已装」", () => {
    deepStrictEqual(marks(agentPickerOf({ probe: probe(), supply: BUILDS, picked: null, install: { phase: "ready" } })).orbita, "installed");
  });

  it("Claude Code 分得细：装了没登录、登录了；看不出登录了没有只算装了", () => {
    const path = "/home/orbita-1a2b3c4d/.local/bin/claude";
    const dir = "/home/orbita-1a2b3c4d/.claude";
    equal(claudeMarkOf(probe()), null);
    equal(claudeMarkOf(probe({ claudePath: path })), "installed");
    equal(claudeMarkOf(probe({ claudePath: path, loginDir: { dir, state: "unknown", expiresAt: null } })), "installed");
    equal(claudeMarkOf(probe({ claudePath: path, loginDir: { dir, state: "usable", expiresAt: null } })), "signed-in");
    equal(claudeMarkOf(probe({ claudePath: path, loginDir: { dir, state: "expired", expiresAt: 1 } })), "signed-out");
    equal(claudeMarkOf(probe({ claudePath: path, loginDirs: [{ dir, state: "expired", expiresAt: 1 }], loginDir: null })), "signed-out");
    deepStrictEqual(marks(agentPickerOf({ probe: probe({ claudePath: path, loginDir: { dir, state: "usable", expiresAt: null } }), supply: BUILDS, picked: null, install: null }))["claude-code"], "signed-in");
  });
});

describe("Orbita 选不了的时候", () => {
  it("那边没有 python3：选不了，说那一句", () => {
    const view = agentPickerOf({ probe: probe({ python3: false }), supply: BUILDS, picked: "orbita", install: null });
    equal(view.choices[0]?.blocked, "no-python3");
    equal(view.blocked, "no-python3");
    equal(view.choices[0]?.picked, false);
    deepStrictEqual(view.install, { enabled: false, spinning: false }, "选不了的那个不算选上");
    ok(view.choices.slice(1).every((choice) => choice.blocked === null), "别的照样能选");
  });

  it("打包的应用没带那台系统的执行器：no-runner；Windows 是系统跑不了；还不知道系统、还没问到应用带了什么就不挡", () => {
    equal(agentPickerOf({ probe: probe({ os: "macos" }), supply: LINUX_ONLY, picked: null, install: null }).blocked, "no-runner");
    equal(agentPickerOf({ probe: probe({ os: "linux" }), supply: LINUX_ONLY, picked: null, install: null }).blocked, null);
    equal(agentPickerOf({ probe: probe({ os: "windows" }), supply: BUILDS, picked: null, install: null }).blocked, "unsupported-platform");
    equal(agentPickerOf({ probe: probe({ os: "unknown" }), supply: LINUX_ONLY, picked: null, install: null }).blocked, null);
    equal(agentPickerOf({ probe: probe({ os: "macos" }), supply: null, picked: null, install: null }).blocked, null);
  });

  it("点选不了的那个不算数；点选中的那个就不选了；点别的就换过去", () => {
    const blocked = agentPickerOf({ probe: probe({ python3: false }), supply: BUILDS, picked: null, install: null }).choices[0];
    ok(blocked !== undefined);
    equal(pickAgentAfter("codex", blocked), "codex");
    equal(pickAgentAfter(null, blocked), null);
    const codex = agentPickerOf({ probe: probe(), supply: BUILDS, picked: null, install: null }).choices[2];
    ok(codex !== undefined);
    equal(pickAgentAfter(null, codex), "codex");
    equal(pickAgentAfter("codex", codex), null);
    equal(pickAgentAfter("kimi", codex), "codex");
  });

  it("Orbita 正在放：「装」转着、按不下去；选别的就能按", () => {
    deepStrictEqual(agentPickerOf({ probe: probe(), supply: BUILDS, picked: "orbita", install: UPLOADING }).install, { enabled: false, spinning: true });
    deepStrictEqual(agentPickerOf({ probe: probe(), supply: BUILDS, picked: "codex", install: UPLOADING }).install, { enabled: true, spinning: false });
    deepStrictEqual(agentPickerOf({ probe: probe(), supply: BUILDS, picked: "orbita", install: { phase: "failed", failure: "upload", detail: "x" } }).install, { enabled: true, spinning: false });
    for (const phase of ["preparing", "local", "verifying"] as const) equal(installRunning({ phase }), true);
    equal(installRunning({ phase: "ready" }), false);
    equal(installRunning(null), false);
  });
});

describe("按「装」时交给终端的", () => {
  it("Orbita 不开终端；其他只连上去；四家各自的安装命令", () => {
    equal(agentTerminalRemote("orbita", null, null), undefined);
    equal(agentTerminalRemote("other", null, null), null);
    const expected: Record<Exclude<AgentChoiceId, "orbita" | "other">, RegExp> = {
      "claude-code": /^curl -fsSL https:\/\/claude\.ai\/install\.sh \| bash && \$HOME\/\.local\/bin\/claude;/,
      codex: /^curl -fsSL https:\/\/chatgpt\.com\/codex\/install\.sh \| sh; echo /,
      kimi: /^curl -fsSL https:\/\/code\.kimi\.ai\/kimi-code\/install\.sh \| bash && \$HOME\/\.kimi-code\/bin\/kimi;/,
      antigravity: /^curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash && \$HOME\/\.local\/bin\/agy;/,
    };
    for (const [id, pattern] of Object.entries(expected)) match(agentTerminalRemote(id as AgentChoiceId, null, null) ?? "", pattern, id);
    match(agentTerminalRemote("claude-code", "/srv/team/.claude", "/home/x") ?? "", /CLAUDE_CONFIG_DIR=\/srv\/team\/\.claude \$HOME\/\.local\/bin\/claude/);
  });
});

describe("详情里「智能体」那一行", () => {
  it("列那边有的：Claude Code 带登录的样子在前，Orbita 在最后；一个都没有是空", () => {
    deepStrictEqual(agentsFoundOf(probe(), null), []);
    const dir = "/home/orbita-1a2b3c4d/.claude";
    deepStrictEqual(
      agentsFoundOf(probe({ claudePath: "/x/claude", loginDir: { dir, state: "usable", expiresAt: null }, agents: { tools: ["kimi", "codex"], runner: true } }), null),
      [{ id: "claude-code", mark: "signed-in" }, { id: "codex" }, { id: "kimi" }, { id: "orbita" }],
    );
    deepStrictEqual(agentsFoundOf(probe(), { phase: "ready" }), [{ id: "orbita" }]);
    deepStrictEqual(agentsFoundOf(probe(), UPLOADING), []);
  });

  it("那一行的字：两种语言都有；「还没有」", () => {
    equal(zh.cloud.agents.label, "智能体");
    equal(zh.cloud.agents.none, "还没有");
    equal(`${zh.cloud.agents.claude["signed-in"]}${zh.cloud.cards.separator}${zh.cloud.cards.agentPick.name.orbita}`, "Claude Code 已登录 · Orbita");
    equal(en.cloud.agents.label, "Agents");
    equal(en.cloud.agents.claude["signed-out"], "Claude Code not signed in");
  });
});

describe("文案：中英都有", () => {
  it("问题、六个名字、ⓘ 的话、三种标记、「装」", () => {
    equal(zh.cloud.cards.agentPick.question, "在这台电脑上装哪种智能体");
    equal(zh.cloud.cards.agentPick.orbitaTip, "可以用 Orbita 里已经配好的所有服务");
    deepStrictEqual(Object.values(zh.cloud.cards.agentPick.name), ["Orbita", "Claude Code", "Codex", "Kimi", "Antigravity", "其他"]);
    deepStrictEqual(Object.values(en.cloud.cards.agentPick.name), ["Orbita", "Claude Code", "Codex", "Kimi", "Antigravity", "Other"]);
    deepStrictEqual(zh.cloud.cards.agentPick.mark, { installed: "已装", "signed-out": "已装，没登录", "signed-in": "已登录" });
    equal(en.cloud.cards.agentPick.question, "Which agent to install on this computer");
    equal(en.cloud.cards.agentPick.orbitaTip, "Can use every provider already set up in Orbita");
    equal(zh.cloud.cards.action.install, "装");
    equal(en.cloud.cards.action.install, "Install");
  });

  it("选不了的原因用已有的句子：没有 python3 的短句、系统跑不了、没带执行器（选模型菜单里那一句的后半）", () => {
    equal(zh.remoteAgent.withheld["no-runner"]("gpubox"), `我的服务不列：${zh.remoteAgent.noRunner("gpubox")}`);
    equal(zh.remoteAgent.noRunner("gpubox"), "这个 Orbita 没带能在 gpubox 的系统上跑的执行器。");
    match(en.remoteAgent.noRunner("gpubox"), /^This Orbita carries no runner for the system of gpubox\.$/);
    equal(en.remoteAgent.withheld["no-runner"]("gpubox"), "Your own services aren't listed: this Orbita carries no runner for the system of gpubox.");
  });
});

describe("放 Orbita 的进度：离开设置页再回来还看得到", () => {
  it("最后一个看着的走了也不退订：之后推来的照样记下", () => {
    let push: ((update: RunnerInstallUpdate) => void) | null = null;
    let unsubscribed = 0;
    const subscribe = (listener: (update: RunnerInstallUpdate) => void): (() => void) => {
      push = listener;
      return () => {
        unsubscribed += 1;
      };
    };
    const leave = watchRunnerInstall(() => undefined, subscribe);
    leave();
    equal(unsubscribed, 0);
    ok(push !== null);
    (push as (update: RunnerInstallUpdate) => void)({ host: "studio-store-test", state: UPLOADING });
    deepStrictEqual(runnerInstallOf("studio-store-test"), UPLOADING);
    applyRunnerInstall({ host: "studio-store-test", state: { phase: "failed", failure: "upload", detail: "reset" } });
    equal(runnerInstallOf("studio-store-test")?.phase, "failed");
  });
});

describe("选择前的厂商标", () => {
  it("Claude Code、Codex、Kimi、Antigravity 各带自己的标；Orbita 与「其他」不带", () => {
    deepStrictEqual(AGENT_LOGOS, { orbita: null, "claude-code": "claude", codex: "openai", kimi: "kimi", antigravity: "antigravity", other: null });
  });
});
