/**
 * 订阅按订阅者（webContents）逐个记，不用裸计数：页面重载 / 崩溃不会跑 renderer 的清理函数，
 * 裸计数会只涨不降。没有订阅者不轮询；remote.json 里一台互联电脑都没有也不轮询，
 * 直到本进程写了 remote.json（加了第一台）或有人要一次同步。
 */
import { dirname, join } from "node:path";
import type { RemoteNotesSeenArgs } from "../../shared/remote-notes.ts";
import type { RemoteSnapshot, RemoteWorkspace, RemoteWorkspaceRef } from "../../shared/remote-sessions.ts";
import type { CloudUnreachable } from "../../shared/remote-setup.ts";
import { findRemoteHost, loadRemoteConfig, onRemoteConfigWritten, readRemoteConfigState, renamedOf, sameHostIn, type RemoteConfig, type RemoteConfigState, type RemoteHostConfig } from "./config.ts";
import { HelperTransportError } from "./helper-client.ts";
import { NotesSeenStore, seenKey, withSeen, type HostNotes } from "./notes.ts";
import type { LastSyncStore } from "./last-sync.ts";
import { LocalTurns, type LocalTurnRef, type LocalTurnState } from "./local-turns.ts";
import type { PersonPictureStore } from "./pictures.ts";
import { syncRemote, type HostListing, type HostProbed, type HostUnlisted } from "./source.ts";
import type { ViewCache, ViewCacheKey } from "./view-cache.ts";
import { createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";
import { ALWAYS_ON, interconnectActive, type InterconnectSwitch } from "./interconnect-switch.ts";

/** 一台互联电脑最近一次没同步上的原因（细分码 + ssh / 助手的原话，已截断） */
export interface RemoteHostFailure {
  reason: CloudUnreachable;
  detail: string;
}

/** 一台同步上了的互联电脑列出了什么 */
export interface HostListed {
  hostId: string;
  listing: readonly HostListing[];
  unlisted: HostUnlisted;
  /** 这一轮逐条问的会话在不在（问了才有；老助手不答：null） */
  probed: HostProbed | null;
}

/** IPC 层的实现里自己挡已销毁的 sender */
export type SnapshotSink = (snapshot: RemoteSnapshot | null) => void;

export interface RemoteServiceDeps {
  configPath: string;
  exec?: SshExecutor;
  now?: () => number;
  intervalMs?: number;
  loadConfig?: () => Promise<RemoteConfig | null>;
  /** 同步与 list 的那一次读：内容与读不读得出来（快照带 configUnreadable）出自同一次读；给了 loadConfig 而没给它 = 总读得出来 */
  readConfig?: () => Promise<RemoteConfigState>;
  /** 内容没变时也推一次的心跳间隔（刷新「上次同步」的显示） */
  heartbeatMs?: number;
  notesSeenPath?: string;
  /** 不给 = 只记在内存里 */
  lastSync?: LastSyncStore | null;
  /** 不给 = 不清 */
  viewCache?: ViewCache | null;
  /** 不给 = 不管图 */
  pictures?: PersonPictureStore | null;
  /** 只报 ssh 本身没连上的，助手报错不算 */
  onHostUnreachable?: (hostId: string, cause: { reason: CloudUnreachable; detail: string }) => void;
  /** 这一轮同步连上了的每一台 */
  onHostReached?: (host: RemoteHostConfig) => void;
  /** 这一轮同步上了的那几台各自列出了什么、没同步上的是哪几台（at = 这一轮开始的时刻）；同步到一半关了互联的那一轮不报 */
  onHostsListed?: (listed: readonly HostListed[], at: number, failed: readonly string[]) => void;
  /** 每一轮同步顺带逐条问的会话（键 = host.id）；不给 = 不问 */
  probeIds?: () => Promise<ReadonlyMap<string, readonly string[]>>;
  /** 不给 = 一直开着 */
  interconnect?: InterconnectSwitch;
}

function okState(config: RemoteConfig | null): RemoteConfigState {
  return config === null ? { state: "missing" } : { state: "ok", config };
}

function readOf(read: RemoteConfigState): { config: RemoteConfig | null; unreadable: boolean } {
  if (read.state === "missing") return { config: null, unreadable: false };
  return read.state === "ok" ? { config: read.config, unreadable: false } : { config: read.partial, unreadable: true };
}

export class RemoteService {
  private readonly deps: Required<Omit<RemoteServiceDeps, "loadConfig" | "readConfig" | "exec" | "notesSeenPath" | "lastSync" | "viewCache" | "pictures" | "onHostUnreachable" | "onHostReached" | "onHostsListed" | "probeIds" | "interconnect">> & {
    exec: SshExecutor;
    probeIds: () => Promise<ReadonlyMap<string, readonly string[]>>;
    onHostsListed: (listed: readonly HostListed[], at: number, failed: readonly string[]) => void;
    onHostUnreachable: (hostId: string, cause: { reason: CloudUnreachable; detail: string }) => void;
    onHostReached: (host: RemoteHostConfig) => void;
    loadConfig: () => Promise<RemoteConfig | null>;
    readConfig: () => Promise<RemoteConfigState>;
    lastSync: LastSyncStore | null;
    viewCache: ViewCache | null;
    pictures: PersonPictureStore | null;
    interconnect: InterconnectSwitch;
  };
  /** 只在启动后第一次同步时当「上一份」用 */
  private storedLoaded = false;
  /** 互联电脑 id → 上次按它清本机缓存时的名单指纹（名单没变不再清） */
  private readonly pruned = new Map<string, string>();
  private snapshot: RemoteSnapshot | null = null;
  /** 区分「还没同步过」与「同步过、结果是 null（配置没了）」 */
  private synced = false;
  private lastKey: string | null = null;
  private lastPushAt = 0;
  private inFlight: Promise<RemoteSnapshot | null> | null = null;
  /** 在飞的那次开始得早、可能没看到刚发生的事：它落定后紧接着再同步一次 */
  private again: Promise<RemoteSnapshot | null> | null = null;
  private readonly local = new LocalTurns();
  /** 本机钟；还没同步过是 null */
  private syncedAt: number | null = null;
  /** 只给 read_others 说清楚，不进快照 */
  private failures = new Map<string, RemoteHostFailure>();
  /** key 按对象身份区分订阅者 */
  private readonly subscribers = new Map<object, SnapshotSink>();
  /** 主进程里跟着快照走的（不算订阅者：不因为它就轮询） */
  private readonly observers = new Set<SnapshotSink>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 键 = host.id；list 带它的指纹，没变助手不重传 */
  private readonly notesCache = new Map<string, HostNotes>();
  private readonly seen: NotesSeenStore;
  private readonly unwatchConfig: () => void;
  /** 上一次读 remote.json 失败的那句：一样的失败每 5 秒一拍，只记一次 */
  private readFailure: string | null = null;
  private readonly unwatchSwitch: () => void;

  constructor(deps: RemoteServiceDeps) {
    const injected = deps.loadConfig;
    this.seen = new NotesSeenStore(deps.notesSeenPath ?? join(dirname(deps.configPath), "remote-notes-seen.json"));
    this.deps = {
      exec: deps.exec ?? createSystemSshExecutor(),
      now: deps.now ?? (() => Date.now()),
      intervalMs: deps.intervalMs ?? 5000,
      heartbeatMs: deps.heartbeatMs ?? 60_000,
      configPath: deps.configPath,
      loadConfig: deps.loadConfig ?? (() => loadRemoteConfig(deps.configPath)),
      readConfig:
        deps.readConfig ??
        (injected !== undefined ? async () => okState(await injected()) : () => readRemoteConfigState(deps.configPath)),
      lastSync: deps.lastSync ?? null,
      viewCache: deps.viewCache ?? null,
      pictures: deps.pictures ?? null,
      onHostUnreachable: deps.onHostUnreachable ?? (() => undefined),
      onHostReached: deps.onHostReached ?? (() => undefined),
      onHostsListed: deps.onHostsListed ?? (() => undefined),
      probeIds: deps.probeIds ?? (async () => new Map()),
      interconnect: deps.interconnect ?? ALWAYS_ON,
    };
    this.unwatchConfig = onRemoteConfigWritten(deps.configPath, () => {
      if (this.subscribers.size > 0 && this.timer === null) void this.sync();
    });
    // 关了不用另外停：下一拍的同步看到关着就把定时器撤掉
    this.unwatchSwitch = this.deps.interconnect.onChange((on) => {
      if (on && this.subscribers.size > 0) void this.sync();
    });
  }

  async list(): Promise<RemoteSnapshot | null> {
    if (!this.deps.interconnect.on()) return this.snapshot;
    const { config, unreadable } = readOf(await this.deps.readConfig());
    if (config === null) {
      this.snapshot = null;
      this.synced = true;
      return null;
    }
    // 人点开设置 › 互联、侧栏的互联、共享菜单时走这里：本机重读一次 remote.json 读不读得出来，跟快照对不上才同步（不加计时器）
    if (this.synced && this.snapshot !== null && unreadable === (this.snapshot.configUnreadable === true)) return this.snapshot;
    return this.sync();
  }

  /** ref 不影响：同步本来就是全量的 */
  async retry(_ref: RemoteWorkspaceRef): Promise<RemoteSnapshot | null> {
    if (!this.deps.interconnect.on()) return this.snapshot;
    const config = await this.deps.loadConfig();
    if (config === null) return null;
    return this.sync();
  }

  /** 重复订阅不重复计数，但立刻把当前快照只推给它：页面重载后的新订阅靠这一口立刻有数据。 */
  subscribe(key: object, sink: SnapshotSink): void {
    const isNew = !this.subscribers.has(key);
    this.subscribers.set(key, sink);
    if (isNew && this.subscribers.size === 1) void this.sync();
    if (this.synced) sink(this.snapshot);
  }

  private pace(hasHosts: boolean): void {
    if (interconnectActive(this.deps.interconnect.on(), hasHosts) && this.subscribers.size > 0) {
      if (this.timer !== null) return;
      this.timer = setInterval(() => void this.sync(), this.deps.intervalMs);
      // 不挡进程退出（开发时 Ctrl+C、测试收尾）
      if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
    } else if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  observe(sink: SnapshotSink): () => void {
    this.observers.add(sink);
    return () => this.observers.delete(sink);
  }

  unsubscribe(key: object): void {
    if (!this.subscribers.delete(key)) return;
    if (this.subscribers.size === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.subscribers.clear();
    this.unwatchConfig();
    this.unwatchSwitch();
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** 对话区服务拿它校验「工作区必须在当前快照里」 */
  get currentSnapshot(): RemoteSnapshot | null {
    return this.synced ? this.snapshot : null;
  }

  get lastSyncAt(): number | null {
    return this.syncedAt;
  }

  get hostFailures(): ReadonlyMap<string, RemoteHostFailure> {
    return this.failures;
  }

  /** 并发调用共享同一次同步 */
  sync(): Promise<RemoteSnapshot | null> {
    this.inFlight ??= this.doSync().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * 刚改了互联电脑上的东西（发了一句、登记 / 移除了工作区）：要一份在这之后才开始的同步。
   * 正在飞的那次不算——它开始得早，结果可能还是改之前的
   */
  syncSoon(): Promise<RemoteSnapshot | null> {
    const flying = this.inFlight;
    if (flying === null) return this.sync();
    this.again ??= flying
      .catch(() => null)
      .then(() => {
        this.again = null;
        return this.sync();
      });
    return this.again;
  }

  /** 这台电脑刚知道我的一条会话的回合起止：立刻盖到手上的快照上推出去，不等同步 */
  noteTurn(ref: LocalTurnRef, state: LocalTurnState, turnId: string | null): void {
    if (!this.local.note(ref, state, turnId, this.deps.now())) return;
    const current = this.snapshot;
    if (!this.synced || current === null) return;
    const next = this.local.apply(current, null, this.deps.now());
    if (next === current) return;
    this.snapshot = next;
    this.lastKey = contentKey(next);
    this.lastPushAt = this.deps.now();
    this.broadcast(next);
  }

  /** 只写本机，不连互联电脑。 */
  async markNotesSeen(args: RemoteNotesSeenArgs): Promise<void> {
    const snapshot = this.currentSnapshot;
    const workspace = snapshot?.workspaces.find((candidate) => sameHostIn(snapshot, candidate.host, args.host) && candidate.id === args.workspaceId);
    if (snapshot === null || workspace === undefined || workspace.me === null) return;
    const config = await this.deps.loadConfig();
    const host = findRemoteHost(config, workspace.host);
    if (config === null || host === undefined) return;
    const known = new Set(workspace.notes.items.map((note) => note.id));
    if (!(await this.seen.mark(seenKey(host.id, workspace.me), args.noteIds.filter((id) => known.has(id))))) return;
    // 等着的同步可能正要换快照：以此刻手上最新的为准再盖一遍
    const latest = this.snapshot;
    if (latest === null) return;
    this.snapshot = withSeen(latest, config, this.seen);
    this.lastKey = contentKey(this.snapshot);
    this.lastPushAt = this.deps.now();
    this.broadcast(this.snapshot);
  }

  /** 只在启动后第一次同步前读一次，之后内存里的就是最新的。读到一半关了：删到哪停在哪、这次读的不算，开回来那一轮再读 */
  private async storedSnapshot(config: RemoteConfig): Promise<RemoteSnapshot | null> {
    const store = this.deps.lastSync;
    const live = (): boolean => this.deps.interconnect.on();
    if (store === null || this.storedLoaded || !live()) return null;
    await store.retain(config.hosts.map((host) => host.id), live).catch(() => undefined);
    const workspaces: RemoteWorkspace[] = [];
    for (const host of config.hosts) {
      const stored = await store.load(host.id, host.name, live);
      if (stored !== null) workspaces.push(...stored.workspaces);
    }
    if (!live()) return null;
    this.storedLoaded = true;
    return { workspaces };
  }

  /** 到了上限的工作区不清（见 view-cache.ts 的 pruneHost） */
  private remember(next: RemoteSnapshot, syncedAt: number, listed: readonly { host: RemoteHostConfig; listing: readonly HostListing[] }[]): void {
    for (const { host, listing } of listed) {
      const workspaces = next.workspaces.filter((workspace) => workspace.host === host.name);
      if (this.deps.lastSync !== null) void this.deps.lastSync.save(host.id, syncedAt, workspaces);
      const cache = this.deps.viewCache;
      if (cache === null) continue;
      const byDir = listing.map((entry) => {
        const workspace = workspaces.find((candidate) => candidate.dir === entry.dir);
        return { dir: entry.dir, capped: entry.capped, keys: workspace === undefined ? [] : cacheKeysOf(host.id, workspace) };
      });
      const key = JSON.stringify(byDir);
      if (this.pruned.get(host.id) === key) continue;
      this.pruned.set(host.id, key);
      void cache.pruneHost(host.id, byDir).catch((error: unknown) => {
        console.warn(`[remote] 清本机缓存失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  /** 一个订阅者的 sink 炸了不拖累别人 */
  private broadcast(snapshot: RemoteSnapshot | null): void {
    for (const sink of [...this.subscribers.values(), ...this.observers]) {
      try {
        sink(snapshot);
      } catch (error) {
        console.warn(`[remote] 推快照给一个订阅者失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async doSync(): Promise<RemoteSnapshot | null> {
    if (!this.deps.interconnect.on()) {
      this.pace(false);
      return this.snapshot;
    }
    let config: RemoteConfig | null;
    let unreadable: boolean;
    try {
      ({ config, unreadable } = readOf(await this.deps.readConfig()));
    } catch (error) {
      // 读配置本身失败（磁盘错误、杀毒软件一时占着等）：保留现状，本轮不推；读不出不等于没配，轮询照旧
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.readFailure) console.warn(`[remote] 读 remote.json 失败：${message}`);
      this.readFailure = message;
      this.pace(true);
      return this.snapshot;
    }
    this.readFailure = null;
    // 读不出来时照样轮询：修好之后下一轮就换回真的内容
    this.pace(config !== null && (config.hosts.length > 0 || unreadable));
    if (config === null) {
      if (!this.synced || this.snapshot !== null) {
        this.snapshot = null;
        this.synced = true;
        this.lastKey = null;
        this.broadcast(null);
      }
      return null;
    }
    let next: RemoteSnapshot;
    const failures = new Map<string, RemoteHostFailure>();
    const listed: { host: RemoteHostConfig; listing: readonly HostListing[]; unlisted: HostUnlisted; probed: HostProbed | null }[] = [];
    const failedHosts: string[] = [];
    const now = this.deps.now();
    try {
      const probe = await this.deps.probeIds().catch((error: unknown) => {
        console.warn(`[remote] 取要逐条问的会话失败：${error instanceof Error ? error.message : String(error)}`);
        return new Map<string, readonly string[]>();
      });
      next = await syncRemote(this.deps.exec, {
        config,
        now,
        previous: this.snapshot ?? (await this.storedSnapshot(config)),
        probe,
        onHostSynced: (host, listing, unlisted, probed) => listed.push({ host, listing, unlisted, probed }),
        onHostFailure: (host, failure) => {
          failedHosts.push(host.id);
          if (failure instanceof HelperTransportError && this.deps.interconnect.on()) this.deps.onHostUnreachable(host.id, { reason: failure.unreachable, detail: failure.detail });
          failures.set(
            host.name,
            failure instanceof HelperTransportError
              ? { reason: failure.unreachable, detail: failure.detail }
              : { reason: "unknown", detail: (failure instanceof Error ? failure.message : String(failure)).slice(0, 200) },
          );
        },
        notesCache: this.notesCache,
        ...(this.deps.pictures === null ? {} : { pictures: this.deps.pictures }),
        live: () => this.deps.interconnect.on(),
      });
      // 同步到一半关了互联：这一轮问到的一样都不落（缓存、看到过的、连上过的）
      if (!this.deps.interconnect.on()) return this.snapshot;
      this.remember(next, now, listed);
      for (const { host } of listed) this.deps.onHostReached(host);
      await this.seen.load();
      next = withSeen(next, config, this.seen);
      const renamed = renamedOf(config);
      if (renamed !== undefined) next = { ...next, renamed };
      next = this.local.apply(next, now, this.deps.now());
      if (unreadable) next = { ...next, configUnreadable: true };
    } catch (error) {
      // syncRemote 内部已按主机兜错，走到这说明是没想到的 bug；别让定时器每 5 秒抛一次未处理的 rejection
      console.warn(`[remote] 同步出错了：${error instanceof Error ? error.message : String(error)}`);
      return this.snapshot;
    }
    // 同步到一半关了互联：这一轮的结果（多半是被挡下的「连不上」）不算数
    if (!this.deps.interconnect.on()) return this.snapshot;
    if (listed.length > 0 || failedHosts.length > 0) {
      this.deps.onHostsListed(listed.map(({ host, listing, unlisted, probed }) => ({ hostId: host.id, listing, unlisted, probed })), now, failedHosts);
    }
    this.failures = failures;
    this.syncedAt = now;
    const changed = !this.synced || contentKey(next) !== this.lastKey;
    // syncedAt 每次同步都在走，不能拿它判断变没变；太久没推就推一次心跳，让「上次同步于…」不落灰
    const heartbeatDue = this.deps.now() - this.lastPushAt >= this.deps.heartbeatMs;
    this.snapshot = next;
    this.synced = true;
    this.lastKey = contentKey(next);
    if (changed || heartbeatDue) {
      this.lastPushAt = this.deps.now();
      this.broadcast(next);
    }
    return next;
  }
}

/** 与 chat-service 打开时的口径一致 */
function cacheKeysOf(hostId: string, workspace: RemoteWorkspace): ViewCacheKey[] {
  return workspace.sessions.map((session) => ({ hostId, dir: workspace.dir, sessionId: session.id, linkId: session.origin?.linkId ?? null }));
}

/** 连接时刻（syncedAt / triedAt）每次同步都变，不参与「变没变」的判断 */
function contentKey(snapshot: RemoteSnapshot): string {
  return JSON.stringify({
    configUnreadable: snapshot.configUnreadable === true,
    renamed: snapshot.renamed ?? null,
    workspaces: snapshot.workspaces.map((workspace) => ({
      host: workspace.host,
      dir: workspace.dir,
      name: workspace.name,
      me: workspace.me,
      missing: workspace.missing === true,
      status: workspace.connection.status,
      reason: workspace.connection.status === "offline" ? workspace.connection.reason : null,
      sessions: workspace.sessions,
      notes: workspace.notes,
      attached: workspace.attached ?? null,
    })),
  });
}
