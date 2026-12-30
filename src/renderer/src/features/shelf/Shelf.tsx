import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../../shell/Icon";
import { StatusPie } from "../../shell/StatusPie";
import { useT } from "../../locale.ts";
import { SPINE_CARD_DELAY_MS, shelfLayout, spineLeft, type SpineMark } from "../chat/file-shelf.ts";

export interface ShelfBook {
  id: string;
  title: string;
  icon: IconName;
  /** 工作区名；null = 不属于任何工作区 */
  workspace: string | null;
  /** 工作区的标签色；null = 没有 */
  color: string | null;
  mark: SpineMark;
  /** 状态的一句话（小卡与读屏）；没有状态为 null */
  markLabel: string | null;
  /** 最后活动（epoch 毫秒） */
  activeAt: number;
  /** 最后活动的相对时间（「3 分钟前」），调用方按语言格式化 */
  activeText: string;
}

/**
 * 书架在书脊之外占的横向：右图标条与书架之间的缝 + 书架到窗口右缘的边（shelf.css 的 margin 与 .layer 的 padding）。
 * 工具栏的几何按「窗口宽 − 书架宽 − 它」算右端，右图标条与它上面的胶囊一起左让。
 */
export const SHELF_EDGE = 20;

/** 「+N」那一格的宽（= --control-height-xs） */
const MORE_W = 24;

/** 书架占的宽：书脊这一排 + 有「+N」时那一格；没有书为 0（调用方据此给工具栏让位） */
export function shelfWidth(count: number): number {
  const layout = shelfLayout(count);
  if (layout.shown === 0) return 0;
  return layout.width + (layout.more > 0 ? layout.tier.gap * 2 + MORE_W : 0);
}

const PIE: Record<Exclude<SpineMark, null>, "waiting" | "failed" | "running" | "done"> = {
  waiting: "waiting",
  failed: "failed",
  running: "running",
  unread: "done",
};

/**
 * 档案书架（原型）：所有没打开的会话按最近使用排成一排书脊，离卡片最近（最左）的是最近用过的。
 * 按本数挑放得下的最宽一档（书脊 36 / 窄脊 20 / 一条线 6），超过 30 本末尾一个「+N」，点开是列表。
 * 指到一本：往左探出 8 px；停 400 ms 出小卡（完整标题、工作区、状态、最后活动）。
 *
 * 只摆样子：书的顺序、哪本在动画里先藏着，都由调用方给；点了哪本交回调用方（连同它的元素，翻页动效要它的位置）。
 * 书脊的位置用 transform 摆：重排时每本从旧位置滑到新位置（CSS 过渡），不重挂。
 */
export function Shelf(props: {
  books: readonly ShelfBook[];
  onOpen: (id: string, spine: HTMLElement | null) => void;
}) {
  const t = useT();
  const layout = shelfLayout(props.books.length);
  const shown = props.books.slice(0, layout.shown);
  const hidden = props.books.slice(layout.shown);
  const [peek, setPeek] = useState<{ id: string; right: number; y: number } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const timer = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const clear = (): void => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  useEffect(() => {
    if (!listOpen) return undefined;
    const close = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || !rootRef.current?.contains(event.target)) setListOpen(false);
    };
    window.addEventListener("pointerdown", close, true);
    return () => window.removeEventListener("pointerdown", close, true);
  }, [listOpen]);
  if (props.books.length === 0) return null;
  const peekBook = peek === null ? undefined : props.books.find((book) => book.id === peek.id);

  return (
    <div
      ref={rootRef}
      className="shelf"
      data-tier={layout.tier.name}
      data-flip-zone
      role="list"
      aria-label={t.shelf.shelfLabel}
      style={{ width: shelfWidth(props.books.length) } as React.CSSProperties}
    >
      <div className="shelf-row">
        {shown.map((book, index) => (
          <button
            key={book.id}
            type="button"
            role="listitem"
            className="spine"
            data-spine-id={book.id}
            data-mark={book.mark ?? undefined}
            aria-label={book.markLabel === null ? book.title : `${book.title} · ${book.markLabel}`}
            style={
              {
                "--x": `${spineLeft(layout.tier, index)}px`,
                width: layout.tier.width,
                ...(book.color === null ? {} : { "--tag": book.color }),
              } as React.CSSProperties
            }
            onClick={(event) => {
              clear();
              setPeek(null);
              props.onOpen(book.id, event.currentTarget);
            }}
            onPointerEnter={(event) => {
              clear();
              const shelfTop = rootRef.current?.getBoundingClientRect().top ?? 0;
              const at = { id: book.id, right: layout.width - spineLeft(layout.tier, index), y: event.clientY - shelfTop };
              timer.current = window.setTimeout(() => setPeek(at), SPINE_CARD_DELAY_MS);
            }}
            onPointerLeave={() => {
              clear();
              setPeek(null);
            }}
          >
            <span className="spine-tag" aria-hidden="true" />
            {layout.tier.name !== "line" && <Icon name={book.icon} size={14} strokeWidth={1.8} className="spine-icon" />}
            {layout.tier.name === "spine" && <span className="spine-title">{book.title}</span>}
            <span className="spine-fill" aria-hidden="true" />
            {book.mark !== null && <StatusPie state={PIE[book.mark]} className="spine-mark" />}
          </button>
        ))}
        {hidden.length > 0 && (
          <button
            type="button"
            className="shelf-more"
            aria-expanded={listOpen}
            title={t.shelf.moreTitle(hidden.length)}
            style={{ "--x": `${layout.width + layout.tier.gap * 2}px`, width: MORE_W } as React.CSSProperties}
            onClick={() => setListOpen((open) => !open)}
          >
            {t.shelf.more(hidden.length)}
          </button>
        )}
      </div>

      {peekBook !== undefined && peek !== null && (
        <div className="shelf-peek" role="tooltip" style={{ right: peek.right + 8, top: Math.max(0, peek.y - 24) }}>
          <div className="shelf-peek-title">{peekBook.title}</div>
          <div className="shelf-peek-row">
            {peekBook.color !== null && (
              <span className="shelf-dot" style={{ "--tag": peekBook.color } as React.CSSProperties} aria-hidden="true" />
            )}
            <span>{peekBook.workspace ?? t.agents.home}</span>
          </div>
          <div className="shelf-peek-row">
            {peekBook.mark !== null && <StatusPie state={PIE[peekBook.mark]} />}
            <span>{peekBook.markLabel ?? t.shelf.noStatus}</span>
          </div>
          <div className="shelf-peek-row shelf-peek-time">{t.shelf.lastActive(peekBook.activeText)}</div>
        </div>
      )}

      {listOpen && hidden.length > 0 && (
        <div className="shelf-list" role="menu" aria-label={t.shelf.moreTitle(hidden.length)}>
          {hidden.map((book) => (
            <button
              key={book.id}
              type="button"
              role="menuitem"
              className="option-row shelf-list-row"
              onClick={() => {
                setListOpen(false);
                props.onOpen(book.id, null);
              }}
            >
              <span className="shelf-dot" style={book.color === null ? undefined : ({ "--tag": book.color } as React.CSSProperties)} aria-hidden="true" />
              <span className="shelf-list-title">{book.title}</span>
              {book.mark !== null && <StatusPie state={PIE[book.mark]} title={book.markLabel ?? undefined} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
