/**
 * 只有我看得到的会话（没共享的本地会话、留在本地的那条）上的评论：只存在这台电脑上（<userData>/local-comments.json），
 * 不上传、不进模型。形状同互联电脑上的评论串（shared/remote-notes.ts）：第一条带锚，回复带 thread / re，按时间平铺。
 * - 会话共享出去时，我写的那些串随副本一起传到互联电脑，本机这份删掉；
 * - 收回本机（留在本地、停止共享）时，互联电脑上这条会话的评论连同副本一起删掉，删之前抄一份到这里，
 *   别人写的那几条记下名字（by），之后只能看，不能撤回。
 */
import { isNoteAnchor, isNoteId, noteTextProblem, type NoteAnchor } from "./remote-notes.ts";
import { isUuid } from "./remote-sessions.ts";

export interface LocalComment {
  id: string;
  sessionId: string;
  /** null = 我写的；否则是收回本机时抄下来的别人那一条，名字是抄的那一刻的 */
  by: { name: string | null } | null;
  text: string;
  /** 本机钟 */
  at: number;
  /** 回复带的是那串的锚（抄来的） */
  anchor: NoteAnchor;
  thread?: string;
  re?: string;
  state: "open" | "done";
  doneAt: number | null;
}

export interface LocalCommentPostArgs {
  sessionId: string;
  text: string;
  anchor?: NoteAnchor;
  thread?: string;
  re?: string;
}

export type LocalCommentFailure = "thread-gone" | "thread-done" | "not-allowed" | "not-found";

export type LocalCommentResult = { ok: true } | { ok: false; failure: LocalCommentFailure };

export interface LocalCommentRetractArgs {
  sessionId: string;
  id: string;
}

export interface LocalThreadMarkArgs {
  sessionId: string;
  thread: string;
  state: "open" | "done";
}

export const localCommentChannels = {
  list: "local-comments:list",
  post: "local-comments:post",
  retract: "local-comments:retract",
  mark: "local-comments:mark",
  /** 入参是会话 id 数组：这些会话共享出去时会一起传上去的条数（我写的那几串） */
  count: "local-comments:count",
  /** 会话已经共享着、本机还有没传上去的（上次连不上）：再传一次。回传上去的条数 */
  upload: "local-comments:upload",
} as const;

export interface LocalCommentUploadArgs {
  localWorkspaceId: string;
  sessionId: string;
}

/** 载荷是改了的那条会话的 id */
export const localCommentPushChannels = {
  changed: "local-comments:changed",
} as const;

export function isLocalCommentPostArgs(value: unknown): value is LocalCommentPostArgs {
  if (typeof value !== "object" || value === null) return false;
  const text: unknown = Reflect.get(value, "text");
  const anchor: unknown = Reflect.get(value, "anchor");
  const thread: unknown = Reflect.get(value, "thread");
  const re: unknown = Reflect.get(value, "re");
  if (!isUuid(Reflect.get(value, "sessionId")) || typeof text !== "string" || noteTextProblem(text) !== null) return false;
  if (anchor !== undefined) return isNoteAnchor(anchor) && thread === undefined && re === undefined;
  return isNoteId(thread) && (re === undefined || isNoteId(re));
}

export function isLocalCommentRetractArgs(value: unknown): value is LocalCommentRetractArgs {
  return typeof value === "object" && value !== null && isUuid(Reflect.get(value, "sessionId")) && isNoteId(Reflect.get(value, "id"));
}

export function isLocalThreadMarkArgs(value: unknown): value is LocalThreadMarkArgs {
  if (typeof value !== "object" || value === null) return false;
  const state: unknown = Reflect.get(value, "state");
  return isUuid(Reflect.get(value, "sessionId")) && isNoteId(Reflect.get(value, "thread")) && (state === "open" || state === "done");
}

/** 读盘与过 IPC 都按它洗 */
export function parseLocalComment(raw: unknown): LocalComment | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const sessionId: unknown = Reflect.get(raw, "sessionId");
  const by: unknown = Reflect.get(raw, "by");
  const text: unknown = Reflect.get(raw, "text");
  const at: unknown = Reflect.get(raw, "at");
  const anchor: unknown = Reflect.get(raw, "anchor");
  const thread: unknown = Reflect.get(raw, "thread");
  const re: unknown = Reflect.get(raw, "re");
  const state: unknown = Reflect.get(raw, "state");
  const doneAt: unknown = Reflect.get(raw, "doneAt");
  if (!isNoteId(id) || !isUuid(sessionId) || typeof text !== "string" || noteTextProblem(text) !== null || text !== text.trim()) return null;
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 || !isNoteAnchor(anchor)) return null;
  if ((thread !== undefined && !isNoteId(thread)) || (re !== undefined && !isNoteId(re))) return null;
  if (state !== "open" && state !== "done") return null;
  let author: LocalComment["by"] = null;
  if (by !== null) {
    if (typeof by !== "object" || by === undefined) return null;
    const name: unknown = Reflect.get(by, "name");
    if (name !== null && (typeof name !== "string" || name === "")) return null;
    author = { name };
  }
  const done = state === "done" && typeof doneAt === "number" && Number.isSafeInteger(doneAt) && doneAt >= 0;
  return {
    id,
    sessionId,
    by: author,
    text,
    at,
    anchor: { turn: anchor.turn, role: anchor.role, text: anchor.text, before: anchor.before, after: anchor.after },
    ...(thread === undefined ? {} : { thread }),
    ...(re === undefined ? {} : { re }),
    state: done ? "done" : "open",
    doneAt: done ? doneAt : null,
  };
}
