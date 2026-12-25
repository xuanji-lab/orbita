/** 浮条离窗口四边、离选区的距离 */
export const TOOLBAR_EDGE = 8;
export const TOOLBAR_GAP = 8;

export interface Size {
  width: number;
  height: number;
}

/**
 * 划选浮条摆在哪（视口坐标，左上角）：默认在选区上方、水平居中于 x；
 * 上方放不下就放到下方，下方也放不下就贴着窗口底。左右夹在窗口里，
 * 浮条比窗口还宽时贴左边（宽度另由 maxWidth 收窄）。
 */
export function toolbarPlacement(selection: { x: number; top: number; bottom: number }, bar: Size, viewport: Size): { left: number; top: number } {
  const maxLeft = viewport.width - TOOLBAR_EDGE - bar.width;
  const left = Math.max(TOOLBAR_EDGE, Math.min(selection.x - bar.width / 2, maxLeft));
  const above = selection.top - TOOLBAR_GAP - bar.height;
  if (above >= TOOLBAR_EDGE) return { left, top: above };
  const below = selection.bottom + TOOLBAR_GAP;
  const maxTop = viewport.height - TOOLBAR_EDGE - bar.height;
  return { left, top: Math.max(TOOLBAR_EDGE, Math.min(below, maxTop)) };
}

/** 浮条最宽多少：360，窗口再窄就让出两边的边距 */
export function toolbarMaxWidth(viewportWidth: number): number {
  return Math.max(0, Math.min(360, viewportWidth - 2 * TOOLBAR_EDGE));
}
