/**
 * 界面进程没了之后，主窗口怎么办（纯逻辑，node:test 直接测）。
 *
 * 背景（2026-12-11）：页面上留着一段选区时松开鼠标，Chromium 的一条内部断言会把界面进程
 * 打死（符号化后的调用链：LayoutSelection::Commit → FrameSelection::SelectionHasFocus →
 * Document::UpdateStyleAndLayout → CHECK(StateAllowsTreeMutations())），窗口整个变灰。
 * 主进程此前不监听 render-process-gone，只能退出重启。实测崩溃后重新加载页面 1.5 秒就回来
 * ——会话、智能体、设置都在主进程，一样没丢。
 *
 * 自动重载要防崩溃循环：短时间一再崩就停手，别把用户拖进「重载 → 又崩 → 又重载」。
 * 停手时给一句能看懂的话，而不是留一面灰窗口。
 *
 * **纯模块**：不 import electron，可被 `node --test` 直接加载（close-to-tray.ts 同款先例）。
 */
import type { Language } from "../../shared/settings.ts";

/** render-process-gone 事件里用得到的两个字段 */
export interface RendererGoneDetails {
  /** cleaned / crashed / oom / killed / launch-failed / abnormal-exit */
  reason: string;
  exitCode: number;
}

export type RecoveryDecision = { action: "reload" } | { action: "give-up"; why: "loop" | "launch-failed" };

/**
 * 多久之内算「一再崩」。放宽到一分钟：崩溃多发生在用户连着点界面的时候（2026-12-11 实测
 * 一次是 5 秒内点了三处），窗口太短会让想接着干活的人很快就撞上停手提示。
 */
export const RECOVERY_WINDOW_MS = 60_000;
/** 这个窗口内最多自动重载几次（第 RECOVERY_MAX_RELOADS + 1 次崩溃停手）。真要每次加载完就崩，十几秒也就停了 */
export const RECOVERY_MAX_RELOADS = 5;

/**
 * 造一个「窗口自己的」重载决策器：每个主窗口一个，各数各的。
 * now 可注入，测试里拨表。
 */
export function createRendererRecovery(now: () => number = Date.now) {
  /** 这个窗口每一次崩的时刻 */
  const crashesAt: number[] = [];
  return (details: RendererGoneDetails): RecoveryDecision => {
    // 界面进程根本起不来（二进制、沙盒、显卡进程的问题）：重载多少次都一样，不白折腾
    if (details.reason === "launch-failed") return { action: "give-up", why: "launch-failed" };
    const at = now();
    crashesAt.push(at);
    const recent = crashesAt.filter((time) => at - time <= RECOVERY_WINDOW_MS).length;
    if (recent > RECOVERY_MAX_RELOADS) return { action: "give-up", why: "loop" };
    return { action: "reload" };
  };
}

/** 停手时那句话：说清发生了什么、东西没丢、现在该做什么 */
export function recoveryLabels(language: Language): { title: string; body: string } {
  if (language === "zh") {
    return {
      title: "界面一再崩溃，没有再自动恢复",
      body: "刚才一分钟内界面进程连续崩了 6 次。会话和设置都还在，重启 orbita 就能接着用；如果重启后还这样，把这次做了什么发给我们。",
    };
  }
  return {
    title: "The interface keeps crashing",
    body: "The interface process crashed 6 times in the last minute. Your sessions and settings are safe; restart orbita to continue. If it keeps happening, tell us what you were doing.",
  };
}
