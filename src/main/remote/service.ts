/**
 * 共享工作区的常驻服务：持有最近一次快照，有订阅者时每 5 秒同步一次，变了才推。
 *
 * 订阅按订阅者（IPC 层传 webContents 来）逐个记，不用裸计数——页面重载 / 崩溃不会跑
 * renderer 的清理函数，裸计数会只涨不降（2026-12-05 联合实例实测：Cmd+R 后侧栏卡在
 * 「读取中」直到下一次心跳）。规矩：
 * - 同一个 key 重复订阅不重复计数，但会把当前快照再推它一次（新页面就靠这个立刻有数据）；
 * - 订阅者死了 / 页面导航走了，由 IPC 层监听到后调 unsubscribe（sender destroyed、
 *   主框架 did-start-navigation、render-process-gone）；
 * - 推送逐个发给仍登记着的订阅者，不假设只有一个窗口；
 * - 没有订阅者不轮询；第一个订阅者触发立刻同步 + 开表，最后一个走了就停表。
 *
 * list（IPC）：没配置回 null；同步过就直接回最近快照（轮询在保鲜），没同步过就现同步一次。
 * retry（IPC）：立刻全量同步一次，回新快照。
 * 配置文件每次同步现读：手改 remote.json 不用重启。文件被删 → 推一次 null，之后继续等它回来。
 * 同步去重：上一次还没完就又到点了，共享同一个 Promise（ssh 有连接复用，但没必要叠着跑）。
 *
 * 留言（notes.ts）跟着同一次同步回来：这里按互联电脑缓存上次读到的留言（list 带指纹，没变助手只回 unchanged），
 * 并给每条盖上本机记的看过（<configDir>/remote-notes-seen.json）。标看过（markNotesSeen）不连互联电脑：
 * 记下、重新盖一遍、推给订阅者。
 *
 * 连不上时照样列（2026-12-20）：每台互联电脑同步上时把它那一份存在本机（last-sync.ts）；应用启动后第一次同步拿它当
 * 「上一份」，于是连不上的互联电脑照样列出上次同步到的工作区、会话与留言（标 offline、上次同步于多久前，见
 * source.ts 的 offlineWorkspace）。连上了就整份换成真的，不合并。同步上时顺手清掉本机缓存里这台互联电脑上已经
 * 不在名单里的会话（view-cache.ts 的 pruneHost）。
 */
import { dirname, join } from "node:path";
import type { RemoteNotesSeenArgs } from "../../shared/remote-notes.ts";
import type { RemoteSnapshot, RemoteWorkspace, RemoteWorkspaceRef } from "../../shared/remote-sessions.ts";
import type { CloudUnreachable } from "../../shared/remote-setup.ts";
import { loadRemoteConfig, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { HelperTransportError } from "./helper-client.ts";
import { NotesSeenStore, seenKey, withSeen, type HostNotes } from "./notes.ts";
import type { LastSyncStore } from "./last-sync.ts";
import type { PersonPictureStore } from "./pictures.ts";
import { syncRemote, type HostListing } from "./source.ts";
import type { ViewCache, ViewCacheKey } from "./view-cache.ts";
import { createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";

/** 一台互联电脑最近一次没同步上的原因（细分码 + ssh / 助手的原话，已截断） */
export interface RemoteHostFailure {
  reason: CloudUnreachable;
  detail: string;
}

/** 推送一份快照给一个订阅者（IPC 层实现里自己挡已销毁的 sender） */
export type SnapshotSink = (snapshot: RemoteSnapshot | null) => void;

export interface RemoteServiceDeps {
  /** remote.json 的路径（<configDir>/remote.json） */
  configPath: string;
  exec?: SshExecutor;
  now?: () => number;
  intervalMs?: number;
  /** 测试注入；默认 loadRemoteConfig(configPath) */
  loadConfig?: () => Promise<RemoteConfig | null>;
  /** 内容没变时也推一次的心跳间隔（刷新「上次同步」的显示）；默认 60 秒 */
  heartbeatMs?: number;
  /** 本机记「看过哪些留言」的文件；默认与 remote.json 同目录的 remote-notes-seen.json */
  notesSeenPath?: string;
  /** 每台互联电脑上一次同步到的那份（连不上 / 重启后照样列）；不给 = 只记在内存里（老测试） */
  lastSync?: LastSyncStore | null;
  /** 远程会话的本机缓存：同步上时清掉已经不在名单里的会话；不给 = 不清 */
  viewCache?: ViewCache | null;
  /** 头像图（pictures.ts）：每台互联电脑同步上时对齐我的图、取同事新的图；不给 = 不管图 */
  pictures?: PersonPictureStore | null;
}

export class RemoteService {
  private readonly deps: Required<Omit<RemoteServiceDeps, "loadConfig" | "exec" | "notesSeenPath" | "lastSync" | "viewCache" | "pictures">> & {
    exec: SshExecutor;
    loadConfig: () => Promise<RemoteConfig | null>;
    lastSync: LastSyncStore | null;
    viewCache: ViewCache | null;
    pictures: PersonPictureStore | null;
  };
  /** 本机存的「上次同步」读过了没有（只在启动后第一次同步时当「上一份」用） */
  private storedLoaded = false;
  /** 互联电脑 id → 上次按它清本机缓存时的名单指纹（名单没变不再清） */
  private readonly pruned = new Map<string, string>();
  private snapshot: RemoteSnapshot | null = null;
  /** 区分「还没同步过」与「同步过、结果是 null（配置没了）」 */
  private synced = false;
  /** 上一次推送时的内容指纹与时刻：变了才推；没变太久也推一次心跳（见 doSync） */
  private lastKey: string | null = null;
  private lastPushAt = 0;
  private inFlight: Promise<RemoteSnapshot | null> | null = null;
  /** 最近一次同步完成的时刻（本机钟）；还没同步过是 null。read_others 据此判断快照新不新鲜 */
  private syncedAt: number | null = null;
  /** 主机名 → 最近一次同步没连上的原因；这次连上了就删掉（只给 read_others 说清楚，不进快照） */
  private failures = new Map<string, RemoteHostFailure>();
  /** 订阅者：key 是 IPC 层的 webContents（对象身份），value 是推快照的口子 */
  private readonly subscribers = new Map<object, SnapshotSink>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 各台互联电脑上次读到的留言（键 = host.id）：list 带它的指纹，没变助手不重传 */
  private readonly notesCache = new Map<string, HostNotes>();
  private readonly seen: NotesSeenStore;

  constructor(deps: RemoteServiceDeps) {
    this.seen = new NotesSeenStore(deps.notesSeenPath ?? join(dirname(deps.configPath), "remote-notes-seen.json"));
    this.deps = {
      exec: deps.exec ?? createSystemSshExecutor(),
      now: deps.now ?? (() => Date.now()),
      intervalMs: deps.intervalMs ?? 5000,
      heartbeatMs: deps.heartbeatMs ?? 60_000,
      configPath: deps.configPath,
      loadConfig: deps.loadConfig ?? (() => loadRemoteConfig(deps.configPath)),
      lastSync: deps.lastSync ?? null,
      viewCache: deps.viewCache ?? null,
      pictures: deps.pictures ?? null,
    };
  }

  /** IPC list：没配置 → null；有最近快照 → 直接回；还没同步过 → 现同步 */
  async list(): Promise<RemoteSnapshot | null> {
    const config = await this.deps.loadConfig();
    if (config === null) {
      this.snapshot = null;
      this.synced = true;
      return null;
    }
    if (this.synced) return this.snapshot;
    return this.sync();
  }

  /** IPC retry：立刻全量同步（ref 只是告诉我们用户在哪一组点的；同步本来就是全量的） */
  async retry(_ref: RemoteWorkspaceRef): Promise<RemoteSnapshot | null> {
    const config = await this.deps.loadConfig();
    if (config === null) return null;
    return this.sync();
  }

  /**
   * 订阅：key 标识一个订阅者（webContents）。重复订阅不重复计数；只要已经同步出过
   * 快照，立刻把它只推给这个订阅者——页面重载后的新订阅就靠这一口立刻有数据，
   * 不用等下一次变化或心跳。
   */
  subscribe(key: object, sink: SnapshotSink): void {
    const isNew = !this.subscribers.has(key);
    this.subscribers.set(key, sink);
    if (isNew && this.subscribers.size === 1) {
      void this.sync();
      this.timer = setInterval(() => void this.sync(), this.deps.intervalMs);
      // 不挡进程退出（开发时 Ctrl+C、测试收尾）
      if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
    }
    // 每次订阅都立刻把当前快照推给它（只推给它，不广播）：页面重载 / React 重挂
    // 都靠这一口立刻有数据，不用等下一次变化或心跳
    if (this.synced) sink(this.snapshot);
  }

  /** 退订（手动 unsubscribe IPC，或 IPC 层听到 sender 销毁 / 页面导航）；最后一个走了停表 */
  unsubscribe(key: object): void {
    if (!this.subscribers.delete(key)) return;
    if (this.subscribers.size === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 应用退出 / 测试收尾 */
  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.subscribers.clear();
  }

  /** 订阅者数（测试与日志用） */
  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** 当前快照（对话区服务拿它校验「工作区必须在当前快照里」）；还没同步过是 null */
  get currentSnapshot(): RemoteSnapshot | null {
    return this.synced ? this.snapshot : null;
  }

  /** 当前快照是什么时候同步出来的（本机钟）；还没同步过是 null */
  get lastSyncAt(): number | null {
    return this.syncedAt;
  }

  /** 最近一次同步里没连上的互联电脑（主机名 → 原因）；连上的不在里面 */
  get hostFailures(): ReadonlyMap<string, RemoteHostFailure> {
    return this.failures;
  }

  /** 同步一次；变了才推。并发调用共享同一次同步 */
  sync(): Promise<RemoteSnapshot | null> {
    this.inFlight ??= this.doSync().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * 把一些留言记成看过（打开留言视图时看得见的那些）：只写本机，不连互联电脑。有变化就重新盖一遍看过、推给所有订阅者。
   * 工作区不在快照里、我还没起名：什么都不做
   */
  async markNotesSeen(args: RemoteNotesSeenArgs): Promise<void> {
    const snapshot = this.currentSnapshot;
    const workspace = snapshot?.workspaces.find((candidate) => candidate.host === args.host && candidate.id === args.workspaceId);
    if (snapshot === null || workspace === undefined || workspace.me === null) return;
    const config = await this.deps.loadConfig();
    const host = config?.hosts.find((candidate) => candidate.name === args.host);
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

  /**
   * 启动后第一次同步之前：本机存的每台互联电脑「上次同步」拼成一份「上一份快照」（连不上的照样列）；
   * 顺手删掉 remote.json 里已经没有的互联电脑的那一份。之后不再读（内存里的就是最新的）
   */
  private async storedSnapshot(config: RemoteConfig): Promise<RemoteSnapshot | null> {
    const store = this.deps.lastSync;
    if (store === null || this.storedLoaded) return null;
    this.storedLoaded = true;
    await store.retain(config.hosts.map((host) => host.id)).catch(() => undefined);
    const workspaces: RemoteWorkspace[] = [];
    for (const host of config.hosts) {
      const stored = await store.load(host.id, host.name);
      if (stored !== null) workspaces.push(...stored.workspaces);
    }
    return { workspaces };
  }

  /**
   * 同步上了的互联电脑：它那一份存到本机（后台写）；名单变了就按它清本机缓存里已经不在的会话（后台）。
   * 到了上限的工作区不清（见 view-cache.ts 的 pruneHost）
   */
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

  /** 逐个发给仍登记着的订阅者；一个订阅者的 sink 炸了不拖累别人 */
  private broadcast(snapshot: RemoteSnapshot | null): void {
    for (const sink of this.subscribers.values()) {
      try {
        sink(snapshot);
      } catch (error) {
        console.warn(`[remote] 推快照给一个订阅者失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async doSync(): Promise<RemoteSnapshot | null> {
    let config: RemoteConfig | null;
    try {
      config = await this.deps.loadConfig();
    } catch (error) {
      // 读配置本身失败（磁盘错误等）：保留现状，本轮不推
      console.warn(`[remote] 读 remote.json 失败：${error instanceof Error ? error.message : String(error)}`);
      return this.snapshot;
    }
    if (config === null) {
      if (!this.synced || this.snapshot !== null) {
        this.snapshot = null;
        this.synced = true;
        this.lastKey = null; // 配置回来时下一份快照算「变了」，要推
        this.broadcast(null);
      }
      return null;
    }
    let next: RemoteSnapshot;
    const failures = new Map<string, RemoteHostFailure>();
    const listed: { host: RemoteHostConfig; listing: readonly HostListing[] }[] = [];
    const now = this.deps.now();
    try {
      next = await syncRemote(this.deps.exec, {
        config,
        now,
        previous: this.snapshot ?? (await this.storedSnapshot(config)),
        onHostSynced: (host, listing) => listed.push({ host, listing }),
        onHostFailure: (host, failure) => {
          failures.set(
            host.name,
            failure instanceof HelperTransportError
              ? { reason: failure.unreachable, detail: failure.detail }
              : { reason: "unknown", detail: (failure instanceof Error ? failure.message : String(failure)).slice(0, 200) },
          );
        },
        notesCache: this.notesCache,
        ...(this.deps.pictures === null ? {} : { pictures: this.deps.pictures }),
      });
      this.remember(next, now, listed);
      await this.seen.load();
      next = withSeen(next, config, this.seen);
    } catch (error) {
      // syncRemote 内部已按主机兜错，走到这说明是没想到的 bug：保留现状，本轮不推，
      // 别让定时器每 5 秒抛一次未处理的 rejection
      console.warn(`[remote] 同步出错了：${error instanceof Error ? error.message : String(error)}`);
      return this.snapshot;
    }
    this.failures = failures;
    this.syncedAt = now;
    const changed = !this.synced || contentKey(next) !== this.lastKey;
    // 内容没变就不推——但 syncedAt 每次同步都在走，光靠它会每 5 秒推一次空更新；
    // 太久没推就推一次心跳，让界面上的「上次同步于…」不落灰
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

/** 一台互联电脑一个工作区里列出来的会话 → 本机缓存的键（与 chat-service 打开时的口径一致） */
function cacheKeysOf(hostId: string, workspace: RemoteWorkspace): ViewCacheKey[] {
  return workspace.sessions.map((session) => ({ hostId, dir: workspace.dir, sessionId: session.id, linkId: session.origin?.linkId ?? null }));
}

/** 内容指纹：连接时刻（syncedAt / triedAt）每次同步都变，不参与「变没变」的判断 */
function contentKey(snapshot: RemoteSnapshot): string {
  return JSON.stringify({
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
    })),
  });
}
