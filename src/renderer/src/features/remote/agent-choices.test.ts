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
  agentPickerShownOf,
  agentTerminalRemote,
  claudeMarkOf,
  installRunning,
  pickAgentAfter,
  pickInView,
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

describe("装 Orbita 没放成、正在放：选择器里不留死路", () => {
  const FAILED: RunnerInstallState = { phase: "failed", failure: "upload", detail: "ssh: connection reset by peer" };
  const shown = (extra: Partial<Parameters<typeof agentPickerShownOf>[0]> = {}) =>
    agentPickerShownOf({ probe: probe(), supply: BUILDS, picked: undefined, install: null, orbitaRow: false, ...extra });
  const ids = (view: ReturnType<typeof agentPickerShownOf>): string[] => view.choices.map((choice) => choice.id);

  it("没放成（旁边没有 Orbita 那一行，加电脑的流程）：Orbita 照列、当选着，下面说原因，同一个「装」按得下去（就是重试）", () => {
    const view = shown({ install: FAILED });
    deepStrictEqual(ids(view), [...AGENT_CHOICES]);
    equal(view.chosen, "orbita");
    deepStrictEqual(view.install, { enabled: true, spinning: false });
    equal(view.orbita, "failed");
  });

  it("正在放：Orbita 照列、当选着，「装」转着、灰着，下面说进度", () => {
    for (const install of [UPLOADING, { phase: "preparing" }, { phase: "local" }, { phase: "verifying" }] as RunnerInstallState[]) {
      const view = shown({ install });
      ok(ids(view).includes("orbita"), install.phase);
      equal(view.chosen, "orbita", install.phase);
      deepStrictEqual(view.install, { enabled: false, spinning: true }, install.phase);
      equal(view.orbita, "installing", install.phase);
    }
  });

  it("没放成之后自己点掉 Orbita：什么都没选，「装」灰着；改选别的照常", () => {
    const none = shown({ install: FAILED, picked: null });
    equal(none.chosen, null);
    deepStrictEqual(none.install, { enabled: false, spinning: false });
    equal(none.orbita, "failed");
    const codex = shown({ install: FAILED, picked: "codex" });
    equal(codex.chosen, "codex");
    deepStrictEqual(codex.install, { enabled: true, spinning: false });
  });

  it("同一张卡上有 Orbita 自己那一行：正在放、没放成时这里不列 Orbita，也不说；选着它也不算，「装」灰着", () => {
    for (const install of [UPLOADING, FAILED]) {
      for (const picked of [undefined, "orbita"] as const) {
        const view = shown({ install, picked, orbitaRow: true });
        ok(!ids(view).includes("orbita"), `${install.phase} ${String(picked)}`);
        equal(view.chosen, null);
        deepStrictEqual(view.install, { enabled: false, spinning: false });
        equal(view.orbita, null);
      }
    }
  });

  it("选着的不在列出来的里面（only 没给它）：不算选着，「装」灰着", () => {
    const view = shown({ picked: "orbita", only: ["claude-code", "codex"] });
    deepStrictEqual(ids(view), ["claude-code", "codex"]);
    equal(view.chosen, null);
    deepStrictEqual(view.install, { enabled: false, spinning: false });
  });

  it("Orbita 已经在那台（放好了、探测看到、旧版）：不列；没装过、什么都没点：都不选、「装」灰着、不说什么", () => {
    ok(!ids(shown({ install: { phase: "ready" } })).includes("orbita"));
    ok(!ids(shown({ probe: probe({ agents: { tools: [], runner: true } }) })).includes("orbita"));
    ok(!ids(shown({ probe: probe({ agents: { tools: [], runner: false, runnerOther: true } }) })).includes("orbita"));
    const fresh = shown();
    deepStrictEqual(ids(fresh), [...AGENT_CHOICES]);
    equal(fresh.chosen, null);
    deepStrictEqual(fresh.install, { enabled: false, spinning: false });
    equal(fresh.orbita, null);
  });

  it("Orbita 选不了（那边没有 python3）时没放成也不当选着，只说选不了的原因", () => {
    const view = shown({ probe: probe({ python3: false }), install: FAILED });
    equal(view.chosen, null);
    equal(view.blocked, "no-python3");
    equal(view.orbita, null);
  });

  it("没放成、Orbita 当选着时点一下：点别的就选别的；再点 Orbita 就不选了（「装」灰着），再点一次又选回来、「装」就是重试", () => {
    const failed = shown({ install: FAILED });
    equal(failed.chosen, "orbita");
    equal(pickInView(failed, "codex"), "codex");
    const codex = shown({ install: FAILED, picked: pickInView(failed, "codex") });
    equal(codex.chosen, "codex");
    equal(pickInView(codex, "orbita"), "orbita");
    const off = pickInView(failed, "orbita");
    equal(off, null);
    const none = shown({ install: FAILED, picked: off });
    equal(none.chosen, null);
    deepStrictEqual(none.install, { enabled: false, spinning: false });
    const again = shown({ install: FAILED, picked: pickInView(none, "orbita") });
    equal(again.chosen, "orbita");
    deepStrictEqual(again.install, { enabled: true, spinning: false });
  });

  it("屏上没列的、选不了的点了不算：仍是原来当选的那个", () => {
    const hidden = shown({ install: FAILED, orbitaRow: true, picked: "codex" });
    equal(pickInView(hidden, "orbita"), "codex");
    const blocked = shown({ probe: probe({ python3: false }), install: FAILED, picked: "codex" });
    equal(pickInView(blocked, "orbita"), "codex");
  });
});

describe("按「装」时交给终端的", () => {
  it("Orbita 不开终端；其他只连上去；四家各自的安装命令", () => {
    equal(agentTerminalRemote("orbita", null, null), undefined);
    equal(agentTerminalRemote("other", null, null), null);
    const expected: Record<Exclude<AgentChoiceId, "orbita" | "other">, RegExp> = {
      "claude-code": /^if curl -fsSL https:\/\/claude\.ai\/install\.sh \| bash; then ~\/\.local\/bin\/claude \|\| /,
      codex: /^curl -fsSL https:\/\/chatgpt\.com\/codex\/install\.sh \| sh && echo /,
      kimi: /^if curl -fsSL https:\/\/code\.kimi\.ai\/kimi-code\/install\.sh \| bash; then ~\/\.kimi-code\/bin\/kimi \|\| /,
      antigravity: /^if curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash; then ~\/\.local\/bin\/agy \|\| /,
    };
    for (const [id, pattern] of Object.entries(expected)) match(agentTerminalRemote(id as AgentChoiceId, null, null) ?? "", pattern, id);
    match(agentTerminalRemote("claude-code", "/srv/team/.claude", "/home/x") ?? "", /CLAUDE_CONFIG_DIR=\/srv\/team\/\.claude ~\/\.local\/bin\/claude /);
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

  it("选不了的原因用已有的句子：没有 python3 的短句、系统跑不了、没带执行器", () => {
    equal(zh.remoteAgent.noRunner("gpubox"), "这个 Orbita 没带能在 gpubox 的系统上跑的执行器。");
    match(en.remoteAgent.noRunner("gpubox"), /^This Orbita carries no runner for the system of gpubox\.$/);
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
