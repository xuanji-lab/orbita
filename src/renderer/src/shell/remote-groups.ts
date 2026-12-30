/**
 * 一种颜色一个意思，与本地会话同一套：我的会话在跑是蓝，跑完没看是绿，出错没看是红，看过就不亮。
 * 互联电脑上的智能体没有办法问人，所以不画橙（「在等你」）。别人的会话照旧：在跑蓝、出错红，停下了不亮、不进任何计数——
 * 那是别人的下一步，不是我的。
 */
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import type { Messages } from "../messages-en.ts";
import { relativeTime, sessionAgeLabel } from "./relative-time.ts";
import type { PieFill } from "./status-pie.ts";

function isMine(session: RemoteSessionSummary, me: string): boolean {
  return session.author !== null && session.author.id === me;
}

/** unread：我的这条跑完（或出错收尾）之后我还没看过（remote-seen.ts），只对我的有意义 */
export type UnreadOf = (session: RemoteSessionSummary) => boolean;

const NONE_UNREAD: UnreadOf = () => false;

export function remotePieState(session: RemoteSessionSummary, me: string, unread: boolean = false): PieFill | null {
  if (session.state === "running") return "running";
  if (!isMine(session, me)) return session.state === "failed" ? "failed" : null;
  if (!unread) return null;
  if (session.state === "failed") return "failed";
  return session.state === "waiting" ? "done" : null;
}

/** 与本地工作区汇总同一个顺序：出错 > 在跑 > 跑完没看 > 其余 */
function rankOf(session: RemoteSessionSummary, me: string, unread: UnreadOf): number {
  const pie = remotePieState(session, me, unread(session));
  return pie === "failed" ? 1 : pie === "running" ? 2 : pie === "done" ? 3 : 4;
}

type PersonKey = { kind: "me" } | { kind: "person"; id: string; name: string } | { kind: "unsigned" };

export interface PersonGroup {
  key: string;
  who: PersonKey;
  /** 不含主人归档了的副本；条数、收起时的进度摘要都只数这些 */
  sessions: RemoteSessionSummary[];
  /** 主人在本机归档了的副本：归档只为清爽，不是删除，照样能打开读 */
  archived: RemoteSessionSummary[];
}

function bySortOrder(me: string, unread: UnreadOf): (a: RemoteSessionSummary, b: RemoteSessionSummary) => number {
  return (a, b) => rankOf(a, me, unread) - rankOf(b, me, unread) || b.lastActiveAt - a.lastActiveAt;
}

function latestAt(sessions: readonly RemoteSessionSummary[]): number {
  return sessions.reduce((max, s) => Math.max(max, s.lastActiveAt), 0);
}

export function isArchivedMirror(session: RemoteSessionSummary): boolean {
  return session.origin?.archived === true;
}

function personGroup(key: string, who: PersonKey, list: readonly RemoteSessionSummary[], me: string, unread: UnreadOf): PersonGroup {
  return {
    key,
    who,
    sessions: list.filter((s) => !isArchivedMirror(s)).sort(bySortOrder(me, unread)),
    archived: list.filter(isArchivedMirror).sort((a, b) => b.lastActiveAt - a.lastActiveAt),
  };
}

/**
 * 没有会话的人不出小组（「我」也一样）；只有归档副本的人照样出小组。
 * 按身份键（author.id）分，不按名字：名字会撞、会改；小组名用该人最近一条会话上的显示名。
 */
export function groupByPerson(sessions: readonly RemoteSessionSummary[], me: string, unread: UnreadOf = NONE_UNREAD): PersonGroup[] {
  const mine: RemoteSessionSummary[] = [];
  const unsigned: RemoteSessionSummary[] = [];
  const others = new Map<string, RemoteSessionSummary[]>();
  for (const session of sessions) {
    if (session.author === null) unsigned.push(session);
    else if (session.author.id === me) mine.push(session);
    else {
      const list = others.get(session.author.id) ?? [];
      list.push(session);
      others.set(session.author.id, list);
    }
  }
  const groups: PersonGroup[] = [];
  if (mine.length > 0) groups.push(personGroup("me", { kind: "me" }, mine, me, unread));
  const people = [...others.entries()].sort((a, b) => latestAt(b[1]) - latestAt(a[1]));
  for (const [id, list] of people) {
    const newest = [...list].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
    const name = newest?.author?.name ?? id;
    groups.push(personGroup(`person:${id}`, { kind: "person", id, name }, list, me, unread));
  }
  if (unsigned.length > 0) groups.push(personGroup("unsigned", { kind: "unsigned" }, unsigned, me, unread));
  return groups;
}

/** 我的跑完了与本地同一句（没看 / 看过）；别人开的停下了，等的是那个人（只有他能接着聊）；未署名的不说等谁 */
export function remoteStateLabel(session: RemoteSessionSummary, me: string, t: Messages, unread: boolean = false): string {
  if (session.state === "running") return t.remote.stateRunning;
  if (session.state === "failed") return isMine(session, me) && unread ? t.rowStatus.unreadFailed : t.remote.stateFailed;
  if (session.state !== "waiting") return t.remote.stateIdle;
  if (isMine(session, me)) return unread ? t.rowStatus.unread : t.remote.stateDone;
  return session.author === null ? t.remote.stateWaitingAnyone : t.remote.stateWaitingOther(session.author.name);
}

/** 地点在悬停提示里用整句的 where*，不用短标记；只出主人自己起的名字。不是镜像行回 null */
export function mirrorRowText(
  session: RemoteSessionSummary,
  me: string,
  state: string,
  now: number,
  t: Messages,
): { marker: string; tip: string; age: string } | null {
  const origin = session.origin;
  if (origin === undefined) return null;
  const mine = session.author?.id === me;
  const owner = session.author?.name ?? null;
  const marker = mine ? t.remoteMirror.rowMarkerMine : owner === null ? t.remoteMirror.rowMarkerUnknown : t.remoteMirror.rowMarker(owner);
  const where = mine ? t.remoteMirror.whereMine : owner === null ? t.remoteMirror.whereUnknown : t.remoteMirror.whereOwner(owner);
  const synced = sessionAgeLabel(origin.syncedAt, now, t);
  const tip = [
    t.remoteMirror.rowTip(where, state),
    ...(origin.readable ? [] : [t.remoteMirror.rowUnreadable]),
    ...(origin.ownerOnline ? [] : [t.remoteMirror.rowOwnerOffline(synced)]),
  ].join("\n");
  return { marker, tip, age: origin.ownerOnline ? sessionAgeLabel(session.lastActiveAt, now, t) : t.remoteMirror.rowSynced(synced) };
}

/** 每台连不上的互联电脑只说一次，说在快照里它的第一个共享工作区里；只看快照，队友页同样能用 */
export function staleNoticeWorkspaces(workspaces: readonly RemoteWorkspace[]): Set<RemoteWorkspace> {
  const hosts = new Set<string>();
  const first = new Set<RemoteWorkspace>();
  for (const workspace of workspaces) {
    if (workspace.connection.status !== "offline" || hosts.has(workspace.host)) continue;
    hosts.add(workspace.host);
    first.add(workspace);
  }
  return first;
}

/** 那台上有在却读不出的记录：每台只说一次，说在快照里它第一个带着这一项的工作区 */
export function recordsNoticeWorkspaces(workspaces: readonly RemoteWorkspace[]): Set<RemoteWorkspace> {
  const hosts = new Set<string>();
  const first = new Set<RemoteWorkspace>();
  for (const workspace of workspaces) {
    if ((workspace.recordsUnreadable ?? []).length === 0 || hosts.has(workspace.host)) continue;
    hosts.add(workspace.host);
    first.add(workspace);
  }
  return first;
}

/** 没有读不出的记录回 null */
export function recordsLine(workspace: RemoteWorkspace, t: Messages): string | null {
  const records = workspace.recordsUnreadable ?? [];
  return records.length === 0 ? null : t.remote.recordsUnreadable(workspace.host, records.join(t.common.listSeparator));
}

/** 在线或从没同步过回 null；侧栏与留言视图共用，两处说的一样 */
export function staleAge(workspace: RemoteWorkspace, t: Messages): string | null {
  const connection = workspace.connection;
  if (connection.status !== "offline" || connection.syncedAt === null) return null;
  return relativeTime(connection.syncedAt, t);
}

/** 在线回 null */
export function staleLine(workspace: RemoteWorkspace, t: Messages): string | null {
  const connection = workspace.connection;
  if (connection.status !== "offline") return null;
  return t.remote.offline(workspace.host, t.remote.reason[connection.reason], staleAge(workspace, t));
}

/** 至多一样不为 null。同伴面板在右栏，不占主区，所以「队友」一行不在这里亮 */
export interface SidebarActive {
  local: string | null;
  remote: string | null;
}

/** 主区放的是什么，就只亮它对应的那一行；盖着设置 / 周看板时都不亮 */
export function sidebarActive(view: { overlay: string | null; remoteChat: string | null; local: string | null }): SidebarActive {
  if (view.overlay !== null) return { local: null, remote: null };
  if (view.remoteChat !== null) return { local: null, remote: view.remoteChat };
  return { local: view.local, remote: null };
}

/** 带上「新任务」的次数：本来就在首页时点新任务，别的都不变，也算去做别的了；teammates = 同伴面板开着哪个工作区 */
export function sectionNavKey(view: {
  overlay: string | null;
  remoteChat: string | null;
  teammates: { host: string; workspaceId: string } | null;
  local: string | null;
  files: { mode: string; workspaceId: string } | null;
  newTask: number;
}): string {
  return JSON.stringify([view.overlay, view.remoteChat, view.teammates, view.local, view.files, view.newTask]);
}

/** host：因为哪台互联电脑连不上而说的，null = 不是；nav：说的时候主区在看什么 */
export interface SectionNote {
  text: string;
  host: string | null;
  nav: string;
}

/**
 * 它回答的是一次点击，不是常驻状态：主区换了就收起；因连不上而说的，那台又连上了也收起。
 * 快照还在读（null）时不凭它收
 */
export function sectionNoteStays(note: SectionNote, workspaces: readonly RemoteWorkspace[] | null, nav: string): boolean {
  if (note.nav !== nav) return false;
  if (note.host === null || workspaces === null) return true;
  return !workspaces.some((workspace) => workspace.host === note.host && workspace.connection.status === "online");
}
