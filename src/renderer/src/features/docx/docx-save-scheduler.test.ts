import { deepStrictEqual, equal } from "node:assert/strict";
import { describe, test } from "node:test";
import { createDocxSaveScheduler, docxRetryDelay, type DocxSaveTimerApi } from "./docx-save-scheduler.ts";
import type { DocxFlushOutcome } from "./docx-flush.ts";

/**
 * 假计时器：记下每次安排（毫秒），由测试决定什么时候触发。
 * 不用 node:test 的 mock timers，因为这里要断言「同一时刻只安排了一个」与触发顺序。
 */
class FakeTimers implements DocxSaveTimerApi {
  private readonly timers = new Map<number, { fn: () => void; delay: number }>();
  private nextId = 0;
  readonly fired: number[] = [];

  setTimeout(fn: () => void, ms: number): number {
    this.nextId += 1;
    this.timers.set(this.nextId, { fn, delay: ms });
    return this.nextId;
  }

  clearTimeout(id: number): void {
    this.timers.delete(id);
  }

  /** 还没触发的计时器（毫秒），按安排顺序 */
  pending(): number[] {
    return [...this.timers.values()].map((entry) => entry.delay);
  }

  fireAll(): void {
    // 先取快照再触发：回调里新排的计时器要留到下一轮
    const due = [...this.timers.entries()];
    this.timers.clear();
    for (const [, entry] of due) {
      this.fired.push(entry.delay);
      entry.fn();
    }
  }
}

/** 让 run 的 async 收尾与调度器的 settle 跑完 */
async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

/** 手动结算的 run：每次调用挂起，测试决定它什么时候成功 / 失败 */
function deferredRun() {
  const settle: Array<(outcome: DocxFlushOutcome) => void> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const run = (): Promise<DocxFlushOutcome> => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise<DocxFlushOutcome>((resolve) => {
      settle.push((outcome) => {
        inFlight -= 1;
        resolve(outcome);
      });
    });
  };
  return { run, settle, maxInFlight: () => maxInFlight };
}

const ok: DocxFlushOutcome = { ok: true };
const failed: DocxFlushOutcome = { ok: false, reason: "failed" };

describe("docx 保存调度器", () => {
  test("停手 debounce 才保存；保存期间连续编辑只留一个尾随，且尾随也等停手", async () => {
    const timers = new FakeTimers();
    const work = deferredRun();
    const scheduler = createDocxSaveScheduler({ run: work.run, timer: timers, debounceMs: 1500 });

    scheduler.markDirty();
    deepStrictEqual(timers.pending(), [1500]);
    equal(work.settle.length, 0);
    timers.fireAll();
    equal(work.settle.length, 1);

    // 保存在跑：连打三次也只有一个尾随，没有再排计时器
    scheduler.markDirty();
    scheduler.markDirty();
    scheduler.markDirty();
    deepStrictEqual(timers.pending(), []);
    equal(work.settle.length, 1);

    work.settle[0]?.(ok);
    await settleMicrotasks();
    // 尾随按 debounce 排（不是保存一结束就立刻整份再存一次）
    deepStrictEqual(timers.pending(), [1500]);
    equal(work.settle.length, 1);

    timers.fireAll();
    equal(work.settle.length, 2);
    work.settle[1]?.(ok);
    await settleMicrotasks();
    deepStrictEqual(timers.pending(), []);
    // 同一时刻最多一次序列化 / 写盘
    equal(work.maxInFlight(), 1);
  });

  test("Ctrl+S / 切走在保存期间到达：尾随升级为立刻执行，多个请求共享同一次", async () => {
    const timers = new FakeTimers();
    const work = deferredRun();
    const scheduler = createDocxSaveScheduler({ run: work.run, timer: timers, debounceMs: 1500 });

    scheduler.markDirty();
    timers.fireAll();
    const first = scheduler.requestSave();
    const second = scheduler.requestSave();
    equal(work.settle.length, 1);
    deepStrictEqual(timers.pending(), []);

    work.settle[0]?.(ok);
    await settleMicrotasks();
    // 立刻执行，不等 1.5 s
    equal(work.settle.length, 2);
    deepStrictEqual(timers.pending(), []);
    work.settle[1]?.(ok);
    await settleMicrotasks();

    deepStrictEqual(await first, ok);
    deepStrictEqual(await second, ok);
    equal(work.settle.length, 2);
    equal(work.maxInFlight(), 1);
  });

  test("空闲时的 requestSave 立刻开跑，不排定时器", async () => {
    const timers = new FakeTimers();
    const work = deferredRun();
    const scheduler = createDocxSaveScheduler({ run: work.run, timer: timers, debounceMs: 1500 });

    const pending = scheduler.requestSave();
    equal(work.settle.length, 1);
    deepStrictEqual(timers.pending(), []);
    work.settle[0]?.(ok);
    deepStrictEqual(await pending, ok);
  });

  test("写盘失败按 1/2/4/8/8 秒退避，5 次后停；成功一次归零", async () => {
    const timers = new FakeTimers();
    const work = deferredRun();
    const scheduler = createDocxSaveScheduler({ run: work.run, timer: timers, debounceMs: 1500 });

    scheduler.markDirty();
    timers.fireAll();
    equal(work.settle.length, 1);

    const waits: number[] = [];
    for (let retry = 0; retry < 5; retry += 1) {
      work.settle[retry]?.(failed);
      await settleMicrotasks();
      waits.push(timers.pending()[0] ?? -1);
      timers.fireAll();
      // 触发的是第 retry+2 次尝试
      equal(work.settle.length, retry + 2);
    }
    deepStrictEqual(waits, [1000, 2000, 4000, 8000, 8000]);

    // 第 5 次重试也失败：预算用完，不再排
    work.settle[5]?.(failed);
    await settleMicrotasks();
    deepStrictEqual(timers.pending(), []);
    equal(work.settle.length, 6);
    equal(work.maxInFlight(), 1);

    // 失败状态下新改动守退避（8 s），不退回 1.5 s 猛刷
    scheduler.markDirty();
    deepStrictEqual(timers.pending(), [8000]);
    timers.fireAll();
    work.settle[6]?.(ok);
    await settleMicrotasks();
    // 成功之后回到正常 debounce
    scheduler.markDirty();
    deepStrictEqual(timers.pending(), [1500]);
  });

  test("闸门 / 冲突失败不自动重试（等用户明确处理）", async () => {
    const timers = new FakeTimers();
    const work = deferredRun();
    const scheduler = createDocxSaveScheduler({ run: work.run, timer: timers, debounceMs: 1500 });

    scheduler.markDirty();
    timers.fireAll();
    work.settle[0]?.({ ok: false, reason: "blocked" });
    await settleMicrotasks();
    deepStrictEqual(timers.pending(), []);

    scheduler.markDirty();
    timers.fireAll();
    work.settle[1]?.({ ok: false, reason: "conflict" });
    await settleMicrotasks();
    deepStrictEqual(timers.pending(), []);
  });

  test("失败时保存期间攒下的请求由重试那次结算，不会一直挂着", async () => {
    const timers = new FakeTimers();
    const work = deferredRun();
    const scheduler = createDocxSaveScheduler({ run: work.run, timer: timers, debounceMs: 1500 });

    scheduler.markDirty();
    timers.fireAll();
    const pending = scheduler.requestSave();
    work.settle[0]?.(failed);
    await settleMicrotasks();
    deepStrictEqual(timers.pending(), [1000]);

    timers.fireAll();
    work.settle[1]?.(ok);
    deepStrictEqual(await pending, ok);
  });

  test("预算用完且没有下一轮：挂着的请求按失败收场", async () => {
    const timers = new FakeTimers();
    const work = deferredRun();
    const scheduler = createDocxSaveScheduler({ run: work.run, timer: timers, debounceMs: 10, retryLimit: 0 });

    scheduler.markDirty();
    timers.fireAll();
    const pending = scheduler.requestSave();
    work.settle[0]?.({ ok: false, reason: "blocked" });
    deepStrictEqual(await pending, { ok: false, reason: "blocked" });
  });

  test("dispose 清掉计时器，挂着的请求按失败收场", async () => {
    const timers = new FakeTimers();
    const work = deferredRun();
    const scheduler = createDocxSaveScheduler({ run: work.run, timer: timers, debounceMs: 1500 });

    scheduler.markDirty();
    scheduler.dispose();
    deepStrictEqual(timers.pending(), []);
    timers.fireAll();
    equal(work.settle.length, 0);
    deepStrictEqual(await scheduler.requestSave(), failed);
  });
});

describe("退避参数", () => {
  test("逐次翻倍、封顶 8 秒、从 1 起算", () => {
    deepStrictEqual(
      [1, 2, 3, 4, 5, 6].map((attempt) => docxRetryDelay(attempt)),
      [1000, 2000, 4000, 8000, 8000, 8000],
    );
    equal(docxRetryDelay(0), 1000);
  });
});
