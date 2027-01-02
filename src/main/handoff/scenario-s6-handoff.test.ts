/**
 * 验收矩阵 S6：交接经生产的一整条链（交接服务 + 看守 + 对话区服务 + 真的助手）。
 * 反例（mac §3.3）：第二条续话那边真的起了、回话丢了，随后被放掉；第三条根本没送到。第三条不能拿第二条的回答交回。
 * 账本很小、after 就在窗里，与 after 被挤出窗外两种；以及坏掉的 start 行 + .started 在（§4.2）。
 * 本机的钟与看守的定时器是假的，那边的钟是真的，「那边过了多久」靠改账本的 t 与 runs/ 里的 mtime。
 */
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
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
import { HELPER_WAIT_MS, orAbsent } from "../remote/scenario-rig.test-util.ts";
import { POSIX_ONLY, helperRequestOf, holdLedgerLock, makeTestRig, nameOnRig, sleep, testPersonId, waitFor, type TestRig } from "../remote/test-rig.ts";
import { addRemoteWorkspace } from "../remote/workspaces.ts";
import { realHandoffCloud } from "./cloud.ts";
import { HandoffService } from "./service.ts";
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

/** 照提示词里的记号回答：MSG-TWO → ANSWER-TWO，MSG-THREE → ANSWER-THREE，别的 → ANSWER-ONE */
const ECHO_CLAUDE = [
  "#!/bin/sh",
  'input=$(cat)',
  'case "$input" in',
  "  *MSG-TWO*) answer=ANSWER-TWO ;;",
  "  *MSG-THREE*) answer=ANSWER-THREE ;;",
  "  *) answer=ANSWER-ONE ;;",
  "esac",
  'echo \'{"type":"system","subtype":"init"}\'',
  'printf \'{"type":"result","subtype":"success","is_error":false,"result":"%s\\\\nORBITA-STATUS: done"}\\n\' "$answer"',
  "",
].join("\n");

type StartReply = "normal" | "lost" | "never-sent";

const TRANSPORT_LOST: SshExecResult = { code: 255, stdout: "", stderr: "Connection reset by peer", timedOut: false, spawnError: null };

interface Bench {
  rig: TestRig;
  local: string;
  service: HandoffService;
  events: ChannelEvent[];
  startReply: { current: StartReply };
  /** turn-starts 这一问连不上（那一刻那台电脑掉线了） */
  askLost: { current: boolean };
  /** 每一次 start 这一问：是助手自己回的话，还是等到外层 ssh 超时被掐断的 */
  starts: { timedOut: boolean; ms: number }[];
  tick: () => Promise<number>;
  scheduled: () => boolean;
  view: () => Promise<HandoffView | undefined>;
  cleanup: () => Promise<void>;
}

const TRACE = process.env["ORBITA_SCENARIO_TRACE"] === "1";

/** 那边 runs/ 里每个文件的 mtime（毫秒）：start 回话之后那一轮到底起没起、几时起的 */
async function runsTimes(home: string): Promise<string[]> {
  const root = join(home, ".orbita-shared", "runs");
  const out: string[] = [];
  for (const sid of await readdir(root).catch(() => [] as string[])) {
    for (const name of await readdir(join(root, sid)).catch(() => [] as string[])) {
      const info = await stat(join(root, sid, name)).catch(() => null);
      if (info !== null) out.push(`${String(Math.round(info.mtimeMs))} runs/${sid.slice(0, 8)}/${name}`);
    }
  }
  return out.sort();
}

async function makeBench(): Promise<Bench> {
  const rig = await makeTestRig();
  const local = await mkdtemp(join(realpathSync(tmpdir()), "orbita-s6-"));
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME_ID, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
  const claudePath = join(rig.fakeBin, "claude");
  await writeFile(claudePath, ECHO_CLAUDE, "utf8");
  await chmod(claudePath, 0o755);
  const config: RemoteConfig = { hosts: [{ id: "local", name: HOST, ssh: "local", claudeConfigDir: null, claudePath, me: { id: ME_ID, name: "Alex" } }], links: [] } as RemoteConfig;
  const startReply = { current: "normal" as StartReply };
  const askLost = { current: false };
  const starts: { timedOut: boolean; ms: number }[] = [];
  const trace: string[] = [];
  const traced = async (cmd: string, run: () => Promise<SshExecResult>): Promise<SshExecResult> => {
    const at = Date.now();
    const result = await run();
    if (TRACE) trace.push(`${String(at)} +${String(Date.now() - at)}ms ${cmd} ${String(result.code)} ${result.stdout.slice(0, 160).replace(/\s+/g, " ")}`);
    return result;
  };
  const exec = async (request: SshExecRequest): Promise<SshExecResult> => traced(helperRequestOf(request)?.cmd ?? "-", () => send(request));
  const send = async (request: SshExecRequest): Promise<SshExecResult> => {
    const call = helperRequestOf(request);
    if (call?.cmd === "start" && startReply.current === "never-sent") return TRANSPORT_LOST;
    if (call?.cmd === "start" && startReply.current === "lost") {
      await rig.exec(request);
      return TRANSPORT_LOST;
    }
    if (call?.cmd === "turn-starts" && askLost.current) return TRANSPORT_LOST;
    if (call?.cmd !== "start") return rig.exec(request);
    const at = Date.now();
    const result = await rig.exec(request);
    starts.push({ timedOut: result.timedOut, ms: Date.now() - at });
    return result;
  };
  const snapshot: RemoteSnapshot = {
    workspaces: [{ id: "ws-000000000001", host: HOST, dir: workDir, name: "ddpm", me: ME_ID, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
  };
  const chat = new RemoteChatService({
    exec,
    loadConfig: () => Promise.resolve(config),
    readConfig: () => Promise.resolve({ state: "ok", config }),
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
  const timers: { run: () => void; ms: number }[] = [];
  watcher = new HandoffWatcher(
    {
      checkAll: (force: boolean): Promise<boolean> => {
        inFlight = service.checkAll(force);
        return inFlight;
      },
    },
    {
      set: (run, ms) => {
        const handle = { run, ms };
        timers.push(handle);
        return handle;
      },
      clear: (handle) => {
        const at = timers.indexOf(handle as { run: () => void; ms: number });
        if (at >= 0) timers.splice(at, 1);
      },
    },
  );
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
    events,
    startReply,
    askLost,
    starts,
    tick,
    scheduled: () => timers.length > 0,
    view: async () => (await service.views(PARENT))[0],
    cleanup: async () => {
      watcher?.stop();
      if (TRACE) process.stderr.write(`${[...trace, ...(await runsTimes(rig.home))].map((line) => `[s6-trace] ${line}`).join("\n")}\n`);
      await waitFor(async () => {
        const text = await orAbsent(readFile(join(rig.home, ".orbita-shared", "ledger.jsonl"), "utf8"), "");
        return text.split('"kind": "turn"').length >= text.split('"kind": "start"').length;
      }, HELPER_WAIT_MS, "every turn on the linked computer wrapped up").catch(() => undefined);
      await rig.cleanup();
      await rm(local, { recursive: true, force: true });
    },
  };
}

const LEDGER = (bench: Bench): string => join(bench.rig.home, ".orbita-shared", "ledger.jsonl");

interface LedgerLine {
  sessionId?: string;
  turnId?: string;
  kind?: string;
  t?: number;
}

async function ledgerLines(bench: Bench): Promise<string[]> {
  return (await readFile(LEDGER(bench), "utf8").catch(() => "")).split("\n").filter((line) => line.trim() !== "");
}

const parsed = (line: string): LedgerLine => {
  try {
    return JSON.parse(line) as LedgerLine;
  } catch {
    return {};
  }
};

async function endedTurns(bench: Bench, sessionId: string): Promise<string[]> {
  return (await ledgerLines(bench)).map(parsed).filter((entry) => entry.sessionId === sessionId && entry.kind === "turn").map((entry) => entry.turnId ?? "");
}

const childTexts = (events: readonly ChannelEvent[]): string[] => events.flatMap((event) => (event.type === "message" && event.message.from === "child" ? [event.message.text] : []));

async function settle(bench: Bench, most = 12): Promise<HandoffView | undefined> {
  for (let i = 0; i < most && (await bench.view())?.state === "running"; i += 1) await bench.tick();
  return bench.view();
}

/** 第一条照常起来、做完；第二条续话那边起了、回话丢了，做完了；随后那台电脑那一刻连不上，放掉这一笔 */
/** 看守排着就一直往下走（不看 state：放掉之后续的那一笔 state 仍是 stopped，只有 sending 在跟），直到它不再排或走满 most 步 */
async function drive(bench: Bench, most = 15): Promise<HandoffView | undefined> {
  for (let i = 0; i < most && bench.scheduled(); i += 1) await bench.tick();
  return bench.view();
}

/** 第一条照常起来、做完、交回 */
async function firstDone(bench: Bench): Promise<{ id: string; sessionId: string; first: string }> {
  const started = await bench.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
  assert.equal(started.ok, true, JSON.stringify(started));
  const view = await bench.view();
  assert.ok(view !== undefined);
  const { id, sessionId } = view;
  await waitFor(async () => (await endedTurns(bench, sessionId)).length >= 1, HELPER_WAIT_MS, "send 1 finished there");
  assert.equal((await settle(bench))?.state, "done", "send 1 comes back as done");
  assert.ok(childTexts(bench.events).some((text) => text.includes("ANSWER-ONE")), "send 1's answer was handed back");
  const [first = ""] = await endedTurns(bench, sessionId);
  return { id, sessionId, first };
}

/** 第二条续话那边真的起了、回话丢了，那边也做完了 */
async function secondLost(bench: Bench, id: string, sessionId: string): Promise<string> {
  bench.startReply.current = "lost";
  const second = await bench.service.reply(PARENT, id, "MSG-TWO", "model", undefined);
  assert.equal(second.ok, false, "send 2's reply was lost: not confirmed");
  await waitFor(async () => (await endedTurns(bench, sessionId)).length >= 2, HELPER_WAIT_MS, "send 2 really started and finished there");
  bench.startReply.current = "normal";
  return (await endedTurns(bench, sessionId))[1] ?? "";
}

async function upToReleasedSecond(bench: Bench): Promise<{ id: string; sessionId: string; first: string; second: string }> {
  const { id, sessionId, first } = await firstDone(bench);
  const secondTurn = await secondLost(bench, id, sessionId);
  bench.askLost.current = true;
  const stopped = await bench.service.handle(PARENT, { action: "stop", handoffId: id });
  bench.askLost.current = false;
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal((await bench.view())?.state, "stopped", "send 2 was let go while unconfirmed");
  return { id, sessionId, first, second: secondTurn };
}

async function sendThirdNeverStarted(bench: Bench, id: string): Promise<number> {
  const before = bench.events.length;
  bench.startReply.current = "never-sent";
  const third = await bench.service.reply(PARENT, id, "MSG-THREE", "model", undefined);
  assert.equal(third.ok, false, "send 3 not confirmed");
  bench.startReply.current = "normal";
  return before;
}

function neverGetsSecondAnswer(bench: Bench, since: number, view: HandoffView | undefined): void {
  const handed = childTexts(bench.events.slice(since));
  assert.ok(!handed.some((text) => text.includes("ANSWER-TWO")), `send 3 is never answered with send 2's result (handed back: ${JSON.stringify(handed)})`);
  assert.ok(view !== undefined, "the hand-off is still listed");
  assert.notEqual(view.state, "done", `send 3 never started, so it does not come back as done (${JSON.stringify(view)})`);
}

describe("S6 · 交接经生产链与真的助手", { skip: POSIX_ONLY }, () => {
  let bench: Bench | null = null;
  afterEach(async () => {
    await bench?.cleanup();
    bench = null;
  });

  test("S6 · 第二条起了被放掉、第三条没送到 · after 在窗里（账本很小）· 第三条不拿第二条的回答，凭请求 id 认定它没起来", async () => {
    const b = (bench = await makeBench());
    const { id } = await upToReleasedSecond(b);
    const since = await sendThirdNeverStarted(b, id);
    const view = await drive(b);
    neverGetsSecondAnswer(b, since, view);
    assert.equal(view?.failure?.code, "not-started", `the ledger is complete and no turn carries send 3's request id: it did not start (${JSON.stringify(view)})`);
  });

  test("S6 · 第二条回话丢了、那边真的起了、做完了 · 看守凭请求 id 认出那一轮，交回第二条自己的回答", async () => {
    const b = (bench = await makeBench());
    const { id, sessionId } = await firstDone(b);
    const since = b.events.length;
    await secondLost(b, id, sessionId);
    const view = await drive(b);
    const handed = childTexts(b.events.slice(since));
    assert.ok(handed.some((text) => text.includes("ANSWER-TWO")), `send 2's own answer is handed back (handed back: ${JSON.stringify(handed)}; ${JSON.stringify(view)})`);
    assert.ok(!handed.some((text) => text.includes("ANSWER-ONE")), "send 1's answer is not handed back again");
    assert.equal(view?.state, "done", `send 2 comes back as done (${JSON.stringify(view)})`);
  });

  test("S6 · 第二条起了被放掉、第三条没送到 · after 被挤出窗外（第一、二条之间另有 210 轮）· 第三条不拿第二条的回答", async () => {
    const b = (bench = await makeBench());
    const { id, sessionId, second } = await upToReleasedSecond(b);
    const lines = await ledgerLines(b);
    const at = lines.findIndex((line) => {
      const entry = parsed(line);
      return entry.sessionId === sessionId && entry.turnId === second && entry.kind === "start";
    });
    assert.ok(at > 0, "send 2's start line is in the ledger");
    const t = parsed(lines[at] ?? "").t ?? 0;
    const filler = Array.from({ length: 210 }, (_v, i) => {
      const turnId = (i + 1).toString(16).padStart(12, "0");
      return [JSON.stringify({ t: t - 1, sessionId, turnId, kind: "start", by: ME_ID }), JSON.stringify({ t: t - 1, sessionId, turnId, kind: "turn", error: null })];
    }).flat();
    await writeFile(LEDGER(b), `${[...lines.slice(0, at), ...filler, ...lines.slice(at)].join("\n")}\n`, "utf8");
    const since = await sendThirdNeverStarted(b, id);
    neverGetsSecondAnswer(b, since, await drive(b));
  });

  test("S6 · start 行坏了、.started 在、包装进程已退、过了 60 秒 · 不以「没起来」收尾", async () => {
    const b = (bench = await makeBench());
    b.startReply.current = "lost";
    const outcome = await b.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
    assert.equal(outcome.ok, false, "the reply was lost");
    b.startReply.current = "normal";
    const view = await b.view();
    assert.ok(view !== undefined);
    const { sessionId } = view;
    await waitFor(async () => (await endedTurns(b, sessionId)).length >= 1, HELPER_WAIT_MS, "the turn ran there");
    const [turnId = ""] = await endedTurns(b, sessionId);
    const runs = join(b.rig.home, ".orbita-shared", "runs", sessionId);
    assert.ok((await readdir(runs)).includes(`${turnId}.started`), "precondition: .started is there");
    const lines = await ledgerLines(b);
    const damaged = lines.map((line) => {
      const entry = parsed(line);
      return entry.sessionId === sessionId && entry.turnId === turnId && entry.kind === "start" ? line.slice(0, -3) : line;
    });
    await writeFile(LEDGER(b), `${damaged.join("\n")}\n`, "utf8");
    const old = new Date(Date.now() - 90_000);
    await utimes(join(runs, `${turnId}.json`), old, old);
    const settled = await settle(b);
    assert.ok(settled !== undefined, "the hand-off is still listed");
    assert.notEqual(settled.failure?.code, "not-started", `.started outranks the missing start line (${JSON.stringify(settled)})`);
  });

  test("S6 · 续的那一条：包装进程报到（.started）之后一直不落定 · start 自己在预算内回话（不靠外层 ssh 超时）· 之后几轮不交别轮的结果、不说没起来 · 落定之后交回它自己的回答", async () => {
    const b = (bench = await makeBench());
    const { id, sessionId } = await firstDone(b);
    const since = b.events.length;
    const runs = join(b.rig.home, ".orbita-shared", "runs", sessionId);
    const before = new Set(await readdir(runs));
    // 账本被别的进程锁着：包装进程卡在记 start 那一步，早记的那份 .pid 一直不换；这时 .started 出现 = 「报到了、却一直不落定」
    const hold = await holdLedgerLock(b.rig.home);
    try {
      const planted = (async (): Promise<{ turnId: string; lateBy: number }> => {
        const deadline = Date.now() + HELPER_WAIT_MS;
        for (;;) {
          const early = (await readdir(runs)).find((name) => name.endsWith(".pid") && !before.has(name));
          if (early !== undefined) {
            const turnId = early.slice(0, -".pid".length);
            await writeFile(join(runs, `${turnId}.started`), "");
            const payload = JSON.parse(await readFile(join(runs, `${turnId}.json`), "utf8")) as { startedAt: number };
            return { turnId, lateBy: Date.now() - payload.startedAt };
          }
          if (Date.now() > deadline) throw new Error("timed out waiting for: the starter's early wrapper record");
          await sleep(5);
        }
      })();
      const reply = await b.service.reply(PARENT, id, "MSG-TWO", "model", undefined);
      const { turnId, lateBy } = await planted;
      assert.ok(lateBy < 1_500, `precondition: .started appeared while start was still waiting for the wrapper (${String(lateBy)} ms after it spawned it)`);
      const early = JSON.parse(await readFile(join(runs, `${turnId}.pid`), "utf8")) as Record<string, unknown>;
      assert.ok(!("claudePid" in early), `precondition: the wrapper had not settled its record when start answered (${JSON.stringify(early)})`);
      const start = b.starts.at(-1);
      assert.ok(start !== undefined, "start was asked");
      assert.equal(start.timedOut, false, `start answered by itself within its budget, not cut off by the outer ssh timeout (${String(start.ms)} ms)`);
      if (!reply.ok) assert.doesNotMatch(reply.error, /did not start|Nothing is running|Nothing was started/i, `the start is not called "not started": ${reply.error}`);
      for (let round = 0; round < 3 && b.scheduled(); round += 1) {
        await b.tick();
        const view = await b.view();
        assert.notEqual(view?.failure?.code, "not-started", `round ${String(round + 1)}: not called "not started" (${JSON.stringify(view)})`);
        assert.notEqual(view?.state, "done", `round ${String(round + 1)}: nothing came back yet (${JSON.stringify(view)})`);
        assert.deepEqual(childTexts(b.events.slice(since)), [], `round ${String(round + 1)}: no other turn's result is handed back`);
      }
    } finally {
      await hold.release();
    }
    await waitFor(async () => (await endedTurns(b, sessionId)).length >= 2, HELPER_WAIT_MS, "once the wrapper settles, the turn runs to its end there");
    const view = await drive(b);
    const handed = childTexts(b.events.slice(since));
    assert.ok(handed.some((text) => text.includes("ANSWER-TWO")), `its own answer is handed back (handed back: ${JSON.stringify(handed)}; ${JSON.stringify(view)})`);
    assert.ok(!handed.some((text) => text.includes("ANSWER-ONE")), "never send 1's answer");
    assert.equal(view?.state, "done", JSON.stringify(view));
  });
});
