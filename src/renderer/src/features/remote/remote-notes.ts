import type { RemoteNote, RemoteNotePerson, RemoteWorkspaceNotes } from "@shared/remote-notes";
import { commentNotifies, commentThreads } from "../../../../shared/remote-notes.ts";
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import type { Messages } from "../../messages-en.ts";

/** 不看 seen */
function addressedToMe(note: RemoteNote, me: string): boolean {
  if (note.state !== "open" || note.from.id === me) return false;
  return note.to === "everyone" || note.to.id === me;
}

/**
 * 留言按收件人算；评论按串算（shared/remote-notes.ts 的 commentNotifies）：新开的一串提醒会话主人，回复提醒主人与先前在串里写过的人
 */
export function unseenForMe(notes: RemoteWorkspaceNotes, me: string): number {
  const threads = new Map<string, RemoteNote[]>();
  let plain = 0;
  for (const note of notes.items) {
    if (note.anchor === undefined || note.about === null) {
      if (!note.seen && addressedToMe(note, me)) plain += 1;
      continue;
    }
    const key = `${note.link ?? ""}/${note.about}/${note.thread ?? note.id}`;
    threads.set(key, [...(threads.get(key) ?? []), note]);
  }
  let comments = 0;
  for (const group of threads.values()) {
    const sample = group[0];
    if (sample?.about == null) continue;
    for (const thread of commentThreads(group, sample.about, sample.link)) {
      comments += thread.entries.filter((note) => !note.seen && commentNotifies(thread, note, me)).length;
    }
  }
  return plain + comments;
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

/** about = null 时不按会话筛；节内保持快照的顺序（新 → 旧） */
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

export function openNotesAbout(notes: RemoteWorkspaceNotes, sessionId: string): number {
  return notes.items.filter((note) => note.about === sessionId && note.state === "open").length;
}

/** 绝不显示 id */
export function notePersonName(person: RemoteNotePerson, me: string, t: Messages): string {
  if (person.id === me) return t.remote.me;
  return person.name ?? t.remote.unsigned;
}

export function noteTaskDraft(note: RemoteNote, aboutTitle: string | null, t: Messages): string {
  return aboutTitle === null ? note.text : t.notes.taskDraft(note.text, aboutTitle);
}

export interface LocalSessionRef {
  id: string;
  title: string;
}

/**
 * cloud：在这个共享工作区的快照里；local：快照里按规矩没有的、本机共享上去的会话，在本机会话里（含归档的）找到；
 * null：两边都没有。会话 id 是 UUID，两边按 id 对上不会认错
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

/** 只算真看得见的：留言页签没显示时一条都不算，已完成那节收着时不算它里面的 */
export function notesToMarkSeen(shown: boolean, sections: readonly NoteSection[], doneOpen: boolean): string[] {
  if (!shown) return [];
  return sections
    .filter((section) => section.key !== "done" || doneOpen)
    .flatMap((section) => section.notes)
    .filter((note) => !note.seen)
    .map((note) => note.id);
}
