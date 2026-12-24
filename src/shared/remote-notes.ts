/**
 * 共享工作区里的留言 —— IPC 四层契约的第 1 层（2026-12-19）。
 *
 * 为什么有它：别人的会话只能看（只有开会话的人能接着聊），于是「我看了你那条，你再查一下 X」「消融我来跑，文字你来写」
 * 在产品里没有地方说。留言就是这条路：异步，存在互联电脑上（~/.orbita-shared/notes.jsonl），对方下次连上时读到。
 *
 * 规矩：
 * - 能登录那台互联电脑的人都读得到每一条留言，不管写给谁。「写给谁」只是提醒谁该看，不是权限，界面也不暗示私密。
 * - 一条留言 open 或 done。收件人与作者能标完成 / 重新打开；写给所有人的，这台互联电脑上起了名的人谁都能标（记下是谁）；
 *   作者能撤回自己的。别人一律不能改：主进程先拒，互联电脑上的助手再拒。状态变化是追加的记录，读的人折叠。
 * - 纯文本：界面按文字渲染、保留换行，不解析 Markdown / HTML，不抓取链接。
 * - **留言不进模型**：没有工具读它，也不放进任何会话的上下文或记忆。「从这条留言开个任务」只是把文字预填进输入框，发不发由人定。
 * - 看没看过记在本机（按互联电脑与身份），不记在互联电脑上。
 */
import { isUuid } from "./remote-sessions.ts";
import { isCloudWorkspaceId } from "./cloud-mirror.ts";
import { isPersonId } from "./remote-setup.ts";

/** 留言正文的长度上限（去首尾空白后的字符数，按 Unicode 码点数；互联电脑上的助手同一条） */
export const NOTE_TEXT_MAX = 2000;

/** 一次标记「看过」最多带几条 id（快照里一个共享工作区至多回 300 条，留余量） */
export const NOTE_SEEN_MAX_IDS = 500;

/** 留言 id：16 位小写十六进制（助手生成） */
const NOTE_ID_RE = /^[0-9a-f]{16}$/;

export function isNoteId(value: unknown): value is string {
  return typeof value === "string" && NOTE_ID_RE.test(value);
}

/**
 * 正文哪里不行（null = 可以）。与互联电脑上助手的 clean_note_text 同一条。
 * 去首尾空白的口径是 JavaScript 的 String.prototype.trim（空白 + 行终止符 + BOM）；助手按同一张表 strip，
 * 不用 Python 自己的 str.strip（两边的空白表不一样，边界上会一边收一边拒）。
 * 存与发的都是 trim 之后的文字。
 * - empty：去首尾空白后什么都没有；
 * - bad-char：换行与制表符以外的控制字符（含回车）、落单的代理项（写不成 UTF-8）、改写文字方向的控制符（会把留言周围的界面文字倒过来显示）；
 * - too-long：超过 NOTE_TEXT_MAX 个字符。
 */
export type NoteTextProblem = "empty" | "bad-char" | "too-long";

export function noteTextProblem(text: string): NoteTextProblem | null {
  const trimmed = text.trim();
  if (trimmed === "") return "empty";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]|\p{Cs}/u.test(trimmed)) return "bad-char";
  if ([...trimmed].length > NOTE_TEXT_MAX) return "too-long";
  return null;
}

/**
 * 留言里出现的一个人：id 是这台互联电脑名册里的身份 id，name 读的时候按名册现查（改名即变）；
 * 不在名册里了（被移除）是 null，界面写「未署名」那一套话，绝不显示 id。
 */
export interface RemoteNotePerson {
  id: string;
  name: string | null;
}

export type RemoteNoteState = "open" | "done";

export interface RemoteNote {
  /** 16 位十六进制（助手生成） */
  id: string;
  from: RemoteNotePerson;
  /** 写给谁；"everyone" = 这个共享工作区里的所有人 */
  to: RemoteNotePerson | "everyone";
  /** 去过首尾空白的正文（纯文本，可能含换行） */
  text: string;
  /** 留言时刻（互联电脑的钟，已换算到本机钟） */
  at: number;
  /** 关于哪条会话（这个共享工作区里的会话 id）；没有是 null */
  about: string | null;
  state: RemoteNoteState;
  /** state 为 done 时：谁标的、什么时候（本机钟）；open 时都是 null */
  doneBy: RemoteNotePerson | null;
  doneAt: number | null;
  /** 我看过没有（本机记的，按互联电脑与我在那台上的身份） */
  seen: boolean;
}

/** 一个共享工作区的留言（RemoteWorkspace.notes） */
export interface RemoteWorkspaceNotes {
  /** 新 → 旧 */
  items: RemoteNote[];
  /**
   * true = 更早的留言没读进来（互联电脑上的留言文件只读最后 1 MiB、每次最多回 300 条；文件压缩过也算）。
   * 界面在列表末尾说一句
   */
  truncated: boolean;
  /** 这台互联电脑名册里的全部人（选收件人用），按名字排序 */
  people: { id: string; name: string }[];
}

/** 对一条留言能做的事 */
export type NoteAction = "done" | "reopen" | "retract";

/**
 * 我有没有权对这条留言做这件事（界面按它出按钮，主进程按它先拒，fixture 同一条；互联电脑上的助手按同一条规矩再拒）：
 * - retract：只有作者；
 * - done / reopen：作者、收件人；写给所有人的谁都行（me 是起了名的人）。
 * 只管权限、不管状态：对已经完成的再标完成不算越权，主进程当成什么都不用做
 */
export function noteActionAllowed(note: Pick<RemoteNote, "from" | "to">, me: string, action: NoteAction): boolean {
  if (action === "retract") return note.from.id === me;
  return note.from.id === me || note.to === "everyone" || note.to.id === me;
}

/** 发一条留言 */
export interface RemoteNotePostArgs {
  /** 快照里的互联电脑名（RemoteWorkspace.host） */
  host: string;
  /** 共享工作区 id（RemoteWorkspace.id） */
  workspaceId: string;
  /** 收件人的身份 id，或 "everyone" */
  to: string;
  text: string;
  /** 关于哪条会话；没有是 null */
  about: string | null;
}

/**
 * 发留言的失败原因（句子由 renderer 拼）：
 * - offline：连不上互联电脑（草稿留在输入框里）
 * - no-name：我在这台互联电脑上还没起名 / 名册里没有我了（界面带去起名）
 * - unknown-workspace：这个共享工作区已经不在名单里
 * - unknown-recipient：收件人不在这台互联电脑的名册里了
 * - invalid：正文、收件人或 about 不合法（含写给自己），或助手回了意外的东西；detail 是原话
 */
export type RemoteNotePostFailure = "offline" | "no-name" | "unknown-workspace" | "unknown-recipient" | "invalid";

export type RemoteNotePostResult = { ok: true } | { ok: false; failure: RemoteNotePostFailure; detail: string };

/** 标完成 / 重新打开 / 撤回一条留言 */
export interface RemoteNoteUpdateArgs {
  host: string;
  workspaceId: string;
  noteId: string;
  action: NoteAction;
}

/**
 * - not-allowed：不是作者 / 收件人（撤回只有作者），主进程与助手都拒
 * - not-found：留言不在了（撤回了、太旧没读进来）
 * - 其余同 RemoteNotePostFailure
 */
export type RemoteNoteUpdateFailure = "offline" | "no-name" | "not-allowed" | "not-found" | "invalid";

export type RemoteNoteUpdateResult = { ok: true } | { ok: false; failure: RemoteNoteUpdateFailure; detail: string };

/** 把一些留言记成看过（打开留言视图时，看得见的那些） */
export interface RemoteNotesSeenArgs {
  host: string;
  workspaceId: string;
  noteIds: string[];
}

/**
 * 留言的通道。留言本身不另开通道读：跟着共享工作区的快照走（remotePushChannels.snapshot，RemoteWorkspace.notes），
 * 不加轮询、不加长连接。发 / 改之后主进程立刻同步一次快照；标看过之后主进程把改过 seen 的快照推一次。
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
