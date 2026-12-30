/**
 * 一份 <id>.meta.json 一直读不出来（mac §3.2）：保守不删，但只在它可能有关的地方，并且看得见、修好就接着清。
 * - 经引用传的副本：只有这条关联上有自己副本的会话，或副本还没传上来、坏了的 meta 里还提到它（或一个字都看不出）的，才可能是它的引用者；
 *   读不出来的那条两样都不是，副本照常收回（R4-C1）；
 * - 产出 index：说不出是谁的子会话的，只留记在子会话名下的项，这条会话自己的照常对账（R4-C2）；
 * - 因此留着的，关联那一行带 heldBy（读不出来的会话 id）；修好或移走那份 meta，下一轮（心跳那一轮也算）照常收回、清掉，不用重启。
 * 真的上传服务、真的助手（本地 shell 扮 ssh），产出走真的 localOutputs。
 */
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { parseMirrorFilesIndex } from "../../shared/cloud-mirror.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import { emptyStatusDigestState } from "../../shared/status-digest.ts";
import { childSessions, type SessionMeta } from "../../shared/session.ts";
import { SessionStore } from "../session/store.ts";
import { loadRemoteConfig } from "./config.ts";
import { MirrorService } from "./mirror.ts";
import { localOutputs } from "./mirror-files.ts";
import { POSIX_ONLY, makeTestRig, waitFor, type TestRig } from "./test-rig.ts";

type MirrorTuning = NonNullable<ConstructorParameters<typeof MirrorService>[0]["tuning"]>;

const ME = "aa".repeat(16);
const CLOUD_WS = "ws-0123456789ab";
const HOST = "cloud-1";
const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
const WS_PRIVATE = "0b0b0b0b-0000-4000-8000-000000000002";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const KID = "33333333-3333-4333-8333-333333333333";
const UNRELATED = "99999999-9999-4999-8999-999999999999";

/** 心跳那一轮短一点：修好之后「下一轮」不用等一分钟 */
const FAST: Partial<MirrorTuning> = { debounceMs: 20, maxDelayMs: 60, heartbeatMs: 250, backoffMs: [80, 160, 320], reconcileMs: 3_600_000 };

let rig: TestRig;
let configPath = "";
let sessionsDir = "";
let work = "";
let store: SessionStore;
let mirror: MirrorService;
let views: CloudLinkView[] = [];
let history: CloudLinkView[][] = [];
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
  const own = store;
  mirror = new MirrorService({
    configPath,
    sessions: own,
    writer: own,
    hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_PRIVATE,
    clientVersion: "0.0.0-test",
    exec: rig.exec,
    onChange: (next) => {
      views = next;
      history.push(next);
    },
    outputs: async (owner) =>
      localOutputs(
        {
          digests: async (ids) => Object.fromEntries(ids.map((id) => [id, { ...emptyStatusDigestState(), outputs: { ...emptyStatusDigestState().outputs, docs: docs.get(id) ?? [] } }])),
          children: async (id) => childSessions(await own.list(), id),
          roots: async () => [work],
          unknownChildren: async () => (await own.unreadableMetas()).size > 0,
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
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
  sessionsDir = join(rig.root, "local", "sessions");
  work = join(rig.root, "game");
  await mkdir(work, { recursive: true });
  docs.clear();
  views = [];
  history = [];
  await boot();
});

afterEach(async () => {
  try {
    await mirror.stop();
  } finally {
    await rig.cleanup();
  }
});

async function linkShared(): Promise<string> {
  assert.deepEqual(await mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
  return (await loadRemoteConfig(configPath))?.links[0]?.linkId ?? "";
}

const sessionsOnCloud = async (linkId: string): Promise<string[]> =>
  (await readdir(join(rig.home, ".orbita-shared", "mirrors", linkId, "sessions")).catch(() => [] as string[]))
    .filter((name) => name.endsWith(".meta.json"))
    .map((name) => name.slice(0, -".meta.json".length))
    .sort();

async function indexNames(linkId: string, id: string): Promise<string[]> {
  const raw = await readFile(join(rig.home, ".orbita-shared", "mirrors", linkId, "files", id, "index.json"), "utf8").catch(() => null);
  return raw === null ? [] : (parseMirrorFilesIndex(JSON.parse(raw))?.files.map((file) => file.name).sort() ?? []);
}

/** 触发一轮，回这之后第一次跑完的那一轮推出来的那一行（不是之后哪一轮补上的） */
async function firstRunAfter(trigger: () => Promise<void>, what: string): Promise<CloudLinkView> {
  const before = views[0]?.syncedAt ?? null;
  const from = history.length;
  const done = (): CloudLinkView | undefined => history.slice(from).find((next) => next[0]?.state === "synced" && next[0].syncedAt !== before)?.[0];
  await trigger();
  await waitFor(async () => done() !== undefined, 8000, `${what}: one more run finished`);
  const view = done();
  assert.ok(view !== undefined);
  return view;
}

/** 与共享无关的一条会话（在没共享的工作区里），回它 meta 原来的内容 */
async function unrelatedSession(): Promise<string> {
  await store.ensureSession(meta(UNRELATED, WS_PRIVATE));
  await store.record(UNRELATED, userItem("与共享无关的一条"));
  return readFile(join(sessionsDir, `${UNRELATED}.meta.json`), "utf8");
}

/** S1 自己产出 own.md，它的子会话 KID 产出 old.md，两份都在互联电脑上 */
async function parentAndChild(): Promise<string> {
  await writeFile(join(work, "own.md"), "own");
  await writeFile(join(work, "old.md"), "old");
  docs.set(S1, [join(work, "own.md")]);
  docs.set(KID, [join(work, "old.md")]);
  await store.ensureSession(meta(S1, WS_SHARED));
  await store.record(S1, userItem("写的这条"));
  await store.ensureSession(meta(KID, WS_SHARED, { parentId: S1 }));
  await store.record(KID, userItem("子会话"));
  const linkId = await linkShared();
  await waitFor(async () => (await indexNames(linkId, S1)).join() === "old.md,own.md", 8000, "own and child outputs indexed");
  await waitFor(async () => views[0]?.state === "synced", 8000, "synced");
  return linkId;
}

/** 一份读不出来的 meta（日志照在），然后重启：新的 store 读盘时记下它 */
async function spoilAndReboot(id: string): Promise<void> {
  await mirror.stop();
  await writeFile(join(sessionsDir, `${id}.meta.json`), "{坏了");
  await writeFile(join(sessionsDir, `${id}.jsonl`), "");
  await boot();
}

describe("一份 meta 一直读不出来：只在它可能有关的地方留着，看得见，修好就接着清", { skip: POSIX_ONLY }, () => {
  test("R4-C1：有一份与它无关的读不出来的 meta，引用者改成留在本地 → 经引用传的那份照常收回，那一行不带 heldBy", async () => {
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, userItem("写的这条"));
    await store.ensureSession(meta(S2, WS_PRIVATE));
    await store.record(S2, userItem("被引用的"));
    const linkId = await linkShared();
    await mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).join() === [S1, S2].sort().join(), 8000, "referred copy uploaded");
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await spoilAndReboot(UNRELATED);
      assert.deepEqual([...(await store.unreadableMetas())], [UNRELATED]);
      await waitFor(async () => views[0]?.state === "synced", 8000, "synced after reboot");
      await store.setKeepLocal(S1, true);
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "both copies taken back despite the unrelated unreadable meta");
      assert.equal(views[0]?.heldBy, undefined);
    } finally {
      warned.mock.restore();
    }
  });

  test("引用者自己的 meta 读不出来：经引用传的那份留着，那一行点名它；移走它 → 不重启，下一轮收回，那一行不再带它", async () => {
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, userItem("写的这条"));
    await store.ensureSession(meta(S2, WS_PRIVATE));
    await store.record(S2, userItem("被引用的"));
    const linkId = await linkShared();
    await mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).join() === [S1, S2].sort().join(), 8000, "referred copy uploaded");
    const referrer = join(sessionsDir, `${S1}.meta.json`);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await mirror.stop();
      await writeFile(referrer, "{坏了");
      await boot();
      await waitFor(async () => JSON.stringify(views[0]?.heldBy) === JSON.stringify([S1]), 8000, "the line names the unreadable referrer");
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort(), "引用它的可能就是读不出来的那条：留着");
      assert.ok(warned.mock.calls.some((call) => String(call.arguments[0]).includes(referrer)), "日志点名那份文件");
      const logged = warned.mock.calls.filter((call) => String(call.arguments[0]).includes(referrer)).length;
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(warned.mock.calls.filter((call) => String(call.arguments[0]).includes(referrer)).length, logged, "没变就不再记");
      await rm(referrer);
      await rm(join(sessionsDir, `${S1}.jsonl`));
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "taken back within the ordinary round after it is moved away");
      await waitFor(async () => views[0]?.heldBy === undefined, 8000, "the line drops it");
    } finally {
      warned.mock.restore();
    }
  });

  for (const [what, spoil] of [
    ["写了一半（坏了的字节里还提到被引用的那条）", (path: string) => readFile(path, "utf8").then((text) => writeFile(path, text.slice(0, text.lastIndexOf("}"))))],
    ["空了（一个字都看不出）", (path: string) => writeFile(path, "")],
    ["字节本身读不了（同名的是个目录）", (path: string) => rm(path).then(() => mkdir(path))],
  ] as const) {
    test(`引用者的副本还没传上来、它的 meta 就坏了（${what}）：经引用传的那份留着，那一行点名它；移走它 → 下一轮收回`, async () => {
      await store.ensureSession(meta(S1, WS_SHARED));
      await store.record(S1, userItem("写的这条"));
      await store.ensureSession(meta(S2, WS_PRIVATE));
      await store.record(S2, userItem("被引用的"));
      const linkId = await linkShared();
      await mirror.openOnSend(S1, [S2]);
      await waitFor(async () => (await sessionsOnCloud(linkId)).join() === [S1, S2].sort().join(), 8000, "referred copy uploaded");
      const referrer = join(sessionsDir, `${S1}.meta.json`);
      assert.ok((await readFile(referrer, "utf8")).includes(S2), "the referrer's meta names what it opened");
      const warned = mock.method(console, "warn", () => undefined);
      try {
        await mirror.stop();
        // 互联电脑上只有被引用的那份、引用者还没有：第一批传完、第二批之前退了的样子
        const cloudSessions = join(rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
        for (const name of await readdir(cloudSessions)) if (name.startsWith(S1)) await rm(join(cloudSessions, name), { recursive: true, force: true });
        assert.deepEqual(await sessionsOnCloud(linkId), [S2]);
        await spoil(referrer);
        await boot();
        await waitFor(async () => JSON.stringify(views[0]?.heldBy) === JSON.stringify([S1]), 8000, "the line names the unreadable referrer");
        assert.deepEqual(await sessionsOnCloud(linkId), [S2], "引用它的可能就是读不出来、还没传上来的那条：留着");
        await new Promise((resolve) => setTimeout(resolve, 700));
        assert.deepEqual(await sessionsOnCloud(linkId), [S2], "下一轮也留着");
        await rm(referrer, { recursive: true });
        await rm(join(sessionsDir, `${S1}.jsonl`));
        await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "taken back within the ordinary round after it is moved away");
        await waitFor(async () => views[0]?.heldBy === undefined, 8000, "the line drops it");
      } finally {
        warned.mock.restore();
      }
    });
  }

  test("R4-C2：与这条会话无关的 meta 读不出来 → 这条会话自己不再产出的 old.md 照常从 index 里去掉", async () => {
    await writeFile(join(work, "a.md"), "a");
    await writeFile(join(work, "old.md"), "old");
    docs.set(S1, [join(work, "a.md"), join(work, "old.md")]);
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, userItem("写的这条"));
    const linkId = await linkShared();
    await waitFor(async () => (await indexNames(linkId, S1)).join() === "a.md,old.md", 8000, "both outputs indexed");
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await spoilAndReboot(UNRELATED);
      docs.set(S1, [join(work, "a.md")]);
      await store.record(S1, userItem("不再产出 old.md"));
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => (await indexNames(linkId, S1)).join() === "a.md", 8000, "old.md dropped");
      assert.equal(views[0]?.heldBy, undefined, "什么都没因它留着：那一行不提它");
    } finally {
      warned.mock.restore();
    }
  });

  test("子会话的 meta 读不出来：记在子会话名下的产出留着、那一行点名它，这条会话自己的照常对账；移走那份 meta → 不重启，下一轮清掉", async () => {
    await writeFile(join(work, "own.md"), "own");
    await writeFile(join(work, "old.md"), "old");
    await writeFile(join(work, "kid.md"), "kid");
    docs.set(S1, [join(work, "own.md"), join(work, "old.md")]);
    docs.set(KID, [join(work, "kid.md")]);
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, userItem("写的这条"));
    await store.ensureSession(meta(KID, WS_SHARED, { parentId: S1 }));
    await store.record(KID, userItem("子会话"));
    const linkId = await linkShared();
    await waitFor(async () => (await indexNames(linkId, S1)).join() === "kid.md,old.md,own.md", 8000, "own and child outputs indexed");
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await spoilAndReboot(KID);
      docs.set(S1, [join(work, "own.md")]);
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => (await indexNames(linkId, S1)).join() === "kid.md,own.md", 8000, "own old.md dropped, the child's kept");
      await waitFor(async () => JSON.stringify(views[0]?.heldBy) === JSON.stringify([KID]), 8000, "the line names the unreadable child");
      await rm(join(sessionsDir, `${KID}.meta.json`));
      await rm(join(sessionsDir, `${KID}.jsonl`));
      await waitFor(async () => (await indexNames(linkId, S1)).join() === "own.md", 8000, "the child's output removed within the ordinary round");
      await waitFor(async () => views[0]?.heldBy === undefined, 8000, "the line drops it");
    } finally {
      warned.mock.restore();
    }
  });
});

describe("扣下的同一轮就点名那份文件：heldBy 与 filesHeld 只经一处加，加的那一刻重读读不出来的那几份", { skip: POSIX_ONLY }, () => {
  for (const how of ["修好", "移走"] as const) {
    test(`扣下的产出（filesHeld）：无关的一份启动时就坏了、子会话删了 → 扣下的第一轮、第二轮都点名它；${how}之后不重启清掉，那一行没了`, async () => {
      const good = await unrelatedSession();
      const warned = mock.method(console, "warn", () => undefined);
      try {
        await spoilAndReboot(UNRELATED);
        const linkId = await parentAndChild();
        await store.remove(KID);
        for (const [call, trigger] of [
          ["call 1", () => store.record(S1, userItem("子会话删掉之后"))],
          ["call 2", () => store.setPinned(S1, true)],
        ] as const) {
          const view = await firstRunAfter(trigger, call);
          assert.deepEqual(await indexNames(linkId, S1), ["old.md", "own.md"], `${call}: 子会话的产出留着`);
          assert.deepEqual(view.heldBy, [UNRELATED], `${call}: 留着的那一轮就点名那份文件`);
        }
        if (how === "修好") await writeFile(join(sessionsDir, `${UNRELATED}.meta.json`), good);
        else await rm(join(sessionsDir, `${UNRELATED}.meta.json`));
        await store.record(S1, userItem(`${how}之后`));
        await waitFor(async () => (await indexNames(linkId, S1)).join() === "own.md", 8000, "the held output is cleaned without a restart");
        await waitFor(async () => views[0]?.heldBy === undefined, 8000, "the line goes");
      } finally {
        warned.mock.restore();
      }
    });
  }

  test("扣下的产出（filesHeld）：无关的一份运行中才坏（下一次写它时发觉）、子会话删了 → 第一轮、第二轮都点名它；修好之后不重启清掉", async () => {
    const good = await unrelatedSession();
    const linkId = await parentAndChild();
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await writeFile(join(sessionsDir, `${UNRELATED}.meta.json`), "{坏了");
      await store.rename(UNRELATED, "改个名");
      assert.deepEqual([...(await store.unreadableMetas())], [UNRELATED], "写它的那一下就发觉了");
      await store.remove(KID);
      for (const [call, trigger] of [
        ["call 1", () => store.record(S1, userItem("子会话删掉之后"))],
        ["call 2", () => store.setPinned(S1, true)],
      ] as const) {
        const view = await firstRunAfter(trigger, call);
        assert.deepEqual(await indexNames(linkId, S1), ["old.md", "own.md"], `${call}: 子会话的产出留着`);
        assert.deepEqual(view.heldBy, [UNRELATED], `${call}: 留着的那一轮就点名那份文件`);
      }
      await writeFile(join(sessionsDir, `${UNRELATED}.meta.json`), good);
      await store.record(S1, userItem("修好之后"));
      await waitFor(async () => (await indexNames(linkId, S1)).join() === "own.md", 8000, "the held output is cleaned without a restart");
      await waitFor(async () => views[0]?.heldBy === undefined, 8000, "the line goes");
    } finally {
      warned.mock.restore();
    }
  });

  test("扣下的收回（heldBy）：引用者自己的那份启动时坏了 → 经引用的副本留着，重启后第一轮、第二轮都点名它；移走之后不重启收回，那一行没了", async () => {
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, userItem("写的这条"));
    await store.ensureSession(meta(S2, WS_PRIVATE));
    await store.record(S2, userItem("被引用的"));
    const linkId = await linkShared();
    await mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).join() === [S1, S2].sort().join(), 8000, "referred copy uploaded");
    await waitFor(async () => views[0]?.state === "synced", 8000, "synced");
    const referrer = join(sessionsDir, `${S1}.meta.json`);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      for (const [call, trigger] of [
        [
          "call 1",
          async () => {
            await mirror.stop();
            await writeFile(referrer, "{坏了");
            await boot();
          },
        ],
        ["call 2", () => store.record(S2, userItem("被引用的又写了一条"))],
      ] as const) {
        const view = await firstRunAfter(trigger, call);
        assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort(), `${call}: 引用它的可能就是读不出来的那条，留着`);
        assert.deepEqual(view.heldBy, [S1], `${call}: 留着的那一轮就点名那份文件`);
      }
      await rm(referrer);
      await rm(join(sessionsDir, `${S1}.jsonl`));
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "taken back after it is moved away, no restart");
      await waitFor(async () => views[0]?.heldBy === undefined, 8000, "the line goes");
    } finally {
      warned.mock.restore();
    }
  });

  test("守门：heldBy 与 filesHeld 只有 hold 一处加，hold 加之前先重读读不出来的那几份", async () => {
    const source = await readFile(new URL("./mirror.ts", import.meta.url), "utf8");
    const adds = [...source.matchAll(/\.(?:filesHeld\.add|heldBy\.set)\(/g)].length;
    assert.equal(adds, 2, "filesHeld.add 与 heldBy.set 各只出现一次");
    const body = source.slice(source.indexOf("private async hold("), source.indexOf("private refusePaused("));
    assert.ok(body.includes("rt.filesHeld.add(") && body.includes("rt.heldBy.set("), "两样都在 hold 里加");
    assert.ok(body.indexOf("await this.refreshUnreadable()") < body.indexOf("rt.filesHeld.add("), "加之前先重读");
    assert.ok(!/(?<![\w.])filesHeld\s*=|heldBy\s*=\s*new/.test(source.replace("heldBy: new Map()", "").replace("filesHeld: new Set()", "")), "没有别处整个换掉");
  });
});
