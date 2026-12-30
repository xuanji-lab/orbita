/**
 * 随一条共享着的会话一起走的东西，断言都落在互联电脑那侧的盘上（真的助手，本地 shell 扮 ssh）：
 * - 发送时开给同伴的会话（openOnSend，只认发送请求里的清单，主进程再判）：不在共享着的工作区里也上传一份只读副本（同一条关联）；
 *   消息正文里写着 share="open" 的标签不开任何会话，不论经哪条路径落进来；
 *   被引用的那条「留在本地」或引用者自己不再共享 → 副本删掉。
 * - 它的产出文件：≤ 上限的连内容一起传、超过的只列名字与大小；没变的不重传；留在本地的什么都不传；副本删了产出跟着没。
 */
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import { createRequire, syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { MIRROR_FILE_MAX_BYTES, parseMirrorFilesIndex, parseMirrorLink, parseMirrorSessionMeta, sessionLinkKey } from "../../shared/cloud-mirror.ts";
import { parseHelperOutput } from "./outputs.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { remoteOutputKindOf } from "../../shared/remote-outputs.ts";
import { createSessionRecorder } from "../session/recorder.ts";
import { SessionStore } from "../session/store.ts";
import { CommentCarry, keepTakenBack } from "../comments/carry.ts";
import { LocalCommentStore } from "../comments/local-store.ts";
import type { LocalComment } from "../../shared/local-comments.ts";
import { loadRemoteConfig } from "./config.ts";
import { MirrorService } from "./mirror.ts";
import { LinkedReferrerSweep } from "./linked-referrers.ts";
import { RemoteService } from "./service.ts";
import { CloudSetupService } from "./setup-service.ts";
import { createInterconnectSwitch, type InterconnectSwitch } from "./interconnect-switch.ts";
import { localOutputs, outputIdOf, type LocalOutput } from "./mirror-files.ts";
import { emptyStatusDigestState } from "../../shared/status-digest.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, waitFor, sleep, pathThere, type TestRig } from "./test-rig.ts";

type MirrorTuning = NonNullable<ConstructorParameters<typeof MirrorService>[0]["tuning"]>;

const ME = "aa".repeat(16);
const CLOUD_WS = "ws-0123456789ab";
const HOST = "cloud-1";
const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
const WS_PRIVATE = "0b0b0b0b-0000-4000-8000-000000000002";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const S4 = "44444444-4444-4444-8444-444444444444";
const S5 = "55555555-5555-4555-8555-555555555555";

const FAST: Partial<MirrorTuning> = { debounceMs: 20, maxDelayMs: 60, heartbeatMs: 600_000, backoffMs: [80, 160, 320], reconcileMs: 3_600_000 };

function meta(id: string, workspaceId: string | null, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `会话 ${id.slice(0, 4)}`,
    titleSource: "derived",
    stats: null,
    cwd: "/repo/game",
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

function ref(id: string, share: string): string {
  return `<referenced_task id="${id}" title="被引用的" share="${share}" />`;
}

interface Harness {
  rig: TestRig;
  store: SessionStore;
  mirror: MirrorService;
  configPath: string;
  views: CloudLinkView[];
  /** 会话 id → 它的产出（测试直接摆） */
  outputs: Map<string, string[]>;
  calls: string[];
  outputsDir: string;
  /** true = 本地写 meta / 日志时不告诉上传服务（模拟一次它没听到的改动） */
  muted: boolean;
  /** 每次助手调用回来之前调（测试在两步之间插一件事） */
  afterCall: (cmd: string) => Promise<void>;
  /** 上传服务的 onKeepLocal 交给它（测试换成真的评论搬运） */
  onKeepLocal: (id: string, keepLocal: boolean, phase: "before" | "after") => Promise<void>;
  /** 删副本回执里挪开的评论（每次一份） */
  parked: unknown[];
  /** 请助手放回时带的本机状态 */
  keptStates: { thread: string; state: "open" | "done" }[];
  /** 不为 null：本机评论状态读的时候报这个错 */
  keptStatesError: Error | null;
  restoredCalls: number;
  /** 不为 null：comment-restore 这一次回这个助手报错码（扮老助手） */
  restoreFailure: string | null;
  /** 不为 null：这条命令回这个助手报错码（扮老助手 / 助手出错） */
  helperFailure: { cmd: string; code: string } | null;
  /** true = 连不上（ssh 255） */
  offline: boolean;
  /** 删副本之前收回的评论存进这里（真的 LocalCommentStore） */
  localComments: LocalCommentStore;
  /** true = 本机存评论失败（盘满） */
  keepFails: boolean;
  /** true = 存的那一步没报错，重新读盘却一条都确认不了 */
  keepUnconfirmed: boolean;
  /** onChange 每次报的第一条关联的状态，按先后 */
  seen: string[];
  /** 这几条会话的 meta 读不出来（不在索引里、readMeta 回 null），日志照旧在 */
  hiddenMeta: Set<string>;
  /** 这几条会话的日志 stat 出的错不是「不在」（路径里带 NUL：Node 直接拒，同 EACCES / EIO） */
  unstatableLog: Set<string>;
  /** 每次助手调用的命令与参数，按先后 */
  requests: { cmd: string; args: Record<string, unknown> }[];
  /** 助手每次真回的 data（ok 的那些），按先后 */
  replies: { cmd: string; data: unknown }[];
  exec: SshExecutor;
  /**
   * true = 产出走真的 localOutputs：摘要按 outputs 摆，子会话、读不出来的 meta 从真的 SessionStore 来（CHILDREN_UNKNOWN 照真的算）；
   * false = outputs 里摆的就是它的产出
   */
  realOutputs: boolean;
  /** realOutputs 下这几条会话的摘要读不出来（"unknown"） */
  unknownDigests: Set<string>;
  /** 不是 null = 上传服务看的钟（测试拨）；null = 真的钟 */
  clock: number | null;
  /** 上传服务的节奏（restart 之后生效） */
  tuning: typeof FAST;
  /** 等同重启应用：停掉上传服务，新的 SessionStore（重新扫 meta）与新的上传服务，从对账开始 */
  restart: () => Promise<void>;
}

let h: Harness;

async function makeHarness(rigEnv: Record<string, string> = {}): Promise<Harness> {
  const rig = await makeTestRig(rigEnv);
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: CLOUD_WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 }] }));
  const configPath = join(rig.root, "config", "remote.json");
  await mkdir(join(rig.root, "config"), { recursive: true });
  await writeFile(configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
  const outputsDir = join(rig.root, "outputs");
  await mkdir(outputsDir, { recursive: true });
  const harness = {
    rig,
    configPath,
    views: [],
    outputs: new Map(),
    calls: [],
    outputsDir,
    muted: false,
    afterCall: async () => undefined,
    onKeepLocal: async () => undefined,
    parked: [],
    keptStates: [],
    keptStatesError: null,
    restoredCalls: 0,
    restoreFailure: null,
    helperFailure: null,
    offline: false,
    localComments: new LocalCommentStore(join(rig.root, "taken-back-comments.json")),
    keepFails: false,
    keepUnconfirmed: false,
    seen: [],
    hiddenMeta: new Set<string>(),
    unstatableLog: new Set<string>(),
    requests: [],
    replies: [],
    realOutputs: false,
    clock: null,
    tuning: FAST,
    unknownDigests: new Set<string>(),
  } as unknown as Harness;
  const exec: SshExecutor = async (request) => {
    const cmd = helperRequestOf(request)?.cmd;
    if (cmd !== undefined) harness.calls.push(cmd);
    const sent = helperRequestOf(request);
    if (sent !== null) harness.requests.push(sent);
    if (harness.offline) return { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null };
    if (cmd !== undefined && cmd === harness.helperFailure?.cmd) {
      const stdout = `${JSON.stringify({ ok: false, error: { code: harness.helperFailure.code, message: `unknown cmd: ${cmd}` } })}\n`;
      return { code: 1, stdout, stderr: "", timedOut: false, spawnError: null };
    }
    if (cmd === "comment-restore" && harness.restoreFailure !== null) {
      const stdout = `${JSON.stringify({ ok: false, error: { code: harness.restoreFailure, message: "unknown cmd: comment-restore" } })}\n`;
      return { code: 1, stdout, stderr: "", timedOut: false, spawnError: null };
    }
    const result = await rig.exec(request);
    if (cmd !== undefined) {
      const last = result.stdout.trim().split("\n").at(-1) ?? "";
      try {
        const parsed: unknown = JSON.parse(last);
        if (typeof parsed === "object" && parsed !== null && Reflect.get(parsed, "ok") === true) harness.replies.push({ cmd, data: Reflect.get(parsed, "data") });
      } catch {
        // 不是一行 JSON（探测、上传助手本身）：不记
      }
      await harness.afterCall(cmd);
    }
    return result;
  };
  harness.exec = exec;
  let current: MirrorService | null = null;
  const live = (): MirrorService | null => (harness.muted ? null : current);
  const newStore = (): SessionStore =>
    new SessionStore(join(rig.root, "local", "sessions"), undefined, undefined, {
      onRecordAppended: (id) => live()?.onRecordAppended(id),
      onLogReplaced: (id) => live()?.onLogReplaced(id),
      onLogSeeded: (id) => live()?.onLogSeeded(id),
      onRemoved: (id) => live()?.onRemoved(id),
      onMetaWritten: (id) => live()?.onMetaWritten(id),
    });
  const placed = (owner: SessionMeta): Promise<LocalOutput[]> =>
    Promise.all(
      (harness.outputs.get(owner.id) ?? []).map(async (path): Promise<LocalOutput> => {
        const info = await stat(path);
        return { id: outputIdOf(path), name: basename(path), kind: remoteOutputKindOf(path), size: info.size, mtime: Math.floor(info.mtimeMs), by: null, path };
      }),
    );
  const real = (store: SessionStore, owner: SessionMeta): Promise<LocalOutput[]> => {
    const base = emptyStatusDigestState();
    return localOutputs(
      {
        digests: async (ids) => Object.fromEntries(ids.map((id) => [id, harness.unknownDigests.has(id) ? "unknown" : { ...base, outputs: { ...base.outputs, docs: [...(harness.outputs.get(id) ?? [])].reverse() } }])),
        children: async (id) => (await store.list()).filter((entry) => entry.parentId === id),
        roots: async () => [outputsDir],
        unknownChildren: async () => (await store.unreadableMetas()).size > 0,
      },
      owner,
    );
  };
  const build = (store: SessionStore): MirrorService => new MirrorService({
    configPath,
    sessions: {
      list: () => store.list(),
      indexedMeta: (id) => (harness.hiddenMeta.has(id) ? undefined : store.indexedMeta(id)),
      readMeta: async (id) => (harness.hiddenMeta.has(id) ? null : store.readMeta(id)),
      recordPath: (id) => (harness.unstatableLog.has(id) ? `${store.recordPath(id)}\0` : store.recordPath(id)),
      metaPath: (id) => store.metaPath(id),
      assumedLocal: () => store.assumedLocal(),
      unreadableMetas: () => store.unreadableMetas(),
      workbenchPath: (id) => store.workbenchPath(id),
      unknownGuards: () => store.unknownGuards(),
    },
    writer: harness.store,
    hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_PRIVATE,
    clientVersion: "0.0.0-test",
    exec,
    onChange: (views) => {
      harness.views = views;
      if (views[0] !== undefined) harness.seen.push(views[0].state);
    },
    outputs: async (owner) => (harness.realOutputs ? real(store, owner) : placed(owner)),
    onKeepLocal: (id, keepLocal, phase) => harness.onKeepLocal(id, keepLocal, phase),
    comments: {
      parked: (_link, notes) => harness.parked.push(notes),
      states: async () => {
        if (harness.keptStatesError !== null) throw harness.keptStatesError;
        return harness.keptStates;
      },
      restored: () => (harness.restoredCalls += 1),
    },
    takeBack: async (link, notes) => {
      if (harness.keepFails) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      const kept = await keepTakenBack(harness.localComments, notes, link, null);
      return harness.keepUnconfirmed ? new Set<string>() : kept;
    },
    tuning: harness.tuning,
    now: () => harness.clock ?? Date.now(),
  });
  harness.store = newStore();
  harness.mirror = build(harness.store);
  current = harness.mirror;
  harness.restart = async () => {
    await harness.mirror.stop();
    harness.store = newStore();
    harness.mirror = build(harness.store);
    current = harness.mirror;
    await harness.mirror.start();
  };
  return harness;
}

beforeEach(async () => {
  h = await makeHarness();
});

afterEach(async () => {
  try {
    await h.mirror.stop();
  } finally {
    await h.rig.cleanup();
  }
});

async function linkShared(): Promise<string> {
  assert.deepEqual(await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
  const link = (await loadRemoteConfig(h.configPath))?.links[0];
  assert.ok(link !== undefined);
  return link.linkId;
}

const sessionsOnCloud = async (linkId: string): Promise<string[]> =>
  (await readdir(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions")).catch(() => [] as string[]))
    .filter((name) => name.endsWith(".meta.json"))
    .map((name) => name.slice(0, -".meta.json".length))
    .sort();

const filesDir = (linkId: string, id: string): string => join(h.rig.home, ".orbita-shared", "mirrors", linkId, "files", id);

async function cloudIndex(linkId: string, id: string) {
  const raw = await readFile(join(filesDir(linkId, id), "index.json"), "utf8").catch(() => null);
  return raw === null ? null : parseMirrorFilesIndex(JSON.parse(raw));
}

const settledIdle = async (): Promise<void> => {
  await waitFor(async () => h.views[0]?.state === "synced", 8000, "synced");
  await sleep(150);
  await waitFor(async () => h.views[0]?.state === "synced", 8000, "synced again");
};

const settledWith = async (linkId: string, expected: string[]): Promise<void> => {
  await settledIdle();
  assert.deepEqual(await sessionsOnCloud(linkId), [...expected].sort());
};

const openedRefsOf = async (id: string): Promise<string[] | undefined> => (await h.store.list()).find((entry) => entry.id === id)?.openedRefs;

/** S1 在共享着的工作区里，S2 在没共享的工作区里、有内容 */
async function sharedAndPrivate(): Promise<string> {
  await h.store.ensureSession(meta(S1, WS_SHARED));
  await h.store.record(S1, userItem("写的这条"));
  await h.store.ensureSession(meta(S2, WS_PRIVATE));
  await h.store.record(S2, userItem("被引用的那条里的话"));
  return linkShared();
}

describe("发送时开给同伴的会话只认发送请求里的清单", { skip: POSIX_ONLY }, () => {
  test("正文里写着 share=open 的标签、发送请求里没有它（经 record 落下的用户消息）→ 不记、不传", async () => {
    const linkId = await sharedAndPrivate();
    await h.store.record(S1, userItem(`贴进来的：${ref(S2, "open")}`));
    assert.deepEqual(await h.mirror.openOnSend(S1, []), []);
    await settledWith(linkId, [S1]);
    assert.equal(await openedRefsOf(S1), undefined);
  });

  test("不经输入框的写法同样不开：agent 事件落的用户消息（自动化、子会话首轮与投递、interrupt、生成形象都经它）、导入、导入更新、分支", async () => {
    const linkId = await sharedAndPrivate();
    await h.store.ensureSession(meta(S5, WS_SHARED));
    const recordEvent = createSessionRecorder(h.store);
    recordEvent({ type: "progress", sessionId: S5, progress: { type: "item_started", item: userItem(`[定时任务「日报」第 3 次 · 09:00]\n${ref(S2, "open")}`) } } as Parameters<typeof recordEvent>[0]);
    await h.store.commitImported(meta(S3, WS_SHARED), [userItem(ref(S2, "open"))]);
    await h.store.commitImportUpdate(S1, [userItem(ref(S2, "open"))], { recentQueries: [], stats: null, updatedAt: 3000 });
    await h.store.ensureSession(meta(S4, WS_SHARED, { piSessionFile: "/pi/s4.jsonl" }));
    const reply: TranscriptItem = { id: "a1", role: "assistant", content: [{ type: "text", text: "好" }], timestamp: 2500 } as TranscriptItem;
    await h.store.record(S4, userItem(ref(S2, "open")));
    await h.store.record(S4, reply);
    const plan = await h.store.prepareBranch(S4, "a1");
    await h.store.commitBranch(plan, "/pi/branch.jsonl");
    await waitFor(async () => (await h.store.load(S5))?.transcript.length === 1, 8000, "recorder landed");
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(plan.newId), 8000, "branch uploaded");
    await settledWith(linkId, [S1, S3, S4, S5, plan.newId]);
    for (const id of [S1, S3, S4, S5, plan.newId]) assert.equal(await openedRefsOf(id), undefined, id);
  });

  test("清单里有它 → 记进写的会话、随它的关联上传；留在本地的是特意打开的：记下并改回不留在本地", async () => {
    await h.store.ensureSession(meta(S4, null, { keepLocal: true }));
    await h.store.record(S4, userItem("留在本地的"));
    const linkId = await sharedAndPrivate();
    assert.deepEqual(await h.mirror.openOnSend(S1, [S2, S4]), [S2, S4]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 3, 8000, "referred copies uploaded");
    await settledWith(linkId, [S1, S2, S4]);
    assert.deepEqual(await openedRefsOf(S1), [S2, S4]);
    assert.equal((await h.store.list()).find((entry) => entry.id === S4)?.keepLocal, undefined);
  });

  test("私人评论：只经引用开给同伴的会话不带；留在本地、被特意「开给队友」的照共享的规矩带上去，一次", async () => {
    await h.store.ensureSession(meta(S4, WS_SHARED, { keepLocal: true }));
    await h.store.record(S4, userItem("共享工作区里留在本地的"));
    await h.store.ensureSession(meta(S5, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S5, userItem("没共享的工作区里留在本地的"));
    const linkId = await sharedAndPrivate();
    const comments = new LocalCommentStore(join(h.rig.root, "local-comments.json"));
    const anchor = { turn: 1, role: "user" as const, text: "留在本地的", before: "", after: "" };
    for (const id of [S2, S4, S5]) await comments.post({ sessionId: id, text: `只有我看得到：${id.slice(0, 2)}`, anchor });
    const uploads: { workspace: string; entries: LocalComment[] }[] = [];
    const carry = new CommentCarry({
      store: comments,
      remote: {
        commentsOf: async () => null,
        upload: async (workspace, entries) => {
          uploads.push({ workspace, entries: [...entries] });
          return true;
        },
        dropped: () => undefined,
        links: async () => [{ localWorkspaceId: WS_SHARED, linkId, computerId: "c-gpu", cloudWorkspaceId: "ws-0123456789ab", pendingUnlink: false }],
      },
      sessions: () => h.store.list(),
      meta: (id) => h.store.readMeta(id),
    });
    const phases: string[] = [];
    h.onKeepLocal = async (id, keepLocal, phase) => {
      phases.push(`${id.slice(0, 2)}:${String(keepLocal)}:${phase}`);
      await carry.keepLocalChanging(id, keepLocal, phase);
    };
    assert.deepEqual(await h.mirror.openOnSend(S1, [S2, S4, S5]), [S2, S4, S5]);
    assert.deepEqual(phases, ["44:false:before", "44:false:after", "55:false:before", "55:false:after"]);
    assert.deepEqual(uploads.map((upload) => [upload.workspace, upload.entries.map((entry) => entry.sessionId)]), [[WS_SHARED, [S4]]]);
    assert.equal((await comments.list(S4)).length, 0, "传上去了本机这份删掉");
    assert.equal((await comments.list(S2)).length, 1, "经引用开的那条留在本机，只有我看得到");
    assert.equal((await comments.list(S5)).length, 1, "没共享的工作区里那条被打开后也只是经引用的副本");
    assert.equal(await carry.share(WS_SHARED, null), 0, "整个工作区再搬一遍（共享工作区那一步）也不捎上经引用的");
    assert.deepEqual(uploads.length, 1);
    await settledWith(linkId, [S1, S2, S4, S5]);
    const cloudMeta = async (id: string): Promise<Record<string, unknown>> =>
      JSON.parse(await readFile(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${id}.meta.json`), "utf8")) as Record<string, unknown>;
    assert.deepEqual([(await cloudMeta(S2))["referred"], (await cloudMeta(S5))["referred"], "referred" in (await cloudMeta(S4))], [true, true, false]);
  });

  test("经引用传的副本在云端 meta 上标 referred；它后来挪进共享着的工作区 → 只换 meta，标记去掉", async () => {
    const linkId = await sharedAndPrivate();
    const cloudMeta = async (id: string): Promise<Record<string, unknown>> =>
      JSON.parse(await readFile(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${id}.meta.json`), "utf8")) as Record<string, unknown>;
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledWith(linkId, [S1, S2]);
    assert.equal((await cloudMeta(S2))["referred"], true);
    assert.equal("referred" in (await cloudMeta(S1)), false);
    const generation = (await cloudMeta(S2))["generation"];
    await h.store.relocate(S2, WS_SHARED, "/repo");
    await waitFor(async () => !("referred" in (await cloudMeta(S2))), 8000, "mark dropped");
    assert.equal((await cloudMeta(S2))["generation"], generation);
  });

  test("经引用传的副本整份换代（日志被改写）：换代那一步就带着 referred，中途读者一刻也看不到它没标记", async () => {
    const linkId = await sharedAndPrivate();
    const metaPath = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${S2}.meta.json`);
    const cloudMeta = async (): Promise<Record<string, unknown> | null> =>
      readFile(metaPath, "utf8").then((raw) => JSON.parse(raw) as Record<string, unknown>, () => null);
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledWith(linkId, [S1, S2]);
    const generation = (await cloudMeta())?.["generation"];
    const seen: unknown[] = [];
    let watching = true;
    const watcher = (async () => {
      while (watching) {
        const current = await cloudMeta();
        if (current !== null && current["generation"] !== generation) seen.push(current["referred"]);
        await sleep(1);
      }
    })();
    const path = join(h.rig.root, "local", "sessions", `${S2}.jsonl`);
    const original = await readFile(path, "utf8");
    await writeFile(path, original.replace("被引用的那条里的话", "被改写过的那条的话"), "utf8");
    await h.store.record(S2, userItem("再来一句"));
    await waitFor(async () => (await cloudMeta())?.["generation"] !== generation, 8000, "regenerated");
    await settledWith(linkId, [S1, S2]);
    watching = false;
    await watcher;
    assert.ok(seen.length > 0);
    assert.deepEqual([...new Set(seen)], [true]);
  });

  test("清单里过不了主进程再判的丢掉：写的会话本身、子会话、不存在的；写的会话此刻不共享时整张清单作废", async () => {
    const linkId = await sharedAndPrivate();
    await h.store.ensureSession(meta(S3, WS_PRIVATE, { parentId: S2 }));
    await h.store.ensureSession(meta(S5, WS_PRIVATE));
    assert.deepEqual(await h.mirror.openOnSend(S1, [S1, S3, "99999999-9999-4999-8999-999999999999"]), []);
    assert.deepEqual(await h.mirror.openOnSend(S5, [S2]), [], "S5 不在共享着的工作区里");
    await h.store.setKeepLocal(S1, true);
    assert.deepEqual(await h.mirror.openOnSend(S1, [S2]), [], "S1 刚改成留在本地");
    await settledWith(linkId, []);
    assert.equal(await openedRefsOf(S1), undefined);
    assert.equal(await openedRefsOf(S5), undefined);
  });

  test("被引用的那条「留在本地」→ 互联电脑上的副本删掉；再改回不留在本地 → 又传上去", async () => {
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await h.store.setKeepLocal(S2, true);
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S2), 8000, "taken back");
    assert.deepEqual(await sessionsOnCloud(linkId), [S1]);
    await h.store.setKeepLocal(S2, false);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "opened again");
  });

  test("引用者自己留在本地 → 它与它开的会话都从互联电脑上删掉", async () => {
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await h.store.setKeepLocal(S1, true);
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "both removed");
  });

  test("引用者的 meta 被换成不再记着它（上传服务没听到那次改动）→ 下一次同步按盘上的 meta 删掉副本", async () => {
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledIdle();
    h.muted = true;
    await h.store.commitImported(meta(S1, WS_SHARED), []);
    h.muted = false;
    await h.store.record(S2, userItem("又说了一句"));
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy removed");
    assert.deepEqual(await sessionsOnCloud(linkId), [S1]);
  });

  test("重启之后（只靠盘上的 openedRefs）照样知道该传它，不删它", async () => {
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledIdle();
    await h.mirror.stop();
    await h.mirror.start();
    await sleep(400);
    await settledIdle();
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort());
  });
});

describe("经引用开给队友的会话：副本删了，队友写在上面的评论挪开、回给主人；再传上来放回", { skip: POSIX_ONLY }, () => {
  const SAM = "bb".repeat(16);
  const ANCHOR = { turn: 1, role: "user", text: "被引用的那条里的话", before: "", after: "" };

  async function helper<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
    return callHelper<T>(h.rig.exec, "local", await ensureHelper(h.rig.exec, "local"), { cmd, args });
  }

  async function withSam(): Promise<void> {
    await writeFile(
      join(h.rig.home, ".orbita-shared", "people.json"),
      JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }, { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 }] }),
    );
  }

  async function listed(): Promise<{ id: string; from: string; link?: string; state: string; doneBy: string | null }[]> {
    const data = await helper<{ notes: { items?: { id: string; from: string; link?: string; state: string; doneBy: string | null }[] } }>("list", { identityId: ME });
    return data.notes.items ?? [];
  }

  async function quotedWithComment(): Promise<{ linkId: string; root: string }> {
    await withSam();
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledIdle();
    const root = (await helper<{ id: string }>("comment-post", { identityId: SAM, workspaceId: CLOUD_WS, about: S2, link: linkId, text: "队友的评论", anchor: ANCHOR })).id;
    return { linkId, root };
  }

  test("被引用的那条留在本地：副本删了，队友那边 list 里没有了，主人拿到整串；改回来：同一个 id、同一个作者放回，只请一次", async () => {
    const { linkId, root } = await quotedWithComment();
    await h.store.setKeepLocal(S2, true);
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S2), 8000, "taken back");
    await waitFor(async () => h.parked.length > 0, 8000, "parked handed over");
    const handed = h.parked.flat() as { id: string; from: string }[];
    assert.deepEqual(handed.map((n) => [n.id, n.from]), [[root, SAM]]);
    assert.deepEqual(await listed(), []);
    const before = h.calls.filter((c) => c === "comment-restore").length;
    await h.store.setKeepLocal(S2, false);
    await waitFor(async () => (await listed()).some((n) => n.id === root), 8000, "restored");
    const back = (await listed()).find((n) => n.id === root);
    assert.equal(back?.from, SAM);
    assert.equal(back?.link, linkId);
    assert.ok(h.restoredCalls >= 1);
    await settledIdle();
    const after = h.calls.filter((c) => c === "comment-restore").length;
    await h.store.record(S2, userItem("又说了一句"));
    await sleep(300);
    await settledIdle();
    assert.equal(h.calls.filter((c) => c === "comment-restore").length, after, "副本一直在：不再请");
    assert.ok(after > before);
  });

  test("引用者留在本地再改回：放回时带上主人在本机改过的状态", async () => {
    const { linkId, root } = await quotedWithComment();
    await h.store.setKeepLocal(S1, true);
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "both removed");
    h.keptStates = [{ thread: root, state: "done" }];
    await h.store.setKeepLocal(S1, false);
    await waitFor(async () => (await listed()).some((n) => n.id === root), 8000, "restored");
    const back = (await listed()).find((n) => n.id === root);
    assert.equal(back?.state, "done");
    assert.equal(back?.doneBy, ME);
  });

  test("放回时本机评论的状态读不出来：这一轮不请（不拿空状态去请、不记作请过）；读得出来之后下一次同步带着改过的状态放回", async () => {
    const { linkId, root } = await quotedWithComment();
    await h.store.setKeepLocal(S1, true);
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "both removed");
    h.keptStates = [{ thread: root, state: "done" }];
    h.keptStatesError = Object.assign(new Error("EACCES: permission denied, open 'kept-comments.json'"), { code: "EACCES", syscall: "open" });
    const before = h.calls.filter((c) => c === "comment-restore").length;
    await h.store.setKeepLocal(S1, false);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "copies back");
    await settledIdle();
    assert.equal(h.views[0]?.state, "synced");
    assert.equal(h.calls.filter((c) => c === "comment-restore").length, before, "状态读不出来：不请");
    assert.ok(!(await listed()).some((n) => n.id === root));
    await h.store.record(S1, userItem("又一句"));
    await sleep(300);
    await settledIdle();
    assert.equal(h.calls.filter((c) => c === "comment-restore").length, before, "第二次也不请");
    h.keptStatesError = null;
    await h.store.record(S1, userItem("再一句"));
    await waitFor(async () => (await listed()).some((n) => n.id === root), 8000, "restored after the states read again");
    const back = (await listed()).find((n) => n.id === root);
    assert.equal(back?.state, "done", "带着主人改过的状态");
  });

  test("停止共享：回执里同样带着挪开的那串", async () => {
    const { root } = await quotedWithComment();
    const before = h.parked.length;
    await h.mirror.unlink({ localWorkspaceId: WS_SHARED });
    assert.ok(h.parked.length > before);
    assert.deepEqual((h.parked.at(-1) as { id: string }[]).map((n) => n.id), [root]);
  });

  test("助手不认 comment-restore（老助手）：副本照常传、关联照常 synced，这条副本在的期间不再请", async () => {
    h.restoreFailure = "unknown-command";
    await withSam();
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledIdle();
    assert.equal(h.views[0]?.state, "synced");
    const asked = h.calls.filter((c) => c === "comment-restore").length;
    assert.equal(asked, 1);
    await h.store.record(S2, userItem("又说了一句"));
    await sleep(300);
    await settledIdle();
    assert.equal(h.calls.filter((c) => c === "comment-restore").length, asked);
  });

  test("comment-restore 回 unreadable（那边 parked-comments.json 坏了）：关联报坏了、不记作请过；修好后再请一次就照常 synced", async () => {
    h.restoreFailure = "unreadable";
    await withSam();
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await waitFor(async () => h.views[0]?.state === "failing", 8000, "failing while the parked file is damaged");
    assert.equal(h.views[0]?.failure?.reason, "damaged");
    const asked = h.calls.filter((c) => c === "comment-restore").length;
    h.restoreFailure = null;
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(async () => h.views[0]?.state === "synced", 8000, "synced once the file is repaired");
    assert.ok(h.calls.filter((c) => c === "comment-restore").length > asked, "asked again after the repair");
  });

  test("mirror-push 回 unreadable（那边 link.json 坏了）：整条关联报坏了，不把会话一条条隔离掉；修好后照常传上去", async () => {
    h.helperFailure = { cmd: "mirror-push", code: "unreadable" };
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("写的这条"));
    const linkId = await linkShared();
    await waitFor(async () => h.views[0]?.state === "failing", 8000, "failing while link.json is damaged");
    assert.equal(h.views[0]?.failure?.reason, "damaged");
    assert.equal(h.calls.filter((c) => c === "mirror-push").length, 1, "one link-level push, no per-session retries");
    h.helperFailure = null;
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S1), 8000, "uploaded once repaired");
  });
});

describe("产出文件随副本上传", { skip: POSIX_ONLY }, () => {
  test("≤ 上限的连内容传上去、超过的只列名字与大小；没变的下一轮一份都不重传；改了的重传", async () => {
    const small = join(h.outputsDir, "report.md");
    const big = join(h.outputsDir, "sampling.mp4");
    await writeFile(small, "# 第一版\n");
    await writeFile(big, "");
    await truncate(big, MIRROR_FILE_MAX_BYTES + 1);
    h.outputs.set(S1, [small, big]);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    const linkId = await linkShared();
    await h.store.record(S1, userItem("做报告"));
    await waitFor(async () => (await cloudIndex(linkId, S1)) !== null, 8000, "files index written");
    const index = await cloudIndex(linkId, S1);
    assert.deepEqual(index?.files.map((file) => [file.name, file.size, file.sha256 === null]), [
      ["report.md", Buffer.byteLength("# 第一版\n"), false],
      ["sampling.mp4", MIRROR_FILE_MAX_BYTES + 1, true],
    ]);
    const blobs = (await readdir(filesDir(linkId, S1))).filter((name) => name !== "index.json");
    assert.deepEqual(blobs, [createHash("sha256").update("# 第一版\n").digest("hex")], "大的那份没有内容");
    await settledIdle();
    h.calls.length = 0;
    await h.store.record(S1, userItem("再说一句"));
    await sleep(500);
    await settledIdle();
    assert.equal(h.calls.includes("mirror-file-put"), false, "没变的不重传");
    assert.equal(h.calls.includes("mirror-files-set"), false, "index 一样不重写");
    await writeFile(small, "# 第二版，长一点\n");
    await utimes(small, new Date(), new Date(Date.now() + 5000));
    await h.store.record(S1, userItem("改了报告"));
    await waitFor(async () => (await cloudIndex(linkId, S1))?.files[0]?.size === Buffer.byteLength("# 第二版，长一点\n"), 8000, "re-uploaded");
    const after = (await readdir(filesDir(linkId, S1))).filter((name) => name !== "index.json");
    assert.deepEqual(after, [createHash("sha256").update("# 第二版，长一点\n").digest("hex")], "旧的一份删掉");
  });

  describe("一份产出这一轮没传成（读不出来、打不开、被拒）：别的照传；到点在一次普通的运行里再试，不靠新记录、不重启；一直不成就每等一档试一次", () => {
    const fsc = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
    const realStream = fsc.createReadStream;
    const realOpen = fsp.open;
    const tries = { count: 0 };
    const eio = (path: string): Error => Object.assign(new Error(`EIO: i/o error, read '${path}'`), { code: "EIO", syscall: "read", path });
    /** hash = 算 sha256 时读不出来；open = 算得出、上传时打不开 */
    const breakFile = (path: string, at: "hash" | "open"): void => {
      tries.count = 0;
      fsc.createReadStream = ((target: Parameters<typeof realStream>[0], options?: Parameters<typeof realStream>[1]) => {
        if (String(target) !== path) return realStream(target, options);
        if (at === "open") return realStream(target, options);
        tries.count += 1;
        const stream = realStream(target, options);
        queueMicrotask(() => stream.destroy(eio(path)));
        return stream;
      }) as typeof realStream;
      fsp.open = (async (...args: Parameters<typeof realOpen>) => {
        if (String(args[0]) === path && at === "open") {
          tries.count += 1;
          throw eio(path);
        }
        return realOpen(...args);
      }) as typeof realOpen;
      syncBuiltinESMExports();
    };
    const mendFile = (): void => {
      fsc.createReadStream = realStream;
      fsp.open = realOpen;
      syncBuiltinESMExports();
    };
    afterEach(mendFile);
    const wait = FAST.backoffMs?.at(-1) ?? 0;
    const names = async (linkId: string): Promise<string[]> => ((await cloudIndex(linkId, S1))?.files ?? []).map((file) => file.name).sort();
    /** 别的会话记一条 = 一次普通的运行（S1 自己没有新记录、钟不动就不该对它的产出） */
    let poke = 0;
    const ordinaryRun = async (): Promise<void> => {
      poke += 1;
      await h.store.record(S3, userItem(`别处的一句 ${String(poke)}`));
      await settledIdle();
    };

    for (const at of ["hash", "open"] as const) test(`${at === "hash" ? "算 sha256 时读不出来" : "上传时打不开"}：第一轮只传另一份、这一份到点再试；连着三档都不成就试三次、关联每次都回到已同步；好了以后下一档传上去，之后不再试`, async () => {
      assert.ok(wait > 0);
      h.clock = 1_000_000;
      const first = join(h.outputsDir, "first.md");
      const second = join(h.outputsDir, "second.md");
      await writeFile(first, "第一份");
      await writeFile(second, "第二份");
      h.outputs.set(S1, [first, second]);
      await h.store.ensureSession(meta(S1, WS_SHARED));
      await h.store.ensureSession(meta(S3, WS_SHARED));
      breakFile(second, at);
      const warned = mock.method(console, "warn", () => undefined);
      try {
        const linkId = await linkShared();
        await h.store.record(S1, userItem("做两份"));
        await waitFor(async () => (await names(linkId)).includes("first.md"), 8000, "first.md uploaded");
        await settledIdle();
        assert.deepEqual(await names(linkId), ["first.md"], "第一轮：读不出来的那份不传，另一份照传");
        const base = tries.count;
        assert.ok(base >= 1, "第一轮（副本上去时、记那一条时）试过");
        await ordinaryRun();
        await ordinaryRun();
        assert.equal(tries.count, base, "没到点：普通的运行不碰它");
        for (const period of [1, 2, 3]) {
          h.clock += wait;
          await ordinaryRun();
          assert.equal(tries.count, base + period, `第 ${String(period)} 档：试了一次`);
          assert.equal(h.views[0]?.state, "synced", `第 ${String(period)} 档：关联回到已同步`);
          await ordinaryRun();
          assert.equal(tries.count, base + period, `第 ${String(period)} 档：这一档里只试一次`);
        }
        assert.deepEqual(await names(linkId), ["first.md"]);
        assert.equal(warned.mock.calls.filter((call) => String(call.arguments[0]).includes("份产出这一轮读不出来")).length, 1, "日志只记一笔");
        mendFile();
        h.clock += wait;
        await ordinaryRun();
        await waitFor(async () => (await names(linkId)).includes("second.md"), 8000, "second.md uploaded once readable");
        assert.deepEqual(await names(linkId), ["first.md", "second.md"], "好了以后在普通的运行里传上去");
        h.calls.length = 0;
        h.clock += wait * 3;
        await ordinaryRun();
        assert.ok(!h.calls.includes("mirror-file-put") && !h.calls.includes("mirror-files-set"), "传上去以后不再试");
      } finally {
        warned.mock.restore();
      }
    });

    test("这条会话做完了、别处也没动（没有新记录、不到对账、只有钟走过再试的时候）：心跳那一轮自己把它传上去；一直读不出来就每档一次，中间的心跳不碰它、关联一直是已同步", async () => {
      h.tuning = { ...FAST, heartbeatMs: 60 };
      await h.restart();
      h.clock = 1_000_000;
      const first = join(h.outputsDir, "first.md");
      const second = join(h.outputsDir, "second.md");
      await writeFile(first, "第一份");
      await writeFile(second, "第二份");
      h.outputs.set(S1, [first, second]);
      await h.store.ensureSession(meta(S1, WS_SHARED));
      breakFile(second, "hash");
      const warned = mock.method(console, "warn", () => undefined);
      /** 等心跳真跑过 n 轮（每轮心跳推一次空的 mirror-push），不睡固定的时间 */
      const heartbeats = async (n: number): Promise<void> => {
        const pushes = (): number => h.calls.filter((cmd) => cmd === "mirror-push").length;
        const start = pushes();
        await waitFor(async () => pushes() >= start + n, 8000, `${String(n)} heartbeats`);
      };
      try {
        const linkId = await linkShared();
        await h.store.record(S1, userItem("做两份"));
        await waitFor(async () => (await names(linkId)).includes("first.md"), 8000, "first.md uploaded");
        await settledIdle();
        const base = tries.count;
        assert.ok(base >= 1);
        await heartbeats(2);
        assert.equal(tries.count, base, "没到点：心跳不碰它");
        for (const period of [1, 2, 3]) {
          h.clock += wait;
          await waitFor(async () => tries.count === base + period, 8000, `tried by a heartbeat in period ${String(period)}`);
          await heartbeats(2);
          assert.equal(tries.count, base + period, `第 ${String(period)} 档只试一次`);
          assert.equal(h.views[0]?.state, "synced", `第 ${String(period)} 档：关联是已同步`);
        }
        assert.deepEqual(await names(linkId), ["first.md"]);
        mendFile();
        h.clock += wait;
        await waitFor(async () => (await names(linkId)).includes("second.md"), 8000, "second.md uploaded by a heartbeat once readable");
        h.calls.length = 0;
        h.clock += wait * 3;
        await heartbeats(2);
        assert.ok(!h.calls.includes("mirror-file-put") && !h.calls.includes("mirror-files-set"), "传上去以后不再试");
      } finally {
        warned.mock.restore();
      }
    });

    test("子会话的摘要读不出来：父会话自己改了的 a.md 照传，子会话的那一项留着；修好后不用父会话再写，心跳那一轮把子会话的新产出补上", async () => {
      h.tuning = { ...FAST, heartbeatMs: 60 };
      await h.restart();
      h.realOutputs = true;
      h.clock = 1_000_000;
      const a = join(h.outputsDir, "a.md");
      const kidFile = join(h.outputsDir, "kid.md");
      const kidLater = join(h.outputsDir, "kid-later.md");
      await writeFile(a, "父的第一版");
      await writeFile(kidFile, "子的");
      h.outputs.set(S1, [a]);
      h.outputs.set(S3, [kidFile]);
      await h.store.ensureSession(meta(S1, WS_SHARED));
      await h.store.ensureSession(meta(S3, WS_SHARED, { parentId: S1 }));
      const linkId = await linkShared();
      await h.store.record(S1, userItem("做"));
      await waitFor(async () => (await names(linkId)).length === 2, 8000, "both outputs listed");
      await settledIdle();
      const warned = mock.method(console, "warn", () => undefined);
      try {
        h.unknownDigests.add(S3);
        await writeFile(a, "父的第二版，长一点");
        await utimes(a, new Date(), new Date(Date.now() + 5000));
        await writeFile(kidLater, "子后来的");
        h.outputs.set(S3, [kidFile, kidLater]);
        await h.store.record(S1, userItem("父改了 a.md"));
        await waitFor(async () => (await cloudIndex(linkId, S1))?.files.find((file) => file.name === "a.md")?.size === Buffer.byteLength("父的第二版，长一点"), 8000, "the parent's own change uploaded");
        await settledIdle();
        assert.deepEqual(await names(linkId), ["a.md", "kid.md"], "子会话的那一项留着，子会话后来的不知道");
        assert.equal(h.views[0]?.state, "synced");
        h.unknownDigests.delete(S3);
        h.clock += wait;
        await waitFor(async () => (await names(linkId)).includes("kid-later.md"), 8000, "the child's new output picked up by a heartbeat, no new record");
        assert.deepEqual(await names(linkId), ["a.md", "kid-later.md", "kid.md"]);
      } finally {
        warned.mock.restore();
      }
    });

    test("助手拒了这一份的上传：这一条到点再试、每档一次，关联回到已同步；助手好了以后两份都传上去", async () => {
      h.clock = 1_000_000;
      const first = join(h.outputsDir, "first.md");
      await writeFile(first, "第一份");
      h.outputs.set(S1, [first]);
      await h.store.ensureSession(meta(S1, WS_SHARED));
      await h.store.ensureSession(meta(S3, WS_SHARED));
      const warned = mock.method(console, "warn", () => undefined);
      try {
        const linkId = await linkShared();
        h.helperFailure = { cmd: "mirror-file-put", code: "bad-digest" };
        await h.store.record(S1, userItem("做一份"));
        await waitFor(async () => h.calls.includes("mirror-file-put"), 8000, "tried the put");
        await settledIdle();
        const puts = (): number => h.calls.filter((cmd) => cmd === "mirror-file-put").length;
        const base = puts();
        await ordinaryRun();
        assert.equal(puts(), base, "没到点不再试");
        for (const period of [1, 2]) {
          h.clock += wait;
          await ordinaryRun();
          assert.equal(puts(), base + period, `第 ${String(period)} 档试一次`);
          assert.equal(h.views[0]?.state, "synced");
        }
        h.helperFailure = null;
        const second = join(h.outputsDir, "second.md");
        await writeFile(second, "第二份");
        h.outputs.set(S1, [first, second]);
        h.clock += wait;
        await ordinaryRun();
        await waitFor(async () => (await names(linkId)).length === 2, 8000, "both uploaded");
        assert.deepEqual(await names(linkId), ["first.md", "second.md"]);
      } finally {
        warned.mock.restore();
      }
    });
  });

  test("对账（立即同步、重启）之后什么都没变：下一次照常同步一份产出都不重传、index 不重写", async () => {
    const small = join(h.outputsDir, "report.md");
    await writeFile(small, "# 报告\n");
    h.outputs.set(S1, [small]);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    const linkId = await linkShared();
    await h.store.record(S1, userItem("做报告"));
    await waitFor(async () => (await cloudIndex(linkId, S1)) !== null, 8000, "files index written");
    await settledIdle();
    for (const [how, reconcile] of [
      ["立即同步", () => h.mirror.syncNow({ localWorkspaceId: WS_SHARED })],
      ["重启", () => h.restart()],
    ] as const) {
      h.calls.length = 0;
      await reconcile();
      await settledIdle();
      assert.ok(h.calls.includes("mirror-state"), `${how}：对过账`);
      await h.store.record(S1, userItem(`${how}之后又一句`));
      await waitFor(async () => h.calls.includes("mirror-push"), 8000, "the ordinary run happened");
      await settledIdle();
      assert.equal(h.calls.includes("mirror-file-put"), false, `${how}：没变的不重传（${h.calls.join(",")}）`);
      assert.equal(h.calls.includes("mirror-files-set"), false, `${how}：index 一样不重写（${h.calls.join(",")}）`);
    }
  });

  test("子会话的 meta 坏了、应用重启：子会话的产出仍在互联电脑上、仍在 index 里，父会话的照传；修好后照常收：子会话删掉的那份从 index 去掉", async () => {
    h.realOutputs = true;
    const mine = join(h.outputsDir, "mine.md");
    const kidFile = join(h.outputsDir, "kid.md");
    await writeFile(mine, "主的");
    await writeFile(kidFile, "子的");
    h.outputs.set(S1, [mine]);
    h.outputs.set(S2, [kidFile]);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED, { parentId: S1 }));
    const linkId = await linkShared();
    await h.store.record(S1, userItem("做报告"));
    await waitFor(async () => (await cloudIndex(linkId, S1))?.files.length === 2, 8000, "both outputs indexed");
    await settledIdle();
    const kidId = outputIdOf(await realpath(kidFile));
    const kidBlob = (await cloudIndex(linkId, S1))?.files.find((entry) => entry.id === kidId)?.sha256;
    assert.ok(typeof kidBlob === "string");
    const kidMetaPath = h.store.metaPath(S2);
    const kidMeta = await readFile(kidMetaPath, "utf8");
    await writeFile(kidMetaPath, "{坏了");
    await h.restart();
    assert.deepEqual([...(await h.store.unreadableMetas())], [S2]);
    await writeFile(mine, "主的，改过");
    await utimes(mine, new Date(), new Date(Date.now() + 5000));
    await h.store.record(S1, userItem("改了"));
    await waitFor(async () => (await cloudIndex(linkId, S1))?.files.some((entry) => entry.name === "mine.md" && entry.size === Buffer.byteLength("主的，改过")) === true, 8000, "parent output updated");
    await settledIdle();
    const during = await cloudIndex(linkId, S1);
    assert.ok(during?.files.some((entry) => entry.id === kidId), "子会话那一项留在 index 里");
    await stat(join(filesDir(linkId, S1), kidBlob));
    await writeFile(kidMetaPath, kidMeta);
    await rm(kidFile);
    await h.store.record(S1, userItem("修好了"));
    await waitFor(async () => (await cloudIndex(linkId, S1))?.files.every((entry) => entry.id !== kidId) === true, 8000, "the child's deleted output cleaned once its meta reads again");
    await assert.rejects(stat(join(filesDir(linkId, S1), kidBlob)));
  });

  test("守卫：助手真回的每一种形状，都过一遍客户端真用的解析（不靠桩出来的回执）", async () => {
    const small = join(h.outputsDir, "a.md");
    const big = join(h.outputsDir, "b.mp4");
    await writeFile(small, "a");
    await writeFile(big, "");
    await truncate(big, MIRROR_FILE_MAX_BYTES + 1);
    h.outputs.set(S1, [small, big]);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    const linkId = await linkShared();
    await h.store.record(S1, userItem("x"));
    await waitFor(async () => (await cloudIndex(linkId, S1))?.files.length === 2, 8000, "index written");
    await settledIdle();
    const onDisk = await cloudIndex(linkId, S1);
    const dataOf = (cmd: string): unknown[] => h.replies.filter((reply) => reply.cmd === cmd).map((reply) => reply.data);
    const field = (data: unknown, key: string): unknown => (typeof data === "object" && data !== null ? Reflect.get(data, key) : undefined);
    // mirror-link → link（mirror.ts link()）
    assert.ok(dataOf("mirror-link").length > 0 && dataOf("mirror-link").every((data) => parseMirrorLink(field(data, "link")) !== null));
    // mirror-push → results[].meta（parsePushResult → copyOf）
    const metas = dataOf("mirror-push").flatMap((data) => (Array.isArray(field(data, "results")) ? (field(data, "results") as unknown[]) : [])).map((result) => field(result, "meta"));
    assert.ok(metas.length > 0 && metas.every((raw) => parseMirrorSessionMeta(raw) !== null));
    // mirror-file-put → done / partBytes（uploadFile）
    assert.ok(dataOf("mirror-file-put").some((data) => field(data, "done") === true));
    // mirror-files-set → files（syncSessionFiles 收回执）：助手回的是条目数组
    const setReply = field(dataOf("mirror-files-set").at(-1), "files");
    assert.ok(Array.isArray(setReply));
    assert.deepEqual(parseMirrorFilesIndex({ v: 1, files: setReply }), onDisk);
    // mirror-state → sessions[]（reconcile 的 copyOf）与 files[sid]（reconcile 的 cloudFiles）
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settledIdle();
    const state = dataOf("mirror-state").at(-1);
    const sessions = field(state, "sessions");
    assert.ok(Array.isArray(sessions) && sessions.length === 1 && sessions.every((raw) => parseMirrorSessionMeta(raw) !== null));
    const entries = field(field(state, "files"), S1);
    assert.ok(Array.isArray(entries), "助手回的 files[sid] 是条目数组，不是 {v, files}");
    assert.deepEqual(parseMirrorFilesIndex(Array.isArray(entries) ? { v: 1, files: entries } : entries), onDisk);
    // files（读者那一侧，outputs.ts）→ 条目数组，每项 parseHelperOutput 认得
    const listed = await callHelper<{ files: unknown[] }>(h.rig.exec, "local", await ensureHelper(h.rig.exec, "local"), { cmd: "files", args: { sessionId: S1, mirror: { linkId, cloudWorkspaceId: CLOUD_WS } } });
    assert.deepEqual(listed.files.map((raw) => parseHelperOutput(raw, 0)?.id).sort(), (onDisk?.files ?? []).map((entry) => entry.id).sort());
    // comment-collect / mirror-remove（removeTakingBack / handParked）
    await h.store.setKeepLocal(S1, true);
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "copy taken back");
    await waitFor(async () => dataOf("mirror-remove").length > 0 && dataOf("comment-collect").length > 0, 8000, "the helper's replies to the take-back are in");
    const collected = dataOf("comment-collect").at(-1);
    assert.ok(Array.isArray(field(collected, "notes")) && Array.isArray(field(collected, "referred")));
    const removed = dataOf("mirror-remove").at(-1);
    assert.ok(removed !== undefined && (field(removed, "parked") === undefined || Array.isArray(field(removed, "parked"))));
  });

  test("留在本地的会话：副本与产出都不传；副本删了（改成留在本地）产出目录跟着没", async () => {
    const small = join(h.outputsDir, "a.md");
    await writeFile(small, "a");
    h.outputs.set(S1, [small]);
    h.outputs.set(S2, [small]);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED, { keepLocal: true }));
    const linkId = await linkShared();
    await h.store.record(S1, userItem("x"));
    await h.store.record(S2, userItem("私密"));
    await waitFor(async () => (await cloudIndex(linkId, S1)) !== null, 8000, "files of S1");
    await settledIdle();
    await assert.rejects(stat(filesDir(linkId, S2)));
    await h.store.setKeepLocal(S1, true);
    // 助手先删 meta（读者立刻看不到）、再删日志与产出：等它整个删完
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0 && !(await pathThere(filesDir(linkId, S1))), 8000, "copy and its files removed");
  });

  test("副本这一轮刚推上去、还没传产出时会话被改成留在本地 → 这一轮的产出一份都不传", async () => {
    const small = join(h.outputsDir, "late.md");
    await writeFile(small, "改成留在本地之前做的");
    await h.store.ensureSession(meta(S1, WS_SHARED));
    const linkId = await linkShared();
    await h.store.record(S1, userItem("x"));
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S1), 8000, "copy uploaded");
    await settledIdle();
    h.outputs.set(S1, [small]);
    h.calls.length = 0;
    let fired = false;
    h.afterCall = async (cmd) => {
      if (cmd !== "mirror-push" || fired) return;
      fired = true;
      await h.store.setKeepLocal(S1, true);
    };
    await h.store.record(S1, userItem("y"));
    await waitFor(async () => fired && (await sessionsOnCloud(linkId)).length === 0, 8000, "copy taken back");
    await settledIdle();
    assert.equal(h.calls.includes("mirror-file-put"), false, h.calls.join(","));
    assert.equal(h.calls.includes("mirror-files-set"), false, h.calls.join(","));
  });

  test("被引用而开给同伴的会话：它的产出也一起传", async () => {
    const small = join(h.outputsDir, "notes.md");
    await writeFile(small, "笔记");
    h.outputs.set(S2, [small]);
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await cloudIndex(linkId, S2))?.files[0]?.name === "notes.md", 8000, "referred files uploaded");
  });
});

describe("老客户端 / 老助手", { skip: POSIX_ONLY }, () => {
  test("老助手不认识 mirror-files-set（unknown-command）：会话照常上传，关联不报错", async () => {
    const small = join(h.outputsDir, "a.md");
    await writeFile(small, "a");
    h.outputs.set(S1, [small]);
    // 把助手换成「老」的：产出相关的命令一律 unknown-command
    const helperDir = join(h.rig.home, ".orbita-shared", "bin");
    await h.store.ensureSession(meta(S1, WS_SHARED));
    const linkId = await linkShared();
    await h.store.record(S1, userItem("x"));
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S1), 8000, "copy uploaded");
    await settledIdle();
    for (const name of await readdir(helperDir)) {
      if (!name.endsWith(".py")) continue;
      const path = join(helperDir, name);
      const source = await readFile(path, "utf8");
      // 原子换（同助手上传的做法）：在跑的那一次不会读到半份
      await writeFile(`${path}.tmp`, source.replace('"mirror-files-set": cmd_mirror_files_set,', "").replace('if cmd == "mirror-file-put":', 'if cmd == "mirror-file-put-disabled":'));
      await rename(`${path}.tmp`, path);
    }
    await writeFile(small, "改过的产出");
    await utimes(small, new Date(), new Date(Date.now() + 5000));
    const syncedBefore = h.views[0]?.syncedAt ?? 0;
    h.calls.length = 0;
    await h.store.record(S1, userItem("y"));
    await waitFor(async () => h.calls.includes("mirror-file-put"), 8000, "file upload attempted on the old helper");
    await waitFor(async () => h.views[0]?.state === "synced" && (h.views[0]?.syncedAt ?? 0) > syncedBefore, 8000, "link synced despite the old helper");
    assert.equal(h.views[0]?.failure, null);
    assert.deepEqual(await sessionsOnCloud(linkId), [S1]);
    const tries = h.calls.filter((cmd) => cmd === "mirror-file-put").length;
    await sleep(500);
    assert.equal(h.calls.filter((cmd) => cmd === "mirror-file-put").length, tries, "不认识就不再反复试");
  });
});

describe("互联电脑上的会话里引用的本机会话（planOpenOnLinked）", { skip: POSIX_ONLY }, () => {
  const referrer = `${HOST}/99999999-9999-4999-8999-999999999999`;

  test("开给那台的队友：commit 之前什么都不传；commit 之后经通往那台的关联上传、记在被引用那条上；留在本地的改回不留", async () => {
    await h.store.ensureSession(meta(S4, null, { keepLocal: true }));
    await h.store.record(S4, userItem("留在本地的"));
    const linkId = await sharedAndPrivate();
    const plan = await h.mirror.planOpenOnLinked({ computerId: HOST, referrer, id: S4, open: true });
    assert.ok(plan !== null);
    assert.equal((await h.store.list()).find((entry) => entry.id === S4)?.keepLocal, true, "planning alone changes nothing");
    await settledWith(linkId, [S1]);
    await plan.commit();
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S4), 8000, "referred copy uploaded");
    await settledWith(linkId, [S1, S4]);
    const after = (await h.store.list()).find((entry) => entry.id === S4);
    assert.equal(after?.keepLocal, undefined);
    assert.deepEqual(after?.openedOnLinks, [{ linkId, by: [referrer] }]);
    await h.store.forgetLinkedReferrer(referrer);
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S4), 8000, "copy removed once nothing refers to it");
  });

  /** 那台上一条真的 Claude Code 会话（在共享工作区的目录里），同步时 list 列得出来 */
  async function referrerOnCloud(id: string): Promise<string> {
    const dir = await realpath(await mkdir(join(h.rig.home, "game"), { recursive: true }).then(() => join(h.rig.home, "game")));
    await writeFile(join(h.rig.home, ".orbita-shared", "workspaces.json"), JSON.stringify({ workspaces: [{ id: CLOUD_WS, dir, name: "game", createdBy: { id: ME }, createdAt: 1 }] }));
    const folder = join(h.rig.home, ".claude", "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(folder, { recursive: true });
    const path = join(folder, `${id}.jsonl`);
    await writeFile(path, `${JSON.stringify({ uuid: "r-0", parentUuid: null, timestamp: new Date(1_800_000_000_000).toISOString(), cwd: dir, type: "user", message: { role: "user", content: "引用了本机那条" } })}\n`);
    return path;
  }

  test("引用者在那台上没了（别处删的、删除回执丢了）：列全了的同步里一直没有它、过了宽限，才不再开给队友、副本删掉", async () => {
    const referrerId = "99999999-9999-4999-8999-999999999999";
    const referrerFile = await referrerOnCloud(referrerId);
    await h.store.ensureSession(meta(S4, null));
    await h.store.record(S4, userItem("被引用的"));
    const linkId = await sharedAndPrivate();
    const plan = await h.mirror.planOpenOnLinked({ computerId: HOST, referrer, id: S4, open: true });
    await plan?.commit();
    await settledWith(linkId, [S1, S4]);
    const grace = 60_000;
    let clock = 1_000_000;
    let offline = false;
    let observed = Promise.resolve();
    const sweep = new LinkedReferrerSweep({ metas: () => h.store.list(), forget: (key) => h.store.forgetLinkedReferrer(key), graceMs: grace });
    const remote = new RemoteService({
      configPath: h.configPath,
      exec: (request) => (offline ? Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null }) : h.rig.exec(request)),
      now: () => clock,
      onHostsListed: (listed, at, failed) => {
        observed = sweep.observe(listed, at, failed);
      },
    });
    const syncAt = async (at: number): Promise<void> => {
      clock = at;
      await remote.sync();
      await observed;
    };
    try {
      await syncAt(1_000_000);
      assert.ok((await remote.list())?.workspaces[0]?.sessions.some((session) => session.id === referrerId), "那台列得出引用者");
      await rm(referrerFile);
      const kept = async (why: string): Promise<void> =>
        assert.deepEqual((await h.store.list()).find((entry) => entry.id === S4)?.openedOnLinks, [{ linkId, by: [referrer] }], why);
      const t0 = 1_010_000;
      await syncAt(t0);
      offline = true;
      await syncAt(t0 + 2 * grace);
      offline = false;
      await kept("连不上的那一次什么都不忘");
      await syncAt(t0 + 2 * grace + 1);
      await kept("连不上之后重新计时：紧接着那一次成功的同步还不忘");
      const workspaces = join(h.rig.home, ".orbita-shared", "workspaces.json");
      const good = await readFile(workspaces, "utf8");
      await writeFile(workspaces, "{ not json");
      await syncAt(t0 + 4 * grace);
      assert.equal((await remote.list())?.workspaces.length, 1, "名单读不出：list 失败，留着上一次的工作区");
      await writeFile(workspaces, good);
      await kept("名单读不出的那一次什么都不忘");
      await syncAt(t0 + 4 * grace + 1);
      await kept("名单读不出之后重新计时");
      await writeFile(workspaces, JSON.stringify({ workspaces: [] }));
      await syncAt(t0 + 6 * grace);
      assert.equal((await remote.list())?.workspaces.length, 0, "名单读得出、一个工作区都没有");
      await writeFile(workspaces, good);
      await kept("一个工作区都没列出来的那一次什么都不忘");
      await syncAt(t0 + 6 * grace + 1);
      await kept("一个工作区都没有之后重新计时");
      await settledWith(linkId, [S1, S4]);
      await syncAt(t0 + 8 * grace);
      assert.equal((await h.store.list()).find((entry) => entry.id === S4)?.openedOnLinks, undefined);
      await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S4), 8000, "copy removed once the referrer is gone");
      await settledWith(linkId, [S1]);
    } finally {
      remote.stop();
    }
  });

  test("引用者在那台上好好的、列得出来：列全了的同步过了好几个宽限，派生共享照旧", async () => {
    const referrerId = "99999999-9999-4999-8999-999999999999";
    await referrerOnCloud(referrerId);
    await h.store.ensureSession(meta(S4, null));
    await h.store.record(S4, userItem("被引用的"));
    const linkId = await sharedAndPrivate();
    await (await h.mirror.planOpenOnLinked({ computerId: HOST, referrer, id: S4, open: true }))?.commit();
    await settledWith(linkId, [S1, S4]);
    const grace = 60_000;
    let clock = 1_000_000;
    let observed = Promise.resolve();
    const sweep = new LinkedReferrerSweep({ metas: () => h.store.list(), forget: (key) => h.store.forgetLinkedReferrer(key), graceMs: grace });
    const remote = new RemoteService({
      configPath: h.configPath,
      exec: h.rig.exec,
      now: () => clock,
      onHostsListed: (listed, at, failed) => {
        observed = sweep.observe(listed, at, failed);
      },
    });
    try {
      for (let step = 0; step <= 4; step += 1) {
        clock = 1_000_000 + step * grace;
        await remote.sync();
        await observed;
      }
      assert.ok((await remote.list())?.workspaces[0]?.sessions.some((session) => session.id === referrerId));
      assert.deepEqual((await h.store.list()).find((entry) => entry.id === S4)?.openedOnLinks, [{ linkId, by: [referrer] }]);
      await settledWith(linkId, [S1, S4]);
    } finally {
      remote.stop();
    }
  });

  test("引用者的文件在那台上读不出来（权限）、或还没有 cwd：过了宽限也不算没了，派生共享照旧", { skip: process.getuid?.() === 0 }, async () => {
    const referrerId = "99999999-9999-4999-8999-999999999999";
    const referrerFile = await referrerOnCloud(referrerId);
    await h.store.ensureSession(meta(S4, null));
    await h.store.record(S4, userItem("被引用的"));
    const linkId = await sharedAndPrivate();
    const plan = await h.mirror.planOpenOnLinked({ computerId: HOST, referrer, id: S4, open: true });
    await plan?.commit();
    await settledWith(linkId, [S1, S4]);
    const grace = 60_000;
    let clock = 1_000_000;
    let observed = Promise.resolve();
    const sweep = new LinkedReferrerSweep({ metas: () => h.store.list(), forget: (key) => h.store.forgetLinkedReferrer(key), graceMs: grace });
    const remote = new RemoteService({
      configPath: h.configPath,
      exec: h.rig.exec,
      now: () => clock,
      onHostsListed: (listed, at, failed) => {
        observed = sweep.observe(listed, at, failed);
      },
    });
    const syncAt = async (at: number): Promise<void> => {
      clock = at;
      await remote.sync();
      await observed;
    };
    try {
      await syncAt(1_000_000);
      await chmod(referrerFile, 0o000);
      for (let step = 1; step <= 4; step += 1) await syncAt(1_000_000 + step * grace);
      assert.ok(!(await remote.list())?.workspaces[0]?.sessions.some((session) => session.id === referrerId), "读不出来的那条确实没列出来");
      await chmod(referrerFile, 0o600);
      await writeFile(referrerFile, `${JSON.stringify({ uuid: "r-0", parentUuid: null, timestamp: new Date(1_800_000_000_000).toISOString(), type: "user", message: { role: "user", content: "还没有 cwd" } })}\n`);
      for (let step = 5; step <= 8; step += 1) await syncAt(1_000_000 + step * grace);
      assert.deepEqual((await h.store.list()).find((entry) => entry.id === S4)?.openedOnLinks, [{ linkId, by: [referrer] }]);
      await settledWith(linkId, [S1, S4]);
    } finally {
      await chmod(referrerFile, 0o600).catch(() => undefined);
      remote.stop();
    }
  });

  test("助手 list 的 unreadable：在盘上但读不出 / 还没有 cwd 的会话（Claude Code 与 Orbita 自己的）列在里面；不在了、在别的目录下的不列；都没有就不带这个键", async () => {
    const helperPath = await ensureHelper(h.rig.exec, "local");
    const list = () => callHelper<{ unreadable?: string[] }>(h.rig.exec, "local", helperPath, { cmd: "list", args: { identityId: ME } });
    const claudeFile = await referrerOnCloud(S1);
    assert.equal(Object.hasOwn(await list(), "unreadable"), false, "都读得出来：不带这个键（老客户端看到的与以前一样）");
    await writeFile(claudeFile, `${JSON.stringify({ uuid: "r-0", type: "user", message: { role: "user", content: "还没有 cwd" } })}\n`);
    const elsewhere = join(h.rig.home, ".claude", "projects", "-elsewhere", `${S2}.jsonl`);
    await mkdir(dirname(elsewhere), { recursive: true });
    await writeFile(elsewhere, `${JSON.stringify({ uuid: "e-0", cwd: "/not/a/shared/dir", type: "user", message: { role: "user", content: "别处的" } })}\n`);
    const agentDir = join(h.rig.home, ".orbita-shared", "agent", S3);
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "session.json"), "{ not json");
    assert.deepEqual((await list()).unreadable, [S1, S3].sort());
    await rm(claudeFile);
    await rm(agentDir, { recursive: true });
    assert.equal(Object.hasOwn(await list(), "unreadable"), false, "删掉了的不列");
  });

  test("只给名字（open 为 false）：留在本地的仍留在本地，commit 不落任何账；没有通往那台的关联也什么都不开", async () => {
    await h.store.ensureSession(meta(S4, null, { keepLocal: true }));
    await h.store.record(S4, userItem("留在本地的"));
    const linkId = await sharedAndPrivate();
    const plan = await h.mirror.planOpenOnLinked({ computerId: HOST, referrer, id: S4, open: false });
    assert.ok(plan !== null);
    await plan.commit();
    const elsewhere = await h.mirror.planOpenOnLinked({ computerId: "another-computer", referrer, id: S2, open: true });
    await elsewhere?.commit();
    await settledWith(linkId, [S1]);
    const metas = await h.store.list();
    assert.equal(metas.find((entry) => entry.id === S4)?.keepLocal, true);
    assert.equal(metas.find((entry) => entry.id === S4)?.openedOnLinks, undefined);
    assert.equal(metas.find((entry) => entry.id === S2)?.openedOnLinks, undefined);
  });
});

describe("离开共享的每一条路：评论先完整收回本机，再删互联电脑上的副本", { skip: POSIX_ONLY }, () => {
  const SAM = "bb".repeat(16);
  const OTHER_WS = "ws-ba9876543210";
  const ANCHOR = { turn: 1, role: "user", text: "写的这条", before: "", after: "" };
  const notesFile = (): string => join(h.rig.home, ".orbita-shared", "notes.jsonl");

  async function helper<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
    return callHelper<T>(h.rig.exec, "local", await ensureHelper(h.rig.exec, "local"), { cmd, args });
  }

  async function withSam(): Promise<void> {
    await writeFile(
      join(h.rig.home, ".orbita-shared", "people.json"),
      JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }, { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 }] }),
    );
    await writeFile(
      join(h.rig.home, ".orbita-shared", "workspaces.json"),
      JSON.stringify({
        workspaces: [
          { id: CLOUD_WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 },
          { id: OTHER_WS, dir: "/srv/other", name: "other", createdBy: { id: ME }, createdAt: 1 },
        ],
      }),
    );
  }

  /** S1、S3 在共享着的工作区里，都传上去了 */
  async function twoShared(): Promise<string> {
    await withSam();
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("写的这条"));
    await h.store.ensureSession(meta(S3, WS_SHARED));
    await h.store.record(S3, userItem("另一条"));
    const linkId = await linkShared();
    await settledWith(linkId, [S1, S3]);
    return linkId;
  }

  async function post(from: string, linkId: string, about: string, text: string): Promise<string> {
    return (await helper<{ id: string }>("comment-post", { identityId: from, workspaceId: CLOUD_WS, about, link: linkId, text, anchor: ANCHOR })).id;
  }

  let counter = 0;
  function rawNote(fields: { about: string; link: string | null; ws?: string; at: number; from?: string }): { id: string; line: string } {
    counter += 1;
    const id = `f${counter.toString(16).padStart(15, "0")}`;
    const record = {
      v: 1,
      kind: "note",
      id,
      ws: fields.ws ?? CLOUD_WS,
      from: fields.from ?? SAM,
      to: ME,
      text: `评论 ${String(counter)} ${"字".repeat(60)}`,
      about: fields.about,
      at: fields.at,
      anchor: ANCHOR,
      ...(fields.link === null ? {} : { link: fields.link }),
    };
    return { id, line: `${JSON.stringify(record)}\n` };
  }

  async function onCloud(linkId: string): Promise<string[]> {
    const text = await readFile(notesFile(), "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { kind: string; id: string; link?: string })
      .filter((record) => record.kind === "note" && record.link === linkId)
      .map((record) => record.id)
      .sort();
  }

  async function local(id: string): Promise<{ id: string; by: string | null }[]> {
    return (await h.localComments.list(id)).map((comment) => ({ id: comment.id, by: comment.by === null ? null : (comment.by.name ?? "?") }));
  }

  test("停止共享整个工作区：一条比全机最新 300 条都旧、又在最后 1 MB 之外的评论，与一串 305 条，全都到本机；之后互联电脑上一条不剩", async () => {
    const linkId = await twoShared();
    const old = rawNote({ about: S1, link: linkId, at: 1 });
    const thread = Array.from({ length: 305 }, (_, index) => rawNote({ about: S3, link: linkId, at: 1000 + index }));
    const noise = Array.from({ length: 6000 }, (_, index) => rawNote({ about: S1, link: null, ws: OTHER_WS, at: 100_000 + index }));
    await writeFile(notesFile(), [old, ...thread, ...noise].map((entry) => entry.line).join(""));
    const result = await h.mirror.unlink({ localWorkspaceId: WS_SHARED });
    assert.deepEqual(result, { ok: true, deleted: true });
    assert.deepEqual((await local(S1)).map((entry) => entry.id), [old.id]);
    assert.deepEqual((await local(S3)).map((entry) => entry.id).sort(), thread.map((entry) => entry.id).sort());
    assert.deepEqual(await onCloud(linkId), []);
    assert.deepEqual(await sessionsOnCloud(linkId), []);
  });

  test("连不上时停止共享：不删、报还没删；连上之后先收回再删，自己写的与队友写的都在本机", async () => {
    const linkId = await twoShared();
    const mine = await post(ME, linkId, S1, "我自己的");
    const theirs = await post(SAM, linkId, S1, "队友的");
    h.offline = true;
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.equal(h.views[0]?.state, "pending-unlink");
    h.offline = false;
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted once reachable");
    assert.deepEqual((await local(S1)).sort((a, b) => a.id.localeCompare(b.id)), [
      { id: mine, by: null },
      { id: theirs, by: "?" },
    ].sort((a, b) => a.id.localeCompare(b.id)));
    assert.deepEqual(await onCloud(linkId), []);
  });

  test("本机存不下（盘满）：一个字节都不删，停止共享报还没删、记着重试；好了之后删掉，评论在本机", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    h.keepFails = true;
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    assert.deepEqual(await onCloud(linkId), [theirs]);
    assert.ok(h.calls.includes("comment-collect"));
    assert.ok(!h.calls.includes("mirror-unlink"), "收不回就没请助手删");
    h.keepFails = false;
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted after the retry");
    assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
  });

  test("本机的评论文件在却读不出（这里是个同名目录）：收回失败，一个字节都不删、停止共享挂着；好了之后删掉、评论在本机", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    const file = join(h.rig.root, "taken-back-comments.json");
    await mkdir(file);
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    assert.deepEqual(await onCloud(linkId), [theirs]);
    assert.ok(!h.calls.includes("mirror-unlink"), "存不下就没请助手删");
    await rm(file, { recursive: true });
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted after the retry");
    assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
  });

  test("remote.json 读不出来时停止共享：意图记在旁边、报还没删，那一行说是本机的设置读不出来；这期间什么都不传不删；修好之后收回再删", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    const since = h.calls.length;
    const good = await readFile(h.configPath, "utf8");
    await writeFile(h.configPath, "{ not json");
    const warned = mock.method(console, "warn", () => undefined);
    try {
      assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      assert.equal(h.views[0]?.state, "pending-unlink");
      assert.deepEqual(h.views[0]?.failure === null || h.views[0]?.failure === undefined ? null : { reason: h.views[0].failure.reason, cause: Reflect.get(h.views[0].failure, "cause") }, { reason: "local", cause: "config-damaged" });
      await h.store.record(S1, userItem("坏着的时候又写了一句"));
      await sleep(400);
      assert.deepEqual(h.calls.slice(since), [], "坏着的时候一次助手都不调");
      assert.equal(await readFile(h.configPath, "utf8"), "{ not json");
      await writeFile(h.configPath, good);
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted once it reads again");
      assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
      assert.ok(!h.calls.slice(since).includes("mirror-push"), "停止共享之后一个字节都没再传");
      await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 8000, "link record dropped");
    } finally {
      warned.mock.restore();
    }
  });

  test("助手不认 comment-collect（老助手）/ 助手出错：不删，停止共享一直挂着；会话留在本地同样不删那条副本", async () => {
    const linkId = await twoShared();
    await post(SAM, linkId, S1, "队友的");
    h.helperFailure = { cmd: "comment-collect", code: "unknown-command" };
    await h.store.setKeepLocal(S3, true);
    await waitFor(async () => h.views[0]?.state === "failing", 8000, "link failing");
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    assert.equal((await onCloud(linkId)).length, 1);
    assert.ok(!h.calls.includes("mirror-unlink") && !h.calls.includes("mirror-remove"));
  });

  for (const [code, reason] of [["internal", "helper"], ["unreadable", "damaged"]] as const) {
    test(`停止共享时那台的助手回错（${code}）：报还没删，那一行带着那台的原因（${reason}），不说等连上；不删、过一会儿再试`, async () => {
      const linkId = await twoShared();
      h.helperFailure = { cmd: "mirror-unlink", code };
      assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      assert.equal(h.views[0]?.state, "pending-unlink");
      assert.equal(h.views[0]?.failure?.reason, reason);
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
      h.helperFailure = null;
      await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted once the helper answers");
    });
  }

  test("收回与删之间队友又写了一条：助手不删，再收一次，那条也到本机", async () => {
    const linkId = await twoShared();
    const first = await post(SAM, linkId, S1, "先写的");
    let late = "";
    h.afterCall = async (cmd) => {
      if (cmd === "comment-collect" && late === "") late = await post(SAM, linkId, S1, "收完才写的");
    };
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    assert.equal(h.calls.filter((cmd) => cmd === "comment-collect").length, 2);
    assert.deepEqual((await local(S1)).map((entry) => entry.id).sort(), [first, late].sort());
    assert.deepEqual(await onCloud(linkId), []);
  });

  test("队友一直在写、几次收回都赶不上：副本与评论都留着，会话等下一轮，关联不报错；不写了下一轮删掉、评论全在本机", async () => {
    const linkId = await twoShared();
    const notes = [await post(SAM, linkId, S3, "先写的")];
    let busy = true;
    const done: { cmd: string; at: number }[] = [];
    h.afterCall = async (cmd) => {
      done.push({ cmd, at: Date.now() });
      if (cmd === "comment-collect" && busy) notes.push(await post(SAM, linkId, S3, `又一条 ${String(notes.length)}`));
    };
    const since = h.seen.length;
    await h.store.setKeepLocal(S3, true);
    const collects = (): { cmd: string; at: number }[] => done.filter((entry) => entry.cmd === "comment-collect");
    await waitFor(async () => collects().length >= 4, 8000, "second round of collect");
    const refused = done.filter((entry) => entry.cmd === "mirror-remove")[2];
    const next = collects()[3];
    assert.ok(refused !== undefined && next !== undefined && next.at - refused.at >= 320, "第三次被拒之后隔一档最长退避（这里 320 ms）才再收，不是马上又收");
    busy = false;
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort(), "副本还在");
    assert.ok((await onCloud(linkId)).length >= 4, "互联电脑上的评论一条没少");
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S3), 8000, "removed once the comments stop");
    assert.deepEqual((await local(S3)).map((entry) => entry.id).sort(), [...notes].sort());
    assert.deepEqual(await onCloud(linkId), []);
    assert.ok(!h.seen.slice(since).includes("failing"), `关联没报过错：${h.seen.slice(since).join(",")}`);
    await settledIdle();
  });

  test("互联电脑上删过的记号写不下：副本留着，那一行说那台的助手报错、点名 .gone，再同步再删、照样这么说；写得下了删掉、记号落下", async () => {
    const faults = await mkdtemp(join(tmpdir(), "orbita-gone-fault-"));
    try {
      const flag = join(faults, "on");
      await writeFile(
        join(faults, "sitecustomize.py"),
        [
          "import errno, os",
          "real_open = os.open",
          "def fault_open(path, flags, *args, **kwargs):",
          `    if str(path).endswith(".gone") and flags & os.O_CREAT and os.path.exists(${JSON.stringify(flag)}):`,
          "        raise OSError(errno.ENOSPC, 'No space left on device', str(path))",
          "    return real_open(path, flags, *args, **kwargs)",
          "os.open = fault_open",
          "",
        ].join("\n"),
      );
      await h.mirror.stop();
      await h.rig.cleanup();
      h = await makeHarness({ PYTHONPATH: faults });
      const linkId = await twoShared();
      await writeFile(flag, "");
      const removes = (): number => h.calls.filter((cmd) => cmd === "mirror-remove").length;
      await h.store.setKeepLocal(S3, true);
      for (const round of [1, 2]) {
        if (round === 2) await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
        await waitFor(async () => h.views[0]?.state === "failing" && removes() >= round, 8000, `removal tried ${String(round)}`);
        assert.equal(h.views[0]?.failure?.reason, "helper");
        assert.match(h.views[0]?.failure?.detail ?? "", new RegExp(`${S3}\\.gone: No space left on device; the copy is not removed yet`));
        assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort(), "the copy is still there, as the receipt says");
      }
      await rm(flag);
      await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S3), 8000, "removed once the mark can be written");
      await stat(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${S3}.gone`));
      await settledIdle();
    } finally {
      await rm(faults, { recursive: true, force: true });
    }
  });

  test("停止共享时队友一直在写：报还没删、挂着停止共享，按退避很快再试（不是隔十分钟），不写了就删掉、评论全在本机", async () => {
    const linkId = await twoShared();
    const notes = [await post(SAM, linkId, S1, "先写的")];
    let busy = true;
    h.afterCall = async (cmd) => {
      if (cmd === "comment-collect" && busy) notes.push(await post(SAM, linkId, S1, `又一条 ${String(notes.length)}`));
    };
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.equal(h.views[0]?.state, "pending-unlink");
    assert.equal(h.views[0]?.failure, null);
    assert.equal(h.calls.filter((cmd) => cmd === "comment-collect").length, 3, "收了三次都赶不上就停手");
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort(), "副本还在");
    busy = false;
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 4000, "pending unlink retried on the short backoff");
    assert.deepEqual(await sessionsOnCloud(linkId), []);
    assert.deepEqual((await local(S1)).map((entry) => entry.id).sort(), [...notes].sort());
    assert.deepEqual(await onCloud(linkId), []);
  });

  test("把共享着的会话移出共享工作区：副本删掉之前，自己的与队友的评论都到本机；同工作区别的会话不受影响", async () => {
    const linkId = await twoShared();
    const mine = await post(ME, linkId, S1, "我自己的");
    const theirs = await post(SAM, linkId, S1, "队友的");
    const other = await post(SAM, linkId, S3, "另一条上的");
    await h.store.relocate(S1, WS_PRIVATE, "/repo/other");
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S1), 8000, "moved copy removed");
    assert.deepEqual((await local(S1)).map((entry) => entry.id).sort(), [mine, theirs].sort());
    assert.equal((await local(S1)).find((entry) => entry.id === mine)?.by, null, "自己写的回来还是自己的");
    assert.deepEqual(await onCloud(linkId), [other]);
    assert.deepEqual(await local(S3), []);
  });

  test("会话留在本地 / 聊天拿出共享（上传服务这一步，不靠界面先抄的那份）：评论到本机再删", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S3, "队友的");
    await h.store.setKeepLocal(S3, true);
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S3), 8000, "kept-local copy removed");
    assert.deepEqual((await local(S3)).map((entry) => entry.id), [theirs]);
    await h.store.ensureSession(meta(S4, null, { kind: "chat" }));
    await h.store.record(S4, userItem("聊天"));
    await h.store.setChatShare(S4, { workspaceId: WS_SHARED, linkId });
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S4), 8000, "chat uploaded");
    const onChat = await post(SAM, linkId, S4, "聊天上的");
    await h.store.setChatShare(S4, null);
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S4), 8000, "chat copy removed");
    assert.deepEqual((await local(S4)).map((entry) => entry.id), [onChat]);
  });

  test("从列表里移除本地工作区：同停止共享，评论先到本机", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    await h.mirror.onWorkspaceRemoved(WS_SHARED);
    assert.deepEqual(await sessionsOnCloud(linkId), []);
    assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
  });

  test("删掉共享着的会话：评论跟着删，不往本机抄（删就是删）；不多一次往返", async () => {
    const linkId = await twoShared();
    await post(SAM, linkId, S1, "队友的");
    const kept = await post(SAM, linkId, S3, "另一条上的");
    const since = h.calls.length;
    await h.store.remove(S1);
    await waitFor(async () => !(await sessionsOnCloud(linkId)).includes(S1), 8000, "deleted copy removed");
    assert.deepEqual(await onCloud(linkId), [kept]);
    assert.deepEqual(await local(S1), []);
    assert.ok(!h.calls.slice(since).includes("comment-collect"));
  });

  test("单独共享的那条会话删掉了：关联整个删掉，它的评论跟着删，不往本机抄", async () => {
    await withSam();
    await h.store.ensureSession(meta(S1, WS_PRIVATE));
    await h.store.record(S1, userItem("单独共享的"));
    assert.deepEqual(await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
    const linkId = (await loadRemoteConfig(h.configPath))?.links[0]?.linkId ?? "";
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S1), 8000, "single copy uploaded");
    await post(SAM, linkId, S1, "队友的");
    await h.store.remove(S1);
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 8000, "link removed");
    assert.deepEqual(await onCloud(linkId), []);
    assert.deepEqual(await local(S1), []);
  });

  test("停止共享：经引用开给队友的副本上的评论挪开交回（kept-store 留着），不再抄进本机私人评论", async () => {
    await withSam();
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledIdle();
    const quoted = await post(SAM, linkId, S2, "经引用的那条上的");
    const own = await post(SAM, linkId, S1, "工作区里的");
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    assert.deepEqual(await local(S2), []);
    assert.deepEqual((await local(S1)).map((entry) => entry.id), [own]);
    assert.deepEqual((h.parked.at(-1) as { id: string }[]).map((note) => note.id), [quoted]);
    const known = h.requests.filter((request) => request.cmd === "mirror-unlink").at(-1)?.args["known"];
    assert.ok(Array.isArray(known) && known.includes(quoted) && known.includes(own), "经引用的那条上的评论也作为 known 交给助手（它挪开，不删）");
  });

  test("移除互联电脑时还有等着删的副本：连得上就先删（评论先到本机）；连不上就留在那边，本机记录照样丢掉", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    const setup = new CloudSetupService({
      configPath: h.configPath,
      exec: h.rig.exec,
      requestSidebarSync: () => undefined,
      beforeComputerRemoved: async (id) => void (await h.mirror.settlePendingUnlinks(id, 3000)),
      onComputerRemoved: (id) => void h.mirror.dropComputer(id),
    });
    h.offline = true;
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    h.offline = false;
    await setup.remove(HOST);
    assert.deepEqual(await sessionsOnCloud(linkId), []);
    assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
    assert.deepEqual((await loadRemoteConfig(h.configPath))?.links, []);
  });

  /** 同一个家、同一份 remote.json 上另起一个上传服务（重启 / 互联关着），评论照样收进 h.localComments */
  function another(store: SessionStore, extra: { interconnect?: InterconnectSwitch; now?: () => number; views?: (views: CloudLinkView[]) => void } = {}): MirrorService {
    return new MirrorService({
      configPath: h.configPath,
      sessions: store,
      writer: store,
      hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_PRIVATE,
      clientVersion: "0.0.0-test",
      exec: h.exec,
      onChange: (views) => extra.views?.(views),
      takeBack: (link, notes) => keepTakenBack(h.localComments, notes, link, null),
      tuning: FAST,
      ...(extra.interconnect === undefined ? {} : { interconnect: extra.interconnect }),
      ...(extra.now === undefined ? {} : { now: extra.now }),
    });
  }

  const intentsFile = (): string => join(dirname(h.configPath), "remote-unlinks.json");

  test("收回的评论第一次没写进本机盘：重试不当成已经收下、不请助手删；盘好了才删，重开读得到", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    const file = join(h.rig.root, "taken-back-comments.json");
    assert.deepEqual(await h.localComments.list(S1), [], "先读过一次：之后坏的只是写");
    await mkdir(file);
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    await waitFor(async () => h.calls.filter((cmd) => cmd === "comment-collect").length >= 3, 8000, "retried twice");
    assert.ok(!h.calls.includes("mirror-unlink"), "重试时内存里那份不算收下");
    assert.deepEqual(await onCloud(linkId), [theirs]);
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    await rm(file, { recursive: true });
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted once it is on disk");
    assert.deepEqual((await new LocalCommentStore(file).list(S1)).map((entry) => entry.id), [theirs]);
  });

  test("存的那一步没报错、读盘却确认不了：不请助手删，副本与评论都留着", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    h.keepUnconfirmed = true;
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.ok(!h.calls.includes("mirror-unlink"));
    assert.deepEqual(await onCloud(linkId), [theirs]);
    assert.equal(h.views[0]?.failure?.reason, "local");
    h.keepUnconfirmed = false;
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted once confirmed");
  });

  test("会话的 meta 读不出来、日志还在：停止共享时它的评论不抄也不删，副本留着并说是本机的原因；读得出来了才收回再删", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    h.hiddenMeta.add(S1);
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.ok(!h.calls.includes("mirror-unlink"));
    assert.deepEqual(await onCloud(linkId), [theirs]);
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    assert.equal(h.views[0]?.state, "pending-unlink");
    assert.equal(h.views[0]?.failure?.reason, "local");
    assert.match(h.views[0]?.failure?.detail ?? "", new RegExp(S1));
    h.hiddenMeta.delete(S1);
    await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted once the meta reads");
    assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
  });

  test("meta 读不出来、日志 stat 出的错不是「不在」：同样算读不出来，评论不删、副本留着", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    h.hiddenMeta.add(S1);
    h.unstatableLog.add(S1);
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.ok(!h.calls.includes("mirror-unlink"));
    assert.deepEqual(await onCloud(linkId), [theirs]);
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    assert.equal(h.views[0]?.failure?.reason, "local");
  });

  test("停止共享卡在本机（盘满）：那一行带本机的原因，不当成等连上；同一个失败只记一次日志；好了照常删。离开共享的单条也说本机，不说助手", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    const logged = mock.method(console, "error", () => undefined);
    try {
      h.keepFails = true;
      await h.store.setKeepLocal(S3, true);
      await waitFor(async () => h.views[0]?.state === "failing", 8000, "leaving one fails");
      assert.deepEqual(h.views[0]?.failure === null || h.views[0]?.failure === undefined ? null : { reason: h.views[0].failure.reason, cause: Reflect.get(h.views[0].failure, "cause") }, { reason: "local", cause: "no-space" });
      assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      assert.equal(h.views[0]?.state, "pending-unlink");
      assert.equal(h.views[0]?.failure?.reason, "local");
      const before = h.calls.filter((cmd) => cmd === "comment-collect").length;
      await waitFor(async () => h.calls.filter((cmd) => cmd === "comment-collect").length >= before + 2, 8000, "retried on the backoff");
      const mirrorLines = logged.mock.calls.filter((call) => String(call.arguments[0]).startsWith("[mirror]"));
      assert.equal(mirrorLines.length, 1, "同一个失败（盘满）重试多少次、换成停止共享也只记一笔");
      h.keepFails = false;
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted after the disk has room");
      assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
    } finally {
      logged.mock.restore();
    }
  });

  for (const [what, damaged] of [["不是 JSON", "{坏了"], ["JSON 却不是对象", "[]"]] as const) {
    test(`根会话的 guard 坏了（${what}），openedRefs 只有它记着（旧版写 meta 时丢了）：重启之后它与它引用开的那条副本都留着，坏的那份留档并记日志`, async () => {
      const linkId = await sharedAndPrivate();
      await h.mirror.openOnSend(S1, [S2]);
      await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
      await settledIdle();
      await h.mirror.stop();
      const dir = join(h.rig.root, "local", "sessions");
      const metaPath = join(dir, `${S1}.meta.json`);
      const { openedRefs: _dropped, ...stripped } = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
      await writeFile(metaPath, JSON.stringify(stripped));
      await writeFile(join(dir, `${S1}.guard.json`), damaged);
      const warned = mock.method(console, "warn", () => undefined);
      const store = new SessionStore(dir);
      let views: CloudLinkView[] = [];
      const mirror = another(store, { views: (next) => (views = next) });
      const since = h.calls.length;
      try {
        await mirror.start();
        await waitFor(async () => views[0]?.state === "synced", 8000, "synced after restart");
        await sleep(200);
        assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort());
        assert.ok(!h.calls.slice(since).includes("mirror-remove") && !h.calls.slice(since).includes("comment-collect"));
        assert.ok((await readdir(dir)).some((name) => name.startsWith(`${S1}.guard.json.damaged-`)), "坏的那份留在旁边");
        assert.ok(warned.mock.calls.some((call) => String(call.arguments[0]).includes(`${S1}.guard.json`)), "日志里说了一次");
        assert.deepEqual([...store.unknownGuards()], [S1]);
      } finally {
        warned.mock.restore();
        await mirror.stop();
      }
    });
  }

  test("guard 坏了、重启之后又有不相干的 meta 写入（未读、用量、改名、新一句）：仍是不知道，两条副本都留着、不收评论；用户亲手改回共享才照常传", async () => {
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledIdle();
    await h.mirror.stop();
    const dir = join(h.rig.root, "local", "sessions");
    const metaPath = join(dir, `${S1}.meta.json`);
    const { openedRefs: _dropped, ...stripped } = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    await writeFile(metaPath, JSON.stringify(stripped));
    await writeFile(join(dir, `${S1}.guard.json`), "{坏了");
    const warned = mock.method(console, "warn", () => undefined);
    let mirror: MirrorService | null = null;
    const store = new SessionStore(dir, undefined, undefined, { onMetaWritten: (id) => mirror?.onMetaWritten(id), onRecordAppended: (id) => mirror?.onRecordAppended(id) });
    let views: CloudLinkView[] = [];
    mirror = another(store, { views: (next) => (views = next) });
    const since = h.calls.length;
    try {
      await mirror.start();
      await waitFor(async () => views[0]?.state === "synced", 8000, "synced after restart");
      await store.setUnread(S1, { at: 5, failed: false });
      await store.setStats(S1, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0, contextUsage: null });
      await store.rename(S1, "改个名");
      await store.record(S1, userItem("重启之后又说一句"));
      await sleep(400);
      await waitFor(async () => views[0]?.state === "synced", 8000, "synced again");
      assert.ok(!h.calls.slice(since).includes("mirror-remove") && !h.calls.slice(since).includes("comment-collect"), h.calls.slice(since).join(","));
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort());
      assert.equal(await readFile(join(dir, `${S1}.guard.json`), "utf8"), "{坏了", "guard 原样留着");
      assert.equal((JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>)["keepLocal"], undefined, "猜的「留在本地」没写进 meta");
      assert.deepEqual([...store.unknownGuards()], [S1]);
      const restarted = new SessionStore(dir);
      await restarted.list();
      assert.deepEqual([...restarted.unknownGuards()], [S1], "再重启也还是不知道");
      await store.setKeepLocal(S1, false);
      await waitFor(async () => views[0]?.state === "synced" && h.calls.slice(since).includes("mirror-push"), 8000, "shared again by the user's own hand");
      await settledIdle();
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort(), "openedRefs 还看不全：经引用的那条照旧留着");
      assert.equal((await new SessionStore(dir).list()).find((entry) => entry.id === S1)?.keepLocal, undefined, "用户改回共享，重启之后照样");
    } finally {
      warned.mock.restore();
      await mirror.stop();
    }
  });

  test("meta 在却读不出来（这里是个同名目录）、日志不在：不是「删了」，副本与评论都留着", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    await h.mirror.stop();
    const dir = join(h.rig.root, "local", "sessions");
    await rm(join(dir, `${S1}.meta.json`));
    await mkdir(join(dir, `${S1}.meta.json`));
    await rm(join(dir, `${S1}.jsonl`));
    const store = new SessionStore(dir);
    let views: CloudLinkView[] = [];
    const mirror = another(store, { views: (next) => (views = next) });
    const since = h.calls.length;
    try {
      await mirror.start();
      await waitFor(async () => views[0]?.state === "synced", 8000, "synced after restart");
      await sleep(200);
      assert.ok(!h.calls.slice(since).includes("mirror-remove"), h.calls.slice(since).join(","));
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
      assert.deepEqual(await onCloud(linkId), [theirs]);
    } finally {
      await mirror.stop();
    }
  });

  test("互联关着、remote.json 坏了：移除共享着的工作区，停止共享记在 remote-unlinks.json，坏的 remote.json 不动；修好、开回来就收回再删", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    await h.mirror.stop();
    const good = await readFile(h.configPath, "utf8");
    await writeFile(h.configPath, "{ not json");
    const interconnect = createInterconnectSwitch(false);
    const warned = mock.method(console, "warn", () => undefined);
    const mirror = another(h.store, { interconnect });
    try {
      await h.mirror.stop();
      await mirror.onWorkspaceRemoved(WS_SHARED);
      assert.ok(await pathThere(intentsFile()));
      assert.equal(await readFile(h.configPath, "utf8"), "{ not json");
      assert.ok(warned.mock.calls.some((call) => String(call.arguments[0]).includes(intentsFile())), "日志里说记在哪");
      interconnect.set(true);
      await sleep(300);
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort(), "remote.json 还坏着：什么都不删，意图留着");
      assert.ok(await pathThere(intentsFile()));
      interconnect.set(false);
      await writeFile(h.configPath, good);
      interconnect.set(true);
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted after it is fixed");
      assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
      // 先去掉 remote.json 里那条、再去掉意图：两样都到了再看
      await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0 && !(await pathThere(intentsFile())), 8000, "link record dropped, and the intent with it");
    } finally {
      warned.mock.restore();
      await mirror.stop();
    }
  });

  test("互联关着、remote.json 坏了：删掉单独共享的会话，同样记下；之后才共享的不被那条旧的意图停掉", async () => {
    await withSam();
    await h.store.ensureSession(meta(S1, WS_PRIVATE));
    await h.store.record(S1, userItem("单独共享的"));
    assert.deepEqual(await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
    const linkId = (await loadRemoteConfig(h.configPath))?.links[0]?.linkId ?? "";
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S1), 8000, "single copy uploaded");
    await h.mirror.stop();
    const good = await readFile(h.configPath, "utf8");
    await writeFile(h.configPath, "{ not json");
    let clock = Date.now();
    const interconnect = createInterconnectSwitch(false);
    const warned = mock.method(console, "warn", () => undefined);
    const mirror = another(h.store, { interconnect, now: () => (clock += 1000) });
    try {
      h.muted = true;
      await h.store.remove(S1);
      mirror.onRemoved(S1);
      await waitFor(async () => pathThere(intentsFile()), 4000, "intent recorded");
      await writeFile(h.configPath, good);
      interconnect.set(true);
      await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0 && !(await pathThere(intentsFile())), 8000, "link removed, and the intent with it");
      assert.deepEqual(await sessionsOnCloud(linkId), []);
      await h.store.ensureSession(meta(S2, WS_PRIVATE));
      await h.store.record(S2, userItem("后来共享的"));
      assert.deepEqual(await mirror.link({ localWorkspaceId: sessionLinkKey(S2), computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
      interconnect.set(false);
      await writeFile(intentsFile(), JSON.stringify({ version: 1, items: [{ localWorkspaceId: sessionLinkKey(S2), at: clock - 10_000 }] }));
      interconnect.set(true);
      await sleep(300);
      assert.equal((await loadRemoteConfig(h.configPath))?.links.find((link) => link.localWorkspaceId === sessionLinkKey(S2))?.pendingUnlink, false);
      assert.ok(!(await pathThere(intentsFile())), "补过了：那条旧意图丢掉");
    } finally {
      h.muted = false;
      warned.mock.restore();
      await mirror.stop();
    }
  });

  test("互联开着、remote.json 坏了（运行时已经看到坏了）：停止共享不说「删了」，意图记下；修好（不重启）就收回再删，不再上传", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    const good = await readFile(h.configPath, "utf8");
    await writeFile(h.configPath, "{ not json");
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await h.store.record(S1, userItem("坏了之后写的"));
      await waitFor(async () => h.views[0]?.state === "failing", 8000, "the runtime saw the damaged file");
      assert.deepEqual(h.views[0]?.failure === null || h.views[0]?.failure === undefined ? null : { reason: h.views[0].failure.reason, cause: Reflect.get(h.views[0].failure, "cause") }, { reason: "local", cause: "config-damaged" });
      const since = h.calls.length;
      assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      await sleep(300);
      assert.deepEqual(h.calls.slice(since), []);
      assert.ok(await pathThere(intentsFile()), "意图记在旁边");
      assert.equal(await readFile(h.configPath, "utf8"), "{ not json", "坏的那份不动");
      await writeFile(h.configPath, good);
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted after it is fixed");
      assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
      assert.ok(!h.calls.slice(since).includes("mirror-push"));
      await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0 && !(await pathThere(intentsFile())), 8000, "link record and intent dropped");
    } finally {
      warned.mock.restore();
    }
  });

  test("互联开着、启动时 remote.json 就坏了：移除共享着的工作区记下意图；修好、再启动时先收回再删，那个工作区不再上传", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    await h.mirror.stop();
    const good = await readFile(h.configPath, "utf8");
    await writeFile(h.configPath, "{ not json");
    const warned = mock.method(console, "warn", () => undefined);
    const first = another(h.store);
    let second: MirrorService | null = null;
    try {
      await first.start();
      const since = h.calls.length;
      await first.onWorkspaceRemoved(WS_SHARED);
      assert.ok(await pathThere(intentsFile()));
      await first.stop();
      assert.deepEqual(h.calls.slice(since), []);
      await writeFile(h.configPath, good);
      second = another(h.store);
      await second.start();
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "deleted on the next start");
      assert.ok(!h.calls.slice(since).includes("mirror-push"), "移除了的工作区一个字节都不再传");
      assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
    } finally {
      warned.mock.restore();
      await first.stop();
      await second?.stop();
    }
  });

  test("互联开着、remote.json 坏了：删掉单独共享的会话不留空关联；修好之后关联与副本都删掉", async () => {
    await withSam();
    await h.store.ensureSession(meta(S1, WS_PRIVATE));
    await h.store.record(S1, userItem("单独共享的"));
    assert.deepEqual(await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
    const linkId = (await loadRemoteConfig(h.configPath))?.links[0]?.linkId ?? "";
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S1), 8000, "single copy uploaded");
    await settledIdle();
    const good = await readFile(h.configPath, "utf8");
    await writeFile(h.configPath, "{ not json");
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    try {
      await h.store.remove(S1);
      await waitFor(async () => pathThere(intentsFile()), 4000, "intent recorded");
      assert.ok((await sessionsOnCloud(linkId)).includes(S1), "坏着的时候不删");
      await writeFile(h.configPath, good);
      await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 8000, "no empty link left behind");
      assert.deepEqual(await sessionsOnCloud(linkId), []);
      assert.equal(failed.mock.calls.filter((call) => String(call.arguments[0]).includes("没能停止共享")).length, 0);
    } finally {
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  test("几次停止共享的意图同时记下：一条都不丢；那份记录坏了，读得出的几条照样留着，坏的不挡启动", async () => {
    await withSam();
    await h.mirror.stop();
    await writeFile(h.configPath, "{ not json");
    const interconnect = createInterconnectSwitch(false);
    const warned = mock.method(console, "warn", () => undefined);
    const mirror = another(h.store, { interconnect });
    const ids = [WS_SHARED, WS_PRIVATE, sessionLinkKey(S1), sessionLinkKey(S2), sessionLinkKey(S3)];
    const recorded = async (): Promise<string[]> => {
      const text = await readFile(intentsFile(), "utf8");
      return (JSON.parse(text) as { items: { localWorkspaceId: string }[] }).items.map((item) => item.localWorkspaceId).sort();
    };
    try {
      const results = await Promise.all(ids.map((id) => mirror.unlink({ localWorkspaceId: id })));
      assert.ok(results.every((result) => result.ok && !result.deleted));
      assert.deepEqual(await recorded(), [...ids].sort());
      await writeFile(intentsFile(), `{"version":1,"items":[{"localWorkspaceId":"${sessionLinkKey(S4)}","at":5},{"localWorkspaceId":"${sessionLinkKey(S5)}","at":6},{"localWor`);
      await mirror.unlink({ localWorkspaceId: WS_SHARED });
      assert.deepEqual(await recorded(), [WS_SHARED, sessionLinkKey(S4), sessionLinkKey(S5)].sort(), "坏掉之前记着的两条读得出来就留着");
      assert.ok((await readdir(dirname(intentsFile()))).some((name) => name.startsWith("remote-unlinks.json.damaged-")), "坏的原样留了一份");
      await rm(intentsFile());
      await mkdir(intentsFile());
      interconnect.set(true);
      await mirror.start();
    } finally {
      warned.mock.restore();
      await mirror.stop();
    }
  });

  for (const [what, spoil] of [
    ["读不出来（是个目录）", async (): Promise<void> => void (await mkdir(intentsFile()))],
    ["坏了（不是 JSON）", async (): Promise<void> => writeFile(intentsFile(), "{\"version\":1,\"items\":[{\"localW")],
  ] as const) {
    test(`停止共享的记录${what}：重启后共享先暂停、一个字节都不传，那一行照实说；「立即同步」确认之后接着传，再重启也不再暂停`, async () => {
      const linkId = await twoShared();
      await h.mirror.stop();
      await spoil();
      const warned = mock.method(console, "warn", () => undefined);
      let views: CloudLinkView[] = [];
      const first = another(h.store, { views: (next) => (views = next) });
      let second: MirrorService | null = null;
      const since = h.calls.length;
      try {
        await first.start();
        await waitFor(async () => views[0]?.state === "failing", 8000, "paused");
        assert.deepEqual(views[0]?.failure === null || views[0]?.failure === undefined ? null : { reason: views[0].failure.reason, cause: Reflect.get(views[0].failure, "cause") }, { reason: "local", cause: "intents-unreadable" });
        await h.store.record(S1, userItem("暂停时写的"));
        await sleep(300);
        assert.deepEqual(h.calls.slice(since), [], "暂停着一次助手都不调");
        await first.syncNow({ localWorkspaceId: WS_SHARED });
        await waitFor(async () => views[0]?.state === "synced", 8000, "resumed by the user");
        assert.ok(h.calls.slice(since).includes("mirror-push"));
        assert.equal(typeof (await loadRemoteConfig(h.configPath))?.links[0]?.resumedAt, "number");
        await first.stop();
        let again: CloudLinkView[] = [];
        second = another(h.store, { views: (next) => (again = next) });
        await second.start();
        await waitFor(async () => again[0]?.state === "synced", 8000, "not paused after the next start");
        assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
      } finally {
        warned.mock.restore();
        await first.stop();
        await second?.stop();
      }
    });
  }

  test("停止共享的记录读不出来时停止共享：照常收回再删（停止共享就是这条的出路）", async () => {
    const linkId = await twoShared();
    const theirs = await post(SAM, linkId, S1, "队友的");
    await h.mirror.stop();
    await mkdir(intentsFile());
    const warned = mock.method(console, "warn", () => undefined);
    let views: CloudLinkView[] = [];
    const mirror = another(h.store, { views: (next) => (views = next) });
    try {
      await mirror.start();
      await waitFor(async () => views[0]?.state === "failing", 8000, "paused");
      assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
      assert.deepEqual(await sessionsOnCloud(linkId), []);
      assert.deepEqual((await local(S1)).map((entry) => entry.id), [theirs]);
    } finally {
      warned.mock.restore();
      await mirror.stop();
    }
  });

  test("remote.json 不在时：记着的停止共享不补也不删，等它回来再补", async () => {
    const linkId = await twoShared();
    await h.mirror.stop();
    const good = await readFile(h.configPath, "utf8");
    await rm(h.configPath);
    await writeFile(intentsFile(), JSON.stringify({ version: 1, items: [{ localWorkspaceId: WS_SHARED, at: Date.now() + 60_000 }] }));
    const first = another(h.store);
    let second: MirrorService | null = null;
    try {
      await first.start();
      assert.ok(await pathThere(intentsFile()), "remote.json 不在：意图留着");
      await first.stop();
      await writeFile(h.configPath, good);
      second = another(h.store);
      await second.start();
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "applied once remote.json is back");
    } finally {
      await first.stop();
      await second?.stop();
    }
  });

  test("整个会话目录不见了（盘没挂上、配置目录挪了）：不当成全删了，互联电脑上的副本一条都不删", async () => {
    const linkId = await twoShared();
    await h.mirror.stop();
    const dir = join(h.rig.root, "local", "sessions");
    await rename(dir, `${dir}.away`);
    let views: CloudLinkView[] = [];
    const mirror = another(new SessionStore(dir), { views: (next) => (views = next) });
    const since = h.calls.length;
    try {
      await mirror.start();
      await waitFor(async () => views[0]?.state === "synced", 8000, "synced");
      await sleep(200);
      assert.ok(!h.calls.slice(since).includes("mirror-remove"), h.calls.slice(since).join(","));
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    } finally {
      await mirror.stop();
      await rename(`${dir}.away`, dir);
    }
  });

  test("引用者的 meta 读不出来（保护文件都读得出）：经引用传的副本留着，修好之后不重启照样留着；引用者真删了才删", async () => {
    const linkId = await sharedAndPrivate();
    await h.mirror.openOnSend(S1, [S2]);
    await waitFor(async () => (await sessionsOnCloud(linkId)).includes(S2), 8000, "referred copy uploaded");
    await settledIdle();
    await h.mirror.stop();
    const referrer = h.store.metaPath(S1);
    const good = await readFile(referrer, "utf8");
    await writeFile(referrer, "{坏了");
    const warned = mock.method(console, "warn", () => undefined);
    const store = new SessionStore(dirname(referrer));
    let views: CloudLinkView[] = [];
    const first = another(store, { views: (next) => (views = next) });
    let second: MirrorService | null = null;
    try {
      await first.start();
      assert.equal(store.unknownGuards().size, 0, "保护文件都读得出");
      assert.deepEqual([...(await store.unreadableMetas())], [S1]);
      await waitFor(async () => views[0]?.state === "synced", 8000, "synced with the referrer unreadable");
      await sleep(300);
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort(), "引用它的那条可能就是读不出来的那条：副本留着");
      await writeFile(referrer, good);
      await store.record(S2, userItem("修好之后被引用的那条又说了一句"));
      first.onRecordAppended(S2);
      await sleep(300);
      await waitFor(async () => views[0]?.state === "synced", 8000, "the round after S2's write (no reconcile, no list pass)");
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort(), "只因 S2 自己写了一句而起的一轮（不对账）：修好的引用者认回来，副本留着");
      await first.syncNow({ localWorkspaceId: WS_SHARED });
      await sleep(300);
      assert.deepEqual(await store.unreadableMetas(), new Set());
      assert.deepEqual((await store.list()).find((entry) => entry.id === S1)?.openedRefs, [S2]);
      assert.deepEqual(await sessionsOnCloud(linkId), [S1, S2].sort(), "修好了、仍记着它：照样留着");
      await first.stop();
      await rm(referrer);
      await rm(h.store.recordPath(S1));
      second = another(new SessionStore(dirname(referrer)));
      await second.start();
      await waitFor(async () => (await sessionsOnCloud(linkId)).length === 0, 8000, "referrer really gone: both removed");
    } finally {
      warned.mock.restore();
      await first.stop();
      await second?.stop();
    }
  });

  test("移除互联电脑时连不上：等不过几秒就移除，副本留在那台上", async () => {
    const linkId = await twoShared();
    const setup = new CloudSetupService({
      configPath: h.configPath,
      exec: h.rig.exec,
      requestSidebarSync: () => undefined,
      beforeComputerRemoved: async (id) => void (await h.mirror.settlePendingUnlinks(id, 3000)),
      onComputerRemoved: (id) => void h.mirror.dropComputer(id),
    });
    h.offline = true;
    await h.mirror.unlink({ localWorkspaceId: WS_SHARED });
    const started = Date.now();
    await setup.remove(HOST);
    assert.ok(Date.now() - started < 3500);
    assert.deepEqual(await sessionsOnCloud(linkId), [S1, S3].sort());
    assert.deepEqual((await loadRemoteConfig(h.configPath))?.links, []);
  });
});
