/**
 * 共享工作区里的留言，存在互联电脑上（~/.orbita-shared/notes.jsonl）。
 * - 能登录那台互联电脑的人都读得到每一条留言。「写给谁」只是提醒谁该看，不是权限，界面也不暗示私密。
 * - 状态变化是追加的记录，读的人折叠。
 * - 纯文本：不解析 Markdown / HTML，不抓取链接。
 * - **留言不进模型**：没有工具读它，也不放进任何会话的上下文或记忆。
 * - 看没看过记在本机（按互联电脑与身份），不记在互联电脑上。
 */
import { isUuid, type RemoteSessionSummary, type RemoteWorkspace } from "./remote-sessions.ts";
import { isCloudWorkspaceId } from "./cloud-mirror.ts";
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
 * null = 写得了，写给 session.author。
 * - mirror：别人本机会话的副本。主人在自己电脑上当本机会话看它，那里不显示意见——写了他在原处看不到；
 * - owner-gone：开它的人已经不在这台互联电脑的名册里。
 * 互联电脑上的助手再按它记着的会话主人核一次（主人得是收件人）。
 */
export type CommentBlock = "no-name" | "mirror" | "unsigned" | "own" | "owner-gone";

export function commentBlockOf(
  workspace: Pick<RemoteWorkspace, "me"> & { notes: Pick<RemoteWorkspaceNotes, "people"> },
  session: Pick<RemoteSessionSummary, "author" | "origin">,
): CommentBlock | null {
  if (workspace.me === null || workspace.me === "") return "no-name";
  if (session.origin !== undefined) return "mirror";
  if (session.author === null) return "unsigned";
  if (session.author.id === workspace.me) return "own";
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
  /** 在场 = 这是一条意见（写给 about 那条会话的主人） */
  anchor?: NoteAnchor;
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
  /** 在场时 about 必须有、to 必须是那条会话的主人 */
  anchor?: NoteAnchor;
}

/**
 * 句子由 renderer 拼。
 * - invalid：含写给自己，或助手回了意外的东西；detail 是原话
 * - unaddressable：commentBlockOf 不为 null，或互联电脑上记着的会话主人不是收件人
 */
export type RemoteNotePostFailure = "offline" | "no-name" | "unknown-workspace" | "unknown-recipient" | "unaddressable" | "invalid";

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
  const anchor: unknown = Reflect.get(value, "anchor");
  if (anchor !== undefined && (!isNoteAnchor(anchor) || about === null || to === "everyone")) return false;
  return typeof text === "string" && noteTextProblem(text) === null;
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
