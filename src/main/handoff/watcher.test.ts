import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HANDOFF_CHECK_MS } from "./service.ts";
import { HandoffWatcher } from "./watcher.ts";
import { createInterconnectSwitch, type InterconnectSwitch } from "../remote/interconnect-switch.ts";

function rig(results: boolean[], interconnect?: InterconnectSwitch) {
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
  }, interconnect);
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

describe("HandoffWatcher：一轮正在问时又来了 kick", () => {
  /** checkAll 由测试手动放行：能卡在「正在问」的那一刻 */
  function held() {
    const calls: boolean[] = [];
    const releases: ((anyRunning: boolean) => void)[] = [];
    const timers: { ms: number; cleared: boolean }[] = [];
    const watcher = new HandoffWatcher(
      {
        checkAll: (force: boolean) => {
          calls.push(force);
          return new Promise<boolean>((resolve) => releases.push(resolve));
        },
      },
      {
        set: (_run, ms) => {
          const timer = { ms, cleared: false };
          timers.push(timer);
          return timer;
        },
        clear: (handle) => {
          (handle as { cleared: boolean }).cleared = true;
        },
      },
    );
    return { watcher, calls, releases, timers };
  }

  it("唤醒的 kick 撞上看守自己的一轮：那一轮结束后立刻再问一轮，而且是 force（无视退避）；那一轮说没有在跑的也照问", async () => {
    const { watcher, calls, releases } = held();
    watcher.kick(false); // 看守自己的一轮
    watcher.kick(true); // 唤醒
    assert.deepEqual(calls, [false]);
    releases[0]?.(false);
    await settle();
    assert.deepEqual(calls, [false, true]);
  });

  it("几次 kick 撞上同一轮只补一轮，force 取「或」；补的那一轮结束后照常按有没有在跑的排", async () => {
    const { watcher, calls, releases, timers } = held();
    watcher.kick(false);
    watcher.kick(false);
    watcher.kick(true);
    watcher.kick(false);
    releases[0]?.(true);
    await settle();
    assert.deepEqual(calls, [false, true]);
    releases[1]?.(true);
    await settle();
    assert.deepEqual(calls, [false, true]);
    assert.deepEqual(timers.filter((timer) => !timer.cleared).map((timer) => timer.ms), [HANDOFF_CHECK_MS]);
  });

  it("互联关着：启动、唤醒、ensure 都不问也不排；关的那一刻撤掉排着的；开回来立刻问一轮（force）并照旧排", async () => {
    const interconnect = createInterconnectSwitch(true);
    const { watcher, calls, live } = rig([true, true], interconnect);
    watcher.ensure();
    assert.equal(live().length, 1);
    interconnect.set(false);
    assert.equal(live().length, 0);
    watcher.kick(true);
    watcher.ensure();
    await settle();
    assert.deepEqual(calls, []);
    assert.equal(live().length, 0);
    interconnect.set(true);
    await settle();
    assert.deepEqual(calls, [true]);
    assert.equal(live().length, 1);
  });

  it("问到一半关了：那一轮回来不再排下一轮", async () => {
    const interconnect = createInterconnectSwitch(true);
    const { watcher, calls, live } = rig([true], interconnect);
    watcher.kick(true);
    interconnect.set(false);
    await settle();
    assert.deepEqual(calls, [true]);
    assert.equal(live().length, 0);
  });
});
