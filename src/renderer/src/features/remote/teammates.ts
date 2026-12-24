/**
 * 「同伴」一行的人数要和它点开的同伴页对得上：只数在这里开过会话的人，不看互联电脑的名册（名册只给留言选收件人）。
 * 在等我的不能藏在「我的全部」后面，所以我的会话按等我 > 出错 > 在跑 > 最后活动排，取前三。
 */
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { aggregateRunStates } from "../notify/completion-notice.ts";
import type { Messages } from "../../messages-en.ts";
import { groupByPerson, isArchivedMirror, remotePieState, staleAge, type PersonGroup } from "../../shell/remote-groups.ts";
import type { RemoteChatTarget } from "./remote-chat.ts";
import { unseenForMe } from "./remote-notes.ts";

const MINE_SHOWN = 3;

export const TEAMMATE_PAGE_SIZE = 5;

interface MyRows {
  shown: RemoteSessionSummary[];
  rest: RemoteSessionSummary[];
  /** 含归档了的副本 */
  total: number;
}

export function myRows(sessions: readonly RemoteSessionSummary[], me: string): MyRows {
  const mine = groupByPerson(sessions, me).find((group) => group.who.kind === "me");
  if (mine === undefined) return { shown: [], rest: [], total: 0 };
  return {
    shown: mine.sessions.slice(0, MINE_SHOWN),
    rest: [...mine.sessions.slice(MINE_SHOWN), ...mine.archived],
    total: mine.sessions.length + mine.archived.length,
  };
}

interface TeammatesSummary {
  /** 除我以外、在这里至少有一条会话（含归档副本）的署名人数 */
  people: number;
  /** 连不上时恒为 0：那是旧名单，不说「在跑」 */
  running: number;
  /** 0 = 这里还没有别人的会话 */
  sessions: number;
  newNotes: number;
}

/** 我没起名时不出这一行，调用方别调 */
export function teammatesSummary(workspace: RemoteWorkspace, me: string): TeammatesSummary {
  const others = workspace.sessions.filter((session) => session.author === null || session.author.id !== me);
  const people = new Set<string>();
  for (const session of others) if (session.author !== null) people.add(session.author.id);
  return {
    people: people.size,
    running: workspace.connection.status === "offline" ? 0 : others.filter((session) => session.state === "running" && !isArchivedMirror(session)).length,
    sessions: others.length,
    newNotes: unseenForMe(workspace.notes, me),
  };
}

/** quiet = 这里还没有别人 */
export function teammatesRowText(summary: TeammatesSummary, t: Messages): { text: string; quiet: boolean } {
  if (summary.sessions === 0) return { text: t.teammates.rowNoOne, quiet: true };
  if (summary.people === 0) return { text: t.teammates.rowUnsignedOnly(summary.sessions), quiet: false };
  return { text: t.teammates.row(summary.people, summary.running), quiet: false };
}

export function teammateGroups(sessions: readonly RemoteSessionSummary[], me: string): PersonGroup[] {
  return groupByPerson(sessions, me).filter((group) => group.who.kind !== "me");
}

/** 连不上（live = false）时是空串：列的是上次同步到的那份，不替它说现在谁在跑、谁出错 */
export function teammateStateText(group: PersonGroup, me: string, live: boolean, t: Messages): string {
  if (!live) return "";
  return aggregateRunStates(group.sessions.map((session) => remotePieState(session, me)))
    .map((entry) => t.teammates.stateCount[entry.state](entry.count))
    .join(" · ");
}

/** 原因与「多久前」与侧栏那一句同源（connection.reason、staleAge）；在线回 null */
export function teammatesStaleLine(workspace: RemoteWorkspace, t: Messages): string | null {
  const connection = workspace.connection;
  if (connection.status !== "offline") return null;
  return t.teammates.offline(workspace.host, t.remote.reason[connection.reason], staleAge(workspace, t));
}

function isTeammateChat(target: RemoteChatTarget): boolean {
  return target.notMine !== undefined || (target.mirror !== undefined && !target.mirror.mine);
}

/** 同伴页没开时，主对话区开着别人的会话（不管从哪里打开的）也算它所在共享工作区的「同伴」一行 */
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
