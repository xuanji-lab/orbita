import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { TextQuote } from "@shared/quote";
import type { SelectionAction } from "../features/chat/transcript-extras.tsx";
import { Icon, type IconName } from "./Icon";
import { useT } from "../locale.ts";
import { selectionKeys } from "./selection-keys.ts";
import { toolbarMaxWidth, toolbarPlacement, type Size } from "./toolbar-placement.ts";

/** 划选之后浮出工具栏要的全部信息：引用、选区原文、选区在视口里的位置 */
export interface QuoteCandidate {
  quote: TextQuote;
  /** 选区原文（复制用，保留换行；quote.text 是规整过的） */
  raw: string;
  x: number;
  top: number;
  bottom: number;
  /** 划选落在转录里哪一格（ChatView 的格键）；文档面板里没有 */
  entryKey?: string;
}

/**
 * 划选小工具栏，四个键的顺序到处一样：复制 / 引用 / 摘抄 / 评论。用不了的键照样摆着、变灰，
 * 工具栏里一句话说为什么。对话转录里的划选（ChatView 的 QuoteSelectionLayer）与文档编辑器里的
 * 划选共用这一条：文档里「引用」直接成输入框里的 chip（onQuote），转录里「引用」成一张引用卡（quoteCard）。
 *
 * 引用卡与评论都要开自己的界面：先拿走选区里的东西、清掉选区、收起浮条，再开（onTake，
 * 见 quote-selection-guard.ts 的 handOff）——留在页面上的划选会让浏览器崩掉渲染进程。
 *
 * 摘抄只是收藏、不进模型，点一下就存；存完原地变「已摘抄」，停一拍半后收起并清掉选区。
 * 这一步挂在浮条上：浮条若提前收起（在别处按下 / 滚动），定时器随组件卸载而取消，清选区
 * 由宿主收起与按下的路径当刻做掉——选区不能留在页面上。
 * 复制拷的是选区原文，按钮原地变「已复制」、约一秒后收起。按下浮层时 preventDefault，选区不丢。
 */
export function QuoteToolbar(props: {
  candidate: QuoteCandidate;
  /** 收起浮条（选区不动） */
  onDismiss: () => void;
  /** 清掉选区（DOM 选区与编辑器选区清法不同，由宿主给） */
  onClearSelection: () => void;
  /** 文档面板：引用直接进输入框的 chip。缺席且没有 quoteCard = 「引用」键不出现 */
  onQuote?: (quote: TextQuote) => void;
  /** 对话转录：引用成一张卡 */
  quoteCard?: SelectionAction;
  /** 缺席 = 「摘抄」键不出现，除非给了 excerptWhy（那就变灰说为什么）。raw 是选区原文 */
  onExcerpt?: (quote: TextQuote, raw: string) => Promise<"saved" | "duplicate">;
  excerptWhy?: string;
  /** 缺席 = 「评论」键不出现 */
  comment?: SelectionAction;
  /** 交出选区再开界面；缺席时按 清选区 → 收起 → 开 的顺序做 */
  onTake?: (open: () => void) => void;
}) {
  const t = useT();
  const { candidate, onDismiss, onClearSelection, onQuote, onExcerpt } = props;
  const take = (run: SelectionAction["run"]): void => {
    const { quote, entryKey } = candidate;
    const open = (): void => run(quote, entryKey);
    if (props.onTake !== undefined) props.onTake(open);
    else {
      onClearSelection();
      onDismiss();
      open();
    }
  };
  const excerptGrey = onExcerpt === undefined && props.excerptWhy !== undefined;
  const { keys, reasons } = selectionKeys({
    ...(onQuote !== undefined ? { quote: { why: null } } : props.quoteCard === undefined ? {} : { quote: { why: props.quoteCard.disabledWhy } }),
    ...(onExcerpt !== undefined ? { excerpt: { why: null } } : excerptGrey ? { excerpt: { why: props.excerptWhy ?? null } } : {}),
    ...(props.comment === undefined ? {} : { comment: { why: props.comment.disabledWhy } }),
  });
  /** 摘抄的短暂相位：存的中途、存好、已经摘过、失败——各自停一拍再收起 */
  const [excerptPhase, setExcerptPhase] = useState<"saving" | "saved" | "duplicate" | "failed" | null>(null);
  const [copied, setCopied] = useState(false);

  // 换了一次划选（新的 candidate）：两个短暂相位归零
  useEffect(() => {
    setCopied(false);
    setExcerptPhase(null);
  }, [candidate]);

  // 「已复制」停留约一秒后收起工具栏；选区不动
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => {
      setCopied(false);
      onDismiss();
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [copied, onDismiss]);

  // 摘抄的结果停一拍半再收起；成功（含已经摘过）连选区一起清掉，失败留着选区可以再点
  useEffect(() => {
    if (excerptPhase === null || excerptPhase === "saving") return undefined;
    const timer = window.setTimeout(() => {
      if (excerptPhase !== "failed") {
        onClearSelection();
        onDismiss();
      }
      setExcerptPhase(null);
    }, 1400);
    return () => window.clearTimeout(timer);
  }, [excerptPhase, onClearSelection, onDismiss]);

  // 先量出浮条的实际大小（键的文字、灰键的理由会变宽变高），再夹进窗口；量到之前不显示
  const barRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size | null>(null);
  useLayoutEffect(() => {
    const el = barRef.current;
    if (el === null) return;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    if (size === null || size.width !== width || size.height !== height) setSize({ width, height });
  });
  const [viewport, setViewport] = useState<Size>(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const onResize = (): void => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const placed = toolbarPlacement(candidate, size ?? { width: 0, height: 0 }, viewport);
  return createPortal(
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t.quote.toolbar}
      data-quote-popover
      className="quote-toolbar"
      onPointerDown={(event) => event.preventDefault()}
      style={{
        position: "fixed",
        left: placed.left,
        top: placed.top,
        visibility: size === null ? "hidden" : undefined,
        zIndex: "var(--z-popover)",
        display: "inline-flex",
        flexWrap: "wrap",
        maxWidth: toolbarMaxWidth(viewport.width),
        boxSizing: "border-box",
        alignItems: "center",
        gap: 2,
        padding: 2,
        border: "1px solid var(--color-border-subtle)",
        borderRadius: "var(--radius-md)",
        background: "var(--color-bg-panel)",
        boxShadow: "var(--shadow-popover)",
      }}
    >
      {keys.map((key) => {
        if (key.name === "copy") {
          return (
            <button
              key="copy"
              type="button"
              title={copied ? t.chat.copied : t.quote.copyTitle}
              aria-label={copied ? t.chat.copied : t.quote.copyTitle}
              onClick={() => {
                void navigator.clipboard.writeText(candidate.raw).then(
                  () => setCopied(true),
                  () => onDismiss(),
                );
              }}
            >
              <Icon name={copied ? "check" : "copy"} size={13} strokeWidth={1.8} />
              {copied ? t.chat.copied : t.quote.copy}
            </button>
          );
        }
        if (key.name === "quote") {
          if (onQuote === undefined) {
            return props.quoteCard === undefined ? null : (
              <ActionKey key="quote" action={props.quoteCard} name="quote" icon="quote" label={t.quote.add} title={t.quote.addTitle} onRun={take} />
            );
          }
          return (
            <button
              key="quote"
              type="button"
              title={t.quote.addTitle}
              onClick={() => {
                onQuote(candidate.quote);
                onClearSelection();
                onDismiss();
              }}
            >
              <Icon name="quote" size={13} strokeWidth={1.8} />
              {t.quote.add}
            </button>
          );
        }
        if (key.name === "excerpt") {
          if (onExcerpt === undefined) {
            return (
              <button key="excerpt" type="button" data-action="excerpt" title={props.excerptWhy} disabled>
                <Icon name="bookmark" size={13} strokeWidth={1.8} />
                {t.quote.excerpt}
              </button>
            );
          }
          return (
            <button
              key="excerpt"
              type="button"
              data-action="excerpt"
              title={t.quote.excerptTitle}
              aria-live="polite"
              disabled={excerptPhase === "saving"}
              data-done={excerptPhase === "saved" || excerptPhase === "duplicate" || undefined}
              onClick={() => {
                if (excerptPhase !== null && excerptPhase !== "failed") return;
                setExcerptPhase("saving");
                void onExcerpt(candidate.quote, candidate.raw).then(
                  (result) => setExcerptPhase(result),
                  () => setExcerptPhase("failed"),
                );
              }}
            >
              <Icon
                name={
                  excerptPhase === "saving"
                    ? "loader-circle"
                    : excerptPhase === "saved" || excerptPhase === "duplicate"
                      ? "check"
                      : excerptPhase === "failed"
                        ? "triangle-alert"
                        : "bookmark"
                }
                size={13}
                strokeWidth={1.8}
                spin={excerptPhase === "saving"}
              />
              {excerptPhase === "saved"
                ? t.quote.excerptSaved
                : excerptPhase === "duplicate"
                  ? t.quote.excerptDuplicate
                  : excerptPhase === "failed"
                    ? t.quote.excerptFailed
                    : t.quote.excerpt}
            </button>
          );
        }
        return props.comment === undefined ? null : (
          <ActionKey key="comment" action={props.comment} name="comment" icon="pencil-line" label={t.comments.write} title={t.comments.writeTitle} onRun={take} />
        );
      })}
      {reasons.map((reason) => (
        <p key={reason} className="quote-toolbar-why">
          {reason}
        </p>
      ))}
    </div>,
    document.body,
  );
}

function ActionKey(props: {
  action: SelectionAction;
  name: string;
  icon: IconName;
  label: string;
  title: string;
  onRun: (run: SelectionAction["run"]) => void;
}) {
  const disabled = props.action.disabledWhy !== null;
  return (
    <button
      type="button"
      data-action={props.name}
      title={props.action.disabledWhy ?? props.title}
      disabled={disabled}
      onClick={() => {
        if (!disabled) props.onRun(props.action.run);
      }}
    >
      <Icon name={props.icon} size={13} strokeWidth={1.8} />
      {props.label}
    </button>
  );
}
