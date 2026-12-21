/**
 * renderer 侧的两道时限：动手前判软的、回执后判硬的，硬超时回滚（含读回确认），
 * 以及屏蔽程序化写入引起的延迟 onChange 的盾。时钟 / 定时器注入，不真等。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DocxEditDeadlines, DocxEditGroup, DocxEditOutcome } from "@shared/docx";
import {
  createAgentChangeShield,
  decideAgentApply,
  expiredEditOutcome,
  hardDeadlinePassed,
  rollbackAgentGroups,
  rollbackFailedEditOutcome,
  rolledBackEditOutcome,
  softDeadlinePassed,
  type AgentChangeTimer,
} from "./docx-edit-deadline.ts";

const deadlines: DocxEditDeadlines = { softDeadline: 10_000, hardDeadline: 60_000 };

const group = (id: string, revisionIds: number[]): DocxEditGroup => ({
  id,
  blockId: "B1",
  revisionIds,
  before: "旧话",
  after: "新话",
  reanchored: false,
});

const applied = (groups: DocxEditGroup[]): DocxEditOutcome => ({
  ok: true,
  path: "paper.docx",
  groups,
  skipped: [],
  note: null,
});

describe("软 / 硬 deadline 判定", () => {
  it("软 deadline：正好到点就算过期（不许再开始写）", () => {
    assert.equal(softDeadlinePassed(deadlines, 9_999), false);
    assert.equal(softDeadlinePassed(deadlines, 10_000), true);
    assert.equal(softDeadlinePassed(deadlines, 15_000), true);
  });

  it("硬 deadline：超过才算过（传给回滚判定）", () => {
    assert.equal(hardDeadlinePassed(deadlines, 60_000), false);
    assert.equal(hardDeadlinePassed(deadlines, 60_001), true);
  });

  it("过期回执：busy + notWritten，文案明确「一个字都没写」", () => {
    const outcome = expiredEditOutcome();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.reason : "", "busy");
    assert.equal(outcome.ok === false ? outcome.notWritten : undefined, true);
    assert.match(outcome.ok === false ? outcome.error : "", /(没有写进文档|没写)/);
  });

  it("回滚回执：busy、不标 notWritten（写过又回滚），文案说清文档没被改动", () => {
    const outcome = rolledBackEditOutcome(2);
    assert.equal(outcome.ok === false ? outcome.reason : "", "busy");
    assert.equal(outcome.ok === false ? outcome.notWritten : undefined, undefined);
    assert.match(outcome.ok === false ? outcome.error : "", /已全部回滚/);
  });
});

describe("decideAgentApply：apply 之后该怎么办", () => {
  it("窗口内的成功：接受，按组记账（driver 会 markDirty）", () => {
    const outcome = applied([group("edit_docx", [7, 8])]);
    const decision = decideAgentApply(outcome, deadlines, 20_000);
    assert.equal(decision.kind, "accept");
    assert.deepEqual(decision.kind === "accept" ? decision.groups : [], [group("edit_docx", [7, 8])]);
    assert.equal(decision.kind === "accept" ? decision.skipped : -1, 0);
  });

  it("越过硬 deadline 的成功：回滚那一组并报 busy，绝不进入接受分支", () => {
    const outcome = applied([group("edit_docx", [7, 8])]);
    const decision = decideAgentApply(outcome, deadlines, 61_000);
    assert.equal(decision.kind, "rollback");
    assert.deepEqual(decision.kind === "rollback" ? decision.groups : [], [group("edit_docx", [7, 8])]);
    assert.equal(decision.kind === "rollback" && decision.outcome.ok === false ? decision.outcome.reason : "", "busy");
  });

  it("失败回执原样上报（不因过了硬 deadline 改写普通失败）", () => {
    const stale: DocxEditOutcome = { ok: false, reason: "stale", error: "对不上了" };
    const decision = decideAgentApply(stale, deadlines, 61_000);
    assert.equal(decision.kind, "report");
    assert.equal(decision.kind === "report" ? decision.outcome : null, stale);
  });
});

describe("rollbackAgentGroups：整组回滚 + 读回确认", () => {
  const present = (ids: number[]): { id: number }[] => ids.map((id) => ({ id }));

  it("每组的 deletion + insertion 两个 revisionId 一起拒；空组不调；读回为空才算成功", () => {
    const calls: number[][] = [];
    const ref = {
      rejectAIEditOperation: (revisionIds: readonly number[]): boolean => {
        calls.push([...revisionIds]);
        return true;
      },
      getTrackedChanges: () => [] as { id: number }[],
    };
    const report = rollbackAgentGroups(ref, [group("a", [7, 8]), group("b", []), group("c", [11])]);
    assert.equal(report.ok, true);
    assert.equal(report.attempted, 2);
    assert.equal(report.rolledBack, 2);
    assert.deepEqual(report.remaining, []);
    assert.deepEqual(calls, [
      [7, 8],
      [11],
    ]);
  });

  it("reject 返回 false：不得宣称全部回滚，报出失败次数", () => {
    let n = 0;
    const ref = {
      rejectAIEditOperation: (): boolean => {
        n += 1;
        return n !== 1;
      },
      getTrackedChanges: () => present([7, 8]),
    };
    const report = rollbackAgentGroups(ref, [group("a", [7, 8]), group("b", [11])]);
    assert.equal(report.ok, false);
    assert.equal(report.attempted, 2);
    assert.equal(report.rolledBack, 1, "读回里 [11] 已消失，只有 [7,8] 还留着");
    assert.equal(report.failedRejects, 1);
    assert.deepEqual(report.remaining, [7, 8]);
    assert.match(report.error ?? "", /返回 false/);
  });

  it("reject 抛错：捕获后报不确定，不把异常漏给调用方", () => {
    const ref = {
      rejectAIEditOperation: (): boolean => {
        throw new Error("engine gone");
      },
      getTrackedChanges: () => present([7]),
    };
    const report = rollbackAgentGroups(ref, [group("a", [7])]);
    assert.equal(report.ok, false);
    assert.equal(report.rolledBack, 0);
    assert.equal(report.failedRejects, 1);
    assert.deepEqual(report.remaining, [7]);
    assert.match(report.error ?? "", /engine gone/);
  });

  it("reject 声称成功但读回仍有 id：以读回为准，判失败", () => {
    const ref = {
      rejectAIEditOperation: (): boolean => true,
      getTrackedChanges: () => present([8]),
    };
    const report = rollbackAgentGroups(ref, [group("a", [7, 8])]);
    assert.equal(report.ok, false);
    assert.equal(report.rolledBack, 0);
    assert.equal(report.failedRejects, 0);
    assert.deepEqual(report.remaining, [8]);
    assert.match(report.error ?? "", /仍能.*读到|回滚后/);
  });

  it("没有读回能力时只能信返回值（如实报告，不冒充读回确认）", () => {
    const ref = { rejectAIEditOperation: (): boolean => true };
    const report = rollbackAgentGroups(ref, [group("a", [7])]);
    assert.equal(report.ok, true);
    assert.equal(report.rolledBack, 1);
    assert.deepEqual(report.remaining, []);
  });

  it("失败回执：状态不确定、不宣称「已全部回滚」，要求先读文档", () => {
    const report = rollbackAgentGroups(
      { rejectAIEditOperation: () => false, getTrackedChanges: () => present([7]) },
      [group("a", [7])],
    );
    const outcome = rollbackFailedEditOutcome(report);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.reason : "", "engine");
    assert.doesNotMatch(outcome.ok === false ? outcome.error : "", /已全部回滚/);
    assert.match(outcome.ok === false ? outcome.error : "", /不确定/);
    assert.match(outcome.ok === false ? outcome.error : "", /读一遍文档/);
  });
});

/** 只跑注入的定时器：用来验证复位定时器 */
function fakeTimer(): { timer: AgentChangeTimer; fire: () => void; pending: () => number } {
  let fn: (() => void) | null = null;
  return {
    timer: {
      setTimeout: (next) => {
        fn = next;
        return 1;
      },
      clearTimeout: () => {
        fn = null;
      },
    },
    fire: () => {
      const run = fn;
      fn = null;
      run?.();
    },
    pending: () => (fn === null ? 0 : 1),
  };
}

describe("createAgentChangeShield：屏蔽延迟的 onChange", () => {
  it("程序化写入后延迟 250ms 才来的回调被吞掉（同步深度早已归零）", () => {
    const fake = fakeTimer();
    const shield = createAgentChangeShield(fake.timer, 1_500);
    shield.expect();
    // 「深度归零」在这里等价于：没有同步上下文可供判断，只能靠盾
    assert.equal(shield.consume(), true, "这一次是程序化写入引起的，不算用户编辑");
    assert.equal(shield.consume(), false, "下一次 onChange 必须如实标脏");
  });

  it("两次程序化写入各吞一次（apply + rollback 不会漏到用户身上）", () => {
    const fake = fakeTimer();
    const shield = createAgentChangeShield(fake.timer, 1_500);
    shield.expect();
    shield.expect();
    assert.equal(shield.consume(), true);
    assert.equal(shield.consume(), true);
    assert.equal(shield.consume(), false);
  });

  it("复位定时器：预期中的通知没来，盾自己放下（不会吞掉很久以后的用户编辑）", () => {
    const fake = fakeTimer();
    const shield = createAgentChangeShield(fake.timer, 1_500);
    shield.expect();
    assert.equal(fake.pending(), 1);
    fake.fire();
    assert.equal(shield.consume(), false);
    assert.equal(fake.pending(), 0);
  });

  it("用户输入信号 disarm：之后的通知一律算用户改动", () => {
    const fake = fakeTimer();
    const shield = createAgentChangeShield(fake.timer, 1_500);
    shield.expect();
    shield.disarm();
    assert.equal(fake.pending(), 0, "disarm 要清掉复位定时器");
    assert.equal(shield.consume(), false);
  });

  it("dispose：卸载时清掉定时器，计数归零", () => {
    const fake = fakeTimer();
    const shield = createAgentChangeShield(fake.timer, 1_500);
    shield.expect();
    shield.dispose();
    assert.equal(fake.pending(), 0);
    assert.equal(shield.consume(), false);
  });
});
