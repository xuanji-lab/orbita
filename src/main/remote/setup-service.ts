/**
 * 云电脑设置与共享工作区登记的主进程实现（契约在 shared/remote-setup.ts）：
 * - 云电脑配置的增删改：读改写 `<configDir>/remote.json`（原子写，写操作串行），改完立刻
 *   触发一次侧栏快照同步；
 * - 我在每台云电脑上的身份（2026-12-18）：起名 / 改名（助手 name-set 在云电脑的名册里查重并写入，成功后
 *   本机记下 id 与名字）、认领名册里已有的一条（「这是我」，助手 whoami 核对它还在）。身份按云电脑各算各的；
 *   连不上时本机记着的不动；
 * - 探测（测试连接）：连不连得上（细分原因码）、名册里的我与全体、家目录、claude 在不在（只看路径可执行，绝不运行）、
 *   python3、Claude Code 登录目录候选（只读「有没有非空令牌 / 到期时刻」，令牌不出云电脑）；
 * - 登录目录的自动选择：配置里 claudeConfigDir 为 null 时，发话用探测选出的 loginDir（按主机缓存
 *   5 分钟，不每次发话都探测）。usable 优先、其次 unknown（看不出 ≠ 没登录：登录可能在 macOS 钥匙串、
 *   环境变量或 apiKeyHelper 里，2026-12-20）；候选全是明确过期的 expired 时发话直接失败，不照样起回合——
 *   没带登录目录的裸跑曾把一份凭据文件清空（2026-12-05）。真没登录时回合会以认证失败结束，界面照 turnFailure auth 提示；
 * - 共享工作区：列目录（起点 = 家目录）、登记、移除（只删名单条目）；
 * - 邀请同事（2026-12-21）：把同事的公钥经已有的连接追加到这个账号的 authorized_keys（助手 authorize-key，
 *   主进程与助手各校验一遍）；读云电脑自己的主机密钥指纹放进邀请消息（助手 host-keys，不做未认证的扫描）。
 */
import { randomBytes } from "node:crypto";
import type {
  CloudAddWorkspaceArgs,
  CloudAdoptArgs,
  CloudAuthorizeKeyArgs,
  CloudAuthorizeKeyResult,
  CloudHostFingerprints,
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
  CloudSetNameArgs,
  CloudSettings,
  CloudWorkspaceResult,
} from "../../shared/remote-setup.ts";
import { isCanonicalPublicKey, isPersonId, isPersonName } from "../../shared/remote-setup.ts";
import { loadRemoteConfig, mutateRemoteConfig, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { cloudUnreachableOf, createSystemSshExecutor, patientExecutor, type SshExecutor } from "./ssh-exec.ts";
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
  /**
   * 一台云电脑从配置里移除了（共享到它的关联已随之从 remote.json 删掉）：上传服务据此停掉这些关联的定时器与在途状态。
   * 不传 = 没有上传服务（测试）
   */
  onComputerRemoved?: (computerId: string) => void;
  /** 一个共享工作区从这台云电脑上移除了（本机据此删掉它下面的会话缓存）。不传 = 不管 */
  onWorkspaceRemoved?: (computerId: string, dir: string) => void;
  now?: () => number;
  /** 探测结果缓存多久（发话选登录目录用），默认 5 分钟 */
  probeTtlMs?: number;
}

const PROBE_TTL_MS = 5 * 60_000;

function emptyConfig(): RemoteConfig {
  return { hosts: [], links: [] };
}

function newComputerId(): string {
  return `cloud-${randomBytes(6).toString("hex")}`;
}

/** 新身份的 id：128 位随机数（不由主机名 / IP / 账号推出来） */
function newPersonId(): string {
  return randomBytes(16).toString("hex");
}

/** 助手回的一个人（过了 ssh 边界，再校验一遍） */
function parsePerson(raw: unknown): CloudPerson | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const name = Reflect.get(raw, "name");
  return isPersonId(id) && isPersonName(name) ? { id, name } : null;
}

function parsePeople(raw: unknown): CloudPerson[] {
  const people: CloudPerson[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const person = parsePerson(item);
    if (person !== null) people.push(person);
  }
  return people;
}

/**
 * 助手回的一个登录目录的状态。新助手回 state（三态）；旧助手只回 usable（两态）：usable=true 照旧可用；
 * usable=false 且带到期时刻 = 文件里有过期的令牌（旧助手只在 claudeAiOauth 里读到到期时刻时才回它）→ expired；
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

/** 自动选登录目录：usable 优先，其次 unknown（看不出不挡），expired 不选；候选顺序是助手排好的推荐顺序 */
function autoLoginDir(dirs: CloudLoginDir[]): CloudLoginDir | null {
  return dirs.find((entry) => entry.state === "usable") ?? dirs.find((entry) => entry.state === "unknown") ?? null;
}

/** 助手回的保留天数：正整数（上限给个宽松的 10^7，防离谱值）、"default"、"unknown"；别的（旧版助手没有这一项）回 null */
function parseRetentionDays(raw: unknown): CloudRetentionDays | null {
  if (raw === "default" || raw === "unknown") return raw;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 10_000_000 ? raw : null;
}

/**
 * Orbita 在这台云电脑上用的登录目录的保留天数：用的那个（配置的，或自动选中的第一个可用的）；
 * 自动又一个可用的都没有时，回落到家目录下 .claude（claude 不设 CLAUDE_CONFIG_DIR 时的默认位置）
 */
function retentionOf(rawDirs: unknown, used: CloudLoginDir | null, home: string): CloudRetention | undefined {
  const dir = used?.dir ?? `${home.replace(/\/+$/, "")}/.claude`;
  for (const item of Array.isArray(rawDirs) ? rawDirs : []) {
    if (typeof item !== "object" || item === null || Reflect.get(item, "dir") !== dir) continue;
    const days = parseRetentionDays(Reflect.get(item, "retention"));
    return days === null ? undefined : { dir, days };
  }
  return undefined;
}

/** 探测：先用纯 shell 看家目录 / python3 / claude（没有 python3 也能回话），有 python3 再让助手读身份与登录目录 */
const PREFLIGHT = [
  `printf 'home:%s\\n' "$HOME"`,
  `if command -v python3 >/dev/null 2>&1; then echo py3:yes; else echo py3:no; fi`,
  `c=$(command -v claude 2>/dev/null); for p in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" "$c"; do if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then echo "claude:$p"; break; fi; done; true`,
].join("; ");

export class CloudSetupService {
  private readonly deps: Required<Omit<CloudSetupDeps, "exec" | "onComputerRemoved" | "onWorkspaceRemoved">> & {
    exec: SshExecutor;
    onComputerRemoved: (computerId: string) => void;
    onWorkspaceRemoved: (computerId: string, dir: string) => void;
  };
  /** host id → 最近一次探测（键里含 ssh 与配置的登录目录：改了就作废） */
  private readonly probes = new Map<string, { at: number; key: string; result: CloudProbe }>();

  constructor(deps: CloudSetupDeps) {
    this.deps = {
      ...deps,
      exec: deps.exec ?? createSystemSshExecutor(),
      onComputerRemoved: deps.onComputerRemoved ?? (() => undefined),
      onWorkspaceRemoved: deps.onWorkspaceRemoved ?? (() => undefined),
      now: deps.now ?? (() => Date.now()),
      probeTtlMs: deps.probeTtlMs ?? PROBE_TTL_MS,
    };
  }

  private async config(): Promise<RemoteConfig> {
    return (await loadRemoteConfig(this.deps.configPath)) ?? emptyConfig();
  }

  private toSettings(config: RemoteConfig): CloudSettings {
    return {
      computers: config.hosts.map((host) => ({ id: host.id, name: host.name, ssh: host.ssh, claudeConfigDir: host.claudeConfigDir, me: host.me })),
    };
  }

  async get(): Promise<CloudSettings> {
    return this.toSettings(await this.config());
  }

  /**
   * 读 → 改 → 原子写，串行（按文件一条写入链，共享上传写 links 也排在同一条上：两次快速点击、设置与共享之间
   * 不互相覆盖）；改完同步侧栏
   */
  private async mutate(change: (config: RemoteConfig) => RemoteConfig): Promise<CloudSettings> {
    const next = await mutateRemoteConfig(this.deps.configPath, change);
    this.deps.requestSidebarSync();
    return this.toSettings(next);
  }

  add(draft: CloudComputerDraft): Promise<CloudSettings> {
    return this.mutate((config) => {
      const name = draft.name.trim();
      if (config.hosts.some((host) => host.name === name)) throw new Error(`a cloud computer named "${name}" already exists`);
      const host: RemoteHostConfig = { id: newComputerId(), name, ssh: draft.ssh, claudeConfigDir: draft.claudeConfigDir, claudePath: null, me: null };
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

  /**
   * 只是本机不再连它（2026-12-19 定）：共享到它的本地工作区的关联一并从本机丢掉、停止上传；云电脑上的副本保持
   * 最后一次同步的样子（「停止共享」才删副本）。已停止共享、还在等连上删副本的关联也一起丢掉——本机不再连它了
   */
  async remove(id: string): Promise<CloudSettings> {
    this.probes.delete(id);
    const settings = await this.mutate((config) => ({
      hosts: config.hosts.filter((host) => host.id !== id),
      links: config.links.filter((link) => link.computerId !== id),
    }));
    this.deps.onComputerRemoved(id);
    return settings;
  }

  // ---------------------------------------------------------------------------
  // 我在这台云电脑上的身份
  // ---------------------------------------------------------------------------

  /** 把本机记着的「我在 hostId 上是谁」换成 me（只改这一台） */
  private rememberMe(hostId: string, me: CloudPerson): Promise<CloudSettings> {
    this.probes.delete(hostId);
    return this.mutate((config) => ({ ...config, hosts: config.hosts.map((host) => (host.id === hostId ? { ...host, me } : host)) }));
  }

  /**
   * 起名 / 改名：本机在这台上还没有身份就新生成一个 id，有就沿用（改名；名册被清过时按同一个 id 重新登记）。
   * 查重与写入由助手在云电脑上一把锁里做完；成功后本机记下。连不上 / 名字被占：本机记着的不动
   */
  async setName(args: CloudSetNameArgs): Promise<CloudNameResult> {
    const host = await this.hostById(args.computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no cloud computer with id ${args.computerId}` };
    const identityId = host.me?.id ?? newPersonId();
    let person: CloudPerson | null;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      person = parsePerson(
        await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "name-set", args: { identityId, name: args.name.trim() } }),
      );
    } catch (error) {
      return nameFailure(error);
    }
    if (person === null || person.id !== identityId) return { ok: false, failure: "invalid", detail: "name-set returned an unexpected shape" };
    return { ok: true, settings: await this.rememberMe(host.id, person) };
  }

  /**
   * 认领（「这是我」）：从另一台设备连同一台云电脑时，用名册里已有的那一条的 id，不新建身份。
   * 先问助手那一条还在不在（顺便拿到它现在的名字）；不在 = not-found。不做核验——能 ssh 上来就是信任边界
   */
  async adopt(args: CloudAdoptArgs): Promise<CloudNameResult> {
    const host = await this.hostById(args.computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no cloud computer with id ${args.computerId}` };
    let me: CloudPerson | null;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      const data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd: "whoami", args: { identityId: args.personId } });
      me = typeof data === "object" && data !== null ? parsePerson(Reflect.get(data, "me")) : null;
    } catch (error) {
      return nameFailure(error);
    }
    if (me === null || me.id !== args.personId) return { ok: false, failure: "not-found", detail: "that person is no longer on this cloud computer" };
    return { ok: true, settings: await this.rememberMe(host.id, me) };
  }

  // ---------------------------------------------------------------------------
  // 探测
  // ---------------------------------------------------------------------------

  /**
   * 设置页的探测（只从设置 › 云电脑来）。人手点的（添加时的「连接」、再试一次、编辑里的测试连接）人在等着看结论，
   * 走 patientExecutor——多等一会儿连上、超时再试一次、合起来不超过 45 秒（ssh-exec.ts）。
   * automatic（打开页面时每张卡自己测的那一次）照旧：8 秒等连上、不重试，关着机的那台很快就说连不上。
   * 发话前探登录目录（resolveLoginDir）不走这里，照旧
   */
  async probe(args: CloudProbeArgs): Promise<CloudProbe> {
    const exec = args.automatic === true ? this.deps.exec : patientExecutor(this.deps.exec, this.deps.now);
    if ("draft" in args) return this.probeTarget(exec, args.draft.ssh, args.draft.claudeConfigDir, null, null);
    const config = await this.config();
    const host = config.hosts.find((candidate) => candidate.id === args.id);
    if (host === undefined) return { reachable: false, reason: "unknown", detail: `no cloud computer with id ${args.id}` };
    const result = await this.probeTarget(exec, host.ssh, host.claudeConfigDir, host.claudePath, host.me?.id ?? null);
    this.probes.set(host.id, { at: this.deps.now(), key: this.probeKey(host), result });
    // 我在别的设备上改过名：本机记着的名字跟上（在别的云电脑上起名时拿它当默认值）
    if (result.reachable && result.me !== null && host.me !== null && result.me.id === host.me.id && result.me.name !== host.me.name) {
      const fresh = result.me;
      await this.mutate((config) => ({ ...config, hosts: config.hosts.map((h) => (h.id === host.id && h.me?.id === fresh.id ? { ...h, me: fresh } : h)) }));
    }
    return result;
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
  ): Promise<CloudProbe> {
    const pre = await exec({ target: ssh, command: PREFLIGHT, timeoutMs: 20_000 });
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
    if (!python3) {
      // 没有 python3：Orbita 的助手跑不了，名册与登录目录都查不出；连通性本身是好的
      return { reachable: true, me: null, people: [], home, claudePath: field("claude:"), python3: false, loginDirs: [], loginDir: null };
    }
    let data: unknown;
    try {
      const helperPath = await ensureHelper(exec, ssh);
      data = await callHelper<unknown>(exec, ssh, helperPath, {
        cmd: "probe",
        args: { ...(identityId === null ? {} : { identityId }), claudeConfigDir: claudeConfigDir ?? "", claudePath: claudePath ?? "" },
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
        ? (loginDirs.find((entry) => entry.dir === claudeConfigDir) ?? { dir: claudeConfigDir, state: "unknown", expiresAt: null })
        : autoLoginDir(loginDirs);
    const me = parsePerson(Reflect.get(data, "me"));
    const probedHome = typeof helperHome === "string" && helperHome !== "" ? helperHome : home;
    const retention = retentionOf(Reflect.get(data, "loginDirs"), loginDir, probedHome);
    return {
      reachable: true,
      me: me !== null && me.id === identityId ? me : null,
      people: parsePeople(Reflect.get(data, "people")),
      home: probedHome,
      claudePath: typeof helperClaude === "string" ? helperClaude : field("claude:"),
      python3: true,
      loginDirs,
      loginDir,
      ...(retention === undefined ? {} : { retention }),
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
      result = await this.probeTarget(this.deps.exec, host.ssh, null, host.claudePath, host.me?.id ?? null);
      this.probes.set(host.id, { at: this.deps.now(), key: this.probeKey(host), result });
    }
    if (!result.reachable) return { ok: false, failure: "offline", detail: `${result.reason}: ${result.detail}` };
    // 只有「候选都明确过期」才拒；一个候选都没有（没有 ~/.claude 之类）= 看不出，用 claude 的默认登录照样起回合
    if (result.loginDir === null) {
      if (result.loginDirs.length === 0) return { ok: true, claudeConfigDir: null };
      return { ok: false, failure: "no-login", detail: "the Claude Code login on this cloud computer has expired" };
    }
    const defaultDir = `${result.home.replace(/\/+$/, "")}/.claude`;
    return { ok: true, claudeConfigDir: result.loginDir.dir === defaultDir ? null : result.loginDir.dir };
  }

  // ---------------------------------------------------------------------------
  // 邀请同事
  // ---------------------------------------------------------------------------

  /** 把同事的公钥追加到这台云电脑那个账号的 authorized_keys；已经有了回 added=false */
  async authorizeKey(args: CloudAuthorizeKeyArgs): Promise<CloudAuthorizeKeyResult> {
    if (!isCanonicalPublicKey(args.key)) return { ok: false, failure: "invalid", detail: "not a single canonical public key line" };
    const host = await this.hostById(args.computerId);
    if (host === null) return { ok: false, failure: "not-found", detail: `no cloud computer with id ${args.computerId}` };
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

  /** 云电脑自己的主机密钥指纹（经已有的连接读）；读不到（连不上、没有 python3、助手报错）回空数组，邀请消息里就不写 */
  async hostFingerprints(computerId: string): Promise<CloudHostFingerprints> {
    const host = await this.hostById(computerId);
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
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    try {
      await addRemoteWorkspace(this.deps.exec, host.ssh, { dir: args.dir, name: args.name.trim(), identityId: host.me.id });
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
    this.deps.onWorkspaceRemoved(host.id, args.dir);
    this.deps.requestSidebarSync();
    return { ok: true };
  }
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
    if (code === "duplicate" || code === "missing" || code === "invalid" || code === "not-found") {
      return { ok: false, failure: code, detail: error.message };
    }
  }
  return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}
