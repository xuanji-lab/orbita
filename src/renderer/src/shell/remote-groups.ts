/**
 * 共享工作区组里的「按人分小组」与小组摘要（纯函数，Sidebar 的 SharedWorkspaceGroup 用）。
 *
 * 一个共享工作区里的会话按开它的人分成小组：「我」在最前，其他人按最近动静排，未署名
 * （经 Orca / 命令行开的、账本里没有署名的）垫底。小组收起时组头那一行要自己说清进度：
 * 几条在跑、几条在等我、几条出错（与本地工作区折叠时同一个 aggregateRunStates），以及多久之前。
 *
 * **橙色只给「在等我」**（2026-11-17 定的规矩，2026-12-05 用到共享工作区）：只有开会话的人能接着聊（2026-12-19），
 * 所以停在等回复、且是我开的（author.id === me）才算等我；别人的会话停下了 = 「停下了」，画成空闲的样子（不亮饼）、
 * 不进任何计数、可以退到「再显示」后面——那是别人的下一步，不是我的。
 */
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { aggregateRunStates } from "../features/notify/completion-notice.ts";
import type { Messages } from "../messages-en.ts";
import { relativeTime, sessionAgeLabel } from "./relative-time.ts";
import type { PieFill } from "./status-pie.ts";

/** 停在等回复、且是我开的（只有我能接着聊）：在等我 */
export function waitingForMe(session: RemoteSessionSummary, me: string): boolean {
  return session.state === "waiting" && session.author !== null && session.author.id === me;
}

/**
 * 远程会话 → 状态饼的档：在跑 1/3 蓝、等我 2/3 橙、出错满红；空闲与「别人停下了」不亮
 * （与本地「读完即不亮」一致）。
 */
export function remotePieState(session: RemoteSessionSummary, me: string): PieFill | null {
  if (session.state === "running") return "running";
  if (session.state === "failed") return "failed";
  if (waitingForMe(session, me)) return "waiting";
  return null;
}

/** 小组内排序的档位：等我 > 出错 > 在跑 > 其余（别人停下了、空闲，按最后活动新→旧） */
function rankOf(session: RemoteSessionSummary, me: string): number {
  const pie = remotePieState(session, me);
  return pie === "waiting" ? 0 : pie === "failed" ? 1 : pie === "running" ? 2 : 3;
}

/** 小组的主人：我 / 某个人（身份键 + 显示名）/ 未署名 */
type PersonKey = { kind: "me" } | { kind: "person"; id: string; name: string } | { kind: "unsigned" };

export interface PersonGroup {
  /** 折叠状态等用的稳定 key：me / person:<身份键> / unsigned */
  key: string;
  who: PersonKey;
  /**
   * 普通行（不含主人归档了的副本），已排好序：亮着的在前（等我 > 出错 > 在跑），同档按最后活动新→旧；
   * 其余按最后活动新→旧。条数、收起时的进度摘要都只数这些
   */
  sessions: RemoteSessionSummary[];
  /**
   * 主人在本机归档了的副本（origin.archived），按最后活动新→旧：不进普通行，收在小组末尾的「已归档 · N」里
   * （同本地侧栏：归档只为清爽，不是删除，照样能打开读）。只有副本会有；没有就是空数组
   */
  archived: RemoteSessionSummary[];
}

function bySortOrder(me: string): (a: RemoteSessionSummary, b: RemoteSessionSummary) => number {
  return (a, b) => rankOf(a, me) - rankOf(b, me) || b.lastActiveAt - a.lastActiveAt;
}

function latestAt(sessions: readonly RemoteSessionSummary[]): number {
  return sessions.reduce((max, s) => Math.max(max, s.lastActiveAt), 0);
}

/** 主人归档了的副本：侧栏收进小组末尾的「已归档」，不进普通行、不进任何计数与进度摘要 */
export function isArchivedMirror(session: RemoteSessionSummary): boolean {
  return session.origin?.archived === true;
}

/** 一个人的一组会话 → 普通行（排好序）+ 归档的副本（新→旧） */
function personGroup(key: string, who: PersonKey, list: readonly RemoteSessionSummary[], me: string): PersonGroup {
  return {
    key,
    who,
    sessions: list.filter((s) => !isArchivedMirror(s)).sort(bySortOrder(me)),
    archived: list.filter(isArchivedMirror).sort((a, b) => b.lastActiveAt - a.lastActiveAt),
  };
}

/**
 * 按人分小组。没有会话的人不出小组（「我」也一样：一条都没开就不占一行）；只有归档副本的人照样出小组
 * （普通行为空，末尾一个「已归档 · N」）。
 * 署名的身份键（author.id）等于 me 的归「我」；其余按身份键分（名字会撞、会改，身份键不会），
 * 按各自最近一条的活动时间新→旧排；未署名最后。小组名用该人最近一条会话上的显示名。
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

/**
 * 小组展开时列哪几条：亮着的（在跑 / 等我 / 出错）**全部列出**，其余补到 limit 为止，
 * 收进「再显示 N 条」。亮着的不许藏在 Show more 后面——那正是「折叠了就看不见进度」的另一种形式。
 * sessions 须已按 groupByPerson 排过序（亮着的在前）。
 */
export function visibleRemote(sessions: readonly RemoteSessionSummary[], limit: number, me: string): RemoteSessionSummary[] {
  const active = sessions.filter((s) => remotePieState(s, me) !== null).length;
  return sessions.slice(0, Math.max(limit, active));
}

export interface PersonSummary {
  /** 亮着的档与条数（等我 > 出错 > 在跑），没有亮着的是空数组；别人停下了的不计 */
  states: ReturnType<typeof aggregateRunStates>;
  /** 最近动的那一条；小组为空时 null */
  latest: RemoteSessionSummary | null;
}

/** 小组收起时组头那一行要说的话：各档条数 + 最近动的那一条（标题进悬停说明，时间写在行尾） */
export function summarizePerson(sessions: readonly RemoteSessionSummary[], me: string): PersonSummary {
  const states = aggregateRunStates(sessions.map((s) => remotePieState(s, me)));
  let latest: RemoteSessionSummary | null = null;
  for (const session of sessions) if (latest === null || session.lastActiveAt > latest.lastActiveAt) latest = session;
  return { states, latest };
}

/**
 * 一行的状态怎么说（状态饼与行的悬停说明）。等回复分两种：我开的 = 在等我；别人开的停下了，等的是那个人
 * （只有他能接着聊）；未署名的不说等谁
 */
export function remoteStateLabel(session: RemoteSessionSummary, me: string, t: Messages): string {
  if (session.state === "running") return t.remote.stateRunning;
  if (session.state === "failed") return t.remote.stateFailed;
  if (session.state !== "waiting") return t.remote.stateIdle;
  if (waitingForMe(session, me)) return t.remote.stateWaitingMe;
  return session.author === null ? t.remote.stateWaitingAnyone : t.remote.stateWaitingOther(session.author.name);
}

/**
 * 镜像行（别人本机会话经云电脑同步来的只读副本）在侧栏里写的三样：行尾的短标记（「Sam Lee 的电脑」）、悬停提示
 * （整句「在 Sam Lee 的电脑上运行 · 只读副本 · 空闲」，地点用整句的 where*，不用短标记）、行尾时间（主人不在线时
 * 写「多久前同步」，否则同普通行写最后活动）。只出主人自己起的名字。不是镜像行回 null
 */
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

/**
 * 连不上的云电脑（2026-12-20）：侧栏照样列上次同步到的那份（会话不说在跑 / 在等，主进程已经改成空闲），
 * 「连不上 + 上次同步于多久前」每台云电脑只说一次——说在快照里它的第一个共享工作区里。回那些工作区。
 * 只看快照里的数据，别的页面（队友页）同样能用
 */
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

/**
 * 连不上的共享工作区上次同步于多久前（「2 小时前」）；在线或从没同步过回 null。
 * 侧栏的那一句与留言视图的那一句都用它：同一份数据（connection.syncedAt）、同一种说法，两处说的一样
 */
export function staleAge(workspace: RemoteWorkspace, t: Messages): string | null {
  const connection = workspace.connection;
  if (connection.status !== "offline" || connection.syncedAt === null) return null;
  return relativeTime(connection.syncedAt, t);
}

/** 连不上的那一句：连不上 {云电脑}：{原因}。下面是上次同步到的名单（多久前）。在线回 null */
export function staleLine(workspace: RemoteWorkspace, t: Messages): string | null {
  const connection = workspace.connection;
  if (connection.status !== "offline") return null;
  return t.remote.offline(workspace.host, t.remote.reason[connection.reason], staleAge(workspace, t));
}

/**
 * 主区此刻在看什么的指纹（节顶那一句收不收按它）：盖着的页（设置 / 周看板）、开着的远程会话、留言视图、本地会话、
 * 文件视图，加上「新任务」的次数——本来就在首页时点新任务，前几样都不变，也算去做别的了
 */
export function sectionNavKey(view: {
  overlay: string | null;
  remoteChat: string | null;
  notes: { host: string; workspaceId: string } | null;
  local: string | null;
  files: { mode: string; workspaceId: string } | null;
  newTask: number;
}): string {
  return JSON.stringify([view.overlay, view.remoteChat, view.notes, view.local, view.files, view.newTask]);
}

/** 共享工作区节顶那一句：说了什么、是不是因为某台云电脑连不上（null = 不是）、说的时候主区在看什么 */
export interface SectionNote {
  text: string;
  host: string | null;
  nav: string;
}

/**
 * 节顶那一句还留不留（2026-12-20）：它回答的是一次点击，不是常驻状态。用户去看别的了（主区换了：nav 变了）→ 收起；
 * 因为某台云电脑连不上而说的，快照里那台又连上了 → 收起。快照还在读（null）时不凭它收
 */
export function sectionNoteStays(note: SectionNote, workspaces: readonly RemoteWorkspace[] | null, nav: string): boolean {
  if (note.nav !== nav) return false;
  if (note.host === null || workspaces === null) return true;
  return !workspaces.some((workspace) => workspace.host === note.host && workspace.connection.status === "online");
}
