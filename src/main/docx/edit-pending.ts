/**
 * 一条在途 `edit_docx` 的时限状态机 —— 主进程这一侧。
 *
 * 为什么不是「10 秒没回执就 busy」：软 deadline 之后的回执可能带着**真写进文档了的**
 * 修订回来。这时回 busy，模型会以为没写而再发一遍，文档里就出现两条修订（P0-2）。
 * 所以：
 *   - 软 deadline 只把请求标成「迟到」，继续等；
 *   - 硬 deadline 是 **renderer 允不允许接受写入** 的界线（apply 回来时越线就整组回滚）。
 *     主进程不等它结算，而是再等最终宽限（默认 30 s），把回执收完；
 *   - 回执带 `decidedAt`：决定发生在硬 deadline 之前、回执晚到几毫秒的成功，按
 *     「迟到成功」如实结算（`late: true`）——这正是 2026-12-14 验收复现的 P0：
 *     renderer 在 hardDeadline-1ms 决定保留，主进程在 +1ms 收到却丢弃了；
 *   - 决定越过硬 deadline 的成功回执不采信（renderer 已经/正在回滚那次写入），
 *     按硬超时结算；
 *   - 失败回执如实结算，包括硬 deadline 之后才回来的「已回滚」结论——它比一句
 *     通用的超时更能说明文档现状；
 *   - 超过最终宽限（hardDeadline + 宽限）还没回执，才回 busy；之后到的回执丢弃。
 *
 * 时钟与定时器都注入：这一组判定有三段时间（软 / 硬 / 最终宽限），测试不能真等。
 */
import { DOCX_EDIT_REPLY_GRACE_MS, type DocxEditDeadlines, type DocxEditOutcome } from "../../shared/docx.ts";

/** 主进程能注入的最小定时器面（测试用假的，生产用 systemClock） */
export interface DocxEditClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export const systemClock: DocxEditClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 一次回执被状态机如何处理：按原样结算 / 按迟到结算（带 late）/ 丢弃 */
export type DocxEditReplyVerdict = "settled" | "late" | "dropped";

export interface PendingDocxEdit {
  /**
   * renderer 回执（或任何一次结算企图）；多次调用只有第一次算数。
   * `decidedAt` 是 renderer 做出结论的绝对时刻，判它在不在硬 deadline 之内用它，
   * 不用到达时刻。
   */
  reply: (outcome: DocxEditOutcome, decidedAt: number) => DocxEditReplyVerdict;
}

/**
 * @param settle 结算回调：成功 / 失败 / 最终超时各调用**至多一次**。`source` 区分两种结算：
 *   `"reply"` 是主进程收到了 renderer 的回执（要给 renderer 发 ack，让它 commit / rollback）；
 *   `"timeout"` 是最终宽限到点仍无回执（不发 ack，改发 cancel，让 renderer 回滚）。
 * @param hardTimeout 最终超时回给模型的那一条（文案在 ipc.ts，与调用点同一处，状态机只
 *   负责「什么时候结」）。状态是**不确定**的，这一条不能说「没写」。
 * @param graceMs 硬 deadline 之后还等多久收回执（测试注入小时长；生产用共享常量）。
 */
export function createPendingDocxEdit(
  clock: DocxEditClock,
  deadlines: DocxEditDeadlines,
  settle: (outcome: DocxEditOutcome, source: "reply" | "timeout") => void,
  hardTimeout: DocxEditOutcome,
  graceMs: number = DOCX_EDIT_REPLY_GRACE_MS,
): PendingDocxEdit {
  /** 最终宽限的终点：到这一刻还没回执就真的回 busy */
  const finalDeadline = deadlines.hardDeadline + graceMs;
  let settled = false;
  let softExpired = false;

  const softTimer = clock.setTimeout(() => {
    softExpired = true;
  }, Math.max(0, deadlines.softDeadline - clock.now()));

  const finalTimer = clock.setTimeout(() => {
    // 最终超时也意味着软超时已经过了（定时器可能因调度晚一点跑）
    softExpired = true;
    finish(hardTimeout, "timeout");
  }, Math.max(0, finalDeadline - clock.now()));

  function finish(outcome: DocxEditOutcome, source: "reply" | "timeout"): void {
    if (settled) return;
    settled = true;
    clock.clearTimeout(softTimer);
    clock.clearTimeout(finalTimer);
    settle(outcome, source);
  }

  return {
    reply(outcome, decidedAt) {
      if (settled) return "dropped";
      const now = clock.now();
      if (now > finalDeadline) {
        // 最终宽限也过了：这次写入不再采信（renderer 那边按硬 deadline 处理过；
        // 若它保留了，主进程按超时结，模型会去读文档核实）
        finish(hardTimeout, "reply");
        return "dropped";
      }
      if (outcome.ok) {
        if (decidedAt > deadlines.hardDeadline) {
          // renderer 的决定本身越过了硬 deadline：这次写入不能留
          finish(hardTimeout, "reply");
          return "dropped";
        }
        // 软定时器可能因事件循环调度晚到；以 decidedAt / 时钟为准，两侧取或
        const late = softExpired || decidedAt >= deadlines.softDeadline || now >= deadlines.softDeadline;
        finish(late ? { ...outcome, late: true } : outcome, "reply");
        return late ? "late" : "settled";
      }
      // 失败回执（stale / engine / 已回滚的 busy）：如实结算，不硬塞 late
      finish(outcome, "reply");
      return "settled";
    },
  };
}
