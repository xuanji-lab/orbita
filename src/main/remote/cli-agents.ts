/**
 * 互联电脑上命令行智能体的版本、更新与模型表（shared/remote-cli-agents.ts）。都走已有的 ssh 路，按电脑记：
 * - 版本：按需读，内存里按电脑与路径记；探测里路径没了、或更新过，那一份就扔掉；
 * - 更新：每台电脑每个智能体一份状态，同一时间只跑一次；跑完的状态留到页面说看过了；
 * - 模型表：内存 + 应用数据目录里的一个小文件，十分钟内至多问一次，更新之后再问。
 */
import { readFile } from "node:fs/promises";
import type { LinkedAgentId } from "../../shared/remote-agent.ts";
import {
  claudeSignedInOf,
  cliAgentsOf,
  fallbackModelsOf,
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
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import { writeJsonAtomic } from "../atomic-write.ts";
import { busyOn, hasUpdateCommand, helpListsUpdate, helpScript, parseClaudeModels, parseStoredModels, parseVersions, UPDATE_TIMEOUT_MS, updateOutcomeOf, updateScript, versionScript, VERSION_TIMEOUT_S } from "./cli-agent-run.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

export const MODELS_REFRESH_MS = 10 * 60_000;
export const VERSIONS_REFRESH_MS = 60_000;
const MODELS_CALL_MS = 40_000;
const HELP_TIMEOUT_MS = 20_000;

export interface CliAgentsPush {
  versions: (versions: AgentVersions) => void;
  update: (entry: AgentUpdateEntry) => void;
  models: (models: AgentModelsResult) => void;
}

/** 真的一支与合成数据（ORBITA_REMOTE_FIXTURE）各实现一份，IPC 只认这个 */
export interface CliAgentsBackend {
  versions: (args: AgentVersionsArgs) => Promise<AgentVersions>;
  update: (args: AgentUpdateArgs) => Promise<AgentUpdateResult>;
  updateSeen: (args: AgentUpdateArgs) => void;
  updateStates: () => AgentUpdateEntry[];
  models: (args: AgentModelsArgs) => Promise<AgentModelsResult>;
  signInStart: (args: AgentSignInStartArgs) => Promise<AgentSignInStartResult>;
}

const updateKey = (computerId: string, agent: LinkedAgentId): string => `${computerId}\n${agent}`;

/** 每台电脑每个智能体一份；跑完的（updated / current / failed）留到 seen 才回 idle。在跑的 seen 不动 */
export class AgentUpdateStore {
  private readonly states = new Map<string, AgentUpdateEntry>();
  private readonly push: (entry: AgentUpdateEntry) => void;

  constructor(push: (entry: AgentUpdateEntry) => void) {
    this.push = push;
  }

  get(computerId: string, agent: LinkedAgentId): AgentUpdateState {
    return this.states.get(updateKey(computerId, agent))?.state ?? { state: "idle" };
  }

  set(computerId: string, agent: LinkedAgentId, state: AgentUpdateState): void {
    const entry: AgentUpdateEntry = { computerId, agent, state };
    if (state.state === "idle") this.states.delete(updateKey(computerId, agent));
    else this.states.set(updateKey(computerId, agent), entry);
    this.push(entry);
  }

  seen(computerId: string, agent: LinkedAgentId): void {
    const state = this.get(computerId, agent).state;
    if (state === "updated" || state === "current" || state === "failed") this.set(computerId, agent, { state: "idle" });
  }

  entries(): AgentUpdateEntry[] {
    return [...this.states.values()];
  }
}

export interface CliAgentsDeps {
  loadConfig: () => Promise<RemoteConfig>;
  exec: SshExecutor;
  /** 这次运行里最近一次探到的；没探过是 null */
  cachedProbe: (computerId: string) => CloudProbe | null;
  /** 现探一次 */
  probe: (computerId: string) => Promise<CloudProbe>;
  snapshot: () => RemoteSnapshot | null;
  push: CliAgentsPush;
  /** 不给 = 模型表只在内存里 */
  modelsPath: string | null;
  now?: () => number;
}

interface StoredModels {
  at: number;
  models: AgentModels;
}

function sameModels(a: AgentModels, b: AgentModels): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Claude Code 起回合用的那个登录目录；默认的那个（家目录下 .claude）不设 CLAUDE_CONFIG_DIR */
export function claudeConfigDirOf(host: Pick<RemoteHostConfig, "claudeConfigDir">, probe: Reachable): string | null {
  if (host.claudeConfigDir !== null) return host.claudeConfigDir;
  const dir = probe.loginDir?.dir ?? null;
  return dir === null || dir === `${probe.home.replace(/\/+$/, "")}/.claude` ? null : dir;
}

export class CliAgentsService implements CliAgentsBackend {
  private readonly deps: CliAgentsDeps & { now: () => number };
  private readonly versionCache = new Map<string, Map<string, AgentVersion>>();
  private readonly versionsAt = new Map<string, number>();
  private readonly versionRuns = new Map<string, Promise<void>>();
  private readonly updates: AgentUpdateStore;
  private readonly starting = new Map<string, Promise<AgentUpdateResult>>();
  private modelStore: Map<string, StoredModels> | null = null;
  private readonly modelRuns = new Map<string, Promise<void>>();
  private readonly modelsTriedAt = new Map<string, number>();

  constructor(deps: CliAgentsDeps) {
    this.deps = { ...deps, now: deps.now ?? (() => Date.now()) };
    this.updates = new AgentUpdateStore(deps.push.update);
  }

  private async host(computerId: string): Promise<RemoteHostConfig | null> {
    return (await this.deps.loadConfig()).hosts.find((host) => host.id === computerId) ?? null;
  }

  /** 最近一次探测连上了就用它，不然现探一次 */
  private async reachable(computerId: string): Promise<Reachable | null> {
    const cached = this.deps.cachedProbe(computerId);
    if (cached !== null && cached.reachable) return cached;
    const fresh = await this.deps.probe(computerId).catch(() => null);
    return fresh !== null && fresh.reachable ? fresh : null;
  }

  // ---- 版本 ----

  private known(computerId: string, probe: CloudProbe | null): AgentVersion[] {
    const cache = this.versionCache.get(computerId);
    if (cache === undefined) return [];
    if (probe !== null && probe.reachable) {
      const current = new Set(cliAgentsOf(probe).flatMap((view) => view.copies.map((copy) => `${view.id}\n${copy.path}`)));
      for (const key of [...cache.keys()]) if (!current.has(key)) cache.delete(key);
    }
    return [...cache.values()];
  }

  private versionsView(computerId: string): AgentVersions {
    return { computerId, versions: this.known(computerId, this.deps.cachedProbe(computerId)), refreshing: this.versionRuns.has(computerId) };
  }

  async versions(args: AgentVersionsArgs): Promise<AgentVersions> {
    const stale = this.deps.now() - (this.versionsAt.get(args.computerId) ?? Number.NEGATIVE_INFINITY) >= VERSIONS_REFRESH_MS;
    if (stale && !this.versionRuns.has(args.computerId) && (await this.host(args.computerId)) !== null) {
      const run = this.refreshVersions(args.computerId).finally(() => {
        this.versionRuns.delete(args.computerId);
        this.deps.push.versions(this.versionsView(args.computerId));
      });
      this.versionRuns.set(args.computerId, run);
      void run.catch(() => undefined);
    }
    return this.versionsView(args.computerId);
  }

  private async refreshVersions(computerId: string): Promise<void> {
    const host = await this.host(computerId);
    const probe = await this.reachable(computerId);
    if (host === null || probe === null) return;
    const copies = cliAgentsOf(probe).flatMap((view) => view.copies.map((copy) => ({ agent: view.id, path: copy.path })));
    this.versionsAt.set(computerId, this.deps.now());
    if (copies.length === 0) return;
    const paths = [...new Set(copies.map((copy) => copy.path))];
    const asked = paths.map((path) => ({ path, isolate: copies.some((copy) => copy.path === path && copy.agent === "claude-code") }));
    const result = await this.deps.exec({ target: host.ssh, command: versionScript(asked), timeoutMs: 10_000 + paths.length * (VERSION_TIMEOUT_S + 1) * 1000 });
    const read = parseVersions(result.stdout, paths);
    const cache = this.versionCache.get(computerId) ?? new Map<string, AgentVersion>();
    for (const copy of copies) {
      if (!read.has(copy.path)) continue;
      cache.set(`${copy.agent}\n${copy.path}`, { agent: copy.agent, path: copy.path, version: read.get(copy.path) ?? null });
    }
    this.versionCache.set(computerId, cache);
  }

  // ---- 更新 ----

  async update(args: AgentUpdateArgs): Promise<AgentUpdateResult> {
    const now = this.updates.get(args.computerId, args.agent);
    if (now.state === "running") return { ok: true, state: now };
    const key = updateKey(args.computerId, args.agent);
    // 还在查能不能跑（要探测、几秒）时来的第二次请求，拿同一次的结果
    const checking = this.starting.get(key);
    if (checking !== undefined) return checking;
    const start = this.startUpdate(args).finally(() => this.starting.delete(key));
    this.starting.set(key, start);
    return start;
  }

  private async startUpdate(args: AgentUpdateArgs): Promise<AgentUpdateResult> {
    const { computerId, agent } = args;
    const host = await this.host(computerId);
    if (host === null) return { ok: false, reason: "not-found", detail: `no linked computer with id ${computerId}` };
    const probe = await this.reachable(computerId);
    if (probe === null) return { ok: false, reason: "unreachable", detail: `${host.name} is not reachable` };
    const path = cliAgentsOf(probe).find((each) => each.id === agent)?.copies[0]?.path;
    if (path === undefined) return { ok: false, reason: "not-installed", detail: `${agent} is not installed on ${host.name}` };
    if (!hasUpdateCommand(agent)) return { ok: false, reason: "manual", detail: `${agent} has no documented non-interactive update command` };
    // 拿着不能用的登录起 Claude Code 清空过一份凭据：登录不是 usable 就不跑，交给终端
    if (agent === "claude-code" && claudeSignedInOf(probe) !== true) {
      return { ok: false, reason: "manual", detail: `the Claude Code sign-in on ${host.name} is not usable` };
    }
    if (busyOn(this.deps.snapshot(), host.name)) return { ok: false, reason: "busy", detail: `a session on ${host.name} is running a turn` };
    if (agent === "codex") {
      const help = await this.deps.exec({ target: host.ssh, command: helpScript(path), timeoutMs: HELP_TIMEOUT_MS });
      const lists = helpListsUpdate(help.stdout);
      if (lists === null) return { ok: false, reason: "unreachable", detail: (help.spawnError ?? help.stderr).trim().slice(0, 300) || `${host.name} did not answer` };
      if (!lists) return { ok: false, reason: "manual", detail: "this Codex does not list an update command" };
    }
    const state: AgentUpdateState = { state: "running", startedAt: this.deps.now() };
    this.updates.set(computerId, agent, state);
    void this.runUpdate(host, probe, agent === "claude-code" ? "claude-code" : "codex", path);
    return { ok: true, state };
  }

  private async runUpdate(host: RemoteHostConfig, probe: Reachable, agent: "claude-code" | "codex", path: string): Promise<void> {
    let state: AgentUpdateState;
    try {
      const result = await this.deps.exec({
        target: host.ssh,
        command: updateScript(agent, path, agent === "claude-code" ? claudeConfigDirOf(host, probe) : null),
        timeoutMs: UPDATE_TIMEOUT_MS,
      });
      const outcome = updateOutcomeOf(result);
      // 刚看过帮助里有 update，跑的时候又没有了（这期间被换掉了）
      state = outcome.kind === "manual" ? { state: "failed", detail: "this Codex does not list an update command" } : outcome.state;
    } catch (error) {
      state = { state: "failed", detail: (error instanceof Error ? error.message : String(error)).slice(-400) };
    }
    if (state.state === "updated") {
      this.versionCache.delete(host.id);
      this.versionsAt.delete(host.id);
      await this.dropModels(host.id);
      void this.versions({ computerId: host.id });
      if (agent === "claude-code") void this.refreshModels(host.id, true);
    }
    this.updates.set(host.id, agent, state);
  }

  updateSeen(args: AgentUpdateArgs): void {
    this.updates.seen(args.computerId, args.agent);
  }

  updateStates(): AgentUpdateEntry[] {
    return this.updates.entries();
  }

  // ---- 模型表 ----

  private async stored(): Promise<Map<string, StoredModels>> {
    if (this.modelStore !== null) return this.modelStore;
    const loaded = new Map<string, StoredModels>();
    if (this.deps.modelsPath !== null) {
      try {
        const raw: unknown = JSON.parse(await readFile(this.deps.modelsPath, "utf8"));
        const computers: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "computers") : null;
        for (const [id, entry] of Object.entries(typeof computers === "object" && computers !== null ? computers : {}) as [string, unknown][]) {
          if (typeof entry !== "object" || entry === null) continue;
          const at: unknown = Reflect.get(entry, "at");
          const source: unknown = Reflect.get(entry, "source");
          const models = parseStoredModels(Reflect.get(entry, "models"));
          if (typeof at !== "number" || (source !== "agent" && source !== "fallback") || models === null) continue;
          loaded.set(id, { at, models: { source, models } });
        }
      } catch {
        // 没有文件、读不懂：当没有缓存
      }
    }
    this.modelStore ??= loaded;
    return this.modelStore;
  }

  private async save(): Promise<void> {
    if (this.deps.modelsPath === null || this.modelStore === null) return;
    const computers = Object.fromEntries([...this.modelStore].map(([id, entry]) => [id, { at: entry.at, source: entry.models.source, models: entry.models.models }]));
    await writeJsonAtomic(this.deps.modelsPath, { version: 1, computers }).catch(() => undefined);
  }

  private async dropModels(computerId: string): Promise<void> {
    const models = await this.stored();
    if (models.delete(computerId)) await this.save();
    this.modelsTriedAt.delete(computerId);
  }

  private modelsView(computerId: string, agent: LinkedAgentId, models: AgentModels): AgentModelsResult {
    return { ...models, computerId, agent, refreshing: this.modelRuns.has(computerId) };
  }

  async models(args: AgentModelsArgs): Promise<AgentModelsResult> {
    if (args.agent !== "claude-code") return this.modelsView(args.computerId, args.agent, fallbackModelsOf(args.agent));
    const cached = (await this.stored()).get(args.computerId);
    const tried = this.modelsTriedAt.get(args.computerId) ?? cached?.at ?? Number.NEGATIVE_INFINITY;
    if (this.deps.now() - tried >= MODELS_REFRESH_MS && (await this.host(args.computerId)) !== null) void this.refreshModels(args.computerId, false);
    return { ...this.modelsView(args.computerId, "claude-code", cached?.models ?? fallbackModelsOf("claude-code")), computerId: args.computerId };
  }

  private refreshModels(computerId: string, force: boolean): Promise<void> {
    const running = this.modelRuns.get(computerId);
    if (running !== undefined) return running;
    if (!force && this.deps.now() - (this.modelsTriedAt.get(computerId) ?? Number.NEGATIVE_INFINITY) < MODELS_REFRESH_MS) return Promise.resolve();
    this.modelsTriedAt.set(computerId, this.deps.now());
    const run = (async () => {
      const before = (await this.stored()).get(computerId)?.models ?? fallbackModelsOf("claude-code");
      const fresh = await this.askModels(computerId);
      if (fresh === null) return;
      const models = await this.stored();
      models.set(computerId, { at: this.deps.now(), models: fresh });
      await this.save();
      if (!sameModels(before, fresh)) {
        this.modelRuns.delete(computerId);
        this.deps.push.models(this.modelsView(computerId, "claude-code", fresh));
      }
    })().finally(() => this.modelRuns.delete(computerId));
    this.modelRuns.set(computerId, run);
    void run.catch(() => undefined);
    return run;
  }

  /** null = 这次没问成（连不上）：留着原来的；问到了但不是能用的表 = 备用表 */
  private async askModels(computerId: string): Promise<AgentModels | null> {
    const host = await this.host(computerId);
    const probe = await this.reachable(computerId);
    if (host === null || probe === null) return null;
    const path = cliAgentsOf(probe).find((view) => view.id === "claude-code")?.copies[0]?.path;
    if (!probe.python3 || path === undefined || claudeSignedInOf(probe) !== true) return fallbackModelsOf("claude-code");
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      const data = await callHelper<unknown>(
        this.deps.exec,
        host.ssh,
        helperPath,
        { cmd: "claude-models", args: { claudePath: path, claudeConfigDir: claudeConfigDirOf(host, probe) ?? "" } },
        MODELS_CALL_MS,
      );
      const models = parseClaudeModels(typeof data === "object" && data !== null ? Reflect.get(data, "response") : null);
      return models === null ? fallbackModelsOf("claude-code") : { source: "agent", models };
    } catch (error) {
      if (error instanceof HelperTransportError) return null;
      return fallbackModelsOf("claude-code");
    }
  }

  // ---- 登录 ----

  async signInStart(args: AgentSignInStartArgs): Promise<AgentSignInStartResult> {
    const host = await this.host(args.computerId);
    if (host === null) return { ok: false, reason: "not-found", detail: `no linked computer with id ${args.computerId}` };
    if (host.me === null) return { ok: false, reason: "no-name", detail: `no name chosen on ${host.name} yet` };
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, {
        cmd: "sign-in-start",
        args: { identityId: host.me.id, agent: args.agent, claudeConfigDir: host.claudeConfigDir ?? "" },
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, reason: "unreachable", detail: error.detail };
      if (error instanceof HelperCallError && error.code === "no-identity") return { ok: false, reason: "no-name", detail: error.message };
      return { ok: false, reason: "unavailable", detail: error instanceof Error ? error.message : String(error) };
    }
  }
}
