/**
 * 共享工作区的真实数据源：配置（主机 + 我在各台上的身份 id）→ 每台主机 ensureHelper + list → RemoteSnapshot。
 *
 * 身份按互联电脑各算各的（2026-12-18）：list 带上本机记着的这台上的身份 id，助手按互联电脑上的名册查回「我」
 * （名册里没有 = 没起名 = 工作区的 me 为 null，界面只给起名入口）。不再按 Tailscale 查、不拿主机名兜底。
 *
 * 工作区名单在服务器上（~/.orbita-shared/workspaces.json，助手 list 自己读）：配了同一台主机的
 * 人看到同一份名单、同一个名字。名单里登记的目录已经不存在时助手照样回（missing 标记），
 * 这里原样透传，不悄悄吞掉。
 *
 * 连不上（HelperTransportError）或助手坏了（HelperCallError）：这台主机的所有工作区标 offline、
 * 带上次同步到的那份会话与留言（契约：offline 不清空；上一份可以来自本机存的「上次同步」，见 last-sync.ts，
 * 应用重启后连不上也列得出来）；别的主机不受影响（并行同步、各自标状态）。连不上时的会话一律不说「在跑 / 在等」
 * （offlineWorkspace：2026-12-20 定的口径——旧名单里不许有看着像此刻的状态），出错的照旧标出错（那是已经发生过的事）。
 * 「waiting 超 24 小时降 idle」在这里做（任务书口径）。
 *
 * 助手回的 JSON 过了 ssh 与进程边界，在这里再校验一遍形状才进契约类型。
 *
 * 镜像会话（别人本机会话的只读副本，2026-12-19）：助手 list 每个共享工作区另回 mirrors（只读过 link.json 与 meta），
 * 这里翻成带 origin 的摘要、与 Claude Code 会话排在同一张表里（侧栏按 author.id 归人，主人的副本与他的云端会话同组）：
 * - 本机自己共享上去的（remote.json 的 links 里 computerId 是这台的）不进快照——它们就在本地工作区里；
 * - 时刻是互联电脑的钟：按这次 list 回的 now 量出钟差（取整到 10 秒），换到本机钟；
 * - 主人在线 = 互联电脑钟上离他最近一次推送 / 心跳不到 MIRROR_OWNER_ONLINE_MS；不在线（或这台互联电脑连不上、沿用旧快照）
 *   时 state 一律 idle——绝不在主人不在的时候说「在跑」。
 *
 * 留言（2026-12-19，notes.ts）：同一次 list 带回来，不另调助手。list 带上次的留言文件指纹（按互联电脑缓存在 notesCache），
 * 没变时助手只回 unchanged、这里沿用；名字按 list 每次都回的名册现查；时刻同副本按钟差换到本机钟。连不上的互联电脑
 * 沿用上次同步到的那份（同会话列表）。
 */
import { isLinkId, isReadableMirrorFormat } from "../../shared/cloud-mirror.ts";
import type {
  RemoteAuthor,
  RemoteOfflineReason,
  RemoteSessionState,
  RemoteSessionSummary,
  RemoteSnapshot,
  RemoteWorkspace,
} from "../../shared/remote-sessions.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperTransportError } from "./helper-client.ts";
import { cloudSkew, ownerOnline } from "./mirror-read.ts";
import { parseHelperNotes, parseHelperPeople, workspaceNotes, type HostNotes } from "./notes.ts";
import type { PersonPictureStore } from "./pictures.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { parseAuthor } from "./transcript.ts";

/** waiting 超过 24 小时没动 → idle（任务书口径；纯函数，测试直接喂） */
export const STALE_WAITING_MS = 24 * 60 * 60 * 1000;

export function downgradeStaleWaiting<T extends { state: RemoteSessionState; lastActiveAt: number }>(session: T, now: number): T {
  if (session.state === "waiting" && now - session.lastActiveAt > STALE_WAITING_MS) {
    return { ...session, state: "idle" };
  }
  return session;
}

const SESSION_STATES: readonly string[] = ["running", "waiting", "failed", "idle"];
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 助手回的单个会话（还没挂 host / dir —— 那两个由所属工作区决定） */
interface HelperSession {
  id: string;
  title: string;
  state: RemoteSessionState;
  lastActiveAt: number;
  author: RemoteAuthor | null;
  /** 智能体交给互联电脑的（助手只在是的时候回 byAgent: true；老助手不回） */
  byAgent: boolean;
}

function parseHelperSession(raw: unknown): HelperSession | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const title = Reflect.get(raw, "title");
  const state = Reflect.get(raw, "state");
  const lastActiveAt = Reflect.get(raw, "lastActiveAt");
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (typeof title !== "string" || title === "") return null;
  if (typeof state !== "string" || !SESSION_STATES.includes(state)) return null;
  if (typeof lastActiveAt !== "number" || !Number.isFinite(lastActiveAt)) return null;
  return {
    id,
    title,
    state: state as RemoteSessionState,
    lastActiveAt,
    author: parseAuthor(Reflect.get(raw, "author")),
    byAgent: Reflect.get(raw, "byAgent") === true,
  };
}

/** 助手回的一条副本摘要（时刻是互联电脑的钟） */
interface HelperMirror {
  id: string;
  linkId: string;
  owner: RemoteAuthor | null;
  title: string;
  readable: boolean;
  changedAt: number;
  syncedAt: number;
  aliveAt: number;
  running: boolean;
  /** 主人在本机归档了它（老助手不回这个键 = 没归档） */
  archived: boolean;
}

const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function cloudTime(raw: object, key: string): number | null {
  const value: unknown = Reflect.get(raw, key);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseHelperMirror(raw: unknown): HelperMirror | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const linkId: unknown = Reflect.get(raw, "linkId");
  const title: unknown = Reflect.get(raw, "title");
  const format: unknown = Reflect.get(raw, "format");
  const changedAt = cloudTime(raw, "changedAt");
  const syncedAt = cloudTime(raw, "syncedAt");
  const aliveAt = cloudTime(raw, "aliveAt");
  if (typeof id !== "string" || !LOWER_UUID_RE.test(id) || !isLinkId(linkId) || typeof title !== "string") return null;
  if (changedAt === null || syncedAt === null || aliveAt === null) return null;
  if (typeof format !== "object" || format === null) return null;
  const formatName: unknown = Reflect.get(format, "name");
  const formatVersion: unknown = Reflect.get(format, "version");
  const readable =
    typeof formatName === "string" &&
    typeof formatVersion === "number" &&
    isReadableMirrorFormat({ name: formatName, version: formatVersion });
  // 主人必须是名册里的人、且就是 link.json 的 ownerId（防一个回错了的助手把副本挂到别人名下）
  const owner = parseAuthor(Reflect.get(raw, "owner"));
  const ownerId: unknown = Reflect.get(raw, "ownerId");
  return {
    id,
    linkId,
    owner: owner !== null && owner.id === ownerId ? owner : null,
    title,
    readable,
    changedAt,
    syncedAt,
    aliveAt,
    running: Reflect.get(raw, "running") === true,
    archived: Reflect.get(raw, "archived") === true,
  };
}

interface HelperWorkspace {
  id: string;
  dir: string;
  name: string;
  missing: boolean;
  sessions: HelperSession[];
  mirrors: HelperMirror[];
}

function parseHelperWorkspace(raw: unknown): HelperWorkspace | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const dir = Reflect.get(raw, "dir");
  const name = Reflect.get(raw, "name");
  if (typeof id !== "string" || id === "") return null;
  if (typeof dir !== "string" || !dir.startsWith("/")) return null;
  if (typeof name !== "string" || name === "") return null;
  const rawSessions = Reflect.get(raw, "sessions");
  const sessions: HelperSession[] = [];
  for (const entry of Array.isArray(rawSessions) ? rawSessions : []) {
    const session = parseHelperSession(entry);
    if (session !== null) sessions.push(session);
  }
  const rawMirrors = Reflect.get(raw, "mirrors");
  const mirrors: HelperMirror[] = [];
  for (const entry of Array.isArray(rawMirrors) ? rawMirrors : []) {
    const mirror = parseHelperMirror(entry);
    if (mirror !== null) mirrors.push(mirror);
  }
  return { id, dir, name, missing: Reflect.get(raw, "missing") === true, sessions, mirrors };
}

export interface RemoteSyncInput {
  config: RemoteConfig;
  now: number;
  /** 上一次同步到的快照（离线时保留会话与「我」用）；从没同步过是 null */
  previous: RemoteSnapshot | null;
  /**
   * 一台主机这次没同步上时调（失败原样给）。快照里只有粗的离线码，而且从没连上过的主机在快照里一个工作区都没有；
   * read_others 要说清「哪台连不上、为什么」，RemoteService 用它记下细分原因（不进快照、不进 IPC）
   */
  onHostFailure?: (host: RemoteHostConfig, failure: unknown) => void;
  /**
   * 各台互联电脑上次读到的留言（键 = remote.json 的 host.id）：list 带它的指纹，没变就沿用。
   * 这里就地更新；不给 = 每次都要全量
   */
  notesCache?: Map<string, HostNotes>;
  /**
   * 一台主机这次同步上了时调：它各个共享工作区的会话是不是列全了（助手每个工作区最多回 500 条 Claude Code 会话、
   * 500 条副本，到了上限就可能有还在的没列出来）。本机缓存按它清掉「已经不在」的会话（只清列全了的工作区）
   */
  onHostSynced?: (host: RemoteHostConfig, listing: readonly HostListing[]) => void;
  /** 头像图：每台互联电脑 list 之后，我的图对齐、同事的图按版本号取新的（pictures.ts）；不给 = 不管图 */
  pictures?: Pick<PersonPictureStore, "syncHost">;
}

/** 一台主机同步上时，一个共享工作区的名单是否完整（列出来的会话 / 副本都没到助手的上限） */
export interface HostListing {
  dir: string;
  /** 会话或副本有一样到了上限：没列出来的不等于不在 */
  capped: boolean;
}

/** 助手 list 每个共享工作区最多回这么多条 Claude Code 会话、这么多条副本（helper.ts 的 MAX_SESSIONS_PER_WORKSPACE） */
const HELPER_LIST_CAP = 500;

/**
 * 连不上的互联电脑上的一个共享工作区（old 是上一次同步到的那份）：标 offline、上次成功同步的时刻照旧；
 * 会话不说「在跑 / 在等」（那是此刻的事，此刻看不到）、副本不说主人在线；出错的照旧（已经发生过的事）。
 * 真实数据源与 fixture 共用
 */
export function offlineWorkspace(old: RemoteWorkspace, triedAt: number, reason: RemoteOfflineReason): RemoteWorkspace {
  return {
    ...old,
    connection: { status: "offline", triedAt, reason, syncedAt: old.connection.syncedAt },
    sessions: old.sessions.map((session) => {
      if (session.origin !== undefined) return { ...session, state: "idle", origin: { ...session.origin, ownerOnline: false } };
      return session.state === "running" || session.state === "waiting" ? { ...session, state: "idle" } : session;
    }),
  };
}

/** 单台主机的一次同步结果 */
interface HostResult {
  /** 名册里的我；null = 没起名（或名册里没有本机记着的 id） */
  me: RemoteAuthor | null;
  workspaces: HelperWorkspace[];
  /** 助手回 list 时互联电脑的钟（老助手不回：null，副本按「主人不在线」算） */
  cloudNow: number | null;
  /** 这台互联电脑的名册（留言的名字按它现查、选收件人用） */
  people: RemoteAuthor[];
  /** 被移除的人（只用于给他们过去的留言署名；老助手不回：空） */
  former: RemoteAuthor[];
  notes: HostNotes;
}

async function syncHost(
  exec: SshExecutor,
  host: RemoteHostConfig,
  cachedNotes: HostNotes | undefined,
  pictures: Pick<PersonPictureStore, "syncHost"> | undefined,
): Promise<HostResult> {
  const helperPath = await ensureHelper(exec, host.ssh);
  const args = {
    ...(host.me === null ? {} : { identityId: host.me.id }),
    ...(cachedNotes === undefined || cachedNotes.sig === "" ? {} : { notesSig: cachedNotes.sig }),
  };
  const data = await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "list", args });
  const rawWorkspaces = typeof data === "object" && data !== null ? Reflect.get(data, "workspaces") : null;
  const workspaces: HelperWorkspace[] = [];
  for (const raw of Array.isArray(rawWorkspaces) ? rawWorkspaces : []) {
    const workspace = parseHelperWorkspace(raw);
    if (workspace !== null) workspaces.push(workspace);
  }
  const me = typeof data === "object" && data !== null ? parseAuthor(Reflect.get(data, "me")) : null;
  // 助手回的「我」必须就是本机记着的那个 id（防一个回错了的助手把别人当成我）
  const cloudNow = typeof data === "object" && data !== null ? cloudTime(data, "now") : null;
  const people = parseHelperPeople(typeof data === "object" && data !== null ? Reflect.get(data, "people") : null);
  const former = parseHelperPeople(typeof data === "object" && data !== null ? Reflect.get(data, "former") : null);
  const notes = parseHelperNotes(typeof data === "object" && data !== null ? Reflect.get(data, "notes") : null, cachedNotes);
  await pictures?.syncHost(exec, host, helperPath, typeof data === "object" && data !== null ? Reflect.get(data, "people") : null);
  return { me: me !== null && me.id === host.me?.id ? me : null, workspaces, cloudNow, people, former, notes };
}

function toSummary(hostName: string, workspaceDir: string, session: HelperSession, now: number): RemoteSessionSummary {
  return {
    host: hostName,
    dir: workspaceDir,
    id: session.id,
    title: session.title,
    author: session.author,
    state: downgradeStaleWaiting(session, now).state,
    lastActiveAt: session.lastActiveAt,
    ...(session.byAgent ? { byAgent: true as const } : {}),
  };
}

/** 一条副本 → 摘要（时刻换到本机钟；主人不在线时不说在跑） */
function mirrorSummary(
  hostName: string,
  workspaceDir: string,
  mirror: HelperMirror,
  clock: { cloudNow: number | null; skew: number },
): RemoteSessionSummary {
  const online = clock.cloudNow !== null && ownerOnline(mirror.aliveAt, clock.cloudNow);
  return {
    host: hostName,
    dir: workspaceDir,
    id: mirror.id,
    title: mirror.title,
    author: mirror.owner,
    state: online && mirror.running ? "running" : "idle",
    lastActiveAt: mirror.changedAt - clock.skew,
    origin: {
      kind: "mirror",
      linkId: mirror.linkId,
      syncedAt: mirror.syncedAt - clock.skew,
      ownerOnline: online,
      readable: mirror.readable,
      ...(mirror.archived ? { archived: true as const } : {}),
    },
  };
}

/**
 * 全量同步一次。主机之间并行；一台挂了不拖另一台。
 * 「我」按主机各算各的，挂在该主机的每个工作区上（RemoteWorkspace.me）；连不上的主机沿用上次同步到的。
 * 快照里的工作区顺序：主机按配置顺序，各主机内按服务器名单的顺序。
 */
export async function syncRemote(exec: SshExecutor, input: RemoteSyncInput): Promise<RemoteSnapshot> {
  const { config, now, previous, notesCache } = input;
  const byHost = new Map<string, { result: HostResult | null; failure: unknown }>();
  await Promise.all(
    config.hosts.map(async (host) => {
      try {
        const result = await syncHost(exec, host, notesCache?.get(host.id), input.pictures);
        notesCache?.set(host.id, result.notes);
        byHost.set(host.id, { result, failure: null });
      } catch (failure) {
        byHost.set(host.id, { result: null, failure });
      }
    }),
  );
  const workspaces: RemoteWorkspace[] = [];
  for (const host of config.hosts) {
    const synced = byHost.get(host.id);
    if (synced === undefined) continue;
    if (synced.result !== null) {
      const me = synced.result.me?.id ?? null;
      const cloudNow = synced.result.cloudNow;
      const clock = { cloudNow, skew: cloudNow === null ? 0 : cloudSkew(cloudNow, now) };
      // 本机自己共享到这台上的关联：那些会话就在本地工作区里，不再以副本出现一遍
      const ownLinks = new Set(config.links.filter((link) => link.computerId === host.id).map((link) => link.linkId));
      input.onHostSynced?.(
        host,
        synced.result.workspaces.map((workspace) => ({
          dir: workspace.dir,
          capped: workspace.sessions.length >= HELPER_LIST_CAP || workspace.mirrors.length >= HELPER_LIST_CAP,
        })),
      );
      for (const workspace of synced.result.workspaces) {
        const mirrors = workspace.mirrors
          .filter((mirror) => !ownLinks.has(mirror.linkId))
          .map((mirror) => mirrorSummary(host.name, workspace.dir, mirror, clock));
        const sessions = [...workspace.sessions.map((session) => toSummary(host.name, workspace.dir, session, now)), ...mirrors].sort(
          (a, b) => b.lastActiveAt - a.lastActiveAt,
        );
        workspaces.push({
          id: workspace.id,
          host: host.name,
          dir: workspace.dir,
          name: workspace.name,
          ...(workspace.missing ? { missing: true as const } : {}),
          me,
          connection: { status: "online", syncedAt: now },
          sessions,
          notes: workspaceNotes(synced.result.notes, workspace.id, synced.result.people, clock.skew, synced.result.former),
        });
      }
      continue;
    }
    input.onHostFailure?.(host, synced.failure);
    const reason = synced.failure instanceof HelperTransportError ? synced.failure.reason : "unknown";
    console.warn(
      `[remote] ${host.name}（${host.ssh}）同步失败：${synced.failure instanceof Error ? synced.failure.message : String(synced.failure)}`,
    );
    for (const old of previous?.workspaces.filter((workspace) => workspace.host === host.name) ?? []) {
      workspaces.push(offlineWorkspace(old, now, reason));
    }
  }
  return { workspaces };
}
