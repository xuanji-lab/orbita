/**
 * 团队同步的排期：互联关了又开回来，马上同步一轮；之前一次慢的排期读完配置后排下的长定时器挤不掉它。
 * 读配置换成测试手里握着的承诺，谁先读完由测试定；定时器是假的，不真等。
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import * as realConfig from "./config.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";

const HOSTS: RemoteHostConfig[] = [{ id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: null }];

interface HeldRead {
  release: () => void;
}

const held: HeldRead[] = [];
let holding = false;

function readRemoteConfigView(): Promise<{ config: RemoteConfig; unreadable: boolean }> {
  const view = { config: { hosts: HOSTS, links: [] }, unreadable: false };
  if (!holding) return Promise.resolve(view);
  return new Promise((resolve) => held.push({ release: () => resolve(view) }));
}

/** 每一轮同步先问一次写得下不写得下（readWritableConfig）：这里读得出来，当场回，不碰盘 */
function readWritableConfig(): Promise<{ ok: true; config: RemoteConfig }> {
  return Promise.resolve({ ok: true, config: { hosts: HOSTS, links: [] } });
}

mock.module("./config.ts", { namedExports: { ...realConfig, readRemoteConfigView, readWritableConfig } });

const { TeamService } = await import("./team-service.ts");
const { createInterconnectSwitch } = await import("./interconnect-switch.ts");

function service(control: ReturnType<typeof createInterconnectSwitch>, onExec: () => void): InstanceType<typeof TeamService> {
  return new TeamService({
    configPath: "/nonexistent/remote.json",
    storePath: null,
    interconnect: control,
    localKeys: () => Promise.resolve([]),
    exec: () => {
      onExec();
      return Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null });
    },
  });
}

/** 数着此刻排着、还没到点也没被清掉的定时器 */
function countArmed(): { armed: () => number; restore: () => void } {
  const live = new Set<ReturnType<typeof setTimeout>>();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const wrappedSet = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): ReturnType<typeof setTimeout> => {
    const handle = realSet(() => {
      live.delete(handle);
      fn(...args);
    }, ms);
    live.add(handle);
    return handle;
  };
  globalThis.setTimeout = wrappedSet as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout> | undefined) => {
    if (handle !== undefined) live.delete(handle);
    realClear(handle);
  }) as typeof clearTimeout;
  return {
    armed: () => live.size,
    restore: () => {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

test("关了又开：开回来那一次排期读得慢、旧的那次先排下了 5 分钟的定时器，也马上同步一轮", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const control = createInterconnectSwitch(true);
  let calls = 0;
  const team = service(control, () => (calls += 1));
  holding = true;
  const stop = team.startSchedule(300_000, 300_000);
  try {
    await settle();
    assert.equal(held.length, 1, "旧的那次排期在读配置");
    control.set(false);
    control.set(true);
    await settle();
    assert.equal(held.length, 2, "开回来那一次也在读配置");
    holding = false;
    held[0]?.release();
    await settle();
    assert.equal(calls, 0, "旧的那次排下的是 5 分钟后的一轮");
    held[1]?.release();
    await settle();
    t.mock.timers.tick(0);
    await settle();
    assert.ok(calls > 0, "开回来马上同步了一轮，没等 5 分钟");
  } finally {
    stop();
    held.length = 0;
  }
});

test("关了又开：开回来那一次先排下了马上同步，旧的那次排期后读完，不把它推到 5 分钟后；只排着一个定时器", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timers = countArmed();
  const control = createInterconnectSwitch(true);
  let calls = 0;
  const team = service(control, () => (calls += 1));
  holding = true;
  const stop = team.startSchedule(300_000, 300_000);
  try {
    await settle();
    assert.equal(held.length, 1, "旧的那次排期在读配置");
    control.set(false);
    control.set(true);
    await settle();
    assert.equal(held.length, 2, "开回来那一次也在读配置");
    holding = false;
    held[1]?.release();
    await settle();
    assert.equal(timers.armed(), 1, "开回来那一次排下了马上同步");
    held[0]?.release();
    await settle();
    assert.equal(timers.armed(), 1, "旧的那次读完没有再排一个");
    assert.equal(calls, 0);
    t.mock.timers.tick(0);
    await settle();
    assert.ok(calls > 0, "马上同步的那一轮还在 0 毫秒上，没被推到 5 分钟后");
  } finally {
    stop();
    timers.restore();
    held.length = 0;
  }
});
