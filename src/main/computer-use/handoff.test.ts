/**
 * 交接等待（P0-2）的单测：回答 / 取消 / 超时 / 陈旧 id。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ComputerUseHandoffWaiter } from "./handoff.ts";

describe("ComputerUseHandoffWaiter", () => {
  test("用户点完成：decision=done，source=answered", async () => {
    const waiter = new ComputerUseHandoffWaiter();
    const pending = waiter.ask("s1", "h1", "sign in");
    assert.equal(waiter.size(), 1);
    assert.equal(waiter.answer("h1", "done"), true);
    const outcome = await pending;
    assert.equal(outcome.decision, "done");
    assert.equal(outcome.source, "answered");
    assert.ok(outcome.waitedMs >= 0 && outcome.waitedMs < 1_000);
    assert.equal(waiter.size(), 0);
  });

  test("用户取消：decision=cancelled", async () => {
    const waiter = new ComputerUseHandoffWaiter();
    const pending = waiter.ask("s1", "h1", "captcha");
    assert.equal(waiter.answer("h1", "cancelled"), true);
    const outcome = await pending;
    assert.equal(outcome.decision, "cancelled");
    assert.equal(outcome.source, "answered");
  });

  test("停轮取消会话：按 cancelled 结，不写着 answered", async () => {
    const waiter = new ComputerUseHandoffWaiter();
    const pending = waiter.ask("s1", "h1", "x");
    waiter.cancelSession("s1");
    const outcome = await pending;
    assert.equal(outcome.decision, "cancelled");
    assert.equal(outcome.source, "cancelled");
  });

  test("超时：cancelled + source=timeout", async () => {
    const waiter = new ComputerUseHandoffWaiter({ timeoutMs: 10 });
    const pending = waiter.ask("s1", "h1", "x");
    const outcome = await pending;
    assert.equal(outcome.decision, "cancelled");
    assert.equal(outcome.source, "timeout");
  });

  test("陈旧 / 坏回答：false，不结掉挂起的那张", async () => {
    const waiter = new ComputerUseHandoffWaiter();
    const pending = waiter.ask("s1", "h1", "x");
    assert.equal(waiter.answer("nope", "done"), false);
    assert.equal(waiter.answer("h1", "maybe" as never), false);
    assert.equal(waiter.size(), 1);
    waiter.cancelAll();
    assert.equal((await pending).decision, "cancelled");
  });

  test("广播：ask 发 pending，回答 / 取消 / 超时发对应 state（带同一个 id）", async () => {
    const asks: unknown[] = [];
    const states: unknown[] = [];
    const waiter = new ComputerUseHandoffWaiter({
      timeoutMs: 10,
      onAsk: (event) => asks.push(event),
      onState: (event) => states.push(event),
    });
    const pending = waiter.ask("s1", "h1", "sign in");
    assert.deepEqual(asks[0], {
      type: "computerUseHandoffAsk",
      sessionId: "s1",
      handoffId: "h1",
      reason: "sign in",
      askedAt: (asks[0] as { askedAt: number }).askedAt,
    });
    waiter.answer("h1", "done");
    await pending;
    assert.equal((states[0] as { type: string }).type, "computerUseHandoffState");
    assert.equal((states[0] as { decision: string }).decision, "done");
    assert.equal((states[0] as { source: string }).source, "answered");

    const timed = waiter.ask("s1", "h2", "captcha");
    const outcome = await timed;
    assert.equal(outcome.source, "timeout");
    assert.equal((states[1] as { handoffId: string }).handoffId, "h2");
    assert.equal((states[1] as { decision: string }).decision, "cancelled");
    assert.equal((states[1] as { source: string }).source, "timeout");
  });

  test("广播的 id 只会是这一张卡：陈旧 id 不会把新卡说成结掉", async () => {
    const states: Array<{ handoffId: string; source: string }> = [];
    const waiter = new ComputerUseHandoffWaiter({ onState: (event) => states.push(event) });
    const first = waiter.ask("s1", "old", "x");
    waiter.answer("old", "cancelled");
    await first;
    const second = waiter.ask("s1", "new", "y");
    assert.equal(waiter.answer("old", "done"), false);
    assert.deepEqual(states.map((event) => event.handoffId), ["old"]);
    waiter.answer("new", "done");
    await second;
    assert.deepEqual(states.map((event) => event.handoffId), ["old", "new"]);
  });

  test("同一个 handoffId 重复 ask：同一张卡", async () => {
    const waiter = new ComputerUseHandoffWaiter();
    const first = waiter.ask("s1", "h1", "x");
    const second = waiter.ask("s1", "h1", "x");
    assert.equal(waiter.size(), 1);
    waiter.answer("h1", "done");
    assert.deepEqual(await first, await second);
  });
});
