/**
 * ORBITA_REMOTE_FIXTURE 下的命令行智能体：不连 ssh，按电脑写死结果。
 * gpubox：Claude Code 由同伴登录（有记录），模型表是它自己报的，更新 → updated；
 * labbox：登录的人不知道是谁，模型表用备用表，更新 → current；
 * lab-pc：两份 Claude Code，模型表问了两秒才到，更新 → failed；nuc：有会话在跑一轮，更新 → busy
 */
import {
  claudeSignedInOf,
  cliAgentsOf,
  fallbackModelsOf,
  type AgentModel,
  type AgentModels,
  type AgentModelsArgs,
  type AgentModelsResult,
  type AgentSignInStartArgs,
  type AgentSignInStartResult,
  type AgentUpdateArgs,
  type AgentUpdateEntry,
  type AgentUpdateResult,
  type AgentUpdateState,
  type AgentVersion,
  type AgentVersions,
  type AgentVersionsArgs,
} from "../../shared/remote-cli-agents.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import { AgentUpdateStore, type CliAgentsBackend, type CliAgentsPush } from "./cli-agents.ts";

const VERSIONS_MS = 800;
const SLOW_MODELS_MS = 2_000;
const UPDATE_MS = 3_000;

const VERSIONS: Readonly<Record<string, Readonly<Record<string, string | null>>>> = {
  gpubox: { "claude-code": "2.1.3", codex: "0.46.0", kimi: null },
  labbox: { "claude-code": "2.1.5" },
  "lab-pc": { "claude-code": "2.1.5", "claude-code#2": "1.0.88", codex: "0.44.1", antigravity: "1.4.0" },
};

type Scripted = { kind: "refuse"; reason: "busy" } | { kind: "run"; state: Extract<AgentUpdateState, { state: "updated" | "current" | "failed" }> };

const UPDATES: Readonly<Record<string, Scripted>> = {
  gpubox: { kind: "run", state: { state: "updated", from: "2.1.3", to: "2.1.5" } },
  labbox: { kind: "run", state: { state: "current", version: "2.1.5" } },
  "lab-pc": {
    kind: "run",
    state: {
      state: "failed",
      detail: "Checking for updates...\nError: EACCES: permission denied, rename '/home/dev/.local/share/claude/versions/2.1.5.tmp'\nUpdate failed. Try again, or reinstall with the install command.",
    },
  },
  nuc: { kind: "refuse", reason: "busy" },
};

/**
 * 编的表，每一种对法各有一行：默认（说了指向哪个）、四个别名、Orbita 认得的具体 id、带快照日期的 id、[1m] 用法、Orbita 认不得的一个
 */
const AGENT_LIST: readonly AgentModel[] = [
  { id: "default", name: "Default (recommended)", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: true, resolves: "claude-opus-5-5" },
  { id: "fable", name: "Fable", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: false },
  { id: "opus", name: "Opus", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: false },
  { id: "sonnet", name: "Sonnet", levels: ["low", "medium", "high"], isDefault: false },
  { id: "sonnet[1m]", name: "Sonnet (1M context)", levels: ["low", "medium", "high"], isDefault: false },
  { id: "haiku", name: "Haiku", levels: [], isDefault: false },
  { id: "claude-opus-4-6", name: "claude-opus-4-6", levels: ["low", "medium", "high", "max"], isDefault: false },
  { id: "claude-sonnet-5-5-20261120", name: "Sonnet 5.5 (2026-11-20)", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: false },
  { id: "kestrel-large", name: "Kestrel Large", levels: ["low", "high"], isDefault: false },
];

const FROM_AGENT = new Set(["gpubox"]);
const SLOW_FROM_AGENT = new Set(["lab-pc"]);

export class CliAgentsFixture implements CliAgentsBackend {
  private readonly probe: (computerId: string) => Promise<CloudProbe | null>;
  private readonly lastProbe = new Map<string, CloudProbe>();
  private readonly push: CliAgentsPush;
  private readonly updates: AgentUpdateStore;
  private readonly versionsAsked = new Set<string>();
  private readonly versionsReady = new Set<string>();
  private readonly updated = new Set<string>();
  private readonly modelLists = new Map<string, AgentModels>();

  constructor(probe: (computerId: string) => Promise<CloudProbe | null>, push: CliAgentsPush) {
    this.probe = probe;
    this.push = push;
    this.updates = new AgentUpdateStore(push.update);
  }

  private async probed(computerId: string): Promise<CloudProbe | null> {
    const probe = await this.probe(computerId);
    if (probe !== null) this.lastProbe.set(computerId, probe);
    return probe;
  }

  private versionsOf(computerId: string): AgentVersion[] {
    const probe = this.lastProbe.get(computerId) ?? null;
    if (probe === null || !probe.reachable || !this.versionsReady.has(computerId)) return [];
    const table = VERSIONS[computerId] ?? {};
    return cliAgentsOf(probe).flatMap((view) =>
      view.copies.map((copy, index): AgentVersion => {
        const key = index === 0 ? view.id : `${view.id}#${String(index + 1)}`;
        const version = view.id === "claude-code" && index === 0 && this.updated.has(computerId) ? "2.1.5" : (table[key] ?? null);
        return { agent: view.id, path: copy.path, version };
      }),
    );
  }

  async versions(args: AgentVersionsArgs): Promise<AgentVersions> {
    const { computerId } = args;
    await this.probed(computerId);
    if (!this.versionsAsked.has(computerId)) {
      this.versionsAsked.add(computerId);
      setTimeout(() => {
        this.versionsReady.add(computerId);
        this.push.versions({ computerId, versions: this.versionsOf(computerId), refreshing: false });
      }, VERSIONS_MS).unref();
      return { computerId, versions: [], refreshing: true };
    }
    return { computerId, versions: this.versionsOf(computerId), refreshing: !this.versionsReady.has(computerId) };
  }

  async update(args: AgentUpdateArgs): Promise<AgentUpdateResult> {
    const { computerId, agent } = args;
    const now = this.updates.get(computerId, agent);
    if (now.state === "running") return { ok: true, state: now };
    const probe = await this.probed(computerId);
    if (this.updates.get(computerId, agent).state === "running") return { ok: true, state: this.updates.get(computerId, agent) };
    if (probe === null) return { ok: false, reason: "not-found", detail: "no such computer" };
    if (!probe.reachable) return { ok: false, reason: "unreachable", detail: probe.detail };
    if ((cliAgentsOf(probe).find((view) => view.id === agent)?.copies.length ?? 0) === 0) {
      return { ok: false, reason: "not-installed", detail: `${agent} is not installed` };
    }
    if (agent === "kimi" || agent === "antigravity") return { ok: false, reason: "manual", detail: `${agent} has no documented non-interactive update command` };
    if (agent === "claude-code" && claudeSignedInOf(probe) !== true) return { ok: false, reason: "manual", detail: "the Claude Code sign-in is not usable" };
    const scripted = agent === "claude-code" ? UPDATES[computerId] : undefined;
    if (scripted?.kind === "refuse") return { ok: false, reason: scripted.reason, detail: "a session is running a turn" };
    const final = scripted?.kind === "run" ? scripted.state : { state: "current" as const, version: VERSIONS[computerId]?.[agent] ?? null };
    const running: AgentUpdateState = { state: "running", startedAt: Date.now() };
    this.updates.set(computerId, agent, running);
    setTimeout(() => {
      if (final.state === "updated") {
        this.updated.add(computerId);
        this.push.versions({ computerId, versions: this.versionsOf(computerId), refreshing: false });
      }
      this.updates.set(computerId, agent, final);
    }, UPDATE_MS).unref();
    return { ok: true, state: running };
  }

  updateSeen(args: AgentUpdateArgs): void {
    this.updates.seen(args.computerId, args.agent);
  }

  updateStates(): AgentUpdateEntry[] {
    return this.updates.entries();
  }

  models(args: AgentModelsArgs): Promise<AgentModelsResult> {
    const { computerId, agent } = args;
    const view = (models: AgentModels, refreshing: boolean): AgentModelsResult => ({ ...models, computerId, agent, refreshing });
    if (agent !== "claude-code") return Promise.resolve(view(fallbackModelsOf(agent), false));
    const known = this.modelLists.get(computerId);
    if (known !== undefined) return Promise.resolve(view(known, false));
    if (FROM_AGENT.has(computerId)) {
      const fresh: AgentModels = { source: "agent", models: AGENT_LIST.map((model) => ({ ...model, levels: [...model.levels] })) };
      this.modelLists.set(computerId, fresh);
      return Promise.resolve(view(fresh, false));
    }
    if (SLOW_FROM_AGENT.has(computerId)) {
      setTimeout(() => {
        const fresh: AgentModels = { source: "agent", models: AGENT_LIST.map((model) => ({ ...model, levels: [...model.levels] })) };
        this.modelLists.set(computerId, fresh);
        this.push.models(view(fresh, false));
      }, SLOW_MODELS_MS).unref();
      return Promise.resolve(view(fallbackModelsOf("claude-code"), true));
    }
    this.modelLists.set(computerId, fallbackModelsOf("claude-code"));
    return Promise.resolve(view(fallbackModelsOf("claude-code"), false));
  }

  async signInStart(args: AgentSignInStartArgs): Promise<AgentSignInStartResult> {
    const probe = await this.probed(args.computerId);
    if (probe === null) return { ok: false, reason: "not-found", detail: "no such computer" };
    if (!probe.reachable) return { ok: false, reason: "unreachable", detail: probe.detail };
    return { ok: true };
  }
}
