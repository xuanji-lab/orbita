/**
 * 共享工作区里的留言，存在互联电脑上（~/.orbita-shared/notes.jsonl）。
 * - 能登录那台互联电脑的人都读得到每一条留言。「写给谁」只是提醒谁该看，不是权限，界面也不暗示私密。
 * - 状态变化是追加的记录，读的人折叠。
 * - 纯文本：不解析 Markdown / HTML，不抓取链接。
 * - **留言不进模型**：没有工具读它，也不放进任何会话的上下文或记忆。
 * - 看没看过记在本机（按互联电脑与身份），不记在互联电脑上。
 */
import { isUuid, type RemoteSessionSummary, type RemoteWorkspace } from "./remote-sessions.ts";
import { isCloudWorkspaceId, isLinkId } from "./cloud-mirror.ts";
import { isPersonId } from "./remote-setup.ts";

/** 去首尾空白后的 Unicode 码点数；互联电脑上的助手同一条 */
export const NOTE_TEXT_MAX = 2000;

/** 快照里一个共享工作区至多回 300 条，留余量 */
export const NOTE_SEEN_MAX_IDS = 500;

/** 助手生成 */
const NOTE_ID_RE = /^[0-9a-f]{16}$/;

export function isNoteId(value: unknown): value is string {
  return typeof value === "string" && NOTE_ID_RE.test(value);
}

/**
 * 与互联电脑上助手的 clean_note_text 同一条。去首尾空白的口径是 JavaScript 的 String.prototype.trim；
 * 助手按同一张表 strip，不用 Python 的 str.strip（两边的空白表不一样，边界上会一边收一边拒）。
 * - bad-char：换行与制表符以外的控制字符（含回车）、落单的代理项（写不成 UTF-8）、改写文字方向的控制符（会把留言周围的界面文字倒过来显示）
 */
export type NoteTextProblem = "empty" | "bad-char" | "too-long";

// eslint-disable-next-line no-control-regex
const NOTE_BAD_CHAR = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]|\p{Cs}/u;

export function noteTextProblem(text: string): NoteTextProblem | null {
  const trimmed = text.trim();
  if (trimmed === "") return "empty";
  if (NOTE_BAD_CHAR.test(trimmed)) return "bad-char";
  if ([...trimmed].length > NOTE_TEXT_MAX) return "too-long";
  return null;
}

/**
 * 意见：锚在某条会话一段原文上的留言。找回原文的口径同 shared/quote.ts 的引用；前后上下文用来在
 * 同一轮同一角色的话里挑出划选的那一处。不存渲染后 HTML 里的偏移：渲染一换偏移就指错地方。
 * 锚是可选字段：不认得它的客户端与助手把这条照旧当成一条关于那条会话的普通留言。
 */
export interface NoteAnchor {
  /** 按用户消息计，1 起 */
  turn: number;
  role: "user" | "assistant";
  /** 规整过空白，1–NOTE_ANCHOR_TEXT_MAX 个码点 */
  text: string;
  /** 各至多 NOTE_ANCHOR_CONTEXT_MAX 个码点（可空） */
  before: string;
  after: string;
}

/** 码点数；再长只存前这么多，找回与高亮按这一截 */
export const NOTE_ANCHOR_TEXT_MAX = 1000;
/** 码点数 */
export const NOTE_ANCHOR_CONTEXT_MAX = 40;
const NOTE_ANCHOR_TURN_MAX = 100_000;

function anchorString(value: unknown, max: number, required: boolean): boolean {
  if (typeof value !== "string" || NOTE_BAD_CHAR.test(value)) return false;
  const length = [...value].length;
  return length <= max && (!required || value.trim() !== "");
}

/** 互联电脑上的助手按同一条 clean_note_anchor */
export function isNoteAnchor(value: unknown): value is NoteAnchor {
  if (typeof value !== "object" || value === null) return false;
  const turn: unknown = Reflect.get(value, "turn");
  const role: unknown = Reflect.get(value, "role");
  if (typeof turn !== "number" || !Number.isInteger(turn) || turn < 1 || turn > NOTE_ANCHOR_TURN_MAX) return false;
  if (role !== "user" && role !== "assistant") return false;
  return (
    anchorString(Reflect.get(value, "text"), NOTE_ANCHOR_TEXT_MAX, true) &&
    anchorString(Reflect.get(value, "before"), NOTE_ANCHOR_CONTEXT_MAX, false) &&
    anchorString(Reflect.get(value, "after"), NOTE_ANCHOR_CONTEXT_MAX, false)
  );
}

/**
 * null = 写得了，那一串第一条写给 session.author（自己的会话也能写，写给自己）。
 * 镜像会话同样能写：主人在自己电脑上那条原会话的页边看得到。
 * - owner-gone：开它的人已经不在这台互联电脑的名册里。
 * 互联电脑上的助手再按它记着的会话主人（镜像按关联的主人）核一次。
 */
export type CommentBlock = "no-name" | "unsigned" | "owner-gone";

export function commentBlockOf(
  workspace: Pick<RemoteWorkspace, "me"> & { notes: Pick<RemoteWorkspaceNotes, "people"> },
  session: Pick<RemoteSessionSummary, "author">,
): CommentBlock | null {
  if (workspace.me === null || workspace.me === "") return "no-name";
  if (session.author === null) return "unsigned";
  if (session.author.id === workspace.me) return null;
  const owner = session.author.id;
  if (!workspace.notes.people.some((person) => person.id === owner)) return "owner-gone";
  return null;
}

/**
 * id 是这台互联电脑名册里的身份 id，name 读的时候按名册现查（改名即变）；
 * 不在名册里了（被移除）是 null，界面绝不显示 id。
 */
export interface RemoteNotePerson {
  id: string;
  name: string | null;
}

export type RemoteNoteState = "open" | "done";

export interface RemoteNote {
  id: string;
  from: RemoteNotePerson;
  /** "everyone" = 这个共享工作区里的所有人 */
  to: RemoteNotePerson | "everyone";
  /** 去过首尾空白的纯文本，可能含换行 */
  text: string;
  /** 已换算到本机钟 */
  at: number;
  /** 这个共享工作区里的会话 id */
  about: string | null;
  state: RemoteNoteState;
  /** 与 doneAt（本机钟）在 open 时都是 null */
  doneBy: RemoteNotePerson | null;
  doneAt: number | null;
  /** 本机记的，按互联电脑与我在那台上的身份 */
  seen: boolean;
  /** 在场 = 这是一条评论；一串里的回复带的是那串的锚（抄来的：不认得 thread 的客户端照样把它挂在那段话上） */
  anchor?: NoteAnchor;
  /** 在场 = 这是一条回复：那串第一条的 id。第一条撤回了，回复照样凭它归成一串 */
  thread?: string;
  /** 回复的是那串里的哪一条（可以是第一条）；缺席 = 只是接着说 */
  re?: string;
  /** 在场 = about 是这个关联下的镜像会话（某人本机会话的副本），不是互联电脑上的会话 */
  link?: string;
}

export interface RemoteWorkspaceNotes {
  /** 新 → 旧 */
  items: RemoteNote[];
  /** true = 更早的留言没读进来（留言文件只读最后 1 MiB、每次最多回 300 条） */
  truncated: boolean;
  /** 按名字排序 */
  people: { id: string; name: string }[];
}

export type NoteAction = "done" | "reopen" | "retract";

/**
 * 界面、主进程、fixture 同一条；互联电脑上的助手按同一条规矩再拒。
 * 写给所有人的，起了名的人谁都能 done / reopen。只管权限、不管状态：对已经完成的再标完成不算越权
 */
export function noteActionAllowed(note: Pick<RemoteNote, "from" | "to">, me: string, action: NoteAction): boolean {
  if (action === "retract") return note.from.id === me;
  return note.from.id === me || note.to === "everyone" || note.to.id === me;
}

export interface RemoteNotePostArgs {
  /** RemoteWorkspace.host */
  host: string;
  /** RemoteWorkspace.id */
  workspaceId: string;
  to: string;
  text: string;
  about: string | null;
}

/**
 * 句子由 renderer 拼。
 * - invalid：含写给自己，或助手回了意外的东西；detail 是原话
 */
export type RemoteNotePostFailure = "offline" | "no-name" | "unknown-workspace" | "unknown-recipient" | "invalid";

export type RemoteNotePostResult = { ok: true } | { ok: false; failure: RemoteNotePostFailure; detail: string };

export interface RemoteNoteUpdateArgs {
  host: string;
  workspaceId: string;
  noteId: string;
  action: NoteAction;
}

/** 其余同 RemoteNotePostFailure */
export type RemoteNoteUpdateFailure = "offline" | "no-name" | "not-allowed" | "not-found" | "invalid";

export type RemoteNoteUpdateResult = { ok: true } | { ok: false; failure: RemoteNoteUpdateFailure; detail: string };

export interface RemoteNotesSeenArgs {
  host: string;
  workspaceId: string;
  noteIds: string[];
}

/**
 * 留言不另开通道读：跟着共享工作区的快照走（RemoteWorkspace.notes），不加轮询、不加长连接。
 * 发 / 改之后主进程立刻同步一次快照；标看过之后主进程把改过 seen 的快照推一次。
 */
export const remoteNotesChannels = {
  post: "remote:note-post",
  update: "remote:note-update",
  seen: "remote:notes-seen",
} as const;

function hasHostAndWorkspace(value: object): boolean {
  const host: unknown = Reflect.get(value, "host");
  return typeof host === "string" && host !== "" && isCloudWorkspaceId(Reflect.get(value, "workspaceId"));
}

export function isRemoteNotePostArgs(value: unknown): value is RemoteNotePostArgs {
  if (typeof value !== "object" || value === null || !hasHostAndWorkspace(value)) return false;
  const to: unknown = Reflect.get(value, "to");
  const text: unknown = Reflect.get(value, "text");
  const about: unknown = Reflect.get(value, "about");
  if (to !== "everyone" && !isPersonId(to)) return false;
  if (about !== null && !isUuid(about)) return false;
  return Reflect.get(value, "anchor") === undefined && typeof text === "string" && noteTextProblem(text) === null;
}

export function isRemoteNoteUpdateArgs(value: unknown): value is RemoteNoteUpdateArgs {
  if (typeof value !== "object" || value === null || !hasHostAndWorkspace(value)) return false;
  const action: unknown = Reflect.get(value, "action");
  return isNoteId(Reflect.get(value, "noteId")) && (action === "done" || action === "reopen" || action === "retract");
}

export function isRemoteNotesSeenArgs(value: unknown): value is RemoteNotesSeenArgs {
  if (typeof value !== "object" || value === null || !hasHostAndWorkspace(value)) return false;
  const ids: unknown = Reflect.get(value, "noteIds");
  return Array.isArray(ids) && ids.length <= NOTE_SEEN_MAX_IDS && ids.every(isNoteId);
}

/**
 * 评论按串读：第一条带锚、写给会话主人；回复带 thread（第一条的 id）与可选的 re，按时间平铺，不嵌套。
 * 一串的完成状态记在第一条上（助手把整串标成同一个状态）；第一条撤回了就看最早的那条回复。
 */
export interface CommentThread {
  id: string;
  /** null = 第一条撤回了，回复还在 */
  root: RemoteNote | null;
  /** 时间从旧到新，含第一条 */
  entries: RemoteNote[];
  anchor: NoteAnchor;
  about: string;
  link: string | undefined;
  state: RemoteNoteState;
  doneBy: RemoteNotePerson | null;
  doneAt: number | null;
}

/** link 为 undefined 时只收互联电脑上会话的评论，不收镜像的（会话 id 可能撞上本机会话的副本） */
export function commentThreads(notes: readonly RemoteNote[], about: string, link: string | undefined): CommentThread[] {
  const groups = new Map<string, RemoteNote[]>();
  for (const note of notes) {
    if (note.about !== about || note.anchor === undefined || note.link !== link) continue;
    const key = note.thread ?? note.id;
    groups.set(key, [...(groups.get(key) ?? []), note]);
  }
  const threads: CommentThread[] = [];
  for (const [id, group] of groups) {
    const entries = [...group].sort((a, b) => a.at - b.at || (a.thread === undefined ? -1 : b.thread === undefined ? 1 : 0));
    const root = entries.find((note) => note.id === id && note.thread === undefined) ?? null;
    const head = root ?? entries[0];
    if (head?.anchor === undefined) continue;
    threads.push({ id, root, entries, anchor: head.anchor, about, link, state: head.state, doneBy: head.doneBy, doneAt: head.doneAt });
  }
  return threads.sort((a, b) => (a.entries[0]?.at ?? 0) - (b.entries[0]?.at ?? 0));
}

/** 在这一串里写过的人与第一条写给的人（会话主人）；助手按同一条规矩核 */
export function threadMayMark(thread: Pick<CommentThread, "entries">, me: string): boolean {
  return thread.entries.some((note) => note.from.id === me || (note.to !== "everyone" && note.to.id === me));
}

/**
 * 这一条该不该提醒我：新开的一串提醒会话主人（第一条写给的人）；回复提醒会话主人与在它之前在这串里写过的人。
 * 自己写的不提醒；已完成的串不提醒
 */
export function commentNotifies(thread: Pick<CommentThread, "root" | "entries" | "state">, note: RemoteNote, me: string): boolean {
  if (thread.state !== "open" || note.from.id === me) return false;
  const owner = thread.root === null || thread.root.to === "everyone" ? null : thread.root.to.id;
  if (note.thread === undefined) return note.to !== "everyone" && note.to.id === me;
  if (owner === me) return true;
  return thread.entries.some((entry) => entry.from.id === me && entry.at <= note.at && entry.id !== note.id);
}

/**
 * 写一条评论：带 anchor 是新开一串，带 thread 是回复（二者恰有其一）。link 在场 = 写在镜像会话上。
 * 新开的一串写给会话主人（镜像是关联的主人），由助手按它记着的主人定，客户端不传收件人。
 */
export interface RemoteCommentPostArgs {
  host: string;
  workspaceId: string;
  about: string;
  link?: string;
  text: string;
  anchor?: NoteAnchor;
  thread?: string;
  re?: string;
}

/**
 * - unaddressable：commentBlockOf 不为 null，或互联电脑上找不到这条会话 / 关联的主人
 * - thread-gone：那一串已经整串撤回了
 * - thread-done：那一串已经标完成，先重新打开才能回复
 * - old-helper：互联电脑上跑的助手不认得评论串（不该发生：客户端总是带着自己那一版助手）
 */
export type RemoteCommentPostFailure = "offline" | "no-name" | "unknown-workspace" | "unaddressable" | "thread-gone" | "thread-done" | "old-helper" | "invalid";

export type RemoteCommentPostResult = { ok: true } | { ok: false; failure: RemoteCommentPostFailure; detail: string };

export interface RemoteThreadMarkArgs {
  host: string;
  workspaceId: string;
  thread: string;
  state: RemoteNoteState;
}

export type RemoteThreadMarkFailure = "offline" | "no-name" | "not-allowed" | "not-found" | "old-helper" | "invalid";

export type RemoteThreadMarkResult = { ok: true } | { ok: false; failure: RemoteThreadMarkFailure; detail: string };

/** 撤回一条评论或回复走 remoteNotesChannels.update（action: retract） */
export const remoteCommentChannels = {
  post: "remote:comment-post",
  mark: "remote:thread-mark",
} as const;

export function isRemoteCommentPostArgs(value: unknown): value is RemoteCommentPostArgs {
  if (typeof value !== "object" || value === null || !hasHostAndWorkspace(value)) return false;
  const about: unknown = Reflect.get(value, "about");
  const link: unknown = Reflect.get(value, "link");
  const text: unknown = Reflect.get(value, "text");
  const anchor: unknown = Reflect.get(value, "anchor");
  const thread: unknown = Reflect.get(value, "thread");
  const re: unknown = Reflect.get(value, "re");
  if (!isUuid(about) || (link !== undefined && !isLinkId(link))) return false;
  if (typeof text !== "string" || noteTextProblem(text) !== null) return false;
  if (anchor !== undefined) return isNoteAnchor(anchor) && thread === undefined && re === undefined;
  return isNoteId(thread) && (re === undefined || isNoteId(re));
}

export function isRemoteThreadMarkArgs(value: unknown): value is RemoteThreadMarkArgs {
  if (typeof value !== "object" || value === null || !hasHostAndWorkspace(value)) return false;
  const state: unknown = Reflect.get(value, "state");
  return isNoteId(Reflect.get(value, "thread")) && (state === "open" || state === "done");
}
