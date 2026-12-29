/**
 * 侧栏里互联的团队卡片与「本机 / 互联」两段切换：哪一边显示、切换与卡片头上汇总什么、团队卡片的开合记忆。
 * 纯函数，Sidebar 只做接线；读写 localStorage 的几行在 useSidebarSide / useTeamFolds 里。
 */
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import type { SidebarInterconnectLayout } from "@shared/settings";
import { aggregateRunStates, type SessionRunState } from "../features/notify/completion-notice.ts";
import { unseenForMe } from "../features/remote/remote-notes.ts";
import { isArchivedMirror, remotePieState } from "./remote-groups.ts";

export type SidebarSide = "local" | "linked";

export const SIDEBAR_SIDE_KEY = "orbita.sidebar.side.v1";
export const TEAM_FOLDS_KEY = "orbita.sidebar.team-folds.v1";
/** 记着的团队卡片开合上限：团队换过很多次也不让这份无限长 */
export const TEAM_FOLDS_LIMIT = 100;

/** 团队卡片与切换只在互联开着、至少有一个团队时出现；否则侧栏和没有团队时一模一样 */
export function teamCardsOn(input: { interconnectOn: boolean; teamCount: number }): boolean {
  return input.interconnectOn && input.teamCount > 0;
}

/** 主区此刻放着的会话在哪一边：远程会话在互联，本地会话在本机，什么都没开是 null（右栏的同伴面板不算：它不是主区） */
export function activeSideOf(view: { remote: string | null; local: string | null }): SidebarSide | null {
  if (view.remote !== null) return "linked";
  if (view.local !== null) return "local";
  return null;
}

/** 主区放着的那条的身份：变了才算「换了一条」 */
export function activeKeyOf(view: { remote: string | null; local: string | null }): string | null {
  if (view.remote !== null) return `remote:${view.remote}`;
  if (view.local !== null) return `local:${view.local}`;
  return null;
}

/**
 * 分开看时显示哪一边；null = 不分边（排在一起，或者根本没有团队卡片）。
 * 记着的一边优先；没记过就看主区开着的那条在哪一边；什么都没开是本机
 */
export function shownSide(input: {
  layout: SidebarInterconnectLayout;
  cardsOn: boolean;
  stored: SidebarSide | null;
  active: SidebarSide | null;
}): SidebarSide | null {
  if (!input.cardsOn || input.layout !== "apart") return null;
  return input.stored ?? input.active ?? "local";
}

/**
 * 主区这次换条是从哪儿来的：
 * list = 单智能体页签的侧栏（本机 / 互联切换就在这里）或从别处点进来要这一条；
 * link = 聊天页签里点了指向一条任务 / 远程会话的链接（App 随后把侧栏切回单智能体，切换跟着它走）；
 * elsewhere = 聊天页签开了一条聊天、编排页签开了一条会话、设置盖着——别的页签在做自己的事，不改记着的那一边
 */
export type SideChangeOrigin = "list" | "link" | "elsewhere";

export function sideChangeOrigin(view: { overlay: boolean; appMode: "chat" | "agent" | "orchestrate"; openedKind: "chat" | "task" | null }): SideChangeOrigin {
  if (view.overlay) return "elsewhere";
  if (view.appMode === "agent") return "list";
  if (view.appMode === "chat" && view.openedKind !== "chat") return "link";
  return "elsewhere";
}

/**
 * 主区换了一条（prev → next）：它在另一边就切过去，让亮着的那一行看得见。
 * prev 为 undefined = 第一次看到（启动时记着的那一边不被盖掉）；换到「什么都没开」不动；
 * 别的页签换的条（origin = elsewhere）不动
 */
export function followedSide(
  prev: string | null | undefined,
  next: string | null,
  nextSide: SidebarSide | null,
  shown: SidebarSide | null,
  origin: SideChangeOrigin,
): SidebarSide | null {
  if (origin === "elsewhere") return null;
  if (prev === undefined || prev === next || next === null || nextSide === null || shown === null) return null;
  return nextSide === shown ? null : nextSide;
}

export function parseSide(raw: string | null): SidebarSide | null {
  return raw === "local" || raw === "linked" ? raw : null;
}

type RunMark = ReturnType<typeof aggregateRunStates>[number];

/** 一个共享工作区收起时组头数的那些：我的会话（不含我归档了的副本）的运行态；我还没起名是空 */
export function myRunStates(workspace: RemoteWorkspace, unreadOf: (session: RemoteSessionSummary) => boolean): SessionRunState[] {
  const me = workspace.me;
  if (me === null) return [];
  return workspace.sessions.filter((s) => s.author?.id === me && !isArchivedMirror(s)).map((s) => remotePieState(s, me, unreadOf(s)));
}

/** 给我的、还没看过的留言数（「队友」一行的角标）；我还没起名是 0 */
export function myNewNotes(workspace: RemoteWorkspace): number {
  return workspace.me === null ? 0 : unseenForMe(workspace.notes, workspace.me);
}

/**
 * 一组共享工作区合起来的标记：收起的团队卡片、切换上的「互联」一段都用它。
 * 运行态与收起的工作区组头同一个 aggregateRunStates，留言数是各工作区之和
 */
export function linkedMarks(
  workspaces: readonly RemoteWorkspace[],
  unreadOf: (workspace: RemoteWorkspace, session: RemoteSessionSummary) => boolean,
): { runs: RunMark[]; notes: number } {
  return {
    runs: aggregateRunStates(workspaces.flatMap((workspace) => myRunStates(workspace, (session) => unreadOf(workspace, session)))),
    notes: workspaces.reduce((sum, workspace) => sum + myNewNotes(workspace), 0),
  };
}

/** 切换上的「本机」一段：本机列表里的会话（归档的不在列表里）的运行态，同收起的工作区组头 */
export function localMarks(states: readonly SessionRunState[]): RunMark[] {
  return aggregateRunStates(states);
}

/** 不属于任何团队的互联电脑：每台一张卡片，按工作区在快照里出现的先后 */
export function looseCards(workspaces: readonly RemoteWorkspace[]): { host: string; workspaces: RemoteWorkspace[] }[] {
  const cards: { host: string; workspaces: RemoteWorkspace[] }[] = [];
  for (const workspace of workspaces) {
    const card = cards.find((each) => each.host === workspace.host);
    if (card === undefined) cards.push({ host: workspace.host, workspaces: [workspace] });
    else card.workspaces.push(workspace);
  }
  return cards;
}

export function teamCardKey(teamId: string): string {
  return `team:${teamId}`;
}

export function looseCardKey(host: string): string {
  return `host:${host}`;
}

/** 收着的团队卡片（按卡片 key，最近改的在后）；坏的、形状不对的丢掉 */
export function parseTeamFolds(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((key): key is string => typeof key === "string" && key !== "").slice(-TEAM_FOLDS_LIMIT);
  } catch {
    return [];
  }
}

/** 收起 / 展开一张卡片；默认展开，所以只记收着的 */
export function setTeamFolded(folds: readonly string[], key: string, folded: boolean): string[] {
  const rest = folds.filter((each) => each !== key);
  return (folded ? [...rest, key] : rest).slice(-TEAM_FOLDS_LIMIT);
}

/**
 * 主区每打开一条远程会话记一个号（opened，从 0 起，换到「什么都没开」不记）；侧栏里一处（一张卡片、共享节）
 * 认领过的号是 handled。号比认领过的新才算「刚打开了一条」，这时才替用户展开收着的那处。
 * 重挂（进设置再回、切本机 / 互联）号没变，用户收起的照旧收着。
 * 从没认领过：开合不落盘的（共享节）第一次挂上就照办；落盘的（团队卡片）只认本次启动后真打开过的。
 */
export function openedSince(handled: number | undefined, opened: number, firstMount: "reveal" | "keep"): boolean {
  if (handled === undefined) return firstMount === "reveal" || opened > 0;
  return opened > handled;
}

/**
 * 一处（卡片 / 共享节）此刻要不要替人展开：认领这一次的打开号（book 里记下），刚打开了一条（openedSince）
 * 且这里真有要展开的（needed：卡片 = 装着那条且收着；共享节 = 快照里找得到那条）才展开
 */
export function claimReveal(
  book: Map<string, number>,
  place: string,
  input: { opened: number; firstMount: "reveal" | "keep"; needed: boolean },
): boolean {
  const due = openedSince(book.get(place), input.opened, input.firstMount);
  book.set(place, input.opened);
  return due && input.needed;
}

/** 主区放着的远程会话换了（换成另一条才算，换成「没开」不算）：号加一 */
export function nextOpened(prev: { id: string | null; opened: number }, id: string | null): { id: string | null; opened: number } {
  if (prev.id === id) return prev;
  return { id, opened: id === null ? prev.opened : prev.opened + 1 };
}
