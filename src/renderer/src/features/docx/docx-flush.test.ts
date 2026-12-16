import { deepStrictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import {
  awaitWithin,
  flushAllDocx,
  flushAllDocxForLeave,
  flushDocxAt,
  flushDocxForLeave,
  flushDocxRounds,
  hasPendingDocx,
  registerDocxFlush,
  type DocxFlushOutcome,
  type DocxTimerApi,
} from "./docx-flush.ts";

const ok: DocxFlushOutcome = { ok: true };

describe("docx 切走前的 flush 登记表", () => {
  test("没登记过的路径：直接成功（不是 docx / 已经关掉）", async () => {
    deepStrictEqual(await flushDocxAt("/nowhere/paper.docx"), ok);
    deepStrictEqual(await flushDocxAt(null), ok);
  });

  test("登记后会调到那一个 flush，注销之后不再调", async () => {
    let calls = 0;
    const off = registerDocxFlush("/a/paper.docx", {
      flush: async () => {
        calls += 1;
        return ok;
      },
      pending: () => true,
    });
    await flushDocxAt("/a/paper.docx");
    deepStrictEqual(calls, 1);
    off();
    await flushDocxAt("/a/paper.docx");
    deepStrictEqual(calls, 1);
  });

  test("失败原样传给调用方（取值不吞）", async () => {
    const failing = { ok: false as const, reason: "conflict" as const };
    const off = registerDocxFlush("/b/paper.docx", { flush: async () => failing, pending: () => true });
    deepStrictEqual(await flushDocxAt("/b/paper.docx"), failing);
    off();
  });

  test("同一路径重新登记：旧的注销函数不会把新的摘掉", async () => {
    const first = registerDocxFlush("/c/paper.docx", { flush: async () => ok, pending: () => false });
    let secondCalled = 0;
    const second = registerDocxFlush("/c/paper.docx", {
      flush: async () => {
        secondCalled += 1;
        return ok;
      },
      pending: () => true,
    });
    first();
    await flushDocxAt("/c/paper.docx");
    deepStrictEqual(secondCalled, 1);
    second();
  });

  test("flushAllDocx：按登记顺序逐份 flush，任何一份失败就整次失败", async () => {
    const calls: string[] = [];
    const offA = registerDocxFlush("/d/a.docx", {
      flush: async () => {
        calls.push("a");
        return ok;
      },
      pending: () => true,
    });
    const offB = registerDocxFlush("/d/b.docx", {
      flush: async () => {
        calls.push("b");
        return { ok: false, reason: "blocked" };
      },
      pending: () => true,
    });
    const offC = registerDocxFlush("/d/c.docx", {
      flush: async () => {
        calls.push("c");
        return ok;
      },
      pending: () => false,
    });
    deepStrictEqual(await flushAllDocx(), { ok: false, reason: "blocked" });
    deepStrictEqual(calls, ["a", "b"]);
    offA();
    offB();
    offC();
    deepStrictEqual(await flushAllDocx(), ok);
  });

  test("ForLeave：没有待存改动就不调用 flush（不把一次点击变成异步等待）", async () => {
    let calls = 0;
    const off = registerDocxFlush("/f/idle.docx", {
      flush: async () => {
        calls += 1;
        return ok;
      },
      pending: () => false,
    });
    deepStrictEqual(await flushDocxForLeave("/f/idle.docx"), ok);
    deepStrictEqual(calls, 0);
    deepStrictEqual(await flushAllDocxForLeave(), ok);
    deepStrictEqual(calls, 0);
    off();
  });

  test("ForLeave：有待存改动才真的 flush，并把 cause 传成 leave", async () => {
    const causes: string[] = [];
    const off = registerDocxFlush("/g/dirty.docx", {
      flush: async (cause) => {
        causes.push(cause);
        return { ok: false, reason: "failed" };
      },
      pending: () => true,
    });
    deepStrictEqual(await flushDocxForLeave("/g/dirty.docx"), { ok: false, reason: "failed" });
    deepStrictEqual(causes, ["leave"]);
    off();
  });

  test("hasPendingDocx 是同步的：任一份待存就是 true", () => {
    const before = hasPendingDocx();
    const off = registerDocxFlush("/e/paper.docx", { flush: async () => ok, pending: () => true });
    deepStrictEqual(hasPendingDocx(), true);
    off();
    deepStrictEqual(hasPendingDocx(), before);
  });
});


/** 与调度器测试同形的假计时器：由测试决定超时那一刻什么时候到 */
class FakeTimers implements DocxTimerApi {
  private readonly timers = new Map<number, { fn: () => void; delay: number }>();
  private nextId = 0;
  setTimeout(fn: () => void, ms: number): number {
    this.nextId += 1;
    this.timers.set(this.nextId, { fn, delay: ms });
    return this.nextId;
  }
  clearTimeout(id: number): void {
    this.timers.delete(id);
  }
  pending(): number[] {
    return [...this.timers.values()].map((entry) => entry.delay);
  }
  fireAll(): void {
    const due = [...this.timers.entries()];
    this.timers.clear();
    for (const [, entry] of due) entry.fn();
  }
}

describe("awaitWithin：离场 flush 的总时限", () => {
  test("在时限内结算：拿真结果，计时器清掉", async () => {
    const timers = new FakeTimers();
    const raced = await awaitWithin<DocxFlushOutcome>(Promise.resolve(ok), 10_000, { ok: false, reason: "failed" }, timers);
    deepStrictEqual(raced, { value: ok, timedOut: false });
    deepStrictEqual(timers.pending(), []);
  });

  test("到点没结算：返回 fallback 并标 timedOut", async () => {
    const timers = new FakeTimers();
    const release: { current: ((outcome: DocxFlushOutcome) => void) | null } = { current: null };
    const work = new Promise<DocxFlushOutcome>((resolve) => {
      release.current = resolve;
    });
    const racing = awaitWithin(work, 10_000, { ok: false, reason: "failed" }, timers);
    deepStrictEqual(timers.pending(), [10_000]);
    timers.fireAll();
    deepStrictEqual(await racing, { value: { ok: false, reason: "failed" }, timedOut: true });
    // 迟到回执（无论成功还是失败）由调用方处理，这里只保证不会二次结算 / 未处理拒绝
    release.current?.(ok);
    await Promise.resolve();
  });

  test("work 拒绝也不会把等待者挂住", async () => {
    const timers = new FakeTimers();
    const raced = await awaitWithin<DocxFlushOutcome>(Promise.reject(new Error("boom")), 10_000, { ok: false, reason: "failed" }, timers);
    deepStrictEqual(raced, { value: { ok: false, reason: "failed" }, timedOut: false });
  });
});

describe("flushDocxRounds：保存期间又改了最多再排三轮", () => {
  test("一次写盘后已经干净：只跑一轮", async () => {
    let calls = 0;
    const outcome = await flushDocxRounds(
      async () => {
        calls += 1;
        return ok;
      },
      () => false,
    );
    deepStrictEqual(outcome, ok);
    deepStrictEqual(calls, 1);
  });

  test("一直不干净：三轮后按失败交回（交给调用方别切走）", async () => {
    let calls = 0;
    const outcome = await flushDocxRounds(
      async () => {
        calls += 1;
        return ok;
      },
      () => true,
    );
    deepStrictEqual(outcome, { ok: false, reason: "failed" });
    deepStrictEqual(calls, 3);
  });

  test("失败 / 冲突原样交回，不再多排", async () => {
    let calls = 0;
    const outcome = await flushDocxRounds(
      async () => {
        calls += 1;
        return { ok: false, reason: "conflict" };
      },
      () => true,
    );
    deepStrictEqual(outcome, { ok: false, reason: "conflict" });
    deepStrictEqual(calls, 1);
  });
});
