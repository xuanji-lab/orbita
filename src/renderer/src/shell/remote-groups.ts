/**
 * 共享工作区组里的「按人分小组」与小组摘要（纯函数，Sidebar 的 SharedWorkspaceGroup 用）。
 *
 * 一个共享工作区里的会话按开它的人分成小组：「我」在最前，其他人按最近动静排，未署名
 * （经 Orca / 命令行开的、账本里没有署名的）垫底。小组收起时组头那一行要自己说清进度：
 * 几条在跑、几条在等我、几条出错（与本地工作区折叠时同一个 aggregateRunStates），以及多久之前。
 *
 * **橙色只给「在等我」**（2026-11-17 定的规矩，2026-12-05 用到共享工作区）：停在等回复、且最后一轮是我发的
 * （lastDrivenBy.id === me）才算等我；别人发的那一轮停下了 = 「停下了」，画成空闲的样子（不亮饼）、
 * 不进任何计数、可以退到「再显示」后面——那是别人的下一步，不是我的。
 */
import type { RemoteSessionSummary } from "@shared/remote-sessions";
import { aggregateRunStates } from "../features/notify/completion-notice.ts";
import type { Messages } from "../messages-en.ts";
import { sessionAgeLabel } from "./relative-time.ts";
import type { PieFill } from "./status-pie.ts";

/** 停在等回复、且最后一轮是我发的：在等我 */
export function waitingForMe(session: RemoteSessionSummary, me: string): boolean {
  return session.state === "waiting" && session.lastDrivenBy !== null && session.lastDrivenBy.id === me;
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
export type PersonKey = { kind: "me" } | { kind: "person"; id: string; name: string } | { kind: "unsigned" };

export interface PersonGroup {
  /** 折叠状态等用的稳定 key：me / person:<身份键> / unsigned */
  key: string;
  who: PersonKey;
  /** 已排好序：亮着的在前（等我 > 出错 > 在跑），同档按最后活动新→旧；其余按最后活动新→旧 */
  sessions: RemoteSessionSummary[];
}

function bySortOrder(me: string): (a: RemoteSessionSummary, b: RemoteSessionSummary) => number {
  return (a, b) => rankOf(a, me) - rankOf(b, me) || b.lastActiveAt - a.lastActiveAt;
}

function latestAt(sessions: readonly RemoteSessionSummary[]): number {
  return sessions.reduce((max, s) => Math.max(max, s.lastActiveAt), 0);
}

/**
 * 按人分小组。没有会话的人不出小组（「我」也一样：一条都没开就不占一行）。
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
  if (mine.length > 0) groups.push({ key: "me", who: { kind: "me" }, sessions: [...mine].sort(bySortOrder(me)) });
  const people = [...others.entries()].sort((a, b) => latestAt(b[1]) - latestAt(a[1]));
  for (const [id, list] of people) {
    const sorted = [...list].sort(bySortOrder(me));
    const newest = [...list].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
    const name = newest?.author?.name ?? id;
    groups.push({ key: `person:${id}`, who: { kind: "person", id, name }, sessions: sorted });
  }
  if (unsigned.length > 0) groups.push({ key: "unsigned", who: { kind: "unsigned" }, sessions: [...unsigned].sort(bySortOrder(me)) });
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
 * 行尾要不要写「谁在用」（回显示名）：有人正在让它干活，且那个人不是这个小组的主人（朋友的小组里
 * 朋友自己在跑，不用再说一遍）。按身份键比，不按名字。未署名小组没有主人，有人在用就写。
 */
export function drivenByLabel(session: RemoteSessionSummary, who: PersonKey, me: string): string | null {
  const driver = session.drivenBy;
  if (driver === null) return null;
  if (who.kind === "me" && driver.id === me) return null;
  if (who.kind === "person" && driver.id === who.id) return null;
  return driver.name;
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
