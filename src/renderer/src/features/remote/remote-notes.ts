/**
 * 留言视图与侧栏留言数的纯逻辑（RemoteNotes.tsx、Sidebar 用；配了测试 remote-notes.test.ts）。
 *
 * 侧栏的数只算「该我看、还没看过的」：open、写给我或所有人、不是我写的、本机没记过看过（seen）。
 * 视图里的分节：给我的 → 给所有人的 → 我写的 → 别人之间的（都只放 open 的），已完成的单独一节、默认收着。
 */
import type { RemoteNote, RemoteNotePerson, RemoteWorkspaceNotes } from "@shared/remote-notes";
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import type { Messages } from "../../messages-en.ts";

/** 这条算不算进侧栏的数（不看 seen） */
function addressedToMe(note: RemoteNote, me: string): boolean {
  if (note.state !== "open" || note.from.id === me) return false;
  return note.to === "everyone" || note.to.id === me;
}

/** 侧栏「留言」后面的数：该我看、还没看过的 open 留言（我自己写的永远不算） */
export function unseenForMe(notes: RemoteWorkspaceNotes, me: string): number {
  return notes.items.filter((note) => !note.seen && addressedToMe(note, me)).length;
}

export type NoteSectionKey = "to-me" | "to-everyone" | "from-me" | "others" | "done";

export interface NoteSection {
  key: NoteSectionKey;
  notes: RemoteNote[];
}

const ORDER: readonly NoteSectionKey[] = ["to-me", "to-everyone", "from-me", "others", "done"];

function sectionOf(note: RemoteNote, me: string): NoteSectionKey {
  if (note.state === "done") return "done";
  if (note.to === "everyone") return "to-everyone";
  if (note.to.id === me) return "to-me";
  if (note.from.id === me) return "from-me";
  return "others";
}

/**
 * 分节（只出非空的节，顺序固定）；about 不为 null 时只留关于那条会话的。节内保持快照的顺序（新 → 旧）
 */
export function noteSections(items: readonly RemoteNote[], me: string, about: string | null): NoteSection[] {
  const buckets = new Map<NoteSectionKey, RemoteNote[]>();
  for (const note of items) {
    if (about !== null && note.about !== about) continue;
    const key = sectionOf(note, me);
    buckets.set(key, [...(buckets.get(key) ?? []), note]);
  }
  return ORDER.flatMap((key) => {
    const notes = buckets.get(key);
    return notes === undefined ? [] : [{ key, notes }];
  });
}

/** 关于某条会话的 open 留言有几条（我自己那条会话里的小标记用） */
export function openNotesAbout(notes: RemoteWorkspaceNotes, sessionId: string): number {
  return notes.items.filter((note) => note.about === sessionId && note.state === "open").length;
}

/** 留言里一个人的叫法：我 / 他自己起的名字 / 不在名册里了（同「未署名」那一套话，绝不显示 id） */
export function notePersonName(person: RemoteNotePerson, me: string, t: Messages): string {
  if (person.id === me) return t.remote.me;
  return person.name ?? t.remote.unsigned;
}

/** 「从这条留言开个任务」预填进输入框的文字（不发，发不发由人定） */
export function noteTaskDraft(note: RemoteNote, aboutTitle: string | null, t: Messages): string {
  return aboutTitle === null ? note.text : t.notes.taskDraft(note.text, aboutTitle);
}

/**
 * 「给他留言」写给谁：这条会话是别人开的（互联电脑上的、镜像副本、归档了的副本都算——它们都只读），
 * 开它的人还在这台互联电脑的名册里，我也起了名。否则 null（未署名、我的、他已被移除、我没起名）
 */
export function noteRecipientOf(workspace: RemoteWorkspace, sessionId: string): { id: string; name: string } | null {
  const author = workspace.sessions.find((session) => session.id === sessionId)?.author ?? null;
  if (workspace.me === null || author === null || author.id === workspace.me) return null;
  return workspace.notes.people.find((person) => person.id === author.id) ?? null;
}

/** 本机的一条会话（留言 about 找标题、打开本地任务用）：只要 id 与标题 */
export interface LocalSessionRef {
  id: string;
  title: string;
}

/**
 * 留言关于的那条会话在哪：
 * - cloud：在这个共享工作区的快照里（互联电脑上的会话，含我自己的、别人的、镜像副本与归档了的副本），按远程会话打开；
 * - local：快照里按规矩没有的、**本机**共享上去的会话（主人这边看留言时，2026-12-20 验收反馈）——在本机会话里
 *   （含归档的）按 id 找到，打开本地任务；
 * - null：两边都没有，真的不在了（「关于一条已不在列表里的会话」）。
 * 会话 id 是 UUID，两边按 id 对上不会认错
 */
export function noteAboutOf(
  sessionId: string,
  cloud: readonly RemoteSessionSummary[],
  local: readonly LocalSessionRef[],
): { kind: "cloud"; session: RemoteSessionSummary } | { kind: "local"; session: LocalSessionRef } | null {
  const inCloud = cloud.find((session) => session.id === sessionId);
  if (inCloud !== undefined) return { kind: "cloud", session: inCloud };
  const inLocal = local.find((session) => session.id === sessionId);
  return inLocal === undefined ? null : { kind: "local", session: inLocal };
}

/**
 * 打开着的视图要记成看过的留言：只算真看得见的——留言页签没显示（同伴页停在「会话」页签）时一条都不算；
 * 已完成那节收着时不算它里面的
 */
export function notesToMarkSeen(shown: boolean, sections: readonly NoteSection[], doneOpen: boolean): string[] {
  if (!shown) return [];
  return sections
    .filter((section) => section.key !== "done" || doneOpen)
    .flatMap((section) => section.notes)
    .filter((note) => !note.seen)
    .map((note) => note.id);
}
