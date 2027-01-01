/**
 * 探测只看 claude 路径可不可执行，绝不运行它；登录目录只读「有没有非空令牌 / 到期时刻」，令牌不出互联电脑。
 * 候选全是明确过期的 expired 时发话直接失败、不照样起回合：没带登录目录的裸跑曾把一份凭据文件清空。
 * unknown 不挡（看不出 ≠ 没登录：登录可能在 macOS 钥匙串、环境变量或 apiKeyHelper 里）。
 */
import { AgentsSeenStore } from "./agents-seen.ts";
import { randomBytes } from "node:crypto";
import type {
  CloudAddNamedArgs,
  CloudAddWorkspaceArgs,
  CloudAdoptArgs,
  CloudAuthorizeKeyArgs,
  CloudAuthorizeKeyResult,
  CloudHostFingerprints,
  CloudInvite,
  CloudLineReport,
  CloudInviteCreateResult,
  CloudInviteWithdrawResult,
  CloudComputerDraft,
  CloudComputerUpdate,
  CloudListDirsArgs,
  CloudListDirsResult,
  CloudLoginDir,
  CloudLoginState,
  CloudNameResult,
  CloudPerson,
  CloudProbe,
  CloudProbeArgs,
  CloudRetention,
  CloudRetentionDays,
  CloudRemoveWorkspaceArgs,
  CloudAttachDirArgs,
  CloudAttachDirResult,
  CloudKeyRemoval,
  CloudMember,
  CloudRemovePersonArgs,
  CloudRemovePersonResult,
  CloudRelay,
  CloudRoute,
  CloudRouteSetResult,
  CloudSetMarkArgs,
  CloudSetMarkResult,
  CloudSetNameArgs,
  CloudSettings,
  CloudWorkspaceResult,
} from "../../shared/remote-setup.ts";
import { isCanonicalPublicKey, isInviteId, isPersonId, isPersonName, parseCloudInvites, parseCloudOs, parseCloudRoute, sameSshAddress } from "../../shared/remote-setup.ts";
import { parseCloudLines, type LineAddChoice, type LineEditFailure } from "../../shared/remote-line.ts";
import {
  parseRelayPublicKey,
  parseRelayTunnelReport,
  type RelayKeyResult,
  type RelayOpFailure,
  type RelayTunnelInstallResult,
  type RelayTunnelRemoveResult,
  type RelayTunnelStatusResult,
  type RelayTunnelTarget,
} from "../../shared/remote-relay.ts";
import { hostKeyFingerprint, hostKeyLine } from "./line-pins.ts";
import { AGENT_FIND, agentsFoundOf, RUNNER_LIST } from "./agent-find.ts";
import { claudeSignedInOf } from "../../shared/remote-cli-agents.ts";
import { signInsOf, withRosterNames } from "./sign-ins.ts";
import { freshInviteSecret } from "./invite-keys.ts";
import { findRemoteHost, mutateRemoteConfig, readRemoteConfigView, readWritableConfig, RemoteConfigDamaged, withRename, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import type { LineReportOutcome } from "./line-report.ts";
import { cloudUnreachableOf, createSystemSshExecutor, patientExecutor, type SshExecutor } from "./ssh-exec.ts";
import { parseMembers, RosterStore } from "./roster-cache.ts";
import { addRemoteWorkspace, attachRemoteDir, detachRemoteDir, listRemoteDirs, removeRemoteWorkspace } from "./workspaces.ts";
import { hasRefusedNameChar } from "../../shared/name-chars.ts";

export type LoginResolution =
  /** claudeConfigDir = null：用互联电脑上 claude 的默认登录（~/.claude），不设 CLAUDE_CONFIG_DIR */
  | { ok: true; claudeConfigDir: string | null }
  /** config-damaged：本机 remote.json 在却读不出来，这台又不在读得出来的那部分里：什么都没发 */
  | { ok: false; failure: "offline" | "no-login" | "config-damaged"; detail: string };

const LINE_REPORT_TIMEOUT_MS = 15_000;
const CONFIG_UNREADABLE = "remote.json can't be read; nothing was sent";
const PROBE_REFUSED: CloudProbe = { reachable: false, reason: "unknown", detail: CONFIG_UNREADABLE, configUnreadable: true };
const PATH_REFUSED = "the folder path carries a line break, control or text-direction character";

export interface CloudSetupDeps {
  configPath: string;
  exec?: SshExecutor;
  /** 只走家地址：给别的线路记的主机公钥只经它读。不传 = exec */
  homeExec?: SshExecutor;
  requestSidebarSync: () => void;
  /** 移除之前、关联还在 remote.json 里时等它：停止共享后还在等连上删的副本，连得上就先删掉。不传 = 不等 */
  beforeComputerRemoved?: (computerId: string) => Promise<void>;
  /** 共享到它的关联已随之从 remote.json 删掉。不传 = 没有上传服务（测试） */
  onComputerRemoved?: (computerId: string) => void;
  /** 改了名字：本机记着旧名字的东西（交接）据此改过来。不传 = 不管 */
  onComputerRenamed?: (computerId: string, from: string, to: string) => void;
  /** 本机据此删掉它下面的会话缓存。不传 = 不管 */
  onWorkspaceRemoved?: (computerId: string, dir: string) => void;
  now?: () => number;
  /** 不传 = 只在内存里（测试） */
  rosterPath?: string;
  /** 记在我名下（移除我时据此删钥）。不传 = 不报（测试不碰真的 ~/.ssh） */
  localKeys?: () => Promise<readonly string[]>;
  probeTtlMs?: number;
  /** 名册缓存已更新之后调 */
  onProbed?: (computerId: string, helperKnowsLines: boolean) => void;
  /** 这个应用自己那几份执行器的文件名：探测据此说执行器放没放过。不传或 null = 不知道，按版本认 */
  ownRunnerNames?: () => Promise<readonly string[] | null>;
  /** 每台上每种智能体最早看到的时刻存在哪（agents-seen.ts）。不传 = 只在内存里（测试） */
  agentsSeenPath?: string;
}

const PROBE_TTL_MS = 5 * 60_000;

function emptyConfig(): RemoteConfig {
  return { hosts: [], links: [] };
}

function newComputerId(): string {
  return `cloud-${randomBytes(6).toString("hex")}`;
}

function withMe(host: RemoteHostConfig, me: CloudPerson): RemoteHostConfig {
  const next: RemoteHostConfig = { ...host, me };
  delete next.meRename;
  return next;
}

/** 128 位随机数（不由主机名 / IP / 账号推出来） */
function newPersonId(): string {
  return randomBytes(16).toString("hex");
}

/** 过了 ssh 边界，再校验一遍 */
function parsePerson(raw: unknown): CloudPerson | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const name = Reflect.get(raw, "name");
  return isPersonId(id) && isPersonName(name) ? { id, name } : null;
}

/**
 * 旧助手只回 usable（两态）：usable=false 且带到期时刻 = 文件里有过期的令牌 → expired；
 * usable=false 不带到期时刻 = 没文件 / 读不了 / 清空过，看不出 → unknown
 */
function parseLoginState(item: object, expiresAt: number | null): CloudLoginState {
  const state = Reflect.get(item, "state");
  if (state === "usable" || state === "expired" || state === "unknown") return state;
  if (Reflect.get(item, "usable") === true) return "usable";
  return expiresAt === null ? "unknown" : "expired";
}

function parseLoginDirs(raw: unknown): CloudLoginDir[] {
  const dirs: CloudLoginDir[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== "object" || item === null) continue;
    const dir = Reflect.get(item, "dir");
    const rawExpires = Reflect.get(item, "expiresAt");
    if (typeof dir !== "string" || !dir.startsWith("/")) continue;
    const expiresAt = typeof rawExpires === "number" ? rawExpires : null;
    dirs.push({ dir, state: parseLoginState(item, expiresAt), expiresAt });
  }
  return dirs;
}

/** usable 优先，其次 unknown（看不出不挡），expired 不选；候选顺序是助手排好的推荐顺序 */
function autoLoginDir(dirs: CloudLoginDir[]): CloudLoginDir | null {
  return dirs.find((entry) => entry.state === "usable") ?? dirs.find((entry) => entry.state === "unknown") ?? null;
}

/** 上限给个宽松的 10^7，防离谱值；旧版助手没有这一项时回 null */
function parseRetentionDays(raw: unknown): CloudRetentionDays | null {
  if (raw === "default" || raw === "unknown") return raw;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 10_000_000 ? raw : null;
}

/** 自动又一个可用的都没有时，回落到家目录下 .claude（claude 不设 CLAUDE_CONFIG_DIR 时的默认位置） */
function retentionOf(rawDirs: unknown, used: CloudLoginDir | null, home: string): CloudRetention | undefined {
  const dir = used?.dir ?? `${home.replace(/\/+$/, "")}/.claude`;
  for (const item of Array.isArray(rawDirs) ? rawDirs : []) {
    if (typeof item !== "object" || item === null || Reflect.get(item, "dir") !== dir) continue;
    const days = parseRetentionDays(Reflect.get(item, "retention"));
    return days === null ? undefined : { dir, days };
  }
  return undefined;
}

/** 秒：macOS 没装命令行工具时的空壳可能卡在等安装上 */
const PYTHON3_CHECK_SECONDS = 5;

/**
 * 先用纯 shell 看家目录 / 系统 / python3 / claude，没有 python3 也能回话。
 * python3 的输出写临时文件而不是管道：空壳拉起的子进程被留下时，不会拖住命令替换和 ssh 通道
 */
const PREFLIGHT = [
  `printf 'home:%s\\n' "$HOME"`,
  `printf 'os:%s\\n' "$(uname -s 2>/dev/null)"`,
  `t=$(mktemp 2>/dev/null) || t="$HOME/.orbita-py3-check"; ` +
    `python3 -c 'print("orbita-py3-ok")' </dev/null >"$t" 2>/dev/null & p=$!; ` +
    `( sleep ${String(PYTHON3_CHECK_SECONDS)}; kill -9 $p ) </dev/null >/dev/null 2>&1 & w=$!; ` +
    `wait $p 2>/dev/null; s=$?; kill $w 2>/dev/null; ` +
    `if [ "$s" = 0 ] && [ "$(cat "$t" 2>/dev/null)" = orbita-py3-ok ]; then echo py3:yes; else echo py3:no; fi; rm -f "$t"`,
  `c=$(command -v claude 2>/dev/null); for p in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" "$c" /opt/homebrew/bin/claude /usr/local/bin/claude; do if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then echo "claude:$p"; break; fi; done; true`,
  AGENT_FIND,
  RUNNER_LIST,
].join("; ");

/**
 * 互联电脑上已经改了、本机这一笔记不下：remote.json 这会儿又坏了回 config-damaged，写不进（重试过仍被占着、盘满）回 invalid
 * （「它没能存下这个名字」），不把系统原话抛到界面上；remote.json 原样不动
 */
async function recordedLocally(write: () => Promise<CloudSettings>): Promise<CloudNameResult> {
  try {
    return { ok: true, settings: await write() };
  } catch (error) {
    const detail = `could not record it on this computer: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, failure: error instanceof RemoteConfigDamaged ? "config-damaged" : "invalid", detail };
  }
}

export class CloudSetupService {
  private readonly deps: Required<Omit<CloudSetupDeps, "exec" | "beforeComputerRemoved" | "onComputerRemoved" | "onComputerRenamed" | "onWorkspaceRemoved" | "rosterPath" | "localKeys" | "onProbed" | "agentsSeenPath">> & {
    exec: SshExecutor;
    onProbed: (computerId: string, helperKnowsLines: boolean) => void;
    beforeComputerRemoved: (computerId: string) => Promise<void>;
    onComputerRemoved: (computerId: string) => void;
    onComputerRenamed: (computerId: string, from: string, to: string) => void;
    onWorkspaceRemoved: (computerId: string, dir: string) => void;
    localKeys: () => Promise<readonly string[]>;
  };
  /** 键里含 ssh 与配置的登录目录：改了就作废 */
  private readonly probes = new Map<string, { at: number; key: string; result: CloudProbe }>();
  private readonly roster: RosterStore;
  private readonly agentsSeen: AgentsSeenStore;

  constructor(deps: CloudSetupDeps) {
    this.deps = {
      ...deps,
      exec: deps.exec ?? createSystemSshExecutor(),
      homeExec: deps.homeExec ?? deps.exec ?? createSystemSshExecutor(),
      beforeComputerRemoved: deps.beforeComputerRemoved ?? (() => Promise.resolve()),
      onComputerRemoved: deps.onComputerRemoved ?? (() => undefined),
      onComputerRenamed: deps.onComputerRenamed ?? (() => undefined),
      onWorkspaceRemoved: deps.onWorkspaceRemoved ?? (() => undefined),
      now: deps.now ?? (() => Date.now()),
      probeTtlMs: deps.probeTtlMs ?? PROBE_TTL_MS,
      localKeys: deps.localKeys ?? (() => Promise.resolve([])),
      onProbed: deps.onProbed ?? (() => undefined),
      ownRunnerNames: deps.ownRunnerNames ?? (() => Promise.resolve(null)),
    };
    this.roster = new RosterStore({ path: deps.rosterPath ?? null });
    this.agentsSeen = new AgentsSeenStore(deps.agentsSeenPath ?? null);
  }

  /** 只要「类型 本体」（注释不出本机），至多 8 把；读不了就不报 */
  private async keysArg(): Promise<{ keys?: string[] }> {
    let lines: readonly string[];
    try {
      lines = await this.deps.localKeys();
    } catch {
      return {};
    }
    const keys = [...new Set(lines.map((line) => line.split(" ").slice(0, 2).join(" ")).filter(isCanonicalPublicKey))].slice(0, 8);
    return keys.length === 0 ? {} : { keys };
  }

  /** 界面能叫到的每一次读 remote.json 都经这里（readRemoteConfigView）：读不出来不抛，回读得出来的那部分与 unreadable */
  private async read(): Promise<{ config: RemoteConfig; unreadable: boolean }> {
    const view = await readRemoteConfigView(this.deps.configPath);
    return { config: view.config ?? emptyConfig(), unreadable: view.unreadable };
  }

  private async config(): Promise<RemoteConfig> {
    return (await this.read()).config;
  }

  private async toSettings(config: RemoteConfig, unreadable = false): Promise<CloudSettings> {
    const rosters = await this.roster.all();
    return {
      ...(unreadable ? { configUnreadable: true as const } : {}),
      computers: config.hosts.map((host) => ({
        id: host.id,
        name: host.name,
        ssh: host.ssh,
        claudeConfigDir: host.claudeConfigDir,
        me: host.me,
        roster: rosters.get(host.id) ?? null,
      })),
    };
  }

  /** 每台本机记着的名册（团队那一层给还没连上过的旧互联电脑列成员） */
  async rosterPeople(): Promise<ReadonlyMap<string, readonly CloudMember[]>> {
    const rosters = await this.roster.all();
    return new Map([...rosters].map(([id, roster]) => [id, roster.people]));
  }

  async get(): Promise<CloudSettings> {
    const { config, unreadable } = await this.read();
    return this.toSettings(config, unreadable);
  }

  /** 加、改、删电脑没写成（remote.json 读不出来）：回读得出来的那部分，带 configUnreadable，界面说那一句 */
  private async refused(): Promise<CloudSettings> {
    return this.toSettings((await this.read()).config, true);
  }

  /** 设置页的加、改、删：remote.json 读不出来就什么都不写、不抛，回带 configUnreadable 的一份 */
  private async edited(change: (config: RemoteConfig) => RemoteConfig): Promise<CloudSettings> {
    try {
      return await this.mutate(change);
    } catch (error) {
      if (error instanceof RemoteConfigDamaged) return this.refused();
      throw error;
    }
  }

  /** 串行（共享上传写 links 也排在同一条写入链上）：两次快速点击、设置与共享之间不互相覆盖 */
  private async mutate(change: (config: RemoteConfig) => RemoteConfig): Promise<CloudSettings> {
    const next = await mutateRemoteConfig(this.deps.configPath, change);
    this.deps.requestSidebarSync();
    return this.toSettings(next);
  }

  add(draft: CloudComputerDraft): Promise<CloudSettings> {
    return this.edited((config) => {
      const name = draft.name.trim();
      if (config.hosts.some((host) => host.name === name)) throw new Error(`a linked computer named "${name}" already exists`);
      const host: RemoteHostConfig = { id: newComputerId(), name, ssh: draft.ssh, claudeConfigDir: draft.claudeConfigDir, claudePath: null, me: null };
      return withRename({ ...config, hosts: [...config.hosts, host] }, host.id, name);
    });
  }

  async update(update: CloudComputerUpdate): Promise<CloudSettings> {
    this.probes.delete(update.id);
    const renamed: { from: string; to: string }[] = [];
    const settings = await this.edited((config) => {
      const name = update.name.trim();
      const before = config.hosts.find((host) => host.id === update.id);
      if (before === undefined) throw new Error(`no linked computer with id ${update.id}`);
      if (config.hosts.some((host) => host.id !== update.id && host.name === name)) throw new Error(`a linked computer named "${name}" already exists`);
      renamed.length = 0;
      if (before.name !== name) renamed.push({ from: before.name, to: name });
      const next = withRename(config, update.id, name);
      return {
        ...next,
        // claudePath 不在契约里（手写配置才有）：编辑时原样保留
        hosts: next.hosts.map((host) => (host.id === update.id ? { ...host, ssh: update.ssh, claudeConfigDir: update.claudeConfigDir } : host)),
      };
    });
    for (const { from, to } of renamed) this.deps.onComputerRenamed(update.id, from, to);
    return settings;
  }

  /**
   * 互联电脑上的副本保持最后一次同步的样子（「停止共享」才删副本）。还在等连上删副本的关联先试着删一次，
   * 删不成（连不上）的连同记录一起丢掉、副本留在那台上：确认那一步的话里说了
   */
  async remove(id: string): Promise<CloudSettings> {
    if (!(await readWritableConfig(this.deps.configPath)).ok) return this.refused();
    await this.deps.beforeComputerRemoved(id).catch(() => undefined);
    this.probes.delete(id);
    await this.roster.remove(id, this.deps.now());
    await this.agentsSeen.forget(id);
    const settings = await this.edited((config) => ({
      hosts: config.hosts.filter((host) => host.id !== id),
      links: config.links.filter((link) => link.computerId !== id),
    }));
    if (settings.configUnreadable !== true) this.deps.onComputerRemoved(id);
    return settings;
  }

  private rememberMe(hostId: string, me: CloudPerson): Promise<CloudSettings> {
    this.probes.delete(hostId);
    return this.mutate((config) => ({
      ...config,
      // 这台的名字刚定下：跟着「我」的名字要改的那条（如果有）就此作废，跟不跟着由名字一样不一样决定
      hosts: config.hosts.map((host) => (host.id === hostId ? withMe(host, me) : host)),
    }));
  }

  /** 名册被清过时按同一个 id 重新登记。查重与写入由助手在互联电脑上一把锁里做完 */
  async setName(args: CloudSetNameArgs): Promise<CloudNameResult> {
    const read = await readWritableConfig(this.deps.configPath);
    if (!read.ok) return read;
    const host = read.config.hosts.find((each) => each.id === args.computerId);
    if (host === undefined) return { ok: false, failure: "not-found", detail: `no linked computer with id ${args.computerId}` };
    let identityId = host.me?.id ?? newPersonId();
    let person: CloudPerson | null;
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      const keys = await this.keysArg();
      const nameSet = (id: string): Promise<unknown> =>
        callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "name-set", args: { identityId: id, name: args.name.trim(), ...keys } });
      try {
        data = await nameSet(identityId);
      } catch (error) {
        // 本机记着的 id 被移除过（之后又被重新邀请）：换一个新身份重来
        if (!(error instanceof HelperCallError && error.code === "removed")) throw error;
        identityId = newPersonId();
        data = await nameSet(identityId);
      }
      person = parsePerson(data);
    } catch (error) {
      return nameFailure(error);
    }
    if (person === null || person.id !== identityId) return { ok: false, failure: "invalid", detail: "name-set returned an unexpected shape" };
    await this.roster.seen(host.id, parseMembers(Reflect.get(data as object, "people")), this.deps.now());
    return recordedLocally(() => this.rememberMe(host.id, person));
  }

  /** 不做核验：能 ssh 上来就是信任边界 */
  async adopt(args: CloudAdoptArgs): Promise<CloudNameResult> {
    const read = await readWritableConfig(this.deps.configPath);
    if (!read.ok) return read;
    const host = read.config.hosts.find((each) => each.id === args.computerId);
    if (host === undefined) return { ok: false, failure: "not-found", detail: `no linked computer with id ${args.computerId}` };
    let me: CloudPerson | null;
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "whoami", args: { identityId: args.personId, ...(await this.keysArg()) } });
      me = typeof data === "object" && data !== null ? parsePerson(Reflect.get(data, "me")) : null;
    } catch (error) {
      return nameFailure(error);
    }
    if (me === null || me.id !== args.personId) return { ok: false, failure: "not-found", detail: "that person is no longer on this linked computer" };
    await this.roster.seen(host.id, parseMembers(Reflect.get(data as object, "people")), this.deps.now());
    return recordedLocally(() => this.rememberMe(host.id, me));
  }

  /**
   * 显示名与已有的重了（起名的这几秒里另一处刚加了一台同名的）：加 -2、-3……而不是失败——互联电脑上的名字已经起好了，
   * 这时候失败会把那个身份 id 丢掉
   */
  async addNamed(args: CloudAddNamedArgs): Promise<CloudNameResult> {
    const ssh = args.draft.ssh;
    const read = await readWritableConfig(this.deps.configPath);
    if (!read.ok) return read;
    if (read.config.hosts.some((host) => sameSshAddress(host.ssh, ssh))) {
      return { ok: false, failure: "invalid", detail: `${ssh} is already added` };
    }
    let me: CloudPerson | null;
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, ssh);
      const keys = await this.keysArg();
      if ("name" in args.identity) {
        const identityId = newPersonId();
        data = await callHelper<unknown>(this.deps.exec, ssh, helperPath, { cmd: "name-set", args: { identityId, name: args.identity.name.trim(), ...keys } });
        const person = parsePerson(data);
        if (person === null || person.id !== identityId) return { ok: false, failure: "invalid", detail: "name-set returned an unexpected shape" };
        me = person;
      } else {
        const personId = args.identity.personId;
        data = await callHelper<unknown>(this.deps.exec, ssh, helperPath, { cmd: "whoami", args: { identityId: personId, ...keys } });
        me = typeof data === "object" && data !== null ? parsePerson(Reflect.get(data, "me")) : null;
        if (me === null || me.id !== personId) return { ok: false, failure: "not-found", detail: "that person is no longer on this linked computer" };
      }
    } catch (error) {
      return nameFailure(error);
    }
    const person = me;
    const id = newComputerId();
    const recorded = await recordedLocally(() => this.mutate((config) => {
      const taken = new Set(config.hosts.map((host) => host.name));
      const host: RemoteHostConfig = {
        id,
        name: uniqueName(args.draft.name.trim(), taken),
        ssh,
        claudeConfigDir: args.draft.claudeConfigDir,
        claudePath: null,
        me: person,
      };
      return { ...config, hosts: [...config.hosts, host] };
    }));
    if (!recorded.ok) return recorded;
    await this.roster.seen(id, parseMembers(Reflect.get(data as object, "people")), this.deps.now());
    return { ok: true, settings: await this.get() };
  }

  private async rosterChanged(hostId: string, people: CloudMember[]): Promise<CloudSettings> {
    const cached = this.probes.get(hostId);
    if (cached !== undefined && cached.result.reachable) this.probes.set(hostId, { ...cached, result: { ...cached.result, people } });
    await this.roster.seen(hostId, people, this.deps.now());
    return this.get();
  }

  /** 本机不另查我是不是管理员：以互联电脑上的名册为准 */
  async setMark(args: CloudSetMarkArgs): Promise<CloudSetMarkResult> {
    const host = await this.knownHost(args.computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${args.computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, {
        cmd: "mark-set",
        args: { identityId: host.me.id, personId: args.personId, mark: args.mark, value: args.value },
      });
    } catch (error) {
      return rosterFailure(error);
    }
    const raw: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "people") : null;
    if (!Array.isArray(raw)) return { ok: false, failure: "invalid", detail: "mark-set returned an unexpected shape" };
    const people = parseMembers(raw);
    return { ok: true, settings: await this.rosterChanged(host.id, people), people };
  }

  /** 名字去掉了就是成功；钥匙那一半照实带回（keys） */
  async removePerson(args: CloudRemovePersonArgs): Promise<CloudRemovePersonResult> {
    const host = await this.knownHost(args.computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${args.computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    if (args.personId === host.me.id) return { ok: false, failure: "self", detail: "you cannot remove yourself" };
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, {
        cmd: "person-remove",
        // 报上本机公钥：助手先把 authorized_keys 里有的记在我名下，我正在用的钥匙永远不删
        args: { identityId: host.me.id, personId: args.personId, ...(await this.keysArg()) },
      });
    } catch (error) {
      if (error instanceof HelperCallError && error.code === "self") return { ok: false, failure: "self", detail: error.message };
      return rosterFailure(error);
    }
    const raw: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "people") : null;
    const keys = parseKeyRemoval(typeof data === "object" && data !== null ? Reflect.get(data, "keys") : null);
    if (!Array.isArray(raw) || keys === null) return { ok: false, failure: "invalid", detail: "person-remove returned an unexpected shape" };
    const people = parseMembers(raw);
    return { ok: true, settings: await this.rosterChanged(host.id, people), people, keys };
  }

  /** 这次运行里最近一次探到的（不论多久以前、连没连上）；没探过是 null。智能体动手前看一眼用，不发 ssh */
  cachedProbe(id: string): CloudProbe | null {
    return this.probes.get(id)?.result ?? null;
  }

  /** 人手点的走 patientExecutor（人在等着看结论）；automatic 那一次 8 秒等连上、不重试，关着机的那台很快就说连不上 */
  async probe(args: CloudProbeArgs): Promise<CloudProbe> {
    const exec = args.automatic === true ? this.deps.exec : patientExecutor(this.deps.exec, this.deps.now);
    if ("draft" in args) {
      if (!(await readWritableConfig(this.deps.configPath)).ok) return PROBE_REFUSED;
      return (await this.probeTarget(exec, args.draft.ssh, args.draft.claudeConfigDir, null, null)).result;
    }
    const { config, unreadable } = await this.read();
    const host = config.hosts.find((candidate) => candidate.id === args.id);
    if (host === undefined) return unreadable ? PROBE_REFUSED : { reachable: false, reason: "unknown", detail: `no linked computer with id ${args.id}` };
    const probed = await this.probeTarget(exec, host.ssh, host.claudeConfigDir, host.claudePath, host.me?.id ?? null);
    const result = await this.withInstalledAt(host.id, probed.result);
    this.probes.set(host.id, { at: this.deps.now(), key: this.probeKey(host), result });
    if (probed.removed && host.me !== null) {
      const gone = host.me.id;
      await this.edited((config) => ({ ...config, hosts: config.hosts.map((h) => (h.id === host.id && h.me?.id === gone ? { ...h, me: null } : h)) }));
    }
    if (result.reachable && result.python3) await this.roster.seen(host.id, result.people, this.deps.now(), result.os, result.route, result.lines ?? null);
    if (result.reachable && result.me !== null && host.me !== null && result.me.id === host.me.id && result.me.name !== host.me.name) {
      const fresh = result.me;
      await this.edited((config) => ({ ...config, hosts: config.hosts.map((h) => (h.id === host.id && h.me?.id === fresh.id ? { ...h, me: fresh } : h)) }));
    }
    if (result.reachable && result.python3) this.deps.onProbed(host.id, result.lines !== undefined);
    return result;
  }

  private async withInstalledAt(computerId: string, result: CloudProbe): Promise<CloudProbe> {
    if (!result.reachable || result.agents === undefined) return result;
    const agents = { ...result.agents };
    const installedAt = await this.agentsSeen.seen(computerId, agents, result.claudePath).catch(() => agents.installedAt ?? {});
    if (Object.keys(installedAt).length === 0) delete agents.installedAt;
    else agents.installedAt = installedAt;
    return { ...result, agents };
  }

  private probeKey(host: RemoteHostConfig): string {
    return `${host.ssh}\n${host.claudeConfigDir ?? ""}`;
  }

  private async probeTarget(
    exec: SshExecutor,
    ssh: string,
    claudeConfigDir: string | null,
    claudePath: string | null,
    identityId: string | null,
  ): Promise<{ result: CloudProbe; removed: boolean }> {
    const only = (result: CloudProbe): { result: CloudProbe; removed: boolean } => ({ result, removed: false });
    const pre = await exec({ target: ssh, command: PREFLIGHT, timeoutMs: 20_000 });
    if (pre.timedOut || pre.spawnError !== null || pre.code === 255 || pre.code === null) {
      return only({ reachable: false, reason: cloudUnreachableOf(pre), detail: (pre.spawnError ?? pre.stderr).trim().slice(0, 300) || `exit ${String(pre.code)}` });
    }
    const preLines = pre.stdout.split("\n");
    const field = (prefix: string): string | null => {
      const line = preLines.find((candidate) => candidate.startsWith(prefix));
      return line === undefined ? null : line.slice(prefix.length).trim();
    };
    const home = field("home:") ?? "";
    const python3 = field("py3:") === "yes";
    const agents = agentsFoundOf(preLines, await this.deps.ownRunnerNames().catch(() => null), claudePath);
    if (!python3) {
      // 没有 python3：Orbita 的助手跑不了，名册与登录目录都查不出；连通性本身是好的
      const os = field("os:") === "Darwin" ? "macos" : "unknown";
      return only({ reachable: true, me: null, people: [], home, claudePath: field("claude:"), python3: false, os, loginDirs: [], loginDir: null, agents });
    }
    let data: unknown;
    try {
      const helperPath = await ensureHelper(exec, ssh);
      data = await callHelper<unknown>(exec, ssh, helperPath, {
        cmd: "probe",
        args: {
          ...(identityId === null ? {} : { identityId, ...(await this.keysArg()) }),
          claudeConfigDir: claudeConfigDir ?? "",
          claudePath: claudePath ?? "",
        },
      });
    } catch (error) {
      if (error instanceof HelperTransportError) return only({ reachable: false, reason: error.unreachable, detail: error.detail });
      return only({ reachable: false, reason: "unknown", detail: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    }
    if (typeof data !== "object" || data === null) return only({ reachable: false, reason: "unknown", detail: "probe returned no object" });
    const loginDirs = parseLoginDirs(Reflect.get(data, "loginDirs"));
    const helperHome = Reflect.get(data, "home");
    const helperClaude = Reflect.get(data, "claudePath");
    const loginDir =
      claudeConfigDir !== null
        ? (loginDirs.find((entry) => entry.dir === claudeConfigDir) ?? { dir: claudeConfigDir, state: "unknown", expiresAt: null })
        : autoLoginDir(loginDirs);
    const me = parsePerson(Reflect.get(data, "me"));
    const probedHome = typeof helperHome === "string" && helperHome !== "" ? helperHome : home;
    const retention = retentionOf(Reflect.get(data, "loginDirs"), loginDir, probedHome);
    const rawRoute: unknown = Reflect.get(data, "route");
    const route = "route" in data ? (rawRoute === null ? null : parseCloudRoute(rawRoute)) : undefined;
    const invites = parseCloudInvites(Reflect.get(data, "invites")) ?? undefined;
    const lines = "lines" in data ? (parseCloudLines(Reflect.get(data, "lines")) ?? []) : undefined;
    const people = parseMembers(Reflect.get(data, "people"));
    const result: CloudProbe = {
      reachable: true,
      me: me !== null && me.id === identityId ? me : null,
      people,
      home: probedHome,
      claudePath: typeof helperClaude === "string" ? helperClaude : field("claude:"),
      python3: true,
      os: parseCloudOs(Reflect.get(data, "os")),
      loginDirs,
      loginDir,
      agents,
      ...(retention === undefined ? {} : { retention }),
      ...(route === undefined ? {} : { route }),
      ...(lines === undefined ? {} : { lines }),
      ...(invites === undefined ? {} : { invites }),
    };
    const signIns = withRosterNames(signInsOf(Reflect.get(data, "agentSignIns"), loginDir, Reflect.get(data, "loginDirs"), claudeSignedInOf(result)), people);
    if (signIns !== undefined) result.signIns = signIns;
    return { result, removed: identityId !== null && Reflect.get(data, "removed") === true };
  }

  /** 还新鲜、连上过的探测直接用，不然现探一次（不写名册、不改名字：只为读出那边的情形） */
  private async freshProbe(host: RemoteHostConfig): Promise<CloudProbe> {
    const cached = this.probes.get(host.id);
    if (cached !== undefined && cached.key === this.probeKey(host) && this.deps.now() - cached.at < this.deps.probeTtlMs && cached.result.reachable) {
      return cached.result;
    }
    const result = (await this.probeTarget(this.deps.exec, host.ssh, host.claudeConfigDir, host.claudePath, host.me?.id ?? null)).result;
    this.probes.set(host.id, { at: this.deps.now(), key: this.probeKey(host), result });
    return result;
  }

  /** 按名字（RemoteWorkspace.host，改名前的旧名也认）找这台；没有这台是 null */
  async probeByName(name: string): Promise<CloudProbe | null> {
    const host = findRemoteHost(await this.config(), name);
    return host === undefined ? null : this.freshProbe(host);
  }

  /** 互联电脑默认目录（家目录下 .claude）回 null：不设 CLAUDE_CONFIG_DIR，设了会改变 .claude.json 的位置。 */
  async resolveLoginDir(host: RemoteHostConfig): Promise<LoginResolution> {
    if (host.claudeConfigDir !== null) return { ok: true, claudeConfigDir: host.claudeConfigDir };
    const { config, unreadable } = await this.read();
    if (unreadable && !config.hosts.some((known) => known.id === host.id)) return { ok: false, failure: "config-damaged", detail: CONFIG_UNREADABLE };
    const result = await this.freshProbe(host);
    if (!result.reachable) return { ok: false, failure: "offline", detail: `${result.reason}: ${result.detail}` };
    // 只有「候选都明确过期」才拒；一个候选都没有 = 看不出，用 claude 的默认登录照样起回合
    if (result.loginDir === null) {
      if (result.loginDirs.length === 0) return { ok: true, claudeConfigDir: null };
      return { ok: false, failure: "no-login", detail: "the Claude Code login on this linked computer has expired" };
    }
    const defaultDir = `${result.home.replace(/\/+$/, "")}/.claude`;
    return { ok: true, claudeConfigDir: result.loginDir.dir === defaultDir ? null : result.loginDir.dir };
  }

  /** 地址由助手拼 */
  async setRoute(computerId: string, choice: { kind: "direct" | "tailscale"; address: string } | { kind: "relay"; relay: CloudRelay }): Promise<CloudRouteSetResult> {
    const host = await this.hostById(computerId);
    if (host === "unreadable") return { ok: false, failure: "config-damaged", detail: CONFIG_UNREADABLE };
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "route-set", args: { identityId: host.me.id, route: choice } });
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
      if (error instanceof HelperCallError && error.code === "not-manager") return { ok: false, failure: "not-manager", detail: error.message };
      if (error instanceof HelperCallError && error.code === "no-identity") return { ok: false, failure: "no-name", detail: error.message };
      return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
    }
    const route = parseCloudRoute(typeof data === "object" && data !== null ? Reflect.get(data, "route") : null);
    if (route === null || route.kind !== choice.kind) return { ok: false, failure: "invalid", detail: "route-set returned an unexpected shape" };
    await this.routeChanged(host.id, route);
    return { ok: true, settings: await this.get(), route };
  }

  /** 中转站那一条要调用方先经 relayCheck 对上主机密钥 */
  async lineAdd(computerId: string, choice: LineAddChoice): Promise<{ ok: true; lines: CloudRoute[] } | { ok: false; failure: LineEditFailure; detail: string }> {
    return this.lineEdit(computerId, "line-add", { line: choice });
  }

  async lineReport(computerId: string, line: CloudLineReport): Promise<LineReportOutcome> {
    const host = await this.knownHost(computerId);
    if (host === null || host.me === null) return "no-name";
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "line-report", args: { identityId: host.me.id, line } }, LINE_REPORT_TIMEOUT_MS);
      return "sent";
    } catch (error) {
      return error instanceof HelperCallError && error.code === "unknown-command" ? "unsupported" : "failed";
    }
  }

  async lineRemove(computerId: string, address: string): Promise<{ ok: true; lines: CloudRoute[] } | { ok: false; failure: LineEditFailure; detail: string }> {
    return this.lineEdit(computerId, "line-remove", { address });
  }

  private async lineEdit(
    computerId: string,
    cmd: "line-add" | "line-remove",
    args: Record<string, unknown>,
  ): Promise<{ ok: true; lines: CloudRoute[] } | { ok: false; failure: LineEditFailure; detail: string }> {
    const host = await this.hostById(computerId);
    if (host === "unreadable") return { ok: false, failure: "config-damaged", detail: CONFIG_UNREADABLE };
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd, args: { identityId: host.me.id, ...args } });
    } catch (error) {
      return lineFailure(error);
    }
    const lines = parseCloudLines(typeof data === "object" && data !== null ? Reflect.get(data, "lines") : null);
    if (lines === null || lines.length === 0) return { ok: false, failure: "invalid", detail: `${cmd} returned an unexpected shape` };
    const first = lines[0];
    const cached = this.probes.get(host.id);
    if (cached !== undefined && cached.result.reachable && first !== undefined) this.probes.set(host.id, { ...cached, result: { ...cached.result, route: first, lines } });
    await this.roster.linesChanged(host.id, lines, this.deps.now());
    return { ok: true, lines };
  }

  /** 读不到回空 */
  async hostKeyLines(computerId: string): Promise<string[]> {
    const host = await this.knownHost(computerId);
    if (host === null) return [];
    try {
      const helperPath = await ensureHelper(this.deps.homeExec, host.ssh);
      const data = await callHelper<unknown>(this.deps.homeExec, host.ssh, helperPath, { cmd: "host-keys", args: {} });
      const keys: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "keys") : null;
      const out: string[] = [];
      for (const item of Array.isArray(keys) ? keys : []) {
        if (typeof item !== "object" || item === null) continue;
        const line = hostKeyLine(Reflect.get(item, "key"));
        if (line !== null && hostKeyFingerprint(line) === Reflect.get(item, "fingerprint") && !out.includes(line)) out.push(line);
      }
      return out;
    } catch {
      return [];
    }
  }

  private async routeChanged(hostId: string, route: CloudRoute): Promise<void> {
    const cached = this.probes.get(hostId);
    if (cached !== undefined && cached.result.reachable) this.probes.set(hostId, { ...cached, result: { ...cached.result, route } });
    await this.roster.routeChanged(hostId, route, this.deps.now());
  }

  async computerOf(computerId: string): Promise<{ name: string; ssh: string } | null> {
    const host = await this.knownHost(computerId);
    return host === null ? null : { name: host.name, ssh: host.ssh };
  }

  async authorizeKey(args: CloudAuthorizeKeyArgs): Promise<CloudAuthorizeKeyResult> {
    if (!isCanonicalPublicKey(args.key)) return { ok: false, failure: "invalid", detail: "not a single canonical public key line" };
    const host = await this.knownHost(args.computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${args.computerId}` };
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "authorize-key", args: { key: args.key } });
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
      return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
    }
    const added = typeof data === "object" && data !== null ? Reflect.get(data, "added") : undefined;
    if (typeof added !== "boolean") return { ok: false, failure: "invalid", detail: "authorize-key returned an unexpected shape" };
    return { ok: true, added };
  }

  /**
   * 秘密在这里现生成，只把公钥交给助手；助手回了到期时刻才编得出码。秘密只在这一次调用的内存里、只随回给界面的码走，不落盘。
   * 那边的助手不认 invite-create（unknown-command）：unsupported，界面照旧给不带码的邀请
   */
  async inviteCreate(computerId: string): Promise<CloudInviteCreateResult> {
    const host = await this.knownHost(computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    const fresh = freshInviteSecret();
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "invite-create", args: { identityId: host.me.id, key: fresh.publicLine } });
    } catch (error) {
      return inviteFailure(error);
    }
    const raw: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "invite") : null;
    const invites = parseCloudInvites(typeof data === "object" && data !== null ? Reflect.get(data, "invites") : null);
    const id: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "id") : null;
    const expiresAt: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "expiresAt") : null;
    if (!isInviteId(id) || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || invites === null) {
      return { ok: false, failure: "invalid", detail: "invite-create returned an unexpected shape" };
    }
    this.invitesChanged(host.id, invites);
    return { ok: true, code: fresh.codeFor(expiresAt), invite: { id, expiresAt }, invites };
  }

  async inviteWithdraw(computerId: string, inviteId: string): Promise<CloudInviteWithdrawResult> {
    const host = await this.knownHost(computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "invite-withdraw", args: { identityId: host.me.id, inviteId } });
    } catch (error) {
      return inviteFailure(error);
    }
    const invites = parseCloudInvites(typeof data === "object" && data !== null ? Reflect.get(data, "invites") : null);
    if (invites === null) return { ok: false, failure: "invalid", detail: "invite-withdraw returned an unexpected shape" };
    this.invitesChanged(host.id, invites);
    return { ok: true, invites };
  }

  private invitesChanged(hostId: string, invites: CloudInvite[]): void {
    const cached = this.probes.get(hostId);
    if (cached !== undefined && cached.result.reachable) this.probes.set(hostId, { ...cached, result: { ...cached.result, invites } });
  }

  /** 读不到回空数组，邀请消息里就不写 */
  async hostFingerprints(computerId: string): Promise<CloudHostFingerprints> {
    const host = await this.knownHost(computerId);
    if (host === null) return [];
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      const data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "host-keys", args: {} });
      const keys: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "keys") : null;
      const out: CloudHostFingerprints = [];
      for (const item of Array.isArray(keys) ? keys : []) {
        if (typeof item !== "object" || item === null) continue;
        const type: unknown = Reflect.get(item, "type");
        const fingerprint: unknown = Reflect.get(item, "fingerprint");
        if (typeof type === "string" && /^[a-z0-9@.-]{1,64}$/.test(type) && typeof fingerprint === "string" && /^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) {
          out.push({ type, fingerprint });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async relayKey(computerId: string): Promise<RelayKeyResult> {
    const called = await this.relayCall(computerId, "relay-key", {}, RELAY_CALL_TIMEOUT_MS);
    if (!called.ok) return called.failure === "conflict" ? { ok: false, failure: "conflict", detail: called.detail } : relayFailureOf(called);
    const publicKey = parseRelayPublicKey(Reflect.get(called.data, "publicKey"));
    const created: unknown = Reflect.get(called.data, "created");
    if (publicKey === null || typeof created !== "boolean") return { ok: false, failure: "invalid", detail: "relay-key returned an unexpected shape" };
    return { ok: true, publicKey, created };
  }

  /** 不问密码登录：RouteService.tunnelInstall 先问过 */
  async relayTunnelInstall(computerId: string, target: RelayTunnelTarget): Promise<RelayTunnelInstallResult> {
    const called = await this.relayCall(computerId, "relay-tunnel-install", { relay: target.relay, relaySshPort: target.relaySshPort, sshdPort: target.sshdPort }, RELAY_INSTALL_TIMEOUT_MS);
    if (!called.ok) return called.failure === "no-key" ? { ok: false, failure: "no-key", detail: called.detail } : relayFailureOf(called);
    const tunnel = parseRelayTunnelReport(Reflect.get(called.data, "tunnel"));
    const changed: unknown = Reflect.get(called.data, "changed");
    if (tunnel === null || tunnel.state === "absent" || typeof changed !== "boolean") return { ok: false, failure: "invalid", detail: "relay-tunnel-install returned an unexpected shape" };
    return { ok: true, changed, tunnel };
  }

  /** 在互联电脑上不认证地问一次本机的 sshd：经中转站进来的连接就是从本机进的 */
  async relayLoopbackAuth(computerId: string, sshdPort: number): Promise<{ ok: true; exit: number; stderr: string } | { ok: false; detail: string }> {
    const called = await this.relayCall(computerId, "relay-auth", { sshdPort }, RELAY_CALL_TIMEOUT_MS);
    if (!called.ok) return { ok: false, detail: `${called.failure}: ${called.detail}` };
    const exit: unknown = Reflect.get(called.data, "exit");
    const stderr: unknown = Reflect.get(called.data, "stderr");
    if (typeof exit !== "number" || typeof stderr !== "string") return { ok: false, detail: "relay-auth returned an unexpected shape" };
    return { ok: true, exit, stderr };
  }

  async relayTunnelStatus(computerId: string): Promise<RelayTunnelStatusResult> {
    const called = await this.relayCall(computerId, "relay-tunnel-status", {}, RELAY_CALL_TIMEOUT_MS);
    if (!called.ok) return relayFailureOf(called);
    const tunnel = parseRelayTunnelReport(Reflect.get(called.data, "tunnel"));
    return tunnel === null ? { ok: false, failure: "invalid", detail: "relay-tunnel-status returned an unexpected shape" } : { ok: true, tunnel };
  }

  async relayTunnelRemove(computerId: string, relay?: { host: string; port: number }): Promise<RelayTunnelRemoveResult> {
    const called = await this.relayCall(computerId, "relay-tunnel-remove", relay === undefined ? {} : { relay: { host: relay.host, port: relay.port } }, RELAY_CALL_TIMEOUT_MS);
    if (!called.ok) return relayFailureOf(called);
    const tunnel = parseRelayTunnelReport(Reflect.get(called.data, "tunnel"));
    const removed: unknown = Reflect.get(called.data, "removed");
    if (tunnel === null || typeof removed !== "boolean") return { ok: false, failure: "invalid", detail: "relay-tunnel-remove returned an unexpected shape" };
    return { ok: true, removed, tunnel };
  }

  private async relayCall(
    computerId: string,
    cmd: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ ok: true; data: object } | { ok: false; failure: RelayOpFailure | "conflict" | "no-key"; detail: string }> {
    const host = await this.knownHost(computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    let data: unknown;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd, args: { identityId: host.me.id, ...args } }, timeoutMs);
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
      if (error instanceof HelperCallError) {
        const code = error.code;
        if (code === "unknown-command") return { ok: false, failure: "unavailable", detail: error.message };
        if (code === "no-identity") return { ok: false, failure: "no-name", detail: error.message };
        if (code === "not-manager" || code === "invalid" || code === "failed" || code === "conflict" || code === "no-key") return { ok: false, failure: code, detail: error.message };
      }
      return { ok: false, failure: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    if (typeof data !== "object" || data === null) return { ok: false, failure: "invalid", detail: `${cmd} returned an unexpected shape` };
    return { ok: true, data };
  }

  /** remote.json 读不出来、这台又不在读得出来的那部分里：unreadable，不说成「没有这台」 */
  private async hostById(id: string): Promise<RemoteHostConfig | null | "unreadable"> {
    const { config, unreadable } = await this.read();
    return config.hosts.find((host) => host.id === id) ?? (unreadable ? "unreadable" : null);
  }

  private async knownHost(id: string): Promise<RemoteHostConfig | null> {
    const host = await this.hostById(id);
    return host === "unreadable" ? null : host;
  }

  async listDirs(args: CloudListDirsArgs): Promise<CloudListDirsResult> {
    const host = await this.knownHost(args.computerId);
    if (host === null) return { ok: false, failure: "missing", detail: `no linked computer with id ${args.computerId}` };
    try {
      const listing = await listRemoteDirs(this.deps.exec, host.ssh, args.path, args.purpose ?? "attach");
      return { ok: true, path: listing.path, dirs: listing.entries, truncated: listing.truncated, ...(listing.home === null ? {} : { home: listing.home }) };
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
      if (error instanceof HelperCallError && (error.code === "permission" || error.code === "outside-home")) return { ok: false, failure: error.code, detail: error.message };
      if (error instanceof HelperCallError && (error.code === "missing" || error.code === "invalid")) {
        return { ok: false, failure: "missing", detail: error.message };
      }
      return { ok: false, failure: "offline", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async addWorkspace(args: CloudAddWorkspaceArgs): Promise<CloudWorkspaceResult> {
    if (hasRefusedNameChar(args.dir)) return { ok: false, failure: "invalid", detail: PATH_REFUSED };
    const host = await this.knownHost(args.computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${args.computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    try {
      await addRemoteWorkspace(this.deps.exec, host.ssh, { dir: args.dir, name: args.name.trim(), identityId: host.me.id, create: args.create === true });
    } catch (error) {
      return workspaceFailure(error);
    }
    this.deps.requestSidebarSync();
    return { ok: true };
  }

  async removeWorkspace(args: CloudRemoveWorkspaceArgs): Promise<CloudWorkspaceResult> {
    const config = await this.config();
    const host = findRemoteHost(config, args.host);
    if (host === undefined) return { ok: false, failure: "not-found", detail: `no linked computer named "${args.host}"` };
    try {
      await removeRemoteWorkspace(this.deps.exec, host.ssh, { dir: args.dir });
    } catch (error) {
      return workspaceFailure(error);
    }
    this.deps.onWorkspaceRemoved(host.id, args.dir);
    this.deps.requestSidebarSync();
    return { ok: true };
  }

  async attachDir(args: CloudAttachDirArgs): Promise<CloudAttachDirResult> {
    if (hasRefusedNameChar(args.dir)) return { ok: false, failure: "invalid", detail: PATH_REFUSED };
    const config = await this.config();
    const host = findRemoteHost(config, args.host);
    if (host === undefined) return { ok: false, failure: "not-found", detail: `no linked computer named "${args.host}"` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    try {
      await attachRemoteDir(this.deps.exec, host.ssh, { workspaceId: args.workspaceId, dir: args.dir, identityId: host.me.id });
    } catch (error) {
      return attachFailure(error);
    }
    this.deps.requestSidebarSync();
    return { ok: true };
  }

  async detachDir(args: CloudAttachDirArgs): Promise<CloudAttachDirResult> {
    const config = await this.config();
    const host = findRemoteHost(config, args.host);
    if (host === undefined) return { ok: false, failure: "not-found", detail: `no linked computer named "${args.host}"` };
    try {
      await detachRemoteDir(this.deps.exec, host.ssh, { workspaceId: args.workspaceId, dir: args.dir });
    } catch (error) {
      return attachFailure(error);
    }
    this.deps.requestSidebarSync();
    return { ok: true };
  }
}

/** unknown-command = 这一端的助手不认识附加文件夹 */
export function attachFailure(error: unknown): Extract<CloudAttachDirResult, { ok: false }> {
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    const code = error.code;
    if (code === "no-identity") return { ok: false, failure: "no-name", detail: error.message };
    if (code === "unknown-command") return { ok: false, failure: "unavailable", detail: error.message };
    if (
      code === "main-folder" ||
      code === "duplicate" ||
      code === "missing" ||
      code === "not-directory" ||
      code === "unreadable" ||
      code === "invalid" ||
      code === "not-found"
    ) {
      return { ok: false, failure: code, detail: error.message };
    }
  }
  return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}

function rosterFailure(error: unknown): { ok: false; failure: "last-manager" | "not-found" | "no-name" | "not-manager" | "offline" | "invalid"; detail: string } {
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    if (error.code === "last-manager" || error.code === "not-found" || error.code === "not-manager") return { ok: false, failure: error.code, detail: error.message };
    if (error.code === "no-identity") return { ok: false, failure: "no-name", detail: error.message };
  }
  return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}

/** 过了 ssh 边界，再校验一遍 */
function parseKeyRemoval(raw: unknown): CloudKeyRemoval | null {
  if (typeof raw !== "object" || raw === null) return null;
  const state: unknown = Reflect.get(raw, "state");
  if (state === "none-recorded" || state === "none-found") return { state };
  if (state === "deleted" || state === "shared") {
    const count: unknown = Reflect.get(raw, "count");
    const least = state === "deleted" ? 1 : 0;
    return typeof count === "number" && Number.isSafeInteger(count) && count >= least ? { state, count } : null;
  }
  if (state === "failed") {
    const detail: unknown = Reflect.get(raw, "detail");
    return { state, detail: typeof detail === "string" ? detail.slice(0, 300) : "" };
  }
  return null;
}

/** 截到 40 个字符以内，同 renderer 的 defaultComputerName */
function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${String(n)}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const RELAY_CALL_TIMEOUT_MS = 45_000;
/** 助手那边等服务稳住最多 12 秒，加上几次 systemctl */
const RELAY_INSTALL_TIMEOUT_MS = 90_000;

function relayFailureOf(called: { failure: RelayOpFailure | "conflict" | "no-key"; detail: string }): { ok: false; failure: RelayOpFailure; detail: string } {
  const failure = called.failure;
  return { ok: false, failure: failure === "conflict" || failure === "no-key" ? "failed" : failure, detail: called.detail };
}

function lineFailure(error: unknown): { ok: false; failure: LineEditFailure; detail: string } {
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    if (error.code === "unknown-command") return { ok: false, failure: "unsupported", detail: error.message };
    if (error.code === "no-identity") return { ok: false, failure: "no-name", detail: error.message };
    const code = error.code;
    if (code === "not-manager" || code === "duplicate" || code === "last-line" || code === "no-line" || code === "too-many" || code === "invalid") {
      return { ok: false, failure: code, detail: error.message };
    }
  }
  return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}

function inviteFailure(error: unknown): { ok: false; failure: "unsupported" | "offline" | "not-allowed" | "no-name" | "not-found" | "invalid"; detail: string } {
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    if (error.code === "unknown-command") return { ok: false, failure: "unsupported", detail: error.message };
    if (error.code === "not-allowed") return { ok: false, failure: "not-allowed", detail: error.message };
    if (error.code === "no-identity") return { ok: false, failure: "no-name", detail: error.message };
  }
  return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}

function nameFailure(error: unknown): Extract<CloudNameResult, { ok: false }> {
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError && error.code === "name-taken") return { ok: false, failure: "taken", detail: error.message };
  return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}

function workspaceFailure(error: unknown): Extract<CloudWorkspaceResult, { ok: false }> {
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    if (error.code === "no-identity") return { ok: false, failure: "no-name", detail: error.message };
    const code = error.code;
    if (code === "duplicate" || code === "missing" || code === "invalid" || code === "not-found" || code === "outside-home" || code === "exists" || code === "permission") {
      return { ok: false, failure: code, detail: error.message };
    }
    if (code === "unknown-command") return { ok: false, failure: "unavailable", detail: error.message };
  }
  return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}
