/**
 * 橙色只给「在等我」：只有开会话的人能接着聊，所以别人的会话停下了画成空闲、不进任何计数——那是别人的下一步，不是我的。
 */
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import type { Messages } from "../messages-en.ts";
import { relativeTime, sessionAgeLabel } from "./relative-time.ts";
import type { PieFill } from "./status-pie.ts";

/** 只有开会话的人能接着聊，所以只有我开的才算等我 */
export function waitingForMe(session: RemoteSessionSummary, me: string): boolean {
  return session.state === "waiting" && session.author !== null && session.author.id === me;
}

/** 空闲与「别人停下了」不亮，与本地「读完即不亮」一致 */
export function remotePieState(session: RemoteSessionSummary, me: string): PieFill | null {
  if (session.state === "running") return "running";
  if (session.state === "failed") return "failed";
  if (waitingForMe(session, me)) return "waiting";
  return null;
}

function rankOf(session: RemoteSessionSummary, me: string): number {
  const pie = remotePieState(session, me);
  return pie === "waiting" ? 0 : pie === "failed" ? 1 : pie === "running" ? 2 : 3;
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

function bySortOrder(me: string): (a: RemoteSessionSummary, b: RemoteSessionSummary) => number {
  return (a, b) => rankOf(a, me) - rankOf(b, me) || b.lastActiveAt - a.lastActiveAt;
}

function latestAt(sessions: readonly RemoteSessionSummary[]): number {
  return sessions.reduce((max, s) => Math.max(max, s.lastActiveAt), 0);
}

export function isArchivedMirror(session: RemoteSessionSummary): boolean {
  return session.origin?.archived === true;
}

function personGroup(key: string, who: PersonKey, list: readonly RemoteSessionSummary[], me: string): PersonGroup {
  return {
    key,
    who,
    sessions: list.filter((s) => !isArchivedMirror(s)).sort(bySortOrder(me)),
    archived: list.filter(isArchivedMirror).sort((a, b) => b.lastActiveAt - a.lastActiveAt),
  };
}

/**
 * 没有会话的人不出小组（「我」也一样）；只有归档副本的人照样出小组。
 * 按身份键（author.id）分，不按名字：名字会撞、会改；小组名用该人最近一条会话上的显示名。
 */
export function groupByPerson(sessions: readonly RemoteSessionSummary[], me: string): PersonGroup[] {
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
  if (mine.length > 0) groups.push(personGroup("me", { kind: "me" }, mine, me));
  const people = [...others.entries()].sort((a, b) => latestAt(b[1]) - latestAt(a[1]));
  for (const [id, list] of people) {
    const newest = [...list].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
    const name = newest?.author?.name ?? id;
    groups.push(personGroup(`person:${id}`, { kind: "person", id, name }, list, me));
  }
  if (unsigned.length > 0) groups.push(personGroup("unsigned", { kind: "unsigned" }, unsigned, me));
  return groups;
}

/** 别人开的停下了，等的是那个人（只有他能接着聊）；未署名的不说等谁 */
export function remoteStateLabel(session: RemoteSessionSummary, me: string, t: Messages): string {
  if (session.state === "running") return t.remote.stateRunning;
  if (session.state === "failed") return t.remote.stateFailed;
  if (session.state !== "waiting") return t.remote.stateIdle;
  if (waitingForMe(session, me)) return t.remote.stateWaitingMe;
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

/** 至多一样不为 null */
export interface SidebarActive {
  local: string | null;
  remote: string | null;
  /** 同伴页开着，或主区开着的是那个工作区里别人的会话 */
  teammates: { host: string; workspaceId: string } | null;
}

/** 主区放的是什么，就只亮它对应的那一行；盖着设置 / 周看板时都不亮 */
export function sidebarActive(view: {
  overlay: string | null;
  remoteChat: string | null;
  teammates: { host: string; workspaceId: string } | null;
  local: string | null;
}): SidebarActive {
  if (view.overlay !== null) return { local: null, remote: null, teammates: null };
  if (view.teammates !== null) return { local: null, remote: null, teammates: view.teammates };
  if (view.remoteChat !== null) return { local: null, remote: view.remoteChat, teammates: null };
  return { local: view.local, remote: null, teammates: null };
}

/** 带上「新任务」的次数：本来就在首页时点新任务，别的都不变，也算去做别的了 */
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
