/**
 * 互联电脑上那份副本不因为本机这边一时读不出来、或旧版写过 meta 而被删、被传错。真的上传服务、真的助手（本地 shell 扮 ssh），
 * 产出走真的 localOutputs（摘要是摆的），断言落在互联电脑那侧的盘上。
 */
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { parseMirrorFilesIndex } from "../../shared/cloud-mirror.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import { emptyStatusDigestState } from "../../shared/status-digest.ts";
import { parseSessionMeta, type SessionMeta } from "../../shared/session.ts";
import { SessionStore } from "../session/store.ts";
import { loadRemoteConfig } from "./config.ts";
import { MirrorService } from "./mirror.ts";
import { localOutputs } from "./mirror-files.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, pathThere, sleep, waitFor, type TestRig } from "./test-rig.ts";

type MirrorTuning = NonNullable<ConstructorParameters<typeof MirrorService>[0]["tuning"]>;

const ME = "aa".repeat(16);
const CLOUD_WS = "ws-0123456789ab";
const HOST = "cloud-1";
const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
const WS_PRIVATE = "0b0b0b0b-0000-4000-8000-000000000002";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const HIDDEN = "留在本地的那一句-3c8e";

const FAST: Partial<MirrorTuning> = { debounceMs: 20, maxDelayMs: 60, heartbeatMs: 600_000, backoffMs: [80, 160, 320], reconcileMs: 3_600_000 };

let rig: TestRig;
let configPath = "";
let sessionsDir = "";
let work = "";
let store: SessionStore;
let mirror: MirrorService;
let views: CloudLinkView[] = [];
let pushed: string[] = [];
let calls: { cmd: string; args: Record<string, unknown> }[] = [];
const docs = new Map<string, string[]>();

function meta(id: string, workspaceId: string | null, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `会话 ${id.slice(0, 4)}`,
    titleSource: "derived",
    stats: null,
    cwd: work,
    providerId: "zai",
    modelId: "glm-5.3",
    thinkingLevel: "medium",
    createdAt: 1000,
    updatedAt: 1000,
    workspaceId,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  };
}

let counter = 0;
function userItem(text: string): TranscriptItem {
  counter += 1;
  return { id: `u${String(counter)}`, role: "user", content: [{ type: "text", text }], timestamp: 2000 + counter };
}

/** 应用重启：新的 SessionStore 读盘、新的上传服务 */
async function boot(): Promise<void> {
  let current: MirrorService | null = null;
  store = new SessionStore(sessionsDir, undefined, undefined, {
    onRecordAppended: (id) => current?.onRecordAppended(id),
    onLogReplaced: (id) => current?.onLogReplaced(id),
    onLogSeeded: (id) => current?.onLogSeeded(id),
    onRemoved: (id) => current?.onRemoved(id),
    onMetaWritten: (id) => current?.onMetaWritten(id),
  });
  const exec: SshExecutor = async (request) => {
    const payload = helperRequestOf(request);
    if (payload !== null) calls.push(payload);
    if (payload?.cmd === "mirror-push") {
      const items = Reflect.get(payload.args, "items");
      if (Array.isArray(items)) for (const item of items) pushed.push(String(Reflect.get(item as object, "sessionId")));
    }
    return rig.exec(request);
  };
  mirror = new MirrorService({
    configPath,
    sessions: store,
    writer: store,
    hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_PRIVATE,
    clientVersion: "0.0.0-test",
    exec,
    onChange: (next) => (views = next),
    outputs: (owner) =>
      localOutputs(
        {
          digests: async (ids) => Object.fromEntries(ids.map((id) => [id, { ...emptyStatusDigestState(), outputs: { ...emptyStatusDigestState().outputs, docs: docs.get(id) ?? [] } }])),
          children: async () => [],
          roots: async () => [work],
        },
        owner,
      ),
    tuning: FAST,
  });
  current = mirror;
  await mirror.start();
}

beforeEach(async () => {
  rig = await makeTestRig();
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: CLOUD_WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 }] }));
  configPath = join(rig.root, "config", "remote.json");
  await mkdir(join(rig.root, "config"), { recursive: true });
  await writeFile(configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
  sessionsDir = join(rig.root, "local", "sessions");
  work = join(rig.root, "game");
  await mkdir(work, { recursive: true });
  docs.clear();
  pushed = [];
  calls = [];
  views = [];
  await boot();
});

afterEach(async () => {
  try {
    await mirror.stop();
  } finally {
    await chmod(work, 0o755).catch(() => undefined);
    await rig.cleanup();
  }
});

async function linkShared(): Promise<string> {
  assert.deepEqual(await mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
  const link = (await loadRemoteConfig(configPath))?.links[0];
  assert.ok(link !== undefined);
  return link.linkId;
}

const copiesDir = (linkId: string): string => join(rig.home, ".orbita-shared", "mirrors", linkId);
const filesDir = (linkId: string, id: string): string => join(copiesDir(linkId), "files", id);

async function cloudFiles(linkId: string, id: string): Promise<{ names: string[]; blobs: string[] }> {
  const raw = await readFile(join(filesDir(linkId, id), "index.json"), "utf8").catch(() => null);
  const index = raw === null ? null : parseMirrorFilesIndex(JSON.parse(raw));
  const blobs = (await readdir(filesDir(linkId, id)).catch(() => [] as string[])).filter((name) => name !== "index.json").sort();
  return { names: (index?.files ?? []).map((file) => file.name), blobs };
}

const sessionsOnCloud = async (linkId: string): Promise<string[]> =>
  (await readdir(join(copiesDir(linkId), "sessions")).catch(() => [] as string[]))
    .filter((name) => name.endsWith(".meta.json"))
    .map((name) => name.slice(0, -".meta.json".length))
    .sort();

async function everythingOnCloud(linkId: string): Promise<string> {
  const dir = join(copiesDir(linkId), "sessions");
  const names = await readdir(dir).catch(() => [] as string[]);
  return (await Promise.all(names.map((name) => readFile(join(dir, name), "utf8").catch(() => "")))).join("\n");
}

const settled = async (): Promise<void> => {
  await waitFor(async () => views[0]?.state === "synced", 8000, "synced");
  await sleep(200);
  await waitFor(async () => views[0]?.state === "synced", 8000, "synced again");
};

const sha = (data: string): string => createHash("sha256").update(data).digest("hex");

/** 已发布的旧版写一次 meta：按它的白名单重建（与 session/meta-guard.test.ts 的 oldVersionWrites 同一个写法，出处见那里） */
async function oldVersionWrites(id: string): Promise<void> {
  const path = join(sessionsDir, `${id}.meta.json`);
  const parsed = parseSessionMeta(JSON.parse(await readFile(path, "utf8")));
  assert.ok(parsed !== null);
  const { kind, fromChat, sharedTo, askOrbita, keepLocal, openedRefs, openedOnLinks, ...whitelisted } = parsed;
  await writeFile(path, `${JSON.stringify({ ...whitelisted, updatedAt: 9000, mode: "skip" }, null, 2)}\n`, "utf8");
}

describe("产出：本机一时读不出来，互联电脑上的那份不删", { skip: POSIX_ONLY }, () => {
  test("工作区文件夹被改了名 / 没权限：index 与内容原样留着；真删了的下一次才去掉，全删了目录跟着没", async () => {
    const a = join(work, "a.md");
    const b = join(work, "b.md");
    await writeFile(a, "甲");
    await writeFile(b, "乙");
    docs.set(S1, [b, a]);
    await store.ensureSession(meta(S1, WS_SHARED));
    const linkId = await linkShared();
    await store.record(S1, userItem("做了两份"));
    await waitFor(async () => (await cloudFiles(linkId, S1)).names.length === 2, 8000, "both files uploaded");
    await settled();
    const full = { names: ["a.md", "b.md"], blobs: [sha("甲"), sha("乙")].sort() };
    assert.deepEqual(await cloudFiles(linkId, S1), full);

    await rename(work, `${work} (conflicted copy)`);
    await store.record(S1, userItem("文件夹不见了"));
    await sleep(300);
    await settled();
    assert.deepEqual(await cloudFiles(linkId, S1), full);
    await rename(`${work} (conflicted copy)`, work);

    await chmod(work, 0o000);
    await store.record(S1, userItem("没权限"));
    await sleep(300);
    await settled();
    await chmod(work, 0o755);
    assert.deepEqual(await cloudFiles(linkId, S1), full);

    await rm(b);
    await store.record(S1, userItem("删了乙"));
    await waitFor(async () => (await cloudFiles(linkId, S1)).names.length === 1, 8000, "deleted file dropped");
    assert.deepEqual(await cloudFiles(linkId, S1), { names: ["a.md"], blobs: [sha("甲")] });
    await rm(a);
    await store.record(S1, userItem("都删了"));
    await waitFor(async () => !(await pathThere(filesDir(linkId, S1))), 8000, "files dir removed");
  });
});

describe("产出：本机日志被截成 0 字节（那边的副本有内容），产出一样都不动", { skip: POSIX_ONLY }, () => {
  /** 互联电脑上这条会话的产出目录：index.json 与每个 blob 的原样字节 */
  async function filesOnDisk(linkId: string, id: string): Promise<Record<string, string>> {
    const dir = filesDir(linkId, id);
    const names = (await readdir(dir).catch(() => [] as string[])).sort();
    return Object.fromEntries(await Promise.all(names.map(async (name) => [name, (await readFile(join(dir, name))).toString("base64")] as const)));
  }

  test("摘要也说不出它有什么产出（修之前的 outputDigests 就是这样折的）：立即同步三次、重启之后再一次——不给它发产出清单、不传产出，index.json 与 blob 一个字节不变；内容回来后普通的一轮补上", async () => {
    const a = join(work, "a.md");
    await writeFile(a, "甲");
    docs.set(S1, [a]);
    await store.ensureSession(meta(S1, WS_SHARED));
    const linkId = await linkShared();
    await store.record(S1, userItem("做了一份"));
    await waitFor(async () => (await cloudFiles(linkId, S1)).names.length === 1, 8000, "the output uploaded");
    await settled();
    const before = await filesOnDisk(linkId, S1);
    assert.ok(Object.keys(before).includes("index.json") && Object.keys(before).length === 2);
    const log = join(sessionsDir, `${S1}.jsonl`);
    const content = await readFile(log);
    await writeFile(log, "");
    docs.set(S1, []);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      for (const round of ["第一次", "第二次", "第三次", "重启之后"]) {
        const since = calls.length;
        if (round === "重启之后") {
          await mirror.stop();
          await boot();
        }
        await mirror.syncNow({ localWorkspaceId: WS_SHARED });
        await settled();
        const sent = calls.slice(since).filter((call) => call.args["sessionId"] === S1).map((call) => call.cmd);
        assert.deepEqual(sent, [], `${round}：没给它发产出清单、没传产出`);
        assert.deepEqual(await filesOnDisk(linkId, S1), before, `${round}：互联电脑上 index.json 与 blob 原样`);
        assert.deepEqual(views[0]?.unreadableLogs, [S1], `${round}：那一行点名它`);
      }
      const b = join(work, "b.md");
      await writeFile(b, "乙");
      await writeFile(log, content);
      docs.set(S1, [a, b]);
      await store.record(S1, userItem("内容回来了"));
      await waitFor(async () => [...(await cloudFiles(linkId, S1)).names].sort().join() === "a.md,b.md", 8000, "the new output uploaded once the log reads again");
      await waitFor(async () => views[0]?.unreadableLogs === undefined, 8000, "no longer named");
    } finally {
      warned.mock.restore();
    }
  });
});

describe("旧版写过 meta 之后重启：留在本地的不上传、被引用的不删", { skip: POSIX_ONLY }, () => {
  test("留在本地的根会话：旧版写过一次 meta，重启后一个字节都不传，仍是留在本地", async () => {
    await store.ensureSession(meta(S1, WS_SHARED, { keepLocal: true }));
    await store.record(S1, userItem(HIDDEN));
    await store.ensureSession(meta(S2, WS_SHARED));
    await store.record(S2, userItem("照常共享"));
    const linkId = await linkShared();
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "S2 uploaded");
    await settled();
    await mirror.stop();
    await oldVersionWrites(S1);
    pushed = [];
    await boot();
    await store.record(S1, userItem("回到新版又说一句"));
    await store.record(S2, userItem("S2 也说一句"));
    await sleep(400);
    await settled();
    assert.deepEqual(await sessionsOnCloud(linkId), [S2]);
    assert.ok(!pushed.includes(S1));
    assert.ok(!(await everythingOnCloud(linkId)).includes(HIDDEN));
    assert.equal((await store.list()).find((entry) => entry.id === S1)?.keepLocal, true);
  });

  test("引用者的 openedRefs 被旧版丢了：重启后被引用的那份副本照样在", async () => {
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, userItem("写的这条"));
    await store.ensureSession(meta(S2, WS_PRIVATE));
    await store.record(S2, userItem("被引用的那条里的话"));
    const linkId = await linkShared();
    assert.deepEqual(await mirror.openOnSend(S1, [S2]), [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settled();
    await mirror.stop();
    await oldVersionWrites(S1);
    await boot();
    await store.record(S1, userItem("回到新版"));
    await store.record(S2, userItem("被引用的又说一句"));
    await sleep(400);
    await settled();
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort());
  });
});
