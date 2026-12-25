/**
 * 对话区给外面挂东西的口子：ChatView 只管摆，不懂挂进来的是什么。
 * 历史行是虚拟化的：要在一条消息里找字、滚过去，得先用 revealMessage 让它那一行挂载。
 */
import { createContext, useContext, useLayoutEffect, useRef, type CSSProperties } from "react";
import type { TextQuote } from "@shared/quote";
import type { QuoteDestination } from "./quote-basket.ts";

export const MessageAnnexContext = createContext<((entryKey: string) => React.ReactNode) | null>(null);

export function MessageAnnex(props: { entryKey: string }) {
  const annex = useContext(MessageAnnexContext);
  return annex === null ? null : <>{annex(props.entryKey)}</>;
}

/**
 * 消息列右边的页边，与消息列在同一个滚动区里。open 时消息列让出 width；layer 盖在这一行上、跟着滚
 * （标记、浮出来的卡），定位都以这一行为准。onRow 交出这一行与消息列，onWidth 报这一行的宽
 */
export interface TranscriptMargin {
  open: boolean;
  width: number;
  /** 页边那一列的无障碍名 */
  label: string;
  aside: React.ReactNode;
  layer: React.ReactNode;
  /** 输入区上方的几行说明（出错、找不回原文的、没传上去的） */
  notices: React.ReactNode;
  onRow: (row: HTMLDivElement | null, column: HTMLDivElement | null) => void;
  onWidth: (width: number) => void;
}

export const TranscriptMarginContext = createContext<TranscriptMargin | null>(null);

/** children 是消息列（.chat-col） */
export function TranscriptMarginRow(props: { children: React.ReactNode }) {
  const margin = useContext(TranscriptMarginContext);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const onRow = margin?.onRow;
  const onWidth = margin?.onWidth;
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (row === null || onRow === undefined || onWidth === undefined) return undefined;
    onRow(row, row.querySelector<HTMLDivElement>(":scope > .chat-col"));
    const observer = new ResizeObserver(() => onWidth(row.clientWidth));
    observer.observe(row);
    onWidth(row.clientWidth);
    return () => {
      observer.disconnect();
      onRow(null, null);
    };
  }, [onRow, onWidth]);
  if (margin === null) return <>{props.children}</>;
  return (
    <div ref={rowRef} className="chat-margin-row" data-margin={margin.open || undefined} style={{ "--comment-margin-w": `${margin.width}px` } as CSSProperties}>
      {props.children}
      {margin.open && (
        <aside className="comment-margin" aria-label={margin.label}>
          {margin.aside}
        </aside>
      )}
      <div className="comment-layer">{margin.layer}</div>
    </div>
  );
}

export interface SelectionAction {
  disabledWhy: string | null;
  /** entryKey：划选落在转录里哪一格（卡挂在它下面） */
  run: (quote: TextQuote, entryKey?: string) => void;
}

/** 互联电脑上那条会话是谁的、哪条：引用卡与摘抄记出处用 */
export interface TranscriptOrigin {
  ref: string;
  title: string;
  owner: string | null;
  /** 我自己的会话（read_task 读得到它）；队友的是 false */
  mine: boolean;
}

export interface SelectionActions {
  comment?: SelectionAction;
  origin?: TranscriptOrigin;
}

export const SelectionActionsContext = createContext<SelectionActions | null>(null);

const REVEAL_MESSAGE_EVENT = "orbita:reveal-message";

interface RevealMessageRequest {
  messageId: string;
  done: () => void;
}

/** 挂好后调 done；哪个对话区里都没有这条就什么也不做 */
export function revealMessage(messageId: string, done: () => void): void {
  window.dispatchEvent(new CustomEvent<RevealMessageRequest>(REVEAL_MESSAGE_EVENT, { detail: { messageId, done } }));
}

export function onRevealMessage(keys: () => Iterable<string>, reveal: (key: string, done: () => void) => void): () => void {
  const listener = (event: Event): void => {
    const { messageId, done } = (event as CustomEvent<RevealMessageRequest>).detail;
    for (const key of keys()) {
      if (key === messageId || key.startsWith(`${messageId}:`)) {
        reveal(key, done);
        return;
      }
    }
  };
  window.addEventListener(REVEAL_MESSAGE_EVENT, listener);
  return () => window.removeEventListener(REVEAL_MESSAGE_EVENT, listener);
}

/** 主区那条对话收不收引用卡（App 给）；右栏只读的视图把卡放进这里 */
export const MainQuoteDestinationContext = createContext<QuoteDestination | null>(null);
