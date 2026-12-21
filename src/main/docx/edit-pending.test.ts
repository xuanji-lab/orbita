/**
 * 时限状态机：软 deadline 不结束等待、宽限期内的成功带 late、硬 deadline 只由 renderer
 * 决定是否保留写入、主进程等到 hardDeadline + 最终宽限才回 busy。
 *
 * 重点是 2026-12-14 验收复现的 P0：renderer 在 hardDeadline-1ms 决定保留，回执在
 * hardDeadline+1ms 到达——必须按迟到成功结算，而不是丢弃。
 *
 * 时钟与定时器都是假的：真实时间是 10 s / 60 s / 90 s 三段，测试不能真等。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DocxEditDeadlines, DocxEditOutcome } from "../../shared/docx.ts";
import { createPendingDocxEdit, type DocxEditClock } from "./edit-pending.ts";

const deadlines: DocxEditDeadlines = { softDeadline: 10_000, hardDeadline: 60_000 };
/** 测试固定 30 s 最终宽限，与生产默认一致 */
const GRACE = 30_000;

interface FakeTimers {
  clock: DocxEditClock;
  /** 推进时间并按时刻依次触发到期定时器 */
  advance: (ms: number) => void;
  /** 只改时钟、不触发定时器（模拟事件循环落后于时钟） */
  jumpTo: (time: number) => void;
  pending: () => number;
}

function fakeClock(start = 0): FakeTimers {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    clock: {
      now: () => now,
      setTimeout: (fn, ms) => {
        seq += 1;
        timers.set(seq, { at: now + ms, run: fn });
        return seq;
      },
      clearTimeout: (handle) => {
        if (typeof handle === "number") timers.delete(handle);
      },
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next: { id: number; at: number; run: () => void } | null = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (next === null || timer.at < next.at) next = { id, at: timer.at, run: timer.run };
        }
        if (next === null) break;
        timers.delete(next.id);
        now = next.at;
        next.run();
      }
      now = target;
    },
    jumpTo(time) {
      now = time;
    },
    pending: () => timers.size,
  };
}

/** 最终超时那一条（文案在 ipc.ts；状态机只负责何时结） */
const hardTimeout: DocxEditOutcome = { ok: false, reason: "busy", error: "hard deadline" };

const success = (path = "paper.docx"): DocxEditOutcome => ({
  ok: true,
  path,
  groups: [],
  skipped: [],
  note: null,
});

describe("createPendingDocxEdit：软 deadline 只标迟到", () => {
  it("窗口内的成功回执原样结算，不带 late", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.advance(1_000);
    assert.equal(pending.reply(success(), 1_000), "settled");
    assert.equal(settled.length, 1);
    const first = settled[0];
    assert.equal(first?.ok, true);
    assert.equal(first?.ok === true ? first.late : undefined, undefined);
    assert.equal(fake.pending(), 0, "结算后两个定时器都要清掉");
  });

  it("软 deadline 到点只标记，不结算、不结束等待", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.advance(10_000);
    assert.equal(settled.length, 0, "软超时不能结算（要继续等宽限）");
    // 宽限期内回来的成功回执证明它当时还在等
    assert.equal(pending.reply(success(), 10_000), "late");
    assert.equal(settled.length, 1);
  });

  it("宽限期内的成功回执：如实结算并带 late:true，只结算一次", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.advance(15_000);
    assert.equal(pending.reply(success(), 15_000), "late");
    assert.equal(settled.length, 1);
    const first = settled[0];
    assert.equal(first?.ok === true ? first.late : undefined, true);
    // 重复回执不能二次结算（否则模型会收到两个结论）
    assert.equal(pending.reply(success(), 15_000), "dropped");
    assert.equal(settled.length, 1);
  });

  it("软 deadline 之后的失败回执：如实结算，不硬塞 late", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.advance(12_000);
    const stale: DocxEditOutcome = { ok: false, reason: "stale", error: "对不上了" };
    assert.equal(pending.reply(stale, 12_000), "settled");
    assert.deepEqual(settled, [stale]);
  });
});

describe("createPendingDocxEdit：硬 deadline 与最终宽限", () => {
  it("硬 deadline 本身不结算：主进程继续等最终宽限", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.advance(60_001);
    assert.equal(settled.length, 0, "硬 deadline 之后、最终宽限之前不能回 busy");
  });

  it("59999ms 决定保留、60001ms 到达：按迟到成功结算，只结算一次（验收 P0）", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    // 时钟已越过硬 deadline 2 ms，但 renderer 的决定发生在 hardDeadline-1ms
    fake.advance(60_001);
    assert.equal(pending.reply(success(), 59_999), "late");
    assert.equal(settled.length, 1, "迟到成功必须在最终宽限内如实结算");
    const first = settled[0];
    assert.equal(first?.ok, true, "不能因为到达晚就回 busy");
    assert.equal(first?.ok === true ? first.late : undefined, true, "超过软 deadline 的回执要标 late");
    // 同一请求的第二份回执不能再结算
    assert.equal(pending.reply(success(), 59_999), "dropped");
    assert.equal(settled.length, 1);
    assert.equal(fake.pending(), 0);
  });

  it("决定本身就越过硬 deadline 的成功回执：不采信，按硬超时结算", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.advance(60_001);
    assert.equal(pending.reply(success(), 60_001), "dropped");
    assert.equal(settled.length, 1);
    const first = settled[0];
    assert.equal(first?.ok === false ? first.reason : "", "busy");
    // 再来的回执不结算（丢弃比结算两次安全）
    assert.equal(pending.reply(success(), 60_001), "dropped");
    assert.equal(settled.length, 1);
  });

  it("硬 deadline 之后的「已回滚」失败回执：如实结算（比通用超时更确切）", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.advance(60_200);
    const rolledBack: DocxEditOutcome = { ok: false, reason: "busy", error: "已全部回滚" };
    assert.equal(pending.reply(rolledBack, 60_200), "settled");
    assert.deepEqual(settled, [rolledBack]);
  });

  it("最终宽限到点仍无回执：结算 busy，之后的回执丢弃", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.advance(90_000 - 1);
    assert.equal(settled.length, 0, "还没到最终宽限，不该结算");
    fake.advance(1);
    const first = settled[0];
    assert.ok(first !== undefined, "最终宽限到点必须结算一次");
    assert.equal(first.ok, false);
    assert.equal(first.ok === false ? first.reason : "", "busy");

    assert.equal(pending.reply(success(), 59_999), "dropped", "最终宽限之后的回执一律丢弃");
    assert.equal(settled.length, 1);
    assert.equal(fake.pending(), 0);
  });

  it("已知越过最终宽限（定时器还没跑）的回执：丢弃，按 busy 结，不能报成功", () => {
    const fake = fakeClock();
    const settled: DocxEditOutcome[] = [];
    const pending = createPendingDocxEdit(fake.clock, deadlines, (outcome) => settled.push(outcome), hardTimeout, GRACE);

    fake.jumpTo(90_001);
    assert.equal(pending.reply(success(), 59_999), "dropped");
    const first = settled[0];
    assert.ok(first !== undefined, "丢弃回执时仍要按最终超时结算一次");
    assert.equal(first.ok, false);
    assert.equal(first.ok === false ? first.reason : "", "busy");
    assert.equal(fake.pending(), 0, "丢弃之后不能还留着定时器");
  });
});

describe("结算来源：ipc 据此发 ack 还是 cancel", () => {
  it("窗口内的回执 → source=reply（要发 ack）", () => {
    const fake = fakeClock();
    const sources: ("reply" | "timeout")[] = [];
    const pending = createPendingDocxEdit(
      fake.clock,
      deadlines,
      (_outcome, source) => sources.push(source),
      hardTimeout,
      GRACE,
    );
    fake.advance(1_000);
    assert.equal(pending.reply(success(), 1_000), "settled");
    assert.deepEqual(sources, ["reply"]);
  });

  it("最终宽限到点仍无回执 → source=timeout（要发 cancel，不发 ack）", () => {
    const fake = fakeClock();
    const sources: ("reply" | "timeout")[] = [];
    createPendingDocxEdit(
      fake.clock,
      deadlines,
      (_outcome, source) => sources.push(source),
      hardTimeout,
      GRACE,
    );
    fake.advance(90_000);
    assert.deepEqual(sources, ["timeout"]);
  });

  it("决定越线、被按超时结算 → source=reply（renderer 还活着，要回 ack accepted=false 让它回滚）", () => {
    const fake = fakeClock();
    const sources: ("reply" | "timeout")[] = [];
    const pending = createPendingDocxEdit(
      fake.clock,
      deadlines,
      (_outcome, source) => sources.push(source),
      hardTimeout,
      GRACE,
    );
    fake.advance(60_001);
    assert.equal(pending.reply(success(), 60_001), "dropped");
    assert.deepEqual(sources, ["reply"], "不是 cancel：renderer 亲自回执的，要走 ack 拒绝");
  });
});
