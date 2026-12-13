/**
 * PR2-6：实例列表的四层契约（1 通道常量 → 2 主进程 handler → 3 preload）。
 * renderer 的第 4 层（设置页）由 computer-use-view.test.ts 覆盖纯派生，这里只验
 * 「通道对得上、入参洗白、feature 关时回原因码」。
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import test from "node:test";
import type { SandboxInstanceListResult, SandboxInstanceOpResult, SandboxInstanceRow } from "../../shared/computer-use.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const invoked: Array<{ channel: string; args: unknown[] }> = [];

mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
      on: () => undefined,
    },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        invoked.push({ channel, args });
        const handler = handlers.get(channel);
        if (handler === undefined) throw new Error(`no handler for ${channel}`);
        return await handler({}, ...args);
      },
      on: () => undefined,
      removeListener: () => undefined,
    },
    shell: {},
    app: {},
    utilityProcess: {},
    BrowserWindow: {},
    dialog: {},
  },
});

const { computerUseChannels } = await import("../../shared/computer-use.ts");
const { registerComputerUseIpc } = await import("./ipc.ts");
const { computerUseApi } = await import("../../preload/api/computer-use.ts");

const row: SandboxInstanceRow = {
  instanceId: "msb-1",
  sessionId: "session-a",
  msbName: "orbita-test",
  hostPort: 51_001,
  viewerPort: 51_002,
  state: "running",
  createdAt: "2026-12-12T00:00:00.000Z",
  lastActive: "2026-12-12T00:00:00.000Z",
  templateId: "orbita-linux-desktop",
  error: null,
};

const listResult: SandboxInstanceListResult = {
  instances: [row],
  admission: {
    ok: true,
    facts: { instances: 1, maxInstances: 2, totalBytes: 0, availableBytes: 0, reserveBytes: 0, instanceBytes: 0 },
  },
  reconciledAt: 3,
};

function ok(instanceId: string): SandboxInstanceOpResult {
  return { ok: true, row: { ...row, instanceId } };
}

test("实例列表与操作走同一条四层契约", async () => {
  const created: string[] = [];
  const stopped: string[] = [];
  const reset: string[] = [];
  const destroyed: string[] = [];
  const adopted: string[] = [];
  const opened: string[] = [];
  registerComputerUseIpc(
    {
      probe: async () => ({}) as never,
      status: () => ({ state: "off" }) as never,
      start: async () => ({ ok: true }) as never,
      stop: async () => ({ ok: true }) as never,
      screenshot: async () => ({ ok: true }) as never,
      instances: async () => listResult,
      instanceCreate: async (sessionId: string) => {
        created.push(sessionId);
        return ok("msb-new");
      },
      instanceStop: async (instanceId: string) => {
        stopped.push(instanceId);
        return ok(instanceId);
      },
      instanceReset: async (instanceId: string) => {
        reset.push(instanceId);
        return ok(instanceId);
      },
      instanceDestroy: async (instanceId: string) => {
        destroyed.push(instanceId);
        return ok(instanceId);
      },
      instanceAdopt: async (msbName: string) => {
        adopted.push(msbName);
        return ok("msb-adopted");
      },
      instanceViewer: async () => ({ ok: true, url: "http://127.0.0.1:9/vnc.html?ticket=x", expiresAt: 1 }),
    },
    { openViewer: (url: string) => opened.push(url) },
  );

  assert.deepEqual(await computerUseApi.instances(), listResult);

  const createdResult = await computerUseApi.createInstance("  session-a  ");
  assert.equal(createdResult.ok, true);
  assert.deepEqual(created, ["session-a"], "会话键要 trim 后再下发");

  const invalid = await computerUseApi.createInstance("   ");
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, "argument-invalid");
  assert.deepEqual(created, ["session-a"], "非法会话键不落到控制器");

  assert.equal((await computerUseApi.stopInstance(" msb-1 ")).ok, true);
  assert.equal((await computerUseApi.resetInstance("msb-1")).ok, true);
  assert.equal((await computerUseApi.adoptInstance("user-box")).ok, true);
  assert.deepEqual(stopped, ["msb-1"]);
  assert.deepEqual(reset, ["msb-1"]);
  assert.deepEqual(adopted, ["user-box"]);

  const destroyedResult = await computerUseApi.destroyInstance("msb-1");
  assert.equal(destroyedResult.ok, true);
  assert.deepEqual(destroyed, ["msb-1"]);
  // 四个操作走的是四个不同的通道（不是挤在一个 mutating 通道里）
  const channels = invoked.map((item) => item.channel);
  for (const channel of [
    computerUseChannels.computerUseInstances,
    computerUseChannels.computerUseInstanceCreate,
    computerUseChannels.computerUseInstanceStop,
    computerUseChannels.computerUseInstanceReset,
    computerUseChannels.computerUseInstanceDestroy,
    computerUseChannels.computerUseInstanceAdopt,
  ]) {
    assert.ok(channels.includes(channel), channel);
  }

  const viewer = await computerUseApi.instanceViewer("msb-1");
  assert.equal(viewer.ok, true);
  assert.deepEqual(opened, ["http://127.0.0.1:9/vnc.html?ticket=x"], "Viewer URL 交给内置浏览器");
});

test("没接实例接口时：列表回中性空表，操作回 feature-disabled", async () => {
  handlers.clear();
  registerComputerUseIpc({
    probe: async () => ({}) as never,
    status: () => ({ state: "off" }) as never,
    start: async () => ({ ok: true }) as never,
    stop: async () => ({ ok: true }) as never,
    screenshot: async () => ({ ok: true }) as never,
  });
  const list = await computerUseApi.instances();
  assert.deepEqual(list.instances, []);
  assert.equal(list.admission.ok, true);
  assert.equal(list.reconciledAt, null);

  const created = await computerUseApi.createInstance("session-a");
  assert.equal(created.ok, false);
  if (!created.ok) assert.equal(created.code, "feature-disabled");

  const viewer = await computerUseApi.instanceViewer("msb-1");
  assert.equal(viewer.ok, false);
});
