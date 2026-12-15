/**
 * 监听生命周期的时序：cleanup 可以比 watch 先到，但 unwatch **不能**比 watch 先发。
 *
 * 用 deferred promise 把「主进程还在 await 白名单 / realpath」的那段拉长到任意长：
 * 这正是 StrictMode 双 mount 与快速开关标签时的真实顺序。
 */
import { deepStrictEqual, notStrictEqual, strictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { startDocxWatch } from "./docx-watch-lifecycle.ts";

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 让挂在 registered / dispose 上的 promise 链跑完 */
async function settle(): Promise<void> {
  await new Promise((done) => setImmediate(done));
  await new Promise((done) => setImmediate(done));
}

describe("startDocxWatch", () => {
  /**
   * 核心回归：卸载时 watch 还在途（主进程没登记），旧实现当场发 unwatch → 删不到，
   * 随后登记落地 → 永远漏一个 watcher。现在 unwatch 必须排在 watch 落地之后。
   */
  test("cleanup 比 watch 先到：等 watch 落地后才 unwatch", async () => {
    const calls: string[] = [];
    const gate = deferred();
    const handle = startDocxWatch({
      watchId: "w1",
      watch: async (watchId) => {
        calls.push(`watch:start:${watchId}`);
        await gate.promise;
        calls.push("watch:done");
      },
      unwatch: async (watchId) => {
        calls.push(`unwatch:${watchId}`);
      },
    });

    // 组件卸载：watch 这次 invoke 还在主进程里 await 白名单
    const disposing = handle.dispose();
    await settle();
    deepStrictEqual(calls, ["watch:start:w1"], "watch 没落地之前不能发 unwatch");

    gate.resolve();
    await disposing;
    deepStrictEqual(calls, ["watch:start:w1", "watch:done", "unwatch:w1"]);
  });

  test("watch 已经落地：dispose 立刻 unwatch，一次性", async () => {
    const calls: string[] = [];
    const handle = startDocxWatch({
      watchId: "w1",
      watch: async () => {
        calls.push("watch");
      },
      unwatch: async (watchId) => {
        calls.push(`unwatch:${watchId}`);
      },
    });
    await settle();
    // 重复调用（effect 被跑了两次 / 手滑）也只发一次 unwatch
    await Promise.all([handle.dispose(), handle.dispose()]);
    deepStrictEqual(calls, ["watch", "unwatch:w1"]);
  });

  test("watch 失败也要尝试清理：主进程可能登记完才抛错", async () => {
    const calls: string[] = [];
    const handle = startDocxWatch({
      watchId: "w1",
      watch: async () => {
        calls.push("watch:throw");
        throw new Error("not a Word document");
      },
      unwatch: async (watchId) => {
        calls.push(`unwatch:${watchId}`);
      },
    });
    await handle.dispose();
    deepStrictEqual(calls, ["watch:throw", "unwatch:w1"]);
  });

  test("watch 同步抛错也不会漏掉 dispose", async () => {
    const calls: string[] = [];
    const handle = startDocxWatch({
      watchId: "w1",
      watch: () => {
        throw new Error("boom");
      },
      unwatch: async (watchId) => {
        calls.push(`unwatch:${watchId}`);
      },
    });
    await handle.dispose();
    deepStrictEqual(calls, ["unwatch:w1"]);
  });

  test("unwatch 自己失败不影响 dispose 结束（也不再重试）", async () => {
    let unwatches = 0;
    const handle = startDocxWatch({
      watchId: "w1",
      watch: async () => undefined,
      unwatch: async () => {
        unwatches += 1;
        throw new Error("window gone");
      },
    });
    await handle.dispose();
    await handle.dispose();
    strictEqual(unwatches, 1);
  });

  /**
   * 重开文档：旧 mount 的 dispose 只能收自己那一次。新 mount 的 watchId 不同，
   * 所以即便旧 mount 的 unwatch 晚到，也拆不掉新监听。
   */
  test("旧 mount 的 dispose 收不到新 mount", async () => {
    const calls: string[] = [];
    const unwatch = async (watchId: string): Promise<void> => {
      calls.push(watchId);
    };
    const old = startDocxWatch({ watchId: "old-mount", watch: async () => undefined, unwatch });
    const fresh = startDocxWatch({ watchId: "new-mount", watch: async () => undefined, unwatch });
    await old.dispose();
    deepStrictEqual(calls, ["old-mount"]);
    await fresh.dispose();
    deepStrictEqual(calls, ["old-mount", "new-mount"]);
  });

  test("不给 watchId 时每次 mount 各拿一个（不会互拆）", async () => {
    const unwatched: string[] = [];
    const first = startDocxWatch({ watch: async () => undefined, unwatch: async (id) => void unwatched.push(id) });
    const second = startDocxWatch({ watch: async () => undefined, unwatch: async (id) => void unwatched.push(id) });
    notStrictEqual(first.watchId, second.watchId);
    await first.dispose();
    strictEqual(unwatched.length, 1);
    strictEqual(unwatched[0], first.watchId);
  });
});
