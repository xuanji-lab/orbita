/**
 * 助手回的 JSON 过了 ssh 与进程边界，在这里再校验一遍形状才进契约类型。
 *
 * 连不上或助手坏了：这台主机的所有工作区标 offline、带上次同步到的那份（offline 不清空）；别的主机不受影响。
 * 名单里登记的目录已经不存在时助手照样回（missing 标记），这里原样透传，不悄悄吞掉。
 * 镜像会话：本机自己共享上去的不进快照（它们就在本地工作区里）；主人不在线（或这台连不上）时 state 一律 idle——
 * 绝不在主人不在的时候说「在跑」。
 */
import { isLinkId, isReadableMirrorFormat } from "../../shared/cloud-mirror.ts";
import { parseRemoteAgentInfo, type RemoteAgentInfo } from "../../shared/remote-agent.ts";
import type {
  RemoteAttachedDir,
  RemoteAttachedProblem,
  RemoteAuthor,
  RemoteOfflineReason,
  RemoteSessionState,
  RemoteSessionSummary,
  RemoteSnapshot,
  RemoteWorkspace,
} from "../../shared/remote-sessions.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperTransportError, unreadableRecordOf } from "./helper-client.ts";
import { cloudSkew, ownerOnline } from "./mirror-read.ts";
import { parseHelperNotes, parseHelperPeople, workspaceNotes, type HostNotes } from "./notes.ts";
import type { PersonPictureStore } from "./pictures.ts";
import { parseShownPaths } from "./shown-paths.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { parseAuthor } from "./transcript.ts";
import { parseLinkedSubInfo, type LinkedSubInfo } from "../../shared/linked-sub.ts";

/** waiting 超过 24 小时没动 → idle */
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
  /** 用开它的人自己的模型跑的（缺席 = Claude Code） */
  agent: RemoteAgentInfo | null;
  /** 互联电脑上 Orbita 跑的会话开的子会话（老助手不回） */
  sub: LinkedSubInfo | null;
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
    agent: parseRemoteAgentInfo(Reflect.get(raw, "agent")),
    sub: parseLinkedSubInfo(Reflect.get(raw, "sub")),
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
  /** 主人那边是一条聊天（老助手不回这个键 = 智能体会话） */
  chat: boolean;
  /** 经引用开给同伴的（老助手不回这个键 = 工作区里的会话） */
  referred: boolean;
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
    chat: Reflect.get(raw, "chat") === true,
    referred: Reflect.get(raw, "referred") === true,
  };
}

interface HelperWorkspace {
  id: string;
  dir: string;
  name: string;
  missing: boolean;
  sessions: HelperSession[];
  mirrors: HelperMirror[];
  /** 助手没回这个键（老助手）为 null */
  attached: RemoteAttachedDir[] | null;
  /** 老助手不回这个键 */
  sessionRefs: boolean;
}

function attachedProblemOf(raw: unknown): RemoteAttachedProblem | null {
  return raw === "missing" || raw === "not-directory" || raw === "unreadable" ? raw : null;
}

/** 时间是互联电脑的钟，换算由调用方做 */
export function parseHelperAttached(raw: unknown): RemoteAttachedDir[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RemoteAttachedDir[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const dir: unknown = Reflect.get(entry, "dir");
    if (typeof dir !== "string" || !dir.startsWith("/") || dir.includes("\0") || seen.has(dir)) continue;
    seen.add(dir);
    const addedAt: unknown = Reflect.get(entry, "addedAt");
    const problem = attachedProblemOf(Reflect.get(entry, "problem"));
    out.push({
      dir,
      addedBy: parseAuthor(Reflect.get(entry, "addedBy")),
      addedAt: typeof addedAt === "number" && Number.isFinite(addedAt) && addedAt > 0 ? addedAt : 0,
      ...(problem === null ? {} : { problem }),
    });
  }
  return out;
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
  return {
    id,
    dir,
    name,
    missing: Reflect.get(raw, "missing") === true,
    sessions,
    mirrors,
    attached: parseHelperAttached(Reflect.get(raw, "attached")),
    sessionRefs: Reflect.get(raw, "sessionRefs") === true,
  };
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
  /** 键 = remote.json 的 host.id；这里就地更新。不给 = 每次都要全量 */
  notesCache?: Map<string, HostNotes>;
  /**
   * 一台主机这次同步上了时调：它各个共享工作区的会话是不是列全了（助手每个工作区最多回 500 条 Claude Code 会话、
   * 500 条副本，到了上限就可能有还在的没列出来）。本机缓存按它清掉「已经不在」的会话（只清列全了的工作区）
   */
  onHostSynced?: (host: RemoteHostConfig, listing: readonly HostListing[], unlisted: HostUnlisted, probed: HostProbed | null) => void;
  /** 不给 = 不管图 */
  pictures?: Pick<PersonPictureStore, "syncHost">;
  /** 互联此刻还开着（总开关）：图的那一步每次落盘前问它；不给 = 一直开着 */
  live?: () => boolean;
  /** 键 = host.id：这一轮顺带逐条问的会话 id（引用者对账在等的那几条），与名单上限无关 */
  probe?: ReadonlyMap<string, readonly string[]>;
}

export interface HostListing {
  dir: string;
  /** 会话或副本有一样到了上限：没列出来的不等于不在 */
  capped: boolean;
  /** 列出来的会话 id（不含副本） */
  sessions: readonly string[];
}

/** 在那台盘上、这一次没列出来的会话（读不出、还认不出归哪个目录）：不等于没有。老助手不回：空 */
export interface HostUnlisted {
  ids: readonly string[];
  /** 助手只回了一部分 */
  more: boolean;
}

/**
 * 助手逐条回的会话在不在：present = 在、落在登记的工作区里；gone = 不在（或不在任何登记的工作区里）；unreadable = 在盘上却读不出。
 * 只含问了、助手也答了的；老助手不认 probe：null
 */
export type SessionPresence = "present" | "gone" | "unreadable";
export type HostProbed = ReadonlyMap<string, SessionPresence>;

/** 一轮最多逐条问这么多条（helper.ts 的 MAX_PROBED），多出来的不问 */
export const PROBE_MAX = 200;

function parseProbed(raw: unknown, asked: readonly string[]): HostProbed | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out = new Map<string, SessionPresence>();
  for (const id of asked) {
    const value: unknown = Reflect.get(raw, id);
    if (value === "present" || value === "gone" || value === "unreadable") out.set(id, value);
  }
  return out;
}

/** 助手 list 每个共享工作区最多回这么多条 Claude Code 会话、这么多条副本（helper.ts 的 MAX_SESSIONS_PER_WORKSPACE） */
const HELPER_LIST_CAP = 500;

/** 会话不说「在跑 / 在等」（那是此刻的事，此刻看不到）、副本不说主人在线；出错的照旧（已经发生过的事）。 */
function withHostName(workspace: RemoteWorkspace, name: string): RemoteWorkspace {
  if (workspace.host === name) return workspace;
  return { ...workspace, host: name, sessions: workspace.sessions.map((session) => ({ ...session, host: name })) };
}

function idleSessions(sessions: readonly RemoteSessionSummary[]): RemoteSessionSummary[] {
  return sessions.map((session) => {
    if (session.origin !== undefined) return { ...session, state: "idle", origin: { ...session.origin, ownerOnline: false } };
    return session.state === "running" || session.state === "waiting" ? { ...session, state: "idle" } : session;
  });
}

export function offlineWorkspace(old: RemoteWorkspace, triedAt: number, reason: RemoteOfflineReason): RemoteWorkspace {
  const { recordsUnreadable: _said, ...rest } = old;
  return { ...rest, connection: { status: "offline", triedAt, reason, syncedAt: old.connection.syncedAt }, sessions: idleSessions(old.sessions) };
}

/** 连上了、list 却因为一份记录读不出整条拒：不说连不上，留着上一次列到的、点名那份记录 */
function unreadableWorkspace(old: RemoteWorkspace, now: number, records: string[]): RemoteWorkspace {
  return { ...old, connection: { status: "online", syncedAt: old.connection.syncedAt ?? now }, sessions: idleSessions(old.sessions), recordsUnreadable: records };
}

interface HostResult {
  /** 名册里的我；null = 没起名（或名册里没有本机记着的 id） */
  me: RemoteAuthor | null;
  workspaces: HelperWorkspace[];
  /** 助手回 list 时互联电脑的钟（老助手不回：null，副本按「主人不在线」算） */
  cloudNow: number | null;
  people: RemoteAuthor[];
  /** 被移除的人（只用于给他们过去的留言署名；老助手不回：空） */
  former: RemoteAuthor[];
  notes: HostNotes;
  /** 助手能给会话改名、删除（老助手不回） */
  sessionEdits: boolean;
  unlisted: HostUnlisted;
  probed: HostProbed | null;
  /** 那台上在却读不出的记录（显示用路径）；null = 没什么要说的 */
  records: string[] | null;
}

/** 每台上次说过的 workspacesSkipped：变了才记一行日志，不每 5 秒一行 */
const skippedWarned = new Map<string, number>();

async function syncHost(
  exec: SshExecutor,
  host: RemoteHostConfig,
  cachedNotes: HostNotes | undefined,
  pictures: Pick<PersonPictureStore, "syncHost"> | undefined,
  probe: readonly string[],
  live: () => boolean,
): Promise<HostResult> {
  const helperPath = await ensureHelper(exec, host.ssh);
  const asked = probe.slice(0, PROBE_MAX);
  const args = {
    ...(host.me === null ? {} : { identityId: host.me.id }),
    ...(cachedNotes === undefined || cachedNotes.sig === "" ? {} : { notesSig: cachedNotes.sig }),
    ...(asked.length === 0 ? {} : { probe: asked }),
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
  await pictures?.syncHost(exec, host, helperPath, typeof data === "object" && data !== null ? Reflect.get(data, "people") : null, live);
  const sessionEdits = typeof data === "object" && data !== null && Reflect.get(data, "sessionEdits") === true;
  const rawUnreadable = typeof data === "object" && data !== null ? Reflect.get(data, "unreadable") : null;
  const unlisted: HostUnlisted = {
    ids: Array.isArray(rawUnreadable) ? rawUnreadable.filter((id): id is string => typeof id === "string") : [],
    more: typeof data === "object" && data !== null && Reflect.get(data, "unreadableMore") === true,
  };
  const probed = asked.length === 0 ? null : parseProbed(typeof data === "object" && data !== null ? Reflect.get(data, "probed") : null, asked);
  const skipped = typeof data === "object" && data !== null ? Reflect.get(data, "workspacesSkipped") : null;
  const records = parseShownPaths(typeof data === "object" && data !== null ? Reflect.get(data, "unreadableRecords") : null);
  const count = typeof skipped === "number" && Number.isSafeInteger(skipped) && skipped > 0 ? skipped : 0;
  if (count !== (skippedWarned.get(host.id) ?? 0)) {
    skippedWarned.set(host.id, count);
    if (count > 0) console.warn(`[remote] ${host.name} 的 workspaces.json 里有 ${String(count)} 条认不出的条目，没列出来（原样留在那台上）`);
  }
  return { me: me !== null && me.id === host.me?.id ? me : null, workspaces, cloudNow, people, former, notes, sessionEdits, unlisted, probed, records };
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
    ...(session.agent === null ? {} : { agent: session.agent }),
    ...(session.sub === null ? {} : { sub: session.sub }),
  };
}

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
      ...(mirror.chat ? { chat: true as const } : {}),
      ...(mirror.referred ? { referred: true as const } : {}),
    },
  };
}

/** 主机之间并行；一台挂了不拖另一台。快照里的工作区顺序：主机按配置顺序，各主机内按服务器名单的顺序。 */
export async function syncRemote(exec: SshExecutor, input: RemoteSyncInput): Promise<RemoteSnapshot> {
  const { config, now, previous, notesCache } = input;
  const byHost = new Map<string, { result: HostResult | null; failure: unknown }>();
  await Promise.all(
    config.hosts.map(async (host) => {
      try {
        const result = await syncHost(exec, host, notesCache?.get(host.id), input.pictures, input.probe?.get(host.id) ?? [], input.live ?? (() => true));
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
          sessions: workspace.sessions.map((session) => session.id),
        })),
        synced.result.unlisted,
        synced.result.probed,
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
          ...(workspace.attached === null
            ? {}
            : { attached: workspace.attached.map((entry) => (entry.addedAt === 0 ? entry : { ...entry, addedAt: entry.addedAt - clock.skew })) }),
          ...(synced.result.sessionEdits ? { sessionEdits: true as const } : {}),
          ...(workspace.sessionRefs ? { sessionRefs: true as const } : {}),
          ...(synced.result.records === null ? {} : { recordsUnreadable: synced.result.records }),
          me,
          connection: { status: "online", syncedAt: now },
          sessions,
          notes: workspaceNotes(synced.result.notes, workspace.id, synced.result.people, clock.skew, synced.result.former),
        });
      }
      continue;
    }
    input.onHostFailure?.(host, synced.failure);
    const previousHere = previous?.workspaces.filter((workspace) => workspace.host === host.name || host.formerNames?.includes(workspace.host) === true) ?? [];
    const record = unreadableRecordOf(synced.failure)?.file ?? null;
    if (record !== null) {
      for (const old of previousHere) workspaces.push(unreadableWorkspace(withHostName(old, host.name), now, [`~/.orbita-shared/${record}`]));
      continue;
    }
    const reason = synced.failure instanceof HelperTransportError ? synced.failure.reason : "unknown";
    console.warn(
      `[remote] ${host.name}（${host.ssh}）同步失败：${synced.failure instanceof Error ? synced.failure.message : String(synced.failure)}`,
    );
    // 刚改过名、还没连上：上一份快照里还是旧名字，照样留着，换成现在的名字
    for (const old of previousHere) {
      workspaces.push(offlineWorkspace(withHostName(old, host.name), now, reason));
    }
  }
  return { workspaces };
}
