/**
 * 评论卡与引用卡：卡在消息列右边的页边里，与那段话齐平，挤了就往下让；正文里只留一层淡淡的标记（CSS 自定义高亮，不改 DOM）。
 * 转录区太窄放不下页边（右栏读会话那一格）、或页边关着时，那段话上点一下浮出同一张卡；窄的地方评论在段尾多一个带数的小标。
 * 评论是给人看的纯文本，也不进模型：「交给智能体」只往输入框里放一段草稿，不发。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { noteTextProblem, NOTE_TEXT_MAX, type CommentThread, type NoteAnchor, type RemoteNote, type RemoteNoteState } from "@shared/remote-notes";
import type { TextQuote } from "@shared/quote";
import { Icon } from "../../shell/Icon";
import { isSubmitKey } from "../../shell/composer-keys.ts";
import { relativeTime } from "../../shell/relative-time.ts";
import { useT } from "../../locale.ts";
import { Notice } from "../chat/ChatView";
import {
  SelectionActionsContext,
  TranscriptMarginContext,
  revealMessage,
  type MarginQuotes,
  type SelectionActions,
  type TranscriptMargin,
  type TranscriptOrigin,
} from "../chat/transcript-extras.tsx";
import { QuoteCard, quoteRange, useQuoteBasket } from "../chat/QuoteBasket.tsx";
import { keyCarrier, touchQuote, waitingQuotes, type PendingQuote, type QuoteDestination, type QuoteTouches } from "../chat/quote-basket.ts";
import {
  anchorOf,
  commentDrafts,
  findPassage as passageIn,
  handable,
  layoutCards,
  marginFits,
  marginOn,
  MARGIN_WIDTH,
  newCommentDraftKey,
  openCardFor,
  passagePreview,
  placeOf,
  placeThreads,
  rememberMargin,
  replyDraftKey,
  revealDelta,
  threadAffordances,
  threadDraft,
  unseenIn,
  type CardBox,
  type PlacedThreads,
} from "./comments.ts";
import { notePersonName } from "./remote-notes.ts";
import "../settings/providers-view.css";
import "./comments.css";

/** kept = 队友写在已删副本上、只在我本机留着的串。me 是我在那一边的身份 */
export interface SourcedThread extends CommentThread {
  origin: "local" | "cloud" | "kept";
  me: string;
  canMark: boolean;
}

export type CommentPost = { kind: "new"; anchor: NoteAnchor } | { kind: "reply"; thread: SourcedThread; re?: string };

/** 一条会话的评论从哪来、写到哪去；失败回给人看的一句话，成功回 null */
export interface CommentSource {
  /** 页边开关按它记 */
  key: string;
  /** 读回来了：页边默认开不开按这一刻有没有未完成的串定，之后来了新的也不替人打开 */
  ready: boolean;
  threads: SourcedThread[];
  /** null = 写得了 */
  blocked: string | null;
  /** 新开一串的人看得到的范围 */
  visibility: { kind: "private" } | { kind: "shared"; host: string };
  /** 我自己的会话：别人开的串上出「交给智能体」 */
  mine: boolean;
  /** 互联电脑上的会话：引用卡与摘抄记出处用；本机的是 null */
  origin: TranscriptOrigin | null;
  /** 会话已共享、本机还有没传上去的 */
  pendingUpload: { count: number; upload: () => void } | null;
  post: (input: CommentPost, text: string) => Promise<string | null>;
  mark: (thread: SourcedThread, state: RemoteNoteState) => Promise<string | null>;
  retract: (thread: SourcedThread, note: RemoteNote) => Promise<string | null>;
  markSeen: (thread: SourcedThread, noteIds: readonly string[]) => void;
}

/** 状态卡上「评论」那一行要的 */
export interface CommentStatus {
  open: number;
  on: boolean;
  setOn: (on: boolean) => void;
  /** 页边关着时来了新的：数一变，这一行闪一下 */
  flash: number;
}

interface Editing {
  anchor: NoteAnchor;
  messageId: string;
}

interface Geo {
  /** 那段话的顶（相对这一行） */
  top: number;
  /** 段尾：标记与浮卡落在这里 */
  endLeft: number;
  endTop: number;
  endBottom: number;
}

const CARD_GAP = 8;
const REVEAL_PAD = 12;
const FLOAT_WIDTH = 300;
const EDITING = "__editing";
/** 引用卡在卡位、浮卡、高度表里的键；评论串的 id 是 16 位十六进制，撞不上 */
const quoteKey = (id: string): string => `q:${id}`;

function marginQuotesSig(quotes: MarginQuotes): string {
  const { destination } = quotes;
  const where = destination.kind === "ready" ? ["ready", destination.key, destination.sessionId ?? "", destination.title] : ["refused", destination.why];
  return JSON.stringify([quotes.source, quotes.fresh, ...where]);
}

/** 跟着会话与卡记，不跟着输入框：输入框在页边与浮卡之间挪、页边开合时会重挂 */
const drafts = commentDrafts();

/**
 * 那张卡（连同它那段话）在滚动区里整张露出来；滚刚好够的一点。页边里的卡不算压在页边顶上那一排键底下的那截。
 * onlyIfSeen：版面变了之后补的那一下，那段话本来就不在可见区里（人滚走了）就不去拽
 */
function revealCard(card: HTMLElement, row: HTMLElement, where: Geo | undefined, onlyIfSeen: boolean): void {
  const container = row.closest<HTMLElement>(".scroll");
  if (container === null) return;
  const box = container.getBoundingClientRect();
  const rect = card.getBoundingClientRect();
  const rowTop = row.getBoundingClientRect().top;
  const passageTop = where === undefined ? rect.top : rowTop + where.top;
  const head = card.closest(".comment-margin")?.querySelector<HTMLElement>(".comment-margin-head") ?? null;
  const headBottom = head === null || head.offsetHeight === 0 ? -Infinity : head.getBoundingClientRect().bottom;
  const view = { top: Math.max(0, box.top), bottom: Math.min(window.innerHeight, box.bottom) };
  if (onlyIfSeen && (where === undefined || rowTop + where.endBottom < view.top || passageTop > view.bottom)) return;
  const delta = revealDelta(
    { top: Math.min(rect.top, passageTop), bottom: rect.bottom },
    { top: Math.max(view.top, headBottom), bottom: view.bottom },
    REVEAL_PAD,
  );
  if (Math.abs(delta) >= 1) container.scrollBy({ top: delta, behavior: "smooth" });
}

/** 每个视图一份：主区与右栏可能同时各有一份，合起来交给 CSS.highlights */
const painted = new Map<symbol, { open: Range[]; done: Range[] }>();

function repaint(): void {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  const all = [...painted.values()];
  const open = all.flatMap((entry) => entry.open);
  const done = all.flatMap((entry) => entry.done);
  if (open.length === 0) CSS.highlights.delete("orbita-comment");
  else CSS.highlights.set("orbita-comment", new Highlight(...open));
  if (done.length === 0) CSS.highlights.delete("orbita-comment-done");
  else CSS.highlights.set("orbita-comment-done", new Highlight(...done));
}

/** 没挂载（虚拟化收起了）是 null */
function rangeOf(host: HTMLElement, messageId: string, anchor: NoteAnchor): Range | null {
  let best: { range: Range; score: number } | null = null;
  for (const block of host.querySelectorAll<HTMLElement>(`[data-quote-id="${CSS.escape(messageId)}"]`)) {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node as Text);
    const hit = findIn(nodes, anchor);
    if (hit === null || (best !== null && best.score >= hit.score)) continue;
    best = hit;
  }
  return best?.range ?? null;
}

function findIn(nodes: Text[], anchor: NoteAnchor): { range: Range; score: number } | null {
  const hit = passageIn(
    nodes.map((node) => node.data),
    anchor,
  );
  const start = hit === null ? undefined : nodes[hit.start.node];
  const end = hit === null ? undefined : nodes[hit.end.node];
  if (hit === null || start === undefined || end === undefined) return null;
  const range = document.createRange();
  range.setStart(start, hit.start.offset);
  range.setEnd(end, hit.end.offset);
  return { range, score: hit.score };
}

/** 落在转录区顶部偏下一点，不压在输入区后面 */
function flashPassage(range: Range, behavior: ScrollBehavior): void {
  const anchorNode = range.startContainer.parentElement;
  const container = anchorNode?.closest<HTMLElement>(".scroll") ?? null;
  const rect = range.getBoundingClientRect();
  if (container !== null) {
    const top = container.scrollTop + rect.top - container.getBoundingClientRect().top - 48;
    container.scrollTo({ top: Math.max(0, top), behavior });
  } else anchorNode?.scrollIntoView({ block: "center", behavior });
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  CSS.highlights.set("orbita-quote", new Highlight(range));
  window.setTimeout(() => CSS.highlights.delete("orbita-quote"), 2400);
}

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  if (typeof document.caretPositionFromPoint === "function") {
    const position = document.caretPositionFromPoint(x, y);
    return position === null ? null : { node: position.offsetNode, offset: position.offset };
  }
  const range = document.caretRangeFromPoint?.(x, y) ?? null;
  return range === null ? null : { node: range.startContainer, offset: range.startOffset };
}

function sameGeo(a: ReadonlyMap<string, Geo>, b: ReadonlyMap<string, Geo>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    const other = b.get(key);
    if (other === undefined || Math.abs(other.top - value.top) > 0.5 || Math.abs(other.endLeft - value.endLeft) > 0.5 || Math.abs(other.endTop - value.endTop) > 0.5) {
      return false;
    }
  }
  return true;
}

function geoOf(range: Range, rowRect: DOMRect): Geo {
  const rects = range.getClientRects();
  const first = range.getBoundingClientRect();
  const last = rects.length > 0 ? (rects[rects.length - 1] as DOMRect) : first;
  return { top: first.top - rowRect.top, endLeft: last.right - rowRect.left, endTop: last.top - rowRect.top, endBottom: last.bottom - rowRect.top };
}

export function useTranscriptComments(args: {
  source: CommentSource | null;
  transcript: readonly TranscriptItem[];
  /** null = 不出「交给智能体」（不是我的会话，或这里没有输入框） */
  onHandToAgent: ((draft: string) => void) | null;
  /** 从留言页签点过来：停在这一条上。token 每次点都换 */
  focus?: { noteId: string; token: number } | null;
}): { wrap: (node: React.ReactNode) => React.ReactNode; status: CommentStatus | null } {
  const t = useT();
  const { source, transcript } = args;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const [rowWidth, setRowWidth] = useState(0);
  const [rowEpoch, setRowEpoch] = useState(0);
  const threads = useMemo(() => source?.threads ?? [], [source]);
  const openThreads = threads.filter((thread) => thread.state === "open");
  const sourceKey = source?.key ?? "";
  // ChatView 每一拍都报一次（目的地里的 add 每拍都是新的）：只在看得见的东西变了时才重排，卡用的是最新那份
  const quotesRef = useRef<MarginQuotes | null>(null);
  const [quotesSig, setQuotesSig] = useState<string | null>(null);
  const setQuotes = useCallback((next: MarginQuotes | null) => {
    quotesRef.current = next;
    setQuotesSig(next === null ? null : marginQuotesSig(next));
  }, []);
  const quotes = quotesSig === null ? null : quotesRef.current;
  const basket = useQuoteBasket();
  const quoteSource = quotes?.source ?? null;
  const quoteCards = useMemo(() => (quoteSource === null ? [] : basket.filter((item) => item.source === quoteSource)), [basket, quoteSource]);
  const quoteCardsRef = useRef(quoteCards);
  quoteCardsRef.current = quoteCards;
  const waiting = waitingQuotes(basket).length;
  const [touches, setTouches] = useState<QuoteTouches>(new Map());
  const touch = useCallback(
    (id: string) => {
      if (quoteSource !== null) setTouches((current) => touchQuote(current, quoteSource, id));
    },
    [quoteSource],
  );
  const carrier = quoteSource === null ? null : keyCarrier(touches, quoteSource, quoteCards);
  // 本机会话的评论键与引用卡的出处同是 local:<id>，互联电脑上的同是那条会话的 cloud 引用：一个开关管两种卡
  const marginKey = source?.key ?? quotes?.source ?? "";
  const ready = source === null ? quotes !== null : source.ready;
  const [onState, setOnState] = useState<{ key: string; on: boolean } | null>(null);
  if (ready && marginKey !== "" && onState?.key !== marginKey) setOnState({ key: marginKey, on: marginOn(marginKey, openThreads.length > 0) });
  const on = onState !== null && onState.key === marginKey && onState.on;
  const setOn = useCallback(
    (next: boolean) => {
      rememberMargin(marginKey, next);
      setOnState({ key: marginKey, on: next });
    },
    [marginKey],
  );
  const fits = marginFits(rowWidth);
  const hasCards = source !== null || quoteCards.length > 0;
  const marginShown = hasCards && on && fits;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [floating, setFloating] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [replying, setReplying] = useState<ReadonlyMap<string, { re: string | undefined }>>(new Map());
  const setReplyingFor = useCallback((threadId: string, next: { re: string | undefined } | null) => {
    setReplying((current) => {
      const copy = new Map(current);
      if (next === null) copy.delete(threadId);
      else copy.set(threadId, next);
      return copy;
    });
  }, []);
  // 刚打开、刚点到的那张卡：等它落定（量完高、排好位）再让它整张露出来
  const [reveal, setReveal] = useState<{ key: string; token: number; onlyIfSeen: boolean } | null>(null);
  const show = useCallback((key: string) => setReveal({ key, token: Date.now(), onlyIfSeen: false }), []);
  const [flashCard, setFlashCard] = useState<{ id: string; token: number } | null>(null);
  const [showDone, setShowDone] = useState(false);
  const [lostOpen, setLostOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const placed = useMemo<PlacedThreads<SourcedThread>>(() => placeThreads(transcript, threads), [transcript, threads]);
  const placedRef = useRef(placed);
  placedRef.current = placed;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const editingRef = useRef(editing);
  editingRef.current = editing;

  // 页边关着时来了新的一条：只让状态卡那一行闪一下，不替人打开页边
  const knownIds = useRef<{ key: string; ids: Set<string> } | null>(null);
  const [flash, setFlash] = useState(0);
  useEffect(() => {
    const ids = new Set(threads.flatMap((thread) => thread.entries.map((note) => note.id)));
    const known = knownIds.current;
    if (known !== null && known.key === sourceKey && [...ids].some((id) => !known.ids.has(id)) && !marginShown) setFlash((n) => n + 1);
    knownIds.current = { key: sourceKey, ids };
  }, [threads, sourceKey, marginShown]);

  // 转录的 DOM 会变（流式、展开、虚拟化挂载、宽度变了重排），高亮与卡的位置跟着重算
  const [geo, setGeo] = useState<ReadonlyMap<string, Geo>>(new Map());
  const geoRef = useRef(geo);
  geoRef.current = geo;
  const rangesRef = useRef(new Map<string, Range>());
  useEffect(() => {
    const row = rowRef.current;
    const column = columnRef.current;
    if (row === null || column === null || !hasCards) return undefined;
    const key = Symbol("comments");
    let frame = 0;
    const compute = (): void => {
      frame = 0;
      const rowRect = row.getBoundingClientRect();
      const ranges = new Map<string, Range>();
      const next = new Map<string, Geo>();
      const open: Range[] = [];
      const done: Range[] = [];
      for (const thread of threadsRef.current) {
        const place = placedRef.current.places.get(thread.id);
        if (place === undefined) continue;
        const range = rangeOf(column, place.messageId, thread.anchor);
        if (range === null) continue;
        ranges.set(thread.id, range);
        next.set(thread.id, geoOf(range, rowRect));
        (thread.state === "open" ? open : done).push(range);
      }
      for (const item of quoteCardsRef.current) {
        const range = quoteRange(column, item.quote);
        if (range === null) continue;
        ranges.set(quoteKey(item.id), range);
        next.set(quoteKey(item.id), geoOf(range, rowRect));
      }
      const edit = editingRef.current;
      if (edit !== null) {
        const range = rangeOf(column, edit.messageId, edit.anchor);
        if (range !== null) {
          ranges.set(EDITING, range);
          next.set(EDITING, geoOf(range, rowRect));
        }
      }
      rangesRef.current = ranges;
      painted.set(key, { open, done });
      repaint();
      if (!sameGeo(geoRef.current, next)) setGeo(next);
    };
    const schedule = (): void => {
      if (frame === 0) frame = requestAnimationFrame(compute);
    };
    schedule();
    const mutations = new MutationObserver(schedule);
    mutations.observe(column, { subtree: true, childList: true, characterData: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(column);
    return () => {
      mutations.disconnect();
      resize.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      painted.delete(key);
      repaint();
    };
  }, [placed, threads, hasCards, quoteCards, editing, rowEpoch, marginShown]);

  const jump = useCallback((thread: CommentThread, behavior: ScrollBehavior = "smooth"): boolean => {
    const column = columnRef.current;
    const place = placedRef.current.places.get(thread.id);
    if (column === null || place === undefined) return false;
    const range = rangeOf(column, place.messageId, thread.anchor);
    if (range !== null) {
      flashPassage(range, behavior);
      return true;
    }
    if (column.querySelector(`[data-quote-id="${CSS.escape(place.messageId)}"]`) !== null) return false;
    revealMessage(place.messageId, () => {
      const revealed = rangeOf(column, place.messageId, thread.anchor);
      if (revealed !== null) flashPassage(revealed, "auto");
    });
    return true;
  }, []);

  const pulseCard = useCallback((id: string) => setFlashCard({ id, token: Date.now() }), []);

  useEffect(() => {
    if (reveal === null) return undefined;
    let frame = 0;
    let tries = 0;
    let last: { top: number; height: number } | null = null;
    const step = (): void => {
      frame = 0;
      tries += 1;
      const row = rowRef.current;
      const card = row?.querySelector<HTMLElement>(`[data-card-key="${CSS.escape(reveal.key)}"]`) ?? null;
      if (row !== null && card !== null) {
        const rect = card.getBoundingClientRect();
        if (last !== null && Math.abs(rect.top - last.top) < 0.5 && Math.abs(rect.height - last.height) < 0.5) {
          revealCard(card, row, geoRef.current.get(reveal.key), reveal.onlyIfSeen);
          return;
        }
        last = { top: rect.top, height: rect.height };
      }
      if (tries < 40) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [reveal]);

  // 版面在开着的那张卡底下变了（页边与浮卡互换、页边打开、右栏或状态卡挤窄了这一行）：等它落到新位置再露一次
  const shownKey = marginShown ? active : (floating ?? (editing !== null ? EDITING : null));
  const shownKeyRef = useRef(shownKey);
  shownKeyRef.current = shownKey;
  const layoutSig = `${marginShown}:${Math.round(rowWidth)}`;
  const lastLayout = useRef(layoutSig);
  useEffect(() => {
    if (lastLayout.current === layoutSig) return;
    lastLayout.current = layoutSig;
    const key = shownKeyRef.current;
    if (key !== null) setReveal({ key, token: Date.now(), onlyIfSeen: true });
  }, [layoutSig]);

  // 点正文里标着的那段：页边开着就让它的卡闪一下，关着 / 放不下就浮出那张卡
  useEffect(() => {
    const row = rowRef.current;
    const column = columnRef.current;
    if (row === null || column === null || !hasCards) return undefined;
    const onClick = (event: MouseEvent): void => {
      if (event.button !== 0 || !(event.target instanceof Node) || !column.contains(event.target)) return;
      const selection = window.getSelection();
      if (selection !== null && !selection.isCollapsed) return;
      const caret = caretAt(event.clientX, event.clientY);
      if (caret === null) return;
      const hit = (range: Range | undefined): boolean => {
        if (range === undefined) return false;
        try {
          return range.isPointInRange(caret.node, caret.offset);
        } catch {
          return false;
        }
      };
      for (const item of quoteCardsRef.current) {
        const id = quoteKey(item.id);
        if (!hit(rangesRef.current.get(id))) continue;
        if (marginShown) {
          setActive(id);
          pulseCard(id);
        } else setFloating(id);
        show(id);
        return;
      }
      for (const thread of threadsRef.current) {
        const range = rangesRef.current.get(thread.id);
        if (range === undefined) continue;
        let inside = false;
        try {
          inside = range.isPointInRange(caret.node, caret.offset);
        } catch {
          inside = false;
        }
        if (!inside) continue;
        if (marginShown && (thread.state === "open" || showDone)) {
          setActive(thread.id);
          pulseCard(thread.id);
        } else setFloating(thread.id);
        show(thread.id);
        return;
      }
    };
    row.addEventListener("click", onClick);
    return () => row.removeEventListener("click", onClick);
  }, [hasCards, marginShown, showDone, pulseCard, show, rowEpoch]);

  // 刚按「引用」新开的卡：页边关着就打开（与状态卡的开关同一个记法），放不下就浮在那段话下面
  const freshSeen = useRef<string | null>(null);
  /** 新开的那张只在头一回出现时拿焦点：页边开合、挪位时不再抢输入框 */
  const freshFocused = useRef<string | null>(null);
  const fresh = quotes?.fresh ?? null;
  useEffect(() => {
    if (fresh === null || fresh === freshSeen.current || !ready) return;
    freshSeen.current = fresh;
    const open = openCardFor({ on, fits });
    if (open.turnOn) setOn(true);
    touch(fresh);
    setActive(quoteKey(fresh));
    if (open.floating) setFloating(quoteKey(fresh));
    show(quoteKey(fresh));
  }, [fresh, ready, on, setOn, fits, show, touch]);

  // 浮卡：按 Esc 或在卡外按下就收
  useEffect(() => {
    if (floating === null && !(editing !== null && !marginShown)) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        if (floating !== null || marginShown) {
          setFloating(null);
          return;
        }
        const edit = editingRef.current;
        if (edit !== null) drafts.set(newCommentDraftKey(marginKey, edit.messageId, edit.anchor.text), "");
        setEditing(null);
      }
    };
    const onDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest("[data-comment-floating], [data-comment-marker], [data-quote-popover]") !== null) return;
      setFloating(null);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [floating, editing, marginShown, marginKey]);

  // 从留言页签点过来：等那一轮读到、原文挂上页面再停过去，只停一次
  const focusApplied = useRef(0);
  const focus = args.focus ?? null;
  useEffect(() => {
    if (focus === null || focus.token === focusApplied.current) return undefined;
    const thread = threads.find((candidate) => candidate.entries.some((note) => note.id === focus.noteId));
    if (thread === undefined) return undefined;
    if (placed.lost.some((item) => item.id === thread.id)) {
      focusApplied.current = focus.token;
      setLostOpen(true);
      return undefined;
    }
    if (!placed.places.has(thread.id)) return undefined;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (!jump(thread, "auto")) return;
        focusApplied.current = focus.token;
        if (marginShown && thread.state === "open") {
          setActive(thread.id);
          pulseCard(thread.id);
        } else setFloating(thread.id);
        show(thread.id);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, threads, placed, jump, marginShown, pulseCard, show, transcript]);

  const act = useCallback(
    (run: Promise<string | null>) => {
      setProblem(null);
      void run.then((failed) => setProblem(failed)).catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause)));
    },
    [],
  );

  const actions = useMemo<SelectionActions | null>(() => {
    if (source === null) return null;
    return {
      ...(source.origin === null ? {} : { origin: source.origin }),
      comment: {
        disabledWhy: source.blocked,
        run: (quote) => {
          // 先拿到这段话与它的位置、清掉划选，再打开输入框：输入框获得焦点时页面上不能还挂着转录里的选区
          const anchor = anchorOf(quote, quote.context ?? { before: "", after: "" });
          window.getSelection()?.removeAllRanges();
          if (anchor === null) return;
          const messageId = placeOf(transcript, anchor)?.messageId ?? quote.messageId;
          setProblem(null);
          setFloating(null);
          setActive(EDITING);
          setEditing({ anchor, messageId });
          if (openCardFor({ on, fits: true }).turnOn) setOn(true);
          show(EDITING);
        },
      },
    };
  }, [source, transcript, on, setOn, show]);

  const nameOf = useCallback((thread: SourcedThread, note: RemoteNote) => notePersonName(note.from, thread.me, t), [t]);
  const hand = args.onHandToAgent;
  const handOne =
    hand === null || source === null || !source.mine
      ? null
      : (thread: SourcedThread) => hand(threadDraft(thread, (note) => nameOf(thread, note), t));
  const handableThreads = source !== null && source.mine && hand !== null ? threads.filter((thread) => handable(thread, thread.me)) : [];
  const handAll =
    hand === null || handableThreads.length === 0
      ? null
      : () =>
          hand(
            handableThreads
              .map((thread) => threadDraft(thread, (note) => nameOf(thread, note), t))
              .join("\n\n"),
          );

  // ── 卡的高度与位置 ──
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map());
  const measure = useCallback((id: string, height: number) => {
    setHeights((current) => (Math.abs((current.get(id) ?? -1) - height) < 0.5 ? current : new Map(current).set(id, height)));
  }, []);
  const shownInMargin = useMemo(
    () => (marginShown ? threads.filter((thread) => geo.has(thread.id) && (thread.state === "open" || showDone)) : []),
    [marginShown, threads, geo, showDone],
  );
  const quotesInMargin = useMemo(() => (marginShown ? quoteCards.filter((item) => geo.has(quoteKey(item.id))) : []), [marginShown, quoteCards, geo]);
  const editingGeo = editing === null ? undefined : geo.get(EDITING);
  const [headHeight, setHeadHeight] = useState(0);
  const headRef = useHeight(marginShown ? setHeadHeight : null);
  const floor = headHeight > 0 ? headHeight + CARD_GAP : 0;
  const tops = useMemo(() => {
    const boxes: CardBox[] = shownInMargin.map((thread) => ({ id: thread.id, want: geo.get(thread.id)?.top ?? 0, height: heights.get(thread.id) ?? 80 }));
    for (const item of quotesInMargin) {
      const id = quoteKey(item.id);
      boxes.push({ id, want: geo.get(id)?.top ?? 0, height: heights.get(id) ?? 120 });
    }
    if (marginShown && editing !== null && editingGeo !== undefined) boxes.push({ id: EDITING, want: editingGeo.top, height: heights.get(EDITING) ?? 120 });
    // 点开的那张不在了（删了、收了）：正在写的那张引用卡（挂着送进输入框的键）照旧与它那段话齐平
    const pinned = active !== null && boxes.some((box) => box.id === active) ? active : carrier === null ? null : quoteKey(carrier);
    return layoutCards(boxes, CARD_GAP, pinned, floor);
  }, [shownInMargin, quotesInMargin, geo, heights, marginShown, editing, editingGeo, active, carrier, floor]);

  const doneCount = threads.filter((thread) => thread.state === "done").length;
  const lost = placed.lost;
  const lowest = Math.max(0, ...[...tops.entries()].map(([id, top]) => top + (heights.get(id) ?? 80)));

  const postNew = useCallback(
    async (text: string): Promise<string | null> => {
      if (source === null || editing === null) return null;
      const failed = await source.post({ kind: "new", anchor: editing.anchor }, text);
      if (failed === null) setEditing(null);
      return failed;
    },
    [source, editing],
  );

  const cardFor = (thread: SourcedThread, place: "margin" | "floating" | "list"): React.ReactNode =>
    source === null ? null : (
      <ThreadCard
        key={thread.id}
        thread={thread}
        place={place}
        flash={flashCard !== null && flashCard.id === thread.id ? flashCard.token : 0}
        nameOf={(note) => nameOf(thread, note)}
        onJump={placed.places.has(thread.id) ? () => jump(thread) : null}
        onFocus={() => {
          if (activeRef.current === thread.id) return;
          setActive(thread.id);
          if (place !== "list") show(thread.id);
        }}
        replying={replying.get(thread.id) ?? null}
        onReplying={(next) => setReplyingFor(thread.id, next)}
        draftKey={replyDraftKey(marginKey, thread.id)}
        onMeasure={place === "margin" ? (height) => measure(thread.id, height) : null}
        onSeen={(ids) => source.markSeen(thread, ids)}
        onReply={(text, re) => source.post({ kind: "reply", thread, ...(re === undefined ? {} : { re }) }, text)}
        onMark={(state) => act(source.mark(thread, state))}
        onRetract={(note) => act(source.retract(thread, note))}
        onHand={handOne === null || !handable(thread, thread.me) ? null : () => handOne(thread)}
        style={place === "margin" ? { top: tops.get(thread.id) ?? 0 } : undefined}
      />
    );

  const editingDraft = editing === null ? "" : newCommentDraftKey(marginKey, editing.messageId, editing.anchor.text);
  const editor =
    source === null || editing === null ? null : (
      <CommentEditor
        key={editingDraft}
        draftKey={editingDraft}
        anchor={editing.anchor}
        visibility={source.visibility}
        place={marginShown ? "margin" : "floating"}
        onMeasure={marginShown ? (height) => measure(EDITING, height) : null}
        onSend={postNew}
        onClose={() => {
          drafts.set(editingDraft, "");
          setEditing(null);
          setActive(null);
        }}
        style={
          marginShown
            ? { top: tops.get(EDITING) ?? editingGeo?.top ?? 0 }
            : floatStyle(editingGeo, rowWidth)
        }
      />
    );

  const quoteFor = (item: PendingQuote, destination: QuoteDestination, place: "margin" | "floating"): React.ReactNode => {
    const id = quoteKey(item.id);
    return (
      <QuoteSlot
        key={id}
        item={item}
        destination={destination}
        waiting={waiting}
        fresh={item.id === fresh && freshFocused.current !== fresh}
        showKey={item.id === carrier}
        place={place}
        flash={flashCard !== null && flashCard.id === id ? flashCard.token : 0}
        onFocus={() => {
          freshFocused.current = fresh;
          touch(item.id);
          if (activeRef.current === id) return;
          setActive(id);
          show(id);
        }}
        onMeasure={place === "margin" ? (height) => measure(id, height) : null}
        style={place === "margin" ? { top: tops.get(id) ?? 0 } : undefined}
      />
    );
  };

  const floatingThread = floating === null ? undefined : threads.find((thread) => thread.id === floating);
  const floatingQuote = floating === null || quotes === null ? undefined : quoteCards.find((item) => quoteKey(item.id) === floating);
  const aside = !hasCards ? null : (
      <>
        <div
          className="comment-margin-head"
          ref={(element) => {
            headRef.current = element;
          }}
        >
          {handAll !== null && (
            <button type="button" className="pv-btn sm" title={t.comments.handAllTip} onClick={handAll}>
              <Icon name="arrow-right" size={13} strokeWidth={1.8} />
              {t.comments.handAll(handableThreads.length)}
            </button>
          )}
          {doneCount > 0 && (
            <button type="button" className="comment-margin-toggle" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
              <Icon name={showDone ? "chevron-down" : "chevron-right"} size={12} strokeWidth={2} />
              {showDone ? t.comments.doneHide : t.comments.doneShow(doneCount)}
            </button>
          )}
          {source !== null && threads.length === 0 && quoteCards.length === 0 && editing === null && <p className="comment-margin-empty">{t.comments.marginEmpty}</p>}
        </div>
        <div className="comment-margin-cards">
          {shownInMargin.map((thread) => cardFor(thread, "margin"))}
          {quotes !== null && quotesInMargin.map((item) => quoteFor(item, quotes.destination, "margin"))}
          {marginShown && editingGeo !== undefined && editor}
        </div>
        {/* 卡是绝对定位的：撑出它们占的高，找不回原文的那几串才排在最低一张卡下面 */}
        <div aria-hidden="true" style={{ flex: "none", height: Math.max(0, lowest - headHeight) }} />
        {lost.length > 0 && (
          <section className="comment-margin-lost" data-comments-lost>
            <p className="comment-margin-lost-head">{t.comments.lost(lost.length)}</p>
            {lost.map((thread) => cardFor(thread, "list"))}
          </section>
        )}
      </>
    );

  const markers =
    source === null || fits
      ? null
      : threads.flatMap((thread) => {
          const where = geo.get(thread.id);
          if (where === undefined || thread.state !== "open") return [];
          return [
            <button
              key={thread.id}
              type="button"
              className="comment-marker"
              data-comment-marker
              title={t.comments.markerTitle(thread.entries.length)}
              aria-label={t.comments.markerTitle(thread.entries.length)}
              style={{ left: Math.min(where.endLeft + 1, Math.max(0, rowWidth - 20)), top: where.endTop - 8 }}
              onClick={() => {
                if (floating === thread.id) setFloating(null);
                else {
                  setFloating(thread.id);
                  show(thread.id);
                }
              }}
            >
              {thread.entries.length}
            </button>,
          ];
        });

  const layer = !hasCards ? null : (
      <>
        {markers}
        {quotes !== null && floatingQuote !== undefined && (
          <div className="comment-floating" data-comment-floating style={floatStyle(geo.get(quoteKey(floatingQuote.id)), rowWidth)}>
            {quoteFor(floatingQuote, quotes.destination, "floating")}
          </div>
        )}
        {floatingThread !== undefined && (
          <div className="comment-floating" data-comment-floating style={floatStyle(geo.get(floatingThread.id), rowWidth)}>
            {cardFor(floatingThread, "floating")}
          </div>
        )}
        {/* 浮着的只有一张：点开别的卡时写了一半的输入框先让开，那张收起后原样回来 */}
        {!marginShown && floating === null && editingGeo !== undefined && editor !== null && (
          <div data-comment-floating>{editor}</div>
        )}
      </>
    );

  const notices =
    source === null ? null : (
      <>
        {problem !== null && <Notice tone="bad">{problem}</Notice>}
        {source.pendingUpload !== null && source.pendingUpload.count > 0 && (
          <Notice icon="triangle-alert" exit={{ label: t.comments.uploadNow, onClick: source.pendingUpload.upload }}>
            {t.comments.pendingUpload(source.pendingUpload.count)}
          </Notice>
        )}
        {/* 窄得放不下页边（开关开着）：找不回原文的那几串收在转录顶上一句里 */}
        {on && !fits && lost.length > 0 && (
          <Notice icon="message-square-dashed" exit={{ label: lostOpen ? t.comments.lostHide : t.comments.lostShow, onClick: () => setLostOpen((v) => !v) }}>
            {t.comments.lost(lost.length)}
          </Notice>
        )}
        {on && !fits && lost.length > 0 && lostOpen && (
          <div className="comment-lost" data-comments-lost>
            {lost.map((thread) => cardFor(thread, "list"))}
          </div>
        )}
      </>
    );

  const onRow = useCallback((row: HTMLDivElement | null, column: HTMLDivElement | null) => {
    rowRef.current = row;
    columnRef.current = column;
    setRowEpoch((n) => n + 1);
  }, []);
  const margin = useMemo<TranscriptMargin>(
    () => ({ open: marginShown, width: MARGIN_WIDTH, label: t.comments.marginLabel, aside, layer, notices, onRow, onWidth: setRowWidth, onQuotes: setQuotes }),
    [marginShown, aside, layer, notices, onRow, t],
  );

  const wrap = (node: React.ReactNode): React.ReactNode => {
    const inner = <TranscriptMarginContext.Provider value={margin}>{node}</TranscriptMarginContext.Provider>;
    return source === null ? inner : <SelectionActionsContext.Provider value={actions}>{inner}</SelectionActionsContext.Provider>;
  };
  const status = source === null ? null : { open: openThreads.length, on, setOn, flash };
  return { wrap, status };
}

/** 引用卡在页边（绝对定位、量高、闪一下）或浮卡里的那一格；卡本身照旧是 QuoteCard */
function QuoteSlot(props: {
  item: PendingQuote;
  destination: QuoteDestination;
  waiting: number;
  fresh: boolean;
  showKey: boolean;
  place: "margin" | "floating";
  flash: number;
  onFocus: () => void;
  onMeasure: ((height: number) => void) | null;
  style: React.CSSProperties | undefined;
}) {
  const ref = useHeight(props.onMeasure);
  const [flashing, setFlashing] = useState(false);
  useEffect(() => {
    if (props.flash === 0) return undefined;
    setFlashing(true);
    const timer = window.setTimeout(() => setFlashing(false), 1200);
    return () => window.clearTimeout(timer);
  }, [props.flash, ref]);
  return (
    <div
      ref={(element) => {
        ref.current = element;
      }}
      className="quote-slot"
      data-place={props.place}
      data-card-key={quoteKey(props.item.id)}
      data-flash={flashing || undefined}
      style={props.style}
      onFocusCapture={props.onFocus}
    >
      <QuoteCard item={props.item} destination={props.destination} waiting={props.waiting} autoFocus={props.fresh} showKey={props.showKey} />
    </div>
  );
}

/** 没有评论的转录（右栏里的辅助对话、子会话）：只给引用卡一个页边 */
export function QuoteMarginHost(props: { transcript: readonly TranscriptItem[]; children: React.ReactNode }) {
  const { wrap } = useTranscriptComments({ source: null, transcript: props.transcript, onHandToAgent: null });
  return <>{wrap(props.children)}</>;
}

/** 浮卡落在那段话的段尾下面；放不下就贴右缘 */
function floatStyle(where: Geo | undefined, rowWidth: number): React.CSSProperties {
  const width = Math.min(FLOAT_WIDTH, Math.max(200, rowWidth - 16));
  if (where === undefined) return { top: 0, right: 0, width };
  const left = Math.max(0, Math.min(where.endLeft - width / 2, rowWidth - width));
  return { top: where.endBottom + 6, left, width };
}

function useHeight(onMeasure: ((height: number) => void) | null): React.RefObject<HTMLElement | null> {
  const ref = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null || onMeasure === null) return undefined;
    const observer = new ResizeObserver(() => onMeasure(element.offsetHeight));
    observer.observe(element);
    onMeasure(element.offsetHeight);
    return () => observer.disconnect();
    // onMeasure 每次渲染都是新的；按卡挂一次就够
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onMeasure === null]);
  return ref;
}

function ThreadCard(props: {
  thread: SourcedThread;
  place: "margin" | "floating" | "list";
  /** 换一个值就闪一下 */
  flash: number;
  nameOf: (note: RemoteNote) => string;
  /** null = 原文不在页面上（找不回来的那几串） */
  onJump: (() => void) | null;
  onFocus: () => void;
  /** 回复框开着没有、回的是哪一条：记在外面，卡重挂时还开着 */
  replying: { re: string | undefined } | null;
  onReplying: (next: { re: string | undefined } | null) => void;
  draftKey: string;
  onMeasure: ((height: number) => void) | null;
  onSeen: (noteIds: readonly string[]) => void;
  onReply: (text: string, re: string | undefined) => Promise<string | null>;
  onMark: (state: RemoteNoteState) => void;
  onRetract: (note: RemoteNote) => void;
  /** 只在我自己的会话里、别人开的还没完成的串上出 */
  onHand: (() => void) | null;
  style: React.CSSProperties | undefined;
}) {
  const t = useT();
  const { thread } = props;
  const can = threadAffordances(thread);
  const ref = useHeight(props.onMeasure);
  const { replying, onReplying: setReplying } = props;
  const [pulse, setPulse] = useState<string | null>(null);
  const unseen = unseenIn(thread, thread.me);
  const unseenKey = unseen.map((note) => note.id).join(",");
  const { onSeen } = props;
  useEffect(() => {
    const element = ref.current;
    if (unseenKey === "" || element === null) return undefined;
    const ids = unseenKey.split(",");
    if (props.place === "floating") {
      onSeen(ids);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onSeen(ids);
          observer.disconnect();
        }
      },
      { threshold: 0.6 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [unseenKey, onSeen, props.place, ref]);
  const [flashing, setFlashing] = useState(false);
  useEffect(() => {
    if (props.flash === 0) return undefined;
    setFlashing(true);
    const timer = window.setTimeout(() => setFlashing(false), 1200);
    return () => window.clearTimeout(timer);
  }, [props.flash, ref]);
  const byId = new Map(thread.entries.map((note) => [note.id, note]));
  const jumpToEntry = (id: string): void => {
    const element = ref.current?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(id)}"]`);
    element?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    setPulse(id);
    window.setTimeout(() => setPulse((current) => (current === id ? null : current)), 1200);
  };
  return (
    <article
      ref={(element) => {
        ref.current = element;
      }}
      className="comment-card"
      data-place={props.place}
      data-card-key={props.place === "list" ? undefined : thread.id}
      data-state={thread.state}
      data-thread-id={thread.id}
      data-flash={flashing || undefined}
      style={props.style}
      onPointerDown={props.onFocus}
    >
      {props.onJump === null ? (
        <p className="comment-quote">{t.comments.noteQuote(passagePreview(thread.anchor.text, 60))}</p>
      ) : (
        <button type="button" className="comment-quote" title={t.comments.jumpTitle} onClick={props.onJump}>
          {t.comments.noteQuote(passagePreview(thread.anchor.text, 60))}
        </button>
      )}
      {thread.root === null && <p className="comment-retracted">{t.comments.firstRetracted}</p>}
      {can.keptNote && (
        <p className="comment-done-by" data-kept="">
          <Icon name="eye-off" size={12} strokeWidth={1.8} />
          {t.comments.keptHidden}
        </p>
      )}
      {thread.entries.map((note) => (
        <CommentEntry
          key={note.id}
          note={note}
          thread={thread}
          unseen={unseen.includes(note)}
          pulse={pulse === note.id}
          nameOf={props.nameOf}
          replied={note.re === undefined ? null : (byId.get(note.re) ?? null)}
          onJumpEntry={jumpToEntry}
          onReply={can.reply && note !== thread.entries[0] ? () => setReplying({ re: note.id }) : null}
          onRetract={can.retract ? () => props.onRetract(note) : null}
        />
      ))}
      {thread.state === "done" && thread.doneBy !== null && thread.doneAt !== null && (
        <p className="comment-done-by">
          <Icon name="check" size={12} strokeWidth={2} />
          {t.notes.doneBy(notePersonName(thread.doneBy, thread.me, t), relativeTime(thread.doneAt, t))}
        </p>
      )}
      {replying !== null && can.reply ? (
        <ReplyBox
          draftKey={props.draftKey}
          to={replying.re === undefined ? null : (byId.get(replying.re) ?? null)}
          nameOf={props.nameOf}
          onClearTo={() => setReplying({ re: undefined })}
          onSend={async (text) => {
            const failed = await props.onReply(text, replying.re);
            if (failed === null) setReplying(null);
            return failed;
          }}
          onClose={() => {
            drafts.set(props.draftKey, "");
            setReplying(null);
          }}
        />
      ) : (
        <div className="comment-acts">
          {can.reply && (
            <button type="button" className="pv-btn sm" onClick={() => setReplying({ re: undefined })}>
              <Icon name="corner-up-right" size={13} strokeWidth={1.8} />
              {t.comments.reply}
            </button>
          )}
          {props.onHand !== null && (
            <button type="button" className="pv-btn sm" title={t.comments.handToAgentTip} onClick={props.onHand}>
              <Icon name="arrow-right" size={13} strokeWidth={1.8} />
              {t.comments.handToAgent}
            </button>
          )}
          {can.mark && thread.state === "open" && (
            <button type="button" className="pv-btn sm" onClick={() => props.onMark("done")}>
              <Icon name="check" size={13} strokeWidth={2} />
              {t.notes.markDone}
            </button>
          )}
          {can.mark && thread.state === "done" && (
            <button type="button" className="pv-btn sm" onClick={() => props.onMark("open")}>
              <Icon name="rotate-ccw" size={13} strokeWidth={1.8} />
              {t.notes.reopen}
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function CommentEntry(props: {
  note: RemoteNote;
  thread: SourcedThread;
  unseen: boolean;
  pulse: boolean;
  nameOf: (note: RemoteNote) => string;
  replied: RemoteNote | null;
  onJumpEntry: (id: string) => void;
  onReply: (() => void) | null;
  /** null = kept 的串，撤回不了 */
  onRetract: (() => void) | null;
}) {
  const t = useT();
  const { note } = props;
  const [armed, setArmed] = useState(false);
  const mine = note.from.id === props.thread.me && props.onRetract !== null;
  return (
    <div className="comment-entry" data-entry-id={note.id} data-unseen={props.unseen || undefined} data-pulse={props.pulse || undefined}>
      <div className="comment-head">
        <span className="comment-who">{t.comments.who(props.nameOf(note), relativeTime(note.at, t))}</span>
      </div>
      {props.replied !== null && (
        <button type="button" className="comment-re" title={t.comments.replyToTitle} onClick={() => props.onJumpEntry(props.replied?.id ?? "")}>
          <Icon name="corner-up-right" size={11} strokeWidth={1.8} />
          {t.comments.replyTo(props.nameOf(props.replied))}
        </button>
      )}
      <p className="comment-text">{note.text}</p>
      <div className="comment-entry-acts">
        {props.onReply !== null && (
          <button type="button" className="comment-link" title={t.comments.replyThisTitle(props.nameOf(note))} onClick={props.onReply}>
            {t.comments.reply}
          </button>
        )}
        {mine && (
          <button
            type="button"
            className={armed ? "comment-link danger" : "comment-link"}
            title={t.notes.retractTip}
            onMouseLeave={() => setArmed(false)}
            onBlur={() => setArmed(false)}
            onClick={() => {
              if (!armed) setArmed(true);
              else props.onRetract?.();
            }}
          >
            {armed ? t.notes.retractConfirm : t.notes.retract}
          </button>
        )}
      </div>
    </div>
  );
}

/** 输入法确认候选词的 Enter 不算发送；发不出去字留在框里 */
function useSendBox(onSend: (text: string) => Promise<string | null>, draftKey: string) {
  const [text, setTextState] = useState(() => drafts.get(draftKey));
  const setText = useCallback(
    (next: string) => {
      drafts.set(draftKey, next);
      setTextState(next);
    },
    [draftKey],
  );
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const problem = noteTextProblem(text);
  const send = (): void => {
    if (problem !== null || sending) return;
    setSending(true);
    setFailure(null);
    void onSend(text.trim())
      .then((failed) => {
        if (failed === null) setText("");
        setFailure(failed);
      })
      .catch((cause: unknown) => setFailure(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setSending(false));
  };
  return { text, setText, sending, failure, problem, send, over: [...text.trim()].length - NOTE_TEXT_MAX };
}

function SendBoxInput(props: { box: ReturnType<typeof useSendBox>; placeholder: string; onClose: () => void; rows: number }) {
  const { box } = props;
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const input = ref.current;
    if (input === null) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);
  return (
    <textarea
      ref={ref}
      className="pv-input comment-editor-text"
      value={box.text}
      rows={props.rows}
      placeholder={props.placeholder}
      aria-invalid={box.problem === "too-long" || box.problem === "bad-char" || undefined}
      onChange={(event) => box.setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          props.onClose();
          return;
        }
        if (isSubmitKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) {
          event.preventDefault();
          box.send();
        }
      }}
    />
  );
}

function BoxProblems(props: { box: ReturnType<typeof useSendBox> }) {
  const t = useT();
  const { box } = props;
  return (
    <>
      {box.failure !== null && <Notice tone="bad">{box.failure}</Notice>}
      {box.problem === "too-long" && <span className="comment-editor-bad">{t.notes.tooLong(box.over)}</span>}
      {box.problem === "bad-char" && <span className="comment-editor-bad">{t.notes.badChar}</span>}
    </>
  );
}

function ReplyBox(props: {
  draftKey: string;
  to: RemoteNote | null;
  nameOf: (note: RemoteNote) => string;
  onClearTo: () => void;
  onSend: (text: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const t = useT();
  const box = useSendBox(props.onSend, props.draftKey);
  return (
    <div className="comment-reply">
      {props.to !== null && (
        <span className="comment-re static">
          <Icon name="corner-up-right" size={11} strokeWidth={1.8} />
          {t.comments.replyTo(props.nameOf(props.to))}
          <button type="button" className="comment-link" aria-label={t.comments.replyToClear} title={t.comments.replyToClear} onClick={props.onClearTo}>
            <Icon name="x" size={11} strokeWidth={2} />
          </button>
        </span>
      )}
      <SendBoxInput box={box} placeholder={t.comments.replyPlaceholder} onClose={props.onClose} rows={2} />
      <BoxProblems box={box} />
      <div className="comment-editor-row">
        <span className="comment-editor-hint">{t.comments.hint}</span>
        <button type="button" className="pv-btn sm" onClick={props.onClose}>
          {t.comments.cancel}
        </button>
        <button type="button" className="pv-btn sm accent" disabled={box.problem !== null || box.sending} onClick={box.send}>
          {box.sending ? t.comments.sending : t.comments.send}
        </button>
      </div>
    </div>
  );
}

function CommentEditor(props: {
  draftKey: string;
  anchor: NoteAnchor;
  visibility: CommentSource["visibility"];
  place: "margin" | "floating";
  onMeasure: ((height: number) => void) | null;
  onSend: (text: string) => Promise<string | null>;
  onClose: () => void;
  style: React.CSSProperties;
}) {
  const t = useT();
  const box = useSendBox(props.onSend, props.draftKey);
  const ref = useHeight(props.onMeasure);
  return (
    <div
      ref={(element) => {
        ref.current = element;
      }}
      className="comment-card comment-editor"
      data-place={props.place}
      data-card-key={EDITING}
      data-comment-editor
      style={props.style}
    >
      <p className="comment-quote">{t.comments.noteQuote(passagePreview(props.anchor.text, 60))}</p>
      <SendBoxInput box={box} placeholder={t.comments.placeholder} onClose={props.onClose} rows={2} />
      <BoxProblems box={box} />
      <p className="comment-visibility" data-private={props.visibility.kind === "private" || undefined}>
        <Icon name={props.visibility.kind === "private" ? "lock" : "users"} size={12} strokeWidth={1.8} />
        {props.visibility.kind === "private" ? t.comments.privateVisibility : t.comments.visibility(props.visibility.host)}
      </p>
      <div className="comment-editor-row">
        <span className="comment-editor-hint">{t.comments.hint}</span>
        <button type="button" className="pv-btn sm" onClick={props.onClose}>
          {t.comments.cancel}
        </button>
        <button type="button" className="pv-btn sm accent" disabled={box.problem !== null || box.sending} onClick={box.send}>
          {box.sending ? t.comments.sending : t.comments.send}
        </button>
      </div>
    </div>
  );
}
