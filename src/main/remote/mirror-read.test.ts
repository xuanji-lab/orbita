/** 故障一律在发出时定：offline 在执行器被调用的那一刻读；布置之前先 settled()。 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteReadResult, RemoteRecord, RemoteSessionRef, RemoteSnapshot, RemoteTranscriptUpdate } from "../../shared/remote-sessions.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta, SessionRecord } from "../../shared/session.ts";
import { SessionStore } from "../session/store.ts";
import { RemoteChatService } from "./chat-service.ts";
import { loadRemoteConfig, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { MirrorService } from "./mirror.ts";
import { mirrorLine } from "./mirror-transform.ts";
import { RemoteService } from "./service.ts";
import type { SshExecRequest, SshExecResult, SshExecutor, SshStream, SshStreamer } from "./ssh-exec.ts";
import { ViewCache } from "./view-cache.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, readMirrorCopy, sleep, waitFor, type TestRig } from "./test-rig.ts";

type MirrorDeps = ConstructorParameters<typeof MirrorService>[0];
type MirrorTuning = NonNullable<MirrorDeps["tuning"]>;

const OWNER = "bb".repeat(16);
const READER = "cc".repeat(16);
const CLOUD_WS = "ws-0123456789ab";
const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
const WS_PRIVATE = "0b0b0b0b-0000-4000-8000-000000000002";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const SECRET = "这句只在私有工作区里-3c9a";
const BOX = "Lab box";

const FAST: MirrorTuning = { debounceMs: 20, maxDelayMs: 60, heartbeatMs: 600_000, backoffMs: [80, 160, 320], reconcileMs: 3_600_000 };
const FOLLOW_FAST = { pollMs: 30, heartbeatSec: 0.3 };

/**
 * 等「传到 / 被告知」的上限。没负载时这些都在一两秒内到（这是「几秒内」的那句断言）；
 * 24 路并行压测下一条链（主人去抖 → 助手写 → 读者 follow 发现 → 推送）会被 CPU 拖到 5 秒以上，
 * 上限放宽到这里只为不误报，通过的那一刻就返回，不拖慢不负载的跑法
 */
const WITHIN = 15_000;

const OFFLINE: SshExecResult = { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null };

function meta(id: string, workspaceId: string | null, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: "",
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

function assistantItem(text: string): TranscriptItem {
  counter += 1;
  return {
    id: `a${String(counter)}`,
    role: "assistant",
    content: [{ type: "text", text }],
    model: { provider: "zai", id: "glm-5.3" },
    timestamp: 2000 + counter,
    status: "complete",
    stopReason: "stop",
  } as TranscriptItem;
}

function host(id: string, me: string, name: string): RemoteHostConfig {
  return { id, name: BOX, ssh: "dev@example.com", claudeConfigDir: null, claudePath: null, me: { id: me, name } };
}

const TEAM: RemoteConfig = { hosts: [host("cloud-t", READER, "Alex Lin")], links: [] };

interface Harness {
  rig: TestRig;
  store: SessionStore;
  mirror: MirrorService;
  ownerConfigPath: string;
  sessionsDir: string;
  views: CloudLinkView[];
  inFlight: number;
  /** 执行器被调用时读；流式连接也一样 */
  teamOffline: boolean;
  chatCalls: string[];
  streams: SshStream[];
  /** 只断长连接（follow 连不上、一次性调用照常） */
  streamsDown: boolean;
  /** 在场时，读副本的一次性调用照常执行，但结果扣到它落定才交回（造「拉取迟到」的时序） */
  hold: Promise<void> | null;
  /** 放行被扣住的调用（收尾时一定调一次，测试中途失败也不会把调用永远扣着） */
  releaseHold: () => void;
  held: number;
  teamInFlight: number;
  /** 收尾开始：两侧的执行器一律不再起新调用（停掉的服务里还在飞的一步不许在临时目录删掉之后再写进去） */
  closed: boolean;
  chats: RemoteChatService[];
  services: RemoteService[];
  restartOwner: () => Promise<void>;
}

let h: Harness;

function commandOf(request: SshExecRequest): string {
  if (request.command.startsWith("test -f")) return "probe";
  if (request.command.startsWith("mkdir -p")) return "upload";
  const payload = helperRequestOf(request);
  if (payload === null) return "other";
  return payload.cmd === "transcript" && "mirror" in payload.args ? "transcript:mirror" : payload.cmd;
}

async function makeHarness(): Promise<Harness> {
  const rig = await makeTestRig();
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  const people = [
    { id: OWNER, name: "Sam Lee", createdAt: 1, updatedAt: 1 },
    { id: READER, name: "Alex Lin", createdAt: 1, updatedAt: 1 },
  ];
  await writeFile(join(shared, "people.json"), JSON.stringify({ people }));
  const cloudDir = join(rig.root, "srv-game");
  await mkdir(cloudDir, { recursive: true });
  await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: CLOUD_WS, dir: cloudDir, name: "game", createdBy: { id: OWNER }, createdAt: 1 }] }));
  const ownerConfigPath = join(rig.root, "owner-config", "remote.json");
  await mkdir(join(rig.root, "owner-config"), { recursive: true });
  await writeFile(ownerConfigPath, JSON.stringify({ hosts: [{ id: "cloud-1", name: BOX, ssh: "dev@example.com", me: { id: OWNER, name: "Sam Lee" } }] }));
  const sessionsDir = join(rig.root, "owner-local", "sessions");
  const harness = { rig, ownerConfigPath, sessionsDir, views: [], inFlight: 0, teamOffline: false, chatCalls: [], streams: [], streamsDown: false, hold: null, releaseHold: () => undefined, held: 0, teamInFlight: 0, closed: false, chats: [], services: [] } as unknown as Harness;
  const ownerExec: SshExecutor = async (request) => {
    if (harness.closed) return OFFLINE;
    harness.inFlight += 1;
    try {
      return await rig.exec(request);
    } finally {
      harness.inFlight -= 1;
    }
  };
  let current: MirrorService | null = null;
  harness.store = new SessionStore(sessionsDir, undefined, undefined, {
    onRecordAppended: (id) => current?.onRecordAppended(id),
    onLogReplaced: (id) => current?.onLogReplaced(id),
    onLogSeeded: (id) => current?.onLogSeeded(id),
    onRemoved: (id) => current?.onRemoved(id),
    onMetaWritten: (id) => current?.onMetaWritten(id),
  });
  const build = (): MirrorService =>
    new MirrorService({
      configPath: ownerConfigPath,
      sessions: harness.store,
      hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_PRIVATE,
      clientVersion: "0.0.0-test",
      exec: ownerExec,
      onChange: (views) => (harness.views = views),
      tuning: FAST,
    });
  harness.mirror = build();
  current = harness.mirror;
  harness.restartOwner = async () => {
    await harness.mirror.stop();
    harness.mirror = build();
    current = harness.mirror;
    await harness.mirror.start();
  };
  return harness;
}

function teamExec(record: boolean): SshExecutor {
  return async (request) => {
    if (record) h.chatCalls.push(commandOf(request));
    if (h.teamOffline || h.closed) return OFFLINE;
    h.teamInFlight += 1;
    try {
      const result = await h.rig.exec(request);
      const hold = h.hold;
      // 只扣第一次（被扣的那次之后的读副本照常：停住后的复查不许也被扣住）
      if (hold !== null && h.held === 0 && commandOf(request) === "transcript:mirror") {
        h.held += 1;
        await hold;
      }
      return result;
    } finally {
      h.teamInFlight -= 1;
    }
  };
}

const teamStreamer: SshStreamer = (request) => {
  if (h.teamOffline || h.streamsDown || h.closed) {
    setTimeout(() => request.onExit({ code: 255, signal: null, stderr: OFFLINE.stderr, spawnError: null, killed: false }), 10);
    return { kill: () => undefined };
  }
  const stream = h.rig.stream(request);
  h.streams.push(stream);
  return stream;
};

async function snapshotFor(config: RemoteConfig | (() => Promise<RemoteConfig | null>)): Promise<RemoteSnapshot | null> {
  const service = new RemoteService({
    configPath: join(h.rig.root, "unused.json"),
    exec: teamExec(false),
    loadConfig: typeof config === "function" ? config : () => Promise.resolve(config),
  });
  h.services.push(service);
  return service.sync();
}

function mirrorRows(snapshot: RemoteSnapshot | null): RemoteSnapshot["workspaces"][number]["sessions"] {
  return snapshot?.workspaces.flatMap((workspace) => workspace.sessions.filter((session) => session.origin !== undefined)) ?? [];
}

interface Reader {
  chat: RemoteChatService;
  /** onTurn 报过的；看副本不该报任何回合 */
  turns: string[];
  snapshot: RemoteSnapshot | null;
  refresh: () => Promise<void>;
}

/**
 * 停住的视图兜底复查的间隔（测试里调短）。要比「停住之后 800ms 内不再问」那几条断言的窗口长得多，
 * 那几条看的是「不是错误循环」
 */
const RECHECK_MS = 2500;

async function makeReader(config: RemoteConfig = TEAM, mirrorRecheckMs = RECHECK_MS, cache: ViewCache | null = null): Promise<Reader> {
  const reader: Reader = {
    snapshot: await snapshotFor(config),
    chat: null as unknown as RemoteChatService,
    turns: [],
    refresh: async () => {
      reader.snapshot = await snapshotFor(config);
    },
  };
  reader.chat = new RemoteChatService({
    exec: teamExec(true),
    streamer: teamStreamer,
    loadConfig: () => Promise.resolve(config),
    getSnapshot: () => reader.snapshot,
    requestSidebarSync: () => undefined,
    onTurn: (ref, state) => reader.turns.push(`${ref.sessionId}:${state}`),
    intervalMs: 150,
    followOptions: { backoffMs: [50, 100, 200], helperArgs: FOLLOW_FAST },
    mirrorRecheckMs,
    cache,
  });
  h.chats.push(reader.chat);
  return reader;
}

function refOf(snapshot: RemoteSnapshot | null, sessionId: string): RemoteSessionRef {
  for (const workspace of snapshot?.workspaces ?? []) {
    const row = workspace.sessions.find((session) => session.id === sessionId && session.origin !== undefined);
    if (row?.origin !== undefined) return { host: workspace.host, dir: workspace.dir, sessionId, mirror: { linkId: row.origin.linkId } };
  }
  throw new Error(`no mirrored row for ${sessionId}`);
}

async function open(reader: Reader, ref: RemoteSessionRef): Promise<RemoteTranscriptUpdate[]> {
  const pushes: RemoteTranscriptUpdate[] = [];
  await reader.chat.watch({}, ref, (update) => pushes.push(update));
  return pushes;
}

type Ok = Extract<RemoteReadResult, { ok: true }>;

function okResults(pushes: readonly RemoteTranscriptUpdate[]): Ok[] {
  return pushes.map((push) => push.result).filter((result): result is Ok => result.ok);
}

/** reset 整份替换、否则按 id 覆盖；失败不清——同 renderer 的 mergeRemoteRead */
function merged(pushes: readonly RemoteTranscriptUpdate[]): RemoteRecord[] {
  let records: RemoteRecord[] = [];
  for (const result of okResults(pushes)) {
    if (result.reset) records = [...result.records];
    else {
      for (const record of result.records) {
        const index = records.findIndex((existing) => existing.id === record.id);
        if (index >= 0) records[index] = record;
        else records.push(record);
      }
    }
  }
  return records;
}

function last(pushes: readonly RemoteTranscriptUpdate[]): RemoteReadResult | undefined {
  return pushes.at(-1)?.result;
}

/**
 * 主人本机看到的生效视图（store.load：parseLogLine + foldReverts），每条过上传的改写（mirrorLine）——
 * 队友应当看到恰好这一份（文档里的改写：图的数据拿掉、意图召回卡不传）
 */
async function ownerView(id: string): Promise<unknown[]> {
  const detail = await h.store.load(id);
  assert.ok(detail !== null);
  const out: unknown[] = [];
  for (const record of detail.transcript) {
    const line = mirrorLine(JSON.stringify(record));
    if (line !== null) out.push(JSON.parse(line));
  }
  return out;
}

async function linkShared(): Promise<string> {
  const result = await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: "cloud-1", cloudWorkspaceId: CLOUD_WS });
  assert.deepEqual(result, { ok: true });
  const link = (await loadRemoteConfig(h.ownerConfigPath))?.links[0];
  assert.ok(link !== undefined);
  return link.linkId;
}

async function expected(id: string): Promise<string> {
  const raw = await readFile(join(h.sessionsDir, `${id}.jsonl`), "utf8");
  return raw
    .slice(0, raw.lastIndexOf("\n") + 1)
    .split("\n")
    .slice(0, -1)
    .map((line) => mirrorLine(line) ?? "")
    .join("");
}

/** 主人那侧闲下来了：云端副本恰好等于本地、状态 synced、没有在飞的调用 */
async function settled(linkId: string, id: string): Promise<void> {
  await waitFor(
    async () => {
      if (h.inFlight !== 0 || h.views[0]?.state !== "synced") return false;
      const copy = await readMirrorCopy(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions"), id);
      return copy !== null && copy.text === (await expected(id));
    },
    WITHIN,
    "owner idle and in sync",
  );
}

/** 改 link.json（原子替换，读者不会读到半截）：模拟「主人关着应用、时间过去了」 */
async function patchLink(linkId: string, patch: Record<string, unknown>): Promise<void> {
  const path = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "link.json");
  const current = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  await writeFile(`${path}.tmp`, JSON.stringify({ ...current, ...patch }));
  await rename(`${path}.tmp`, path);
}

/** 不变式：同一代里游标（字节偏移）只进不退（推给界面的每一份成功结果按顺序看） */
function assertCursorsForward(pushes: readonly RemoteTranscriptUpdate[]): void {
  let previous: { generation: string; offset: number } | null = null;
  for (const result of okResults(pushes)) {
    const match = /^g(\d+):(\d+)$/.exec(result.cursor);
    assert.ok(match !== null, `cursor shape: ${String(result.cursor)}`);
    const current = { generation: match[1] ?? "", offset: Number(match[2]) };
    if (previous !== null && previous.generation === current.generation) {
      assert.ok(current.offset >= previous.offset, `cursor moved backwards in g${current.generation}: ${String(previous.offset)} -> ${String(current.offset)}`);
    }
    previous = current;
  }
}

async function sameAsOwner(pushes: readonly RemoteTranscriptUpdate[], id: string): Promise<boolean> {
  try {
    assert.deepEqual(merged(pushes), await ownerView(id));
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  counter = 0;
  h = await makeHarness();
});

afterEach(async () => {
  try {
    h.closed = true;
    h.releaseHold();
    for (const chat of h.chats) chat.stopAll();
    for (const service of h.services) service.stop();
    for (const stream of h.streams) stream.kill();
    await h.mirror.stop();
    // 已经在飞的调用落定再删临时目录（被扣住的那次也会在 hold 落定后回来）
    await waitFor(async () => h.inFlight === 0 && h.teamInFlight === 0, WITHIN, "in-flight calls drained");
  } finally {
    await h.rig.cleanup();
  }
});

describe("镜像会话：列表（行为 1、2）", { skip: POSIX_ONLY }, () => {
  test("没共享的工作区对谁的列表都没有贡献：快照里没有镜像行、没有它的标题或内容", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { title: "私有标题" }));
    await h.store.record(S1, userItem(SECRET));
    await sleep(200);
    const snapshot = await snapshotFor(TEAM);
    assert.equal(snapshot?.workspaces.length, 1);
    assert.deepEqual(mirrorRows(snapshot), []);
    assert.ok(!JSON.stringify(snapshot).includes("私有标题"));
  });

  test("共享后：已有的与新建的几秒内出现在队友快照里，归在主人名下、带来历；本机自己的不出现；同一人另一台电脑的归到「我」；改名跟上", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { title: "调参记录" }));
    await h.store.record(S1, userItem("一"));
    await h.store.ensureSession(meta(S3, WS_PRIVATE, { title: "私有标题" }));
    const linkId = await linkShared();
    const started = Date.now();
    await waitFor(async () => mirrorRows(await snapshotFor(TEAM)).length === 1, WITHIN, "existing session listed");
    assert.ok(Date.now() - started < 5000);
    await h.store.ensureSession(meta(S2, WS_SHARED, { title: "新建的" }));
    await h.store.record(S2, userItem("二"));
    const newAt = Date.now();
    await waitFor(async () => mirrorRows(await snapshotFor(TEAM)).length === 2, WITHIN, "new session listed");
    assert.ok(Date.now() - newAt < 5000, `new session took ${String(Date.now() - newAt)}ms`);

    const team = await snapshotFor(TEAM);
    const row = mirrorRows(team).find((session) => session.id === S1);
    assert.ok(row !== undefined);
    // 归在主人名下：author.id 是他在这台互联电脑上的身份（与他的云端会话同一个 id，侧栏按它归组）；名字按名册现查
    assert.deepEqual(row.author, { id: OWNER, name: "Sam Lee" });
    assert.equal(row.title, "调参记录");
    assert.equal(row.origin?.kind, "mirror");
    assert.equal(row.origin?.linkId, linkId);
    assert.equal(row.origin?.ownerOnline, true);
    assert.equal(row.origin?.readable, true);
    assert.equal(team?.workspaces[0]?.me, READER);
    assert.ok(!JSON.stringify(team).includes("私有标题"));

    // 本机自己共享上去的不出现（它们就在本地工作区里）
    const own = await snapshotFor(() => loadRemoteConfig(h.ownerConfigPath));
    assert.equal(own?.workspaces[0]?.me, OWNER);
    assert.deepEqual(mirrorRows(own), []);

    // 同一个人的另一台电脑（同一身份、本机没有这条关联）：照常列出，author.id 等于 me → 侧栏归到「我」
    const otherDevice = await snapshotFor({ hosts: [host("cloud-2", OWNER, "Sam Lee")], links: [] });
    const mine = mirrorRows(otherDevice);
    assert.equal(mine.length, 2);
    assert.ok(mine.every((session) => session.author?.id === otherDevice?.workspaces[0]?.me));

    await h.store.rename(S1, "改过的标题");
    await waitFor(async () => mirrorRows(await snapshotFor(TEAM)).some((session) => session.id === S1 && session.title === "改过的标题"), WITHIN, "rename shows");
  });
});

describe("镜像会话：打开（行为 3）", { skip: POSIX_ONLY }, () => {
  test("打开看到与主人本机同一份生效视图，新记录几秒内到；发话 / 停在主进程被拒、不调助手", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { title: "调参记录" }));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S1, assistantItem("好的"));
    await h.store.record(S1, { id: "ir1", role: "intent-recall", timestamp: 9, hits: [{ title: "别的会话的标题" }] } as never);
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader();
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    assert.equal(okResults(pushes)[0]?.reset, true);
    assert.deepEqual(merged(pushes), await ownerView(S1));
    assert.ok(!JSON.stringify(merged(pushes)).includes("别的会话的标题"));
    assert.equal(okResults(pushes).at(-1)?.mirror?.ownerOnline, true);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");

    const at = Date.now();
    await h.store.record(S1, userItem("二"));
    await h.store.record(S1, assistantItem("收到"));
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "new records reach the open view");
    assert.ok(Date.now() - at < 5000, `took ${String(Date.now() - at)}ms`);

    // 发话 / 停：ref 带 mirror 的，和「ref 不带、但快照里它是副本」的，都拒，且一个助手调用都不发
    const before = h.chatCalls.length;
    assert.deepEqual(await reader.chat.send({ ...ref, isNew: false, text: "替他发一句" }), {
      started: false,
      failure: "read-only",
      detail: "this session runs on its owner's computer; only they can send to it",
    });
    const bare = { host: ref.host, dir: ref.dir, sessionId: ref.sessionId };
    assert.equal((await reader.chat.send({ ...bare, isNew: false, text: "替他发一句" })).started, false);
    assert.deepEqual(await reader.chat.stop({ ...ref, turnId: "t-1" }), {
      stopped: false,
      reason: "read-only",
      detail: "this session runs on its owner's computer; only they can stop it",
    });
    assert.equal((await reader.chat.stop({ ...bare, turnId: "t-1" })).stopped, false);
    assert.deepEqual(h.chatCalls.slice(before).filter((name) => name === "start" || name === "stop"), []);
    assert.equal(h.chatCalls.length, before, "发话 / 停没有产生任何助手调用");
    assert.deepEqual(reader.turns, [], "看副本不报回合起止：侧栏里那一行不是我的");
  });
});

describe("镜像会话：主人不在线（行为 4）", { skip: POSIX_ONLY }, () => {
  test("主人关了应用：照样读到最后提交的；视图说何时同步、主人不在线；行不说在跑；回来后补上，不重不乱序", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { title: "调参记录" }));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await patchLink(linkId, { running: [S1] });
    assert.equal(mirrorRows(await snapshotFor(TEAM))[0]?.state, "running");

    // 主人关了应用、过了一阵：aliveAt 停在很久以前（link.json 里 running 还写着它）
    await h.mirror.stop();
    const stale = Date.now() - 10 * 60_000;
    await patchLink(linkId, { aliveAt: stale, running: [S1] });
    const reader = await makeReader();
    const row = mirrorRows(reader.snapshot)[0];
    assert.equal(row?.state, "idle", "主人不在线时绝不说在跑");
    assert.equal(row?.origin?.ownerOnline, false);
    assert.ok(row !== undefined && row.origin !== undefined && Math.abs(row.origin.syncedAt - Date.now()) < 60_000);
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    assert.deepEqual(merged(pushes), await ownerView(S1));
    const info = okResults(pushes).at(-1)?.mirror;
    assert.equal(info?.ownerOnline, false);
    assert.ok(info !== undefined && Math.abs(info.syncedAt - Date.now()) < 60_000, "同步时刻换到本机钟");

    // 关着的时候写的；主人回来（重启应用）：补上，界面看到的恰好是主人那份，没有重复、顺序一致
    await h.store.record(S1, userItem("关着时写的一"));
    await h.store.record(S1, userItem("关着时写的二"));
    await h.restartOwner();
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "caught up after owner returns");
    const ids = merged(pushes).map((record) => record.id);
    assert.equal(new Set(ids).size, ids.length);
    await waitFor(async () => okResults(pushes).at(-1)?.mirror?.ownerOnline === true, WITHIN, "owner online again");
  });
});

describe("镜像会话：停止共享（行为 5）", { skip: POSIX_ONLY }, () => {
  test("下一次同步就从列表里消失；开着的视图被告知「不再共享」，不再连、不再问", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { title: "调参记录" }));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader();
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    assert.deepEqual(mirrorRows(await snapshotFor(TEAM)), []);
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "open view told");
    const result = last(pushes);
    assert.ok(result !== undefined && !result.ok);
    assert.equal(result.failure, "missing");
    assert.equal(reader.chat.followState(ref), null, "follow 停了");
    // 不是错误循环：之后既不再推、也不再问助手
    const pushesBefore = pushes.length;
    const callsBefore = h.chatCalls.length;
    await sleep(800);
    assert.equal(pushes.length, pushesBefore);
    assert.equal(h.chatCalls.length, callsBefore);
    // 界面上的记录还在（失败不清）
    assert.ok(merged(pushes).length > 0);
  });

  test("follow 连不上（只靠轮询）时停止共享：告知一次就停，不再轮询", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    h.streamsDown = true;
    const reader = await makeReader();
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    assert.ok(last(pushes)?.ok);
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "told by polling");
    const result = last(pushes);
    assert.ok(result !== undefined && !result.ok && result.failure === "missing");
    const reads = (): number => h.chatCalls.filter((call) => call === "transcript:mirror").length;
    const before = reads();
    const told = pushes.length;
    await sleep(800);
    assert.equal(reads(), before, "停住之后不再问助手（轮询间隔 150ms，800ms 里本该问好几次）");
    assert.equal(pushes.length, told);
  });
});

describe("镜像会话：只给看传上来的（行为 6）", { skip: POSIX_ONLY }, () => {
  test("图片换成「没有同步」的占位，太大的一条换成「太大」的占位，摆回原位", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, {
      id: "img1",
      role: "user",
      content: [{ type: "text", text: "看图" }, { type: "image", data: "UElYRUxTLXNlY3JldA==", mimeType: "image/png" }],
      timestamp: 3000,
    });
    await h.store.record(S1, userItem("x".repeat(9 * 1024 * 1024)));
    const bigId = `u${String(counter)}`;
    await h.store.record(S1, userItem("之后"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader();
    const pushes = await open(reader, refOf(reader.snapshot, S1));
    const records = merged(pushes);
    assert.deepEqual(
      records.map((record) => record.id),
      ["img1", bigId, `u${String(counter)}`],
    );
    const image = records[0];
    assert.ok(image !== undefined && image.role === "user");
    assert.deepEqual(image.content[1], { type: "image", data: "", mimeType: "image/png", omitted: "not-synced" });
    assert.ok(!JSON.stringify(records).includes("UElYRUxTLXNlY3JldA=="));
    const big = records[1] as unknown as Record<string, unknown>;
    assert.equal(big["role"], "user");
    assert.deepEqual(big["content"], []);
    assert.equal(big["omitted"], "too-large");
    assert.ok(typeof big["omittedBytes"] === "number" && big["omittedBytes"] > 8 * 1024 * 1024);
  });
});

describe("镜像会话：历史改写（行为 7）", { skip: POSIX_ONLY }, () => {
  test("回退 / 撤销 / 压缩：读时折叠，与主人本机同一份；开着的视图收到 reset", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S1, assistantItem("答一"));
    const second = userItem("二");
    await h.store.record(S1, second);
    await h.store.record(S1, assistantItem("答二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader();
    const pushes = await open(reader, refOf(reader.snapshot, S1));
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "initial");
    const resetsBefore = okResults(pushes).filter((result) => result.reset).length;
    const revert: SessionRecord = { role: "revert", id: "rv1", targetMessageId: second.id, restored: [], timestamp: 5000 };
    await h.store.record(S1, revert);
    await h.store.record(S1, userItem("三"));
    await h.store.record(S1, { role: "compacted", id: "cp1", summary: "前面聊了一和三", tokensBefore: 1000, timestamp: 6000 });
    await h.store.record(S1, { role: "undo", id: "ud1", turnId: "ft-none", restored: [], timestamp: 6100 });
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "folded like the owner");
    assert.ok(!merged(pushes).some((record) => record.id === second.id), "被回退的那条不在");
    assert.ok(okResults(pushes).filter((result) => result.reset).length > resetsBefore, "回退让开着的视图整份换");
  });

  test("整份替换（新的一代）：开着的视图换成新内容", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("旧的一"));
    await h.store.record(S1, userItem("旧的二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader();
    const pushes = await open(reader, refOf(reader.snapshot, S1));
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "initial");
    await h.store.commitImportUpdate(S1, [userItem("新的一"), userItem("新的二"), userItem("新的三")], { recentQueries: [], stats: null, updatedAt: 9000 });
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "replaced");
    assert.ok(!JSON.stringify(merged(pushes)).includes("旧的"));
  });

  test("会话被删 / 移出共享的工作区：副本消失，开着的视图被告知", async () => {
    for (const id of [S1, S3]) {
      await h.store.ensureSession(meta(id, WS_SHARED));
      await h.store.record(id, userItem(`内容 ${id.slice(0, 2)}`));
    }
    const linkId = await linkShared();
    for (const id of [S1, S3]) await settled(linkId, id);
    const reader = await makeReader();
    const views = new Map<string, RemoteTranscriptUpdate[]>();
    for (const id of [S1, S3]) views.set(id, await open(reader, refOf(reader.snapshot, id)));
    await h.store.remove(S1);
    await h.store.relocate(S3, WS_PRIVATE, "/repo/private");
    for (const id of [S1, S3]) {
      const pushes = views.get(id) ?? [];
      await waitFor(async () => last(pushes)?.ok === false, WITHIN, `view of ${id} told`);
      const result = last(pushes);
      assert.ok(result !== undefined && !result.ok && result.failure === "missing");
    }
    assert.deepEqual(mirrorRows(await snapshotFor(TEAM)), []);
  });

  test("主人归档（2026-12-19 起不删副本）：行还在、带 archived；开着的视图不被打断、接着跟；取消归档后 archived 没了，内容始终与主人一致", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.ensureSession(meta(S2, WS_SHARED, { archived: true }));
    await h.store.record(S2, userItem("共享之前就归档了"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await settled(linkId, S2);
    const reader = await makeReader();
    const rowOf = (id: string): RemoteSnapshot["workspaces"][number]["sessions"][number] | undefined =>
      mirrorRows(reader.snapshot).find((row) => row.id === id);
    assert.equal(rowOf(S1)?.origin?.archived, undefined);
    assert.equal(rowOf(S2)?.origin?.archived, true);
    const archivedView = await open(reader, refOf(reader.snapshot, S2));
    await waitFor(() => sameAsOwner(archivedView, S2), WITHIN, "archived copy readable");
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");
    await h.store.setArchived(S1, true);
    await h.store.record(S1, userItem("归档之后写的"));
    await settled(linkId, S1);
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "open view follows the archived session");
    assert.ok(pushes.every((push) => push.result.ok), "归档不打断开着的视图");
    await reader.refresh();
    assert.equal(rowOf(S1)?.origin?.archived, true);
    await h.store.setArchived(S1, false);
    await waitFor(async () => {
      await reader.refresh();
      return rowOf(S1)?.origin?.archived === undefined;
    }, WITHIN, "unarchived row back to normal");
    assert.ok(pushes.every((push) => push.result.ok));
    assert.ok(await sameAsOwner(pushes, S1));
  });
});

describe("镜像会话：没有互联电脑 / 连不上（行为 8）", () => {
  test("没配互联电脑：快照为空、打开回 offline，不调任何助手", async () => {
    const reader = await makeReader({ hosts: [], links: [] });
    assert.deepEqual(reader.snapshot, { workspaces: [] });
    const pushes = await open(reader, { host: BOX, dir: "/srv/game", sessionId: S1, mirror: { linkId: "lk-0123456789abcdef" } });
    const result = last(pushes);
    assert.ok(result !== undefined && !result.ok && result.failure === "offline");
    assert.deepEqual(h.chatCalls, []);
  });

  test("开着的时候连不上：视图停在最后的内容、只告知一次（不是错误循环）；连回来接着跟", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader();
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");
    const before = merged(pushes);
    h.teamOffline = true;
    for (const stream of h.streams) stream.kill();
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "told offline");
    const result = last(pushes);
    assert.ok(result !== undefined && !result.ok && result.failure === "offline");
    const failures = pushes.length;
    await sleep(1000);
    assert.equal(pushes.length, failures, "同一个失败不重复推");
    assert.deepEqual(merged(pushes), before, "最后的内容还在");
    await h.store.record(S1, userItem("断网期间主人写的"));
    await settled(linkId, S1);
    h.teamOffline = false;
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "caught up after reconnect");
  });
});

describe("镜像会话：没了又回来（开着的视图不用重开就接上）", { skip: POSIX_ONLY }, () => {
  function resumedAfterMissing(pushes: readonly RemoteTranscriptUpdate[]): boolean {
    const told = pushes.findLastIndex((push) => !push.result.ok && push.result.failure === "missing");
    return told >= 0 && pushes.slice(told + 1).some((push) => push.result.ok && push.result.reset) && last(pushes)?.ok === true;
  }

  test("主人移出共享的工作区又移回来：中间说「不再共享」；侧栏再列出它时视图从头接上，与主人一致，follow 接着跟", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S1, assistantItem("答一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    // 兜底复查调到很长：这里只靠「侧栏新快照又列出它」这一路恢复
    const reader = await makeReader(TEAM, 600_000);
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");

    await h.store.relocate(S1, WS_PRIVATE, "/repo/private");
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "open view told");
    const told = last(pushes);
    assert.ok(told !== undefined && !told.ok && told.failure === "missing", "移出期间说不再共享");
    await reader.refresh();
    assert.deepEqual(mirrorRows(reader.snapshot), [], "侧栏里也没了");
    const callsWhileGone = h.chatCalls.length;
    await sleep(800);
    assert.equal(h.chatCalls.length, callsWhileGone, "侧栏没再列出它：不问");

    await h.store.relocate(S1, WS_SHARED, "/repo/game");
    await h.store.record(S1, userItem("取消归档后写的"));
    await settled(linkId, S1);
    assert.equal(last(pushes)?.ok, false, "侧栏还没同步之前视图不动（不靠紧循环发现）");
    await reader.refresh();
    assert.equal(mirrorRows(reader.snapshot).length, 1);
    await waitFor(async () => resumedAfterMissing(pushes), WITHIN, "view resumed");
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "equal to owner");
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live again");
    await h.store.record(S1, userItem("恢复之后又写的"));
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "follows after resume");
  });

  test("开着的视图在电脑改名之后照样跟：快照换成新名字、带 renamed 时按旧名字打开的那个视图也接上", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const config: RemoteConfig = { hosts: [host("cloud-t", READER, "Alex Lin")], links: [] };
    const reader = await makeReader(config, 600_000);
    assert.ok(reader.snapshot !== null && !("renamed" in reader.snapshot));
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");

    await h.store.relocate(S1, WS_PRIVATE, "/repo/private");
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "open view told");
    await reader.refresh();
    config.hosts = config.hosts.map((entry) => ({ ...entry, name: "Lab box 2", formerNames: [BOX] }));
    await h.store.relocate(S1, WS_SHARED, "/repo/game");
    await h.store.record(S1, userItem("改名后写的"));
    await settled(linkId, S1);
    await reader.refresh();
    assert.deepEqual(reader.snapshot?.renamed, { [BOX]: "Lab box 2" });
    assert.equal(refOf(reader.snapshot, S1).host, "Lab box 2");
    await waitFor(async () => resumedAfterMissing(pushes), WITHIN, "view resumed");
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "equal to owner");
  });

  test("关联目录在互联电脑上被删、主人下一次同步按同一个关联 id 重建：视图中间说「不再共享」，之后自己接上", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader(TEAM, 1000);
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");

    await rm(join(h.rig.home, ".orbita-shared", "mirrors", linkId), { recursive: true, force: true });
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "open view told");
    const told = last(pushes);
    assert.ok(told !== undefined && !told.ok && told.failure === "missing");

    // 主人写一条：推送撞上「关联不在」→ 对账按同一个 linkId 重建、全部重传。读者这边不刷新侧栏，只靠兜底复查
    await h.store.record(S1, userItem("重建之后写的"));
    await settled(linkId, S1);
    await waitFor(async () => resumedAfterMissing(pushes), WITHIN, "view resumed");
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "equal to owner");
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live again");
  });

  test("停止共享再重新共享（新的关联 id）：旧视图停在「不再共享」、只低频复查；按侧栏里新的那一行打开是对的", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const oldLink = await linkShared();
    await settled(oldLink, S1);
    const reader = await makeReader(TEAM, 1000);
    const oldRef = refOf(reader.snapshot, S1);
    const pushes = await open(reader, oldRef);
    await waitFor(async () => reader.chat.followState(oldRef) === "live", WITHIN, "follow live");
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "open view told");
    const newLink = await linkShared();
    assert.notEqual(newLink, oldLink);
    await settled(newLink, S1);
    await reader.refresh();
    const reads = (): number => h.chatCalls.filter((call) => call === "transcript:mirror").length;
    const before = reads();
    const told = pushes.length;
    await sleep(3000);
    assert.equal(pushes.length, told, "旧视图不跳、不闪");
    const result = last(pushes);
    assert.ok(result !== undefined && !result.ok && result.failure === "missing");
    assert.ok(reads() - before <= 4, `不是紧循环：3 秒里复查了 ${String(reads() - before)} 次`);
    const fresh = await open(reader, refOf(reader.snapshot, S1));
    assert.deepEqual(merged(fresh), await ownerView(S1));
  });
});

describe("镜像会话：follow 掉线时的轮询迟到（时序）", { skip: POSIX_ONLY }, () => {
  async function holdOnePoll(): Promise<() => void> {
    let release: () => void = () => undefined;
    h.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.releaseHold = () => {
      h.hold = null;
      release();
    };
    h.held = 0;
    h.streamsDown = true;
    for (const stream of h.streams) stream.kill();
    await waitFor(async () => h.held > 0, WITHIN, "poll held");
    return h.releaseHold;
  }

  test("follow 报了「不在了」之后才回来的旧拉取不推：视图停在「不再共享」，不跳回旧内容", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader();
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");
    // 轮询拉到了删之前的内容，结果迟迟不回
    const release = await holdOnePoll();
    await h.store.remove(S1);
    await waitFor(
      async () => (await readMirrorCopy(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions"), S1)) === null,
      WITHIN,
      "copy removed",
    );
    h.streamsDown = false;
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "told missing");
    const told = pushes.length;
    release();
    await sleep(800);
    const result = last(pushes);
    assert.ok(result !== undefined && !result.ok && result.failure === "missing", "迟到的旧拉取不许把视图推回旧内容");
    assert.equal(pushes.length, told);
  });

  test("主人回来之后才回来的旧拉取（那时主人还离线）不盖掉新状态：视图说主人在线", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    await patchLink(linkId, { aliveAt: Date.now() - 10 * 60_000 });
    const reader = await makeReader();
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");
    assert.equal(okResults(pushes).at(-1)?.mirror?.ownerOnline, false);
    // 轮询拉到「主人离线」，结果迟迟不回；其间主人回来、follow 连回来报「在线」
    const release = await holdOnePoll();
    await h.restartOwner();
    await settled(linkId, S1);
    h.streamsDown = false;
    await waitFor(async () => okResults(pushes).at(-1)?.mirror?.ownerOnline === true, WITHIN, "owner online");
    release();
    await sleep(800);
    assert.equal(okResults(pushes).at(-1)?.mirror?.ownerOnline, true, "迟到的旧观察不许把主人说回离线");
  });

  test("停住之前发出、恢复之后才回来的旧拉取不动视图：恢复后的内容与游标不被旧的一代盖掉", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader(TEAM, 1000);
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");
    // 轮询拉到了移出之前的那一代，结果迟迟不回
    const release = await holdOnePoll();
    await h.store.relocate(S1, WS_PRIVATE, "/repo/private");
    await waitFor(
      async () => (await readMirrorCopy(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions"), S1)) === null,
      WITHIN,
      "copy removed",
    );
    h.streamsDown = false;
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "told missing");
    await h.store.relocate(S1, WS_SHARED, "/repo/game");
    await settled(linkId, S1);
    await waitFor(async () => last(pushes)?.ok === true && (await sameAsOwner(pushes, S1)), WITHIN, "resumed");
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live again");
    const cursor = okResults(pushes).at(-1)?.cursor;
    const resumed = pushes.length;
    release();
    await sleep(800);
    assert.equal(pushes.length, resumed, "迟到的旧拉取不许再推（它带的是旧的一代）");
    assert.equal(okResults(pushes).at(-1)?.cursor, cursor);
    assert.ok(await sameAsOwner(pushes, S1));
  });

  /**
   * 一次拉取在飞（结果扣着）、其间 follow 连回来把同一段及之后的行（含回退 / 换代）先吃进视图，然后放行那次拉取。
   * 主人那侧在 change() 里改；结束时视图必须等于主人那份，且游标在同一代里只进不退
   */
  async function pullOverlapsFollow(change: () => Promise<void>): Promise<void> {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S1, assistantItem("答一"));
    await h.store.record(S1, userItem("二"));
    await h.store.record(S1, assistantItem("答二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reader = await makeReader();
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");
    // 断开：follow 掉线、一次性调用也连不上（这期间不会有拉取把新行先吃掉）
    h.teamOffline = true;
    for (const stream of h.streams) stream.kill();
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "told offline");
    await h.store.record(S1, userItem("三"));
    await h.store.record(S1, assistantItem("答三"));
    await settled(linkId, S1);
    // 连回来、但 follow 还连不上：下一次轮询读到「三 / 答三」，结果扣住
    let release: () => void = () => undefined;
    h.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.releaseHold = () => {
      h.hold = null;
      release();
    };
    h.held = 0;
    h.streamsDown = true;
    h.teamOffline = false;
    await waitFor(async () => h.held > 0, WITHIN, "poll held");
    await change();
    await settled(linkId, S1);
    h.streamsDown = false;
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "follow applied the change");
    // 放行那次早就过时的拉取：它的行不许再吃一遍
    h.releaseHold();
    await sleep(800);
    assert.ok(await sameAsOwner(pushes, S1), "过时的拉取把已经回退 / 换掉的记录又放回来了");
    assertCursorsForward(pushes);
    await h.store.record(S1, userItem("之后"));
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "still follows");
    assertCursorsForward(pushes);
    const copy = await readMirrorCopy(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions"), S1);
    assert.ok(copy !== null);
    await waitFor(
      async () => okResults(pushes).at(-1)?.cursor === `g${String(copy.generation)}:${String(Buffer.byteLength(copy.text))}`,
      WITHIN,
      "cursor at the committed end",
    );
  }

  test("拉取在飞、follow 先吃了同一段及之后的回退：拉取回来不再吃一遍（回退掉的不复活）", async () => {
    await pullOverlapsFollow(async () => {
      const detail = await h.store.load(S1);
      const target = detail?.transcript.find((record) => record.role === "user" && JSON.stringify(record).includes("二"));
      assert.ok(target !== undefined);
      const revert: SessionRecord = { role: "revert", id: "rv-overlap", targetMessageId: target.id, restored: [], timestamp: 7000 };
      await h.store.record(S1, revert);
    });
  });

  test("拉取在飞（A 代）、follow 先换到了 B 代：拉取带着 A 代的行回来不许动视图", async () => {
    await pullOverlapsFollow(async () => {
      await h.store.commitImportUpdate(S1, [userItem("新的一"), userItem("新的二")], { recentQueries: [], stats: null, updatedAt: 9000 });
    });
  });
});

describe("镜像副本：本机缓存先显示", { skip: POSIX_ONLY }, () => {
  async function openOnce(cacheDir: string, id: string): Promise<void> {
    const cache = new ViewCache({ dir: cacheDir, debounceMs: 20 });
    const reader = await makeReader(TEAM, RECHECK_MS, cache);
    const pushes = await open(reader, refOf(reader.snapshot, id));
    await waitFor(() => sameAsOwner(pushes, id), WITHIN, "first open");
    reader.chat.stopAll();
    await cache.flush();
  }

  function live(pushes: readonly RemoteTranscriptUpdate[]): RemoteTranscriptUpdate[] {
    return pushes.filter((push) => !push.result.ok || push.result.cached === undefined);
  }

  function texts(records: readonly RemoteRecord[]): string[] {
    return records.map((record) => (record.role === "user" && record.content[0]?.type === "text" ? record.content[0].text : record.role));
  }

  test("重开：第一推是缓存（之前没有任何助手调用），随后整份换成主人那份、照常跟；缓存跟着更新", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S1, assistantItem("答一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const cacheDir = join(h.rig.root, "view-cache");
    await openOnce(cacheDir, S1);
    await h.store.record(S1, userItem("关着时写的"));
    await settled(linkId, S1);
    const reader = await makeReader(TEAM, RECHECK_MS, new ViewCache({ dir: cacheDir, debounceMs: 20 }));
    const ref = refOf(reader.snapshot, S1);
    const pushes: RemoteTranscriptUpdate[] = [];
    let callsAtFirstPush = -1;
    const before = h.chatCalls.length;
    await reader.chat.watch({}, ref, (update) => {
      if (pushes.length === 0) callsAtFirstPush = h.chatCalls.length - before;
      pushes.push(update);
    });
    const first = pushes[0]?.result;
    assert.ok(first?.ok === true && first.cached !== undefined && first.reset);
    assert.deepEqual(texts(first.records), ["一", "assistant"]);
    assert.equal(callsAtFirstPush, 0);
    const firstLive = live(pushes)[0]?.result;
    assert.ok(firstLive?.ok === true && firstLive.reset);
    assert.ok(await sameAsOwner(pushes, S1));
    await waitFor(async () => reader.chat.followState(ref) === "live", WITHIN, "follow live");
    await h.store.record(S1, userItem("之后"));
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "follows");
    assertCursorsForward(live(pushes));
    reader.chat.stopAll();
    const cache = new ViewCache({ dir: cacheDir });
    await waitFor(async () => {
      const loaded = await cache.load({ hostId: "cloud-t", dir: ref.dir, sessionId: S1, linkId });
      return loaded !== null && JSON.stringify(loaded.records) === JSON.stringify(await ownerView(S1));
    }, WITHIN, "cache equals the owner's view");
  });

  for (const [name, change] of [
    [
      "回退",
      async () => {
        const detail = await h.store.load(S1);
        const target = detail?.transcript.find((record) => record.role === "user" && JSON.stringify(record).includes("二"));
        assert.ok(target !== undefined);
        await h.store.record(S1, { role: "revert", id: "rv-closed", targetMessageId: target.id, restored: [], timestamp: 7000 });
      },
    ],
    [
      "整份替换（新的一代，更短）",
      async () => {
        await h.store.commitImportUpdate(S1, [userItem("新的一")], { recentQueries: [], stats: null, updatedAt: 9000 });
      },
    ],
    [
      "整份替换（新的一代，更长）",
      async () => {
        await h.store.commitImportUpdate(S1, [userItem("新的一"), userItem("新的二"), userItem("新的三"), userItem("新的四"), userItem("新的五")], {
          recentQueries: [],
          stats: null,
          updatedAt: 9000,
        });
      },
    ],
  ] as const) {
    test(`关着时历史被改写（${name}）：先画缓存，随后整份换成主人那份，不留被改掉的`, async () => {
      await h.store.ensureSession(meta(S1, WS_SHARED));
      await h.store.record(S1, userItem("一"));
      await h.store.record(S1, userItem("二"));
      await h.store.record(S1, assistantItem("答二"));
      const linkId = await linkShared();
      await settled(linkId, S1);
      const cacheDir = join(h.rig.root, "view-cache");
      await openOnce(cacheDir, S1);
      await change();
      await settled(linkId, S1);
      const reader = await makeReader(TEAM, RECHECK_MS, new ViewCache({ dir: cacheDir, debounceMs: 20 }));
      const pushes = await open(reader, refOf(reader.snapshot, S1));
      const first = pushes[0]?.result;
      assert.ok(first?.ok === true && first.cached !== undefined);
      assert.deepEqual(texts(first.records), ["一", "二", "assistant"]);
      assert.ok(await sameAsOwner(pushes, S1), "互联电脑回的第一推就把缓存整份换成真的");
      assert.ok(!texts(merged(pushes)).includes("二"));
      assertCursorsForward(live(pushes));
    });
  }

  test("连不上：缓存留着、告知一次；连回来自己整份换成主人那份", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const cacheDir = join(h.rig.root, "view-cache");
    await openOnce(cacheDir, S1);
    const reader = await makeReader(TEAM, RECHECK_MS, new ViewCache({ dir: cacheDir, debounceMs: 20 }));
    const ref = refOf(reader.snapshot, S1);
    h.teamOffline = true;
    const pushes = await open(reader, ref);
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "told offline");
    const failure = last(pushes);
    assert.ok(failure !== undefined && !failure.ok && failure.failure === "offline");
    assert.deepEqual(texts(merged(pushes)), ["一"]);
    await sleep(600);
    assert.equal(pushes.length, 2, "同一个失败不重复推");
    await h.store.record(S1, userItem("断网期间写的"));
    await settled(linkId, S1);
    h.teamOffline = false;
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "recovered");
    assertCursorsForward(live(pushes));
  });

  test("「不再共享」：缓存那一条删掉，下次打开没有缓存", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const cacheDir = join(h.rig.root, "view-cache");
    await openOnce(cacheDir, S1);
    const cache = new ViewCache({ dir: cacheDir, debounceMs: 20 });
    const reader = await makeReader(TEAM, RECHECK_MS, cache);
    const ref = refOf(reader.snapshot, S1);
    await h.store.remove(S1);
    await waitFor(
      async () => (await readMirrorCopy(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions"), S1)) === null,
      WITHIN,
      "copy removed",
    );
    const pushes = await open(reader, ref);
    await waitFor(async () => last(pushes)?.ok === false, WITHIN, "told missing");
    const failure = last(pushes);
    assert.ok(failure !== undefined && !failure.ok && failure.failure === "missing");
    reader.chat.stopAll();
    await cache.flush();
    assert.equal(await new ViewCache({ dir: cacheDir }).load({ hostId: "cloud-t", dir: ref.dir, sessionId: S1, linkId }), null);
  });

  test("交错：缓存起步的视图 + 一次拉取在飞（A 代）+ follow 连上先换到 B 代：拉取回来不许动视图；之后照常跟", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S1, assistantItem("答一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const cacheDir = join(h.rig.root, "view-cache");
    await openOnce(cacheDir, S1);
    await h.store.record(S1, userItem("二"));
    await settled(linkId, S1);
    // 重开时 follow 连不上：缓存 → 整份 reset → 退回轮询
    h.streamsDown = true;
    const reader = await makeReader(TEAM, RECHECK_MS, new ViewCache({ dir: cacheDir, debounceMs: 20 }));
    const ref = refOf(reader.snapshot, S1);
    const pushes = await open(reader, ref);
    assert.ok(okResults(pushes)[0]?.cached !== undefined);
    assert.ok(await sameAsOwner(pushes, S1));
    let release: () => void = () => undefined;
    h.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.releaseHold = () => {
      h.hold = null;
      release();
    };
    h.held = 0;
    await h.store.record(S1, userItem("三"));
    await settled(linkId, S1);
    await waitFor(async () => h.held > 0, WITHIN, "poll held");
    // 主人整份替换（B 代）；follow 连上先吃进视图
    await h.store.commitImportUpdate(S1, [userItem("新的一"), userItem("新的二")], { recentQueries: [], stats: null, updatedAt: 9000 });
    await settled(linkId, S1);
    h.streamsDown = false;
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "follow applied generation B");
    h.releaseHold();
    await sleep(800);
    assert.ok(await sameAsOwner(pushes, S1), "迟到的 A 代拉取动了视图");
    assertCursorsForward(live(pushes));
    await h.store.record(S1, userItem("之后"));
    await waitFor(() => sameAsOwner(pushes, S1), WITHIN, "still follows");
    assertCursorsForward(live(pushes));
  });
});
