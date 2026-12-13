/**
 * 浏览器后端路由门（PR3）：**一个会话在一次任务里只用一个浏览器后端**。
 *
 * 两个后端回答的是不同的问题，混用会让同一次任务里「我刚才看到的页面」与「我现在操作的
 * 页面」悄悄不是同一个东西：
 *
 *   embedded  可信网页 —— Orbita 自己的内置浏览器（browser_*），带用户的登录态。
 *   sandbox   不可信网页 —— 该会话那台 microVM 里的 Chromium（sandbox_*），没有登录态。
 *
 * 所以第一次浏览器调用就锁定后端：后续同一个后端照常放行，换成另一个后端则回原因码 + 事实，
 * **不执行**（不先跑一半再说不行）。新会话是独立的一格；会话删掉时 forget 清掉它。
 *
 * 为什么是进程内一张表：这是「同一轮任务里的选择」，不是跨进程要共享的事实。放盘上会让
 * 「换一个会话」变成要迁移状态的东西，而它本来只是内存里的一格。
 *
 * 为什么门放在 dispatch / index 这两处、而不是放进工具层：工具层在 agent 进程里，它离
 * 主进程的真相最远；两个后端真正的下发口只有两个（browserRequest 与 sandbox-* 的
 * computerUseRequest），门贴着下发口才没有绕过去的第三条路。
 */
import { COMPUTER_USE_DEFAULT_BROWSER_SESSION } from "../../shared/computer-use.ts";

/** 浏览器的两个后端（与工具前缀一一对应：browser_* / sandbox_*） */
export type BrowserRoute = "embedded" | "sandbox";

/** 换后端被拒的原因码（主进程只回码 + 事实，句子由调用方按界面语言拼） */
export const BROWSER_ROUTE_CONFLICT = "browser-route-conflict";

export type BrowserRouteClaim =
  | { ok: true; route: BrowserRoute }
  | {
      ok: false;
      code: typeof BROWSER_ROUTE_CONFLICT;
      facts: { chosen: BrowserRoute; requested: BrowserRoute };
    };

export interface BrowserRouteGate {
  /**
   * 申报这个会话这一轮用哪个浏览器后端。
   *
   * - 没选过：记下并放行（`ok`）；
   * - 已经选了同一个：放行（幂等，不改变已选）；
   * - 已经选了另一个：拒绝，回 `browser-route-conflict` 与两个事实。
   */
  claim(sessionId: string, route: BrowserRoute): BrowserRouteClaim;
  /** 这个会话选过哪个后端（没选过 = null）。只读，用于日志与状态文案 */
  chosen(sessionId: string): BrowserRoute | null;
  /** 会话删了 / 重开了：忘掉它的选择（新会话重新挑一次） */
  forget(sessionId: string): void;
}

/** 空 id 与桥的缺省会话同义（与 browserKey 同一套归一化） */
function keyOf(sessionId: string): string {
  return sessionId.trim() === "" ? COMPUTER_USE_DEFAULT_BROWSER_SESSION : sessionId;
}

export function createBrowserRouteGate(): BrowserRouteGate {
  const routes = new Map<string, BrowserRoute>();
  return {
    claim: (sessionId, route) => {
      const key = keyOf(sessionId);
      const chosen = routes.get(key);
      if (chosen === undefined) {
        routes.set(key, route);
        return { ok: true, route };
      }
      if (chosen === route) return { ok: true, route };
      return { ok: false, code: BROWSER_ROUTE_CONFLICT, facts: { chosen, requested: route } };
    },
    chosen: (sessionId) => routes.get(keyOf(sessionId)) ?? null,
    forget: (sessionId) => {
      routes.delete(keyOf(sessionId));
    },
  };
}
