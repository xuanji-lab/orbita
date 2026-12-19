/**
 * 开轮胶水（main/computer-use/turn-gate.ts）：验四条真实事故的形状。
 *
 *  1. 开轮挂号 → 弃轮：cancel 之后消费挂号，新轮第一条命令放行；
 *  2. 旧轮在飞命令仍因轮次代号不匹配作废（resume 只清标记，不动代号）；
 *  3. 纯 abort（不挂号）只 cancel、不 resume，直到 idle / 下一轮；
 *  4. 会话删除把挂号清掉，同一个 id 以后不会带着旧挂号复活。
 *
 * 用真实 lease + 真实 dispatcher，只把 runPixels 换成可闸住的桩；假时钟避免真等。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createComputerUseDispatcher } from "./dispatch.ts";
import { createComputerUseLease, type LeaseClock } from "./lease.ts";
import { createComputerUseTurnGate } from "./turn-gate.ts";
import type { ComputerUseToolOutcome, ComputerUseToolRequest } from "../../shared/computer-use.ts";
import { computerUseFailureMessage } from "../../agent/computer-use-receipt.ts";
import { setComputerUseUiLanguage } from "./ui-language.ts";

setComputerUseUiLanguage("zh");

/** 假时钟（同 dispatch.test.ts：手动推进定时器） */
function fakeClock(): LeaseClock & { advance(ms: number): void } {
  let current = 1_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    now: () => current,
    setTimeout(callback, ms): () => void {
      const id = nextId++;
      timers.set(id, { at: current + ms, callback });
      return () => timers.delete(id);
    },
    advance(ms: number): void {
      const target = current + ms;
      for (;;) {
        let dueId: number | null = null;
        let dueAt = Number.POSITIVE_INFINITY;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < dueAt) {
            dueId = id;
            dueAt = timer.at;
          }
        }
        if (dueId === null) break;
        const timer = timers.get(dueId);
        timers.delete(dueId);
        if (timer === undefined) continue;
        current = timer.at;
        timer.callback();
      }
      current = target;
    },
  };
}

const CLICK: ComputerUseToolRequest = { action: "click", x: 1, y: 2 } as ComputerUseToolRequest;

/** 让 dispatch 内部的 await（titleOf / acquire）跑完 */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup() {
  const clock = fakeClock();
  const lease = createComputerUseLease({ clock });
  const started: string[] = [];
  /** 在飞命令的闸门：runPixels 进来后挂在这里，测试决定何时放行 */
  const gates: Array<() => void> = [];
  const dispatcher = createComputerUseDispatcher({
    lease,
    titleOf: async (sessionId) => `会话${sessionId}`,
    runPixels: async (sessionId): Promise<ComputerUseToolOutcome> => {
      started.push(sessionId);
      await new Promise<void>((resolve) => gates.push(resolve));
      return { ok: true, receipt: { code: "typed", params: { chars: 1 } } };
    },
    runBrowser: async (): Promise<ComputerUseToolOutcome> => ({ ok: true, receipt: { code: "typed", params: { chars: 0 } } }),
  });
  const gate = createComputerUseTurnGate({
    cancel: (sessionId) => dispatcher.cancel(sessionId),
    resume: (sessionId) => dispatcher.resume(sessionId),
  });
  const releaseAll = (): void => {
    for (const resolve of gates.splice(0)) resolve();
  };
  return { dispatcher, gate, started, releaseAll };
}

const cancelledError = (outcome: ComputerUseToolOutcome): string =>
  outcome.ok ? "" : computerUseFailureMessage(outcome, "zh");

describe("开轮胶水 · 挂号与弃轮的顺序", () => {
  test("开轮挂号 → 弃轮：先 cancel 再消费挂号，新轮第一条命令放行", async () => {
    const { dispatcher, gate, started, releaseAll } = setup();

    // 旧轮在飞一条命令
    const oldFlight = dispatcher.dispatch("A", CLICK);
    await flush();
    assert.deepEqual(started, ["A"], "旧轮命令应该已经下发");

    // 新轮开轮：登记发起者并挂号；随后弃掉旧轮（cancel 之后消费挂号）
    gate.setTurnOrigin("A", "user");
    gate.onTurnAbandoned("A");

    // 旧命令回来：结果作废
    releaseAll();
    const old = await oldFlight;
    assert.equal(old.ok, false);
    assert.match(cancelledError(old), /已被取消/);

    // 新轮第一条命令放行（没有被取消标记封死）
    const nextFlight = dispatcher.dispatch("A", CLICK);
    await flush();
    assert.deepEqual(started, ["A", "A"], "新轮第一条命令应该下发");
    releaseAll();
    const next = await nextFlight;
    assert.equal(next.ok, true);
  });

  test("旧轮在飞命令因轮次代号不匹配作废——resume 之后仍然作废", async () => {
    const { dispatcher, gate, started, releaseAll } = setup();

    const oldFlight = dispatcher.dispatch("A", CLICK);
    await flush();
    assert.equal(started.length, 1);

    gate.setTurnOrigin("A", "user");
    gate.onTurnAbandoned("A"); // cancel（代号 +1）→ resume（只清标记）

    // 先让新轮跑一条并成功，证明会话已解封；再把旧轮放行
    const newFlight = dispatcher.dispatch("A", CLICK);
    await flush();
    releaseAll();
    const [fresh, stale] = await Promise.all([newFlight, oldFlight]);
    assert.equal(fresh.ok, true, "新轮命令应成功");
    assert.equal(stale.ok, false, "旧轮在飞命令的代号对不上，结果必须作废");
    assert.match(cancelledError(stale), /已被取消/);
  });

  test("纯 abort（不挂号）只 cancel 不解封，保持取消直到 idle", async () => {
    const { dispatcher, gate, started, releaseAll } = setup();

    // 在飞一条，然后像点「停止」那样弃轮——但没有开轮挂号
    const flight = dispatcher.dispatch("A", CLICK);
    await flush();
    assert.equal(started.length, 1);
    gate.onTurnAbandoned("A");
    releaseAll();
    const aborted = await flight;
    assert.equal(aborted.ok, false);

    // 下一次到达的命令仍被挡：只 cancel、没有 resume
    const blocked = await dispatcher.dispatch("A", CLICK);
    assert.equal(blocked.ok, false);
    assert.match(cancelledError(blocked), /已被取消/);
    assert.equal(started.length, 1, "被挡的命令不能下发");

    // idle 才是真正结束：解封
    gate.onTurnIdle("A");
    const afterIdle = dispatcher.dispatch("A", CLICK);
    await flush();
    assert.equal(started.length, 2, "idle 之后的第一条命令应放行");
    releaseAll();
    assert.equal((await afterIdle).ok, true);
  });

  test("会话删除清掉挂号与发起者，同一个 id 不会带着旧挂号复活", async () => {
    const { dispatcher, gate, started, releaseAll } = setup();

    gate.setTurnOrigin("A", "automation");
    assert.equal(gate.originOf("A"), "automation");
    gate.forget("A"); // 会话被删：挂号和发起者一起清
    assert.equal(gate.originOf("A"), "user", "发起者缺席按 user 算");

    // 删除之后的弃轮不能因为「之前挂过号」而 resume
    gate.onTurnAbandoned("A");
    const blocked = await dispatcher.dispatch("A", CLICK);
    assert.equal(blocked.ok, false);
    assert.equal(started.length, 0, "删除后的旧挂号不能解封");
    releaseAll();
  });
});
