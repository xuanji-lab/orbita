/**
 * 团队这一层：把本机缓存里的团队记录交给团队的每台电脑（team-put），那边的助手合并、按它改名册与 authorized_keys，
 * 回合并后的一份；一轮下来手里是最新的，再交给第一轮里落在后面的那几台。改动（改名、角色、移除、去掉电脑）在一台连得上的电脑上盖戳（team-edit），
 * 再照这样带到别的电脑。连不上的电脑等下一次：移除的人在那台上的钥匙留着，团队记录里那条移除的 pending 一直列着它。
 *
 * 一台本机电脑（remote.json 的 host）至多属于一个团队；同一台物理电脑经两个账号在两个团队里，就是两个 host，什么都不合并。
 */
import { randomBytes } from "node:crypto";
import { teamInviteTag } from "../../shared/invite-code.ts";
import {
  accountFit,
  isProvisionalTeamId,
  migratedTeamName,
  parseTeamAccountHolding,
  type CloudTeams,
  type TeamAccountCheckResult,
  type TeamAddComputerResult,
  type TeamCreateResult,
  type TeamFailure,
  type TeamInviteCreateResult,
  type TeamInviteWithdrawResult,
  type TeamJoinComputer,
  type TeamJoinResult,
  type TeamRemoveMemberResult,
  type TeamResult,
  type TeamRole,
} from "../../shared/remote-team.ts";
import { isCanonicalPublicKey, isPersonId, sameSshAddress, type CloudComputerDraft, type CloudInviteRedeemResult, type CloudMember, type CloudPerson } from "../../shared/remote-setup.ts";
import { mutateRemoteConfig, onRemoteConfigWritten, readRemoteConfigView, readWritableConfig, RemoteConfigDamaged, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { freshInviteSecret } from "./invite-keys.ts";
import { parseShownPaths } from "./shown-paths.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { ALWAYS_ON, INTERCONNECT_OFF_DETAIL, interconnectActive, type InterconnectSwitch } from "./interconnect-switch.ts";
import {
  localTeamRecord,
  mergeInviteFacts,
  newTeamComputerId,
  parseInviteFacts,
  parseTeamRecord,
  recordFingerprints,
  recordView,
  renameLocal,
  sameRecord,
  teamsView,
  TeamStore,
  type ContactNote,
  type InviteFact,
  type StoredTeam,
  type TeamRecord,
  type TeamStoreFile,
} from "./team-store.ts";

export interface TeamServiceDeps {
  configPath: string;
  exec: SshExecutor;
  /** 不传 = 只在内存里（测试） */
  storePath?: string | null;
  /** 本机公钥（「类型 本体 [注释]」），报给助手记在我名下 */
  localKeys?: () => Promise<readonly string[]>;
  /** 本机记着的每台的名册（provisional 的团队用它列成员） */
  rosters?: () => Promise<ReadonlyMap<string, readonly CloudMember[]>>;
  now?: () => number;
  /** 本机 remote.json 里加了 / 去掉了电脑 */
  requestSidebarSync?: () => void;
  /** 本机不再用这台（团队把它去掉了、我被移出了团队）：清它的共享关联、缓存等，同设置页的「移除」 */
  removeHost?: (hostId: string) => Promise<void>;
  onChanged?: (teams: CloudTeams) => void;
  /** 第一次连团队里的一台：主机密钥按团队记录里那台自己报的指纹认（对不上就不认，留给设置页的那一步） */
  trustHost?: (ssh: string, fingerprints: readonly string[]) => Promise<void>;
  /** 被邀请方：用团队邀请的临时钥匙在这台上登记本机公钥；没有那把钥匙了回 null */
  redeemTeamInvite?: (ssh: string) => Promise<CloudInviteRedeemResult | null>;
  /** 被邀请方：再拿团队邀请的临时钥匙去问一次这台，那边明说这份码被别人先用掉了才回 true */
  inviteTaken?: (ssh: string) => Promise<boolean>;
  /** 加入流程走完（成没成）之后：删掉团队邀请的临时钥匙 */
  dropTeamInvite?: () => Promise<void>;
  /** 不给 = 一直开着 */
  interconnect?: InterconnectSwitch;
}

/** 助手在 removed 那一项上记下的：删的时候哪几台上一把对方的钥匙都不在 */
function unkeyedOn(record: TeamRecord, personId: string): string[] {
  const removed = record["removed"];
  if (!Array.isArray(removed)) return [];
  const item: unknown = removed.find((each: unknown) => isObject(each) && each["id"] === personId);
  if (!isObject(item) || !Array.isArray(item["unkeyed"])) return [];
  return item["unkeyed"].filter((id: unknown): id is string => typeof id === "string");
}

function newPersonId(): string {
  return randomBytes(16).toString("hex");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Reply {
  team: TeamRecord;
  self: string;
  removed: boolean;
}

function parseReply(data: unknown): Reply | null {
  if (!isObject(data)) return null;
  const team = parseTeamRecord(data["team"]);
  const self = isObject(data["team"]) ? data["team"]["self"] : null;
  if (team === null || typeof self !== "string") return null;
  return { team, self, removed: data["removed"] === true };
}

/** 界面不显示团队同步里某台的 team-put 失败，日志里留那台与助手原话；连不上与总开关关着的由电脑那一行显示 */
function warnTeamPut(host: Pick<RemoteHostConfig, "name">, computerId: string, error: unknown): void {
  if (error instanceof HelperTransportError) return;
  console.warn(`[remote] 团队同步：${host.name}（${computerId}）的 team-put 没成：${error instanceof Error ? error.message : String(error)}`);
}

const HALF_CHANGED = /^left half-changed: (.*?) \(/;

/** 助手说改了一半、没撤干净的那几份文件（显示用的 ~/ 路径）；不是这一句回 null。做成了、只是 authorized_keys 没改成的，在回执的 halfChanged 里 */
export function halfChangedOf(error: unknown): string[] | null {
  if (!(error instanceof HelperCallError)) return null;
  const listed = HALF_CHANGED.exec(error.detail)?.[1];
  return listed === undefined ? null : parseShownPaths(listed.split(", "));
}

function failureOf(error: unknown): { failure: TeamFailure; detail: string } {
  if (error instanceof HelperTransportError) return { failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    const code = error.code;
    if (code === "not-manager" || code === "last-manager" || code === "self" || code === "other-team" || code === "not-found" || code === "removed" || code === "not-allowed") {
      return { failure: code, detail: error.message };
    }
    if (code === "name-taken") return { failure: "taken", detail: error.message };
  }
  if (error instanceof RemoteConfigDamaged) return { failure: "config-damaged", detail: error.message };
  return { failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
}

/** 总开关在一轮同步中途关了：这一轮到此为止，不算谁连不上 */
class SwitchedOff extends HelperTransportError {
  constructor() {
    super("unknown", INTERCONNECT_OFF_DETAIL);
    this.name = "SwitchedOff";
  }
}

function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${String(n)}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function newHostId(): string {
  return `cloud-${randomBytes(6).toString("hex")}`;
}

type Unfinished = { ok: false; failure: "offline" | "config-damaged"; detail: string };

/** 那台上已经改了、本机这一笔记不下（关了互联照旧抛 SwitchedOff，由 action 回 offline）：remote.json 这会儿又坏了回 config-damaged，写不进（重试过仍被占着、盘满）回 invalid；不把系统原话抛到界面上 */
async function recordedLocally(write: () => Promise<unknown>): Promise<{ ok: false; failure: "config-damaged" | "invalid"; detail: string } | null> {
  try {
    await write();
    return null;
  } catch (error) {
    if (error instanceof SwitchedOff) throw error;
    const detail = `could not record it on this computer: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, failure: error instanceof RemoteConfigDamaged ? "config-damaged" : "invalid", detail };
  }
}

export class TeamService {
  private deps: TeamServiceDeps;
  private readonly store: TeamStore;
  private readonly contacts = new Map<string, ContactNote>();
  /** 本机电脑 id → 那台上改了一半的文件：之后交团队记录给它成了就清掉 */
  private readonly halfChanged = new Map<string, string[]>();
  private readonly now: () => number;
  /** 同步、改动、加入排成一条：两次改动不会各拿着旧的那份交给电脑 */
  private running: Promise<unknown> = Promise.resolve();
  private schedule: { firstMs: number; everyMs: number; ticked: boolean; timer: ReturnType<typeof setTimeout> | null } | null = null;

  constructor(deps: TeamServiceDeps) {
    this.deps = deps;
    this.store = new TeamStore(deps.storePath ?? null);
    this.now = deps.now ?? (() => Date.now());
  }

  /** 邀请码与主机密钥那几样在 IPC 那一层才有 */
  attach(extra: Pick<TeamServiceDeps, "trustHost" | "redeemTeamInvite" | "inviteTaken" | "dropTeamInvite">): void {
    this.deps = { ...this.deps, ...extra };
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.running.catch(() => undefined).then(task);
    this.running = next;
    return next;
  }

  /**
   * 人点的那几样：remote.json 在却读不出来，在连任何一台、写任何一笔之前就回 config-damaged；
   * 半路关了互联（下一笔写之前抛 SwitchedOff）就停在那，照已有的 offline 失败回，detail 说互联关了；
   * 半路 remote.json 又读不出来了（RemoteConfigDamaged）也回 config-damaged，不抛到界面上
   */
  private action<T>(task: () => Promise<T | Unfinished>): Promise<T | Unfinished> {
    return this.serial(async () => {
      try {
        const read = await this.writable();
        if (!read.ok) return read;
        return await task();
      } catch (error) {
        if (error instanceof SwitchedOff) return { ok: false, failure: "offline", detail: INTERCONNECT_OFF_DETAIL };
        if (error instanceof RemoteConfigDamaged) return { ok: false, failure: "config-damaged", detail: error.message };
        throw error;
      }
    });
  }

  /** 界面能叫到的每一次读 remote.json 都经这里（readRemoteConfigView）：读不出来不抛，回读得出来的那部分与 unreadable */
  private async read(): Promise<{ config: RemoteConfig; unreadable: boolean }> {
    const view = await readRemoteConfigView(this.deps.configPath);
    return { config: view.config ?? { hosts: [], links: [] }, unreadable: view.unreadable };
  }

  private async config(): Promise<RemoteConfig> {
    return (await this.read()).config;
  }

  private async keys(): Promise<string[]> {
    try {
      const lines = (await this.deps.localKeys?.()) ?? [];
      return [...new Set(lines.map((line) => line.split(" ").slice(0, 2).join(" ")).filter(isCanonicalPublicKey))].slice(0, 8);
    } catch {
      return [];
    }
  }

  async list(): Promise<CloudTeams> {
    const [store, config, rosters] = await Promise.all([this.store.read(), this.config(), this.deps.rosters?.() ?? Promise.resolve(new Map<string, readonly CloudMember[]>())]);
    return teamsView(store, config.hosts, rosters, this.contacts, this.halfChanged);
  }

  private async changed(): Promise<CloudTeams> {
    const teams = await this.list();
    this.signal(() => this.deps.onChanged?.(teams));
    void this.reschedule();
    return teams;
  }

  /** 广播、叫侧栏同步都经这里：就在发的这一刻问开关，关着不发 */
  private signal(send: () => void): void {
    if (this.interconnect().on()) send();
  }

  /**
   * 团队账、remote.json 的每一笔写都经下面这两个：读完之后、写之前问开关（关着抛 SwitchedOff，这一笔不落）。
   * byHand 照写的只有三样：建团队、还没有电脑时改名（都不连互联电脑），
   * 加入时用码连上的那一台的回话已经到了（那边已经记下了我；不记下，再加入一次会在那边多出一个我）
   */
  private writeTeams(change: (file: TeamStoreFile) => TeamStoreFile, byHand = false): Promise<void> {
    return this.store.mutate((file) => {
      if (!byHand) this.stopIfOff();
      return { store: change(file), result: undefined };
    });
  }

  private async writeConfig(change: (config: RemoteConfig) => RemoteConfig, byHand = false): Promise<void> {
    await mutateRemoteConfig(this.deps.configPath, (now) => {
      if (!byHand) this.stopIfOff();
      return change(now);
    });
  }

  /** 叫别处去写的（本机不再用一台、认主机密钥）：叫的这一刻问开关 */
  private removeHost(hostId: string): Promise<void> {
    this.stopIfOff();
    return this.deps.removeHost?.(hostId) ?? Promise.resolve();
  }

  private trustHost(ssh: string, fingerprints: readonly string[]): Promise<void> {
    this.stopIfOff();
    return this.deps.trustHost?.(ssh, fingerprints) ?? Promise.resolve();
  }

  /**
   * 定时同步只在本机有互联电脑或团队时排：没配互联的人不读公钥、不广播。
   * remote.json 被本进程写过、团队记录变过，都重新看一眼要不要排 / 停。
   * 回的 stop 不再排新的一轮；它的承诺在已经开始的那一轮（及排在它前面的改动）落定之后才兑现，之后这个服务不再写盘。
   */
  startSchedule(firstMs: number, everyMs: number): () => Promise<void> {
    this.schedule = { firstMs, everyMs, ticked: false, timer: null };
    const unwatch = onRemoteConfigWritten(this.deps.configPath, () => void this.reschedule());
    const unwatchSwitch = this.interconnect().onChange((on) => {
      if (!on) return this.unschedule();
      this.unschedule();
      void this.reschedule(true);
    });
    void this.reschedule();
    return () => {
      unwatch();
      unwatchSwitch();
      const timer = this.schedule?.timer ?? null;
      if (timer !== null) clearTimeout(timer);
      this.schedule = null;
      return this.running.then(
        () => undefined,
        () => undefined,
      );
    };
  }

  private interconnect(): InterconnectSwitch {
    return this.deps.interconnect ?? ALWAYS_ON;
  }

  private unschedule(): void {
    const schedule = this.schedule;
    if (schedule === null) return;
    if (schedule.timer !== null) clearTimeout(schedule.timer);
    schedule.timer = null;
  }

  /** soon：刚开回来，马上同步一轮（关着那段时间里记着的连接情况都不作数） */
  private async reschedule(soon = false): Promise<void> {
    if (this.schedule === null) return;
    if (!this.interconnect().on()) return this.unschedule();
    // 读不出不等于没配：照有配置排下一轮，只有确实读到「没有电脑也没有团队」才停
    const [read, store] = await Promise.all([this.read(), this.store.read()]).catch(() => [null, null] as const);
    const schedule = this.schedule;
    if (schedule === null) return;
    const configured = read === null || store === null || read.unreadable || read.config.hosts.length > 0 || store.teams.length > 0;
    if (!interconnectActive(this.interconnect().on(), configured)) return this.unschedule();
    if (schedule.timer !== null) {
      if (!soon) return;
      clearTimeout(schedule.timer);
    }
    schedule.timer = setTimeout(
      () => {
        schedule.timer = null;
        schedule.ticked = true;
        void this.sync()
          .catch((error: unknown) => console.warn(`[remote] 团队同步失败：${error instanceof Error ? error.message : String(error)}`))
          .then(() => this.reschedule());
      },
      soon ? 0 : schedule.ticked ? schedule.everyMs : schedule.firstMs,
    );
    schedule.timer.unref?.();
  }

  private note(hostId: string, ok: boolean, error?: unknown): void {
    const previous = this.contacts.get(hostId);
    const at = this.now();
    if (ok) this.contacts.set(hostId, { at, ok, reason: "unknown", lastOnlineAt: at });
    else {
      const reason = error instanceof HelperTransportError ? error.unreachable : "unknown";
      this.contacts.set(hostId, { at, ok, reason, lastOnlineAt: previous?.lastOnlineAt ?? null });
    }
  }

  private async call(host: Pick<RemoteHostConfig, "id" | "ssh">, cmd: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      const data = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd, args });
      this.note(host.id, true);
      const half = parseShownPaths(typeof data === "object" && data !== null ? Reflect.get(data, "halfChanged") : null);
      if (half !== null) this.halfChanged.set(host.id, half);
      else if (cmd === "team-put") this.halfChanged.delete(host.id);
      return data;
    } catch (error) {
      if (error instanceof HelperTransportError && !this.interconnect().on()) throw new SwitchedOff();
      this.note(host.id, !(error instanceof HelperTransportError), error);
      const half = halfChangedOf(error);
      if (half !== null) this.halfChanged.set(host.id, half);
      throw error;
    }
  }

  private stopIfOff(): void {
    if (!this.interconnect().on()) throw new SwitchedOff();
  }

  /** false = 被总开关停在半路：本机这份不改、不广播，开回来再同步 */
  private async syncTeamUnlessOff(teamId: string): Promise<boolean> {
    try {
      await this.syncTeam(teamId);
      return true;
    } catch (error) {
      if (error instanceof SwitchedOff) return false;
      throw error;
    }
  }

  private async teamOf(teamId: string): Promise<StoredTeam | null> {
    return (await this.store.read()).teams.find((team) => team.record.id === teamId) ?? null;
  }

  private putTeam(stored: StoredTeam, byHand = false): Promise<void> {
    return this.writeTeams((file) => ({ teams: [...file.teams.filter((team) => team.record.id !== stored.record.id), stored] }), byHand);
  }

  private dropTeam(teamId: string): Promise<void> {
    return this.writeTeams((file) => ({ teams: file.teams.filter((team) => team.record.id !== teamId) }));
  }

  /** 本机的、指着这个团队电脑的 host（remote.json 里还在的） */
  private mappedHosts(stored: StoredTeam, config: RemoteConfig): { computerId: string; host: RemoteHostConfig }[] {
    const out: { computerId: string; host: RemoteHostConfig }[] = [];
    for (const [computerId, hostId] of Object.entries(stored.hosts)) {
      const host = config.hosts.find((each) => each.id === hostId);
      if (host !== undefined) out.push({ computerId, host });
    }
    return out;
  }

  /** 全部：先把还没连上过的旧互联电脑迁过来，再同步每个团队 */
  sync(teamId?: string): Promise<TeamResult> {
    return this.serial(async (): Promise<TeamResult> => {
      const read = await this.writable();
      return read.ok ? this.syncAll(teamId) : read;
    }).catch(async (error: unknown): Promise<TeamResult> => {
      if (error instanceof RemoteConfigDamaged) return { ok: false, failure: "config-damaged", detail: error.message };
      throw error;
    });
  }

  private syncAll(teamId: string | undefined): Promise<TeamResult> {
    return (async () => {
      const off = async (): Promise<TeamResult> => ({ ok: true, teams: await this.list() });
      if (!this.interconnect().on()) return off();
      try {
        if (teamId === undefined || isProvisionalTeamId(teamId)) await this.migrate(teamId === undefined ? null : teamId.slice(3));
      } catch (error) {
        if (error instanceof SwitchedOff) return off();
        throw error;
      }
      if (!this.interconnect().on()) return off();
      const store = await this.store.read();
      for (const team of store.teams) {
        if (teamId !== undefined && team.record.id !== teamId) continue;
        if (!(await this.syncTeamUnlessOff(team.record.id))) return off();
      }
      return { ok: true, teams: await this.changed() };
    })();
  }

  /** 升级前加的、还没归到任何团队的本机电脑：team-get 让那边（第一次）定下团队，本机记下 */
  private async migrate(onlyHost: string | null): Promise<void> {
    const config = await this.config();
    const store = await this.store.read();
    const claimed = new Set(store.teams.flatMap((team) => Object.values(team.hosts)));
    const unclaimed = config.hosts.filter((host) => !claimed.has(host.id) && (onlyHost === null || host.id === onlyHost));
    if (unclaimed.length === 0) return;
    const keys = await this.keys();
    for (const host of unclaimed) {
      if (!this.interconnect().on()) return;
      let data: unknown;
      try {
        data = await this.call(host, "team-get", { ...(host.me === null ? {} : { identityId: host.me.id, keys }), seedName: migratedTeamName(host.name), address: host.ssh });
      } catch {
        continue;
      }
      const reply = parseReply(data);
      if (reply === null || !this.interconnect().on()) continue;
      await this.adopt(reply, host, host.me);
    }
  }

  /** 读到一份团队记录：并进缓存，把这台本机电脑记成它的那一台 */
  private adopt(reply: Reply, host: RemoteHostConfig, me: CloudPerson | null): Promise<void> {
    return this.writeTeams((file) => {
      const have = file.teams.find((team) => team.record.id === reply.team.id);
      const teams = file.teams.map((team) => ({ ...team, hosts: Object.fromEntries(Object.entries(team.hosts).filter(([, id]) => id !== host.id)) }));
      const meId = me !== null && !reply.removed && recordView(reply.team).members.some((member) => member.id === me.id) ? me.id : (have?.me ?? null);
      const stored: StoredTeam = {
        record: reply.team,
        me: meId,
        hosts: { ...(have?.hosts ?? {}), [reply.self]: host.id },
        seenAt: this.now(),
        writer: have?.writer ?? newTeamComputerId(),
        invites: have?.invites ?? [],
      };
      return { teams: [...teams.filter((team) => team.record.id !== reply.team.id), stored] };
    });
  }

  /**
   * 一轮：手里那份依次交给每台连得上的，每台回合并后的，接着交下一台；一轮下来手里是最新的，
   * 再交给第一轮里拿到的不是最新那份的几台。团队里多了本机还没有的电脑就加上（用团队记录里它的地址）；
   * 团队去掉了的电脑本机不再用；我被移出了团队，本机丢掉这个团队与它的电脑
   */
  private async syncTeam(teamId: string, again = true): Promise<void> {
    let stored = await this.teamOf(teamId);
    if (stored === null) return;
    this.stopIfOff();
    stored = await this.addMissingHosts(stored);
    const config = await this.config();
    let current = stored.record;
    const keys = await this.keys();
    let facts = mergeInviteFacts(stored.closedInvites ?? [], this.now());
    const reached: { computerId: string; host: RemoteHostConfig; got: TeamRecord; facts: string }[] = [];
    const gone: string[] = [];
    let removed = false;
    for (const { computerId, host } of this.mappedHosts(stored, config)) {
      if (this.contacts.get(host.id)?.ok !== true) await this.trustHost(host.ssh, recordFingerprints(current, computerId));
      this.stopIfOff();
      try {
        const data = await this.call(host, "team-put", { ...(stored.me === null ? {} : { identityId: stored.me, keys }), team: current, address: host.ssh, closedInvites: facts });
        const reply = parseReply(data);
        if (reply === null) {
          console.warn(`[remote] 团队同步：${host.name}（${computerId}）的 team-put 回的形状不对，这一台这一轮跳过`);
          continue;
        }
        facts = mergeInviteFacts([...facts, ...parseInviteFacts(isObject(data) ? data["closedInvites"] : null)], this.now());
        current = reply.team;
        reached.push({ computerId, host, got: reply.team, facts: JSON.stringify(facts) });
      } catch (error) {
        if (error instanceof HelperCallError && error.code === "dropped") gone.push(computerId);
        else if (error instanceof HelperCallError && error.code === "removed") removed = true;
        else warnTeamPut(host, computerId, error);
      }
    }
    for (const each of reached) {
      this.stopIfOff();
      if (sameRecord(each.got, current) && each.facts === JSON.stringify(facts)) continue;
      try {
        await this.call(each.host, "team-put", { ...(stored.me === null ? {} : { identityId: stored.me, keys }), team: current, closedInvites: facts });
      } catch (error) {
        // 下一次同步再交
        warnTeamPut(each.host, each.computerId, error);
      }
    }
    this.stopIfOff();
    if (removed) {
      await this.forgetTeam(stored);
      return;
    }
    const view = recordView(current);
    const inTeam = new Set(view.computers.map((computer) => computer.id));
    const hosts = Object.fromEntries(Object.entries(stored.hosts).filter(([computerId]) => inTeam.has(computerId) && !gone.includes(computerId)));
    for (const [computerId, hostId] of Object.entries(stored.hosts)) {
      if (hosts[computerId] === undefined) await this.removeHost(hostId);
    }
    this.stopIfOff();
    const me = stored.me !== null && view.members.some((member) => member.id === stored?.me) ? stored.me : null;
    if (stored.me !== null && me === null) {
      await this.forgetTeam(stored);
      return;
    }
    await this.putTeam({ ...stored, record: current, hosts, me, seenAt: reached.length > 0 ? this.now() : stored.seenAt, closedInvites: facts });
    const fresh = view.computers.some((computer) => hosts[computer.id] === undefined && computer.addresses.length > 0);
    if (again && fresh) await this.syncTeam(teamId, false);
  }

  /** 被移出团队：本机不再显示它，它的电脑本机也不再用（互联电脑上的东西不动）。半路关了，剩下的不删、团队账不清，开回来再来 */
  private async forgetTeam(stored: StoredTeam): Promise<void> {
    for (const hostId of Object.values(stored.hosts)) await this.removeHost(hostId);
    await this.dropTeam(stored.record.id);
  }

  /**
   * 团队记录里有、本机还没有对上的电脑：remote.json 里已经有同一个 ssh 地址、又没归别的团队的，就把它记成这一台；
   * 都没有的照团队记录里的地址加进 remote.json（我用团队里的同一个 id）。什么都没变就什么都不写。
   * 关着不加：被打断的同步、加入都不写；读 remote.json 的那一会儿关了，在改动里抛出来，这一笔不落
   */
  private async addMissingHosts(stored: StoredTeam): Promise<StoredTeam> {
    if (stored.me === null || !this.interconnect().on()) return stored;
    const view = recordView(stored.record);
    const me = view.members.find((member) => member.id === stored.me);
    if (me === undefined) return stored;
    const config = await this.config();
    const unmapped = view.computers.filter((computer) => !config.hosts.some((host) => host.id === stored.hosts[computer.id]) && computer.addresses[0] !== undefined);
    if (unmapped.length === 0) return stored;
    const claimed = new Set((await this.store.read()).teams.filter((team) => team.record.id !== stored.record.id).flatMap((team) => Object.values(team.hosts)));
    const hosts = { ...stored.hosts };
    const sameHost = (list: readonly RemoteHostConfig[], ssh: string): RemoteHostConfig | undefined => list.find((host) => sameSshAddress(host.ssh, ssh));
    const missing = unmapped.filter((computer) => {
      const existing = sameHost(config.hosts, computer.addresses[0] ?? "");
      if (existing !== undefined && !claimed.has(existing.id)) hosts[computer.id] = existing.id;
      return existing === undefined;
    });
    if (missing.length > 0) {
      const wrote = await this.writeConfig((now) => {
        const taken = new Set(now.hosts.map((host) => host.name));
        const added: RemoteHostConfig[] = [];
        for (const computer of missing) {
          const ssh = computer.addresses[0] ?? "";
          const existing = sameHost(now.hosts, ssh);
          if (existing !== undefined) {
            if (!claimed.has(existing.id)) hosts[computer.id] = existing.id;
            continue;
          }
          const name = uniqueName(computer.name, taken);
          taken.add(name);
          const host: RemoteHostConfig = { id: newHostId(), name, ssh, claudeConfigDir: null, claudePath: null, me: { id: me.id, name: me.name } };
          hosts[computer.id] = host.id;
          added.push(host);
        }
        return { ...now, hosts: [...now.hosts, ...added] };
      }).then(
        () => true,
        (error: unknown) => {
          if (error instanceof SwitchedOff) return false;
          throw error;
        },
      );
      if (!wrote) return stored;
      this.signal(() => this.deps.requestSidebarSync?.());
    }
    const next = { ...stored, hosts };
    // remote.json 已经加上、团队账还没记：这一下关了就不记，开回来的同步先迁移，按那台自己报的团队把它归回来
    if (!this.interconnect().on()) return stored;
    await this.putTeam(next);
    return next;
  }

  async create(name: string, myName: string): Promise<TeamCreateResult> {
    const read = await this.writable();
    if (!read.ok) return read;
    const writer = newTeamComputerId();
    const me: CloudPerson = { id: newPersonId(), name: myName.trim() };
    const record = localTeamRecord({ name: name.trim(), me, keys: await this.keys(), writer, now: this.now() });
    await this.putTeam({ record, me: me.id, hosts: {}, seenAt: null, writer, invites: [] }, true);
    return { ok: true, teams: await this.changed(), teamId: record.id };
  }

  /** 在团队一台连得上的电脑上改，改完带到别的电脑；团队还没有电脑就只改本机这份 */
  private async edit(teamId: string, edit: Record<string, unknown>, avoid: string | null = null): Promise<{ ok: true; stored: StoredTeam } | { ok: false; failure: TeamFailure; detail: string }> {
    if (isProvisionalTeamId(teamId)) return { ok: false, failure: "provisional", detail: "this linked computer has not been reached since the upgrade" };
    const stored = await this.teamOf(teamId);
    if (stored === null) return { ok: false, failure: "not-found", detail: `no team ${teamId}` };
    if (stored.me === null) return { ok: false, failure: "removed", detail: "you are not a member of this team" };
    const { config, unreadable } = await this.read();
    const mapped = this.mappedHosts(stored, config);
    if (unreadable && mapped.length === 0) return { ok: false, failure: "config-damaged", detail: "remote.json can't be read; nothing was sent" };
    let last: { failure: TeamFailure; detail: string } = { failure: "offline", detail: "no computer of this team could be reached" };
    for (const { computerId, host } of mapped) {
      if (computerId === avoid) continue;
      try {
        const reply = parseReply(await this.call(host, "team-edit", { identityId: stored.me, edit, keys: await this.keys() }));
        if (reply === null) return { ok: false, failure: "invalid", detail: "team-edit returned an unexpected shape" };
        const next = { ...stored, record: reply.team, seenAt: this.now() };
        await this.putTeam(next);
        await this.syncTeamUnlessOff(teamId);
        return { ok: true, stored: (await this.teamOf(teamId)) ?? next };
      } catch (error) {
        last = failureOf(error);
        if (last.failure !== "offline") return { ok: false, ...last };
      }
    }
    return { ok: false, ...last };
  }

  rename(teamId: string, name: string): Promise<TeamResult> {
    return this.action(async () => {
      const stored = await this.teamOf(teamId);
      if (stored !== null && recordView(stored.record).computers.length === 0) {
        if (recordView(stored.record).members.find((member) => member.id === stored.me)?.role !== "manager") return { ok: false, failure: "not-manager", detail: "only managers rename the team" };
        await this.putTeam({ ...stored, record: renameLocal(stored.record, name.trim(), stored.writer, this.now()) }, true);
        return { ok: true, teams: await this.changed() };
      }
      const result = await this.edit(teamId, { kind: "rename", name: name.trim() });
      return result.ok ? { ok: true, teams: await this.changed() } : result;
    });
  }

  setRole(teamId: string, personId: string, role: TeamRole): Promise<TeamResult> {
    return this.action(async () => {
      const result = await this.edit(teamId, { kind: "role", personId, role });
      return result.ok ? { ok: true, teams: await this.changed() } : result;
    });
  }

  /** 每台连得上的当场删；连不上的记在团队记录里，下次有管理员的 Orbita 连上它就删 */
  removeMember(teamId: string, personId: string): Promise<TeamRemoveMemberResult> {
    return this.action(async () => {
      const stored = await this.teamOf(teamId);
      if (stored !== null && stored.me === personId) return { ok: false, failure: "self", detail: "you cannot remove yourself" };
      const result = await this.edit(teamId, { kind: "remove", personId });
      if (!result.ok) return result;
      const view = recordView(result.stored.record);
      const pending = view.removals.find((removal) => removal.personId === personId)?.pending ?? [];
      const done = view.computers.map((computer) => computer.id).filter((id) => !pending.includes(id));
      const present = (id: string): boolean => view.computers.some((computer) => computer.id === id);
      return { ok: true, teams: await this.changed(), done, pending: pending.filter(present), noKey: unkeyedOn(result.stored.record, personId).filter(present) };
    });
  }

  /** 全队都不再用它；那台上的账号、文件、team.json 都不动（之后交给它的记录它会拒：dropped） */
  removeComputer(teamId: string, computerId: string): Promise<TeamResult> {
    return this.action(async () => {
      const stored = await this.teamOf(teamId);
      if (stored === null) return { ok: false, failure: "not-found", detail: `no team ${teamId}` };
      const others = recordView(stored.record).computers.filter((computer) => computer.id !== computerId);
      if (others.length === 0) return { ok: false, failure: "invalid", detail: "a team keeps at least one computer" };
      if (stored.hosts[computerId] !== undefined) {
        const read = await this.writable();
        if (!read.ok) return read;
      }
      const result = await this.edit(teamId, { kind: "drop", computerId }, computerId);
      if (!result.ok) return result;
      const hostId = stored.hosts[computerId];
      if (hostId !== undefined) await this.removeHost(hostId);
      const now = await this.teamOf(teamId);
      if (now !== null) await this.putTeam({ ...now, hosts: Object.fromEntries(Object.entries(now.hosts).filter(([id]) => id !== computerId)) });
      return { ok: true, teams: await this.changed() };
    });
  }

  async accountCheck(teamId: string, draft: CloudComputerDraft): Promise<TeamAccountCheckResult> {
    const read = await this.writable();
    if (!read.ok) return read;
    try {
      const helperPath = await ensureHelper(this.deps.exec, draft.ssh);
      const data = await callHelper<unknown>(this.deps.exec, draft.ssh, helperPath, { cmd: "team-get", args: {} });
      const holding = parseTeamAccountHolding(isObject(data) ? data["holding"] : null);
      if (holding === null) return { ok: false, failure: "invalid", detail: "team-get returned an unexpected shape" };
      return { ok: true, holding, fit: accountFit(holding, teamId) };
    } catch (error) {
      const failed = failureOf(error);
      return { ok: false, failure: failed.failure === "offline" ? "offline" : "invalid", detail: failed.detail };
    }
  }

  /** 加入、加电脑查重用的配置也出自这一次读：remote.json 在却读不出来就在发给那台电脑之前停下，不留半截 */
  private writable(): ReturnType<typeof readWritableConfig> {
    return readWritableConfig(this.deps.configPath);
  }

  /** 管理员把一个账号加进团队：那边装上团队记录（成员的钥匙随之写进去），本机记下这台、我用团队里的同一个 id */
  addComputer(teamId: string, draft: CloudComputerDraft): Promise<TeamAddComputerResult> {
    return this.action(async () => {
      if (isProvisionalTeamId(teamId)) return { ok: false, failure: "provisional", detail: "sync this team first" };
      const stored = await this.teamOf(teamId);
      if (stored === null) return { ok: false, failure: "not-found", detail: `no team ${teamId}` };
      if (stored.me === null) return { ok: false, failure: "removed", detail: "you are not a member of this team" };
      const read = await this.writable();
      if (!read.ok) return read;
      if (read.config.hosts.some((host) => sameSshAddress(host.ssh, draft.ssh))) return { ok: false, failure: "duplicate", detail: `${draft.ssh} is already added` };
      const computerId = newTeamComputerId();
      const hostId = newHostId();
      let reply: Reply | null;
      try {
        reply = parseReply(
          await this.call({ id: hostId, ssh: draft.ssh }, "team-put", { identityId: stored.me, keys: await this.keys(), team: stored.record, join: { computerId, name: draft.name.trim() }, address: draft.ssh }),
        );
      } catch (error) {
        return { ok: false, ...failureOf(error) };
      }
      if (reply === null) return { ok: false, failure: "invalid", detail: "team-put returned an unexpected shape" };
      const me = recordView(reply.team).members.find((member) => member.id === stored.me);
      if (me === undefined) return { ok: false, failure: "invalid", detail: "the team record lost me" };
      const recorded = await recordedLocally(() =>
        this.writeConfig((now) => {
          const name = uniqueName(draft.name.trim(), new Set(now.hosts.map((host) => host.name)));
          const host: RemoteHostConfig = { id: hostId, name, ssh: draft.ssh, claudeConfigDir: draft.claudeConfigDir, claudePath: null, me: { id: me.id, name: me.name } };
          return { ...now, hosts: [...now.hosts, host] };
        }),
      );
      if (recorded !== null) return recorded;
      await this.putTeam({ ...stored, record: reply.team, hosts: { ...stored.hosts, [reply.self]: hostId }, seenAt: this.now() });
      await this.syncTeamUnlessOff(teamId);
      this.signal(() => this.deps.requestSidebarSync?.());
      return { ok: true, teams: await this.changed(), computerId: reply.self, localId: hostId };
    });
  }

  /** 一份码给整个团队：同一把临时钥装到每台连得上的电脑（各台各记一份邀请、24 小时）；哪台上用掉了、撤回了，由同步带到别的几台（closedInvites） */
  inviteCreate(teamId: string): Promise<TeamInviteCreateResult> {
    return this.action(async () => {
      if (isProvisionalTeamId(teamId)) return { ok: false, failure: "provisional", detail: "sync this team first" };
      const stored = await this.teamOf(teamId);
      if (stored === null) return { ok: false, failure: "not-found", detail: `no team ${teamId}` };
      if (stored.me === null) return { ok: false, failure: "removed", detail: "you are not a member of this team" };
      const config = await this.config();
      const fresh = freshInviteSecret();
      const at: Record<string, string> = {};
      let expiresAt = Number.MAX_SAFE_INTEGER;
      let first: { computerId: string; localId: string } | null = null;
      let last: { failure: TeamFailure | "unsupported"; detail: string } = { failure: "offline", detail: "no computer of this team could be reached" };
      const mapped = this.mappedHosts(stored, config);
      for (const { computerId, host } of mapped) {
        try {
          const data = await this.call(host, "invite-create", { identityId: stored.me, key: fresh.publicLine });
          const invite = isObject(data) && isObject(data["invite"]) ? data["invite"] : null;
          const id = invite?.["id"];
          const expires = invite?.["expiresAt"];
          if (typeof id !== "string" || typeof expires !== "number") continue;
          at[computerId] = id;
          expiresAt = Math.min(expiresAt, expires);
          first ??= { computerId, localId: host.id };
        } catch (error) {
          if (error instanceof HelperCallError && error.code === "unknown-command") last = { failure: "unsupported", detail: error.message };
          else if (error instanceof HelperCallError && error.code === "not-allowed") return { ok: false, failure: "not-allowed", detail: error.message };
          else last = failureOf(error);
        }
      }
      if (first === null) return { ok: false, ...last };
      const invite = { id: randomBytes(16).toString("hex"), expiresAt, at, key: fresh.publicLine };
      const now = this.now();
      const invites = [...stored.invites.filter((each) => each.expiresAt > now), invite];
      await this.putTeam({ ...stored, invites });
      const missed = recordView(stored.record).computers.map((computer) => computer.id).filter((id) => at[id] === undefined);
      return {
        ok: true,
        code: fresh.codeFor(expiresAt, teamInviteTag(teamId)),
        invite: { id: invite.id, expiresAt, computers: Object.keys(at) },
        computerId: first.computerId,
        localId: first.localId,
        missed,
        invites: invites.map((each) => ({ id: each.id, expiresAt: each.expiresAt, computers: Object.keys(each.at) })),
      };
    });
  }

  inviteWithdraw(teamId: string, inviteId: string): Promise<TeamInviteWithdrawResult> {
    return this.action(async () => {
      const stored = await this.teamOf(teamId);
      if (stored === null) return { ok: false, failure: "not-found", detail: `no team ${teamId}` };
      const invite = stored.invites.find((each) => each.id === inviteId);
      const config = await this.config();
      const left: Record<string, string> = {};
      for (const [computerId, perComputer] of Object.entries(invite?.at ?? {})) {
        const host = config.hosts.find((each) => each.id === stored.hosts[computerId]);
        try {
          if (host === undefined) throw new Error("not on this device");
          await this.call(host, "invite-withdraw", { identityId: stored.me, inviteId: perComputer });
        } catch {
          left[computerId] = perComputer;
        }
      }
      const invites = stored.invites.flatMap((each) => (each.id !== inviteId ? [each] : Object.keys(left).length > 0 ? [{ ...each, at: left }] : []));
      const withdrawn: InviteFact[] = invite?.key === undefined ? [] : [{ key: invite.key, state: "withdrawn", expiresAt: invite.expiresAt, uses: [] }];
      await this.putTeam({ ...stored, invites, closedInvites: mergeInviteFacts([...(stored.closedInvites ?? []), ...withdrawn], this.now()) });
      return { ok: true, invites: invites.map((each) => ({ id: each.id, expiresAt: each.expiresAt, computers: Object.keys(each.at) })) };
    });
  }

  /**
   * 被邀请方：第一台已经用码登记过本机公钥。在那台起一次名（新的 id），读出团队，团队的每台都加进本机（同一个 id）；
   * 别的电脑用同一把临时钥登记本机公钥，登记不上的等队友的 Orbita 把名册（连同我的钥匙）带过去
   */
  join(draft: CloudComputerDraft, name: string): Promise<TeamJoinResult> {
    return this.action(async () => {
      // 邀请的临时钥匙留着：修好或移走 remote.json 之后、开回互联之后同一份码还能接着用
      const read = await this.writable();
      if (!read.ok) return read;
      try {
        return await this.joinInner(read.config, draft, name);
      } finally {
        if (this.interconnect().on()) await this.deps.dropTeamInvite?.();
      }
    });
  }

  private async joinInner(config: RemoteConfig, draft: CloudComputerDraft, name: string): Promise<TeamJoinResult> {
    if (config.hosts.some((host) => sameSshAddress(host.ssh, draft.ssh))) return { ok: false, failure: "duplicate", detail: `${draft.ssh} is already added` };
    const hostId = newHostId();
    const target = { id: hostId, ssh: draft.ssh };
    const keys = await this.keys();
    const identityId = newPersonId();
    let reply: Reply | null;
    try {
      const named: unknown = await this.call(target, "name-set", { identityId, name: name.trim(), keys });
      if (!isObject(named) || named["id"] !== identityId) return { ok: false, failure: "invalid", detail: "name-set returned an unexpected shape" };
      reply = parseReply(await this.call(target, "team-get", { identityId, keys, seedName: migratedTeamName(draft.name), address: draft.ssh }));
    } catch (error) {
      // 刚用码登记上的钥又被拒：只有那边明说这份码被别人先用掉了才说「用过了」，别的（权限、sshd 读的不是这份文件……）照原来
      if (error instanceof HelperTransportError && error.unreachable === "no-key" && (await this.deps.inviteTaken?.(draft.ssh)) === true) {
        return { ok: false, failure: "used", detail: error.detail };
      }
      return { ok: false, ...failureOf(error) };
    }
    if (reply === null) return { ok: false, failure: "invalid", detail: "team-get returned an unexpected shape" };
    const team = reply.team;
    const me = recordView(team).members.find((member) => member.id === identityId);
    if (me === undefined || !isPersonId(me.id)) return { ok: false, failure: "invalid", detail: "the team record does not list me" };
    const firstName = recordView(team).computers.find((computer) => computer.id === reply?.self)?.name ?? draft.name.trim();
    const recorded = await recordedLocally(() =>
      this.writeConfig((now) => {
        const host: RemoteHostConfig = {
          id: hostId,
          name: uniqueName(firstName, new Set(now.hosts.map((each) => each.name))),
          ssh: draft.ssh,
          claudeConfigDir: draft.claudeConfigDir,
          claudePath: null,
          me: { id: me.id, name: me.name },
        };
        return { ...now, hosts: [...now.hosts, host] };
      }, true),
    );
    if (recorded !== null) return recorded;
    const existing = await this.teamOf(team.id);
    await this.putTeam({ record: team, me: identityId, hosts: { ...(existing?.hosts ?? {}), [reply.self]: hostId }, seenAt: this.now(), writer: existing?.writer ?? newTeamComputerId(), invites: existing?.invites ?? [] }, true);
    const saved = await this.teamOf(team.id);
    if (saved === null) return { ok: false, failure: "invalid", detail: "the team was not stored" };
    const withHosts = await this.addMissingHosts(saved);
    const after = await this.config();
    const computers: TeamJoinComputer[] = [{ computerId: reply.self, outcome: "joined" }];
    let sawUsed = false;
    for (const { computerId, host } of this.mappedHosts(withHosts, after)) {
      if (computerId === reply.self) continue;
      if (!this.interconnect().on()) break;
      await this.trustHost(host.ssh, recordFingerprints(team, computerId));
      const redeemed = (await this.deps.redeemTeamInvite?.(host.ssh)) ?? null;
      if (redeemed?.ok === false && redeemed.failure === "used") sawUsed = true;
      computers.push({ computerId, outcome: redeemed?.ok === true ? "joined" : "waiting" });
    }
    for (const computer of recordView(team).computers) {
      if (!computers.some((each) => each.computerId === computer.id)) computers.push({ computerId: computer.id, outcome: "waiting" });
    }
    await this.syncTeamUnlessOff(team.id);
    this.signal(() => this.deps.requestSidebarSync?.());
    if (sawUsed && (await this.teamOf(team.id))?.me !== identityId) {
      await this.changed();
      return { ok: false, failure: "used", detail: "someone else used this invitation first" };
    }
    return { ok: true, teams: await this.changed(), teamId: team.id, computers };
  }

  /** 测试与 fixture 用：直接看缓存 */
  snapshot(): Promise<TeamStoreFile> {
    return this.store.read();
  }
}
