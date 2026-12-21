import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HANDOFF_CHECK_MS } from "./service.ts";
import { HandoffWatcher } from "./watcher.ts";

/** 假定时器：排上的都记下，测试手动触发 */
function rig(results: boolean[]) {
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const calls: boolean[] = [];
  const service = {
    checkAll: (force: boolean): Promise<boolean> => {
      calls.push(force);
      return Promise.resolve(results.shift() ?? false);
    },
  };
  const watcher = new HandoffWatcher(service, {
    set: (run, ms) => {
      const timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clear: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  });
  const live = () => timers.filter((timer) => !timer.cleared);
  return { watcher, calls, live };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("HandoffWatcher", () => {
  it("启动问一次（force）；还有在跑的就一分钟后再问，没有就停", async () => {
    const { watcher, calls, live } = rig([true, false]);
    watcher.kick(true);
    await settle();
    assert.deepEqual(calls, [true]);
    assert.equal(live().length, 1);
    assert.equal(live()[0]?.ms, HANDOFF_CHECK_MS);
    const next = live()[0];
    next?.run();
    await settle();
    assert.deepEqual(calls, [true, false]);
    assert.equal(live().filter((timer) => timer !== next).length, 0);
  });

  it("ensure：没在排就排上一分钟后；已经排着不重复排", async () => {
    const { watcher, live } = rig([]);
    watcher.ensure();
    watcher.ensure();
    assert.equal(live().length, 1);
    assert.equal(live()[0]?.ms, HANDOFF_CHECK_MS);
  });

  it("唤醒时 kick 立刻问、取消原来排着的；stop 之后什么都不做", async () => {
    const { watcher, calls, live } = rig([true, true]);
    watcher.ensure();
    const pending = live()[0];
    watcher.kick(true);
    assert.equal(pending !== undefined && live().includes(pending), false);
    await settle();
    assert.deepEqual(calls, [true]);
    watcher.stop();
    assert.equal(live().length, 0);
    watcher.kick(true);
    watcher.ensure();
    await settle();
    assert.deepEqual(calls, [true]);
  });

  it("这一轮出错不让看守停摆：照有在跑的排下一轮", async () => {
    const timers: number[] = [];
    const watcher = new HandoffWatcher(
      { checkAll: () => Promise.reject(new Error("boom")) },
      { set: (_run, ms) => timers.push(ms), clear: () => undefined },
    );
    const original = console.error;
    console.error = () => undefined;
    try {
      watcher.kick(false);
      await settle();
      await settle();
    } finally {
      console.error = original;
    }
    assert.deepEqual(timers, [HANDOFF_CHECK_MS]);
  });
});
