/**
 * PR6 的**收口文案**（核对 / 失败分类 / safe stop）中英两份。
 *
 * 与 `computer-use-receipt-texts.ts` 同一套纪律：会进回执（模型与用户都看得到）的字跟
 * 界面语言走；两半都必须写出下一步该干什么。**唯一不同**：这里只装 PR6 新增的那几句，
 * 不去扩张那张已经很大的表——一次 PR 的可读范围比「所有回执文案在同一文件」更重要。
 *
 * 纯数据 + 纯函数：不 import node 内置、不 import electron。
 */
import type {
  ComputerUseExpectKind,
  ComputerUseFailureKind,
  ComputerUseNextRung,
} from "./computer-use.ts";

export interface ComputerUseClosureTexts {
  /** 核对通过（写动作的 expect 之后） */
  expectMatched(kind: ComputerUseExpectKind, detail: string): string;
  /** 核对没通过：说明读到的事实 + 下一步 */
  expectMismatch(kind: ComputerUseExpectKind, detail: string, rung: ComputerUseNextRung): string;
  /** 这条车道做不到这类核对 */
  verifyUnsupported(kind: ComputerUseExpectKind, detail: string, rung: ComputerUseNextRung): string;
  /** computer_verify 成功且对上 */
  verifyMatched(kind: ComputerUseExpectKind, detail: string): string;
  /** computer_verify 没对上（不是错误，是事实） */
  verifyFailed(kind: ComputerUseExpectKind, detail: string, rung: ComputerUseNextRung): string;
  /** 失败回执后面那一行机器可读的归类 */
  failureLine(kind: ComputerUseFailureKind, rung: ComputerUseNextRung): string;
  /** 第 3 次无效写动作：本下正常完成，但写操作从下一条起停住 */
  safeStopTriggered(count: number): string;
  /** 已经处于 safe stop：写动作被拦 */
  safeStopBlocked(count: number): string;
  /** 卡住检测的签名里不含正文，这句话给回放的人看 */
  safeStopSignatureNote: string;
}

const ZH: ComputerUseClosureTexts = {
  expectMatched: (kind, detail) => `核对通过（${kind}）：${detail}`,
  expectMismatch: (kind, detail, rung) =>
    `核对未通过（${kind}）：${detail}。下一步用 ${rung} 那一档，不要原样重放同一个动作。`,
  verifyUnsupported: (kind, detail, rung) =>
    `这条车道核对不了 ${kind}：${detail}。换到 ${rung} 那一档再核对，或让用户确认现状。`,
  verifyMatched: (kind, detail) => `核对通过（${kind}）：${detail}`,
  verifyFailed: (kind, detail, rung) => `核对未通过（${kind}）：${detail}。建议下一档：${rung}。`,
  failureLine: (kind, rung) => ` [failureKind=${kind} nextRung=${rung}]`,
  safeStopTriggered: (count) =>
    `连续 ${count} 次写动作没有产生可确认的效果，已触发卡住检测：这一下照常完成了，` +
    `但本轮后续的写动作会被直接拦下（截图 / observe / verify 仍可用）。` +
    `不要重试同一个动作——先用只读工具看清现状，再把卡点告诉用户。`,
  safeStopBlocked: (count) =>
    `写操作已停：卡住检测在连续 ${count} 次无效写动作后触发了 safe stop，要等本轮结束（resume）才能再写。` +
    `现在只能做只读核对（computer_screenshot / computer_verify / sandbox_observe），或者把卡点告诉用户。`,
  safeStopSignatureNote: "签名只含动作与目标（坐标 / 选择器 / ref / name / key / url），不含输入的正文。",
};

const EN: ComputerUseClosureTexts = {
  expectMatched: (kind, detail) => `Expectation matched (${kind}): ${detail}`,
  expectMismatch: (kind, detail, rung) =>
    `Expectation did NOT match (${kind}): ${detail}. Take the ${rung} route next; do not replay the same action unchanged.`,
  verifyUnsupported: (kind, detail, rung) =>
    `This lane cannot check ${kind}: ${detail}. Switch to the ${rung} route, or ask the user to confirm the current state.`,
  verifyMatched: (kind, detail) => `Verified (${kind}): ${detail}`,
  verifyFailed: (kind, detail, rung) =>
    `Verification did NOT match (${kind}): ${detail}. Suggested next route: ${rung}.`,
  failureLine: (kind, rung) => ` [failureKind=${kind} nextRung=${rung}]`,
  safeStopTriggered: (count) =>
    `The last ${count} write actions produced no confirmable effect, so the stuck detector tripped: this action ` +
    `completed normally, but further write actions in this turn are blocked (screenshot / observe / verify still ` +
    `work). Do not retry the same action — use a read-only tool to see the current state, then tell the user where ` +
    `it is stuck.`,
  safeStopBlocked: (count) =>
    `Write actions are stopped: after ${count} ineffective writes in a row the stuck detector tripped. Only a new ` +
    `turn (resume) clears it. Use read-only checks (computer_screenshot / computer_verify / sandbox_observe), or ` +
    `tell the user where it is stuck.`,
  safeStopSignatureNote:
    "The signature holds only the action and its target (coordinates / selector / ref / name / key / url), never typed text.",
};

/** 语言 → 那一份（认不出按英文，与界面缺省一致） */
export function computerUseClosureTexts(language: string | undefined): ComputerUseClosureTexts {
  return language === "zh" ? ZH : EN;
}
