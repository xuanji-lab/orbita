/**
 * 引用卡的界面：卡本身、「放进输入框」那一键、待用引用在原文上的淡色标记。
 * 卡不关心自己挂在哪——今天经 MessageAnnexContext 挂在消息下面（QuoteCardsMount），
 * 换到转录右边的页边时只换这一个挂载口。
 */
import { useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { TextQuote } from "@shared/quote";
import { Icon } from "../../shell/Icon";
import { quoteSource } from "../../shell/quote-label.ts";
import { isSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale.ts";
import { findPassage, passagePreview } from "../remote/comments.ts";
import { MessageAnnexContext } from "./transcript-extras.tsx";
import { cardsAt, enterOnCard, placeWaiting, quoteBasket, waitingQuotes, type PendingQuote, type QuoteBasket, type QuoteDestination } from "./quote-basket.ts";
import "./quote-basket.css";

export function useQuoteBasket(basket: QuoteBasket = quoteBasket): readonly PendingQuote[] {
  return useSyncExternalStore(basket.subscribe, basket.get, basket.get);
}

/** 「3 处引用 · 放进「标题」的输入框」；放不进去时变灰，旁边一句为什么 */
export function BasketKey(props: { destination: QuoteDestination; waiting: number; onPlace: () => void }) {
  const t = useT();
  const { destination } = props;
  const title = destination.kind === "ready" ? destination.title : null;
  return (
    <div className="quote-basket-key" data-ready={destination.kind === "ready" || undefined}>
      <button
        type="button"
        className="pv-btn sm"
        data-basket-key
        disabled={destination.kind !== "ready" || props.waiting === 0}
        title={destination.kind === "ready" ? t.quote.basketKeyTitle : destination.why}
        onClick={props.onPlace}
      >
        <Icon name="corner-down-left" size={13} strokeWidth={1.8} />
        {title === null ? t.quote.basketKeyNowhere(props.waiting) : t.quote.basketKey(props.waiting, title)}
      </button>
      {destination.kind === "refused" && <span className="quote-basket-why">{destination.why}</span>}
    </div>
  );
}

export function QuoteCard(props: {
  item: PendingQuote;
  destination: QuoteDestination;
  waiting: number;
  basket?: QuoteBasket;
  autoFocus?: boolean;
}) {
  const t = useT();
  const basket = props.basket ?? quoteBasket;
  const { item, destination } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { autoFocus } = props;
  useEffect(() => {
    if (autoFocus !== true) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.scrollIntoView({ block: "nearest" });
  }, [autoFocus]);
  const placed = item.placedIn !== null;
  const place = (): void => {
    placeWaiting(basket, destination);
  };
  return (
    <article className="quote-card" data-quote-card={item.id} data-placed={placed || undefined}>
      <div className="quote-card-head">
        <Icon name="quote" size={12} strokeWidth={1.8} />
        <span className="quote-card-what">
          {t.quote.card} · {quoteSource(item.quote, t)}
        </span>
        <button type="button" className="quote-card-remove row-trailing" aria-label={t.quote.cardRemove} title={t.quote.cardRemove} onClick={() => basket.remove(item.id)}>
          <Icon name="x" size={12} strokeWidth={2} />
        </button>
      </div>
      <p className="quote-card-passage">{t.comments.noteQuote(passagePreview(item.quote.text))}</p>
      <input
        ref={inputRef}
        className="pv-input quote-card-ask"
        value={item.note}
        placeholder={t.quote.cardAsk}
        aria-label={t.quote.cardAsk}
        disabled={placed}
        onChange={(event) => basket.setNote(item.id, event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.currentTarget.blur();
            return;
          }
          if (isSubmitKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) {
            event.preventDefault();
            enterOnCard(basket, destination);
          }
        }}
      />
      {placed ? (
        <p className="quote-card-placed">
          <Icon name="check" size={12} strokeWidth={2} />
          {t.quote.cardPlaced(item.placedIn?.title ?? "")}
        </p>
      ) : (
        <BasketKey destination={destination} waiting={props.waiting} onPlace={place} />
      )}
    </article>
  );
}

/**
 * 卡的挂载口：把这段转录（source）里的卡接到消息下面那一格，原先挂在那里的东西（评论卡）照旧在前。
 * 换到页边时换掉的就是它。
 */
export function QuoteCardsMount(props: {
  source: string | null;
  destination: QuoteDestination;
  /** 刚按「引用」新开的那张：输入框拿到焦点 */
  fresh: string | null;
  children: React.ReactNode;
}) {
  const outer = useContext(MessageAnnexContext);
  const items = useQuoteBasket();
  const waiting = waitingQuotes(items).length;
  const { source, destination, fresh } = props;
  const annex = useMemo(
    () =>
      (entryKey: string): React.ReactNode => {
        const cards = cardsAt(items, source, entryKey);
        const before = outer?.(entryKey) ?? null;
        if (cards.length === 0) return before;
        return (
          <>
            {before}
            <div className="quote-cards" data-entry={entryKey}>
              {cards.map((item) => (
                <QuoteCard key={item.id} item={item} destination={destination} waiting={waiting} autoFocus={item.id === fresh} />
              ))}
            </div>
          </>
        );
      },
    [items, source, destination, waiting, outer, fresh],
  );
  return <MessageAnnexContext.Provider value={annex}>{props.children}</MessageAnnexContext.Provider>;
}

/** 输入框上方那一条：攒着引用时，在能写的地方随时一键放进来 */
export function BasketStrip(props: { destination: QuoteDestination }) {
  const items = useQuoteBasket();
  const waiting = waitingQuotes(items).length;
  if (waiting === 0) return null;
  return (
    <div className="quote-basket-strip">
      <BasketKey destination={props.destination} waiting={waiting} onPlace={() => placeWaiting(quoteBasket, props.destination)} />
    </div>
  );
}

/** 每个视图一份，合起来交给 CSS.highlights */
const painted = new Map<symbol, Range[]>();

function repaint(): void {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  const ranges = [...painted.values()].flat();
  if (ranges.length === 0) CSS.highlights.delete("orbita-quote-pending");
  else CSS.highlights.set("orbita-quote-pending", new Highlight(...ranges));
}

function rangeOf(host: HTMLElement, quote: TextQuote): Range | null {
  let best: { range: Range; score: number } | null = null;
  for (const block of host.querySelectorAll<HTMLElement>(`[data-quote-id="${CSS.escape(quote.messageId)}"]`)) {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node as Text);
    const hit = findPassage(
      nodes.map((node) => node.data),
      { text: quote.text, before: quote.context?.before ?? "", after: quote.context?.after ?? "" },
    );
    const start = hit === null ? undefined : nodes[hit.start.node];
    const end = hit === null ? undefined : nodes[hit.end.node];
    if (hit === null || start === undefined || end === undefined || (best !== null && best.score >= hit.score)) continue;
    const range = document.createRange();
    range.setStart(start, hit.start.offset);
    range.setEnd(end, hit.end.offset);
    best = { range, score: hit.score };
  }
  return best?.range ?? null;
}

/** 卡还在的那几段原文上淡淡标一层引用色。用 CSS 自定义高亮，不碰选区、不改 DOM */
export function usePendingMarks(hostRef: React.RefObject<HTMLElement | null>, source: string | null): void {
  const items = useQuoteBasket();
  const mine = useMemo(() => (source === null ? [] : items.filter((item) => item.source === source)), [items, source]);
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return undefined;
    const key = Symbol("pending-quotes");
    let frame = 0;
    const compute = (): void => {
      frame = 0;
      painted.set(
        key,
        mine.flatMap((item) => {
          const range = rangeOf(host, item.quote);
          return range === null ? [] : [range];
        }),
      );
      repaint();
    };
    const schedule = (): void => {
      if (frame === 0) frame = requestAnimationFrame(compute);
    };
    schedule();
    const observer = new MutationObserver(schedule);
    observer.observe(host, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      painted.delete(key);
      repaint();
    };
  }, [hostRef, mine]);
}
