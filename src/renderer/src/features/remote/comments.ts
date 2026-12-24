/**
 * 找回原文只认字：第几轮 + 谁说的 + 原文，同一轮同一角色里出现几次时按前后文挑。比对时跳过空白、标点与符号：
 * 记录里是 Markdown（`**`、`|`、反引号），划选拿到的是渲染后的字。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { CommentBlock, NoteAnchor, RemoteNote } from "@shared/remote-notes";
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { NOTE_ANCHOR_CONTEXT_MAX, NOTE_ANCHOR_TEXT_MAX, isNoteAnchor } from "../../../../shared/remote-notes.ts";
import { cloudRefOf } from "../../../../shared/remote-sessions.ts";
import {
  QUOTE_SESSION_OWNER_MAX,
  QUOTE_SESSION_TITLE_MAX,
  normalizeSelectedText,
  parseQuotedMessage,
  type QuoteSession,
} from "../../../../shared/quote.ts";
import type { Messages } from "../../messages-en.ts";

const SKIP = /[\s\p{P}\p{S}]/u;

/** offset 是段内的 UTF-16 下标 */
interface PassagePoint {
  node: number;
  offset: number;
}

interface Squeezed {
  hay: string;
  points: PassagePoint[];
}

function squeeze(segments: readonly string[]): Squeezed {
  let hay = "";
  const points: PassagePoint[] = [];
  segments.forEach((segment, node) => {
    let offset = 0;
    for (const char of segment) {
      if (!SKIP.test(char)) {
        hay += char;
        for (let unit = 0; unit < char.length; unit += 1) points.push({ node, offset: offset + unit });
      }
      offset += char.length;
    }
  });
  return { hay, points };
}

function squeezeText(text: string): string {
  return squeeze([text]).hay;
}

function commonSuffix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
  return n;
}

function commonPrefix(a: string, b: string, from: number): number {
  let n = 0;
  while (from + n < a.length && n < b.length && a[from + n] === b[n]) n += 1;
  return n;
}

/** 多处出现时按前后文打分，同分取最前的。end 是开区间 */
export function findPassage(
  segments: readonly string[],
  passage: Pick<NoteAnchor, "text" | "before" | "after">,
): { start: PassagePoint; end: PassagePoint; score: number } | null {
  const needle = squeezeText(passage.text);
  if (needle === "") return null;
  const { hay, points } = squeeze(segments);
  const before = squeezeText(passage.before);
  const after = squeezeText(passage.after);
  let best: { at: number; score: number } | null = null;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const score = commonSuffix(hay.slice(0, at), before) + commonPrefix(hay, after, at + needle.length);
    if (best === null || score > best.score) best = { at, score };
  }
  if (best === null) return null;
  const first = points[best.at] as PassagePoint;
  const last = points[best.at + needle.length - 1] as PassagePoint;
  return { start: first, end: { node: last.node, offset: last.offset + 1 }, score: best.score };
}

/** 引用块不算，那是别处的话 */
function userText(item: Extract<TranscriptItem, { role: "user" }>): string {
  const raw = item.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  return parseQuotedMessage(raw).text;
}

/** 助手消息的键是 `记录 id:块下标`，同 ChatView 里文本块的键 */
interface CommentPlace {
  messageId: string;
  entryKey: string;
}

export function placeOf(transcript: readonly TranscriptItem[], anchor: NoteAnchor): CommentPlace | null {
  let turn = 0;
  let best: { place: CommentPlace; score: number } | null = null;
  for (const item of transcript) {
    if (item.role === "user") turn += 1;
    if (turn !== anchor.turn || item.role !== anchor.role) continue;
    if (item.role === "user") {
      const hit = findPassage([userText(item)], anchor);
      if (hit !== null && (best === null || hit.score > best.score)) best = { place: { messageId: item.id, entryKey: item.id }, score: hit.score };
      continue;
    }
    if (item.role !== "assistant") continue;
    for (const [index, block] of item.content.entries()) {
      if (block.type !== "text") continue;
      const hit = findPassage([block.text], anchor);
      if (hit !== null && (best === null || hit.score > best.score)) {
        best = { place: { messageId: item.id, entryKey: `${item.id}:${index}` }, score: hit.score };
      }
    }
  }
  return best?.place ?? null;
}

/** 找不回原文的不丢，进 lost */
export interface PlacedComments {
  byEntry: Map<string, RemoteNote[]>;
  places: Map<string, CommentPlace>;
  lost: RemoteNote[];
}

/** 时间从旧到新：读起来是一段对话的顺序 */
export function placeComments(transcript: readonly TranscriptItem[], notes: readonly RemoteNote[], sessionId: string): PlacedComments {
  const byEntry = new Map<string, RemoteNote[]>();
  const places = new Map<string, CommentPlace>();
  const lost: RemoteNote[] = [];
  const comments = notes.filter((note) => note.about === sessionId && note.anchor !== undefined).sort((a, b) => a.at - b.at);
  for (const note of comments) {
    const place = note.anchor === undefined ? null : placeOf(transcript, note.anchor);
    if (place === null) {
      lost.push(note);
      continue;
    }
    places.set(note.id, place);
    byEntry.set(place.entryKey, [...(byEntry.get(place.entryKey) ?? []), note]);
  }
  return { byEntry, places, lost };
}

function clip(text: string, max: number, from: "start" | "end"): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return from === "start" ? chars.slice(0, max).join("") : chars.slice(chars.length - max).join("");
}

/** 契约不许锚里有回车、控制字符与改写方向的控制符 */
function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]|\p{Cs}/gu, " ");
}

/** 没有轮号（不该发生）或规整后是空的：null */
export function anchorOf(
  selection: { role: "user" | "assistant"; turn?: number; text: string },
  context: { before: string; after: string },
): NoteAnchor | null {
  if (selection.turn === undefined) return null;
  const text = clip(normalizeSelectedText(clean(selection.text)), NOTE_ANCHOR_TEXT_MAX, "start");
  const anchor: NoteAnchor = {
    turn: selection.turn,
    role: selection.role,
    text,
    before: clip(clean(context.before), NOTE_ANCHOR_CONTEXT_MAX, "end"),
    after: clip(clean(context.after), NOTE_ANCHOR_CONTEXT_MAX, "start"),
  };
  return isNoteAnchor(anchor) ? anchor : null;
}

export function passagePreview(text: string, max = 80): string {
  const flat = Array.from(text.replace(/\s+/g, " ").trim());
  return flat.length <= max ? flat.join("") : `${flat.slice(0, max).join("")}…`;
}

export function commentBlockText(block: CommentBlock, host: string, t: Messages): string {
  return t.comments.blocked[block](host);
}

type MainSlot =
  | { kind: "local"; readOnly: boolean }
  | { kind: "overlay" }
  | { kind: "teammates" }
  | { kind: "remote"; host: string };

export function mainQuoteRefusal(slot: MainSlot, t: Messages): string | null {
  if (slot.kind === "local") return slot.readOnly ? t.comments.quoteRefused.readOnly : null;
  if (slot.kind === "overlay") return t.comments.quoteRefused.overlay;
  if (slot.kind === "teammates") return t.comments.quoteRefused.teammates;
  return t.comments.quoteRefused.remote(slot.host);
}

export function quoteSessionOf(workspace: Pick<RemoteWorkspace, "host" | "id">, session: RemoteSessionSummary): QuoteSession {
  return {
    ref: cloudRefOf(workspace, session),
    owner: session.author === null ? null : clip(session.author.name, QUOTE_SESSION_OWNER_MAX, "start"),
    title: clip(session.title, QUOTE_SESSION_TITLE_MAX, "start"),
  };
}

/** 「交给智能体」与侧栏的数都只算它 */
export function openForMe(note: RemoteNote, me: string): boolean {
  return note.state === "open" && note.from.id !== me && note.to !== "everyone" && note.to.id === me;
}

export function agentDraft(note: RemoteNote, author: string, t: Messages): string {
  const anchor = note.anchor;
  if (anchor === undefined) return note.text;
  return t.comments.draft(author, anchor.turn, anchor.role, anchor.text, note.text);
}

export function appendDraft(current: string, draft: string): string {
  return current.trim() === "" ? draft : `${current.replace(/\s+$/, "")}\n\n${draft}`;
}

export function splitByState(notes: readonly RemoteNote[]): { open: RemoteNote[]; done: RemoteNote[] } {
  return { open: notes.filter((note) => note.state === "open"), done: notes.filter((note) => note.state === "done") };
}
