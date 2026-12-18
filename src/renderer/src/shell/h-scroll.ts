import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 横向滚动条的共用件：工作区选择条（WorkspaceFilterBar）与辅助对话胶囊里的标签区
 * （DrawerCap）都是「放不下就横滚、滚动条藏起、被裁的一侧淡出、指定的那档滚进视野」。
 * 滚轮换算是纯函数（node --test 直接测），hook 只管挂监听与量边。
 */

/** 一次滚轮事件里滚动换算需要的字段（WheelEvent 的子集，测试里不必造整个事件） */
export interface WheelLike {
  deltaX: number;
  deltaY: number;
  /** 0 = 像素，1 = 行，2 = 页（鼠标滚轮在个别平台上报行） */
  deltaMode: number;
  shiftKey: boolean;
}

const LINE_PX = 16;

/** 普通竖滚轮是否也换成横滚：旧消费者用 always；列视图用 shift，把竖滚留给列内。 */
export type HWheelMode = "always" | "shift";

export interface HScrollMetrics {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 底部滑块的几何。滑块至少 16px，轨道太窄时最多占满轨道；无溢出 / 轨道没宽度时不显示。
 * scrollLeft 超出有效边界（内容刚变少）也先夹住，不画出轨道外。
 */
export function scrollBarGeometry(
  view: HScrollMetrics,
  trackWidth: number,
): { visible: boolean; thumbWidth: number; thumbLeft: number; maxScrollLeft: number } {
  const maxScrollLeft = Math.max(0, view.scrollWidth - view.clientWidth);
  const visible = maxScrollLeft > 1 && trackWidth > 0 && view.clientWidth > 0;
  const thumbWidth = Math.min(trackWidth, Math.max(16, trackWidth * (view.clientWidth / Math.max(1, view.scrollWidth))));
  const thumbLeft = visible
    ? (clamp(view.scrollLeft, 0, maxScrollLeft) / maxScrollLeft) * Math.max(0, trackWidth - thumbWidth)
    : 0;
  return { visible, thumbWidth, thumbLeft, maxScrollLeft };
}

/** 滑块左缘在轨道里的位置 → 内容 scrollLeft；两端夹取，供拖动与轨道点击共用。 */
export function scrollLeftForTrackPosition(view: HScrollMetrics, trackWidth: number, thumbLeft: number): number {
  const geometry = scrollBarGeometry(view, trackWidth);
  const travel = Math.max(0, trackWidth - geometry.thumbWidth);
  if (!geometry.visible || travel === 0) return 0;
  return (clamp(thumbLeft, 0, travel) / travel) * geometry.maxScrollLeft;
}

/**
 * 把滚轮事件换成横向滚动的增量；不该接管就返回 null（交还给浏览器原生行为）。
 * - 这一条放不下才接管（`canScroll`），放得下时竖滚轮要继续传给外面的滚动区；
 * - 竖向分量占主导（普通竖滚轮 / 某些平台上未被系统换轴的 Shift+滚轮）→ 换成横向；
 * - 横向分量占主导（触控板横划、macOS 已把 Shift+滚轮换了轴）→ 原样走，不重复滚。
 * Shift 与不按 Shift 在这里同样处理：鼠标没有横滚，Shift+滚轮是用户明示的「横着滚」，
 * 普通竖滚轮落在这一条上也是同一个意图。
 */
export function wheelToScrollDelta(
  event: WheelLike,
  canScroll: boolean,
  mode: HWheelMode = "always",
): number | null {
  if (!canScroll) return null;
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return null;
  if (mode === "shift" && !event.shiftKey) return null;
  const unit = event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? LINE_PX * 20 : 1;
  return event.deltaY * unit;
}

/**
 * 要把某一档滚进视野时，该把 scrollLeft 设成多少；已经完整可见就返回 null（不动）。
 * `inset` 是贴边时多留的一点呼吸，免得被淡出遮住。
 */
export function revealScrollLeft(
  view: { scrollLeft: number; clientWidth: number },
  item: { offsetLeft: number; offsetWidth: number },
  inset = 8,
): number | null {
  if (item.offsetLeft < view.scrollLeft) return Math.max(0, item.offsetLeft - inset);
  if (item.offsetLeft + item.offsetWidth > view.scrollLeft + view.clientWidth) {
    return item.offsetLeft + item.offsetWidth - view.clientWidth + inset;
  }
  return null;
}

/** 两端是否还有被裁掉的内容：只在真有时才挂淡出，贴边不挂（否则最左一档永远被淡掉一截） */
export function overflowEdges(view: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): { start: boolean; end: boolean } {
  return {
    start: view.scrollLeft > 1,
    end: view.scrollLeft + view.clientWidth < view.scrollWidth - 1,
  };
}

/**
 * 挂在横滚容器上：返回 ref（回调式）、淡出标记（给 data-fade-start / data-fade-end）与 onScroll。
 * `revealSelector` 命中的那个子项在选中项 / 栏宽变化时滚进视野（只动这一条自己的
 * scrollLeft，不连祖先一起滚）。`deps` 管内容测量；`options.revealDeps` 可单独限定
 * 自动定位的理由，避免筛选 / 排序 / 数据刷新抢走用户已经选好的 scrollLeft。缺省时
 * revealDeps = deps，旧消费者行为不变。滚轮用原生非被动监听：接管时 preventDefault，
 * 否则 Shift+滚轮会被浏览器再横滚一遍（双倍速）。
 * ref 用回调 + state 存节点：容器可能晚于首次渲染才挂上（portal 进工具栏胶囊，宿主
 * 要等一帧才有），effect 必须在节点真的到手时才跑，不能只在首次渲染跑一次。
 */
export function useHScroll(
  revealSelector: string | null,
  deps: readonly unknown[],
  options: { wheel?: HWheelMode; revealDeps?: readonly unknown[] } = {},
): {
  ref: (node: HTMLDivElement | null) => void;
  element: HTMLDivElement | null;
  fade: { start: boolean; end: boolean };
  metrics: HScrollMetrics;
  onScroll: () => void;
} {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [fade, setFade] = useState<{ start: boolean; end: boolean }>({ start: false, end: false });
  const [metrics, setMetrics] = useState<HScrollMetrics>({ scrollLeft: 0, clientWidth: 0, scrollWidth: 0 });
  const wheelMode = options.wheel ?? "always";
  const revealDeps = options.revealDeps ?? deps;
  const measure = useCallback(() => {
    if (el === null) return;
    const next = overflowEdges(el);
    setFade((now) => (now.start === next.start && now.end === next.end ? now : next));
    const nextMetrics = { scrollLeft: el.scrollLeft, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth };
    setMetrics((now) =>
      now.scrollLeft === nextMetrics.scrollLeft &&
      now.clientWidth === nextMetrics.clientWidth &&
      now.scrollWidth === nextMetrics.scrollWidth
        ? now
        : nextMetrics,
    );
  }, [el]);
  const reveal = useCallback(() => {
    if (el === null || revealSelector === null) return;
    const item = el.querySelector<HTMLElement>(revealSelector);
    if (item === null) return;
    const target = revealScrollLeft(el, item);
    if (target !== null) el.scrollLeft = target;
  }, [el, revealSelector]);

  // 内容依赖只刷新测量，不调用 reveal。
  useEffect(() => {
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [el, measure, ...deps]);

  // 只有路径 / 当前项这类 revealDeps 与视口尺寸变化才自动定位。
  useEffect(() => {
    reveal();
    measure();
    if (el === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      reveal();
      measure();
    });
    observer.observe(el);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [el, measure, reveal, ...revealDeps]);

  useEffect(() => {
    if (el === null) return;
    const onWheel = (event: WheelEvent): void => {
      const delta = wheelToScrollDelta(event, el.scrollWidth > el.clientWidth, wheelMode);
      if (delta === null) return;
      event.preventDefault();
      el.scrollLeft += delta;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [el, wheelMode]);

  return { ref: setEl, element: el, fade, metrics, onScroll: measure };
}
