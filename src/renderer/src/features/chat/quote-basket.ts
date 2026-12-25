/**
 * 待用的引用卡：在任意会话里按「引用」攒下的一段段原文，连同我就这段想问的那一行。
 * 只记在这台电脑上（localStorage），不上传、不进任何会话；放进输入框之后卡还在（标着放进了哪里），
 * 那条消息发出去才用完。输入框是纯内存的，所以重新打开应用时「已放进」一律退回待用。
 */
import { acceptQuote, QUOTE_NOTE_MAX, type TextQuote } from "../../../../shared/quote.ts";

export interface PendingQuote {
  id: string;
  /** 出自哪段转录：本机会话是 `local:<会话 id>`，互联电脑上的是它的 cloud 引用 */
  source: string;
  sourceTitle: string;
  /** 卡挂在转录里哪一格下面（ChatView 的格键）；找不到这一格时不显示，但仍算一条待用 */
  entryKey: string;
  quote: TextQuote;
  note: string;
  at: number;
  /** 放进了哪个输入框（目的地的键与标题）；null = 还在待用 */
  placedIn: { key: string; title: string } | null;
}

export interface BasketStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY = "orbita.quote-basket.v1";
/** 再多就不是「攒几段一起问」了，也免得 localStorage 被撑满 */
export const BASKET_MAX = 50;

export const localSource = (sessionId: string): string => `local:${sessionId}`;

function browserStorage(): BasketStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function isQuote(value: unknown): value is TextQuote {
  if (typeof value !== "object" || value === null) return false;
  const text: unknown = Reflect.get(value, "text");
  const messageId: unknown = Reflect.get(value, "messageId");
  const role: unknown = Reflect.get(value, "role");
  return typeof text === "string" && text !== "" && typeof messageId === "string" && (role === "user" || role === "assistant");
}

function parseEntry(value: unknown): PendingQuote | null {
  if (typeof value !== "object" || value === null) return null;
  const get = (name: string): unknown => Reflect.get(value, name);
  const id = get("id");
  const source = get("source");
  const sourceTitle = get("sourceTitle");
  const entryKey = get("entryKey");
  const quote = get("quote");
  const note = get("note");
  const at = get("at");
  if (typeof id !== "string" || typeof source !== "string" || typeof sourceTitle !== "string" || typeof entryKey !== "string") return null;
  if (!isQuote(quote) || typeof note !== "string" || typeof at !== "number") return null;
  return { id, source, sourceTitle, entryKey, quote, note, at, placedIn: null };
}

export function readBasket(storage: BasketStorage | null): PendingQuote[] {
  if (storage === null) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.map(parseEntry).filter((entry): entry is PendingQuote => entry !== null);
  } catch {
    return [];
  }
}

export interface QuoteBasket {
  get(): readonly PendingQuote[];
  subscribe(listener: () => void): () => void;
  /** 同一段（同一出处里同一处）已经有卡就不加，返回 null */
  add(input: Omit<PendingQuote, "id" | "note" | "at" | "placedIn">): string | null;
  setNote(id: string, note: string): void;
  remove(id: string): void;
  place(ids: readonly string[], destination: { key: string; title: string }): void;
  /** 从输入框里拿掉了：卡回到待用 */
  unplace(id: string): void;
  /** 那条消息发出去了：卡用完 */
  consume(ids: readonly string[]): void;
}

export function createQuoteBasket(storage: BasketStorage | null, newId: () => string = () => `pq_${crypto.randomUUID()}`): QuoteBasket {
  let items: readonly PendingQuote[] = readBasket(storage);
  const listeners = new Set<() => void>();
  const commit = (next: readonly PendingQuote[]): void => {
    if (next === items) return;
    items = next;
    try {
      storage?.setItem(KEY, JSON.stringify(items.map((item) => ({ ...item, placedIn: null }))));
    } catch {
      // 存不下（配额满）：这一次只活在内存里，下次启动少了这几张
    }
    for (const listener of listeners) listener();
  };
  return {
    get: () => items,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    add(input) {
      const duplicate = items.some(
        (item) => item.source === input.source && item.quote.messageId === input.quote.messageId && item.quote.text === input.quote.text,
      );
      if (duplicate || items.length >= BASKET_MAX) return null;
      const id = newId();
      commit([...items, { ...input, id, note: "", at: Date.now(), placedIn: null }]);
      return id;
    },
    setNote(id, note) {
      const clipped = Array.from(note).slice(0, QUOTE_NOTE_MAX).join("");
      commit(items.map((item) => (item.id === id && item.note !== clipped ? { ...item, note: clipped } : item)));
    },
    remove(id) {
      if (items.some((item) => item.id === id)) commit(items.filter((item) => item.id !== id));
    },
    place(ids, destination) {
      if (ids.length === 0) return;
      commit(items.map((item) => (ids.includes(item.id) ? { ...item, placedIn: destination } : item)));
    },
    unplace(id) {
      if (items.some((item) => item.id === id && item.placedIn !== null)) {
        commit(items.map((item) => (item.id === id ? { ...item, placedIn: null } : item)));
      }
    },
    consume(ids) {
      if (ids.length > 0 && items.some((item) => ids.includes(item.id))) commit(items.filter((item) => !ids.includes(item.id)));
    },
  };
}

export const quoteBasket = createQuoteBasket(browserStorage());

export function waitingQuotes(items: readonly PendingQuote[]): PendingQuote[] {
  return items.filter((item) => item.placedIn === null);
}

/** 每一栏转录里最近碰过（拿到焦点或刚加进来）的引用卡，最近的在前；栏按引用卡的出处记 */
export type QuoteTouches = ReadonlyMap<string, readonly string[]>;

export function touchQuote(touches: QuoteTouches, column: string, id: string): QuoteTouches {
  const before = touches.get(column) ?? [];
  if (before[0] === id) return touches;
  return new Map(touches).set(column, [id, ...before.filter((other) => other !== id)].slice(0, BASKET_MAX));
}

/**
 * 「N 处引用 · 放进输入框」与放不进去的原因只挂在正在写的那张卡上：这一栏里还待用的卡中最近碰过的那张，
 * 一张都没碰过就是最后加进来的那张；没有待用的卡是 null
 */
export function keyCarrier(touches: QuoteTouches, column: string, cards: readonly PendingQuote[]): string | null {
  const waiting = cards.filter((item) => item.source === column && item.placedIn === null);
  if (waiting.length === 0) return null;
  const ids = new Set(waiting.map((item) => item.id));
  const touched = (touches.get(column) ?? []).find((id) => ids.has(id));
  if (touched !== undefined) return touched;
  return waiting.reduce((latest, item) => (item.at >= latest.at ? item : latest)).id;
}

/**
 * 卡上的东西 → 输入框里的一条引用。出自目的地这条对话本身的，就是平常的引用（还能跳回原文）；
 * 出自我别的对话的带 task，出自队友会话的本来就带着 session。
 */
export function composerQuoteOf(item: PendingQuote, destinationSessionId: string | null): TextQuote {
  const { context: _context, anchor: _anchor, ...quote } = item.quote;
  const note = item.note.trim();
  const own = destinationSessionId !== null && item.source === localSource(destinationSessionId);
  const elsewhere =
    quote.session === undefined && quote.task === undefined && !own && item.source.startsWith("local:")
      ? { task: { id: item.source.slice("local:".length), title: item.sourceTitle } }
      : {};
  return {
    ...quote,
    ...(own ? {} : { messageId: "" }),
    ...elsewhere,
    ...(note === "" ? {} : { note }),
    pending: item.id,
  };
}

/** 一条转录里，这一格下面挂哪几张卡 */
export function cardsAt(items: readonly PendingQuote[], source: string | null, entryKey: string): PendingQuote[] {
  if (source === null) return [];
  return items.filter((item) => item.source === source && item.entryKey === entryKey);
}

export function pendingIdsOf(quotes: readonly TextQuote[]): string[] {
  return quotes.flatMap((quote) => (quote.pending === undefined ? [] : [quote.pending]));
}

/** 一批引用逐条过准入（每条都算上前面已经收下的）：重复的静默跳过，超总字数的不收并报出来 */
export function admitQuotes(current: readonly TextQuote[], incoming: readonly TextQuote[]): { added: TextQuote[]; tooLong: boolean } {
  const added: TextQuote[] = [];
  let tooLong = false;
  for (const quote of incoming) {
    const verdict = acceptQuote([...current, ...added], quote);
    if (verdict.accepted) added.push(quote);
    else if (verdict.reason === "too-long-total") tooLong = true;
  }
  return { added, tooLong };
}

/** 引用卡要放进去的那个输入框：能收就给 add，收不了说一句为什么 */
export type QuoteDestination =
  | {
      kind: "ready";
      /** 记在卡上的「放进了哪里」 */
      key: string;
      /** 目的地这条对话的会话 id；首页（还没有会话）是 null */
      sessionId: string | null;
      title: string;
      add: (quotes: readonly TextQuote[]) => string[];
    }
  | { kind: "refused"; why: string };

/**
 * 这个视图里的卡该往哪放：自己的输入框能写就是自己（能不能收由 own 说）；
 * 只读的（队友的会话、旧的只读会话、右栏的阅读视图）放进主区的对话
 */
export function destinationFor(own: QuoteDestination | null, main: QuoteDestination | null, noMainWhy: string): QuoteDestination {
  return own ?? main ?? { kind: "refused", why: noMainWhy };
}

/** 把所有待用的卡放进目的地。返回放进去了几条 */
export function placeWaiting(basket: QuoteBasket, destination: QuoteDestination): number {
  if (destination.kind !== "ready") return 0;
  const waiting = waitingQuotes(basket.get());
  if (waiting.length === 0) return 0;
  const placed = destination.add(waiting.map((item) => composerQuoteOf(item, destination.sessionId)));
  basket.place(placed, { key: destination.key, title: destination.title });
  return placed.length;
}

/** 只有一张待用的卡时，在它那一行按 Enter 直接放进输入框；多张时 Enter 不动（要放就一起放，按那一键） */
export function enterOnCard(basket: QuoteBasket, destination: QuoteDestination): boolean {
  if (waitingQuotes(basket.get()).length !== 1) return false;
  return placeWaiting(basket, destination) > 0;
}

/** 从输入框里拿掉一条：从卡来的，卡回到待用，带着在输入框里改过的那一行 */
export function removeComposerQuote(basket: QuoteBasket, quotes: readonly TextQuote[], index: number): TextQuote[] {
  const removed = quotes[index];
  if (removed?.pending !== undefined) {
    basket.unplace(removed.pending);
    basket.setNote(removed.pending, removed.note ?? "");
  }
  return quotes.filter((_, i) => i !== index);
}

/** 改输入框里一条引用上我写的那一行（空的就不带）；从卡来的，同一句也写回卡上——卡与这一行是同一样东西 */
export function noteComposerQuote(basket: QuoteBasket, quotes: readonly TextQuote[], index: number, note: string): TextQuote[] {
  const pending = quotes[index]?.pending;
  if (pending !== undefined) basket.setNote(pending, note);
  return quotes.map((quote, i) => {
    if (i !== index) return quote;
    const { note: _old, ...rest } = quote;
    return note === "" ? rest : { ...rest, note };
  });
}

/** 带着这些引用的消息发出去了（或排上了队）：它们来自的卡用完 */
export function composerQuotesSent(basket: QuoteBasket, quotes: readonly TextQuote[]): void {
  basket.consume(pendingIdsOf(quotes));
}

/** 一个视图自己的输入框收不收引用卡；null = 它没有可写的输入框（只读的阅读视图），卡放进主区 */
export function ownDestination(
  view: {
    /** 互联电脑上的会话；host 是 null = 镜像副本，说不出是哪台 */
    remote: { host: string | null } | null;
    hideComposer: boolean;
    readOnly: boolean;
    hasModel: boolean;
    sessionId: string | null;
    title: string;
  },
  add: (quotes: readonly TextQuote[]) => string[],
  why: { remote: (host: string | null) => string; noModel: string },
): QuoteDestination | null {
  if (view.hideComposer) return null;
  if (view.remote !== null) return { kind: "refused", why: why.remote(view.remote.host) };
  if (view.readOnly) return null;
  if (!view.hasModel) return { kind: "refused", why: why.noModel };
  return { kind: "ready", key: `view:${view.sessionId ?? "home"}`, sessionId: view.sessionId, title: view.title, add };
}

/** 互联电脑上那条会话的出处：我自己的写成 task（read_task 读），队友的写成 session（read_others 读） */
export function originFields(origin: { ref: string; title: string; owner: string | null; mine: boolean } | null): Pick<TextQuote, "task" | "session"> {
  if (origin === null) return {};
  return origin.mine ? { task: { id: origin.ref, title: origin.title } } : { session: { ref: origin.ref, owner: origin.owner, title: origin.title } };
}
