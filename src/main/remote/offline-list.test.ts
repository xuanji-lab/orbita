import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteReadResult, RemoteSnapshot, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import { RemoteChatService } from "./chat-service.ts";
import type { RemoteConfig } from "./config.ts";
import { LastSyncStore } from "./last-sync.ts";
import { RemoteNotesService } from "./notes.ts";
import { createInterconnectSwitch } from "./interconnect-switch.ts";
import { RemoteService } from "./service.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";
import { ViewCache, type ViewCacheKey } from "./view-cache.ts";
import { helperRequestOf } from "./test-rig.ts";

const ME = { id: "a".repeat(32), name: "Alex Lin" };
const SAM = { id: "b".repeat(32), name: "Sam Lee" };
const CONFIG: RemoteConfig = {
  hosts: [{ id: "cloud-1", name: "gpubox", ssh: "dev@cloud.example.com", claudeConfigDir: null, claudePath: null, me: ME }],
  links: [],
};
const DDPM = "/home/dev/ddpm";
const GAME = "/home/dev/game";
const BIG = "/home/dev/big";
const WS_DDPM = "ws-00000000000a";
const WS_GAME = "ws-00000000000b";
const WS_BIG = "ws-00000000000c";

const RUNNING = "11111111-1111-4111-8111-111111111111";
const WAITING = "22222222-2222-4222-8222-222222222222";
const FAILED = "33333333-3333-4333-8333-333333333333";
const DELETED = "44444444-4444-4444-8444-444444444444";
const MIRROR_KEEP_LOCAL = "55555555-5555-4555-8555-555555555555";
const MIRROR_STAYS = "66666666-6666-4666-8666-666666666666";
const GAME_SESSION = "77777777-7777-4777-8777-777777777777";
const LINK = "lk-00000000000000a1";
const NOTE = "0123456789abcdef";

let clock = 1_800_000_000_000;
const T_SYNC = clock;

function session(id: string, state: string, author: { id: string; name: string } | null, lastActiveAt = T_SYNC - 60_000): Record<string, unknown> {
  return { id, title: `会话 ${id.slice(0, 4)}`, state, lastActiveAt, author };
}

function mirror(id: string, running: boolean): Record<string, unknown> {
  return {
    id,
    linkId: LINK,
    ownerId: SAM.id,
    owner: SAM,
    title: `副本 ${id.slice(0, 4)}`,
    format: { name: "orbita.session-jsonl", version: 1 },
    changedAt: T_SYNC - 30_000,
    syncedAt: T_SYNC - 20_000,
    aliveAt: T_SYNC - 10_000,
    running,
  };
}

function workspace(id: string, dir: string, sessions: Record<string, unknown>[], mirrors: Record<string, unknown>[] = []): Record<string, unknown> {
  return { id, dir, name: dir.slice(dir.lastIndexOf("/") + 1), missing: false, sessions, mirrors };
}

function firstList(): Record<string, unknown> {
  return {
    me: ME,
    now: T_SYNC,
    people: [ME, SAM],
    notes: {
      sig: "s1",
      items: [{ id: NOTE, ws: WS_DDPM, from: SAM.id, to: ME.id, text: "看一眼", about: null, at: T_SYNC - 5 * 60_000, state: "open", doneBy: null, doneAt: null }],
      truncated: false,
    },
    workspaces: [
      workspace(
        WS_DDPM,
        DDPM,
        [session(RUNNING, "running", ME), session(WAITING, "waiting", ME), session(FAILED, "failed", SAM), session(DELETED, "idle", SAM)],
        [mirror(MIRROR_KEEP_LOCAL, true), mirror(MIRROR_STAYS, false)],
      ),
      workspace(WS_GAME, GAME, [session(GAME_SESSION, "idle", ME)]),
    ],
  };
}

/** 连回来时：DELETED 删了、MIRROR_KEEP_LOCAL 改成只留本机（副本没了）、game 整个工作区不再共享 */
function laterList(): Record<string, unknown> {
  return {
    me: ME,
    now: clock,
    people: [ME, SAM],
    notes: { sig: "s2", items: [], truncated: false },
    workspaces: [workspace(WS_DDPM, DDPM, [session(RUNNING, "idle", ME), session(WAITING, "idle", ME), session(FAILED, "failed", SAM)], [mirror(MIRROR_STAYS, false)])],
  };
}

function okResult(data: unknown): SshExecResult {
  return { code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null };
}

const TIMEOUT: SshExecResult = { code: 255, stdout: "", stderr: "ssh: connect to host cloud.example.com port 22: Operation timed out", timedOut: false, spawnError: null };

function fakeCloud(cloud: { online: boolean; list: () => Record<string, unknown> }): (request: SshExecRequest) => Promise<SshExecResult> {
  return (request) => {
    if (!cloud.online) return Promise.resolve(TIMEOUT);
    if (request.command.startsWith("test -f") || request.command.startsWith("mkdir -p")) return Promise.resolve(okResult(null));
    if (helperRequestOf(request)?.cmd === "list") return Promise.resolve(okResult(cloud.list()));
    return Promise.resolve({ code: 2, stdout: "", stderr: "假执行器不认识", timedOut: false, spawnError: null });
  };
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-offline-list-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function makeService(cloud: { online: boolean; list: () => Record<string, unknown> }, extra: { viewCache?: ViewCache } = {}): { service: RemoteService; store: LastSyncStore } {
  const store = new LastSyncStore({ dir: join(root, "last-sync") });
  const service = new RemoteService({
    configPath: join(root, "remote.json"),
    notesSeenPath: join(root, "seen.json"),
    loadConfig: () => Promise.resolve(CONFIG),
    exec: fakeCloud(cloud),
    now: () => clock,
    lastSync: store,
    ...(extra.viewCache === undefined ? {} : { viewCache: extra.viewCache }),
  });
  return { service, store };
}

function byDir(snapshot: RemoteSnapshot | null, dir: string): RemoteWorkspace {
  const found = snapshot?.workspaces.find((w) => w.dir === dir);
  assert.ok(found !== undefined, dir);
  return found;
}

/** 第一次（在线）同步并等写盘，模拟「上一次开着应用时」 */
async function syncedOnce(): Promise<void> {
  clock = T_SYNC;
  const { service, store } = makeService({ online: true, list: firstList });
  const snapshot = await service.sync();
  assert.equal(byDir(snapshot, DDPM).connection.status, "online");
  await store.flush();
  service.stop();
}

describe("重启后连不上：照样列上次同步到的那份", () => {
  test("工作区、会话、副本、留言都在；标连不上、上次同步于那一刻；不说在跑 / 在等，出错照旧，副本不说主人在线；留言与名单同一个同步时刻", async () => {
    await syncedOnce();
    clock = T_SYNC + 3 * 60 * 60_000;
    const { service } = makeService({ online: false, list: firstList });
    const snapshot = await service.sync();
    assert.deepEqual(snapshot?.workspaces.map((w) => w.dir), [DDPM, GAME]);
    const ddpm = byDir(snapshot, DDPM);
    assert.deepEqual(ddpm.connection, { status: "offline", triedAt: clock, reason: "timeout", syncedAt: T_SYNC });
    assert.equal(byDir(snapshot, GAME).connection.status === "offline" && byDir(snapshot, GAME).connection.syncedAt, T_SYNC);
    const state = new Map(ddpm.sessions.map((s) => [s.id, s.state]));
    assert.equal(state.get(RUNNING), "idle");
    assert.equal(state.get(WAITING), "idle");
    assert.equal(state.get(FAILED), "failed");
    assert.ok(ddpm.sessions.every((s) => s.origin === undefined || !s.origin.ownerOnline));
    assert.ok(ddpm.sessions.some((s) => s.id === MIRROR_KEEP_LOCAL));
    // 最后活动是那时的真实时刻（不跟着现在走）
    assert.equal(ddpm.sessions.find((s) => s.id === GAME_SESSION), undefined);
    assert.equal(ddpm.sessions.find((s) => s.id === FAILED)?.lastActiveAt, T_SYNC - 60_000);
    // 留言与会话用同一个 connection.syncedAt（界面两处按它说多久前）
    assert.deepEqual(ddpm.notes.items.map((n) => n.id), [NOTE]);
    assert.equal(ddpm.notes.items[0]?.seen, false);
    assert.deepEqual(ddpm.me, ME.id);
    service.stop();
  });

  test("从没同步过（本机没存）：连不上时什么都不列（同以前）", async () => {
    const { service } = makeService({ online: false, list: firstList });
    assert.deepEqual((await service.sync())?.workspaces, []);
    service.stop();
  });

  test("连不上期间一直是那一份（上次同步时刻不动），每次同步都不写盘", async () => {
    await syncedOnce();
    const file = (await readdir(join(root, "last-sync")))[0];
    assert.ok(file !== undefined);
    clock = T_SYNC + 10 * 60_000;
    const { service, store } = makeService({ online: false, list: firstList });
    await service.sync();
    clock += 60 * 60_000;
    const again = await service.sync();
    await store.flush();
    const ddpm = byDir(again, DDPM);
    assert.equal(ddpm.connection.status === "offline" && ddpm.connection.syncedAt, T_SYNC);
    const stored = await new LastSyncStore({ dir: join(root, "last-sync") }).load("cloud-1", "gpubox");
    assert.equal(stored?.syncedAt, T_SYNC, "连不上不改存着的那份");
    service.stop();
  });
});

describe("连回来：整份换成真的，不合并", () => {
  test("连不上期间删掉的会话、改成只留本机的副本、不再共享的工作区都不再出现；状态是真的；存着的那份也换掉", async () => {
    await syncedOnce();
    clock = T_SYNC + 60 * 60_000;
    const cloud = { online: false, list: laterList };
    const { service, store } = makeService(cloud);
    const stale = await service.sync();
    assert.equal(byDir(stale, DDPM).connection.status, "offline");
    clock += 5 * 60_000;
    cloud.online = true;
    const fresh = await service.sync();
    assert.deepEqual(fresh?.workspaces.map((w) => w.dir), [DDPM]);
    const ddpm = byDir(fresh, DDPM);
    assert.deepEqual(ddpm.connection, { status: "online", syncedAt: clock });
    assert.deepEqual(ddpm.sessions.map((s) => s.id).sort(), [RUNNING, WAITING, FAILED, MIRROR_STAYS].sort());
    assert.deepEqual(ddpm.notes.items, []);
    await store.flush();
    const stored = await new LastSyncStore({ dir: join(root, "last-sync") }).load("cloud-1", "gpubox");
    assert.equal(stored?.syncedAt, clock);
    assert.deepEqual(stored?.workspaces.map((w) => w.dir), [DDPM]);
    service.stop();
  });
});

describe("同步上时清本机缓存（隐私）", () => {
  const ok = (text: string): Extract<RemoteReadResult, { ok: true }> => ({
    ok: true,
    records: [{ id: "r1", role: "user", content: [{ type: "text", text }], timestamp: 1 }],
    authors: [],
    reset: true,
    cursor: "c",
    turn: null,
    turnFailure: null,
  });
  const key = (dir: string, sessionId: string, linkId: string | null = null, hostId = "cloud-1"): ViewCacheKey => ({ hostId, dir, sessionId, linkId });

  test("名单里没有了的会话（删了的、副本没了的、整个工作区不再共享的）删掉；还在的、到了上限的工作区里的、别的互联电脑的、正开着的都留着", async () => {
    const cache = new ViewCache({ dir: join(root, "view-cache"), debounceMs: 60_000 });
    const keep = [key(DDPM, RUNNING), key(DDPM, MIRROR_STAYS, LINK), key(BIG, "99999999-9999-4999-8999-999999999999"), key(DDPM, DELETED, null, "cloud-2")];
    const gone = [key(DDPM, DELETED), key(DDPM, MIRROR_KEEP_LOCAL, LINK), key(GAME, GAME_SESSION)];
    const open = key(DDPM, "88888888-8888-4888-8888-888888888888");
    for (const k of [...keep, ...gone, open]) cache.observe(k, ok(k.sessionId));
    await cache.flush();
    for (const k of [...keep, ...gone]) cache.release(k);
    const files = async (): Promise<number> => (await readdir(join(root, "view-cache"))).filter((n) => n.endsWith(".json")).length;
    assert.equal(await files(), 8);

    // 到了上限的工作区（500 条）：列出来的不全，没列出来的不等于不在
    const big = Array.from({ length: 500 }, (_, i) => session(`00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`, "idle", SAM));
    const list = (): Record<string, unknown> => {
      const data = laterList();
      return { ...data, workspaces: [...(data["workspaces"] as unknown[]), workspace(WS_BIG, BIG, big)] };
    };
    clock = T_SYNC;
    const { service } = makeService({ online: true, list }, { viewCache: cache });
    await service.sync();
    for (let i = 0; i < 100 && (await files()) > 5; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await files(), 5);
    for (const k of keep) assert.notEqual(await new ViewCache({ dir: join(root, "view-cache") }).load(k), null, k.sessionId);
    for (const k of gone) assert.equal(await new ViewCache({ dir: join(root, "view-cache") }).load(k), null, k.sessionId);
    assert.notEqual(await new ViewCache({ dir: join(root, "view-cache") }).load(open), null, "正开着的（还没 release）不删");
    cache.release(open);
    service.stop();
  });

  test("连不上时不清（名单是旧的）", async () => {
    await syncedOnce();
    const cache = new ViewCache({ dir: join(root, "view-cache"), debounceMs: 60_000 });
    const stranger = key(DDPM, "99999999-9999-4999-8999-999999999999");
    cache.observe(stranger, ok("x"));
    await cache.flush();
    cache.release(stranger);
    const { service } = makeService({ online: false, list: firstList }, { viewCache: cache });
    await service.sync();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.notEqual(await new ViewCache({ dir: join(root, "view-cache") }).load(stranger), null);
    service.stop();
  });
});

describe("旧名单上要连互联电脑的动作：一律回连不上，不悄悄吞掉", () => {
  test("发话、新开、停、发留言、标留言完成都回 offline", async () => {
    await syncedOnce();
    clock = T_SYNC + 60 * 60_000;
    const { service } = makeService({ online: false, list: firstList });
    await service.sync();
    const ddpm = byDir(service.currentSnapshot, DDPM);
    assert.equal(ddpm.connection.status, "offline");
    const exec = fakeCloud({ online: false, list: firstList });
    const chat = new RemoteChatService({
      exec,
      loadConfig: () => Promise.resolve(CONFIG),
      getSnapshot: () => service.currentSnapshot,
      requestSidebarSync: () => undefined,
    });
    const ref = { host: "gpubox", dir: DDPM, sessionId: WAITING };
    const sent = await chat.send({ ...ref, isNew: false, text: "接着做" });
    assert.ok(!sent.started && "failure" in sent && sent.failure === "offline", JSON.stringify(sent));
    const fresh = await chat.send({ host: "gpubox", dir: DDPM, sessionId: "99999999-9999-4999-8999-999999999999", isNew: true, text: "新开" });
    assert.ok(!fresh.started && "failure" in fresh && fresh.failure === "offline", JSON.stringify(fresh));
    const stopped = await chat.stop({ ...ref, sessionId: RUNNING, turnId: "abcdef012345" });
    assert.ok(!stopped.stopped && stopped.reason === "offline", JSON.stringify(stopped));
    const read = await chat.read(ref, undefined);
    assert.ok(!read.ok && read.failure === "offline");
    const notes = new RemoteNotesService({ exec, loadConfig: () => Promise.resolve(CONFIG), getSnapshot: () => service.currentSnapshot, sync: () => Promise.resolve() });
    const posted = await notes.post({ host: "gpubox", workspaceId: WS_DDPM, to: SAM.id, text: "收到", about: null });
    assert.equal(posted.ok ? "ok" : posted.failure, "offline");
    const marked = await notes.update({ host: "gpubox", workspaceId: WS_DDPM, noteId: NOTE, action: "done" });
    assert.equal(marked.ok ? "ok" : marked.failure, "offline");
    chat.stopAll();
    service.stop();
  });
});

describe("同步到一半关了互联", () => {
  test("名单回来之前关了：这一轮问到的不落盘（上次同步的那份不写、不算连上过）", async () => {
    const interconnect = createInterconnectSwitch(true);
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrive = (): void => undefined;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    const online = fakeCloud({ online: true, list: firstList });
    let reached = 0;
    const store = new LastSyncStore({ dir: join(root, "last-sync") });
    const service = new RemoteService({
      configPath: join(root, "remote.json"),
      notesSeenPath: join(root, "seen.json"),
      loadConfig: () => Promise.resolve(CONFIG),
      exec: async (request) => {
        const result = await online(request);
        if (helperRequestOf(request)?.cmd === "list") {
          arrive();
          await gate;
        }
        return result;
      },
      now: () => clock,
      lastSync: store,
      interconnect,
      onHostReached: () => {
        reached += 1;
      },
    });
    const syncing = service.sync();
    await arrived;
    interconnect.set(false);
    release();
    await syncing;
    await store.flush();
    assert.deepEqual(await readdir(join(root, "last-sync")).catch(() => []), []);
    assert.equal(reached, 0);
    service.stop();
  });
});
