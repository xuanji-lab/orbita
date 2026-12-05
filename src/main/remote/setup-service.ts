/**
 * 云电脑设置与共享工作区登记的主进程实现（契约在 shared/remote-setup.ts）：
 * - 云电脑配置的增删改 / 我的名字：读改写 `<configDir>/remote.json`（原子写，写操作串行），改完立刻
 *   触发一次侧栏快照同步；
 * - 探测（测试连接）：连不连得上（细分原因码）、身份、家目录、claude 在不在（只看路径可执行，绝不运行）、
 *   python3、Claude Code 登录目录候选（只读「有没有非空令牌 / 到期时刻」，令牌不出云电脑）；
 * - 登录目录的自动选择：配置里 claudeConfigDir 为 null 时，发话用探测选出的 loginDir（按主机缓存
 *   5 分钟，不每次发话都探测）；一个可用的都没有时发话直接失败，不照样起回合——没带登录目录的裸跑
 *   曾把一份凭据文件清空（2026-12-05）；
 * - 共享工作区：列目录（起点 = 家目录）、登记、移除（只删名单条目）。
 */
import { hostname as osHostname } from "node:os";
import { randomBytes } from "node:crypto";
import type {
  CloudAddWorkspaceArgs,
  CloudComputerDraft,
  CloudComputerUpdate,
  CloudIdentity,
  CloudListDirsArgs,
  CloudListDirsResult,
  CloudLoginDir,
  CloudProbe,
  CloudProbeArgs,
  CloudRemoveWorkspaceArgs,
  CloudSettings,
  CloudWorkspaceResult,
} from "../../shared/remote-setup.ts";
import { loadRemoteConfig, saveRemoteConfig, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { cloudUnreachableOf, createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";
import { addRemoteWorkspace, listRemoteDirs, removeRemoteWorkspace } from "./workspaces.ts";

/** 发话前「用哪个登录目录」的结论 */
export type LoginResolution =
  /** claudeConfigDir = null：用云电脑上 claude 的默认登录（~/.claude），不设 CLAUDE_CONFIG_DIR */
  | { ok: true; claudeConfigDir: string | null }
  | { ok: false; failure: "offline" | "no-login"; detail: string };

export interface CloudSetupDeps {
  configPath: string;
  exec?: SshExecutor;
  /** 配置 / 名单变了：立刻同步一次侧栏快照 */
  requestSidebarSync: () => void;
  hostname?: string;
  now?: () => number;
  /** 探测结果缓存多久（发话选登录目录用），默认 5 分钟 */
  probeTtlMs?: number;
}

const PROBE_TTL_MS = 5 * 60_000;

function emptyConfig(): RemoteConfig {
  return { hosts: [], meName: null };
}

function newComputerId(): string {
  return `cloud-${randomBytes(6).toString("hex")}`;
}

function parseIdentity(raw: unknown, fallbackName: string): CloudIdentity {
  if (typeof raw === "object" && raw !== null) {
    const id = Reflect.get(raw, "id");
    const name = Reflect.get(raw, "name");
    if (typeof id === "string" && id !== "" && typeof name === "string" && name !== "") {
      return { id, name, verified: Reflect.get(raw, "verified") === true };
    }
  }
  return { id: `claimed:${fallbackName}`, name: fallbackName, verified: false };
}

function parseLoginDirs(raw: unknown): CloudLoginDir[] {
  const dirs: CloudLoginDir[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== "object" || item === null) continue;
    const dir = Reflect.get(item, "dir");
    const expiresAt = Reflect.get(item, "expiresAt");
    if (typeof dir !== "string" || !dir.startsWith("/")) continue;
    dirs.push({ dir, usable: Reflect.get(item, "usable") === true, expiresAt: typeof expiresAt === "number" ? expiresAt : null });
  }
  return dirs;
}

/** 探测：先用纯 shell 看家目录 / python3 / claude（没有 python3 也能回话），有 python3 再让助手读身份与登录目录 */
const PREFLIGHT = [
  `printf 'home:%s\\n' "$HOME"`,
  `if command -v python3 >/dev/null 2>&1; then echo py3:yes; else echo py3:no; fi`,
  `c=$(command -v claude 2>/dev/null); for p in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" "$c"; do if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then echo "claude:$p"; break; fi; done; true`,
].join("; ");

export class CloudSetupService {
  private readonly deps: Required<Omit<CloudSetupDeps, "exec">> & { exec: SshExecutor };
  /** 写配置串行：两次快速点击不互相覆盖 */
  private writing: Promise<unknown> = Promise.resolve();
  /** host id → 最近一次探测（键里含 ssh 与配置的登录目录：改了就作废） */
  private readonly probes = new Map<string, { at: number; key: string; result: CloudProbe }>();

  constructor(deps: CloudSetupDeps) {
    this.deps = {
      ...deps,
      exec: deps.exec ?? createSystemSshExecutor(),
      hostname: deps.hostname ?? osHostname(),
      now: deps.now ?? (() => Date.now()),
      probeTtlMs: deps.probeTtlMs ?? PROBE_TTL_MS,
    };
  }

  private async config(): Promise<RemoteConfig> {
    return (await loadRemoteConfig(this.deps.configPath)) ?? emptyConfig();
  }

  private toSettings(config: RemoteConfig): CloudSettings {
    return {
      computers: config.hosts.map((host) => ({ id: host.id, name: host.name, ssh: host.ssh, claudeConfigDir: host.claudeConfigDir })),
      meName: config.meName,
    };
  }

  async get(): Promise<CloudSettings> {
    return this.toSettings(await this.config());
  }

  /** 读 → 改 → 原子写，串行；改完同步侧栏 */
  private mutate(change: (config: RemoteConfig) => RemoteConfig): Promise<CloudSettings> {
    const task = this.writing.then(async () => {
      const next = change(await this.config());
      await saveRemoteConfig(this.deps.configPath, next);
      this.deps.requestSidebarSync();
      return this.toSettings(next);
    });
    this.writing = task.catch(() => undefined);
    return task;
  }

  add(draft: CloudComputerDraft): Promise<CloudSettings> {
    return this.mutate((config) => {
      const name = draft.name.trim();
      if (config.hosts.some((host) => host.name === name)) throw new Error(`a cloud computer named "${name}" already exists`);
      const host: RemoteHostConfig = { id: newComputerId(), name, ssh: draft.ssh, claudeConfigDir: draft.claudeConfigDir, claudePath: null };
      return { ...config, hosts: [...config.hosts, host] };
    });
  }

  update(update: CloudComputerUpdate): Promise<CloudSettings> {
    this.probes.delete(update.id);
    return this.mutate((config) => {
      const name = update.name.trim();
      if (!config.hosts.some((host) => host.id === update.id)) throw new Error(`no cloud computer with id ${update.id}`);
      if (config.hosts.some((host) => host.id !== update.id && host.name === name)) throw new Error(`a cloud computer named "${name}" already exists`);
      return {
        ...config,
        // claudePath 不在契约里（手写配置才有）：编辑时原样保留
        hosts: config.hosts.map((host) =>
          host.id === update.id ? { ...host, name, ssh: update.ssh, claudeConfigDir: update.claudeConfigDir } : host,
        ),
      };
    });
  }

  remove(id: string): Promise<CloudSettings> {
    this.probes.delete(id);
    return this.mutate((config) => ({ ...config, hosts: config.hosts.filter((host) => host.id !== id) }));
  }

  setMeName(name: string | null): Promise<CloudSettings> {
    return this.mutate((config) => ({ ...config, meName: name === null ? null : name.trim() }));
  }

  // ---------------------------------------------------------------------------
  // 探测
  // ---------------------------------------------------------------------------

  async probe(args: CloudProbeArgs): Promise<CloudProbe> {
    if ("draft" in args) return this.probeTarget(args.draft.ssh, args.draft.claudeConfigDir, null);
    const config = await this.config();
    const host = config.hosts.find((candidate) => candidate.id === args.id);
    if (host === undefined) return { reachable: false, reason: "unknown", detail: `no cloud computer with id ${args.id}` };
    const result = await this.probeTarget(host.ssh, host.claudeConfigDir, host.claudePath);
    this.probes.set(host.id, { at: this.deps.now(), key: this.probeKey(host), result });
    return result;
  }

  private probeKey(host: RemoteHostConfig): string {
    return `${host.ssh}\n${host.claudeConfigDir ?? ""}`;
  }

  private async probeTarget(ssh: string, claudeConfigDir: string | null, claudePath: string | null): Promise<CloudProbe> {
    const pre = await this.deps.exec({ target: ssh, command: PREFLIGHT, timeoutMs: 20_000 });
    if (pre.timedOut || pre.spawnError !== null || pre.code === 255 || pre.code === null) {
      return { reachable: false, reason: cloudUnreachableOf(pre), detail: (pre.spawnError ?? pre.stderr).trim().slice(0, 300) || `exit ${String(pre.code)}` };
    }
    const lines = pre.stdout.split("\n");
    const field = (prefix: string): string | null => {
      const line = lines.find((candidate) => candidate.startsWith(prefix));
      return line === undefined ? null : line.slice(prefix.length).trim();
    };
    const home = field("home:") ?? "";
    const python3 = field("py3:") === "yes";
    const meName = (await this.config()).meName ?? this.deps.hostname;
    if (!python3) {
      // 没有 python3：Orbita 的助手跑不了，身份与登录目录都查不出；连通性本身是好的
      return { reachable: true, identity: parseIdentity(null, meName), home, claudePath: field("claude:"), python3: false, loginDirs: [], loginDir: null };
    }
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, ssh);
      data = await callHelper<unknown>(this.deps.exec, ssh, helperPath, {
        cmd: "probe",
        args: { name: meName, device: this.deps.hostname, claudeConfigDir: claudeConfigDir ?? "", claudePath: claudePath ?? "" },
      });
    } catch (error) {
      if (error instanceof HelperTransportError) return { reachable: false, reason: error.unreachable, detail: error.detail };
      return { reachable: false, reason: "unknown", detail: error instanceof Error ? error.message.slice(0, 300) : String(error) };
    }
    if (typeof data !== "object" || data === null) return { reachable: false, reason: "unknown", detail: "probe returned no object" };
    const loginDirs = parseLoginDirs(Reflect.get(data, "loginDirs"));
    const helperHome = Reflect.get(data, "home");
    const helperClaude = Reflect.get(data, "claudePath");
    const loginDir =
      claudeConfigDir !== null
        ? (loginDirs.find((entry) => entry.dir === claudeConfigDir) ?? { dir: claudeConfigDir, usable: false, expiresAt: null })
        : (loginDirs.find((entry) => entry.usable) ?? null);
    return {
      reachable: true,
      identity: parseIdentity(Reflect.get(data, "identity"), meName),
      home: typeof helperHome === "string" && helperHome !== "" ? helperHome : home,
      claudePath: typeof helperClaude === "string" ? helperClaude : field("claude:"),
      python3: true,
      loginDirs,
      loginDir,
    };
  }

  /**
   * 发话前定登录目录。配置里指定了就用它（不探测）；自动（null）时用缓存的探测结果（5 分钟内），
   * 过期或没有就现探一次。云电脑默认目录（家目录下 .claude）回 null：不设 CLAUDE_CONFIG_DIR，
   * 让 claude 按它自己的默认走（设了会改变 .claude.json 的位置）。
   */
  async resolveLoginDir(host: RemoteHostConfig): Promise<LoginResolution> {
    if (host.claudeConfigDir !== null) return { ok: true, claudeConfigDir: host.claudeConfigDir };
    const cached = this.probes.get(host.id);
    let result: CloudProbe;
    if (cached !== undefined && cached.key === this.probeKey(host) && this.deps.now() - cached.at < this.deps.probeTtlMs && cached.result.reachable) {
      result = cached.result;
    } else {
      result = await this.probeTarget(host.ssh, null, host.claudePath);
      this.probes.set(host.id, { at: this.deps.now(), key: this.probeKey(host), result });
    }
    if (!result.reachable) return { ok: false, failure: "offline", detail: `${result.reason}: ${result.detail}` };
    if (result.loginDir === null || !result.loginDir.usable) {
      return { ok: false, failure: "no-login", detail: "no usable Claude Code login found on this cloud computer" };
    }
    const defaultDir = `${result.home.replace(/\/+$/, "")}/.claude`;
    return { ok: true, claudeConfigDir: result.loginDir.dir === defaultDir ? null : result.loginDir.dir };
  }

  // ---------------------------------------------------------------------------
  // 共享工作区
  // ---------------------------------------------------------------------------

  private async hostById(id: string): Promise<RemoteHostConfig | null> {
    return (await this.config()).hosts.find((host) => host.id === id) ?? null;
  }

  async listDirs(args: CloudListDirsArgs): Promise<CloudListDirsResult> {
    const host = await this.hostById(args.computerId);
    if (host === null) return { ok: false, failure: "missing", detail: `no cloud computer with id ${args.computerId}` };
    try {
      const listing = await listRemoteDirs(this.deps.exec, host.ssh, args.path);
      return { ok: true, path: listing.path, dirs: listing.entries, truncated: listing.truncated };
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
      if (error instanceof HelperCallError && error.code === "permission") return { ok: false, failure: "permission", detail: error.message };
      if (error instanceof HelperCallError && (error.code === "missing" || error.code === "invalid")) {
        return { ok: false, failure: "missing", detail: error.message };
      }
      return { ok: false, failure: "offline", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async addWorkspace(args: CloudAddWorkspaceArgs): Promise<CloudWorkspaceResult> {
    const host = await this.hostById(args.computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no cloud computer with id ${args.computerId}` };
    const config = await this.config();
    try {
      await addRemoteWorkspace(this.deps.exec, host.ssh, {
        dir: args.dir,
        name: args.name.trim(),
        claimedName: config.meName ?? this.deps.hostname,
        device: this.deps.hostname,
      });
    } catch (error) {
      return workspaceFailure(error);
    }
    this.deps.requestSidebarSync();
    return { ok: true };
  }

  async removeWorkspace(args: CloudRemoveWorkspaceArgs): Promise<CloudWorkspaceResult> {
    const config = await this.config();
    const host = config.hosts.find((candidate) => candidate.name === args.host || candidate.id === args.host);
    if (host === undefined) return { ok: false, failure: "not-found", detail: `no cloud computer named "${args.host}"` };
    try {
      await removeRemoteWorkspace(this.deps.exec, host.ssh, { dir: args.dir });
    } catch (error) {
      return workspaceFailure(error);
    }
    this.deps.requestSidebarSync();
    return { ok: true };
  }
}

function workspaceFailure(error: unknown): Extract<CloudWorkspaceResult, { ok: false }> {
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    const code = error.code;
    if (code === "duplicate" || code === "missing" || code === "invalid" || code === "not-found") {
      return { ok: false, failure: code, detail: error.message };
    }
  }
  return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}
