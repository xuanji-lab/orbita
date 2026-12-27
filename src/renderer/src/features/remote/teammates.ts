/**
 * 「队友」一行的人数要和它打开的同伴面板对得上：只数在这里开过会话的人，不看互联电脑的名册（名册只给留言选收件人）；
 * 面板里一人一个页签，也只给这些人。
 * 要我看一眼的不能藏在「我的全部」后面，所以我的会话按出错 > 在跑 > 跑完没看 > 最后活动排，取前三。
 */
import type { RemoteAuthor, RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import type { Messages } from "../../messages-en.ts";
import { groupByPerson, isArchivedMirror, staleAge, type UnreadOf } from "../../shell/remote-groups.ts";
import { unseenForMe } from "./remote-notes.ts";

const MINE_SHOWN = 3;

export const TEAMMATE_PAGE_SIZE = 5;

interface MyRows {
  shown: RemoteSessionSummary[];
  rest: RemoteSessionSummary[];
  /** 含归档了的副本 */
  total: number;
}

export function myRows(sessions: readonly RemoteSessionSummary[], me: string, unread?: UnreadOf): MyRows {
  const mine = groupByPerson(sessions, me, unread).find((group) => group.who.kind === "me");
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

export type MatesTabKey = "notes" | "unsigned" | "archived" | `person:${string}`;

export type MatesTab =
  | { key: "notes"; kind: "notes"; newNotes: number }
  | { key: `person:${string}`; kind: "person"; person: RemoteAuthor; running: boolean }
  | { key: "unsigned"; kind: "unsigned"; running: boolean }
  | { key: "archived"; kind: "archived"; count: number };

/** 连不上时 running 恒为 false：列的是上次同步到的那份，不替它说现在谁在跑 */
function anyRunning(sessions: readonly RemoteSessionSummary[], live: boolean): boolean {
  return live && sessions.some((session) => session.state === "running");
}

/**
 * 留言在最前；人按最近动静排（归档副本也算动静：只剩归档副本的人照样有页签，与「队友」一行的人数一致）；
 * 未署名的只有还在用的会话才有页签；所有人归档了的副本合成最后一个页签
 */
export function matesTabs(workspace: RemoteWorkspace, me: string): MatesTab[] {
  const live = workspace.connection.status !== "offline";
  const groups = groupByPerson(workspace.sessions, me).filter((group) => group.who.kind !== "me");
  const tabs: MatesTab[] = [{ key: "notes", kind: "notes", newNotes: unseenForMe(workspace.notes, me) }];
  for (const group of groups) {
    if (group.who.kind === "person") {
      tabs.push({ key: `person:${group.who.id}`, kind: "person", person: { id: group.who.id, name: group.who.name }, running: anyRunning(group.sessions, live) });
    }
  }
  const unsigned = groups.find((group) => group.who.kind === "unsigned");
  if (unsigned !== undefined && unsigned.sessions.length > 0) tabs.push({ key: "unsigned", kind: "unsigned", running: anyRunning(unsigned.sessions, live) });
  const archived = groups.reduce((n, group) => n + group.archived.length, 0);
  if (archived > 0) tabs.push({ key: "archived", kind: "archived", count: archived });
  return tabs;
}

/** 要的页签不在了（人被移出、副本没了）或没说要哪个：第一个人；一个人都没有时依次退到未署名、归档、留言 */
export function resolveMatesTab(tabs: readonly MatesTab[], wanted: MatesTabKey | null): MatesTabKey {
  if (wanted !== null && tabs.some((tab) => tab.key === wanted)) return wanted;
  return (tabs.find((tab) => tab.kind !== "notes") ?? tabs[0])?.key ?? "notes";
}

export interface MatesEntry {
  host: string;
  workspaceId: string;
  tab?: MatesTabKey;
  about?: string | null;
}

export interface MatesOpenTarget {
  host: string;
  workspaceId: string;
  tab: MatesTabKey | null;
  about: string | null;
  compose: null;
  nonce: number;
}

/** 会话里「关于这条的留言」：同伴面板的留言页签，只看关于这条的 */
export function matesNotesAboutEntry(workspace: { host: string; id: string }, sessionId: string): MatesEntry {
  return { host: workspace.host, workspaceId: workspace.id, tab: "notes", about: sessionId };
}

/**
 * 所有入口打开同伴面板都走这里：入口点名了页签就停在那；没点名（侧栏那一行、面板里换工作区）回到这个工作区上次停的页签，
 * 从没开过就交给面板挑（resolveMatesTab）
 */
export function matesOpenTarget(entry: MatesEntry, rememberedTab: MatesTabKey | null | undefined, previousNonce: number): MatesOpenTarget {
  return {
    host: entry.host,
    workspaceId: entry.workspaceId,
    tab: entry.tab ?? rememberedTab ?? null,
    about: entry.about ?? null,
    compose: null,
    nonce: previousNonce + 1,
  };
}

/** 同伴分享来的聊天在镜像来源上带 chat；旧的助手不带，没有就是智能体任务 */
export function isSharedChat(session: RemoteSessionSummary): boolean {
  return session.origin?.chat === true;
}

/** 同伴页签里一行挂的安静标记，按显示顺序。referred：主人共享着的会话引用了它才开给同伴（不在这个工作区里） */
export type MateMark = "referred" | "chat" | "byAgent";

export function mateMarks(session: RemoteSessionSummary): MateMark[] {
  return [
    ...(session.origin?.referred === true ? (["referred"] as const) : []),
    ...(isSharedChat(session) ? (["chat"] as const) : []),
    ...(session.byAgent === true ? (["byAgent"] as const) : []),
  ];
}

export interface MatesGroups {
  tasks: RemoteSessionSummary[];
  chats: RemoteSessionSummary[];
}

/** 新的在前 */
export function matesGroups(sessions: readonly RemoteSessionSummary[]): MatesGroups {
  const sorted = [...sessions].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  return { tasks: sorted.filter((session) => !isSharedChat(session)), chats: sorted.filter(isSharedChat) };
}

/** 人或未署名那一页列的会话：不含归档副本（它们在「归档」页签） */
export function matesTabSessions(workspace: RemoteWorkspace, me: string, key: MatesTabKey): RemoteSessionSummary[] {
  if (key === "notes" || key === "archived") return [];
  const group = groupByPerson(workspace.sessions, me).find((g) => g.key === key);
  return group === undefined ? [] : group.sessions;
}

export interface ArchivedSection {
  key: string;
  /** null = 未署名 */
  person: RemoteAuthor | null;
  sessions: RemoteSessionSummary[];
}

/** 按人分节，节序同页签的人序，未署名的垫底；节内新的在前 */
export function archivedSections(workspace: RemoteWorkspace, me: string): ArchivedSection[] {
  return groupByPerson(workspace.sessions, me)
    .filter((group) => group.who.kind !== "me" && group.archived.length > 0)
    .map((group) => ({
      key: group.key,
      person: group.who.kind === "person" ? { id: group.who.id, name: group.who.name } : null,
      sessions: group.archived,
    }));
}

/** 放得下就全列，不给「再显示」 */
export function pageOf<T>(list: readonly T[], expanded: boolean, size: number = TEAMMATE_PAGE_SIZE): { shown: readonly T[]; hidden: number; toggle: boolean } {
  const shown = expanded ? list : list.slice(0, size);
  return { shown, hidden: list.length - shown.length, toggle: list.length > size };
}

/** 原因与「多久前」与侧栏那一句同源（connection.reason、staleAge）；不写是哪台互联电脑。在线回 null */
export function teammatesStaleLine(workspace: RemoteWorkspace, t: Messages): string | null {
  const connection = workspace.connection;
  if (connection.status !== "offline") return null;
  return t.teammates.offline(t.remote.reason[connection.reason], staleAge(workspace, t));
}
