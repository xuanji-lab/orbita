/**
 * remote:* 的订阅不漏监听：每打开一条会话（remoteChat watch）、每次页面重载后重新订阅侧栏快照，
 * 都往 webContents 上挂 did-start-navigation / render-process-gone / destroyed；退订时三样都要摘掉，
 * 不然开到第 11 条 Electron 报 MaxListenersExceededWarning（2026-12-20 验收时见到）。
 *
 * `ipc.ts` 静态引 electron，这里换成替身（只记下 handler）——quota-ipc.test.ts 同款做法。
 * 对话区走 fixture（合成数据），侧栏订阅走一个只记订阅 / 退订的假 RemoteService；不连任何互联电脑。
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { remoteChatChannels, remotePushChannels, type RemoteSnapshot } from "../../shared/remote-sessions.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
      on: () => undefined,
    },
    BrowserWindow: { getAllWindows: () => [] },
    app: {},
    shell: {},
    dialog: {},
    utilityProcess: {},
  },
});

const { registerRemoteIpc } = await import("./ipc.ts");
const { remoteFixture } = await import("./fixture.ts");
type Service = Parameters<typeof registerRemoteIpc>[1];
type Chat = Parameters<typeof registerRemoteIpc>[2];

/** 假 webContents：真的 EventEmitter（监听计数是真的），send 收着不管 */
class FakeSender extends EventEmitter {
  isDestroyed(): boolean {
    return false;
  }
  send(): void {}
}

function counts(sender: FakeSender): number[] {
  return ["did-start-navigation", "render-process-gone", "destroyed"].map((name) => sender.listenerCount(name));
}

function handler(channel: string): (...args: unknown[]) => unknown {
  const found = handlers.get(channel);
  assert.ok(found !== undefined, channel);
  return found;
}

test("对话区：同一个窗口连着打开 20 条会话，监听始终只有一份；退订后一份不剩", () => {
  handlers.clear();
  registerRemoteIpc("typical", {} as Service, {} as Chat, "/nonexistent/remote.json");
  const sender = new FakeSender();
  const sessions = remoteFixture("typical", Date.now()).workspaces.flatMap((w) => w.sessions);
  assert.ok(sessions.length > 0);
  try {
    for (let i = 0; i < 20; i++) {
      const s = sessions[i % sessions.length];
      assert.ok(s !== undefined);
      handler(remoteChatChannels.watch)({ sender }, { host: s.host, dir: s.dir, sessionId: s.id });
      assert.deepEqual(counts(sender), [1, 1, 1], `第 ${i + 1} 条`);
    }
  } finally {
    // 停掉 fixture 的计时器（断言失败时也停，不然进程不退）
    handler(remoteChatChannels.unwatch)({ sender });
  }
  assert.deepEqual(counts(sender), [0, 0, 0]);
});

test("侧栏快照：页面重载（整页导航）后重新订阅 10 次，监听始终只有一份；重复订阅不重复挂", () => {
  handlers.clear();
  // 真的 RemoteService 按 key 去重；这里只数退订
  let unsubscribed = 0;
  const service = {
    subscribe: (_key: object, _push: (snapshot: RemoteSnapshot | null) => void) => undefined,
    unsubscribe: () => {
      unsubscribed += 1;
    },
  };
  registerRemoteIpc(null, service as unknown as Service, {} as Chat, "/nonexistent/remote.json");
  const sender = new FakeSender();
  for (let i = 0; i < 10; i++) {
    handler(remotePushChannels.subscribe)({ sender });
    handler(remotePushChannels.subscribe)({ sender });
    assert.deepEqual(counts(sender), [1, 1, 1], `第 ${i + 1} 次`);
    // 重载：主框架的整页导航 → 退订
    sender.emit("did-start-navigation", {}, "app://reload", false, true);
    assert.deepEqual(counts(sender), [0, 0, 0], `第 ${i + 1} 次重载后`);
  }
  assert.equal(unsubscribed, 10);
});
