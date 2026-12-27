import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  flipOf,
  openCellOf,
  openRowsOf,
  resizedOf,
  revealOnEvent,
  revealScrollOf,
  scrollKeyIsHand,
  wallColumnsFor,
  wallMotionMs,
  wallTemplateRowsOf,
  type Box,
  type OpenRows,
  type RevealEvent,
  type RevealMemory,
  type Span,
} from "./card-wall.ts";

export interface WallItem {
  key: string;
  node: ReactNode;
}

function boxesOf(list: HTMLElement): Map<string, Box> {
  const origin = list.getBoundingClientRect();
  const boxes = new Map<string, Box>();
  for (const child of Array.from(list.children)) {
    if (!(child instanceof HTMLElement) || child.dataset.key === undefined) continue;
    const rect = child.getBoundingClientRect();
    boxes.set(child.dataset.key, { left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height });
  }
  return boxes;
}

export function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return null;
}

export function spanOf(element: Element): Span {
  const rect = element.getBoundingClientRect();
  return { top: rect.top, bottom: rect.bottom };
}

/** 等重排后的行数量好、挪动动画停了再看一眼，只滚一次 */
function revealOpenCard(list: HTMLElement, openKey: string): void {
  const cell = list.querySelector<HTMLElement>(`:scope > [data-key="${CSS.escape(openKey)}"]`);
  const card = cell?.firstElementChild;
  const head = card?.firstElementChild;
  if (cell === null || cell === undefined || !(card instanceof HTMLElement) || !(head instanceof HTMLElement)) return;
  void Promise.all(cell.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined))).then(() => {
    const scroller = scrollerOf(list);
    if (scroller === null || !cell.isConnected) return;
    const focus = card.querySelector('[aria-current="step"]');
    const delta = revealScrollOf(spanOf(scroller), spanOf(head), focus === null ? null : spanOf(focus));
    if (delta !== 0) scroller.scrollTop += delta;
  });
}

function currentStepOf(list: HTMLElement, openKey: string): { step: string | null; height: number } {
  const current = list.querySelector<HTMLElement>(`:scope > [data-key="${CSS.escape(openKey)}"] [aria-current="step"]`);
  return current === null ? { step: null, height: 0 } : { step: current.dataset.step ?? "", height: current.offsetHeight };
}

function keyTargetOf(target: EventTarget | null): "editable" | "button" | "other" {
  if (!(target instanceof HTMLElement)) return "other";
  if (target.isContentEditable || target.closest("input, textarea, select") !== null) return "editable";
  return target.closest("button, [role='button'], [role='tab']") !== null ? "button" : "other";
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function CardWall(props: { items: readonly WallItem[]; openKey: string | null; label: string }) {
  const listRef = useRef<HTMLUListElement>(null);
  const [columns, setColumns] = useState(2);
  const [rows, setRows] = useState<OpenRows | null>(null);
  const last = useRef<{ open: string | null; boxes: Map<string, Box> } | null>(null);
  const openKeyRef = useRef(props.openKey);
  openKeyRef.current = props.openKey;

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    let width = list.clientWidth;
    let settle = 0;
    // 右栏开合会连着报好几次宽度：停下来以后再看，点开的卡跟着行数一起量好
    const measure = (): void => {
      const style = getComputedStyle(list);
      const edges = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"] as const;
      const inner = list.getBoundingClientRect().width - edges.reduce((sum, edge) => sum + parseFloat(style[edge]), 0);
      setColumns(wallColumnsFor(inner, parseFloat(style.columnGap)));
      if (list.clientWidth === width) return;
      width = list.clientWidth;
      window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const key = openKeyRef.current;
            if (key !== null) revealOpenCard(list, key);
          }),
        );
      }, 120);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => {
      observer.disconnect();
      window.clearTimeout(settle);
    };
  }, []);

  useLayoutEffect(() => {
    setRows(null);
    const list = listRef.current;
    if (list === null || props.openKey === null) return;
    const cell = list.querySelector<HTMLElement>(`:scope > [data-key="${CSS.escape(props.openKey)}"]`);
    if (cell === null) return;
    // 卡被拉到格子那么高，量它自己的高度量不出内容；量第一块的顶到最后一块的底。
    // 用 offset 而不是 getBoundingClientRect：挪动动画的 scale 会把后者量小，动画停了又不会再报一次
    const measure = (): void => {
      const card = cell.firstElementChild;
      const first = card?.firstElementChild;
      const last = card?.lastElementChild;
      if (!(card instanceof HTMLElement) || !(first instanceof HTMLElement) || !(last instanceof HTMLElement)) return;
      const style = getComputedStyle(card);
      const edges = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"] as const;
      const content = last.offsetTop + last.offsetHeight - first.offsetTop + edges.reduce((sum, edge) => sum + parseFloat(style[edge]), 0);
      const grid = getComputedStyle(list);
      const next = openRowsOf(content, parseFloat(grid.gridAutoRows), parseFloat(grid.rowGap));
      setRows((now) => (now !== null && now.span === next.span && now.last === next.last ? now : next));
    };
    let frame = 0;
    const later = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const resize = new ResizeObserver(later);
    const watch = (): void => {
      resize.disconnect();
      resize.observe(cell);
      const card = cell.firstElementChild;
      if (card !== null) for (const part of Array.from(card.children)) resize.observe(part);
    };
    const mutation = new MutationObserver(() => {
      watch();
      later();
    });
    mutation.observe(cell, { childList: true, subtree: true, characterData: true, attributes: true });
    watch();
    measure();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
    };
  }, [props.openKey]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const openKey = props.openKey;
    if (list === null || openKey === null) return;
    const cell = list.querySelector<HTMLElement>(`:scope > [data-key="${CSS.escape(openKey)}"]`);
    const scroller = scrollerOf(list);
    if (cell === null || scroller === null) return;
    let memory: RevealMemory = { step: null, height: 0, hand: false };
    let opened = false;
    let frame = 0;
    const apply = (event: RevealEvent): void => {
      const next = revealOnEvent(memory, event);
      memory = next.memory;
      if (next.reveal) revealOpenCard(list, openKey);
    };
    // 卡按内容重新占行、挪动动画开始都要再等一帧，量好了再看
    const check = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (!cell.isConnected) return;
          apply({ kind: opened ? "grow" : "open", ...currentStepOf(list, openKey) });
          opened = true;
        });
      });
    };
    const resize = new ResizeObserver(check);
    const watch = (): void => {
      resize.disconnect();
      resize.observe(cell);
      const current = cell.querySelector('[aria-current="step"]');
      if (current !== null) resize.observe(current);
    };
    const mutation = new MutationObserver(() => {
      watch();
      check();
    });
    mutation.observe(cell, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-current"] });
    watch();
    check();
    const hand = (): void => apply({ kind: "hand" });
    const onPointer = (event: PointerEvent): void => {
      if (event.target === scroller) hand();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (scrollKeyIsHand(event.key, keyTargetOf(event.target))) hand();
    };
    scroller.addEventListener("wheel", hand, { passive: true });
    scroller.addEventListener("touchmove", hand, { passive: true });
    scroller.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
      scroller.removeEventListener("wheel", hand);
      scroller.removeEventListener("touchmove", hand);
      scroller.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [props.openKey]);

  // 在新格子画出来之前量、倒推回旧位置，否则先闪一下终点
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const now = boxesOf(list);
    const before = last.current;
    last.current = { open: props.openKey, boxes: now };
    if (before === null || before.open === props.openKey) return;
    const opened = props.openKey === null ? null : list.querySelector<HTMLElement>(`:scope > [data-key="${CSS.escape(props.openKey)}"]`);
    // 先滚再加 transform：加上之后量到的是动画起点
    opened?.scrollIntoView({ block: "nearest" });
    const duration = wallMotionMs(reducedMotion());
    if (duration === 0) return;
    for (const child of Array.from(list.children)) {
      if (!(child instanceof HTMLElement) || child.dataset.key === undefined) continue;
      const from = before.boxes.get(child.dataset.key);
      const to = now.get(child.dataset.key);
      if (from === undefined || to === undefined) continue;
      const flip = flipOf(from, to);
      if (flip === null) continue;
      child.animate(
        [
          { transformOrigin: "0 0", transform: `translate(${String(flip.dx)}px, ${String(flip.dy)}px) scale(${String(flip.sx)}, ${String(flip.sy)})` },
          { transformOrigin: "0 0", transform: "none" },
        ],
        { duration, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
      );
      if (!resizedOf(flip)) continue;
      const card = child.firstElementChild;
      if (!(card instanceof HTMLElement)) continue;
      // 字跟着 scale 会被拉伸，等挪到了再显出来
      for (const part of Array.from(card.children)) {
        part.animate([{ opacity: 0 }, { opacity: 0, offset: 0.7 }, { opacity: 1 }], { duration: duration + 80, easing: "linear" });
      }
    }
  });

  const openIndex = props.items.findIndex((item) => item.key === props.openKey);
  const cell = openIndex < 0 ? null : openCellOf(openIndex, columns, rows?.span ?? 1);
  return (
    <ul
      ref={listRef}
      className="pv-cards large cl-wall"
      aria-label={props.label}
      style={cell !== null && rows !== null ? { gridTemplateRows: wallTemplateRowsOf(cell.row, rows, "var(--cl-row-height)") } : undefined}
    >
      {props.items.map((item, index) => (
        <li
          key={item.key}
          data-key={item.key}
          className="cl-cell"
          data-open={index === openIndex || undefined}
          style={
            index === openIndex && cell !== null
              ? { gridColumn: `${String(cell.column)} / span ${String(cell.columnSpan)}`, gridRow: `${String(cell.row)} / span ${String(cell.rowSpan)}` }
              : undefined
          }
        >
          {item.node}
        </li>
      ))}
    </ul>
  );
}
