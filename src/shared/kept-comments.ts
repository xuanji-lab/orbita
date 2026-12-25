/** 副本删了评论也不能两边都没了，所以主人本机另留一份。只收主人自己关联上、关于主人本机会话的评论；不上传、不进模型 */
import { isNoteAnchor, isNoteId, noteTextProblem, type RemoteNote, type RemoteNotePerson, type RemoteNoteState } from "./remote-notes.ts";
import { isUuid } from "./remote-sessions.ts";
import { isCloudWorkspaceId, isLinkId } from "./cloud-mirror.ts";
import { isPersonId } from "./remote-setup.ts";

export interface KeptComment {
  computerId: string;
  cloudWorkspaceId: string;
  /** 最近一次见到它时它挂在哪条关联下 */
  linkId: string;
  /** 我在那台互联电脑上的身份 id（关联的主人） */
  owner: string;
  /** false = 副本删了，队友看不到 */
  attached: boolean;
  /** about 是本机会话 id；at / doneAt 是本机钟；seen 恒为 true */
  note: RemoteNote;
}

export interface KeptThreadMarkArgs {
  sessionId: string;
  thread: string;
  state: RemoteNoteState;
}

export type KeptMarkResult = { ok: true } | { ok: false; failure: "not-found" };

export const keptCommentChannels = {
  /** 入参是本机会话 id */
  list: "kept-comments:list",
  mark: "kept-comments:mark",
} as const;

/** 载荷是改了的那条会话的 id */
export const keptCommentPushChannels = {
  changed: "kept-comments:changed",
} as const;

const MAX_ID = 200;
const MAX_NAME = 300;

function isMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parsePerson(raw: unknown): RemoteNotePerson | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const name: unknown = Reflect.get(raw, "name");
  if (!isPersonId(id)) return null;
  if (name !== null && (typeof name !== "string" || name === "")) return null;
  return { id, name: name === null ? null : Array.from(name).slice(0, MAX_NAME).join("") };
}

export function isKeptThreadMarkArgs(value: unknown): value is KeptThreadMarkArgs {
  if (typeof value !== "object" || value === null) return false;
  const state: unknown = Reflect.get(value, "state");
  return isUuid(Reflect.get(value, "sessionId")) && isNoteId(Reflect.get(value, "thread")) && (state === "open" || state === "done");
}

export function parseKeptComment(raw: unknown): KeptComment | null {
  if (typeof raw !== "object" || raw === null) return null;
  const computerId: unknown = Reflect.get(raw, "computerId");
  const cloudWorkspaceId: unknown = Reflect.get(raw, "cloudWorkspaceId");
  const linkId: unknown = Reflect.get(raw, "linkId");
  const owner: unknown = Reflect.get(raw, "owner");
  const attached: unknown = Reflect.get(raw, "attached");
  const note: unknown = Reflect.get(raw, "note");
  if (typeof computerId !== "string" || computerId === "" || computerId.length > MAX_ID) return null;
  if (!isCloudWorkspaceId(cloudWorkspaceId) || !isLinkId(linkId) || !isPersonId(owner) || typeof attached !== "boolean") return null;
  if (typeof note !== "object" || note === null) return null;
  const id: unknown = Reflect.get(note, "id");
  const from = parsePerson(Reflect.get(note, "from"));
  const rawTo: unknown = Reflect.get(note, "to");
  const to = rawTo === "everyone" ? "everyone" : parsePerson(rawTo);
  const text: unknown = Reflect.get(note, "text");
  const at: unknown = Reflect.get(note, "at");
  const about: unknown = Reflect.get(note, "about");
  const state: unknown = Reflect.get(note, "state");
  const anchor: unknown = Reflect.get(note, "anchor");
  const thread: unknown = Reflect.get(note, "thread");
  const re: unknown = Reflect.get(note, "re");
  const rawDoneBy: unknown = Reflect.get(note, "doneBy");
  const doneAt: unknown = Reflect.get(note, "doneAt");
  if (!isNoteId(id) || from === null || to === null || typeof text !== "string" || noteTextProblem(text) !== null || text !== text.trim()) return null;
  if (!isMs(at) || !isUuid(about) || (state !== "open" && state !== "done") || !isNoteAnchor(anchor)) return null;
  if ((thread !== undefined && !isNoteId(thread)) || (re !== undefined && !isNoteId(re))) return null;
  const doneBy = state === "done" ? parsePerson(rawDoneBy) : null;
  const done = state === "done" && doneBy !== null && isMs(doneAt);
  return {
    computerId,
    cloudWorkspaceId,
    linkId,
    owner,
    attached,
    note: {
      id,
      from,
      to,
      text,
      at,
      about,
      state: done ? "done" : "open",
      doneBy: done ? doneBy : null,
      doneAt: done ? doneAt : null,
      seen: true,
      anchor: { turn: anchor.turn, role: anchor.role, text: anchor.text, before: anchor.before, after: anchor.after },
      ...(thread === undefined ? {} : { thread }),
      ...(thread !== undefined && re !== undefined ? { re } : {}),
      link: linkId,
    },
  };
}
