import { useState } from "react";

/**
 * 侧栏列表的滚动边：
 * - gap：滚动条占的宽（offsetWidth − clientWidth）。列表把右内边距减掉这么多，滚动条就落在原来的右留白里，
 *   内容右缘不因出现滚动条而左移（行尾血线不动）；没有滚动条时 gap = 0；
 * - fade：下面还有内容没滚到——列表底部渐隐，最后一行不会被切一半还像完整的一行。
 * 纯判定在 scrollEdges，挂 / 摘观察在 scrollBoxWatcher（都有测试）；useScrollEdges 只把它们接到 React 和浏览器上。
 */
export interface ScrollEdges {
  gap: number;
  fade: boolean;
}

export function scrollEdges(box: { offsetWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number; scrollTop: number }): ScrollEdges {
  const overflowing = box.scrollHeight - box.clientHeight > 1;
  return {
    gap: Math.max(0, box.offsetWidth - box.clientWidth),
    // 距底不到 4px 视为到底
    fade: overflowing && box.scrollHeight - box.clientHeight - box.scrollTop > 4,
  };
}

export type ScrollBox = Parameters<typeof scrollEdges>[0];

/** 浏览器那一侧：观察一个元素的变化、排一帧、撤一帧。测试里换成假的 */
export interface WatchEnv<B extends ScrollBox> {
  watch: (box: B, onChange: () => void) => () => void;
  frame: (run: () => void) => number;
  cancelFrame: (id: number) => void;
}

/**
 * 盯着列表元素量滚动边。attach 收到的元素就是要盯的那一个：侧栏收起时列表不渲染（收到 null），
 * 展开后是一个新元素——旧的观察摘掉、挂到新元素上，并马上量一次。同一个元素重复 attach 什么都不做。
 * 变化攒到下一帧只量一次。
 */
export function scrollBoxWatcher<B extends ScrollBox>(env: WatchEnv<B>, onEdges: (edges: ScrollEdges) => void): { attach: (box: B | null) => void; measure: () => void } {
  let current: B | null = null;
  let stop: (() => void) | null = null;
  let pending = 0;
  const measure = (): void => {
    if (current !== null) onEdges(scrollEdges(current));
  };
  const schedule = (): void => {
    if (pending !== 0) return;
    pending = env.frame(() => {
      pending = 0;
      measure();
    });
  };
  const attach = (box: B | null): void => {
    if (box === current) return;
    if (pending !== 0) env.cancelFrame(pending);
    pending = 0;
    stop?.();
    stop = null;
    current = box;
    if (box === null) return;
    stop = env.watch(box, schedule);
    measure();
  };
  return { attach, measure };
}

const BROWSER_WATCH: WatchEnv<HTMLDivElement> = {
  watch: (box, onChange) => {
    const resize = new ResizeObserver(onChange);
    resize.observe(box);
    // 内容增减（行变多 / 变少）不触发容器尺寸变化：看子树
    const mutation = new MutationObserver(onChange);
    mutation.observe(box, { childList: true, subtree: true });
    return () => {
      resize.disconnect();
      mutation.disconnect();
    };
  },
  frame: (run) => requestAnimationFrame(run),
  cancelFrame: (id) => cancelAnimationFrame(id),
};

export function useScrollEdges(): { ref: (el: HTMLDivElement | null) => void; edges: ScrollEdges; onScroll: () => void } {
  const [edges, setEdges] = useState<ScrollEdges>({ gap: 0, fade: false });
  const [watcher] = useState(() =>
    scrollBoxWatcher(BROWSER_WATCH, (next) => setEdges((prev) => (prev.gap === next.gap && prev.fade === next.fade ? prev : next))),
  );
  // 列表卸载时 React 用 null 调 ref，观察就在 attach(null) 里摘掉
  return { ref: watcher.attach, edges, onScroll: watcher.measure };
}
