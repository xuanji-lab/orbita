/**
 * 发出去了、回话丢了的交接：生产的看守（按它自己的节拍排定时器）+ 生产的交接服务 + 真的对话区服务 + 真的助手。
 * 互联电脑由测试进程在临时 home 下扮演，ssh 换成本机 sh；本机的钟与看守的定时器是假的，助手那边的钟是真的，
 * 「那边已经过了多久」靠把账本里的 t 往前改来摆。
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { access, appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelEvent } from "../../shared/agent-ipc.ts";
import type { HandoffView } from "../../shared/handoff.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { ChannelStore } from "../channel/store.ts";
import { RemoteChatService } from "../remote/chat-service.ts";
import type { RemoteConfig } from "../remote/config.ts";
import { NO_NOTES } from "../remote/notes.ts";
import type { SshExecRequest, SshExecResult } from "../remote/ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, holdLedgerLock, makeTestRig, nameOnRig, sleep, testPersonId, waitFor, type TestRig } from "../remote/test-rig.ts";
import { addRemoteWorkspace } from "../remote/workspaces.ts";
import { realHandoffCloud } from "./cloud.ts";
import { HANDOFF_CHECK_MS, HandoffService } from "./service.ts";
import { HandoffStore } from "./store.ts";
import { HandoffWatcher } from "./watcher.ts";

const ME_ID = testPersonId("a");
const HOST = "团队电脑";
const PARENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const USABLE: CloudProbe = {
  reachable: true,
  me: null,
  people: [],
  home: "/home/team",
  claudePath: "/home/team/.local/bin/claude",
  python3: true,
  os: "linux",
  loginDirs: [{ dir: "/home/team/.claude", state: "usable", expiresAt: null }],
  loginDir: { dir: "/home/team/.claude", state: "usable", expiresAt: null },
};

function parentMeta(): SessionMeta {
  return {
    id: PARENT,
    title: "论文复现",
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    workspaceId: null,
    providerId: "p",
    modelId: "m",
    thinkingLevel: "off",
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

/** start 这一次怎么回：照常 / 那边起了、回话在路上丢了 / 根本没送到 */
type StartReply = "normal" | "lost" | "never-sent";

const TRANSPORT_LOST: SshExecResult = { code: 255, stdout: "", stderr: "Connection reset by peer", timedOut: false, spawnError: null };

interface Bench {
  rig: TestRig;
  local: string;
  service: HandoffService;
  watcher: HandoffWatcher;
  events: ChannelEvent[];
  config: { current: RemoteConfig };
  configReadable: { current: boolean };
  startReply: { current: StartReply };
  /** 老助手：没有 turn-starts；没有会话文件时只认 60 秒内的 start（不看这一轮还活着） */
  oldHelper: { current: boolean };
  /** turn-starts 回「账本读不了」（助手的 unreadable）：摆出「那一刻认不出」 */
  ledgerUnreadable: { current: boolean };
  /** turn-starts 真的送到助手的次数 */
  asks: () => number;
  clock: { now: number };
  /** 排着的下一次（看守自己排的毫秒数）：本机的钟拨过去、跑它，等这一轮问完 */
  tick: () => Promise<number>;
  pendingMs: () => number | null;
  view: () => Promise<HandoffView | undefined>;
  cleanup: () => Promise<void>;
}

async function makeBench(claude: "hold" | "missing"): Promise<Bench> {
  const rig = await makeTestRig();
  const local = await mkdtemp(join(tmpdir(), "orbita-handoff-watch-"));
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME_ID, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
  const claudePath = claude === "hold" ? join(rig.fakeBin, "claude") : join(rig.root, "no-such-dir", "claude");
  if (claude === "hold") {
    await writeFile(claudePath, HOLD_CLAUDE, "utf8");
    await chmod(claudePath, 0o755);
  }
  const config = { current: { hosts: [{ id: "local", name: HOST, ssh: "local", claudeConfigDir: null, claudePath, me: { id: ME_ID, name: "Alex" } }], links: [] } as RemoteConfig };
  const configReadable = { current: true };
  const startReply = { current: "lost" as StartReply };
  const oldHelper = { current: false };
  const ledgerUnreadable = { current: false };
  let asks = 0;
  const exec = async (request: SshExecRequest): Promise<SshExecResult> => {
    const call = helperRequestOf(request);
    if (call?.cmd === "turn-starts") asks += 1;
    if (call?.cmd === "start" && startReply.current === "never-sent") return TRANSPORT_LOST;
    if (call?.cmd === "start" && startReply.current === "lost") {
      await rig.exec(request);
      return TRANSPORT_LOST;
    }
    if (call?.cmd === "turn-starts" && oldHelper.current) {
      return { code: 0, stdout: `${JSON.stringify({ ok: false, error: { code: "unknown-command", message: "unknown cmd: turn-starts" } })}\n`, stderr: "", timedOut: false, spawnError: null };
    }
    if (call?.cmd === "transcript" && oldHelper.current) {
      const result = await rig.exec(request);
      const reply = JSON.parse(result.stdout) as { ok: boolean; data?: { size?: number; lines?: unknown[]; turns?: { t: number }[] } };
      const lastStart = reply.data?.turns?.at(-1)?.t ?? 0;
      const empty = reply.ok && reply.data?.size === 0 && reply.data.lines?.length === 0;
      if (!empty || Date.now() - lastStart < 60_000) return result;
      return { code: 0, stdout: `${JSON.stringify({ ok: false, error: { code: "not-found", message: "no transcript file for this session" } })}\n`, stderr: "", timedOut: false, spawnError: null };
    }
    if (call?.cmd === "turn-starts" && ledgerUnreadable.current) {
      return { code: 0, stdout: `${JSON.stringify({ ok: false, error: { code: "unreadable", message: "ledger.jsonl: [Errno 13] Permission denied" } })}\n`, stderr: "", timedOut: false, spawnError: null };
    }
    return rig.exec(request);
  };
  const snapshot: RemoteSnapshot = {
    workspaces: [{ id: "ws-000000000001", host: HOST, dir: workDir, name: "ddpm", me: ME_ID, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
  };
  const chat = new RemoteChatService({
    exec,
    loadConfig: () => Promise.resolve(config.current),
    readConfig: () => Promise.resolve(configReadable.current ? { state: "ok", config: config.current } : { state: "damaged", keptAs: null, partial: config.current }),
    getSnapshot: () => snapshot,
    requestSidebarSync: () => undefined,
    intervalMs: 30,
  });
  const clock = { now: 1_800_000_000_000 };
  const events: ChannelEvent[] = [];
  let watcher: HandoffWatcher | null = null;
  const service = new HandoffService({
    store: new HandoffStore(join(local, "handoffs.json")),
    cloud: realHandoffCloud({ listing: () => Promise.resolve({ workspaces: snapshot.workspaces }), chat, probe: () => Promise.resolve(USABLE) }),
    channels: new ChannelStore(join(local, "channels")),
    sessions: { readMeta: (id) => Promise.resolve(id === PARENT ? parentMeta() : null), recordPath: (id) => join(local, `${id}.jsonl`) },
    broadcastChannel: (event) => events.push(event),
    broadcast: () => undefined,
    onRunning: () => watcher?.ensure(),
    now: () => clock.now,
  });
  let inFlight: Promise<boolean> = Promise.resolve(false);
  const watched = {
    checkAll: (force: boolean): Promise<boolean> => {
      inFlight = service.checkAll(force);
      return inFlight;
    },
  };
  const timers: { run: () => void; ms: number }[] = [];
  watcher = new HandoffWatcher(watched, {
    set: (run, ms) => {
      const handle = { run, ms };
      timers.push(handle);
      return handle;
    },
    clear: (handle) => {
      const at = timers.indexOf(handle as { run: () => void; ms: number });
      if (at >= 0) timers.splice(at, 1);
    },
  });
  const tick = async (): Promise<number> => {
    const next = timers.shift();
    if (next === undefined) throw new Error("the watcher has nothing scheduled");
    clock.now += next.ms;
    next.run();
    await inFlight;
    await new Promise((resolve) => setImmediate(resolve));
    return next.ms;
  };
  return {
    rig,
    local,
    service,
    watcher,
    events,
    config,
    configReadable,
    startReply,
    oldHelper,
    ledgerUnreadable,
    asks: () => asks,
    clock,
    tick,
    pendingMs: () => timers[0]?.ms ?? null,
    view: async () => (await service.views(PARENT))[0],
    cleanup: async () => {
      watcher?.stop();
      try {
        await settleWrappers(rig.home);
      } finally {
        await rig.cleanup();
        await rm(local, { recursive: true, force: true });
      }
    },
  };
}

const LEDGER = (bench: Bench): string => join(bench.rig.home, ".orbita-shared", "ledger.jsonl");

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** 这个测试起的包装进程：runs/ 下 .pid 文件里记着的 pid / pgid（包装进程自己写的） */
async function wrapperPids(home: string): Promise<{ pid: number; pgid: number }[]> {
  const runs = join(home, ".orbita-shared", "runs");
  const out: { pid: number; pgid: number }[] = [];
  for (const sid of await readdir(runs).catch(() => [])) {
    for (const name of await readdir(join(runs, sid)).catch(() => [])) {
      if (!name.endsWith(".pid")) continue;
      try {
        const info = JSON.parse(await readFile(join(runs, sid, name), "utf8")) as { pid?: unknown; pgid?: unknown };
        if (typeof info.pid === "number" && typeof info.pgid === "number") out.push({ pid: info.pid, pgid: info.pgid });
      } catch {
        continue;
      }
    }
  }
  return out;
}

/** 账本按 JSON 解析（ageLedger 用 JSON.stringify 重写过、助手写的带空格，两种都要认）：每个 start 都有收尾的 turn */
async function unfinishedTurns(home: string): Promise<number> {
  const text = await readFile(join(home, ".orbita-shared", "ledger.jsonl"), "utf8").catch(() => "");
  const starts = new Set<string>();
  const ended = new Set<string>();
  for (const line of text.split("\n")) {
    try {
      const entry = JSON.parse(line) as { kind?: unknown; turnId?: unknown };
      if (typeof entry.turnId !== "string") continue;
      if (entry.kind === "start") starts.add(entry.turnId);
      if (entry.kind === "turn" || entry.kind === "stop") ended.add(entry.turnId);
    } catch {
      continue;
    }
  }
  return [...starts].filter((turnId) => !ended.has(turnId)).length;
}

/**
 * 放走还捏着的假 claude，等这个测试起的包装进程按 pid 一个个退出、账本里每一轮都收了尾，再删目录。
 * 等不到：按它们自己记下的进程组收掉，并让这个测试失败（留下进程就是测试的毛病）
 */
async function settleWrappers(home: string): Promise<void> {
  await writeFile(join(home, "release"), "").catch(() => undefined);
  const settled = async (): Promise<boolean> => (await unfinishedTurns(home)) === 0 && (await wrapperPids(home)).every((entry) => !alive(entry.pid));
  try {
    await waitFor(settled, 15_000, "这个测试起的包装进程都退出了");
  } catch (cause) {
    for (const entry of await wrapperPids(home)) {
      if (!alive(entry.pid)) continue;
      try {
        process.kill(-entry.pgid, "SIGKILL");
      } catch {
        continue;
      }
    }
    throw cause;
  }
}

/** 那边的钟上已经过了 ms：把这条会话在账本里的 t 往前改 */
async function ageLedger(bench: Bench, sessionId: string, ms: number): Promise<void> {
  const lines = (await readFile(LEDGER(bench), "utf8")).split("\n").filter((line) => line.trim() !== "");
  const aged = lines.map((line) => {
    const entry = JSON.parse(line) as { sessionId?: string; t?: number };
    return entry.sessionId === sessionId && typeof entry.t === "number" ? JSON.stringify({ ...entry, t: entry.t - ms }) : line;
  });
  await writeFile(LEDGER(bench), `${aged.join("\n")}\n`, "utf8");
}

async function ledgerKinds(bench: Bench, sessionId: string): Promise<string[]> {
  const text = await readFile(LEDGER(bench), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { sessionId?: string; kind?: string })
    .filter((entry) => entry.sessionId === sessionId)
    .map((entry) => entry.kind ?? "");
}

async function startLost(bench: Bench): Promise<{ id: string; sessionId: string }> {
  const outcome = await bench.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
  assert.equal(outcome.ok, false, "回话丢了：不说起来了");
  if (!outcome.ok) assert.match(outcome.error, /could not confirm whether a turn started/);
  const view = await bench.view();
  assert.ok(view !== undefined, "记录留着");
  return { id: view.id, sessionId: view.sessionId };
}

const childReports = (events: readonly ChannelEvent[]): Extract<ChannelEvent, { type: "message" }>["message"][] =>
  events.flatMap((event) => (event.type === "message" && event.message.from === "child" ? [event.message] : []));

/**
 * 不写会话文件的 claude：一直跑到测试放它走（$HOME/release），再回一句带状态行的 result；第几轮回 answer-<几>，认得出交回的是哪一轮的。
 * 临时 HOME 没了也退：起得晚的那一个（测试收尾时 start 还在路上）看不到 release，不能在删掉的目录上一直等
 */
const HOLD_CLAUDE = [
  "#!/bin/sh",
  "cat > /dev/null",
  'n=$(cat "$HOME/turn-count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$HOME/turn-count"',
  'echo \'{"type":"system","subtype":"init"}\'',
  'while [ ! -f "$HOME/release" ] && [ -d "$HOME" ]; do sleep 0.05; done',
  'printf \'{"type":"result","subtype":"success","is_error":false,"result":"answer-%s\\\\nORBITA-STATUS: done"}\\n\' "$n"',
  "",
].join("\n");

describe("假 claude 不比它的临时 HOME 活得长", { skip: POSIX_ONLY }, () => {
  test("HOME 删掉、没写 release：几秒内退出", async () => {
    const home = await mkdtemp(join(tmpdir(), "orbita-hold-claude-"));
    const script = join(home, "claude");
    await writeFile(script, HOLD_CLAUDE, "utf8");
    await chmod(script, 0o755);
    const child = spawn("sh", [script], { env: { PATH: "/usr/bin:/bin", HOME: home }, stdio: ["ignore", "pipe", "ignore"] });
    try {
      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes('"init"')) resolve();
        });
        child.once("exit", () => reject(new Error("the fake claude ended before it started waiting")));
      });
      await sleep(150);
      assert.equal(child.exitCode, null, "still waiting while HOME is there and release is not");
      await rm(home, { recursive: true, force: true });
      const code = await Promise.race([exited, sleep(5_000).then(() => "still running" as const)]);
      assert.notEqual(code, "still running", "it ends once its HOME is gone");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("回话丢了的交接，按看守的真实节拍问真的助手", { skip: POSIX_ONLY }, () => {
  let bench: Bench | null = null;
  beforeEach(() => {
    bench = null;
  });
  afterEach(async () => {
    await bench?.cleanup();
  });

  test("那边起了、迟迟没有会话文件（start 早过了 60 秒）：+60 秒、+120 秒都还在跟，不删、不重发；做完照常交回", async () => {
    const b = (bench = await makeBench("hold"));
    const { sessionId } = await startLost(b);
    await waitFor(async () => (await ledgerKinds(b, sessionId)).includes("start"), 10_000, "账本里有 start");
    await ageLedger(b, sessionId, 90_000);
    assert.equal(b.pendingMs(), HANDOFF_CHECK_MS, "看守第一问排在 +60 秒");
    await b.tick();
    assert.equal((await b.view())?.state, "running", "+60 秒还在跟");
    await b.tick();
    assert.equal((await b.view())?.state, "running", "+120 秒还在跟（不被当成没起来删掉）");
    await b.tick();
    const view = await b.view();
    assert.equal(view?.state, "running", "过了宽限仍在跟");
    const stored = JSON.parse(await readFile(join(b.local, "handoffs.json"), "utf8")) as { handoffs: { sending?: unknown; turnId: string }[] };
    assert.equal(stored.handoffs[0]?.sending, undefined, "认出了那一轮");
    assert.match(stored.handoffs[0]?.turnId ?? "", /^[0-9a-f]{12}$/);
    await assert.rejects(access(join(b.rig.home, ".claude", "projects")), "确实没有会话文件");
    assert.deepEqual((await ledgerKinds(b, sessionId)).filter((kind) => kind === "start"), ["start"], "只起过一轮");
    await writeFile(join(b.rig.home, "release"), "");
    await waitFor(async () => (await ledgerKinds(b, sessionId)).includes("turn"), 10_000, "那一轮结束");
    await b.tick();
    assert.equal((await b.view())?.state, "done");
    assert.deepEqual(childReports(b.events).map((message) => message.kind), ["done"]);
  });

  test("那边起了、回话丢了；之后同一会话又起了 200 轮（别的设备上发的）：第一问就凭请求 id 认出那一轮，跟到做完照常交回，不判没起来", async () => {
    const b = (bench = await makeBench("hold"));
    const { sessionId } = await startLost(b);
    await waitFor(async () => (await ledgerKinds(b, sessionId)).includes("start"), 10_000, "账本里有 start");
    const ours = (await readFile(LEDGER(b), "utf8"))
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { sessionId?: string; kind?: string; turnId?: string })
      .find((entry) => entry.sessionId === sessionId && entry.kind === "start")?.turnId;
    assert.ok(ours !== undefined);
    const later: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const turnId = (0xb00 + i).toString(16).padStart(12, "0");
      const t = Date.now() + i;
      later.push(JSON.stringify({ t, sessionId, turnId, kind: "start", by: { id: ME_ID }, cwd: "", title: "" }), JSON.stringify({ t: t + 1, sessionId, turnId, kind: "turn", error: null }));
    }
    await appendFile(LEDGER(b), `${later.join("\n")}\n`);
    await b.tick();
    const stored = JSON.parse(await readFile(join(b.local, "handoffs.json"), "utf8")) as { handoffs: { sending?: unknown; turnId: string; state: string }[] };
    assert.equal(stored.handoffs[0]?.sending, undefined, "第一问就认出来了");
    assert.equal(stored.handoffs[0]?.turnId, ours, "认的是这一笔起的那一轮，不是后来的");
    assert.equal(stored.handoffs[0]?.state, "running");
    await writeFile(join(b.rig.home, "release"), "");
    await waitFor(async () => (await ledgerKinds(b, sessionId)).filter((kind) => kind === "turn").length === 201, 10_000, "那一轮做完");
    await b.tick();
    assert.equal((await b.view())?.state, "done");
    assert.deepEqual(childReports(b.events).map((message) => message.kind), ["done"]);
    assert.match(childReports(b.events)[0]?.text ?? "", /answer-1/);
  });

  test("回话照常、包装进程报到晚于助手那一等（账本锁着）：当场算起了、记下回合 id，看守跟着；放开后做完照常交回", async () => {
    const b = (bench = await makeBench("hold"));
    b.startReply.current = "normal";
    const lock = await holdLedgerLock(b.rig.home);
    try {
      const outcome = await b.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
      const view = await b.view();
      assert.ok(view !== undefined);
      const stored = JSON.parse(await readFile(join(b.local, "handoffs.json"), "utf8")) as { handoffs: { sending?: unknown; turnId: string }[] };
      assert.equal(stored.handoffs[0]?.sending, undefined, "不是说不准的那一笔");
      await b.tick();
      assert.equal((await b.view())?.state, "running", "报到之前问：还在跑，不当没起来");
      await lock.release();
      await writeFile(join(b.rig.home, "release"), "");
      await waitFor(async () => (await ledgerKinds(b, view.sessionId)).includes("turn"), 10_000, "那一轮做完");
      await b.tick();
      assert.equal((await b.view())?.state, "done");
      assert.match(childReports(b.events)[0]?.text ?? "", /answer-1/);
    } finally {
      await lock.release();
    }
  });

  test("回话照常、包装进程报到晚、随后留下起不来的原话（claude 不在）：当场算起了；放开后以失败收尾、交回那边的原话，不说没确认", async () => {
    const b = (bench = await makeBench("missing"));
    b.startReply.current = "normal";
    const lock = await holdLedgerLock(b.rig.home);
    try {
      const outcome = await b.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
      const view = await b.view();
      assert.ok(view !== undefined);
      await lock.release();
      await waitFor(async () => (await ledgerKinds(b, view.sessionId)).includes("turn"), 10_000, "那一轮收尾");
      await b.tick();
      const after = await b.view();
      assert.equal(after?.state, "failed");
      assert.match(after?.failure?.detail ?? "", /No such file or directory/);
      assert.notEqual(after?.failure?.code, "unconfirmed");
      assert.match(childReports(b.events)[0]?.text ?? "", /No such file or directory/);
    } finally {
      await lock.release();
    }
  });

  test("那边记了 start、claude 起不来：第一问就以「没起来」失败收尾，原因是那边的原话，交回给模型", async () => {
    const b = (bench = await makeBench("missing"));
    const { sessionId } = await startLost(b);
    await waitFor(async () => (await ledgerKinds(b, sessionId)).includes("turn"), 10_000, "账本里有这一轮的收尾");
    await b.tick();
    const view = await b.view();
    assert.equal(view?.state, "failed");
    assert.equal(view?.failure?.code, "not-started");
    assert.match(view?.failure?.detail ?? "", /No such file or directory/);
    const [report] = childReports(b.events);
    assert.equal(report?.kind, "failed");
    assert.match(report?.text ?? "", /did not start: .*No such file or directory/);
    assert.equal(await b.service.hasRunning(), false, "名额放出、看守停下");
    assert.equal(b.pendingMs(), null);
  });

  test("根本没送到：宽限里一直在等（+60 秒），过了宽限（+120 秒）以「没起来」失败收尾，说那边没有记录", async () => {
    const b = (bench = await makeBench("hold"));
    b.startReply.current = "never-sent";
    const { sessionId } = await startLost(b);
    await b.tick();
    assert.equal((await b.view())?.state, "running");
    await b.tick();
    const view = await b.view();
    assert.equal(view?.state, "failed");
    assert.equal(view?.failure?.code, "not-started");
    assert.match(view?.failure?.detail ?? "", /no record of this turn starting/);
    assert.deepEqual(await ledgerKinds(b, sessionId), []);
  });

  test("老助手（没有 turn-starts）、没有会话文件：说不准，不删、不当没起来；10 分钟到了以「说不准」失败收尾，说那边可能跑了", async () => {
    const b = (bench = await makeBench("hold"));
    b.oldHelper.current = true;
    const { sessionId } = await startLost(b);
    await waitFor(async () => (await ledgerKinds(b, sessionId)).includes("start"), 10_000, "账本里有 start");
    await ageLedger(b, sessionId, 90_000);
    const started = b.clock.now;
    while (b.clock.now - started < 9 * 60_000) {
      await b.tick();
      assert.equal((await b.view())?.state, "running", `+${Math.round((b.clock.now - started) / 1000)} 秒还在等`);
    }
    for (let i = 0; i < 20 && (await b.view())?.state === "running"; i += 1) await b.tick();
    const view = await b.view();
    assert.equal(view?.state, "failed");
    assert.equal(view?.failure?.code, "unconfirmed");
    assert.ok(b.clock.now - started >= 10 * 60_000);
    assert.match(childReports(b.events)[0]?.text ?? "", /may still have run there/);
  });

  test("账本读不了（那里是个目录）：说不准、每问一次退避一次；10 分钟到了以「说不准」失败收尾", async () => {
    const b = (bench = await makeBench("hold"));
    const { sessionId } = await startLost(b);
    await waitFor(async () => (await ledgerKinds(b, sessionId)).includes("start"), 10_000, "账本里有 start");
    const aside = `${LEDGER(b)}.aside`;
    await rename(LEDGER(b), aside);
    await mkdir(LEDGER(b));
    try {
      const started = b.clock.now;
      let ticks = 0;
      for (; ticks < 40 && (await b.view())?.state === "running"; ticks += 1) await b.tick();
      const view = await b.view();
      assert.equal(view?.state, "failed");
      assert.equal(view?.failure?.code, "unconfirmed");
      assert.match(view?.failure?.detail ?? "", /ledger\.jsonl/);
      const waited = b.clock.now - started;
      assert.ok(waited >= 10 * 60_000 && waited <= 11 * 60_000, `收尾在 ${waited} 毫秒`);
      assert.ok(b.asks() < ticks, `退避：${ticks} 轮里只问了 ${b.asks()} 次`);
    } finally {
      await rm(LEDGER(b), { recursive: true, force: true });
      await rename(aside, LEDGER(b));
    }
  });

  test("助手答了话、拒在起进程之前（workspaces.json 坏了）：当场说没起来、带那边的原话，不记账、不叫模型别再交", async () => {
    const b = (bench = await makeBench("hold"));
    b.startReply.current = "normal";
    await writeFile(join(b.rig.home, ".orbita-shared", "workspaces.json"), "{ damaged");
    const outcome = await b.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /The turn could not be started on the linked computer "[^"]+": .*workspaces\.json.*\. Nothing is running\./);
      assert.doesNotMatch(outcome.error, /could not confirm|Do not hand it off again/);
    }
    assert.equal(await b.view(), undefined);
    assert.equal(await b.service.hasRunning(), false);
    assert.equal(b.pendingMs(), null, "看守没被叫起来");
  });

  test("那台互联电脑从设置里移走了（remote.json 读得清楚）：以「已移走」失败收尾、放出名额；remote.json 坏了时不算移走", async () => {
    const b = (bench = await makeBench("hold"));
    b.startReply.current = "never-sent";
    await startLost(b);
    const kept = b.config.current;
    b.config.current = { hosts: [], links: [] };
    b.configReadable.current = false;
    for (let i = 0; i < 3; i += 1) await b.tick();
    assert.equal((await b.view())?.state, "running", "读不清楚：不知道，不收尾");
    b.configReadable.current = true;
    for (let i = 0; i < 10 && (await b.view())?.state === "running"; i += 1) await b.tick();
    const view = await b.view();
    assert.equal(view?.state, "failed");
    assert.equal(view?.failure?.code, "gone");
    assert.equal(await b.service.hasRunning(), false);
    b.config.current = kept;
  });
});

describe("一笔发送只交回它自己起的那一轮（真的助手、真的看守）", { skip: POSIX_ONLY }, () => {
  let bench: Bench | null = null;
  beforeEach(() => {
    bench = null;
  });
  afterEach(async () => {
    await bench?.cleanup();
  });

  const turnsEnded = async (b: Bench, sessionId: string): Promise<number> => (await ledgerKinds(b, sessionId)).filter((kind) => kind === "turn").length;

  /** 第一轮照常起、做完、交回 */
  async function firstDone(b: Bench): Promise<{ id: string; sessionId: string }> {
    b.startReply.current = "normal";
    await writeFile(join(b.rig.home, "release"), "");
    const outcome = await b.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
    const view = await b.view();
    assert.ok(view !== undefined);
    await waitFor(async () => (await turnsEnded(b, view.sessionId)) === 1, 10_000, "第一轮收尾");
    await b.tick();
    assert.equal((await b.view())?.state, "done");
    return { id: view.id, sessionId: view.sessionId };
  }

  /** 第二笔：回话丢了、那边其实起了（做完回 answer-2），这边那一刻认不出；再用 letGo 放掉它 */
  async function secondLetGo(b: Bench, ids: { id: string; sessionId: string }, letGo: "stop" | "unconfirmed"): Promise<void> {
    b.startReply.current = "lost";
    b.ledgerUnreadable.current = true;
    const replied = await b.service.reply(PARENT, ids.id, "MSG-TWO", "user");
    assert.equal(replied.ok, false);
    await waitFor(async () => (await turnsEnded(b, ids.sessionId)) === 2, 10_000, "第二轮在那边真的跑完了");
    if (letGo === "stop") {
      const stopped = await b.service.handle(PARENT, { action: "stop", handoffId: ids.id });
      assert.equal(stopped.ok, true, stopped.ok ? "" : stopped.error);
      assert.equal((await b.view())?.state, "stopped");
    } else {
      for (let i = 0; i < 40 && (await b.view())?.failure?.code !== "unconfirmed"; i += 1) await b.tick();
      assert.equal((await b.view())?.failure?.code, "unconfirmed");
    }
    b.ledgerUnreadable.current = false;
  }

  /** 第三笔根本没送到；看守一直问到收尾：每一问之后都不许交回 answer-2、不许 done */
  async function thirdNeverSent(b: Bench, ids: { id: string; sessionId: string }): Promise<HandoffView | undefined> {
    b.startReply.current = "never-sent";
    const replied = await b.service.reply(PARENT, ids.id, "MSG-THREE", "user");
    assert.equal(replied.ok, false);
    for (let i = 0; i < 40 && (await b.service.hasRunning()); i += 1) {
      await b.tick();
      assert.notEqual((await b.view())?.state, "done", `第 ${i + 1} 问`);
      assert.deepEqual(childReports(b.events).filter((message) => message.text.includes("answer-2")), [], "第二笔的回答没交给第三笔");
    }
    assert.equal(await turnsEnded(b, ids.sessionId), 2, "第三笔确实没起");
    return b.view();
  }

  test("账本很小、after 在窗里：第二笔起了、被 stop_handoff 放掉；第三笔没起 → 以 not-started 收尾，第二笔的回答不交给它", async () => {
    const b = (bench = await makeBench("hold"));
    const ids = await firstDone(b);
    await secondLetGo(b, ids, "stop");
    const view = await thirdNeverSent(b, ids);
    assert.equal(view?.state, "failed");
    assert.equal(view?.failure?.code, "not-started");
  });

  test("第二笔起了、账本读不了满 10 分钟以 unconfirmed 放掉；第三笔没起、账本恢复 → 不交回 answer-2、不改成 done", async () => {
    const b = (bench = await makeBench("hold"));
    const ids = await firstDone(b);
    await secondLetGo(b, ids, "unconfirmed");
    const view = await thirdNeverSent(b, ids);
    assert.equal(view?.failure?.code, "not-started");
  });

  test("after 不在账本尾窗里（账本超过 4 MiB）：第三笔说不准、满 10 分钟以 unconfirmed 收尾，不认尾窗里第二笔的那一轮", async () => {
    const b = (bench = await makeBench("hold"));
    const ids = await firstDone(b);
    const filler = `${JSON.stringify({ t: Date.now(), sessionId: "ffffffff-ffff-4fff-8fff-ffffffffffff", turnId: "fffffffffff0", kind: "filler", title: "x".repeat(900) })}\n`;
    await writeFile(LEDGER(b), `${await readFile(LEDGER(b), "utf8")}${filler.repeat(Math.ceil((4 * 1024 * 1024 + 4096) / filler.length))}`);
    await secondLetGo(b, ids, "stop");
    const view = await thirdNeverSent(b, ids);
    assert.equal(view?.failure?.code, "unconfirmed");
  });

  test("老助手（没有 turn-starts、账本不记请求 id）：第三笔说不准、满 10 分钟以 unconfirmed 收尾，不交回 answer-2", async () => {
    const b = (bench = await makeBench("hold"));
    const ids = await firstDone(b);
    b.oldHelper.current = true;
    await secondLetGo(b, ids, "stop");
    const view = await thirdNeverSent(b, ids);
    assert.equal(view?.failure?.code, "unconfirmed");
  });

  test("账本里那一轮的 start 行坏了、.started 在：认成起了、做完照常交回，不判「没起来」", async () => {
    const b = (bench = await makeBench("hold"));
    await writeFile(join(b.rig.home, "release"), "");
    const { sessionId } = await startLost(b);
    await waitFor(async () => (await ledgerKinds(b, sessionId)).includes("turn"), 10_000, "那一轮在那边跑完了");
    const lines = (await readFile(LEDGER(b), "utf8")).split("\n");
    const at = lines.findIndex((line) => line.includes('"start"') && line.includes(sessionId));
    lines[at] = (lines[at] ?? "").slice(0, 40);
    await writeFile(LEDGER(b), lines.join("\n"));
    const runs = join(b.rig.home, ".orbita-shared", "runs", sessionId);
    const past = new Date(Date.now() - 5 * 60_000);
    for (const name of await readdir(runs)) if (name.endsWith(".json")) await utimes(join(runs, name), past, past);
    await b.tick();
    const view = await b.view();
    assert.equal(view?.state, "done", JSON.stringify(view?.failure));
    assert.deepEqual(childReports(b.events).map((message) => message.kind), ["done"]);
    assert.match(childReports(b.events)[0]?.text ?? "", /answer-1/);
  });

  test("账本里刚有 start、输出文件还没出来：那一问不判失败；输出出来了照常跟到做完", async () => {
    const b = (bench = await makeBench("hold"));
    const { sessionId } = await startLost(b);
    const runs = join(b.rig.home, ".orbita-shared", "runs", sessionId);
    await waitFor(async () => (await readdir(runs)).some((name) => name.endsWith(".ndjson")), 10_000, "输出文件");
    const output = (await readdir(runs)).find((name) => name.endsWith(".ndjson")) ?? "";
    await rename(join(runs, output), join(runs, `${output}.aside`));
    await b.tick();
    assert.equal((await b.view())?.state, "running", "刚认出来、还没有输出：不判失败");
    assert.deepEqual(childReports(b.events), []);
    await rename(join(runs, `${output}.aside`), join(runs, output));
    await writeFile(join(b.rig.home, "release"), "");
    await waitFor(async () => (await ledgerKinds(b, sessionId)).includes("turn"), 10_000, "那一轮做完");
    await b.tick();
    assert.equal((await b.view())?.state, "done");
  });
});
