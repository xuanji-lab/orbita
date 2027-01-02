/** 断言都落在互联电脑那侧的盘上：副本恰好等于本地日志逐行过 mirrorLine 之后的拼接。 */
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports, createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { linkedReferenceVerdict, referenceVerdict, referredByLink, sessionLinkKey } from "../../shared/cloud-mirror.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { NO_PERMISSION_BITS } from "../../shared/test-env.test-util.ts";
import { SessionStore } from "../session/store.ts";
import { loadRemoteConfig } from "./config.ts";
import { MirrorService } from "./mirror.ts";
import { INTERCONNECT_OFF_DETAIL, createInterconnectSwitch, gateExecutor, type InterconnectSwitchControl } from "./interconnect-switch.ts";
import { mirrorLine } from "./mirror-transform.ts";
import type { SshExecRequest, SshExecResult, SshExecutor } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, pathThere, readMirrorCopy, sleep, waitFor, type TestRig } from "./test-rig.ts";

/** 构造参数里的两样（mirror.ts 不为测试导出类型） */
type MirrorDeps = ConstructorParameters<typeof MirrorService>[0];
type MirrorTuning = NonNullable<MirrorDeps["tuning"]>;
type MirrorTimers = NonNullable<MirrorDeps["timers"]>;

const ME = "aa".repeat(16);
const CLOUD_WS = "ws-0123456789ab";
const HOST = "cloud-1";
const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
const WS_PRIVATE = "0b0b0b0b-0000-4000-8000-000000000002";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const S4 = "44444444-4444-4444-8444-444444444444";
const SECRET = "这句只在私有工作区里-7f1e";

const FAST: MirrorTuning = { debounceMs: 20, maxDelayMs: 60, heartbeatMs: 600_000, backoffMs: [80, 160, 320], reconcileMs: 3_600_000 };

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

function imageItem(): TranscriptItem {
  counter += 1;
  return {
    id: `u${String(counter)}`,
    role: "user",
    content: [{ type: "text", text: "看图" }, { type: "image", data: "UElYRUxTLXNlY3JldA==", mimeType: "image/png" }],
    timestamp: 2000 + counter,
  };
}

function commandOf(request: SshExecRequest): string {
  if (request.command.startsWith("test -f")) return "probe";
  if (request.command.startsWith("mkdir -p")) return "upload";
  return payloadOf(request)?.cmd ?? "other";
}

function payloadOf(request: SshExecRequest): { cmd: string; args: { items?: { sessionId: string }[]; running?: string[] } } | null {
  return helperRequestOf(request) as { cmd: string; args: { items?: { sessionId: string }[]; running?: string[] } } | null;
}

/** 心跳是空的 */
function pushedIds(request: SshExecRequest): string[] {
  return (payloadOf(request)?.args.items ?? []).map((item) => item.sessionId);
}

const OFFLINE: SshExecResult = { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null };

interface Harness {
  rig: TestRig;
  store: SessionStore;
  mirror: MirrorService;
  configPath: string;
  sessionsDir: string;
  sent: string[];
  views: CloudLinkView[];
  offline: boolean;
  /**
   * 只对 mirror-push：真执行了（互联电脑上落了盘），但回执丢了。故障在**发出**时定（布置之前已经在飞的推送不受影响），
   * 布置故障前先 settled()：「云端已有」不等于「客户端拿到回执了」
   */
  dropPushReply: number;
  /** 只对 mirror-push：真执行完之后再晚这么久才回（提交了、回执在路上）；同样在发出时定 */
  pushReplyDelayMs: number;
  inFlight: number;
  /** 同时在飞的命令最多几条（一个关联只该有一个上传者：一条） */
  peakInFlight: number;
  /** 按命令名：真执行完之后再晚这么久才回（慢的网络往返；在发出时定） */
  replyDelayMs: Partial<Record<string, number>>;
  /** 按命令名：真执行完之后等这个 promise 落定才回（测试自己决定回执什么时候到；在发出时定） */
  holdReply: Partial<Record<string, Promise<void>>>;
  rewriteReply: Partial<Record<string, (stdout: string) => string>>;
  /** 只对 mirror-push：带了 when 认的会话就不执行，回助手的确定性报错 code（整批拒，与真助手的校验失败同形） */
  pushFailure: { code: string; when: (ids: string[]) => boolean } | null;
  pushes: string[][];
  running: string[];
  pushRunning: string[][];
  requests: string[];
  restart: (tuning?: MirrorTuning, sessions?: MirrorDeps["sessions"], extra?: Partial<MirrorDeps>) => Promise<void>;
  interconnect: InterconnectSwitchControl;
  /** 互联关着时想发、被总开关挡下的命令（与 index 一样在 ssh 前挡） */
  blocked: string[];
  /** onChange 推过的每个关联状态，按推的先后 */
  states: string[];
}

let h: Harness;

async function makeHarness(tuning: MirrorTuning = FAST): Promise<Harness> {
  const rig = await makeTestRig();
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: CLOUD_WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 }] }));
  const configPath = join(rig.root, "config", "remote.json");
  await mkdir(join(rig.root, "config"), { recursive: true });
  await writeFile(configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
  const sessionsDir = join(rig.root, "local", "sessions");
  const harness = {
    rig,
    configPath,
    sessionsDir,
    sent: [],
    views: [],
    offline: false,
    dropPushReply: 0,
    pushReplyDelayMs: 0,
    inFlight: 0,
    peakInFlight: 0,
    replyDelayMs: {},
    holdReply: {},
    rewriteReply: {},
    pushFailure: null,
    pushes: [],
    running: [],
    pushRunning: [],
    requests: [],
    interconnect: createInterconnectSwitch(true),
    blocked: [],
    states: [],
  } as unknown as Harness;
  const exec: SshExecutor = async (request) => {
    harness.sent.push(commandOf(request));
    const payload = payloadOf(request);
    harness.requests.push(`${JSON.stringify(payload)}\n${request.stdin ?? ""}`);
    if (payload?.cmd === "mirror-push") harness.pushRunning.push(payload.args.running ?? []);
    if (harness.offline) return OFFLINE;
    if (commandOf(request) === "mirror-push") {
      const ids = pushedIds(request);
      harness.pushes.push(ids);
      const failure = harness.pushFailure;
      if (failure !== null && failure.when(ids)) {
        const stdout = `${JSON.stringify({ ok: false, error: { code: failure.code, message: "rejected by the test" } })}\n`;
        return { code: 1, stdout, stderr: "", timedOut: false, spawnError: null };
      }
    }
    // 故障按发出时的布置定：之后再改布置，不影响已经在飞的这一次
    const isPush = commandOf(request) === "mirror-push";
    const delayMs = (isPush ? harness.pushReplyDelayMs : 0) + (harness.replyDelayMs[commandOf(request)] ?? 0);
    const hold = harness.holdReply[commandOf(request)];
    const drop = isPush && harness.dropPushReply > 0;
    if (drop) harness.dropPushReply -= 1;
    harness.inFlight += 1;
    harness.peakInFlight = Math.max(harness.peakInFlight, harness.inFlight);
    try {
      const result = await rig.exec(request);
      if (delayMs > 0) await sleep(delayMs);
      if (hold !== undefined) await hold;
      const rewrite = harness.rewriteReply[commandOf(request)];
      if (drop) return { ...result, code: null, stdout: "", timedOut: true };
      return rewrite === undefined ? result : { ...result, stdout: rewrite(result.stdout) };
    } finally {
      harness.inFlight -= 1;
    }
  };
  const passing = gateExecutor(harness.interconnect, exec);
  const gated: SshExecutor = (request) => {
    if (!harness.interconnect.on()) harness.blocked.push(commandOf(request));
    return passing(request);
  };
  let current: MirrorService | null = null;
  harness.store = new SessionStore(sessionsDir, undefined, undefined, {
    onRecordAppended: (id) => current?.onRecordAppended(id),
    onLogReplaced: (id) => current?.onLogReplaced(id),
    onLogSeeded: (id) => current?.onLogSeeded(id),
    onRemoved: (id) => current?.onRemoved(id),
    onMetaWritten: (id) => current?.onMetaWritten(id),
  });
  const build = (t: MirrorTuning, sessions: MirrorDeps["sessions"] = harness.store, extra: Partial<MirrorDeps> = {}): MirrorService =>
    new MirrorService({
      configPath,
      sessions,
      writer: harness.store,
      hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_PRIVATE,
      clientVersion: "0.0.0-test",
      exec: gated,
      running: () => harness.running,
      onChange: (views) => {
        harness.views = views;
        harness.states.push(...views.map((view) => view.state));
      },
      tuning: t,
      interconnect: harness.interconnect,
      ...extra,
    });
  harness.mirror = build(tuning);
  current = harness.mirror;
  harness.restart = async (t = tuning, sessions, extra) => {
    await harness.mirror.stop();
    harness.mirror = build(t, sessions, extra);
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
    // 断言失败时没走到 assertAlwaysPresent 的探针：在这里停掉（不然它一直读，测试进程退不出）
    for (const probe of probes.splice(0)) await probe.stop();
    await h.mirror.stop();
  } finally {
    await h.rig.cleanup();
  }
});

/** 这条命令的回执先压着，返回放行的函数（只压之后发出的；发出后可以 delete 掉，后面的不再压） */
function held(command: string): () => void {
  let release = (): void => undefined;
  h.holdReply[command] = new Promise<void>((resolve) => (release = resolve));
  return release;
}

async function linkShared(): Promise<string> {
  const result = await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
  assert.deepEqual(result, { ok: true });
  const config = await loadRemoteConfig(h.configPath);
  const link = config?.links[0];
  assert.ok(link !== undefined);
  return link.linkId;
}

/** 本地日志逐行过 mirrorLine 的拼接：云端副本应当恰好等于它 */
async function expected(id: string): Promise<string> {
  const raw = await readFile(join(h.sessionsDir, `${id}.jsonl`), "utf8");
  const complete = raw.slice(0, raw.lastIndexOf("\n") + 1);
  return complete
    .split("\n")
    .slice(0, -1)
    .map((line) => mirrorLine(line) ?? "")
    .join("");
}

/** 读者的读法（cloud-mirror.ts 的读者规矩：日志不见了重读 meta）；没有副本回 null */
async function cloud(linkId: string, id: string): Promise<{ text: string; generation: number } | null> {
  return readMirrorCopy(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions"), id);
}

/**
 * 客户端闲下来了：云端与本地一致、状态 synced、没有在飞的助手调用。布置故障（断网、丢回执）、重启、
 * 直接改云端文件之前先等它——只等 inSync 的话，云端提交了而回执还在路上，故障会落到上一次推送头上
 */
async function settled(linkId: string, id: string): Promise<void> {
  await waitFor(async () => h.inFlight === 0 && h.views[0]?.state === "synced" && (await inSync(linkId, id)), 5000, "client idle and in sync");
}

/**
 * 一直盯着几条副本（每 3 毫秒按读者的规矩读一次）：场景跑完 stop() 回「读者读不到」的次数。
 * 只看结局会漏掉中途被删、又被传回来的副本——读者正好在那一刻打开就什么都看不到
 */
const probes: { stop: () => Promise<unknown> }[] = [];

function watchPresence(linkId: string, ids: readonly string[]): { stop: () => Promise<{ reads: number; absent: string[] }> } {
  const dir = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
  const absent: string[] = [];
  let reads = 0;
  let running = true;
  const loop = (async () => {
    while (running) {
      for (const id of ids) {
        reads += 1;
        const copy = await readMirrorCopy(dir, id).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
        if (copy === null || typeof copy === "string") absent.push(`${id.slice(0, 8)}: ${copy ?? "absent"}`);
      }
      await sleep(3);
    }
  })();
  const probe = {
    stop: async () => {
      running = false;
      await loop;
      return { reads, absent };
    },
  };
  probes.push(probe);
  return probe;
}

async function assertAlwaysPresent(probe: ReturnType<typeof watchPresence>): Promise<void> {
  const { reads, absent } = await probe.stop();
  assert.ok(reads > 0, "probe never ran");
  assert.deepEqual(absent.slice(0, 5), [], `copy absent ${String(absent.length)} times in ${String(reads)} reads`);
}

async function cloudIds(linkId: string): Promise<string[]> {
  const dir = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => name.endsWith(".meta.json")).map((name) => name.slice(0, -".meta.json".length)).sort();
}

async function inSync(linkId: string, id: string): Promise<boolean> {
  const copy = await cloud(linkId, id);
  return copy !== null && copy.text === (await expected(id));
}

async function everythingOnCloud(): Promise<string> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      out.push(path);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) out.push(await readFile(path, "utf8"));
    }
  };
  await walk(h.rig.home);
  return out.join("\n");
}

describe("共享上传：什么时候传、传什么", { skip: POSIX_ONLY }, () => {
  test("没共享的工作区：它的会话怎么动都不产生任何助手调用，互联电脑上没有它的 id、内容或字节", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("公开的一句"));
    const linkId = await linkShared();
    await waitFor(() => inSync(linkId, S1), 5000, "shared session uploaded");
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    const before = h.sent.length;
    await h.store.ensureSession(meta(S2, WS_PRIVATE));
    await h.store.record(S2, userItem(SECRET));
    await h.store.record(S2, imageItem());
    await h.store.rename(S2, "私有标题");
    await h.store.setArchived(S2, true);
    await h.store.setArchived(S2, false);
    await sleep(400);
    assert.deepEqual(h.sent.slice(before), [], "私有工作区的活动不该引起任何调用");
    const all = await everythingOnCloud();
    assert.ok(!all.includes(S2));
    assert.ok(!all.includes(SECRET));
    assert.ok(!all.includes("私有标题"));
  });

  test("共享：已有的根会话（含归档的；不含子会话、没转正的自动化会话）全部传上去，之后新建的、新写的几秒内到", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { title: "根会话" }));
    await h.store.record(S1, userItem("一"));
    await h.store.ensureSession(meta(S2, WS_SHARED, { parentId: S1 }));
    await h.store.record(S2, userItem("子会话"));
    await h.store.ensureSession(meta(S3, WS_SHARED, { archived: true }));
    await h.store.record(S3, userItem("归档的"));
    await h.store.ensureSession(meta(S4, WS_SHARED, { automationId: "auto-1" }));
    await h.store.record(S4, userItem("自动化的"));
    const linkId = await linkShared();
    await waitFor(() => inSync(linkId, S1), 5000, "existing session uploaded");
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    assert.deepEqual(await cloudIds(linkId), [S1, S3]);
    assert.ok(await inSync(linkId, S3), "共享之前就归档了的也传上去");
    // 新建的会话 + 新记录：默认节奏（尾随 1.5 秒 / 最长 5 秒）下几秒内到
    await h.restart({ heartbeatMs: 600_000 });
    const NEW = "55555555-5555-4555-8555-555555555555";
    await h.store.ensureSession(meta(NEW, WS_SHARED));
    const started = Date.now();
    await h.store.record(NEW, userItem("新的"));
    await h.store.record(S1, userItem("二"));
    await waitFor(async () => (await inSync(linkId, NEW)) && (await inSync(linkId, S1)), 8000, "new records reach the cloud");
    assert.ok(Date.now() - started < 5000, `took ${String(Date.now() - started)}ms`);
  });

  test("只传改写过的记录：图片数据不出本机、意图召回卡整行不传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, imageItem());
    await h.store.record(S1, { id: "r1", role: "intent-recall", timestamp: 9, hits: [{ title: "别的会话的标题" }] } as never);
    await h.store.record(S1, userItem("之后"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const copy = await cloud(linkId, S1);
    assert.ok(copy !== null);
    assert.ok(!copy.text.includes("UElYRUxTLXNlY3JldA=="));
    assert.ok(copy.text.includes('"omitted":"not-synced"'));
    assert.ok(!copy.text.includes("intent-recall"));
    assert.equal(copy.text.split("\n").length - 1, 2);
  });
});

describe("共享上传：副本恰好等于本地（断网、回执丢失、崩溃、重启、整份替换）", { skip: POSIX_ONLY }, () => {
  test("断网期间照常写；连回来补上的恰好是缺口，不重不漏不乱序；状态 failing → synced", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("在线 1"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const probe = watchPresence(linkId, [S1]);
    h.offline = true;
    for (let i = 0; i < 5; i += 1) await h.store.record(S1, userItem(`离线 ${String(i)}`));
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    assert.equal(h.views[0]?.failure?.reason, "offline");
    h.offline = false;
    await waitFor(() => inSync(linkId, S1), 5000, "caught up after reconnect");
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced again");
    assert.equal((await cloud(linkId, S1))?.text.split("\n").length, 7);
    await assertAlwaysPresent(probe);
  });

  test("推送在互联电脑上提交了、回执丢了：下一次先对账，按云端 meta 里的游标续，不重复", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const probe = watchPresence(linkId, [S1]);
    h.dropPushReply = 1;
    await h.store.record(S1, userItem("二"));
    await h.store.record(S1, userItem("三"));
    // 丢回执的那一次推送在发出时就定了；客户端看到失败时它已在互联电脑上提交
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "client saw a failure");
    assert.equal(h.dropPushReply, 0);
    assert.ok(((await cloud(linkId, S1))?.text.split("\n").length ?? 0) > 2, "互联电脑上已经提交了");
    await waitFor(() => inSync(linkId, S1), 5000, "converged");
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    assert.equal((await cloud(linkId, S1))?.text.split("\n").length, 4);
    await assertAlwaysPresent(probe);
  });

  test("提交前被杀（日志尾巴写了一半、暂存文件留着）：读者看不到半截；之后的推送先截掉再写，最终一致", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const probe = watchPresence(linkId, [S1]);
    const copy = await cloud(linkId, S1);
    assert.ok(copy !== null);
    const dir = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
    const log = join(dir, `${S1}.g${String(copy.generation)}.jsonl`);
    await writeFile(log, `${copy.text}{"id":"half`, "utf8");
    await writeFile(join(dir, `${S1}.part`), '{"stale":', "utf8");
    assert.equal((await cloud(linkId, S1))?.text, copy.text, "读者只读到 meta.bytes");
    await h.store.record(S1, userItem("二"));
    await waitFor(() => inSync(linkId, S1), 5000, "converged");
    assert.equal((await readFile(log, "utf8")).endsWith("half"), false);
    await assertAlwaysPresent(probe);
  });

  test("重启：关着的时候写的，下次启动对账补上；启动时什么都没变就只对账不重传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const probe = watchPresence(linkId, [S1]);
    await h.mirror.stop();
    await h.store.record(S1, userItem("关着时写的"));
    const sentBefore = h.sent.length;
    await h.restart();
    await waitFor(() => inSync(linkId, S1), 5000, "caught up after restart");
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    const generation = (await cloud(linkId, S1))?.generation;
    // 再重启一次：本地没变 → 一次 mirror-state，没有带数据的推送，代号不变
    await h.restart();
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced after second restart");
    assert.equal((await cloud(linkId, S1))?.generation, generation);
    assert.ok(h.sent.slice(sentBefore).includes("mirror-state"));
    await assertAlwaysPresent(probe);
  });

  test("整份替换（再次导入 commitImportUpdate）：换成新的一代，内容等于新日志", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("旧的一"));
    await h.store.record(S1, userItem("旧的二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const probe = watchPresence(linkId, [S1]);
    const before = await cloud(linkId, S1);
    await h.store.commitImportUpdate(S1, [userItem("新的一"), userItem("新的二"), userItem("新的三")], { recentQueries: [], stats: null, updatedAt: 9000 });
    await waitFor(async () => (await cloud(linkId, S1))?.generation !== before?.generation && (await inSync(linkId, S1)), 5000, "new generation");
    assert.equal((await cloud(linkId, S1))?.generation, (before?.generation ?? 0) + 1);
    const files = await readdir(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions"));
    assert.deepEqual(files.filter((name) => name.startsWith(S1)).length, 2, "只剩新的一代与 meta");
    await assertAlwaysPresent(probe);
  });

  test("就算没有替换钩子：本地变短 / 同样长度但头尾变了，靠锚点也会换代", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("aaaa"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const probe = watchPresence(linkId, [S1]);
    const path = join(h.sessionsDir, `${S1}.jsonl`);
    const original = await readFile(path, "utf8");
    await writeFile(path, original.replace("aaaa", "bbbb"), "utf8"); // 外部改写，同样长度
    await h.store.record(S1, userItem("cc"));
    await waitFor(() => inSync(linkId, S1), 5000, "regenerated via anchor");
    await assertAlwaysPresent(probe);
  });
});

describe("共享上传：删副本", { skip: POSIX_ONLY }, () => {
  test("迁出 / 删除：云端副本当场删；归档的同时在场，副本不动；迁回来再传上去", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("二"));
    await h.store.ensureSession(meta(S3, WS_SHARED));
    await h.store.record(S3, userItem("三"));
    const linkId = await linkShared();
    await waitFor(async () => (await cloudIds(linkId)).length === 3, 5000, "all three uploaded");
    await h.store.setArchived(S1, true);
    await h.store.relocate(S2, WS_PRIVATE, "/repo/private");
    await h.store.remove(S3);
    await waitFor(async () => (await cloudIds(linkId)).length === 1, 2000, "moved-out and deleted removed promptly");
    assert.deepEqual(await cloudIds(linkId), [S1], "归档的那条留着");
    await h.store.relocate(S2, WS_SHARED, "/repo/game");
    await waitFor(() => inSync(linkId, S2), 5000, "moved back uploads again");
  });

  test("回执还在路上时被迁出：这一轮刚提交的副本也当场删（不等下一次对账）", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    h.pushReplyDelayMs = 600;
    const linkId = await linkShared();
    await waitFor(async () => (await cloudIds(linkId)).includes(S1), 5000, "committed on the cloud, reply still in flight");
    await h.store.relocate(S1, WS_PRIVATE, "/repo/private");
    h.pushReplyDelayMs = 0;
    await waitFor(async () => (await cloudIds(linkId)).length === 0, 3000, "removed right after the in-flight push");
  });

  test("停止共享：整个关联对读者立刻消失；本机的关联记录删掉；之后的记录不再上传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const result = await h.mirror.unlink({ localWorkspaceId: WS_SHARED });
    assert.deepEqual(result, { ok: true, deleted: true });
    assert.deepEqual(await readdir(join(h.rig.home, ".orbita-shared", "mirrors")), [".trash"]);
    assert.deepEqual((await loadRemoteConfig(h.configPath))?.links, []);
    const before = h.sent.length;
    await h.store.record(S1, userItem("之后"));
    await sleep(300);
    assert.deepEqual(h.sent.slice(before), []);
    assert.deepEqual(h.views, []);
  });

  test("停止共享时连不上：立刻停止上传、记着 pendingUnlink（重启也记得），连上之后删掉", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    h.offline = true;
    const result = await h.mirror.unlink({ localWorkspaceId: WS_SHARED });
    assert.deepEqual(result, { ok: true, deleted: false });
    assert.equal(h.views[0]?.state, "pending-unlink");
    assert.equal((await loadRemoteConfig(h.configPath))?.links[0]?.pendingUnlink, true);
    await h.store.record(S1, userItem("停止之后写的"));
    await h.restart();
    await sleep(200);
    assert.ok(!h.sent.includes("mirror-push") || h.sent.lastIndexOf("mirror-push") < h.sent.indexOf("mirror-unlink"), "停止共享之后没有推送");
    assert.ok(!(await cloud(linkId, S1))?.text.includes("停止之后写的"));
    h.offline = false;
    await waitFor(async () => (await readdir(join(h.rig.home, ".orbita-shared", "mirrors"))).every((name) => name === ".trash"), 5000, "deleted once reachable");
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 5000, "local link dropped");
  });

  test("移除互联电脑（dropComputer）：只停本机这一侧，云端副本留着", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.dropComputer(HOST);
    const before = h.sent.length;
    await h.store.record(S1, userItem("二"));
    await sleep(300);
    assert.deepEqual(h.sent.slice(before), []);
    assert.ok((await cloud(linkId, S1)) !== null);
  });
});

async function cloudMeta(linkId: string, id: string): Promise<Record<string, unknown> | null> {
  const path = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${id}.meta.json`);
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function cloudLogBytes(linkId: string, id: string): Promise<Buffer | null> {
  const m = await cloudMeta(linkId, id);
  if (m === null) return null;
  return readFile(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${id}.g${String(m["generation"])}.jsonl`));
}

async function cloudArchived(linkId: string, id: string): Promise<boolean | null> {
  const m = await cloudMeta(linkId, id);
  return m === null ? null : m["archived"] === true;
}

describe("共享上传：互联总开关", { skip: POSIX_ONLY }, () => {
  test("关着：会话怎么写都不连互联电脑、不排定时器；开回来不用重启，关着时写的从对账接着传上去", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    h.interconnect.set(false);
    await sleep(50);
    const before = h.sent.length;
    await h.store.record(S1, userItem("关着时写的"));
    await h.store.rename(S1, "关着时改的标题");
    await sleep(400);
    assert.deepEqual(h.sent.slice(before), []);
    assert.deepEqual(h.blocked, [], "关着时连想发都不想发");
    assert.ok(!(await cloud(linkId, S1))?.text.includes("关着时写的"));
    assert.equal((await loadRemoteConfig(h.configPath))?.links[0]?.linkId, linkId, "关联留着");
    h.interconnect.set(true);
    await waitFor(() => inSync(linkId, S1), 5000, "caught up after turning back on");
    assert.ok((await cloud(linkId, S1))?.text.includes("关着时写的"));
  });

  test("正传着关了、马上又开：等那次落地才接手，同时只有一个上传者，不重传；开回来的那个一直在传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reply = held("mirror-push");
    const pushesBefore = h.pushes.length;
    await h.store.record(S1, userItem("关之前正在传的"));
    await waitFor(async () => h.pushes.length > pushesBefore && h.inFlight > 0, 5000, "push in flight");
    delete h.holdReply["mirror-push"];
    h.peakInFlight = h.inFlight;
    const pushesAtOff = h.pushes.length;
    h.interconnect.set(false);
    h.interconnect.set(true);
    await sleep(300);
    assert.ok(h.peakInFlight <= 1, "那次还没回来时，新的运行时一条也没发");
    reply();
    await waitFor(async () => h.inFlight === 0 && h.views[0]?.state === "synced" && (await inSync(linkId, S1)), 5000, "synced after off and on");
    await sleep(200);
    assert.ok(h.peakInFlight <= 1, "新的运行时没有与旧的那次同时连");
    assert.deepEqual(h.pushes.slice(pushesAtOff).flat(), [], "落地了的不再传一遍");
    assert.equal(h.views.length, 1);
    const pushesAfter = h.pushes.length;
    await h.store.record(S1, userItem("开回来之后写的"));
    await settled(linkId, S1);
    assert.deepEqual(h.pushes.slice(pushesAfter), [[S1]], "一次改动只传一次：没有第二个上传者");
  });

  test("启动那次与「打开互联」那次撞上（第二次 start 时第一次建的正传着）：不另建上传者、不再对账", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const reply = held("mirror-push");
    const pushesBefore = h.pushes.length;
    await h.store.record(S1, userItem("正在传的"));
    await waitFor(async () => h.pushes.length > pushesBefore && h.inFlight > 0, 5000, "push in flight");
    delete h.holdReply["mirror-push"];
    h.peakInFlight = h.inFlight;
    const before = h.sent.length;
    await h.mirror.start();
    await sleep(300);
    assert.ok(h.peakInFlight <= 1, "那次还没回来时，第二次 start 一条也没发");
    reply();
    await waitFor(async () => h.inFlight === 0 && h.views[0]?.state === "synced" && (await inSync(linkId, S1)), 5000, "synced");
    await sleep(200);
    assert.ok(h.peakInFlight <= 1, "没有第二个上传者与它同时连");
    assert.ok(!h.sent.slice(before).includes("mirror-state"), "没有第二个运行时去对账");
    assert.equal(h.views.length, 1);
  });

  test("启动时就关着：不建运行时、不连；开回来照常开始传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.store.record(S1, userItem("重启前写的"));
    h.interconnect.set(false);
    await h.restart();
    const before = h.sent.length;
    await sleep(300);
    assert.deepEqual(h.sent.slice(before), []);
    assert.deepEqual(h.blocked, []);
    h.interconnect.set(true);
    await waitFor(() => inSync(linkId, S1), 5000, "uploaded after turning on");
  });

  test("共享到一半关了：关联记下，关着时不开始传；开回来从对账开始传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const reply = held("mirror-link");
    const linking = h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    await waitFor(async () => h.sent.includes("mirror-link"), 5000, "mirror-link sent");
    h.interconnect.set(false);
    const statesAtOff = h.states.length;
    reply();
    assert.deepEqual(await linking, { ok: true });
    const linkId = (await loadRemoteConfig(h.configPath))?.links[0]?.linkId;
    assert.ok(linkId !== undefined);
    const before = h.sent.length;
    await sleep(300);
    assert.deepEqual(h.sent.slice(before), []);
    assert.ok(!h.states.slice(statesAtOff).includes("failing"), "关着时被挡下的不算连不上");
    h.interconnect.set(true);
    await waitFor(() => inSync(linkId, S1), 5000, "uploaded after turning back on");
  });

  test("关了之后才共享：共享那一步不发出去，回连不上（说是互联关着），不记关联、不建运行时；开回来再共享就成", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    h.interconnect.set(false);
    const before = h.sent.length;
    const result = await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.failure, "offline");
      assert.equal(result.detail, INTERCONNECT_OFF_DETAIL);
    }
    assert.deepEqual(h.sent.slice(before), []);
    assert.deepEqual((await loadRemoteConfig(h.configPath))?.links ?? [], []);
    assert.deepEqual(await h.mirror.links(), [], "没有运行时");
    h.interconnect.set(true);
    const linkId = await linkShared();
    await waitFor(() => inSync(linkId, S1), 5000, "uploaded after sharing again");
  });

  test("等着连上才删的停止共享：关着时不去删；开回来删掉，本机关联跟着去掉", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    h.offline = true;
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    h.interconnect.set(false);
    h.offline = false;
    await sleep(50);
    const before = h.sent.length;
    await sleep(400);
    assert.deepEqual(h.sent.slice(before), []);
    assert.equal((await loadRemoteConfig(h.configPath))?.links[0]?.pendingUnlink, true);
    assert.ok((await cloud(linkId, S1)) !== null, "关着时云端副本不动");
    h.interconnect.set(true);
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 5000, "pending unshare finished");
  });

  test("关着时移除互联电脑前先删一次：不连，回还没删的个数（不当成删掉了），关联照旧记着", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    h.offline = true;
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    h.interconnect.set(false);
    h.offline = false;
    await sleep(50);
    const before = h.sent.length;
    assert.equal(await h.mirror.settlePendingUnlinks(HOST, 2000), 1);
    assert.deepEqual(h.sent.slice(before), []);
    assert.deepEqual(h.blocked, []);
    assert.ok((await cloud(linkId, S1)) !== null, "副本留在那台上");
    assert.equal((await loadRemoteConfig(h.configPath))?.links[0]?.pendingUnlink, true);
  });

  test("关着时移除共享着的工作区：不连，在 remote.json 里记下要删（不回删掉了）；开回来副本删掉、关联去掉", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem(SECRET));
    const linkId = await linkShared();
    await settled(linkId, S1);
    h.interconnect.set(false);
    await sleep(50);
    const before = h.sent.length;
    await h.mirror.onWorkspaceRemoved(WS_SHARED);
    assert.equal((await loadRemoteConfig(h.configPath))?.links[0]?.pendingUnlink, true);
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_PRIVATE }), { ok: true, deleted: true }, "没共享的照旧回删掉了");
    await sleep(200);
    assert.deepEqual(h.sent.slice(before), []);
    assert.deepEqual(h.blocked, []);
    assert.equal((await loadRemoteConfig(h.configPath))?.links[0]?.pendingUnlink, true);
    assert.ok((await cloud(linkId, S1)) !== null);
    h.interconnect.set(true);
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 5000, "unshared after turning back on");
    assert.ok(!(await everythingOnCloud()).includes(SECRET));
  });

  test("关着时删了单独共享的会话：记下要删；开回来副本删掉、关联去掉", async () => {
    await h.store.ensureSession(meta(S1, null));
    await h.store.record(S1, userItem(SECRET));
    assert.deepEqual(await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
    const linkId = (await loadRemoteConfig(h.configPath))?.links[0]?.linkId;
    assert.ok(linkId !== undefined);
    await settled(linkId, S1);
    h.interconnect.set(false);
    await sleep(50);
    const before = h.sent.length;
    await h.store.remove(S1);
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links[0]?.pendingUnlink === true, 5000, "marked while off");
    assert.deepEqual(h.sent.slice(before), []);
    assert.deepEqual(h.blocked, []);
    h.interconnect.set(true);
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 5000, "unshared after turning back on");
    assert.ok(!(await everythingOnCloud()).includes(SECRET));
  });
});

describe("共享上传：归档不影响副本（2026-12-19）", { skip: POSIX_ONLY }, () => {
  test("归档 / 取消归档：副本的日志逐字节不变、代号不变，只有 meta 的 archived 跟着变；从头到尾读者没有一刻读不到", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { title: "长期项目" }));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S1, imageItem());
    const linkId = await linkShared();
    await settled(linkId, S1);
    const probe = watchPresence(linkId, [S1]);
    const bytes = await cloudLogBytes(linkId, S1);
    const generation = (await cloudMeta(linkId, S1))?.["generation"];
    assert.equal(await cloudArchived(linkId, S1), false);
    assert.equal((await cloudMeta(linkId, S1))?.["archived"], undefined, "没归档时不写这个键（老读者看到的 meta 与以前一样）");
    const sentBefore = h.sent.length;
    await h.store.setArchived(S1, true);
    await waitFor(async () => (await cloudArchived(linkId, S1)) === true, 5000, "archived flag on the cloud");
    assert.deepEqual(await cloudLogBytes(linkId, S1), bytes);
    assert.equal((await cloudMeta(linkId, S1))?.["generation"], generation);
    assert.equal((await cloudMeta(linkId, S1))?.["title"], "长期项目");
    await h.store.setArchived(S1, false);
    await waitFor(async () => (await cloudArchived(linkId, S1)) === false, 5000, "flag cleared");
    assert.deepEqual(await cloudLogBytes(linkId, S1), bytes);
    assert.equal((await cloudMeta(linkId, S1))?.["generation"], generation);
    assert.ok(!h.sent.slice(sentBefore).includes("mirror-remove"), "归档 / 取消归档不删副本");
    // 归档期间照常写的也传（归档的会话一样追平）
    await h.store.setArchived(S1, true);
    await h.store.record(S1, userItem("归档之后又写的"));
    await waitFor(async () => (await inSync(linkId, S1)) && (await cloudArchived(linkId, S1)) === true, 5000, "archived session keeps syncing");
    await assertAlwaysPresent(probe);
  });

  test("归档的照传、照留：共享之前就归档了的传上去带着标记；重启对账不删、不重传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { archived: true }));
    await h.store.record(S1, userItem("老早就归档了"));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("没归档"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await settled(linkId, S2);
    assert.equal(await cloudArchived(linkId, S1), true);
    assert.equal(await cloudArchived(linkId, S2), false);
    const probe = watchPresence(linkId, [S1, S2]);
    const pushesBefore = h.pushes.length;
    const sentBefore = h.sent.length;
    await h.restart();
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced after restart");
    await sleep(200);
    assert.ok(!h.sent.slice(sentBefore).includes("mirror-remove"));
    assert.deepEqual(h.pushes.slice(pushesBefore).flat(), [], "没变就不推数据");
    assert.deepEqual(await cloudIds(linkId), [S1, S2]);
    await assertAlwaysPresent(probe);
  });

  test("老客户端传的副本没有 archived 键 = 没归档；本机是归档的，新客户端对账时补上标记（只换 meta）", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    await h.store.setArchived(S1, true);
    assert.equal((await cloudMeta(linkId, S1))?.["archived"], undefined);
    const bytes = await cloudLogBytes(linkId, S1);
    await h.restart();
    await waitFor(async () => (await cloudArchived(linkId, S1)) === true, 5000, "flag added");
    assert.deepEqual(await cloudLogBytes(linkId, S1), bytes);
  });

  test("归档 / 取消归档撞上断网、丢回执、被杀、重启：收敛到本机的归档状态，副本逐字节等于本地，从不缺席", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const probe = watchPresence(linkId, [S1]);
    h.offline = true;
    await h.store.setArchived(S1, true);
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    h.offline = false;
    await waitFor(async () => (await cloudArchived(linkId, S1)) === true, 5000, "archived after reconnect");
    await settled(linkId, S1);
    h.dropPushReply = 1;
    await h.store.setArchived(S1, false);
    await waitFor(async () => h.dropPushReply === 0, 5000, "reply dropped");
    await waitFor(async () => (await cloudArchived(linkId, S1)) === false && h.views[0]?.state === "synced", 5000, "converged after dropped reply");
    // meta 推送在路上时退出（被杀），关着的时候又归档；重启后补上
    h.pushReplyDelayMs = 400;
    await h.store.setArchived(S1, true);
    await waitFor(async () => h.inFlight > 0, 3000, "meta push in flight");
    await h.mirror.stop();
    h.pushReplyDelayMs = 0;
    await h.store.setArchived(S1, false);
    await h.store.setArchived(S1, true);
    await h.store.record(S1, userItem("关着时写的"));
    await h.restart();
    await waitFor(async () => (await inSync(linkId, S1)) && (await cloudArchived(linkId, S1)) === true, 5000, "converged after restart");
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    assert.ok(!h.sent.includes("mirror-remove"));
    await assertAlwaysPresent(probe);
  });

  test("删副本的只有这几件事：归档、取消归档、改名、置顶、星标、未读、换模型、写记录都不发 mirror-remove；删除、迁出、停止共享才删", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await settled(linkId, S2);
    await h.store.setArchived(S1, true);
    await h.store.rename(S1, "改个名");
    await h.store.setPinned(S1, true);
    await h.store.setStarred(S1, true);
    await h.store.setUnread(S1, { at: 5, failed: false });
    await h.store.setModel(S1, "zai", "glm-5.4");
    await h.store.setThinkingLevel(S1, "high");
    await h.store.record(S1, userItem("又一句"));
    await h.store.setArchived(S1, false);
    await waitFor(async () => (await inSync(linkId, S1)) && (await cloudMeta(linkId, S1))?.["title"] === "改个名" && h.views[0]?.state === "synced", 5000, "settled");
    assert.ok(!h.sent.includes("mirror-remove"));
    assert.deepEqual(await cloudIds(linkId), [S1, S2]);
    await h.store.remove(S2);
    await waitFor(async () => (await cloudIds(linkId)).length === 1, 3000, "deleted removes");
    await h.store.relocate(S1, null, "/repo");
    await waitFor(async () => (await cloudIds(linkId)).length === 0, 3000, "moved out removes");
  });
});

describe("共享上传：聊天探索从不出本机", { skip: POSIX_ONLY }, () => {
  test("聊天（哪怕 meta 里的 workspaceId 被写成共享工作区）首条消息、标题、存在与否都不进互联电脑；同工作区的智能体会话照传", async () => {
    const SECRET = "聊天里随口说的-3e7b";
    await h.store.ensureSession(meta(S1, WS_SHARED, { kind: "chat" }));
    await h.store.record(S1, userItem(SECRET));
    await h.store.ensureSession(meta(S3, null, { kind: "chat" }));
    await h.store.record(S3, userItem("Home 里的聊天"));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("照常共享"));
    const linkId = await linkShared();
    await settled(linkId, S2);
    h.running = [S1, S2, S3];
    await h.store.rename(S1, "聊天标题-71c0");
    await h.store.record(S1, userItem("又一句"));
    await h.store.record(S2, userItem("S2 又写"));
    await settled(linkId, S2);
    assert.deepEqual(await cloudIds(linkId), [S2]);
    for (const id of [S1, S3]) {
      assert.ok(!h.pushes.some((ids) => ids.includes(id)), `mirror-push 带过 ${id}`);
      assert.ok(!h.requests.some((text) => text.includes(id)), `助手调用带过 ${id}`);
      assert.ok(!h.pushRunning.some((running) => running.includes(id)), `在跑透露了 ${id}`);
    }
    const everything = await everythingOnCloud();
    for (const leak of [S1, S3, SECRET, "聊天标题-71c0", "又一句", "Home 里的聊天"]) assert.ok(!everything.includes(leak), `互联电脑上出现了 ${leak}`);
    assert.equal(h.views[0]?.pendingSessions, 0);
  });
});

describe("共享上传：放进共享工作区的聊天", () => {
  const CHAT_SECRET = "只放进来之后才给看的聊天-61d4";

  async function cloudMetaOf(linkId: string, id: string): Promise<Record<string, unknown>> {
    const path = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${id}.meta.json`);
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  }

  test("放进来：副本传上去、meta 标着是聊天，图片不传；之后的消息与改名接着同步；没放进来的聊天照旧什么都不传", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, null, { kind: "chat" }));
    await h.store.record(S1, userItem(CHAT_SECRET));
    await h.store.record(S1, imageItem());
    await h.store.ensureSession(meta(S3, null, { kind: "chat" }));
    await h.store.record(S3, userItem("另一条没放进来的聊天"));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("智能体会话"));
    const linkId = await linkShared();
    await settled(linkId, S2);
    assert.deepEqual(await cloudIds(linkId), [S2], "放进来之前聊天不上传");
    assert.equal(await h.store.setChatShare(S1, { workspaceId: WS_SHARED, linkId }), true);
    await settled(linkId, S1);
    assert.equal((await cloudMetaOf(linkId, S1))["kind"], "chat");
    assert.equal("kind" in (await cloudMetaOf(linkId, S2)), false);
    const copy = await cloud(linkId, S1);
    assert.ok(copy !== null && copy.text.includes(CHAT_SECRET));
    assert.ok(!copy.text.includes("UElYRUxTLXNlY3JldA=="), "图片数据不出本机");
    assert.ok(copy.text.includes('"omitted":"not-synced"'));
    await h.store.record(S1, userItem("后来又说的一句-2b"));
    await settled(linkId, S1);
    assert.ok((await cloud(linkId, S1))?.text.includes("后来又说的一句-2b"));
    await h.store.rename(S1, "聊天的新标题");
    await waitFor(async () => (await cloudMetaOf(linkId, S1))["title"] === "聊天的新标题", 5000, "title synced");
    assert.equal((await cloudMetaOf(linkId, S1))["kind"], "chat", "改名不丢聊天标记");
    assert.deepEqual(await cloudIds(linkId), [S1, S2].sort());
    assert.ok(!h.pushes.some((ids) => ids.includes(S3)), "没放进来的那条从没推过");
    assert.ok(!(await everythingOnCloud()).includes("另一条没放进来的聊天"));
  });

  test("留在本地（收回）：副本从互联电脑上删掉，内容哪儿都不剩；之后再写也不传；同工作区的智能体会话不受影响", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, null, { kind: "chat" }));
    await h.store.record(S1, userItem(CHAT_SECRET));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("智能体会话"));
    const linkId = await linkShared();
    await h.store.setChatShare(S1, { workspaceId: WS_SHARED, linkId });
    await settled(linkId, S1);
    assert.deepEqual(await cloudIds(linkId), [S1, S2].sort());
    assert.equal(await h.store.setChatShare(S1, null), true);
    await waitFor(async () => (await cloudIds(linkId)).length === 1, 5000, "chat copy removed");
    assert.deepEqual(await cloudIds(linkId), [S2]);
    assert.ok(!(await everythingOnCloud()).includes(CHAT_SECRET), "收回之后互联电脑上不剩聊天的内容");
    const since = h.pushes.length;
    await h.store.record(S1, userItem("收回之后说的"));
    await h.store.record(S2, userItem("S2 又写"));
    await settled(linkId, S2);
    assert.ok(!pushedSince(since, S1));
    assert.ok(!(await everythingOnCloud()).includes("收回之后说的"));
    assert.equal(h.views[0]?.pendingSessions, 0);
  });

  test("停止共享后再共享是新的关联：之前放进来的聊天不跟着重新上传", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, null, { kind: "chat" }));
    await h.store.record(S1, userItem(CHAT_SECRET));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("智能体会话"));
    const first = await linkShared();
    await h.store.setChatShare(S1, { workspaceId: WS_SHARED, linkId: first });
    await settled(first, S1);
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    const since = h.pushes.length;
    const second = await linkShared();
    assert.notEqual(second, first);
    await settled(second, S2);
    await h.store.record(S1, userItem("再共享之后说的"));
    await h.store.record(S2, userItem("S2 又写"));
    await settled(second, S2);
    assert.deepEqual(await cloudIds(second), [S2]);
    assert.ok(!pushedSince(since, S1), "旧的放进不作数");
    assert.ok(!(await everythingOnCloud()).includes(CHAT_SECRET));
  });

  test("收回时撞上断网：等着删的聊天不算「待同步」，同工作区的智能体会话照算", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, null, { kind: "chat" }));
    await h.store.record(S1, userItem(CHAT_SECRET));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("智能体会话"));
    const linkId = await linkShared();
    await h.store.setChatShare(S1, { workspaceId: WS_SHARED, linkId });
    await settled(linkId, S1);
    await settled(linkId, S2);
    h.offline = true;
    await h.store.setChatShare(S1, null);
    await h.store.record(S1, userItem("收回之后说的"));
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    assert.equal(h.views[0]?.pendingSessions, 0, "没放进来的聊天算进待同步数，等于透露它存在");
    await h.store.record(S2, userItem("断网时 S2 写"));
    await waitFor(async () => h.views[0]?.pendingSessions === 1, 3000, "S2 counted");
    h.offline = false;
    await waitFor(async () => (await cloudIds(linkId)).length === 1, 5000, "chat copy removed once reachable");
    assert.deepEqual(await cloudIds(linkId), [S2]);
  });

  test("互联电脑上副本的聊天标记不对（比如旧客户端写的）：只换 meta 改回来，日志不动", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, null, { kind: "chat" }));
    await h.store.record(S1, userItem(CHAT_SECRET));
    const linkId = await linkShared();
    await h.store.setChatShare(S1, { workspaceId: WS_SHARED, linkId });
    await settled(linkId, S1);
    const before = await cloud(linkId, S1);
    await h.mirror.stop();
    const path = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${S1}.meta.json`);
    const { kind: _kind, ...withoutMark } = await cloudMetaOf(linkId, S1);
    await writeFile(path, JSON.stringify(withoutMark));
    const since = h.pushes.length;
    await h.restart();
    await waitFor(async () => (await cloudMetaOf(linkId, S1))["kind"] === "chat", 5000, "chat mark restored");
    assert.equal((await cloud(linkId, S1))?.text, before?.text);
    assert.ok(pushedSince(since, S1));
  });

  test("从放进来的聊天分出去的新聊天不带 sharedTo：它只在本机", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, null, { kind: "chat", piSessionFile: "/pi/s1.jsonl" }));
    await h.store.record(S1, userItem("问"));
    const linkId = await linkShared();
    await h.store.setChatShare(S1, { workspaceId: WS_SHARED, linkId });
    const answer: TranscriptItem = { id: "a-branch", role: "assistant", content: [{ type: "text", text: "答" }], timestamp: 9000 } as TranscriptItem;
    await h.store.record(S1, answer);
    const plan = await h.store.prepareBranch(S1, "a-branch");
    assert.equal(plan.meta.kind, "chat");
    assert.equal("sharedTo" in plan.meta, false);
  });

  test("升级：老规矩下传上去的聊天副本（读附上的文件的结果原样在上面）→ 第一次启动聊天副本整份换一代，那段内容不剩；不受影响的智能体会话不动；记上当前版后不再换", { skip: POSIX_ONLY }, async () => {
    const ATTACHED = "附上的文件里的话-7c3e";
    const readAttached = {
      id: "t-attached",
      role: "tool",
      toolCallId: "c-attached",
      toolName: "read",
      input: { path: "/Users/me/papers/notes.md" },
      content: [{ type: "text", text: ATTACHED }],
      timestamp: 3000,
      status: "complete",
      isError: false,
    } as unknown as TranscriptItem;
    await h.store.ensureSession(meta(S1, null, { kind: "chat" }));
    await h.store.record(S1, userItem("读一下附上的文件"));
    await h.store.record(S1, readAttached);
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("智能体会话"));
    const linkId = await linkShared();
    await h.store.setChatShare(S1, { workspaceId: WS_SHARED, linkId });
    await waitFor(async () => (await cloud(linkId, S1))?.text.includes('"omitted":"attached-file"') === true, 5000, "chat uploaded redacted");
    await settled(linkId, S2);
    await h.mirror.stop();
    // 造出 2026-12-26 那几版构建传的副本：聊天日志原样（那时的规矩不拿掉这一行），关联记着当时的版本 2
    const dir = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
    const metaPath = join(dir, `${S1}.meta.json`);
    const cloudMetaRaw = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    const raw = await readFile(join(h.sessionsDir, `${S1}.jsonl`));
    await writeFile(join(dir, `${S1}.g${String(cloudMetaRaw["generation"])}.jsonl`), raw);
    await writeFile(metaPath, JSON.stringify({ ...cloudMetaRaw, bytes: raw.length }));
    assert.ok((await cloud(linkId, S1))?.text.includes(ATTACHED), "老副本里确实有");
    const config = JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] };
    const linkRecord = config.links[0];
    assert.ok(linkRecord !== undefined);
    linkRecord["transformRev"] = 2;
    await writeFile(h.configPath, JSON.stringify(config));
    const chatGeneration = cloudMetaRaw["generation"];
    const agentGeneration = (await cloudMeta(linkId, S2))?.["generation"];
    const since = h.pushes.length;
    await h.restart();
    await waitFor(async () => (await cloud(linkId, S1))?.text.includes(ATTACHED) === false, 5000, "old chat copy rewritten");
    const rev = async (): Promise<unknown> => (JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] }).links[0]?.["transformRev"];
    await waitFor(async () => (await rev()) === 3, 5000, "transformRev recorded");
    assert.ok(!(await everythingOnCloud()).includes(ATTACHED));
    assert.ok((await cloud(linkId, S1))?.text.includes('"omitted":"attached-file"'));
    assert.notEqual((await cloudMeta(linkId, S1))?.["generation"], chatGeneration);
    assert.equal((await cloudMeta(linkId, S2))?.["generation"], agentGeneration);
    assert.ok(!pushedSince(since, S2), "智能体会话一步都没推");
    const again = h.pushes.length;
    await h.restart();
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    await sleep(200);
    assert.deepEqual(h.pushes.slice(again).flat(), []);
  });

  test("setChatShare 只认聊天：智能体会话上调用不写 meta", async () => {
    await h.store.ensureSession(meta(S2, WS_SHARED));
    assert.equal(await h.store.setChatShare(S2, { workspaceId: WS_SHARED, linkId: "lk-0123456789abcdef" }), false);
    assert.equal((await h.store.readMeta(S2))?.sharedTo, undefined);
  });
});

function pushedSince(since: number, id: string): boolean {
  return h.pushes.slice(since).some((ids) => ids.includes(id));
}

describe("共享上传：留在本地（2026-12-19）", { skip: POSIX_ONLY }, () => {
  const HIDDEN = "不给队友看的探索-5d2c";

  test("一开始就留在本地：首条消息、标题、存在与否都不出本机——任何一次助手调用都不带它的 id；写、改名、归档、在跑、重启、断网都一样；别的会话照传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { keepLocal: true }));
    await h.store.record(S1, userItem(HIDDEN));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("照常共享"));
    const linkId = await linkShared();
    await settled(linkId, S2);
    h.running = [S1, S2];
    await h.store.rename(S1, "秘密标题-9a1f");
    await h.store.record(S1, userItem("又一句"));
    await h.store.setArchived(S1, true);
    await h.store.setArchived(S1, false);
    await h.store.record(S2, userItem("S2 又写"));
    await settled(linkId, S2);
    h.offline = true;
    await h.store.record(S1, userItem("断网时写"));
    await h.store.record(S2, userItem("断网时 S2 写"));
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    h.offline = false;
    await settled(linkId, S2);
    h.pushReplyDelayMs = 300;
    await h.store.record(S2, userItem("推送在路上"));
    await h.store.record(S1, userItem("同时 S1 也写"));
    await waitFor(async () => h.inFlight > 0, 3000, "push in flight");
    await h.mirror.stop();
    h.pushReplyDelayMs = 0;
    await h.restart();
    await settled(linkId, S2);
    h.dropPushReply = 1;
    await h.store.record(S1, userItem("丢回执那会儿"));
    await h.store.record(S2, userItem("丢回执"));
    await waitFor(async () => h.dropPushReply === 0, 5000, "reply dropped");
    await settled(linkId, S2);
    assert.deepEqual(await cloudIds(linkId), [S2]);
    assert.ok(h.pushes.length > 0);
    assert.ok(!h.pushes.some((ids) => ids.includes(S1)), "mirror-push 从没带过 S1");
    assert.ok(!h.requests.some((text) => text.includes(S1)), "任何一次助手调用都没带过 S1 的 id（包括 mirror-remove）");
    assert.ok(h.pushRunning.some((running) => running.includes(S2)), "在跑的照常写进 link.json");
    assert.ok(!h.pushRunning.some((running) => running.includes(S1)), "在跑也不透露它存在");
    const everything = await everythingOnCloud();
    for (const leak of [S1, HIDDEN, "秘密标题-9a1f", "又一句"]) assert.ok(!everything.includes(leak), `互联电脑上出现了 ${leak}`);
    assert.equal(h.views[0]?.pendingSessions, 0);
    assert.equal(h.views[0]?.rejectedSessions, 0);
  });

  test("切到留在本地：副本当场删、之后再写也不推；待同步数不算它；切回共享整条传上去（首条起逐字节）", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { title: "先共享着" }));
    await h.store.record(S1, userItem("一"));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await settled(linkId, S2);
    const since = h.pushes.length;
    await h.store.setKeepLocal(S1, true);
    await waitFor(async () => (await cloudIds(linkId)).length === 1, 3000, "copy removed promptly");
    assert.deepEqual(await cloudIds(linkId), [S2]);
    assert.equal(await cloud(linkId, S1), null, "读者读不到了（队友那边是「不再共享」）");
    await h.store.record(S1, userItem(HIDDEN));
    await h.store.rename(S1, "改了名");
    await h.store.record(S2, userItem("S2 照传"));
    await settled(linkId, S2);
    assert.ok(!pushedSince(since, S1));
    assert.ok(!(await everythingOnCloud()).includes(HIDDEN));
    await h.store.setKeepLocal(S1, false);
    await settled(linkId, S1);
    assert.equal((await cloud(linkId, S1))?.text, await expected(S1), "整条，含留在本地期间写的");
    assert.equal((await cloudMeta(linkId, S1))?.["title"], "改了名");
  });

  test("切到留在本地撞上断网：连上之后删（同停止共享待删的那套），期间不推它；待同步数从不把它算进去", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await settled(linkId, S2);
    h.offline = true;
    const since = h.pushes.length;
    await h.store.setKeepLocal(S1, true);
    await h.store.record(S1, userItem(HIDDEN));
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    assert.equal(h.views[0]?.pendingSessions, 0, "等着删的留在本地会话不算「待同步」");
    await h.store.record(S2, userItem("断网时 S2 写"));
    await waitFor(async () => h.views[0]?.pendingSessions === 1, 3000, "S2 counted");
    await h.restart();
    await sleep(100);
    h.offline = false;
    await waitFor(async () => (await cloudIds(linkId)).length === 1, 5000, "removed once reachable");
    await settled(linkId, S2);
    assert.deepEqual(await cloudIds(linkId), [S2]);
    assert.ok(!pushedSince(since, S1));
    assert.equal(h.views[0]?.pendingSessions, 0);
  });

  test("切换撞上丢回执、被杀、重启：来回切几次都收敛到本机的状态；留在本地那一刻之后的推送里从不带它", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    h.dropPushReply = 1;
    await h.store.record(S1, userItem("二"));
    await waitFor(async () => h.dropPushReply === 0, 5000, "reply dropped");
    let since = h.pushes.length;
    await h.store.setKeepLocal(S1, true);
    await h.store.record(S1, userItem(HIDDEN));
    await waitFor(async () => (await cloudIds(linkId)).length === 0 && h.inFlight === 0, 5000, "removed after dropped reply");
    assert.ok(!pushedSince(since, S1));
    await h.store.setKeepLocal(S1, false);
    h.pushReplyDelayMs = 400;
    await waitFor(async () => h.inFlight > 0, 3000, "push in flight");
    await h.mirror.stop();
    h.pushReplyDelayMs = 0;
    await h.store.setKeepLocal(S1, true);
    since = h.pushes.length;
    await h.restart();
    await waitFor(async () => (await cloudIds(linkId)).length === 0 && h.views[0]?.state === "synced", 5000, "removed after restart");
    await sleep(200);
    assert.ok(!pushedSince(since, S1));
    assert.deepEqual(await cloudIds(linkId), []);
    h.offline = true;
    await h.store.setKeepLocal(S1, false);
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    h.offline = false;
    await settled(linkId, S1);
    assert.equal((await cloud(linkId, S1))?.text, await expected(S1));
  });

  test("meta 读不准就不上传：keepLocal 是坏值（崩溃 / 手改）→ 按留在本地，已有副本删掉；整份 meta 坏了的新会话一个字节都不传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    const path = join(h.sessionsDir, `${S1}.meta.json`);
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...raw, keepLocal: "yes" }), "utf8");
    // 整份 meta 坏了、日志在的一条新会话（从没传过）
    await writeFile(join(h.sessionsDir, `${S2}.meta.json`), "{\"id\": \"" + S2 + "\", \"workspaceId\": \"" + WS_SHARED + "\",", "utf8");
    await writeFile(join(h.sessionsDir, `${S2}.jsonl`), `${JSON.stringify(userItem(HIDDEN))}\n`, "utf8");
    const store = new SessionStore(h.sessionsDir);
    const since = h.pushes.length;
    await h.restart(FAST, store);
    await waitFor(async () => (await cloudIds(linkId)).length === 0 && h.views[0]?.state === "synced", 5000, "corrupt flag → removed");
    await sleep(200);
    assert.ok(!pushedSince(since, S1));
    assert.ok(!pushedSince(since, S2));
    assert.ok(!(await everythingOnCloud()).includes(HIDDEN));
  });

  test("子会话跟着根走：留在本地的根下面的子会话不传（子会话本来就不单独传）", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { keepLocal: true }));
    await h.store.record(S1, userItem("根"));
    await h.store.ensureSession(meta(S2, WS_SHARED, { parentId: S1 }));
    await h.store.record(S2, userItem(HIDDEN));
    await h.store.ensureSession(meta(S3, WS_SHARED));
    await h.store.record(S3, userItem("别的"));
    const linkId = await linkShared();
    await settled(linkId, S3);
    assert.deepEqual(await cloudIds(linkId), [S3]);
    assert.ok(!h.pushes.some((ids) => ids.includes(S1) || ids.includes(S2)));
  });
});

/** 别的会话里的东西：出现在 read_task 的结果、任务卡、调用入参里，任何时候都不该到互联电脑上 */
const FOREIGN = "没共享的那条会话-b7e3";

function readTaskCall(callId: string): TranscriptItem {
  counter += 1;
  return {
    id: `a${String(counter)}`,
    role: "assistant",
    content: [
      { type: "text", text: "我去读一下那条" },
      { type: "toolCall", toolCallId: callId, toolName: "read_task", input: { task: `${FOREIGN}-标题` } },
    ],
    model: { provider: "zai", id: "glm-5.3" },
    timestamp: 2000 + counter,
    status: "complete",
    stopReason: "toolUse",
  } as unknown as TranscriptItem;
}

function readTaskResult(callId: string): TranscriptItem {
  counter += 1;
  return {
    id: `t${String(counter)}`,
    role: "tool",
    toolCallId: callId,
    toolName: "read_task",
    input: { task: `${FOREIGN}-标题` },
    content: [{ type: "text", text: `# ${FOREIGN}\n那条会话的全文` }],
    details: { readTask: { id: "s-private", title: `${FOREIGN}-卡片` } },
    timestamp: 2000 + counter,
    status: "complete",
    isError: false,
  } as unknown as TranscriptItem;
}

/** 互联电脑上已经找不到别的会话的内容（换代途中文件会在遍历时被删：那一次不算，下一次再看） */
async function foreignGone(): Promise<boolean> {
  try {
    return !(await everythingOnCloud()).includes(FOREIGN);
  } catch {
    return false;
  }
}

async function sessionReading(id: string): Promise<void> {
  await h.store.ensureSession(meta(id, WS_SHARED));
  await h.store.record(id, userItem("看看另一条会话说了什么"));
  await h.store.record(id, readTaskCall(`call-${id.slice(0, 4)}`));
  await h.store.record(id, readTaskResult(`call-${id.slice(0, 4)}`));
}

describe("共享上传：读别的会话的工具结果不进副本（2026-12-19）", { skip: POSIX_ONLY }, () => {
  test("read_task 的结果、任务卡、调用入参：断网、丢回执、推送在路上被杀、重启都不让它到互联电脑上；行留在原位、副本仍逐行等于改写", async () => {
    await sessionReading(S1);
    const linkId = await linkShared();
    await settled(linkId, S1);
    h.offline = true;
    await h.store.record(S1, readTaskCall("call-off"));
    await h.store.record(S1, readTaskResult("call-off"));
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    h.offline = false;
    await settled(linkId, S1);
    h.dropPushReply = 1;
    await h.store.record(S1, readTaskCall("call-drop"));
    await h.store.record(S1, readTaskResult("call-drop"));
    await waitFor(async () => h.dropPushReply === 0, 5000, "reply dropped");
    await settled(linkId, S1);
    h.pushReplyDelayMs = 300;
    await h.store.record(S1, readTaskCall("call-kill"));
    await h.store.record(S1, readTaskResult("call-kill"));
    await waitFor(async () => h.inFlight > 0, 3000, "push in flight");
    await h.mirror.stop();
    h.pushReplyDelayMs = 0;
    await h.store.record(S1, readTaskCall("call-closed"));
    await h.store.record(S1, readTaskResult("call-closed"));
    await h.restart();
    await settled(linkId, S1);
    assert.ok(!h.requests.some((text) => text.includes(FOREIGN)), "任何一次助手调用都没带过别的会话的内容");
    assert.ok(!(await everythingOnCloud()).includes(FOREIGN));
    const lines = (await cloud(linkId, S1))?.text.split("\n").filter((line) => line !== "") ?? [];
    const results = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((record) => record["toolName"] === "read_task");
    assert.equal(results.length, 5, "每一次结果都留在原位");
    for (const record of results) {
      assert.equal(record["omitted"], "other-session");
      assert.deepEqual(record["content"], []);
      assert.equal("details" in record, false);
    }
  });

  test("升级：老版本传上去的副本里有 read_task 结果 → 第一次启动只把受影响的那几条整份换一代，别的不动；记上 transformRev 之后再启动什么都不重传", async () => {
    const plain = [S2, S3, S4, "55555555-5555-4555-8555-555555555555"];
    for (const id of plain) {
      await h.store.ensureSession(meta(id, WS_SHARED));
      await h.store.record(id, userItem(`普通会话 ${id.slice(0, 4)}`));
    }
    const affected = [S1, "66666666-6666-4666-8666-666666666666"];
    for (const id of affected) await sessionReading(id);
    const all = [...affected, ...plain];
    const linkId = await linkShared();
    for (const id of all) await settled(linkId, id);
    await h.mirror.stop();
    // 造出老版本传的副本：受影响的两条，云端日志换成没有删改的原始行（老版本的 mirrorLine 对这些行是原样），
    // meta 的 bytes 跟着改（source 不动：本地日志没变）；关联记录去掉 transformRev（老关联没有这个键）
    const dir = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
    for (const id of affected) {
      const metaPath = join(dir, `${id}.meta.json`);
      const cloudMetaRaw = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
      const raw = await readFile(join(h.sessionsDir, `${id}.jsonl`));
      await writeFile(join(dir, `${id}.g${String(cloudMetaRaw["generation"])}.jsonl`), raw);
      await writeFile(metaPath, JSON.stringify({ ...cloudMetaRaw, bytes: raw.length }));
    }
    assert.ok((await everythingOnCloud()).includes(FOREIGN), "老副本里确实有");
    const config = JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] };
    assert.equal(config.links[0]?.["transformRev"], 3, "新建的关联直接记着当前版");
    delete config.links[0]?.["transformRev"];
    await writeFile(h.configPath, JSON.stringify(config));
    const generations = new Map<string, unknown>();
    for (const id of all) generations.set(id, (await cloudMeta(linkId, id))?.["generation"]);
    const since = h.pushes.length;
    const probe = watchPresence(linkId, all);
    await h.restart();
    await waitFor(foreignGone, 5000, "old copies cleaned");
    for (const id of all) await settled(linkId, id);
    await waitFor(async () => (JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] }).links[0]?.["transformRev"] === 3, 3000, "transformRev recorded");
    // 代价：推了数据的只有受影响的两条（每条整份换一代：stage + commit）；别的四条一步都没推，代号不变
    const touched = [...new Set(h.pushes.slice(since).flat())].sort();
    assert.deepEqual(touched, [...affected].sort());
    for (const id of plain) assert.equal((await cloudMeta(linkId, id))?.["generation"], generations.get(id));
    for (const id of affected) assert.notEqual((await cloudMeta(linkId, id))?.["generation"], generations.get(id));
    for (const id of all) assert.ok(await inSync(linkId, id));
    await assertAlwaysPresent(probe);
    const again = h.pushes.length;
    await h.restart();
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    await sleep(200);
    assert.deepEqual(h.pushes.slice(again).flat(), []);
  });

  test("升级清扫时本地日志恰好不在（同步盘改名）：那条没扫成，不记 transformRev；日志回来、下一次对账扫到了才换代、才记", async () => {
    await sessionReading(S1);
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    const dir = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
    const metaPath = join(dir, `${S1}.meta.json`);
    const cloudMetaRaw = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    const raw = await readFile(join(h.sessionsDir, `${S1}.jsonl`));
    await writeFile(join(dir, `${S1}.g${String(cloudMetaRaw["generation"])}.jsonl`), raw);
    await writeFile(metaPath, JSON.stringify({ ...cloudMetaRaw, bytes: raw.length }));
    const config = JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] };
    delete config.links[0]?.["transformRev"];
    await writeFile(h.configPath, JSON.stringify(config));
    const rev = async (): Promise<unknown> => (JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] }).links[0]?.["transformRev"];
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    await rename(log, `${log}.moved`);
    await h.restart();
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced without the log");
    await sleep(300);
    assert.equal(await rev(), undefined, "没扫成的不算换过");
    await rename(`${log}.moved`, log);
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(foreignGone, 5000, "old copy rewritten once the log is back");
    await waitFor(async () => (await rev()) === 3, 5000, "recorded after the rescan");
  });

  test("升级清扫时本地日志读不出来（它的位置上是个目录，同 EACCES / EIO）：那条不扫、留到下一轮，关联不报错、照常同步", async () => {
    await sessionReading(S1);
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    const config = JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] };
    delete config.links[0]?.["transformRev"];
    await writeFile(h.configPath, JSON.stringify(config));
    const rev = async (): Promise<unknown> => (JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] }).links[0]?.["transformRev"];
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    await rename(log, `${log}.moved`);
    await mkdir(log);
    await h.restart();
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced although the log can't be read");
    await sleep(300);
    assert.equal(h.views[0]?.state, "synced");
    assert.equal(await rev(), undefined, "没扫成的不算扫过");
    await rm(log, { recursive: true });
    await rename(`${log}.moved`, log);
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(async () => (await rev()) === 3, 5000, "recorded after the rescan");
  });

  for (const code of ["EBUSY", "ELOOP", "ESTALE"]) {
    test(`上传时一条会话的本地日志打不开（${code}）：只跳过这一条，同一关联里别的会话这一轮照传，关联不报错；打得开之后再同步就补上`, async () => {
      await h.store.ensureSession(meta(S1, WS_SHARED));
      await h.store.ensureSession(meta(S2, WS_SHARED));
      await h.store.record(S1, userItem("一"));
      await h.store.record(S2, userItem("二"));
      const linkId = await linkShared();
      await settled(linkId, S1);
      await waitFor(async () => inSync(linkId, S2), 5000, "S2 in sync");
      await h.mirror.stop();
      await h.store.record(S1, userItem("一之后"));
      await h.store.record(S2, userItem("二之后"));
      const locked = join(h.sessionsDir, `${S1}.jsonl`);
      const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
      const realOpen = fsp.open;
      fsp.open = (async (...args: Parameters<typeof realOpen>) => {
        if (String(args[0]) === locked) throw Object.assign(new Error(`${code}: cannot open '${locked}'`), { code, syscall: "open", path: locked });
        return realOpen(...args);
      }) as typeof realOpen;
      syncBuiltinESMExports();
      try {
        await h.restart();
        await waitFor(async () => inSync(linkId, S2), 5000, "the healthy session uploaded in the same round");
        await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
        assert.equal(await inSync(linkId, S1), false, "打不开的那条这一轮没传");
      } finally {
        fsp.open = realOpen;
        syncBuiltinESMExports();
      }
      await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => inSync(linkId, S1), 5000, "caught up once the log opens again");
    });
  }

  test("升级清扫撞上故障（换代推送在路上被杀、断网）：重启后接着换，最终干净；没换完之前不记 transformRev", async () => {
    await sessionReading(S1);
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    const dir = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
    const metaPath = join(dir, `${S1}.meta.json`);
    const cloudMetaRaw = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    const raw = await readFile(join(h.sessionsDir, `${S1}.jsonl`));
    await writeFile(join(dir, `${S1}.g${String(cloudMetaRaw["generation"])}.jsonl`), raw);
    await writeFile(metaPath, JSON.stringify({ ...cloudMetaRaw, bytes: raw.length }));
    const config = JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] };
    delete config.links[0]?.["transformRev"];
    await writeFile(h.configPath, JSON.stringify(config));
    const rev = async (): Promise<unknown> => (JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] }).links[0]?.["transformRev"];
    h.pushReplyDelayMs = 400;
    await h.restart();
    await waitFor(async () => h.inFlight > 0 && h.sent.at(-1) === "mirror-push", 3000, "regeneration push in flight");
    await h.mirror.stop();
    h.pushReplyDelayMs = 0;
    assert.equal(await rev(), undefined);
    // 断网启动：扫了、标了，但推不出去，也不记
    h.offline = true;
    await h.restart();
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    assert.equal(await rev(), undefined);
    h.offline = false;
    await waitFor(async () => (await rev()) === 3, 5000, "recorded after the sweep finished");
    await settled(linkId, S1);
    await waitFor(foreignGone, 3000, "no foreign content on the cloud");
  });
});

describe("共享上传：一条会话的本地日志在却读不出来——跳过它什么都不留下，读得出来后下一次照常同步就补上", { skip: POSIX_ONLY }, () => {
  /** 心跳够快：「到点再试」不靠人点立即同步、不靠重启 */
  const QUICK: MirrorTuning = { ...FAST, heartbeatMs: 300 };
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const realOpen = fsp.open;
  const fault = { opens: 0, reads: 0, handles: [] as { closed: boolean }[], dirSize: "zero" as "zero" | "real" };
  const ioError = (code: string, syscall: string, path: string): Error => Object.assign(new Error(`${code}: cannot ${syscall} '${path}'`), { code, syscall, path });
  /**
   * at = open：打开就报；at = read：打开成功、读的时候才报（换代的 staging 已登记）；none = 不报，只记句柄关没关；
   * dir = 同 Windows 上那个位置是目录：打开成功、stat 说是目录、size 0、读出 0 字节（不靠平台自己报 EISDIR）
   */
  function breakLog(path: string, at: "open" | "read" | "none" | "dir", error: () => Error, healthyOpens = 0): void {
    fault.opens = 0;
    fault.reads = 0;
    fault.handles = [];
    fsp.open = (async (...args: Parameters<typeof realOpen>) => {
      if (String(args[0]) !== path) return realOpen(...args);
      fault.opens += 1;
      if (fault.opens <= healthyOpens) return realOpen(...args);
      if (at === "open") throw error();
      const handle = await realOpen(...args);
      const tracked = { closed: false };
      fault.handles.push(tracked);
      const close = handle.close.bind(handle);
      Object.assign(handle, {
        close: async () => {
          tracked.closed = true;
          return close();
        },
      });
      if (at === "read") {
        Object.assign(handle, {
          read: async () => {
            fault.reads += 1;
            throw error();
          },
        });
      }
      if (at === "dir") {
        const real = await handle.stat();
        Object.assign(handle, {
          stat: async () => Object.assign(Object.create(Object.getPrototypeOf(real) as object) as typeof real, real, { size: fault.dirSize === "zero" ? 0 : real.size, isFile: () => false, isDirectory: () => true }),
          read: async (buffer: Buffer) => ({ bytesRead: 0, buffer }),
        });
      }
      return handle;
    }) as typeof realOpen;
    syncBuiltinESMExports();
  }
  function mendLog(): void {
    fault.dirSize = "zero";
    fsp.open = realOpen;
    syncBuiltinESMExports();
  }
  afterEach(mendLog);

  /** 换成更短的一份（同导入更新整份替换）：下一次要换代，staging 先登记、之后才读 */
  async function replaceShorter(id: string): Promise<void> {
    const log = join(h.sessionsDir, `${id}.jsonl`);
    const raw = await readFile(log, "utf8");
    await writeFile(log, raw.slice(0, raw.indexOf("\n") + 1));
  }

  const idle = async (): Promise<boolean> => h.inFlight === 0 && h.views[0]?.state === "synced" && h.views[0]?.pendingSessions === 0;

  const cases: readonly (readonly ["open" | "read", string, "start" | "running"])[] = [
    ["open", "ESTALE", "start"],
    ["open", "EBUSY", "running"],
    ["read", "EIO", "start"],
    ["read", "EISDIR", "start"],
    ["read", "ESTALE", "running"],
  ];
  for (const [at, code, when] of cases) {
    test(`${code} 报在 ${at === "open" ? "打开时" : "读的时候（staging 已登记）"}、${when === "start" ? "启动时就这样" : "运行中变成这样"}：别的会话这一轮照传；它不留 staging、不算待同步、句柄关上、关联 synced；第二次照样跳过；读得出来后不点立即同步、不重启就补上`, async () => {
      await h.restart(QUICK);
      await h.store.ensureSession(meta(S1, WS_SHARED));
      await h.store.ensureSession(meta(S2, WS_SHARED));
      await h.store.record(S1, userItem("一"));
      await h.store.record(S1, userItem("一之二"));
      await h.store.record(S2, userItem("二"));
      const linkId = await linkShared();
      await settled(linkId, S1);
      await waitFor(async () => inSync(linkId, S2), 5000, "S2 in sync");
      const log = join(h.sessionsDir, `${S1}.jsonl`);
      if (when === "start") await h.mirror.stop();
      await replaceShorter(S1);
      breakLog(log, at, () => ioError(code, at, log));
      if (when === "start") await h.restart(QUICK);
      else h.mirror.onLogReplaced(S1);
      await h.store.record(S2, userItem("二之后"));
      await waitFor(async () => inSync(linkId, S2), 5000, "the healthy session uploaded");
      await waitFor(idle, 5000, "synced with nothing pending");
      const first = at === "open" ? fault.opens : fault.reads;
      assert.ok(first >= 1, "试过读它");
      await waitFor(async () => (at === "open" ? fault.opens : fault.reads) > first, 5000, "tried again without anyone asking");
      await waitFor(idle, 5000, "still synced with nothing pending after the second try");
      assert.equal(await inSync(linkId, S1), false, "读不出来的那条没传");
      assert.ok(fault.handles.every((handle) => handle.closed), "打开过的句柄都关了");
      mendLog();
      await waitFor(async () => inSync(linkId, S1), 5000, "caught up by an ordinary sync once the log reads again");
      await waitFor(idle, 5000, "synced after the repair");
    });
  }

  const asDirectory = (): Error => new Error("not used: the handle itself says it is a directory");
  for (const [shared, dirSize] of [["已有副本", "zero"], ["第一次共享", "zero"], ["已有副本 · 目录报的 size 不比那边记着的短", "real"]] as const) test(`日志的位置上打得开、却是目录（${dirSize === "zero" ? "size 0，同 Windows" : "size 照报、读出 0 字节，不靠平台自己报 EISDIR"}）· ${shared}：这一条不传、点名，什么都不暂存不提交，那边的副本一个字节不动；第一次、第二次；放回日志后普通的一轮传上去`, async () => {
    await h.restart(QUICK);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S2, userItem("二"));
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      let linkId: string;
      let before: Record<string, unknown> | null = null;
      if (shared !== "第一次共享") {
        linkId = await linkShared();
        await settled(linkId, S1);
        before = await cloudMeta(linkId, S1);
        assert.ok(before !== null && Number(before["bytes"]) > 0);
        fault.dirSize = dirSize;
        breakLog(log, "dir", asDirectory);
        await h.store.record(S1, userItem("那个位置成了目录之后"));
      } else {
        breakLog(log, "dir", asDirectory);
        linkId = await linkShared();
      }
      const sent = h.requests.length;
      await waitFor(async () => inSync(linkId, S2), 5000, "S2 uploaded");
      for (const round of ["第一次", "第二次"]) {
        const opens = fault.opens;
        await waitFor(async () => fault.opens > (round === "第一次" ? 0 : opens), 5000, `${round}：tried`);
        await waitFor(idle, 5000, `${round}：synced`);
        assert.deepEqual(h.views[0]?.unreadableLogs, [S1], `${round}：那一行点名它`);
        assert.deepEqual(await cloudMeta(linkId, S1), before, `${round}：那边的副本不动`);
        assert.ok(!h.requests.slice(sent).some((text) => text.includes(S1) && /"op":"(stage|commit|append)"/.test(text)), `${round}：没给它发过暂存、提交、追加`);
        assert.ok(fault.handles.every((handle) => handle.closed), `${round}：打开过的句柄都关了`);
      }
      mendLog();
      await h.store.record(S2, userItem("别处的一句"));
      await waitFor(async () => inSync(linkId, S1), 5000, "uploaded once the real log is back");
      await waitFor(async () => h.views[0]?.unreadableLogs === undefined, 5000, "no longer named");
    } finally {
      warned.mock.restore();
    }
  });

  test("日志是个 0 字节的普通文件、那边的副本有内容（本机不会这样写：是被别处截断或占位）：不拿空的换掉那边的；点名、第一次第二次都不动；内容回来后照常", async () => {
    await h.restart(QUICK);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const before = await cloudMeta(linkId, S1);
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    const content = await readFile(log);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      breakLog(log, "none", asDirectory);
      await writeFile(log, "");
      await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
      for (const round of ["第一次", "第二次"]) {
        if (round === "第二次") {
          const opens = fault.opens;
          await waitFor(async () => fault.opens > opens, 5000, "tried again on its own");
        }
        await waitFor(idle, 5000, `${round}：synced`);
        assert.deepEqual(h.views[0]?.unreadableLogs, [S1], `${round}：点名它`);
        assert.deepEqual(await cloudMeta(linkId, S1), before, `${round}：那边的副本不动`);
      }
      await writeFile(log, content);
      await waitFor(async () => h.views[0]?.unreadableLogs === undefined, 5000, "no longer named once the content is back");
      assert.ok(await inSync(linkId, S1));
    } finally {
      warned.mock.restore();
    }
  });

  test("跳过的那条在那一行上说出来（unreadableLogs）：第一次、第二次都点名它，别的照传；修好后普通重试传上去、这一项就没了，不重启、不点立即同步", async () => {
    await h.restart(QUICK);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await waitFor(async () => inSync(linkId, S2), 5000, "S2 in sync");
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    breakLog(log, "open", () => ioError("EIO", "open", log));
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await h.store.record(S1, userItem("读不出来之后写的"));
      await h.store.record(S2, userItem("二之后"));
      await waitFor(async () => inSync(linkId, S2), 5000, "the healthy session uploaded");
      await waitFor(idle, 5000, "synced with nothing pending");
      assert.deepEqual(h.views[0]?.unreadableLogs, [S1], "第一次：那一行点名它");
      const first = fault.opens;
      await waitFor(async () => fault.opens > first, 5000, "tried again without anyone asking");
      await waitFor(idle, 5000, "still synced after the second try");
      assert.deepEqual(h.views[0]?.unreadableLogs, [S1], "第二次：照样点名它");
      assert.equal(await inSync(linkId, S1), false);
      const syncNow = mock.method(h.mirror, "syncNow");
      mendLog();
      await waitFor(async () => inSync(linkId, S1), 5000, "uploaded by the ordinary retry once the log reads again");
      await waitFor(async () => h.views[0]?.unreadableLogs === undefined, 5000, "the field is gone");
      assert.equal(syncNow.mock.calls.length, 0, "没点立即同步");
      syncNow.mock.restore();
    } finally {
      warned.mock.restore();
    }
  });

  const leaves: [string, () => Promise<unknown>][] = [
    ["会话删掉了", () => h.store.remove(S1)],
    ["改成留在本地", () => h.store.setKeepLocal(S1, true)],
    ["移出了共享的工作区", () => h.store.relocate(S1, WS_PRIVATE, "/repo/private")],
  ];
  for (const [how, leave] of leaves) test(`那一行点名了读不出来的那条之后，它${how}：下一次运行这一项就没了，之后几轮、过了再试的时候也不回来，不再去打开它（钟由测试拨）`, async () => {
    let clock = 1_000_000;
    await h.restart(QUICK, undefined, { now: () => clock });
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await waitFor(async () => inSync(linkId, S2), 5000, "S2 in sync");
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    breakLog(log, "open", () => ioError("EIO", "open", log));
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await h.store.record(S1, userItem("读不出来之后写的"));
      await h.store.record(S2, userItem("二之后"));
      await waitFor(async () => h.views[0]?.unreadableLogs?.includes(S1) === true, 5000, "the line names it");
      await waitFor(idle, 5000, "synced with nothing pending");
      await leave();
      await waitFor(async () => h.views[0]?.unreadableLogs === undefined, 5000, "the line no longer names it");
      await waitFor(idle, 5000, "synced after it left");
      const opens = fault.opens;
      for (const round of ["一", "二", "三"]) {
        await h.store.record(S2, userItem(`又一句${round}`));
        await waitFor(async () => inSync(linkId, S2), 5000, `S2 in sync after round ${round}`);
        await waitFor(idle, 5000, `idle after round ${round}`);
        assert.equal(h.views[0]?.unreadableLogs, undefined, `第${round}轮之后也不回来`);
      }
      clock += (QUICK.backoffMs?.at(-1) ?? 60_000) * 3;
      await h.store.record(S2, userItem("过了再试的时候"));
      await waitFor(async () => inSync(linkId, S2), 5000, "S2 in sync after the retry time");
      await waitFor(idle, 5000, "idle after the retry time passed");
      assert.equal(h.views[0]?.unreadableLogs, undefined, "过了再试的时候也不回来");
      assert.equal(fault.opens, opens, "不再去打开它");
    } finally {
      warned.mock.restore();
    }
  });

  test("日志的位置上是个目录、原来的日志比目录的 size 长（这样换代的 staging 先登记、读的时候才 EISDIR，macOS 上小日志也是这个顺序）：同上，放回日志后照常补上", async () => {
    await h.restart(QUICK);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S1, userItem("长".repeat(6000)));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    await rename(log, `${log}.moved`);
    await mkdir(log);
    await h.store.record(S2, userItem("二之后"));
    await h.restart(QUICK);
    await waitFor(async () => inSync(linkId, S2), 5000, "the healthy session uploaded");
    await waitFor(idle, 5000, "synced with nothing pending");
    await sleep(700);
    await waitFor(idle, 5000, "still synced with nothing pending after two more heartbeats");
    await rm(log, { recursive: true });
    await rename(`${log}.moved`, log);
    await h.store.record(S1, userItem("回来了"));
    await waitFor(async () => inSync(linkId, S1), 5000, "caught up");
    await waitFor(idle, 5000, "synced after the repair");
  });

  test("还没到再试的时候：那几次运行不碰它（不打开、不 plan）；到点之后的那一次试一次，每等一档只试一次（钟由测试拨）", async () => {
    let clock = 1_000_000;
    const wait = FAST.backoffMs?.at(-1) ?? 0;
    assert.ok(wait > 0);
    await h.restart(FAST, undefined, { now: () => clock });
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await waitFor(async () => inSync(linkId, S2), 5000, "S2 in sync");
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    breakLog(log, "open", () => ioError("EBUSY", "open", log));
    h.mirror.onRecordAppended(S1);
    await waitFor(async () => fault.opens === 1, 5000, "the first try");
    await waitFor(idle, 5000, "idle");
    let n = 0;
    const otherRun = async (): Promise<void> => {
      n += 1;
      await h.store.record(S2, userItem(`二之${String(n)}`));
      await waitFor(async () => inSync(linkId, S2), 5000, "S2 uploaded in this run");
      await waitFor(idle, 5000, "idle");
    };
    clock += wait - 1;
    await otherRun();
    await otherRun();
    assert.equal(fault.opens, 1, "等的时间没到：两次运行都没碰它");
    clock += 1;
    await otherRun();
    assert.equal(fault.opens, 2, "到点了：试一次");
    await otherRun();
    assert.equal(fault.opens, 2, "又从头等：这一次不试");
    clock += wait;
    await otherRun();
    assert.equal(fault.opens, 3);
    mendLog();
    clock += wait;
    await otherRun();
    await waitFor(async () => inSync(linkId, S1), 5000, "caught up once it opens again");
  });

  test("这条会话做完了、别处也没动，只有钟走过再试的时候：心跳那一轮自己去试读不出来的日志；每档一次、中间的心跳不碰它、关联一直是已同步；读得出来以后心跳把它传上去", async () => {
    let clock = 1_000_000;
    const wait = FAST.backoffMs?.at(-1) ?? 0;
    assert.ok(wait > 0);
    await h.restart({ ...FAST, heartbeatMs: 60 }, undefined, { now: () => clock });
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    breakLog(log, "open", () => ioError("EBUSY", "open", log));
    const warned = mock.method(console, "warn", () => undefined);
    await h.store.record(S1, userItem("读不出来之后写的"));
    await waitFor(async () => fault.opens >= 1, 5000, "the first try");
    await waitFor(idle, 5000, "idle");
    /** 等心跳真跑过 n 轮（心跳推一次空的 mirror-push），不睡固定的时间 */
    const heartbeats = async (count: number): Promise<void> => {
      const empty = (): number => h.pushes.filter((ids) => ids.length === 0).length;
      const start = empty();
      await waitFor(async () => empty() >= start + count, 5000, `${String(count)} heartbeats`);
    };
    const base = fault.opens;
    await heartbeats(2);
    assert.equal(fault.opens, base, "没到点：心跳不碰它");
    for (const period of [1, 2, 3]) {
      clock += wait;
      await waitFor(async () => fault.opens === base + period, 5000, `tried by a heartbeat in period ${String(period)}`);
      await heartbeats(2);
      assert.equal(fault.opens, base + period, `第 ${String(period)} 档只试一次`);
      assert.equal(h.views[0]?.state, "synced", `第 ${String(period)} 档：关联是已同步`);
    }
    assert.equal(await inSync(linkId, S1), false);
    mendLog();
    clock += wait;
    await waitFor(async () => inSync(linkId, S1), 5000, "uploaded by a heartbeat once it opens again");
    warned.mock.restore();
  });

  test("staging 登记着、这条的判定变成 keep（留在本地是猜的）：撤掉 staging、关上句柄、关联不停在同步中；又要共享时换一代传上去", async () => {
    let keep = false;
    const store = h.store;
    const sessions: MirrorDeps["sessions"] = {
      list: () => store.list(),
      indexedMeta: (id) => {
        const found = store.indexedMeta(id);
        return keep && id === S1 && found !== undefined ? { ...found, keepLocal: true } : found;
      },
      recordPath: (id) => store.recordPath(id),
      metaPath: (id) => store.metaPath(id),
      readMeta: (id) => store.readMeta(id),
      workbenchPath: (id) => store.workbenchPath(id),
      unknownGuards: () => (keep ? new Set([S1]) : store.unknownGuards()),
      assumedLocal: () => (keep ? new Set([S1]) : store.assumedLocal()),
      unreadableMetas: () => store.unreadableMetas(),
    };
    await h.restart({ ...FAST, pushBytes: 64, maxPushesPerRun: 1 }, sessions);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    for (const text of ["第一句，长一点长一点", "第二句，长一点长一点", "第三句，长一点长一点"]) await h.store.record(S1, userItem(text));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const before = (await cloud(linkId, S1))?.generation ?? -1;
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    breakLog(log, "none", () => new Error("unused"));
    const release = held("mirror-push");
    h.mirror.onLogReplaced(S1);
    await waitFor(async () => h.inFlight > 0 && fault.handles.length > 0, 5000, "a regeneration step in flight with its handle open");
    keep = true;
    h.mirror.onMetaWritten(S1);
    delete h.holdReply["mirror-push"];
    release();
    await waitFor(async () => h.inFlight === 0 && h.views[0]?.state === "synced" && fault.handles.every((handle) => handle.closed), 5000, "staging dropped, handle closed, link synced");
    await sleep(100);
    assert.equal(h.views[0]?.state, "synced", "不停在同步中");
    assert.equal(h.views[0]?.pendingSessions, 0);
    assert.ok(fault.handles.every((handle) => handle.closed));
    keep = false;
    h.mirror.onMetaWritten(S1);
    await waitFor(async () => ((await cloud(linkId, S1))?.generation ?? -1) > before, 5000, "regenerated once it is shared again");
    await settled(linkId, S1);
  });

  test("升级清扫标了要换代、换代时读不出来：不记 transformRev（它还没换）；读得出来后照常换完再记", async () => {
    await sessionReading(S1);
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    const dir = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
    const metaPath = join(dir, `${S1}.meta.json`);
    const cloudMetaRaw = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    const raw = await readFile(join(h.sessionsDir, `${S1}.jsonl`));
    await writeFile(join(dir, `${S1}.g${String(cloudMetaRaw["generation"])}.jsonl`), raw);
    await writeFile(metaPath, JSON.stringify({ ...cloudMetaRaw, bytes: raw.length }));
    const config = JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] };
    delete config.links[0]?.["transformRev"];
    await writeFile(h.configPath, JSON.stringify(config));
    const rev = async (): Promise<unknown> => (JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] }).links[0]?.["transformRev"];
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    // 重启后第一次打开这份日志的是升级清扫（对账在上传之前）：它读得出来、标了要换代；之后换代的读才出错
    breakLog(log, "read", () => ioError("EIO", "read", log), 1);
    await h.restart(QUICK);
    await waitFor(idle, 5000, "synced with nothing pending");
    await waitFor(async () => fault.reads >= 2, 5000, "tried twice");
    await waitFor(idle, 5000, "still synced");
    assert.equal(await rev(), undefined, "没换成的不算换过");
    assert.equal(await foreignGone(), false);
    mendLog();
    await waitFor(foreignGone, 5000, "regenerated once the log reads");
    await waitFor(async () => (await rev()) === 3, 5000, "recorded after the regeneration");
  });

  test("升级清扫读到一行读别的会话的、就此不往下读（日志比一块长）：清扫与换代打开过这份日志的句柄都关上", async () => {
    await sessionReading(S1);
    for (let index = 0; index < 40; index += 1) await h.store.record(S1, userItem(`后面的一句 ${String(index)} ${"长".repeat(1200)}`));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    const config = JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] };
    delete config.links[0]?.["transformRev"];
    await writeFile(h.configPath, JSON.stringify(config));
    const rev = async (): Promise<unknown> => (JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] }).links[0]?.["transformRev"];
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    assert.ok((await stat(log)).size > 128 * 1024, "longer than one read");
    breakLog(log, "none", () => new Error("not used"));
    await h.restart(QUICK);
    await waitFor(async () => (await rev()) === 3, 10_000, "swept and regenerated");
    await waitFor(idle, 5000, "synced");
    assert.ok(fault.handles.length > 0, "the log was opened");
    await waitFor(async () => fault.handles.every((handle) => handle.closed), 3000, "every handle on the log closed");
  });

  test("读日志时出的是程序错（没有 errno，TypeError）：不当成读不出来吞掉，关联报错；错没了之后照常补上", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    await replaceShorter(S1);
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    breakLog(log, "read", () => new TypeError("buffer.subarray is not a function"));
    await h.restart();
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "the link reports the failure");
    mendLog();
    await waitFor(async () => inSync(linkId, S1), 5000, "caught up after the fault is gone");
  });

  test("升级清扫读日志时出的是程序错：照样不吞，关联报错", async () => {
    await sessionReading(S1);
    const linkId = await linkShared();
    await settled(linkId, S1);
    await h.mirror.stop();
    const config = JSON.parse(await readFile(h.configPath, "utf8")) as { links: Record<string, unknown>[] };
    delete config.links[0]?.["transformRev"];
    await writeFile(h.configPath, JSON.stringify(config));
    const fsc = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const realStream = fsc.createReadStream;
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    fsc.createReadStream = ((...args: Parameters<typeof realStream>) => {
      if (String(args[0]) === log) throw new TypeError("options.start is not a number");
      return realStream(...args);
    }) as typeof realStream;
    syncBuiltinESMExports();
    try {
      await h.restart();
      await waitFor(async () => h.views[0]?.state === "failing", 5000, "the link reports the failure");
    } finally {
      fsc.createReadStream = realStream;
      syncBuiltinESMExports();
    }
  });

  test("跳过一条读不出来的会话的那一轮，推送回 unreadable（那边 link.json 坏了）：关联报坏了；待同步只算那条好的，跳过的那条不算、不留 staging；那边修好后照常传，日志修好后那条也补上", async () => {
    await h.restart(QUICK);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await waitFor(async () => inSync(linkId, S2), 5000, "S2 in sync");
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    breakLog(log, "open", () => ioError("EBUSY", "open", log));
    h.pushFailure = { code: "unreadable", when: () => true };
    await h.store.record(S1, userItem("一之后"));
    await h.store.record(S2, userItem("二之后"));
    await waitFor(async () => h.views[0]?.state === "failing" && h.inFlight === 0, 5000, "failing");
    assert.ok(fault.opens >= 1, "tried the unreadable log in that run");
    assert.equal(h.views[0]?.failure?.reason, "damaged");
    assert.equal(h.views[0]?.pendingSessions, 1, "only the healthy session waits; the skipped one is not pending and holds no staging");
    assert.equal(h.views[0]?.rejectedSessions, 0, "nothing isolated");
    h.pushFailure = null;
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(async () => inSync(linkId, S2), 5000, "the healthy session uploaded once the link reads again");
    await waitFor(idle, 5000, "synced with nothing pending");
    assert.equal(await inSync(linkId, S1), false);
    mendLog();
    await waitFor(async () => inSync(linkId, S1), 5000, "caught up once the log reads again");
    await waitFor(idle, 5000, "synced after both repairs");
  });

  test("换代的 staging 登记着、推送回 unreadable：句柄关上、staging 撤掉、关联报坏了（那条仍算待同步）；修好后照常换一代传上去", async () => {
    await h.restart(QUICK);
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.record(S1, userItem("一之二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    const before = (await cloud(linkId, S1))?.generation ?? -1;
    const log = join(h.sessionsDir, `${S1}.jsonl`);
    await replaceShorter(S1);
    breakLog(log, "none", () => new Error("unused"));
    h.pushFailure = { code: "unreadable", when: () => true };
    h.mirror.onLogReplaced(S1);
    await waitFor(async () => h.views[0]?.state === "failing" && h.inFlight === 0, 5000, "failing");
    assert.ok(fault.handles.length > 0, "a regeneration was staged");
    assert.ok(fault.handles.every((handle) => handle.closed), "the staged handle is closed");
    assert.equal(h.views[0]?.failure?.reason, "damaged");
    assert.equal(h.views[0]?.pendingSessions, 1);
    assert.equal(h.views[0]?.rejectedSessions, 0);
    h.pushFailure = null;
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(async () => ((await cloud(linkId, S1))?.generation ?? -1) > before && (await inSync(linkId, S1)), 5000, "regenerated once repaired");
    await waitFor(idle, 5000, "synced with nothing pending");
    assert.ok(fault.handles.every((handle) => handle.closed));
  });
});

describe("守卫：日志读不出来只有一条判法，跳过的会话不留 staging", () => {
  const read = (name: string): string => readFileSync(new URL(name, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const source = read("./mirror.ts");
  /** 两格缩进的类成员与顶层函数，各自到下一个之前的源码 */
  function members(text: string): Map<string, string> {
    const out = new Map<string, string>();
    let current: string | null = null;
    for (const line of text.split("\n")) {
      const head = /^(?:  (?:private |static |readonly )*(?:async )?|(?:export )?(?:async )?function )([A-Za-z]\w*)\(/.exec(line);
      if (head?.[1] !== undefined) {
        current = head[1];
        out.set(current, "");
      }
      if (current !== null) out.set(current, `${out.get(current) ?? ""}${line}\n`);
    }
    return out;
  }
  const mirror = members(source);
  /** 从 at 起的那个 { … } 块（按花括号配对） */
  function blockAt(text: string, at: number): string {
    const open = text.indexOf("{", at);
    let depth = 0;
    for (let index = open; index < text.length; index += 1) {
      if (text[index] === "{") depth += 1;
      else if (text[index] === "}" && --depth === 0) return text.slice(open, index + 1);
    }
    return text.slice(open);
  }
  const callers = (callee: string): string[] => [...mirror].filter(([name, body]) => name !== callee && body.includes(`this.${callee}(`)).map(([name]) => name).sort();

  test("打开本机记录来读只经 openRegularFile（只认普通文件、打开不等）：mirror.ts / mirror-files.ts / status-digest.ts / jsonl-scan.ts 里没有别的 open、readFile、createReadStream；换代只收 RegularFile；摘要按 stat 的也经同一个 assertRegularFile", () => {
    for (const [name, text] of [["mirror.ts", source], ["mirror-files.ts", read("./mirror-files.ts")], ["status-digest.ts", read("../session/status-digest.ts")], ["jsonl-scan.ts", read("../jsonl-scan.ts")]] as const) {
      const imports = text.split("\n").filter((line) => line.startsWith("import")).join("\n");
      assert.ok(!/\bawait open\(/.test(text) && !/\bopen,|\{ open\b|, open \}/.test(imports), `${name} 不自己 open`);
      assert.ok(!/\b(readFile|createReadStream)\b/.test(imports), `${name} 不自己 readFile / createReadStream（经 readRegularFile / streamRegularFile / streamOf）`);
    }
    assert.ok(mirror.get("plan")?.includes("this.openLog(") && mirror.get("openLog")?.includes("openRegularFile("), "plan 经 openLog → openRegularFile");
    assert.deepEqual(callers("openLog"), ["logUntrusted", "plan"], "判本机日志此刻可不可信只经 openLog：plan 与产出前的那一问");
    assert.ok(/startStaging\(rt: LinkRuntime, id: string, meta: SessionMeta, file: RegularFile/.test(source), "startStaging 只收确认过的普通文件");
    assert.ok(read("./mirror-files.ts").includes("await openRegularFile(file.path)"), "上传产出经 openRegularFile");
    assert.ok((mirror.get("logReadsOtherSession") ?? "").includes("openRegularFile("), "清扫经 openRegularFile");
    assert.ok(read("../session/status-digest.ts").includes("assertRegularFile(info, path)"), "摘要的 logSize 经同一个检查");
    const fsErrors = read("../fs-errors.ts");
    assert.ok(/async function openRegularFile[\s\S]*?assertRegularFile\(info, path\)/.test(fsErrors), "openRegularFile 用同一个检查");
    assert.ok(/async function openRegularFile[\s\S]*?await open\(path, READ_WITHOUT_WAITING\)/.test(fsErrors), "openRegularFile 打开不等");
    assert.equal(fsErrors.split("createReadStream(").length - 1, 1, "fs-errors 里只有 streamOf 一处建流");
  });

  test("不列 errno 白名单：mirror.ts / mirror-files.ts / status-digest.ts 里没有 E 码的集合，判「读不出来」都经 fs-errors 的 isUnreadable / ioErrorCode", () => {
    for (const [name, text] of [["mirror.ts", source], ["mirror-files.ts", read("./mirror-files.ts")], ["status-digest.ts", read("../session/status-digest.ts")]] as const) {
      assert.ok(!/\[\s*"E[A-Z0-9]+"\s*,/.test(text), `${name} 里有 errno 码的列表`);
      assert.ok(!text.includes("UNREADABLE_LOG"), name);
    }
    assert.ok(mirror.get("uploadQueue")?.includes("isUnreadable("));
    const scan = mirror.get("logReadsOtherSession") ?? "";
    assert.ok(scan.includes("ioErrorCode(") && !/catch\s*\{/.test(scan), "清扫一侧看原因，程序错照抛");
    assert.ok(!(mirror.get("restoreComments") ?? "").includes(".catch(() => [])"), "评论状态读不出来不当成空的");
  });

  test("上传队列里跳过一条会话（catch 里 continue、plan 回 null）都先 dropStaging；staging 只在 startStaging 登记、只在 abortOne 撤", () => {
    const queue = mirror.get("uploadQueue") ?? "";
    let catches = 0;
    for (const match of queue.matchAll(/catch \(\w+\) /g)) {
      const block = blockAt(queue, match.index);
      if (!/\bcontinue;/.test(block)) continue;
      catches += 1;
      assert.ok(block.includes("this.dropStaging(") || block.includes("this.logUnreadable("), `跳过前没撤 staging：${block.slice(0, 120)}`);
    }
    assert.ok(catches >= 1, "认出了跳过的 catch");
    assert.ok(mirror.get("logUnreadable")?.includes("this.dropStaging("), "记进 unreadableLogs 之前先撤 staging");
    const nullStep = queue.indexOf("if (step === null)");
    assert.ok(nullStep >= 0 && blockAt(queue, nullStep).includes("this.dropStaging("), "plan 回 null 也撤");
    assert.equal(source.split("rt.staging.set(").length - 1, 1);
    assert.ok(mirror.get("startStaging")?.includes("rt.staging.set("));
    assert.equal(source.split("rt.staging.delete(").length - 1, 1);
    assert.ok(mirror.get("abortOne")?.includes("rt.staging.delete("));
    assert.deepEqual(callers("abortOne"), ["dropStaging", "stageStep", "upload"], "abortOne 只由 dropStaging、换代提交成功、离开 / 删掉的会话调");
    assert.ok(mirror.get("dropStaging")?.includes("rt.regenerate.add("), "撤掉没换完的 staging 要记着它还得换");
    const upload = mirror.get("upload") ?? "";
    for (const verdict of ["share", "leave", "gone", "keep"]) assert.ok(upload.includes(`"${verdict}"`), `upload 认得 ${verdict}`);
    assert.ok(/verdict === "keep"\) await this\.dropStaging\(rt, id\)/.test(upload), "判成 keep（不删、不传）的也撤掉它的 staging");
    assert.ok(/if \(now < at\) continue;/.test(mirror.get("dueAgain") ?? ""), "没到再试的时候不放回");
    assert.ok(upload.includes("this.dueAgain(rt.unreadableLogs") && (mirror.get("uploadFiles") ?? "").includes("this.dueAgain(rt.unreadableOutputs"), "日志与产出到点再试都经 dueAgain");
    assert.deepEqual(callers("retryLater"), ["logUnreadable", "uploadFiles"], "什么时候再试只在 retryLater 定");
    assert.deepEqual(callers("logUnreadable"), ["logUntrusted", "uploadQueue"], "日志读不出来只在 logUnreadable 记：plan 看出来的与产出前那一问看出来的同一处");
  });
});

describe("共享上传：不挡本机、没共享时零开销", () => {
  test("没有任何关联：钩子立刻返回——不建定时器、不读会话文件、不调助手", async () => {
    let timers = 0;
    let reads = 0;
    let calls = 0;
    const countingTimers: MirrorTimers = {
      set: (run, ms) => {
        timers += 1;
        return setTimeout(run, ms);
      },
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    const sessions = {
      list: () => h.store.list(),
      indexedMeta: (id: string) => h.store.indexedMeta(id),
      recordPath: (id: string) => {
        reads += 1;
        return h.store.recordPath(id);
      },
      metaPath: (id: string) => h.store.metaPath(id),
      readMeta: (id: string) => {
        reads += 1;
        return h.store.readMeta(id);
      },
    };
    for (const config of [null, { hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com" }] }]) {
      const path = join(h.rig.root, "config", config === null ? "absent.json" : "remote.json");
      if (config !== null) await writeFile(path, JSON.stringify(config));
      const idle = new MirrorService({
        configPath: path,
        sessions,
        hasLocalWorkspace: async () => true,
        clientVersion: "0",
        exec: async () => {
          calls += 1;
          return OFFLINE;
        },
        timers: countingTimers,
      });
      await idle.start();
      await h.store.ensureSession(meta(S1, WS_SHARED));
      for (let i = 0; i < 20; i += 1) {
        idle.onRecordAppended(S1);
        idle.onMetaWritten(S1);
        idle.onLogReplaced(S1);
        idle.onLogSeeded(S1);
        idle.onRemoved(S1);
        idle.onPhase(S1);
      }
      await sleep(50);
      await idle.stop();
    }
    assert.deepEqual({ timers, reads, calls }, { timers: 0, reads: 0, calls: 0 });
  });

  test("互联电脑连不上（ssh 卡住）：record() 照常很快返回，钩子不等网络", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await linkShared();
    const hanging = new MirrorService({
      configPath: h.configPath,
      sessions: h.store,
      hasLocalWorkspace: async () => true,
      clientVersion: "0",
      exec: () => new Promise(() => undefined), // 永远不回
      tuning: FAST,
    });
    await h.mirror.stop();
    try {
      await hanging.start();
      const started = Date.now();
      for (let i = 0; i < 20; i += 1) {
        await h.store.record(S1, userItem(`卡住时 ${String(i)}`));
        hanging.onRecordAppended(S1);
      }
      assert.ok(Date.now() - started < 1000, `record took ${String(Date.now() - started)}ms`);
    } finally {
      await hanging.stop();
    }
  });

  test("共享前置条件：没起名 → no-name；起过名但名册里没有（互联电脑上被清了）→ no-name；共享工作区不在 → unknown-workspace；重复共享 → already-linked", { skip: POSIX_ONLY }, async () => {
    await writeFile(h.configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com" }] }));
    const noName = await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    assert.equal(noName.ok ? "ok" : noName.failure, "no-name");
    await writeFile(h.configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: "cc".repeat(16), name: "Sam Lee" } }] }));
    const notInRoster = await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    assert.equal(notInRoster.ok ? "ok" : notInRoster.failure, "no-name");
    await writeFile(h.configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
    const unknown = await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: "ws-ffffffffffff" });
    assert.equal(unknown.ok ? "ok" : unknown.failure, "unknown-workspace");
    assert.deepEqual((await loadRemoteConfig(h.configPath))?.links, []);
    await linkShared();
    const again = await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    assert.equal(again.ok ? "ok" : again.failure, "already-linked");
  });

  test("目标共享工作区在互联电脑上被删了：状态 target-missing，不上传", { skip: POSIX_ONLY }, async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await writeFile(join(h.rig.home, ".orbita-shared", "workspaces.json"), JSON.stringify({ workspaces: [] }));
    await h.store.record(S1, userItem("二"));
    await waitFor(async () => h.views[0]?.state === "target-missing", 5000, "target-missing");
    assert.equal(await inSync(linkId, S1), false);
  });
});

describe("共享上传：超大的记录与被拒的推送不卡住别的", { skip: POSIX_ONLY }, () => {
  test("A 里有一条 17 MiB 的记录（超过助手 16 MiB 的 stdin 上限）：换成占位行；A 之后的记录与 B 照常追平，不反复重发", async () => {
    const A = S1;
    const B = S2;
    await h.store.ensureSession(meta(A, WS_SHARED));
    await h.store.ensureSession(meta(B, WS_SHARED));
    await h.store.record(A, userItem("之前"));
    const huge = userItem("巨".repeat(Math.ceil((17 * 1024 * 1024) / 3)));
    await h.store.record(A, huge);
    await h.store.record(A, userItem("之后"));
    await h.store.record(B, userItem("B 的一句"));
    const linkId = await linkShared();
    await waitFor(async () => (await inSync(linkId, A)) && (await inSync(linkId, B)), 20_000, "both in sync");
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    const copy = await cloud(linkId, A);
    assert.ok(copy !== null);
    const lines = copy.text.split("\n").slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 3);
    assert.deepEqual(lines[1], { id: huge.id, role: "user", timestamp: huge.timestamp, omitted: "too-large", omittedBytes: Buffer.byteLength(`${JSON.stringify(huge)}\n`) });
    assert.equal((lines[2]?.["content"] as { text: string }[])[0]?.text, "之后");
    assert.ok(copy.text.length < 4096, "云端没有那 17 MiB");
    const settled = h.pushes.length;
    await h.store.record(B, userItem("B 又一句"));
    await waitFor(() => inSync(linkId, B), 5000, "B keeps syncing");
    assert.ok(h.pushes.length - settled <= 2, `pushes after settling: ${String(h.pushes.length - settled)}`);
    assert.equal(h.views[0]?.rejectedSessions, 0);
  });

  test("助手确定性地拒了一条会话的推送（invalid）：逐条单推找出它、隔离，不按退避重发；同一关联的别的会话照传；立即同步再试", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S1, userItem("被拒的那条"));
    await h.store.record(S2, userItem("别的会话"));
    h.pushFailure = { code: "invalid", when: (ids) => ids.includes(S1) };
    const linkId = await linkShared();
    await waitFor(() => inSync(linkId, S2), 5000, "S2 uploaded");
    await waitFor(async () => h.views[0]?.state === "synced" && h.views[0].rejectedSessions === 1, 5000, "synced with one rejected");
    const withS1 = (): number => h.pushes.filter((ids) => ids.includes(S1)).length;
    assert.equal(withS1(), 2, "一次整批、一次单推");
    // 两边都在写：S2 照常追平，S1 不再推（退避只有 80 / 160 / 320 毫秒，按退避重发的话这期间会推好几次）
    for (let i = 0; i < 4; i += 1) {
      await h.store.record(S1, userItem(`S1 ${String(i)}`));
      await h.store.record(S2, userItem(`S2 ${String(i)}`));
      await sleep(150);
    }
    await waitFor(() => inSync(linkId, S2), 5000, "S2 keeps syncing");
    await sleep(600);
    assert.equal(withS1(), 2);
    assert.equal(await cloud(linkId, S1), null);
    assert.equal(h.views[0]?.state, "synced");
    // 助手好了（换了版本之类）：立即同步解除隔离
    h.pushFailure = null;
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(() => inSync(linkId, S1), 5000, "S1 uploaded after sync now");
    assert.equal(h.views[0]?.rejectedSessions, 0);
  });

  test("关联级的确定性报错（每一推都被拒，心跳也是）：failing，不隔离会话，按 10 分钟的慢重试而不是传输退避", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    h.pushFailure = { code: "internal", when: () => true };
    await linkShared();
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing");
    const tries = h.pushes.length;
    await sleep(1000); // 传输退避（80 / 160 / 320 毫秒）的话这期间会重试好几次
    assert.equal(h.pushes.length, tries);
    assert.equal(h.views[0]?.rejectedSessions, 0, "整个关联都坏了时不把会话记成被拒");
    assert.equal(h.views[0]?.failure?.reason, "helper");
    h.pushFailure = null;
    await h.store.record(S1, userItem("二"));
    await sleep(300);
    assert.equal(h.pushes.length, tries, "慢重试期间新记录也不提前叫醒");
    await h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced after sync now");
  });
});

describe("共享上传：删副本只认正面证据，作废的运行时不再动云端", { skip: POSIX_ONLY }, () => {
  const S = [S1, S2, S3];

  async function threeShared(): Promise<string> {
    for (const id of S) {
      await h.store.ensureSession(meta(id, WS_SHARED));
      await h.store.record(id, userItem(`会话 ${id.slice(0, 1)}`));
    }
    const linkId = await linkShared();
    for (const id of S) await settled(linkId, id);
    return linkId;
  }

  /** stop / dropComputer 之后：不再发起任何调用（已经在飞的那个可以落完）。基线是作废那一刻已发出的调用数 */
  async function assertNothingAfter(sentAtDispose: number): Promise<void> {
    await sleep(800);
    assert.deepEqual(h.sent.slice(sentAtDispose), [], "作废之后又发起了助手调用");
  }

  test("退出时对账还在路上（mirror-state 慢）：副本一条不少，不发 mirror-remove / mirror-push", async () => {
    const linkId = await threeShared();
    await h.mirror.stop();
    const probe = watchPresence(linkId, S);
    const before = h.sent.length;
    h.replyDelayMs = { "mirror-state": 600 };
    await h.restart();
    await waitFor(async () => h.inFlight > 0, 2000, "reconcile in flight");
    await sleep(100);
    const atStop = h.sent.length; // stop() 会等在飞的那一次落完：基线取在调 stop 之前
    await h.mirror.stop();
    await assertNothingAfter(atStop);
    assert.deepEqual(h.sent.slice(before).filter((cmd) => cmd.startsWith("mirror-")), ["mirror-state"]);
    assert.deepEqual(await cloudIds(linkId), [...S].sort());
    await assertAlwaysPresent(probe);
  });

  test("退出时换代的第一步（stage）还在路上：那一次落完，不再发 commit；旧的一代原样可读", async () => {
    const linkId = await threeShared();
    const probe = watchPresence(linkId, S);
    const before = await cloud(linkId, S1);
    h.pushReplyDelayMs = 500;
    await h.store.commitImportUpdate(S1, [userItem("新的一")], { recentQueries: [], stats: null, updatedAt: 9000 });
    await waitFor(async () => h.inFlight > 0 && h.sent.at(-1) === "mirror-push", 3000, "stage push in flight");
    const atStop = h.sent.length;
    await h.mirror.stop();
    await assertNothingAfter(atStop);
    assert.deepEqual(await cloudIds(linkId), [...S].sort());
    assert.deepEqual(await cloud(linkId, S1), before, "没提交的换代不影响读者");
    await assertAlwaysPresent(probe);
  });

  test("退出时正在删一条真迁出了的：只删它，别的不动、之后什么都不发", async () => {
    const linkId = await threeShared();
    const probe = watchPresence(linkId, [S2, S3]);
    h.replyDelayMs = { "mirror-remove": 500 };
    await h.store.record(S2, userItem("删完之后本该推的")); // 同一轮里删完还有推送：作废之后不该再发
    await h.store.relocate(S1, WS_PRIVATE, "/repo/private");
    await waitFor(async () => h.inFlight > 0 && h.sent.at(-1) === "mirror-remove", 3000, "remove in flight");
    const atStop = h.sent.length;
    await h.mirror.stop();
    await assertNothingAfter(atStop);
    assert.deepEqual(await cloudIds(linkId), [S2, S3].sort());
    await assertAlwaysPresent(probe);
  });

  test("对账在路上时移除互联电脑（dropComputer）：副本保持最后一次同步的样子，之后什么都不发", async () => {
    const linkId = await threeShared();
    const probe = watchPresence(linkId, S);
    // 立即同步 = 先对账；让对账慢，趁它在路上移除互联电脑（对账之后本该再推 S1 的新记录）
    h.replyDelayMs = { "mirror-state": 600 };
    await h.store.record(S1, userItem("对账之后本该推的"));
    const running = h.mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await waitFor(async () => h.inFlight > 0, 2000, "reconcile in flight");
    const atDrop = h.sent.length;
    await h.mirror.dropComputer(HOST);
    await running;
    await assertNothingAfter(atDrop);
    assert.deepEqual(await cloudIds(linkId), [...S].sort());
    await assertAlwaysPresent(probe);
  });

  test("会话不在内存索引里（索引还没建好）而云端有它：现读盘确认还共享着，不删；meta 读不出来但日志还在也不删", async () => {
    const linkId = await threeShared();
    await h.mirror.stop();
    const probe = watchPresence(linkId, S);
    // 本地 S3 的 meta 坏了（日志还在）：说不准，不删
    await writeFile(join(h.sessionsDir, `${S3}.meta.json`), "{not json", "utf8");
    const before = h.sent.length;
    await h.restart(FAST, {
      list: () => h.store.list(),
      indexedMeta: () => undefined, // 索引一条都没有
      recordPath: (id) => h.store.recordPath(id),
      metaPath: (id) => h.store.metaPath(id),
      readMeta: (id) => h.store.readMeta(id),
    });
    await waitFor(async () => h.views[0]?.state === "synced", 5000, "synced");
    await sleep(300);
    assert.ok(!h.sent.slice(before).includes("mirror-remove"), "不该删任何副本");
    assert.deepEqual(await cloudIds(linkId), [...S].sort());
    await assertAlwaysPresent(probe);
  });

  test("配置一时读不出来（读盘出错）：当作暂时的失败重试，不收摊、不删；读得出来了接着传", async () => {
    const linkId = await threeShared();
    const probe = watchPresence(linkId, S);
    const saved = await readFile(h.configPath, "utf8");
    await rm(h.configPath);
    await mkdir(h.configPath); // readFile 报 EISDIR：不是「文件不在」，是读不出来
    await h.store.record(S1, userItem("配置读不出来时写的"));
    await waitFor(async () => h.views[0]?.state === "failing", 5000, "failing while config unreadable");
    await rm(h.configPath, { recursive: true });
    await writeFile(h.configPath, saved, "utf8");
    await waitFor(() => inSync(linkId, S1), 5000, "caught up once config is readable");
    assert.deepEqual(await cloudIds(linkId), [...S].sort());
    await assertAlwaysPresent(probe);
  });

  test("正面证据照删：关着的时候删掉的会话（meta 与日志都不在了），下次启动对账时删掉它的副本", async () => {
    const linkId = await threeShared();
    await h.mirror.stop();
    await h.store.remove(S1);
    await h.restart();
    await waitFor(async () => (await cloudIds(linkId)).length === 2, 5000, "removed after restart");
    assert.deepEqual(await cloudIds(linkId), [S2, S3].sort());
  });

  test("停止共享时有一次在路上：照样删整个关联", async () => {
    const linkId = await threeShared();
    h.replyDelayMs = { "mirror-push": 400 };
    await h.store.record(S1, userItem("停止前写的"));
    await waitFor(async () => h.inFlight > 0, 3000, "push in flight");
    h.replyDelayMs = {};
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    assert.deepEqual(await readdir(join(h.rig.home, ".orbita-shared", "mirrors")), [".trash"]);
    assert.ok(!(await everythingOnCloud()).includes(linkId));
  });
});

describe("共享上传：单独共享一条会话（不经本机工作区）", { skip: POSIX_ONLY }, () => {
  const ONE_SECRET = "单独共享的那条-4c1a";

  async function linkOne(id: string): Promise<string> {
    const result = await h.mirror.link({ localWorkspaceId: sessionLinkKey(id), computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    assert.deepEqual(result, { ok: true });
    const link = (await loadRemoteConfig(h.configPath))?.links.find((entry) => entry.localWorkspaceId === sessionLinkKey(id));
    assert.ok(link !== undefined);
    return link.linkId;
  }

  async function cloudMetaOf(linkId: string, id: string): Promise<Record<string, unknown>> {
    const path = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${id}.meta.json`);
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  }

  test("「任务」下的一条：只传它自己的对话（图片不传、子任务不传、同在「任务」下的别的会话不传），之后接着写的随写随传", async () => {
    await h.store.ensureSession(meta(S1, null, { title: "要共享的" }));
    await h.store.record(S1, userItem(ONE_SECRET));
    await h.store.record(S1, imageItem());
    await h.store.ensureSession(meta(S2, null, { parentId: S1 }));
    await h.store.record(S2, userItem("子任务的内容"));
    await h.store.ensureSession(meta(S3, null));
    await h.store.record(S3, userItem("同在任务下的另一条"));
    await h.store.ensureSession(meta(S4, WS_PRIVATE));
    await h.store.record(S4, userItem(SECRET));
    const linkId = await linkOne(S1);
    await settled(linkId, S1);
    assert.deepEqual(await cloudIds(linkId), [S1]);
    const link = JSON.parse(await readFile(join(h.rig.home, ".orbita-shared", "mirrors", linkId, "link.json"), "utf8")) as Record<string, unknown>;
    assert.equal(link["cloudWorkspaceId"], CLOUD_WS);
    assert.equal(link["ownerId"], ME, "署我的名");
    const copy = await cloud(linkId, S1);
    assert.ok(copy !== null && copy.text.includes(ONE_SECRET));
    assert.ok(!copy.text.includes("UElYRUxTLXNlY3JldA=="), "图片数据不出本机");
    const everything = await everythingOnCloud();
    for (const secret of ["子任务的内容", "同在任务下的另一条", SECRET]) assert.ok(!everything.includes(secret), secret);
    await h.store.record(S1, userItem("接着说的-9e"));
    await settled(linkId, S1);
    assert.ok((await cloud(linkId, S1))?.text.includes("接着说的-9e"));
    assert.ok(!h.pushes.some((ids) => ids.some((id) => id !== S1)), "推送里从没有别的会话");
  });

  test("聊天、在没共享的工作区里的任务、留在本地过的任务都能单独共享；聊天的副本带聊天标记", async () => {
    await h.store.ensureSession(meta(S1, null, { kind: "chat" }));
    await h.store.record(S1, userItem("聊天"));
    await h.store.ensureSession(meta(S2, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S2, userItem("私有工作区里的任务"));
    const chatLink = await linkOne(S1);
    await settled(chatLink, S1);
    assert.equal((await cloudMetaOf(chatLink, S1))["kind"], "chat");
    const taskLink = await linkOne(S2);
    await waitFor(() => inSync(taskLink, S2), 5000, "task in an unshared workspace uploaded");
    assert.deepEqual(await cloudIds(taskLink), [S2]);
  });

  test("拒：子会话、没有的会话、随所在工作区共享着的会话；同一条不共享两次", async () => {
    await h.store.ensureSession(meta(S1, null));
    await h.store.ensureSession(meta(S2, null, { parentId: S1 }));
    await h.store.ensureSession(meta(S3, WS_SHARED));
    await linkShared();
    const one = (id: string) => h.mirror.link({ localWorkspaceId: sessionLinkKey(id), computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    const failureOf = async (id: string): Promise<string | null> => {
      const result = await one(id);
      return result.ok ? null : result.failure;
    };
    assert.equal(await failureOf(S2), "not-found");
    assert.equal(await failureOf(S4), "not-found");
    assert.equal(await failureOf(S3), "not-found");
    assert.deepEqual(await one(S1), { ok: true });
    assert.equal(await failureOf(S1), "already-linked");
    assert.equal((await loadRemoteConfig(h.configPath))?.links.length, 2);
  });

  test("停止共享：副本删掉；连不上时先记着（重启也记得），连上就删", async () => {
    await h.store.ensureSession(meta(S1, null));
    await h.store.record(S1, userItem(ONE_SECRET));
    const linkId = await linkOne(S1);
    await settled(linkId, S1);
    h.offline = true;
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: sessionLinkKey(S1) }), { ok: true, deleted: false });
    assert.equal(h.views[0]?.state, "pending-unlink");
    await h.store.record(S1, userItem("停了之后写的"));
    await h.restart();
    h.offline = false;
    await waitFor(async () => (await readdir(join(h.rig.home, ".orbita-shared", "mirrors"))).every((name) => name === ".trash"), 5000, "deleted once reachable");
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 5000, "local link dropped");
    assert.ok(!(await everythingOnCloud()).includes(ONE_SECRET));
  });

  test("归档：副本留着、带归档标记（队友照样读得到）；删除：整个关联删掉，副本不剩", async () => {
    await h.store.ensureSession(meta(S1, null));
    await h.store.record(S1, userItem(ONE_SECRET));
    const linkId = await linkOne(S1);
    await settled(linkId, S1);
    await h.store.setArchived(S1, true);
    await waitFor(async () => (await cloudMetaOf(linkId, S1))["archived"] === true, 5000, "archived mark");
    assert.ok(await inSync(linkId, S1));
    await h.store.remove(S1);
    await waitFor(async () => (await readdir(join(h.rig.home, ".orbita-shared", "mirrors"))).every((name) => name === ".trash"), 5000, "link removed with the session");
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 5000, "local link dropped");
    assert.ok(!(await everythingOnCloud()).includes(ONE_SECRET));
  });

  test("删除的钩子来了、盘上那条会话其实还在：不停止共享，副本照旧", async () => {
    await h.store.ensureSession(meta(S1, null));
    await h.store.record(S1, userItem(ONE_SECRET));
    const linkId = await linkOne(S1);
    await settled(linkId, S1);
    h.mirror.onRemoved(S1);
    await sleep(400);
    assert.equal((await loadRemoteConfig(h.configPath))?.links.length, 1);
    assert.ok(await inSync(linkId, S1));
    assert.ok(!h.sent.includes("mirror-unlink"));
  });

  const OTHER_CLOUD_WS = "ws-0123456789ac";

  /** 工作区共享到 cloudWorkspaceId；缺省是同一台上的另一个共享工作区（与单独共享的那条去处不同） */
  async function linkWorkspace(cloudWorkspaceId = OTHER_CLOUD_WS): Promise<string> {
    await writeFile(
      join(h.rig.home, ".orbita-shared", "workspaces.json"),
      JSON.stringify({
        workspaces: [
          { id: CLOUD_WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 },
          { id: OTHER_CLOUD_WS, dir: "/srv/other", name: "other", createdBy: { id: ME }, createdAt: 1 },
        ],
      }),
    );
    assert.deepEqual(await h.mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId }), { ok: true });
    const link = (await loadRemoteConfig(h.configPath))?.links.find((entry) => entry.localWorkspaceId === WS_SHARED);
    assert.ok(link !== undefined);
    return link.linkId;
  }

  const allSynced = async (): Promise<boolean> => h.inFlight === 0 && h.views.length > 0 && h.views.every((view) => view.state === "synced");

  test("先单独共享、再共享它所在的工作区：工作区的关联里也有它一份；两份各自随写随传", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED, { title: "先单独共享的" }));
    await h.store.record(S1, userItem(ONE_SECRET));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("同一工作区的另一条"));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace();
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S1)) && (await inSync(workspace, S2)), 5000, "workspace link has both sessions");
    assert.deepEqual(await cloudIds(workspace), [S1, S2]);
    assert.deepEqual(await cloudIds(single), [S1]);
    assert.equal((await cloudMetaOf(workspace, S1))["referred"], undefined, "工作区里的那份是工作区的会话，不是经引用的");
    await h.store.record(S1, userItem("两边都要有-5d"));
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S1)) && (await inSync(single, S1)), 5000, "both copies follow");
    assert.ok((await cloud(single, S1))?.text.includes("两边都要有-5d"));
    assert.ok((await cloud(workspace, S1))?.text.includes("两边都要有-5d"));
    const sentBefore = h.sent.length;
    await h.restart();
    await waitFor(async () => h.views.length === 2 && (await allSynced()), 5000, "both links synced after restart");
    assert.ok(!h.sent.slice(sentBefore).includes("mirror-remove"), "重启对账不删任何一份");
    assert.deepEqual(await cloudIds(workspace), [S1, S2]);
    assert.deepEqual(await cloudIds(single), [S1]);
  });

  test("两边都共享着的引用者：它开给同伴的会话两条关联里都有", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("引用者"));
    await h.store.ensureSession(meta(S3, WS_PRIVATE));
    await h.store.record(S3, userItem("被引用的-6f"));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace();
    assert.deepEqual(await h.mirror.openOnSend(S1, [S3]), [S3]);
    await waitFor(async () => (await allSynced()) && (await inSync(single, S3)) && (await inSync(workspace, S3)), 5000, "referred copy on both links");
    assert.equal((await cloudMetaOf(single, S3))["referred"], true);
    assert.equal((await cloudMetaOf(workspace, S3))["referred"], true);
  });

  test("两边都共享着的引用者、两条通往同一处：它开给同伴的会话只随单独那条传一份，界面的 referredByLink 说的也是那一处", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("引用者"));
    await h.store.ensureSession(meta(S3, WS_PRIVATE));
    await h.store.record(S3, userItem("被引用的-7d"));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace(CLOUD_WS);
    assert.deepEqual(await h.mirror.openOnSend(S1, [S3]), [S3]);
    await waitFor(async () => (await allSynced()) && (await inSync(single, S3)), 5000, "referred copy on the single link");
    await sleep(200);
    assert.deepEqual(await cloudIds(workspace), [], "工作区那条一份都没有");
    assert.ok(!h.requests.some((request) => request.includes('"cmd":"mirror-push"') && request.includes(workspace) && request.includes(`"sessionId":"${S3}"`)));
    const links = ((await loadRemoteConfig(h.configPath))?.links ?? []).map((link) => ({ ...link }));
    const where = [...referredByLink(await h.store.list(), links)].filter(([, ids]) => ids.has(S3)).map(([key]) => key);
    assert.deepEqual(where, [sessionLinkKey(S1)]);
  });

  test("两份各自停：停单独共享只删那一份，工作区里的照旧", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem(ONE_SECRET));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace();
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S1)), 5000, "workspace copy");
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: sessionLinkKey(S1) }), { ok: true, deleted: true });
    assert.deepEqual(await cloudIds(single), []);
    await h.store.record(S1, userItem("停了单独共享之后写的-3b"));
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S1)), 5000, "workspace copy keeps following");
    assert.ok((await cloud(workspace, S1))?.text.includes("停了单独共享之后写的-3b"));
    assert.deepEqual(
      (await loadRemoteConfig(h.configPath))?.links.map((link) => link.localWorkspaceId),
      [WS_SHARED],
    );
  });

  test("两份各自停（另一边）：停工作区共享只删工作区那份，单独共享的照旧", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem(ONE_SECRET));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace();
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S1)), 5000, "workspace copy");
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    assert.deepEqual(await cloudIds(workspace), []);
    await h.store.record(S1, userItem("停了工作区共享之后写的-8c"));
    await waitFor(async () => (await allSynced()) && (await inSync(single, S1)), 5000, "single copy keeps following");
    assert.ok((await cloud(single, S1))?.text.includes("停了工作区共享之后写的-8c"));
    assert.deepEqual((await loadRemoteConfig(h.configPath))?.links.map((link) => link.localWorkspaceId), [sessionLinkKey(S1)]);
  });

  test("两条通往同一个共享工作区：那里只有一份（单独共享的那份），工作区的关联不再传一份；重启也一样", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem(ONE_SECRET));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("同一工作区的另一条"));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace(CLOUD_WS);
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S2)), 5000, "workspace link has the other session");
    await h.store.record(S1, userItem("只在一份里-2e"));
    await waitFor(async () => (await allSynced()) && (await inSync(single, S1)), 5000, "single copy follows");
    assert.deepEqual(await cloudIds(workspace), [S2]);
    assert.deepEqual(await cloudIds(single), [S1]);
    assert.ok(!h.requests.some((request) => request.includes('"cmd":"mirror-push"') && request.includes(workspace) && request.includes(`"sessionId":"${S1}"`)), "S1 从没随工作区的关联推过");
    const links = ((await loadRemoteConfig(h.configPath))?.links ?? []).map((link) => ({ localWorkspaceId: link.localWorkspaceId, linkId: link.linkId, computerId: link.computerId, cloudWorkspaceId: link.cloudWorkspaceId, pendingUnlink: link.pendingUnlink }));
    const target = (await h.store.list()).find((entry) => entry.id === S1);
    assert.ok(target !== undefined && links.length === 2);
    const metas = await h.store.list();
    assert.equal(referenceVerdict({ target, computerId: HOST, links, metas }), "already", "引用判定照旧：它就在那台上");
    assert.equal(linkedReferenceVerdict({ target, computerId: HOST, links, metas }), "already");
    assert.equal(referenceVerdict({ target, computerId: "cloud-2", links, metas }), "elsewhere");
    await (await h.mirror.planOpenOnLinked({ computerId: HOST, referrer: `${HOST}/99999999-9999-4999-8999-999999999999`, id: S1, open: true }))?.commit();
    assert.equal((await h.store.list()).find((entry) => entry.id === S1)?.openedOnLinks, undefined, "它自己就在那台上：不经引用再开一份");
    await h.restart();
    await waitFor(async () => h.views.length === 2 && (await allSynced()), 5000, "both links synced after restart");
    assert.deepEqual(await cloudIds(workspace), [S2]);
    assert.deepEqual(await cloudIds(single), [S1]);
  });

  test("同一个去处、停单独共享：工作区的关联接着放一份，它在那里照样看得到", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem(ONE_SECRET));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace(CLOUD_WS);
    await waitFor(async () => allSynced(), 5000, "both synced");
    assert.deepEqual(await cloudIds(workspace), []);
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: sessionLinkKey(S1) }), { ok: true, deleted: true });
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S1)), 5000, "workspace link takes over");
    assert.deepEqual(await cloudIds(single), []);
    assert.deepEqual(await cloudIds(workspace), [S1]);
    await h.store.record(S1, userItem("接手之后写的-4d"));
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S1)), 5000, "keeps following");
  });

  test("同一个去处、停工作区共享：单独共享的那份照旧", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem(ONE_SECRET));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("同一工作区的另一条"));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace(CLOUD_WS);
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S2)), 5000, "workspace link synced");
    assert.deepEqual(await h.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    assert.deepEqual(await cloudIds(workspace), []);
    await h.store.record(S1, userItem("停了工作区之后写的-7a"));
    await waitFor(async () => (await allSynced()) && (await inSync(single, S1)), 5000, "single copy keeps following");
    assert.deepEqual(await cloudIds(single), [S1]);
  });

  test("两边都共享着、它被留在本地：两份都删，什么都不传；改回来两份都回来", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem(ONE_SECRET));
    const single = await linkOne(S1);
    await settled(single, S1);
    const workspace = await linkWorkspace();
    await waitFor(async () => (await allSynced()) && (await inSync(workspace, S1)), 5000, "workspace copy");
    await h.store.setKeepLocal(S1, true);
    await waitFor(async () => (await allSynced()) && (await cloudIds(single)).length === 0 && (await cloudIds(workspace)).length === 0, 5000, "both copies removed");
    const pushesBefore = h.pushes.length;
    await h.store.record(S1, userItem("留在本地之后写的-1a"));
    await sleep(300);
    assert.ok(!h.pushes.slice(pushesBefore).some((ids) => ids.includes(S1)), "留在本地的一个字节都不传");
    assert.ok(!(await everythingOnCloud()).includes("留在本地之后写的-1a"));
    await h.store.setKeepLocal(S1, false);
    await waitFor(async () => (await allSynced()) && (await inSync(single, S1)) && (await inSync(workspace, S1)), 5000, "both copies back");
  });

  test("单独共享一条留在本地的：共享就是特意打开，改回不留在本地、传上去", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const single = await linkOne(S1);
    await settled(single, S1);
    assert.equal((await h.store.list()).find((entry) => entry.id === S1)?.keepLocal, undefined);
  });

  async function linksOnCloud(): Promise<string[]> {
    const names = await readdir(join(h.rig.home, ".orbita-shared", "mirrors")).catch(() => []);
    return names.filter((name) => !name.startsWith("."));
  }

  test("单独共享一条留在本地的、改不回不留在本地（写 meta 失败）：拒，不记关联、互联电脑上也不留关联、什么都不传、仍留在本地", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const original = h.store.setKeepLocal.bind(h.store);
    h.store.setKeepLocal = () => Promise.reject(new Error("EACCES: permission denied"));
    try {
      const result = await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS });
      assert.equal(result.ok, false);
      await waitFor(async () => ((await loadRemoteConfig(h.configPath))?.links ?? []).length === 0 && h.views.length === 0, 5000, "abandoned link removed");
      assert.deepEqual(await linksOnCloud(), [], "互联电脑上 mirror-link 建的那个关联删掉了");
      assert.ok(!h.sent.includes("mirror-push"), "一个字节都不传");
      assert.ok(!(await everythingOnCloud()).includes(ONE_SECRET));
      assert.equal((await h.store.list()).find((entry) => entry.id === S1)?.keepLocal, true);
    } finally {
      h.store.setKeepLocal = original;
    }
  });

  test("改不回不留在本地、这时又连不上：关联记成停止共享（不传、不算共享着），连上了删掉互联电脑上那个", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const original = h.store.setKeepLocal.bind(h.store);
    h.store.setKeepLocal = () => {
      h.offline = true;
      return Promise.reject(new Error("EACCES: permission denied"));
    };
    try {
      const result = await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS });
      assert.equal(result.ok, false);
      const recorded = (await loadRemoteConfig(h.configPath))?.links ?? [];
      assert.deepEqual(recorded.map((link) => [link.localWorkspaceId, link.pendingUnlink]), [[sessionLinkKey(S1), true]], "删的意图记在 remote.json 里");
      assert.deepEqual(await linksOnCloud(), [recorded[0]?.linkId]);
      assert.deepEqual(h.views.map((view) => view.state), ["pending-unlink"]);
      await sleep(200);
      assert.ok(!h.sent.includes("mirror-push"), "一个字节都不传");
      h.offline = false;
      await waitFor(async () => (await linksOnCloud()).length === 0 && ((await loadRemoteConfig(h.configPath))?.links ?? []).length === 0, 5000, "removed once back online");
      assert.ok(!(await everythingOnCloud()).includes(ONE_SECRET));
      assert.equal((await h.store.list()).find((entry) => entry.id === S1)?.keepLocal, true);
    } finally {
      h.store.setKeepLocal = original;
      h.offline = false;
    }
  });

  test("改不回不留在本地、这时 remote.json 也记不下停止共享（坏了）：意图记在旁边；修好之后重启不接上、照删，再重启也一样", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const original = h.store.setKeepLocal.bind(h.store);
    let recorded = "";
    h.store.setKeepLocal = async () => {
      recorded = await readFile(h.configPath, "utf8");
      await writeFile(h.configPath, "{坏了");
      throw new Error("EACCES: permission denied");
    };
    try {
      const result = await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS });
      assert.equal(result.ok, false);
      assert.ok(recorded.includes(sessionLinkKey(S1)), "关联记进过 remote.json（照常共享的那一条）");
      assert.deepEqual(await linksOnCloud(), [], "互联电脑上刚建的那个当场删了");
      const intents = JSON.parse(await readFile(join(dirname(h.configPath), "remote-unlinks.json"), "utf8")) as { items: { localWorkspaceId: string }[] };
      assert.deepEqual(intents.items.map((item) => item.localWorkspaceId), [sessionLinkKey(S1)], "停止共享的意图记在 remote-unlinks.json");
      h.store.setKeepLocal = original;
      await writeFile(h.configPath, recorded);
      for (const round of ["修好之后第一次启动", "再启动一次"]) {
        const statesBefore = h.states.length;
        await h.restart();
        await waitFor(async () => ((await loadRemoteConfig(h.configPath))?.links ?? []).length === 0 && h.views.length === 0, 5000, `${round}：关联删掉`);
        assert.ok(!h.states.slice(statesBefore).includes("synced"), `${round}：一刻也没显示照常共享`);
        assert.deepEqual(await linksOnCloud(), [], `${round}：互联电脑上没有被重建`);
      }
      assert.ok(!h.sent.includes("mirror-push"), "一个字节都不传");
      assert.ok(!(await everythingOnCloud()).includes(ONE_SECRET));
      assert.equal((await h.store.list()).find((entry) => entry.id === S1)?.keepLocal, true);
    } finally {
      h.store.setKeepLocal = original;
    }
  });

  test("改不回不留在本地、remote.json 也记不下停止共享：修好之后不重启、不关开互联，排着的那次重试就把它记成停止共享并删掉", async () => {
    const RETRY_MS = 7_777;
    const held: { run: () => void; cleared: boolean }[] = [];
    const timers: MirrorTimers = {
      set: (run, ms) => {
        if (ms !== RETRY_MS) return setTimeout(run, ms);
        const timer = { run, cleared: false };
        held.push(timer);
        return timer;
      },
      clear: (handle) => {
        if (held.includes(handle as (typeof held)[number])) (handle as (typeof held)[number]).cleared = true;
        else clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    };
    await h.restart({ ...FAST, backoffMs: [80, 160, RETRY_MS] }, undefined, { timers });
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const original = h.store.setKeepLocal.bind(h.store);
    let recorded = "";
    h.store.setKeepLocal = async () => {
      recorded = await readFile(h.configPath, "utf8");
      await writeFile(h.configPath, "{坏了");
      throw new Error("EACCES: permission denied");
    };
    try {
      assert.equal((await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS })).ok, false);
      h.store.setKeepLocal = original;
      const pending = held.filter((timer) => !timer.cleared);
      assert.equal(pending.length, 1, "排了一次重试");
      await writeFile(h.configPath, recorded);
      assert.deepEqual(h.views, [], "修好之后、重试之前什么都没接上");
      const statesBefore = h.states.length;
      pending[0]?.run();
      await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0 && h.views.length === 0, 5000, "the retry withdrew the link");
      assert.ok(!h.states.slice(statesBefore).includes("synced"), "一刻也没显示照常共享");
      assert.ok(h.states.slice(statesBefore).includes("pending-unlink"), "重试接上的就是停止共享中的那条");
      assert.deepEqual(await linksOnCloud(), []);
      assert.ok(!h.sent.includes("mirror-push"), "一个字节都不传");
      await assert.rejects(readFile(join(dirname(h.configPath), "remote-unlinks.json"), "utf8"), "补记完了，意图清掉");
    } finally {
      h.store.setKeepLocal = original;
    }
  });

  test("改不回不留在本地、remote.json 坏了、又连不上（刚建的空关联没删掉）：意图连同整条关联与电脑名记在旁边、不出一行；修回一份不含它的 remote.json、连上 → 不重启，补回去删掉", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const original = h.store.setKeepLocal.bind(h.store);
    const before = await readFile(h.configPath, "utf8");
    h.store.setKeepLocal = async () => {
      await writeFile(h.configPath, "{坏了");
      h.offline = true;
      throw new Error("EACCES: permission denied");
    };
    const warned = mock.method(console, "warn", () => undefined);
    try {
      assert.equal((await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS })).ok, false);
      h.store.setKeepLocal = original;
      const left = await linksOnCloud();
      assert.equal(left.length, 1, "连不上：互联电脑上刚建的那个还在");
      const intents = JSON.parse(await readFile(join(dirname(h.configPath), "remote-unlinks.json"), "utf8")) as { links?: { computerName?: string; abandoned?: boolean; link: { linkId: string; localWorkspaceId: string } }[] };
      assert.deepEqual(intents.links?.map((lost) => [lost.link.linkId, lost.link.localWorkspaceId, lost.computerName, lost.abandoned]), [[left[0], sessionLinkKey(S1), "Lab box", true]], "整条关联连同电脑名记下了");
      await sleep(400);
      assert.deepEqual(h.views, [], "界面已经说了没共享：坏着的期间不出一行");
      await writeFile(h.configPath, before);
      h.offline = false;
      await waitFor(async () => (await linksOnCloud()).length === 0, 8000, "the recorded link is put back and deleted");
      await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0 && h.views.length === 0, 8000, "nothing left locally");
      await waitFor(async () => !(await pathThere(join(dirname(h.configPath), "remote-unlinks.json"))), 8000, "intent dropped");
      assert.ok(!h.sent.includes("mirror-push"), "一个字节都不传");
    } finally {
      h.store.setKeepLocal = original;
      h.offline = false;
      warned.mock.restore();
    }
  });

  test("改不回不留在本地、remote.json 也记不下停止共享：重试到时 remote.json 还坏着 → 什么都不接、不传，同一处再排一次；修好之后那一次把它记成停止共享并删掉", async () => {
    const RETRY_MS = 7_777;
    const held: { run: () => void; cleared: boolean; fired: boolean }[] = [];
    const timers: MirrorTimers = {
      set: (run, ms) => {
        if (ms !== RETRY_MS) return setTimeout(run, ms);
        const timer = { run, cleared: false, fired: false };
        held.push(timer);
        return timer;
      },
      clear: (handle) => {
        if (held.includes(handle as (typeof held)[number])) (handle as (typeof held)[number]).cleared = true;
        else clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    };
    const waiting = () => held.filter((timer) => !timer.cleared && !timer.fired);
    const fire = (timer: (typeof held)[number] | undefined) => {
      assert.ok(timer !== undefined);
      timer.fired = true;
      timer.run();
    };
    const intentsPath = join(dirname(h.configPath), "remote-unlinks.json");
    await h.restart({ ...FAST, backoffMs: [80, 160, RETRY_MS] }, undefined, { timers });
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const original = h.store.setKeepLocal.bind(h.store);
    let recorded = "";
    h.store.setKeepLocal = async () => {
      recorded = await readFile(h.configPath, "utf8");
      await writeFile(h.configPath, "{坏了");
      throw new Error("EACCES: permission denied");
    };
    try {
      assert.equal((await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS })).ok, false);
      h.store.setKeepLocal = original;
      assert.equal(waiting().length, 1, "排了一次重试");
      const statesBefore = h.states.length;
      fire(waiting()[0]);
      await waitFor(async () => waiting().length === 1, 5000, "the retry rescheduled itself");
      assert.equal(held.length, 2, "同一处只再排一次");
      assert.deepEqual(h.views, [], "还坏着：什么都没接上");
      assert.ok(!h.states.slice(statesBefore).includes("synced"));
      assert.ok(!h.sent.includes("mirror-push"));
      assert.equal(await readFile(h.configPath, "utf8"), "{坏了", "坏着的 remote.json 一个字节没动");
      const intents = JSON.parse(await readFile(intentsPath, "utf8")) as { items: { localWorkspaceId: string }[] };
      assert.deepEqual(intents.items.map((item) => item.localWorkspaceId), [sessionLinkKey(S1)], "意图还留着");
      await writeFile(h.configPath, recorded);
      fire(waiting()[0]);
      await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0 && h.views.length === 0, 5000, "the second retry withdrew the link");
      assert.ok(!h.states.slice(statesBefore).includes("synced"), "一刻也没显示照常共享");
      assert.ok(h.states.slice(statesBefore).includes("pending-unlink"));
      assert.deepEqual(await linksOnCloud(), []);
      assert.ok(!h.sent.includes("mirror-push"), "一个字节都不传");
      await assert.rejects(readFile(intentsPath, "utf8"), "补记完了，意图清掉");
      assert.equal(waiting().length, 0, "不再排重试");
    } finally {
      h.store.setKeepLocal = original;
    }
  });

  test("三处都记不下（meta、remote.json、remote-unlinks.json 都写不进）：重启之后那条关联暂停、说本机的记录读不出来，不显示照常共享、什么都不传", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const original = h.store.setKeepLocal.bind(h.store);
    const intentsPath = join(dirname(h.configPath), "remote-unlinks.json");
    let recorded = "";
    h.store.setKeepLocal = async () => {
      recorded = await readFile(h.configPath, "utf8");
      await writeFile(h.configPath, "{坏了");
      await mkdir(intentsPath, { recursive: true });
      throw new Error("EACCES: permission denied");
    };
    try {
      assert.equal((await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS })).ok, false);
      h.store.setKeepLocal = original;
      await writeFile(h.configPath, recorded);
      const statesBefore = h.states.length;
      await h.restart();
      await waitFor(async () => h.views.some((view) => view.failure?.reason === "local" && view.failure.cause === "intents-unreadable"), 5000, "paused, says why");
      await sleep(200);
      assert.ok(!h.states.slice(statesBefore).includes("synced"));
      assert.ok(!h.sent.includes("mirror-push"), "一个字节都不传");
      assert.equal((await h.store.list()).find((entry) => entry.id === S1)?.keepLocal, true);
    } finally {
      h.store.setKeepLocal = original;
      await rm(intentsPath, { recursive: true, force: true });
    }
  });

  test("mirror-link 回的形状不对：拒，当场撤回互联电脑上建的那个、本机不记、不算共享着；再共享一次照常成", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    h.rewriteReply["mirror-link"] = (stdout) => stdout.replace('"link"', '"linkk"');
    const first = await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    delete h.rewriteReply["mirror-link"];
    assert.equal(first.ok, false);
    assert.deepEqual(h.sent.filter((cmd) => cmd === "mirror-link" || cmd === "mirror-unlink"), ["mirror-link", "mirror-unlink"], "撤回当场发出");
    assert.deepEqual(await linksOnCloud(), [], "互联电脑上不留关联");
    assert.deepEqual((await loadRemoteConfig(h.configPath))?.links ?? [], []);
    assert.deepEqual(h.views, []);
    assert.equal((await h.store.list()).find((entry) => entry.id === S1)?.keepLocal, true);
    const linkId = await linkOne(S1);
    await settled(linkId, S1);
    assert.deepEqual(await linksOnCloud(), [linkId]);
    assert.deepEqual((h.views as CloudLinkView[]).map((view) => [view.localWorkspaceId, view.state]), [[sessionLinkKey(S1), "synced"]]);
  });

  test("单独共享时本机记不下关联（remote.json 坏了）：拒，互联电脑上刚建的空关联删掉，仍留在本地", async () => {
    await h.store.ensureSession(meta(S1, WS_PRIVATE, { keepLocal: true }));
    await h.store.record(S1, userItem(ONE_SECRET));
    const good = await readFile(h.configPath, "utf8");
    const reply = held("mirror-link");
    const pending = h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS });
    await waitFor(async () => h.sent.includes("mirror-link"), 5000, "mirror-link sent");
    delete h.holdReply["mirror-link"];
    await writeFile(h.configPath, "{坏了");
    reply();
    try {
      const result = await pending;
      assert.equal(result.ok, false);
      assert.deepEqual(await linksOnCloud(), [], "互联电脑上不留关联");
      assert.equal((await h.store.list()).find((entry) => entry.id === S1)?.keepLocal, true, "留在本地没动");
      assert.deepEqual(h.views, []);
      assert.ok(!h.sent.includes("mirror-push"));
    } finally {
      await writeFile(h.configPath, good);
    }
  });

  test("反过来：先共享工作区、再把其中一条单独共享（哪台都一样）→ 拒，工作区里那份照旧", async () => {
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem(ONE_SECRET));
    await writeFile(
      h.configPath,
      JSON.stringify({
        hosts: [
          { id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } },
          { id: "cloud-2", name: "Other box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } },
        ],
      }),
    );
    const workspace = await linkWorkspace();
    await settled(workspace, S1);
    const result = await h.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: "cloud-2", cloudWorkspaceId: CLOUD_WS });
    assert.equal(result.ok, false);
    assert.deepEqual((await loadRemoteConfig(h.configPath))?.links.map((link) => link.localWorkspaceId), [WS_SHARED]);
    await h.store.record(S1, userItem("被拒之后接着写的"));
    await settled(workspace, S1);
  });

  test("删除时连不上：等连上再删（同停止共享）", async () => {
    await h.store.ensureSession(meta(S1, null));
    await h.store.record(S1, userItem(ONE_SECRET));
    const linkId = await linkOne(S1);
    await settled(linkId, S1);
    h.offline = true;
    await h.store.remove(S1);
    await waitFor(async () => h.views[0]?.state === "pending-unlink", 5000, "pending unlink while offline");
    h.offline = false;
    await waitFor(async () => (await loadRemoteConfig(h.configPath))?.links.length === 0, 8000, "removed once reachable");
    assert.ok(!(await everythingOnCloud()).includes(ONE_SECRET));
  });
});

describe("停止共享写不进 remote.json 时只有一条退路", () => {
  test("mirror.ts 里每一处把关联记成停止共享的，记不下都记进 remote-unlinks.json（补记意图的那一处除外）", async () => {
    const text = (await readFile(new URL("./mirror.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
    const methods = text.split(/\n  (?=(?:private )?(?:async )?\w+\([^)]*\)[^{\n]*\{\n)/);
    // 写 remote.json 的两条路：整份改（mutateRemoteConfig）与只改一条关联（updateRemoteLink / updateRemoteLinkWhere）
    const marking = methods.filter((body) => /(?:mutateRemoteConfig|updateRemoteLink(?:Where)?)\([\s\S]*?pendingUnlink: true/.test(body));
    const names = marking.map((body) => /^(?:private )?(?:async )?(\w+)\(/.exec(body)?.[1]);
    assert.deepEqual(names.sort(), ["abandonLink", "applyUnlinkIntents", "markUnlink", "unlinkWithoutRuntime"].sort(), "新的一处把关联记成停止共享：记不下时要记进 remote-unlinks.json，并写进这张清单");
    for (const body of marking) {
      const name = /^(?:private )?(?:async )?(\w+)\(/.exec(body)?.[1];
      if (name !== "applyUnlinkIntents") assert.match(body, /catch \([\s\S]*recordUnlinkIntent\(/, `${name} 记不下 remote.json 时没记进 remote-unlinks.json`);
    }
  });
});

describe("共享上传：删了的会话那边删不成", { skip: POSIX_ONLY || NO_PERMISSION_BITS }, () => {
  test("互联电脑上 sessions/ 写不了（记号写不下、meta 也删不掉）：关联报错（点名先写不下的记号）、副本照旧在、隔一会儿再删；修好后删掉、回到已同步", async () => {
    await h.restart({ ...FAST, slowRetryMs: 300 });
    await h.store.ensureSession(meta(S1, WS_SHARED));
    await h.store.record(S1, userItem("一"));
    await h.store.ensureSession(meta(S2, WS_SHARED));
    await h.store.record(S2, userItem("二"));
    const linkId = await linkShared();
    await settled(linkId, S1);
    await settled(linkId, S2);
    const sessions = join(h.rig.home, ".orbita-shared", "mirrors", linkId, "sessions");
    const since = h.sent.length;
    await chmod(sessions, 0o500);
    try {
      await h.store.remove(S2);
      await waitFor(async () => h.sent.slice(since).filter((cmd) => cmd === "mirror-remove").length >= 2 && h.views[0]?.state === "failing", 5000, "remove tried twice and still failing");
      const failure = h.views[0]?.failure;
      assert.equal(failure?.reason, "helper", JSON.stringify(failure));
      assert.match(failure?.reason === "helper" ? failure.detail : "", new RegExp(`mirrors/${linkId}/sessions/${S2}\\.gone: Permission denied; the copy is not removed yet`));
      assert.deepEqual(await cloudIds(linkId), [S1, S2], "the copy is still there, and the view does not say it is gone");
    } finally {
      await chmod(sessions, 0o700);
    }
    await waitFor(async () => (await cloudIds(linkId)).length === 1 && h.views[0]?.state === "synced", 5000, "removed once it can be");
    assert.deepEqual(await cloudIds(linkId), [S1]);
  });
});
