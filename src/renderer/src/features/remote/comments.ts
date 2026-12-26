/**
 * 找回原文只认字：第几轮 + 谁说的 + 原文，同一轮同一角色里出现几次时按前后文挑。比对时跳过空白、标点与符号：
 * 记录里是 Markdown（`**`、`|`、反引号），划选拿到的是渲染后的字。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { CommentBlock, CommentThread, NoteAnchor, RemoteNote } from "@shared/remote-notes";
import type { RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import type { LocalComment } from "@shared/local-comments";
import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import { NOTE_ANCHOR_CONTEXT_MAX, NOTE_ANCHOR_TEXT_MAX, commentNotifies, commentThreads, isNoteAnchor, threadMayMark } from "../../../../shared/remote-notes.ts";
import { isMirroredSession, referredByLink } from "../../../../shared/cloud-mirror.ts";
import type { KeptComment } from "@shared/kept-comments";
import { cloudRefOf, currentCloudRef } from "../../../../shared/remote-sessions.ts";
import {
  QUOTE_SESSION_OWNER_MAX,
  QUOTE_SESSION_TITLE_MAX,
  normalizeSelectedText,
  parseQuotedMessage,
  type QuoteSession,
} from "../../../../shared/quote.ts";
import type { Messages } from "../../messages-en.ts";
import type { SourcedThread } from "./TranscriptComments.tsx";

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

/** 找不回原文的串不丢，进 lost */
export interface PlacedThreads<T extends CommentThread = CommentThread> {
  places: Map<string, CommentPlace>;
  lost: T[];
}

export function placeThreads<T extends CommentThread>(transcript: readonly TranscriptItem[], threads: readonly T[]): PlacedThreads<T> {
  const places = new Map<string, CommentPlace>();
  const lost: T[] = [];
  for (const thread of threads) {
    const place = placeOf(transcript, thread.anchor);
    if (place === null) lost.push(thread);
    else places.set(thread.id, place);
  }
  return { places, lost };
}

/** 页边里一张卡：想落的位置（它那段话的顶）与量到的高 */
export interface CardBox {
  id: string;
  want: number;
  height: number;
}

/**
 * 卡按那段话的位置排，挤了往下让。active（正在写、刚点开的）那张总与自己那段话齐平：在它前面的往上让，
 * 让到页边顶上外面也行；在它后面的往下让。没有 active 时从上往下排，不高过 floor（页边顶上那一排键的下缘）
 */
export function layoutCards(boxes: readonly CardBox[], gap: number, active: string | null = null, floor = 0): Map<string, number> {
  const sorted = [...boxes].sort((a, b) => a.want - b.want || a.id.localeCompare(b.id));
  const tops = new Map<string, number>();
  const pin = active === null ? -1 : sorted.findIndex((box) => box.id === active);
  if (pin < 0) {
    let bottom = -Infinity;
    for (const box of sorted) {
      const top = Math.max(box.want, bottom + gap, floor);
      tops.set(box.id, top);
      bottom = top + box.height;
    }
    return tops;
  }
  const pinned = sorted[pin] as CardBox;
  const pinTop = Math.max(pinned.want, floor);
  tops.set(pinned.id, pinTop);
  let ceiling = pinTop;
  for (let index = pin - 1; index >= 0; index -= 1) {
    const box = sorted[index] as CardBox;
    const top = Math.min(box.want, ceiling - gap - box.height);
    tops.set(box.id, top);
    ceiling = top;
  }
  let bottom = pinTop + pinned.height;
  for (const box of sorted.slice(pin + 1)) {
    const top = Math.max(box.want, bottom + gap);
    tops.set(box.id, top);
    bottom = top + box.height;
  }
  return tops;
}

/** 一段竖直的范围（视口坐标） */
export interface Span {
  top: number;
  bottom: number;
}

/**
 * 刚打开的卡要整张看得见：滚动区往下（正）或往上（负）滚多少。只滚刚好够的那一点；
 * 卡比可见区还高时让卡顶（与它那段话）留在可见区里
 */
export function revealDelta(card: Span, view: Span, pad: number): number {
  const top = view.top + pad;
  const bottom = view.bottom - pad;
  if (card.top < top) return card.top - top;
  if (card.bottom <= bottom) return 0;
  return Math.min(card.bottom - bottom, card.top - top);
}

/** 写了一半的评论与回复，按会话与那张卡记：卡在页边与浮卡之间挪、页边开合重挂时字还在；发出去或取消才清 */
export interface CommentDrafts {
  get: (key: string) => string;
  set: (key: string, text: string) => void;
}

export function commentDrafts(): CommentDrafts {
  const texts = new Map<string, string>();
  return {
    get: (key) => texts.get(key) ?? "",
    set: (key, text) => {
      if (text === "") texts.delete(key);
      else texts.set(key, text);
    },
  };
}

export function newCommentDraftKey(source: string, messageId: string, anchorText: string): string {
  return JSON.stringify(["new", source, messageId, anchorText]);
}

export function replyDraftKey(source: string, threadId: string): string {
  return JSON.stringify(["reply", source, threadId]);
}

/**
 * 消息列与页边这一行至少这么宽才放页边（正文至少 344 + 间隔 16 + 页边 240）。1440 宽的窗口开着侧栏与状态卡时这一行约 620，
 * 要放得下；右栏里读会话那一格只有三百来宽，用段尾的小标
 */
export const MARGIN_WIDTH = 240;
export const MARGIN_MIN_TRANSCRIPT = 600;

export function marginFits(transcriptWidth: number): boolean {
  return transcriptWidth >= MARGIN_MIN_TRANSCRIPT;
}

/** 按「引用」或「评论」新开一张卡：页边关着就打开（卡不能落在看不见的地方），放不下页边就浮着 */
export function openCardFor(margin: { on: boolean; fits: boolean }): { turnOn: boolean; floating: boolean } {
  return { turnOn: !margin.on, floating: !margin.fits };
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
  | { kind: "remote"; host: string };

export function mainQuoteRefusal(slot: MainSlot, t: Messages): string | null {
  if (slot.kind === "local") return slot.readOnly ? t.comments.quoteRefused.readOnly : null;
  if (slot.kind === "overlay") return t.comments.quoteRefused.overlay;
  return t.comments.quoteRefused.remote(slot.host);
}

export function quoteSessionOf(workspace: Pick<RemoteWorkspace, "host" | "id">, session: RemoteSessionSummary): QuoteSession {
  return {
    ref: cloudRefOf(workspace, session),
    owner: session.author === null ? null : clip(session.author.name, QUOTE_SESSION_OWNER_MAX, "start"),
    title: clip(session.title, QUOTE_SESSION_TITLE_MAX, "start"),
  };
}

/** 只在我自己的会话里：别人开的、还没完成的串 */
export function handable(thread: CommentThread, me: string): boolean {
  const head = thread.root ?? thread.entries[0];
  return thread.state === "open" && head !== undefined && head.from.id !== me;
}

/** 看到这张卡就算看过的那几条 */
export function unseenIn(thread: CommentThread, me: string): RemoteNote[] {
  return thread.entries.filter((note) => !note.seen && commentNotifies(thread, note, me));
}

/** 原文加整串，按时间；不自动发 */
export function threadDraft(thread: CommentThread, nameOf: (note: RemoteNote) => string, t: Messages): string {
  const lines = thread.entries.map((note) => t.comments.draftLine(nameOf(note), note.text));
  return t.comments.draft(thread.anchor.turn, thread.anchor.role, thread.anchor.text, lines.join("\n"));
}

export function appendDraft(current: string, draft: string): string {
  return current.trim() === "" ? draft : `${current.replace(/\s+$/, "")}\n\n${draft}`;
}

const MARGIN_KEY = "orbita.comments.margin";
/** 记最近动过的这么多条会话；多了丢最久没动的 */
const MARGIN_KEEP = 500;

type MarginStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): MarginStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readMarginMap(storage: MarginStorage | null): [string, boolean][] {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(MARGIN_KEY) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter((entry): entry is [string, boolean] => Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "boolean")
      : [];
  } catch {
    return [];
  }
}

/** 按会话记；没动过的：有未完成的串就开，没有就关 */
export function marginOn(key: string, hasOpen: boolean, storage: MarginStorage | null = browserStorage()): boolean {
  const found = readMarginMap(storage).find(([entry]) => entry === key);
  return found === undefined ? hasOpen : found[1];
}

/** 按 cloud: 引用记的开合，跟着电脑的新名字 */
export function renameMarginRefs(renamed: Readonly<Record<string, string>>, storage: MarginStorage | null = browserStorage()): void {
  const entries = readMarginMap(storage);
  let changed = false;
  const moved = entries.map(([key, on]): [string, boolean] => {
    const next = currentCloudRef(renamed, key);
    if (next !== key) changed = true;
    return [next, on];
  });
  if (!changed) return;
  const seen = new Set<string>();
  const kept = moved.reverse().filter(([key]) => (seen.has(key) ? false : (seen.add(key), true))).reverse();
  try {
    storage?.setItem(MARGIN_KEY, JSON.stringify(kept));
  } catch {
    // 存不下就留着旧的
  }
}

export function rememberMargin(key: string, on: boolean, storage: MarginStorage | null = browserStorage()): void {
  const next = [...readMarginMap(storage).filter(([entry]) => entry !== key), [key, on] as [string, boolean]].slice(-MARGIN_KEEP);
  try {
    storage?.setItem(MARGIN_KEY, JSON.stringify(next));
  } catch {
    // 存不下就只在这次打开里生效
  }
}

/** 本机评论里「我」的 id：不是哪台互联电脑上的身份 */
export const LOCAL_ME = "local:me";

/** 收回本机时抄下来的别人那条，按条区分，名字是抄的那一刻的 */
export function localNoteOf(comment: LocalComment): RemoteNote {
  const me = { id: LOCAL_ME, name: null };
  return {
    id: comment.id,
    from: comment.by === null ? me : { id: `copy:${comment.id}`, name: comment.by.name },
    to: me,
    text: comment.text,
    at: comment.at,
    about: comment.sessionId,
    state: comment.state,
    doneBy: comment.state === "done" ? me : null,
    doneAt: comment.doneAt,
    seen: true,
    anchor: comment.anchor,
    ...(comment.thread === undefined ? {} : { thread: comment.thread }),
    ...(comment.re === undefined ? {} : { re: comment.re }),
  };
}

export function sourcedThreads(threads: readonly CommentThread[], origin: SourcedThread["origin"], me: string): SourcedThread[] {
  return threads.map((thread) => ({ ...thread, origin, me, canMark: origin !== "cloud" || threadMayMark(thread, me) }));
}

/** kept 的串回复传不到队友、也撤回不了 */
export function threadAffordances(thread: Pick<SourcedThread, "origin" | "state" | "canMark">): { reply: boolean; retract: boolean; mark: boolean; keptNote: boolean } {
  const kept = thread.origin === "kept";
  return { reply: !kept && thread.state === "open", retract: !kept, mark: thread.canMark, keptNote: kept };
}

export function referredTargetsOf(
  meta: SessionMeta | undefined,
  metas: readonly SessionMeta[],
  links: readonly CloudLinkView[],
  snapshot: RemoteSnapshot | null | "loading",
): { link: CloudLinkView; workspace: RemoteWorkspace }[] {
  if (meta === undefined || snapshot === null || snapshot === "loading") return [];
  const byLink = referredByLink(
    metas,
    links.map((link) => ({ localWorkspaceId: link.localWorkspaceId, linkId: link.linkId, pendingUnlink: link.state === "pending-unlink" })),
  );
  return links.flatMap((link) => {
    if (link.state === "pending-unlink" || byLink.get(link.localWorkspaceId)?.has(meta.id) !== true) return [];
    const workspace = snapshot.workspaces.find((candidate) => candidate.host === link.computerName && candidate.id === link.cloudWorkspaceId);
    return workspace === undefined || workspace.me === null ? [] : [{ link, workspace }];
  });
}

/** 副本在、只是这一刻快照里没有（连不上、还没同步到）的串仍按互联电脑上的出，回复照常送达 */
export function keptThreadsOf(
  kept: readonly KeptComment[],
  sessionId: string,
  targets: readonly { link: CloudLinkView }[],
  shown: readonly CommentThread[],
): { cloud: SourcedThread[]; kept: SourcedThread[] } {
  const shownThreads = new Set(shown.map((thread) => thread.id));
  for (const thread of shown) for (const note of thread.entries) shownThreads.add(note.thread ?? note.id);
  const groups = new Map<string, KeptComment[]>();
  for (const entry of kept) {
    if (entry.note.about !== sessionId) continue;
    const thread = entry.note.thread ?? entry.note.id;
    if (shownThreads.has(thread)) continue;
    groups.set(thread, [...(groups.get(thread) ?? []), entry]);
  }
  const cloud: SourcedThread[] = [];
  const detached: SourcedThread[] = [];
  for (const group of groups.values()) {
    const first = group[0] as KeptComment;
    const live = targets.some(
      ({ link }) => link.computerId === first.computerId && link.cloudWorkspaceId === first.cloudWorkspaceId && link.linkId === first.linkId,
    );
    const away = !live || group.some((entry) => !entry.attached);
    const notes = group.map((entry): RemoteNote => {
      if (!away) return entry.note;
      const { link: _link, ...rest } = entry.note;
      return rest;
    });
    const threads = commentThreads(notes, sessionId, away ? undefined : first.linkId);
    if (away) detached.push(...sourcedThreads(threads, "kept", first.owner));
    else cloud.push(...sourcedThreads(threads, "cloud", first.owner));
  }
  return { cloud, kept: detached };
}

/** 本机这条会话此刻在哪个共享工作区里有副本；没有 = 只有我看得到 */
export function mirrorTargetOf(
  meta: SessionMeta | undefined,
  links: readonly CloudLinkView[],
  snapshot: RemoteSnapshot | null | "loading",
): { link: CloudLinkView; workspace: RemoteWorkspace } | null {
  if (meta === undefined || snapshot === null || snapshot === "loading") return null;
  const link = links.find((candidate) => candidate.state !== "pending-unlink" && isMirroredSession(meta, candidate.localWorkspaceId, candidate.linkId));
  if (link === undefined) return null;
  const workspace = snapshot.workspaces.find((candidate) => candidate.host === link.computerName && candidate.id === link.cloudWorkspaceId);
  return workspace === undefined || workspace.me === null ? null : { link, workspace };
}

type CloudTarget = { link: CloudLinkView; workspace: RemoteWorkspace };

/** 开给了几处时新开的串只留在本机（writeTo 为 null）：不替主人决定给哪一批队友看 */
export function localThreadPlan(input: {
  sessionId: string;
  localThreads: readonly SourcedThread[];
  target: CloudTarget | null;
  referred: readonly CloudTarget[];
  kept: readonly KeptComment[];
}): { threads: SourcedThread[]; cloudTargets: CloudTarget[]; writeTo: CloudTarget | null } {
  const cloudTargets = input.target !== null ? [input.target] : [...input.referred];
  const shown = cloudTargets.flatMap(({ link, workspace }) =>
    sourcedThreads(commentThreads(workspace.notes.items, input.sessionId, link.linkId), "cloud", workspace.me ?? ""),
  );
  const extra = keptThreadsOf(input.kept, input.sessionId, cloudTargets, shown);
  const threads = [...input.localThreads, ...shown, ...extra.cloud, ...extra.kept].sort((a, b) => (a.entries[0]?.at ?? 0) - (b.entries[0]?.at ?? 0));
  return { threads, cloudTargets, writeTo: cloudTargets.length === 1 ? (cloudTargets[0] ?? null) : null };
}
