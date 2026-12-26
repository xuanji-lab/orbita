/**
 * me-profile 与 remote-setup 的 handler 接在一起（fixture）：起名成功后「我」的名字从那里来，改「我」的名字时跟着的几台一起改。
 * `ipc.ts` 静态引 electron，这里换成替身（只记下 handler）。
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { meProfileChannels, type MeProfile, type MeSetNameResult } from "../../shared/me-profile.ts";
import { remoteSetupChannels, type CloudNameResult, type CloudSettings } from "../../shared/remote-setup.ts";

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
type Service = Parameters<typeof registerRemoteIpc>[1];
type Chat = Parameters<typeof registerRemoteIpc>[2];
const sender = { isDestroyed: () => false, send: () => undefined };

function call<T>(channel: string, arg?: unknown): Promise<T> {
  const found = handlers.get(channel);
  assert.ok(found !== undefined, channel);
  return Promise.resolve(found({ sender }, arg) as T);
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("timed out");
}

const meName = async (): Promise<string | null> => (await call<MeProfile>(meProfileChannels.get)).name;
const namesOn = async (): Promise<Record<string, string | null>> =>
  Object.fromEntries((await call<CloudSettings>(remoteSetupChannels.get)).computers.map((c) => [c.name, c.me?.name ?? null]));

test("还没有「我」的名字：在新加的一台上起的第一个名字就是它；没有互联电脑也能起名", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbita-me-ipc-"));
  process.env["ORBITA_CLOUD_FIXTURE"] = "empty";
  try {
    handlers.clear();
    registerRemoteIpc("full", {} as Service, {} as Chat, join(dir, "remote.json"));
    await eventually(async () => (await call<MeProfile>(meProfileChannels.get)).renames.length === 0);
    assert.equal(await meName(), null);
    const added = await call<CloudSettings>(remoteSetupChannels.add, { name: "box", ssh: "dev@freshbox", claudeConfigDir: null });
    const id = added.computers[0]?.id ?? "";
    const named = await call<CloudNameResult>(remoteSetupChannels.setName, { computerId: id, name: "小林" });
    assert.ok(named.ok, JSON.stringify(named));
    await eventually(async () => (await meName()) === "小林");
    const again = await call<CloudNameResult>(remoteSetupChannels.setName, { computerId: id, name: "林" });
    assert.ok(again.ok);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await meName(), "小林", "已经有了就不跟着某一台变");
  } finally {
    delete process.env["ORBITA_CLOUD_FIXTURE"];
    await rm(dir, { recursive: true, force: true });
  }
});

test("升级后第一次：各台都叫 Alex Lin 就是它；改「我」的名字时跟着的改，在成员页另起了名字的那台不动", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbita-me-ipc-"));
  process.env["ORBITA_CLOUD_FIXTURE"] = "full";
  try {
    handlers.clear();
    registerRemoteIpc("full", {} as Service, {} as Chat, join(dir, "remote.json"));
    await eventually(async () => (await meName()) === "Alex Lin");
    const studio = (await call<CloudSettings>(remoteSetupChannels.get)).computers.find((c) => c.name === "studio");
    assert.ok((await call<CloudNameResult>(remoteSetupChannels.setName, { computerId: studio?.id, name: "Alex L" })).ok);
    const set = await call<MeSetNameResult>(meProfileChannels.setName, { name: "林晓" });
    assert.ok(set.ok);
    await eventually(async () => (await namesOn())["gpubox"] === "林晓" && (await namesOn())["lab-pc"] === "林晓");
    const names = await namesOn();
    assert.equal(names["studio"], "Alex L");
    assert.equal(names["render-box"], null, "没起过名的那台不替人起名");
    const bad = await call<MeSetNameResult>(meProfileChannels.setName, { name: "   " });
    assert.ok(!bad.ok);
  } finally {
    delete process.env["ORBITA_CLOUD_FIXTURE"];
    await rm(dir, { recursive: true, force: true });
  }
});
