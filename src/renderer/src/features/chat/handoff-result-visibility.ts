/**
 * 交接结局 banner 的可见窗口（PR7 收尾 R3）。
 *
 * 结局只在**事件里的 `at` 之后 4 秒内**算新鲜：切回旧会话时组件会重新挂载 / 重新收到
 * 同一份 result prop，不能拿「挂载时刻」重新起一轮 4 秒，否则过期结局会被重放。
 * 纯函数放这里：组件与 node --test 用同一份判断，不依赖 React 渲染。
 */
export const HANDOFF_RESULT_VISIBLE_MS = 4_000;

/** 结局还剩多少毫秒可见；已过期返回 0。时钟回拨时不把窗口放大到超过 4 秒 */
export function handoffResultRemainingMs(at: number, now: number): number {
  const elapsed = now - at;
  if (!Number.isFinite(elapsed) || elapsed >= HANDOFF_RESULT_VISIBLE_MS) return 0;
  return HANDOFF_RESULT_VISIBLE_MS - Math.max(0, elapsed);
}
