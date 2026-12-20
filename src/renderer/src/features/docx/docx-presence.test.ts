/**
 * 「打开中」生命周期：StrictMode 的挂→卸→挂必须收敛成开；真实卸载 / 多持有者
 * 才收敛成关；开 / 关的发送顺序按路径串行。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createDocxPresence } from "./docx-presence.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function recorder(): { calls: string[]; sender: { present: (path: string, present: boolean) => Promise<void> } } {
  const calls: string[] = [];
  return {
    calls,
    sender: {
      async present(path, present) {
        calls.push(`${present ? "open" : "close"}:${path}`);
      },
    },
  };
}

describe("docx presence", () => {
  test("挂载声明打开；真实卸载延迟后声明关闭", async () => {
    const { calls, sender } = recorder();
    const presence = createDocxPresence(sender, { releaseDelayMs: 15 });
    const release = presence.retain("/w/a.docx");
    await sleep(5);
    assert.deepEqual(calls, ["open:/w/a.docx"]);
    release();
    assert.deepEqual(calls, ["open:/w/a.docx"], "释放不是立即关闭（给 StrictMode 留窗口）");
    await sleep(30);
    assert.deepEqual(calls, ["open:/w/a.docx", "close:/w/a.docx"]);
    assert.equal(presence.isOpen("/w/a.docx"), false);
  });

  test("StrictMode：挂→卸→挂（同一轮）最终是打开，不发关闭", async () => {
    const { calls, sender } = recorder();
    const presence = createDocxPresence(sender, { releaseDelayMs: 20 });
    const release1 = presence.retain("/w/a.docx");
    release1();
    const release2 = presence.retain("/w/a.docx");
    await sleep(40);
    assert.deepEqual(calls, ["open:/w/a.docx"]);
    assert.equal(presence.isOpen("/w/a.docx"), true, "第二次挂载必须仍然算打开");
    release2();
    await sleep(40);
    assert.deepEqual(calls, ["open:/w/a.docx", "close:/w/a.docx"]);
  });

  test("重复卸载同一份只算一次；两个持有者要全部释放才关闭", async () => {
    const { calls, sender } = recorder();
    const presence = createDocxPresence(sender, { releaseDelayMs: 10 });
    const releaseA = presence.retain("/w/a.docx");
    const releaseB = presence.retain("/w/a.docx");
    releaseA();
    releaseA();
    await sleep(25);
    assert.deepEqual(calls, ["open:/w/a.docx"], "还有一个持有者，不关闭");
    releaseB();
    await sleep(25);
    assert.deepEqual(calls, ["open:/w/a.docx", "close:/w/a.docx"]);
  });

  test("关闭后再打开：顺序是 open → close → open", async () => {
    const { calls, sender } = recorder();
    const presence = createDocxPresence(sender, { releaseDelayMs: 5 });
    presence.retain("/w/a.docx")();
    await sleep(20);
    const release = presence.retain("/w/a.docx");
    await sleep(20);
    assert.deepEqual(calls, ["open:/w/a.docx", "close:/w/a.docx", "open:/w/a.docx"]);
    release();
    await sleep(20);
    assert.deepEqual(calls, ["open:/w/a.docx", "close:/w/a.docx", "open:/w/a.docx", "close:/w/a.docx"]);
  });

  test("换文件（key 切换）：旧路径关闭、新路径打开，互不牵连", async () => {
    const { calls, sender } = recorder();
    const presence = createDocxPresence(sender, { releaseDelayMs: 10 });
    const releaseA = presence.retain("/w/a.docx");
    const releaseB = presence.retain("/w/b.docx");
    releaseA();
    await sleep(25);
    assert.deepEqual(calls, ["open:/w/a.docx", "open:/w/b.docx", "close:/w/a.docx"]);
    assert.equal(presence.isOpen("/w/b.docx"), true);
    releaseB();
    await sleep(25);
    assert.deepEqual(calls, ["open:/w/a.docx", "open:/w/b.docx", "close:/w/a.docx", "close:/w/b.docx"]);
  });

  test("同一路径的开 / 关按发送顺序串行（慢 IPC 不会乱序）", async () => {
    const calls: string[] = [];
    const pending = { release: null as (() => void) | null };
    const sender = {
      present(path: string, present: boolean): Promise<void> {
        calls.push(`${present ? "open" : "close"}-start:${path}`);
        if (!present) return Promise.resolve();
        return new Promise<void>((resolve) => {
          pending.release = () => {
            calls.push(`open-done:${path}`);
            resolve();
          };
        });
      },
    };
    const presence = createDocxPresence(sender, { releaseDelayMs: 0 });
    presence.retain("/w/a.docx")();
    await sleep(5);
    // 打开的 IPC 还挂着，关闭必须排在它后面
    assert.deepEqual(calls, ["open-start:/w/a.docx"]);
    pending.release?.();
    await sleep(20);
    assert.deepEqual(calls, ["open-start:/w/a.docx", "open-done:/w/a.docx", "close-start:/w/a.docx"]);
    assert.equal(presence.isOpen("/w/a.docx"), false);
  });
});
