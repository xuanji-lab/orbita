/**
 * 终端往下长的时候，让最新的一行和它下面要人做的那一件留在设置页的可视区里。
 * 人自己滚开了就不再跟，直到他在这一行里再点了什么、填了什么；只是点开、本来就放得下时什么都不动；减少动效时不平滑滚动。
 */
import { useEffect, useRef, type RefObject } from "react";

/** 底边留出的空 */
const FOLLOW_GAP = 16;

/** 要往下滚多少：底边（加上留空）超出可视区多少就滚多少，放得下是 0 */
export function followDelta(boxBottom: number, viewBottom: number, gap = FOLLOW_GAP): number {
  const over = boxBottom + gap - viewBottom;
  return over > 0 ? over : 0;
}

/** 人自己在滚：滚轮、触摸、按住滚动条、翻页键 */
export function isUserScroll(event: { type: string; key?: string; targetIsScroller?: boolean; inField?: boolean }): boolean {
  if (event.type === "wheel" || event.type === "touchmove") return true;
  if (event.type === "mousedown") return event.targetIsScroller === true;
  if (event.type === "keydown") return event.inField !== true && ["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key ?? "");
  return false;
}

function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
}

/** follow = false：一开始不跟（加完那一刻换过来的那一块不挪页面），人在里面点了、填了才跟 */
export function useFollowBottom(ref: RefObject<HTMLElement | null>, follow = true): void {
  const following = useRef(follow);
  useEffect(() => {
    const box = ref.current;
    if (box === null) return;
    const scroller = scrollerOf(box);
    if (scroller === null) return;
    const stop = (event: Event): void => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const shape = {
        type: event.type,
        key: event instanceof KeyboardEvent ? event.key : undefined,
        targetIsScroller: target === scroller,
        inField: target !== null && target.closest("input, textarea, button, [contenteditable]") !== null,
      };
      if (isUserScroll(shape)) following.current = false;
    };
    const kinds = ["wheel", "touchmove", "mousedown", "keydown"] as const;
    for (const kind of kinds) scroller.addEventListener(kind, stop, { passive: true });
    const again = (): void => {
      following.current = true;
    };
    const acts = ["click", "input"] as const;
    for (const kind of acts) box.addEventListener(kind, again);
    let height: number | null = null;
    const observer = new ResizeObserver(() => {
      const next = box.getBoundingClientRect().height;
      const grew = height !== null && next > height;
      height = next;
      if (!grew || !following.current) return;
      const delta = followDelta(box.getBoundingClientRect().bottom, scroller.getBoundingClientRect().bottom);
      if (delta === 0) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      scroller.scrollBy({ top: delta, behavior: reduced ? "auto" : "smooth" });
    });
    observer.observe(box);
    return () => {
      observer.disconnect();
      for (const kind of kinds) scroller.removeEventListener(kind, stop);
      for (const kind of acts) box.removeEventListener(kind, again);
    };
  }, [ref]);
}
