/**
 * 侧栏「同伴」一行与同伴页（TeammatesPage.tsx）的纯逻辑（配了测试 teammates.test.ts，2026-12-20）。
 *
 * 侧栏只回答「我接着做哪条」：每个共享工作区下面是我最近的三条、「我的全部 N 条」、一行「同伴」。
 * 别人的会话、未署名的、归档的副本、留言都收进同伴页（主对话区，一个共享工作区一页，两个页签：会话 / 留言）。
 *
 * - 我的三条：与原先「我」小组同一个排序（等我 > 出错 > 在跑 > 其余按最后活动新→旧），取前三——
 *   在等我的不能藏在「全部」后面（橙色只给在等我）。其余与我归档了的副本收进「我的全部 N 条」，就地展开。
 * - 「同伴」一行的人数：这台云电脑名册里除我以外的人，加上在这里开过会话、名册里已经没有的署名人
 *   （都能看到这个共享工作区，见留言的可见性说明）；在跑 = 不是我开的、此刻在跑的（未署名的也算，归档副本不算）。
 * - 侧栏选中：同伴页开着，或主对话区开着的是这个共享工作区里别人的 / 未署名的会话（只读打开的那些），
 *   就是这个共享工作区的「同伴」一行。
 */
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { aggregateRunStates } from "../notify/completion-notice.ts";
import type { Messages } from "../../messages-en.ts";
import { groupByPerson, isArchivedMirror, remotePieState, type PersonGroup } from "../../shell/remote-groups.ts";
import type { RemoteChatTarget } from "./remote-chat.ts";
import { unseenForMe } from "./remote-notes.ts";

/** 侧栏里直接列出的我的会话条数 */
export const MINE_SHOWN = 3;

/** 同伴页每个人先列几条（其余「再显示」） */
export const TEAMMATE_PAGE_SIZE = 5;

export interface MyRows {
  /** 直接列在工作区下面的（排好序，最多 MINE_SHOWN 条） */
  shown: RemoteSessionSummary[];
  /** 收进「我的全部 N 条」的：其余普通行（同序），再接我归档了的副本（新→旧） */
  rest: RemoteSessionSummary[];
  /** 我的全部条数（含归档了的副本）：「我的全部 N 条」的 N */
  total: number;
}

/** 我的会话怎么摆：前三条直接列，其余（含我归档了的副本）收进「我的全部」 */
export function myRows(sessions: readonly RemoteSessionSummary[], me: string): MyRows {
  const mine = groupByPerson(sessions, me).find((group) => group.who.kind === "me");
  if (mine === undefined) return { shown: [], rest: [], total: 0 };
  return {
    shown: mine.sessions.slice(0, MINE_SHOWN),
    rest: [...mine.sessions.slice(MINE_SHOWN), ...mine.archived],
    total: mine.sessions.length + mine.archived.length,
  };
}

export interface TeammatesSummary {
  /** 除我以外能看到这里的人（名册 + 在这里开过会话的署名人） */
  people: number;
  /** 不是我开的、此刻在跑的（未署名的也算；归档的副本不算） */
  running: number;
  /** 不是我开的会话条数（含未署名、含归档副本）：0 = 这里还没有别人的会话 */
  sessions: number;
  /** 给我（或所有人）的、还没看过的留言：侧栏共享区唯一的角标 */
  newNotes: number;
}

/** 「同伴」一行要说的数（我没起名时不出这一行，调用方别调） */
export function teammatesSummary(workspace: RemoteWorkspace, me: string): TeammatesSummary {
  const others = workspace.sessions.filter((session) => session.author === null || session.author.id !== me);
  const people = new Set(workspace.notes.people.map((person) => person.id));
  for (const session of others) if (session.author !== null) people.add(session.author.id);
  people.delete(me);
  return {
    people: people.size,
    running: others.filter((session) => session.state === "running" && !isArchivedMirror(session)).length,
    sessions: others.length,
    newNotes: unseenForMe(workspace.notes, me),
  };
}

/** 「同伴」一行的字；quiet = 这里还没有别人（画成三级灰） */
export function teammatesRowText(summary: TeammatesSummary, t: Messages): { text: string; quiet: boolean } {
  if (summary.people === 0 && summary.sessions === 0) return { text: t.teammates.rowNoOne, quiet: true };
  if (summary.people === 0) return { text: t.teammates.rowUnsignedOnly(summary.sessions), quiet: false };
  return { text: t.teammates.row(summary.people, summary.running), quiet: false };
}

/** 同伴页「会话」页签：按人分的小组（去掉我的那组）；别人按最近动静排，未署名垫底 */
export function teammateGroups(sessions: readonly RemoteSessionSummary[], me: string): PersonGroup[] {
  return groupByPerson(sessions, me).filter((group) => group.who.kind !== "me");
}

/** 同伴页一个人那一节标题旁的一句摘要：「1 条出错 · 5 条在跑」；没有亮着的写最近一条多久前由调用方补 */
export function teammateStateText(group: PersonGroup, me: string, t: Messages): string {
  return aggregateRunStates(group.sessions.map((session) => remotePieState(session, me)))
    .map((entry) => t.teammates.stateCount[entry.state](entry.count))
    .join(" · ");
}

/** 主对话区开着的远程会话是不是别人的（别人的 / 未署名的 / 别人的副本，含归档了的）：只读打开的那些 */
export function isTeammateChat(target: RemoteChatTarget): boolean {
  return target.notMine !== undefined || (target.mirror !== undefined && !target.mirror.mine);
}

/**
 * 侧栏里哪个共享工作区的「同伴」一行是选中的：同伴页开着就是那一页的；否则主对话区开着的是别人的会话
 * （不管从同伴页、read_others 的卡、还是留言里的链接打开的），就是它所在的共享工作区（按 host + dir 找）
 */
export function teammatesSelection(
  page: { host: string; workspaceId: string } | null,
  chat: RemoteChatTarget | null,
  workspaces: readonly RemoteWorkspace[],
): { host: string; workspaceId: string } | null {
  if (page !== null) return { host: page.host, workspaceId: page.workspaceId };
  if (chat === null || !isTeammateChat(chat)) return null;
  const workspace = workspaces.find((w) => w.host === chat.host && w.dir === chat.dir);
  return workspace === undefined ? null : { host: workspace.host, workspaceId: workspace.id };
}
