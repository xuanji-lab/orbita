/**
 * 断线静默窗（`AppController` + `isStale`）：弱网上抖一下（几秒内自愈）不该闪「重连」；
 * 一直连不上才承认断了；被电脑忘掉（rejected）是定论，立刻显示。
 *
 * 用假 Transport（不真连）+ 假时钟。
 */
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { AppController, isStale, OFFLINE_QUIET_MS, type Transport, type TransportCallbacks } from "./controller.ts";
import type { Credentials } from "../protocol/pair.ts";
import type { LinkStatus } from "../protocol/link.ts";

const CREDENTIALS: Credentials = {
  address: "100.64.0.1",
  port: 47620,
  deviceId: "0123456789abcdef0123456789abcdef",
  devicePrivate: "a".repeat(44),
  hostPublic: "b".repeat(44),
  hostName: "测试电脑",
  pairedAt: 0,
};

/** 不真连的 Transport：回调捏在手里，request 一律回空结果 */
class FakeTransport implements Transport {
  readonly callbacks: TransportCallbacks;
  started = false;

  constructor(callbacks: TransportCallbacks) {
    this.callbacks = callbacks;
  }

  start(): void {
    this.started = true;
  }
  stop(): void {}
  retryNow(): void {}

  request(method: string): Promise<unknown> {
    if (method === "sessions.list") return Promise.resolve({ sessions: [], truncated: false });
    return Promise.resolve(null);
  }
}

async function boot(): Promise<{ controller: AppController; transport: FakeTransport }> {
  let transport: FakeTransport | null = null;
  const controller = new AppController({
    loadCredentials: async () => CREDENTIALS,
    saveCredentials: async () => {},
    clearCredentials: async () => {},
    makeTransport: (_credentials, callbacks) => {
      transport = new FakeTransport(callbacks);
      return transport;
    },
    pair: async () => ({ ok: false, reason: "offline" }),
    deviceName: "测试机",
    now: () => Date.now(),
  });
  await controller.boot();
  if (transport === null) throw new Error("transport not made");
  return { controller, transport };
}

function emit(transport: FakeTransport, status: LinkStatus): void {
  transport.callbacks.onStatus(status);
}

describe("断线静默窗", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  test("断开头几秒不当断线显示；超过静默窗才显示重连；连上立刻恢复", async () => {
    const { controller, transport } = await boot();
    emit(transport, { kind: "open", hostName: "测试电脑", since: Date.now() });
    transport.callbacks.onOpen();
    await Promise.resolve();
    assert.equal(isStale(controller.getState()), false);

    emit(transport, { kind: "waiting", attempt: 1, retryAt: Date.now() + 1_000, since: Date.now(), shutdown: false });
    assert.equal(controller.getState().quiet, true, "刚进静默窗");
    assert.equal(isStale(controller.getState()), false, "静默窗内不显示断线");

    mock.timers.tick(OFFLINE_QUIET_MS - 500);
    assert.equal(isStale(controller.getState()), false, "还没到静默窗尾");
    mock.timers.tick(600);
    assert.equal(controller.getState().quiet, false);
    assert.equal(isStale(controller.getState()), true, "超过静默窗：显示重连");

    emit(transport, { kind: "open", hostName: "测试电脑", since: Date.now() });
    assert.equal(isStale(controller.getState()), false, "连上立刻恢复");
  });

  test("静默窗内自愈：一直没显示过断线", async () => {
    const { controller, transport } = await boot();
    emit(transport, { kind: "open", hostName: "测试电脑", since: Date.now() });
    emit(transport, { kind: "waiting", attempt: 1, retryAt: Date.now() + 1_000, since: Date.now(), shutdown: false });
    mock.timers.tick(2_000);
    emit(transport, { kind: "connecting", attempt: 2, since: Date.now() });
    mock.timers.tick(1_000);
    emit(transport, { kind: "open", hostName: "测试电脑", since: Date.now() });
    assert.equal(controller.getState().quiet, false, "自愈后立刻出静默窗");
    assert.equal(isStale(controller.getState()), false);
    mock.timers.tick(OFFLINE_QUIET_MS * 2);
    assert.equal(isStale(controller.getState()), false, "静默窗的定时器不会在自愈后再冒头");
  });

  test("被电脑忘掉（rejected）是定论：静默窗内也立刻显示", async () => {
    const { controller, transport } = await boot();
    emit(transport, { kind: "open", hostName: "测试电脑", since: Date.now() });
    emit(transport, { kind: "waiting", attempt: 1, retryAt: Date.now() + 1_000, since: Date.now(), shutdown: false });
    mock.timers.tick(1_000);
    emit(transport, { kind: "rejected" });
    assert.equal(controller.getState().quiet, false);
    assert.equal(isStale(controller.getState()), true);
  });

  test("从没连上过（首次连接中）不算静默窗：直接显示连不上", async () => {
    const { controller, transport } = await boot();
    emit(transport, { kind: "connecting", attempt: 1, since: null });
    assert.equal(controller.getState().quiet, false);
    assert.equal(isStale(controller.getState()), true);
  });
});
