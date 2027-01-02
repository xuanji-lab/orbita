import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteReadResult, RemoteRecord, RemoteSnapshot, RemoteTranscriptUpdate } from "../../shared/remote-sessions.ts";
import { RemoteChatService, persistedBlocksOf } from "./chat-service.ts";
import type { RemoteConfig } from "./config.ts";
import { FollowStream, followRequest, parseFollowEvent, type FollowEvent } from "./follow.ts";
import { ensureHelper } from "./helper-client.ts";
import type { SshExecutor, SshStream, SshStreamer } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, installStreamingFakeClaude, makeTestRig, nameOnRig, ownSessionOnRig, sleep, testPersonId, waitFor, type TestRig } from "./test-rig.ts";
import { ViewCache, type ViewCacheKey } from "./view-cache.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { NO_NOTES } from "./notes.ts";

const SID = "cccccccc-3333-4333-8333-cccccccccccc";
const SID2 = "dddddddd-3333-4333-8333-dddddddddddd";
const HOST = "本地扮演的服务器";
const FAST = { pollMs: 30, heartbeatSec: 0.3 };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitGone(pid: number, what: string): Promise<void> {
  await waitFor(async () => !alive(pid), 5000, what);
}

/** 远端 follow 的 pid 来自 hello */
function tapStreamer(inner: SshStreamer): { streamer: SshStreamer; handles: SshStream[]; pids: number[]; connects: () => number } {
  const handles: SshStream[] = [];
  const pids: number[] = [];
  let connects = 0;
  const streamer: SshStreamer = (request) => {
    connects += 1;
    const handle = inner({
      ...request,
      onLine: (line) => {
        const event = parseFollowEvent(line);
        if (event?.kind === "hello") pids.push(event.pid);
        request.onLine(line);
      },
    });
    handles.push(handle);
    return handle;
  };
  return { streamer, handles, pids, connects: () => connects };
}

interface Rig {
  rig: TestRig;
  workDir: string;
  sessionFile: (sid: string) => string;
  syncs: () => number;
  snapshot: RemoteSnapshot;
  makeChat: (
    streamer: SshStreamer | null,
    extra?: {
      partialThrottleMs?: number;
      partialTimer?: (callback: () => void, ms: number) => () => void;
      backoffMs?: number[];
      exec?: SshExecutor;
      cache?: ViewCache;
      getSnapshot?: () => RemoteSnapshot | null;
    },
  ) => RemoteChatService;
}

async function makeRig(): Promise<Rig> {
  const rig = await makeTestRig();
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  const meId = testPersonId("a");
  await nameOnRig(rig, meId, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: meId });
  // 只有开它的人能续（助手按账本认主人）
  await ownSessionOnRig(rig, SID, meId);
  const claudePath = await installStreamingFakeClaude(rig, join(rig.root, "record.txt"));
  const config: RemoteConfig = { hosts: [{ id: "local", name: HOST, ssh: "local", claudeConfigDir: null, claudePath, me: { id: meId, name: "Alex" } }], links: [] };
  const snapshot: RemoteSnapshot = {
    workspaces: [{ id: "ws-000000000001", host: HOST, dir: workDir, name: "ddpm", me: meId, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
  };
  let syncs = 0;
  return {
    rig,
    workDir,
    sessionFile: (sid) => join(rig.home, ".claude", "projects", "-proj", `${sid}.jsonl`),
    syncs: () => syncs,
    snapshot,
    makeChat: (streamer, extra) =>
      new RemoteChatService({
        exec: extra?.exec ?? rig.exec,
        streamer,
        loadConfig: () => Promise.resolve(config),
        getSnapshot: extra?.getSnapshot ?? (() => snapshot),
        requestSidebarSync: () => {
          syncs += 1;
        },
        intervalMs: 150,
        partialThrottleMs: extra?.partialThrottleMs ?? 100,
        ...(extra?.partialTimer === undefined ? {} : { partialTimer: extra.partialTimer }),
        followOptions: { backoffMs: extra?.backoffMs ?? [50, 100, 200], helperArgs: FAST },
        cache: extra?.cache ?? null,
      }),
  };
}

let uuidCounter = 0;
async function sessionRow(rig: Rig, row: Record<string, unknown>): Promise<Record<string, unknown>> {
  uuidCounter += 1;
  return {
    uuid: `r${String(uuidCounter)}`,
    parentUuid: uuidCounter === 1 ? null : `r${String(uuidCounter - 1)}`,
    timestamp: new Date(1_800_000_000_000 + uuidCounter * 1000).toISOString(),
    cwd: await realpath(rig.workDir),
    ...row,
  };
}

async function appendRows(rig: Rig, sid: string, rows: Record<string, unknown>[]): Promise<void> {
  const path = rig.sessionFile(sid);
  await mkdir(join(rig.rig.home, ".claude", "projects", "-proj"), { recursive: true });
  let existing = "";
  try {
    existing = await readFile(path, "utf8");
  } catch {
    existing = "";
  }
  const lines = await Promise.all(rows.map(async (row) => JSON.stringify(await sessionRow(rig, row))));
  await writeFile(path, existing + lines.map((line) => `${line}\n`).join(""), "utf8");
}

const userRow = (text: string): Record<string, unknown> => ({ type: "user", message: { role: "user", content: text } });
const assistantRow = (id: string, block: Record<string, unknown>): Record<string, unknown> => ({
  type: "assistant",
  message: { id, role: "assistant", model: "claude-opus-5-5", content: [block] },
});

function streamEvent(event: Record<string, unknown>): Record<string, unknown> {
  return { out: { type: "stream_event", event, parent_tool_use_id: null, session_id: "x", uuid: "e" } };
}

function textOf(record: RemoteRecord): string {
  if (record.role !== "user" && record.role !== "assistant" && record.role !== "tool") return "";
  if (record.role === "tool") return "";
  return record.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function okResults(pushes: RemoteTranscriptUpdate[]): Extract<RemoteReadResult, { ok: true }>[] {
  return pushes.map((push) => push.result).filter((result): result is Extract<RemoteReadResult, { ok: true }> => result.ok);
}

/** 按推送序列把界面看到的记录攒起来（reset 整份替换、否则按 id 覆盖） */
function mergedRecords(pushes: RemoteTranscriptUpdate[]): RemoteRecord[] {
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

describe("助手 follow（真 python 跑内嵌源码）", { skip: POSIX_ONLY }, () => {
  test("hello → 新行 → 心跳；本机断开（kill）后远端 follow 自己退出", async () => {
    const rig = await makeRig();
    try {
      await appendRows(rig, SID, [userRow("第一句")]);
      const helperPath = await ensureHelper(rig.rig.exec, "local");
      const events: FollowEvent[] = [];
      let exited = false;
      const handle = rig.rig.stream({
        target: "local",
        ...followRequest(helperPath, { sessionId: SID, offset: 0, extra: FAST }),
        onLine: (line) => {
          const event = parseFollowEvent(line);
          if (event !== null) events.push(event);
        },
        onExit: () => {
          exited = true;
        },
      });
      await waitFor(async () => events.some((event) => event.kind === "lines"), 5000, "首批行");
      const hello = events[0];
      assert.ok(hello?.kind === "hello" && hello.offset === 0 && hello.live === null);
      await appendRows(rig, SID, [assistantRow("m1", { type: "text", text: "回了" })]);
      await waitFor(async () => events.filter((event) => event.kind === "lines").length >= 2, 5000, "第二批行");
      const batches = events.filter((event): event is Extract<FollowEvent, { kind: "lines" }> => event.kind === "lines");
      assert.equal(batches[1]?.from, batches[0]?.offset);
      await waitFor(async () => events.some((event) => event.kind === "hb"), 3000, "心跳");
      handle.kill();
      await waitFor(async () => exited, 5000, "本机子进程退出");
      await waitGone(hello.pid, "远端 follow 退出（stdin EOF）");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("空闲上限到了吐 bye 正常退出；会话不在名单吐 error；不存在的会话 not-found", async () => {
    const rig = await makeRig();
    try {
      await appendRows(rig, SID, [userRow("在")]);
      const helperPath = await ensureHelper(rig.rig.exec, "local");
      const run = (sid: string, extra: Record<string, unknown>): Promise<FollowEvent[]> =>
        new Promise((resolve) => {
          const events: FollowEvent[] = [];
          rig.rig.stream({
            target: "local",
            ...followRequest(helperPath, { sessionId: sid, offset: 0, extra: { ...FAST, ...extra } }),
            onLine: (line) => {
              const event = parseFollowEvent(line);
              if (event !== null) events.push(event);
            },
            onExit: () => resolve(events),
          });
        });
      const idle = await run(SID, { idleSec: 0.6 });
      assert.equal(idle.at(-1)?.kind, "bye");
      const missing = await run(SID2, {});
      assert.deepEqual(missing.map((event) => (event.kind === "error" ? event.code : event.kind)), ["not-found"]);
      const outsider = "eeeeeeee-3333-4333-8333-eeeeeeeeeeee";
      await writeFile(rig.sessionFile(outsider), `${JSON.stringify({ type: "user", cwd: "/elsewhere", message: { content: "x" } })}\n`, "utf8");
      const forbidden = await run(outsider, {});
      assert.deepEqual(forbidden.map((event) => (event.kind === "error" ? event.code : event.kind)), ["forbidden"]);
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("follow 解析是宽容的", () => {
  test("坏行 / 不认识的 kind / 缺字段 → null，不抛", () => {
    assert.equal(parseFollowEvent("not json"), null);
    assert.equal(parseFollowEvent('{"kind":"wat"}'), null);
    assert.equal(parseFollowEvent('{"kind":"delta","turnId":"t"}'), null);
    assert.deepEqual(parseFollowEvent('{"kind":"hb","t":1}'), { kind: "hb", t: 1 });
    assert.deepEqual(parseFollowEvent('{"kind":"hb"}'), { kind: "hb", t: null });
    assert.equal(parseFollowEvent('{"kind":"mirror","title":"x","syncedAt":1,"changedAt":1,"aliveAt":1}'), null);
  });

  test("落盘块计数：只数主线程 assistant 的非空正文 / 思考块", () => {
    const line = (content: unknown[], extra: Record<string, unknown> = {}): string =>
      JSON.stringify({ type: "assistant", message: { id: "m", content }, ...extra });
    assert.deepEqual(persistedBlocksOf(line([{ type: "text", text: "a" }])), { messageId: "m", text: 1, thinking: 0 });
    assert.deepEqual(persistedBlocksOf(line([{ type: "thinking", thinking: "t" }])), { messageId: "m", text: 0, thinking: 1 });
    assert.deepEqual(persistedBlocksOf(line([{ type: "text", text: "  " }])), { messageId: "m", text: 0, thinking: 0 });
    assert.equal(persistedBlocksOf(line([{ type: "text", text: "a" }], { isSidechain: true })), null);
    assert.equal(persistedBlocksOf(JSON.stringify({ type: "user", message: { content: "assistant" } })), null);
  });
});

/** 一轮逐字回复的假 claude 剧本：思考 → 落盘思考 → 正文逐字 → 落盘正文 → result */
async function writePlan(rig: Rig, steps: Record<string, unknown>[]): Promise<void> {
  await writeFile(join(rig.rig.home, "fake-plan.json"), JSON.stringify(steps), "utf8");
}

async function replyPlan(rig: Rig, pieces: string[], options: { gap?: number; thinking?: string } = {}): Promise<Record<string, unknown>[]> {
  const gap = options.gap ?? 0.06;
  const steps: Record<string, unknown>[] = [
    { out: { type: "system", subtype: "init" } },
    { sleep: 0.4 }, // 让 follow 先看见活回合
    streamEvent({ type: "message_start", message: { id: "msg_1", role: "assistant", content: [] } }),
  ];
  if (options.thinking !== undefined) {
    steps.push(streamEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }));
    steps.push(streamEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: options.thinking } }));
    steps.push({ sleep: 0.3 });
    steps.push({ session: await sessionRow(rig, assistantRow("msg_1", { type: "thinking", thinking: options.thinking, signature: "s" })) });
    steps.push(streamEvent({ type: "content_block_stop", index: 0 }));
  }
  const index = options.thinking === undefined ? 0 : 1;
  steps.push(streamEvent({ type: "content_block_start", index, content_block: { type: "text", text: "" } }));
  for (const piece of pieces) {
    steps.push(streamEvent({ type: "content_block_delta", index, delta: { type: "text_delta", text: piece } }));
    steps.push({ sleep: gap });
  }
  steps.push({ sleep: 0.3 });
  steps.push({ session: await sessionRow(rig, assistantRow("msg_1", { type: "text", text: pieces.join("") })) });
  steps.push(streamEvent({ type: "content_block_stop", index }));
  steps.push(streamEvent({ type: "message_stop" }));
  steps.push({ out: { type: "result", subtype: "success", is_error: false, result: pieces.join(""), num_turns: 1 } });
  steps.push({ sleep: 0.3 });
  return steps;
}

describe("RemoteChatService 流式跟随", { skip: POSIX_ONLY }, () => {
  test("停下没写完的一轮：停下那一刻写出来的半截回复留着（partial.stopped），下一轮开始时清掉", async () => {
    const rig = await makeRig();
    const chat = rig.makeChat(rig.rig.stream);
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("写长一点")]);
      await writePlan(rig, [
        { out: { type: "system", subtype: "init" } },
        { sleep: 0.4 },
        streamEvent({ type: "message_start", message: { id: "msg_1", role: "assistant", content: [] } }),
        streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "写到一半" } }),
        { sleep: 30 },
      ]);
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => chat.followState(ref) === "live", 5000, "follow 在线");
      const sent = await chat.send({ ...ref, isNew: false, text: "写长一点" });
      assert.ok(sent.started, JSON.stringify(sent));
      await waitFor(async () => okResults(pushes).some((result) => result.partial?.text === "写到一半"), 10_000, "半截回复推到界面");
      assert.deepEqual(await chat.stop({ ...ref, turnId: sent.turnId }), { stopped: true });
      await waitFor(async () => okResults(pushes).at(-1)?.turn === null, 10_000, "回合结束");
      const after = okResults(pushes).at(-1);
      assert.deepEqual(after?.partial, { turnId: sent.turnId, text: "写到一半", thinking: "", stopped: true });
      await writePlan(rig, [{ out: { type: "system", subtype: "init" } }, { sleep: 0.6 }, { out: { type: "result", subtype: "success", is_error: false, result: "好" } }]);
      const next = await chat.send({ ...ref, isNew: false, text: "接着" });
      assert.ok(next.started, JSON.stringify(next));
      await waitFor(async () => okResults(pushes).some((result) => result.turn?.turnId === next.turnId), 10_000, "下一轮起来");
      const during = okResults(pushes).filter((result) => result.turn?.turnId === next.turnId);
      assert.ok(during.every((result) => result.partial?.stopped !== true), "新一轮里不再带停下的那段");
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  // 没登录的 claude 两种样子——走到了 stream-json（is_error 的 result）、或没走到就只在 stderr 留一句话——都要让界面说「没登录」
  for (const shape of ["stream-json", "stderr"] as const) {
    test(`没登录的 claude 退出码非 0（${shape}）：follow 在线时回合结束就报 turnFailure auth，原话带上`, async () => {
      const rig = await makeRig();
      const chat = rig.makeChat(rig.rig.stream);
      try {
        await appendRows(rig, SID, [userRow("你好")]);
        const notLoggedIn = "Not logged in · Please run /login";
        await writePlan(rig, [
          { sleep: 0.4 },
          ...(shape === "stream-json"
            ? [
                { out: { type: "system", subtype: "init" } },
                { out: { type: "result", subtype: "success", is_error: true, result: notLoggedIn } },
              ]
            : [{ stderr: notLoggedIn }]),
          { exit: 1 },
        ]);
        const pushes: RemoteTranscriptUpdate[] = [];
        await chat.watch({}, { host: HOST, dir: rig.workDir, sessionId: SID }, (update) => pushes.push(update));
        await waitFor(async () => chat.followState({ host: HOST, dir: rig.workDir, sessionId: SID }) === "live", 5000, "follow 在线");
        const sent = await chat.send({ host: HOST, dir: rig.workDir, sessionId: SID, isNew: false, text: "你好" });
        assert.ok(sent.started, JSON.stringify(sent));
        await waitFor(async () => okResults(pushes).some((result) => result.turn === null && result.turnFailure?.code === "auth"), 10_000, "turnFailure auth");
        const failure = okResults(pushes).find((result) => result.turnFailure?.code === "auth")?.turnFailure;
        assert.equal(failure?.detail, notLoggedIn);
      } finally {
        chat.stopAll();
        await rig.rig.cleanup();
      }
    });
  }

  test("逐字增量按序攒成全文经 partial 推出；整条落盘那次推送里 partial 清掉，同一段话不出现两遍", async () => {
    const rig = await makeRig();
    const tap = tapStreamer(rig.rig.stream);
    const chat = rig.makeChat(tap.streamer);
    try {
      await appendRows(rig, SID, [userRow("讲个故事")]);
      const pieces = ["从前", "有座山，", "山里", "有座庙。"];
      await writePlan(rig, await replyPlan(rig, pieces, { thinking: "先想想" }));
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, { host: HOST, dir: rig.workDir, sessionId: SID }, (update) => pushes.push(update));
      await waitFor(async () => chat.followState({ host: HOST, dir: rig.workDir, sessionId: SID }) === "live", 5000, "follow 在线");
      const record = await readFile(join(rig.rig.root, "record.txt"), "utf8").catch(() => "");
      assert.equal(record, "");
      const sent = await chat.send({ host: HOST, dir: rig.workDir, sessionId: SID, isNew: false, text: "讲个故事" });
      assert.ok(sent.started);
      assert.ok(rig.syncs() >= 1, "发话后立刻触发侧栏同步（新开会话的标题靠它）");
      await waitFor(async () => okResults(pushes).at(-1)?.turn === null && mergedRecords(pushes).some((r) => textOf(r) === pieces.join("")), 10_000, "回合结束且正文落盘");
      assert.match(await readFile(join(rig.rig.root, "record.txt"), "utf8"), /--include-partial-messages/);
      const results = okResults(pushes);
      // 正文的 partial：每次都是从头累积的全文，按序只增不减，最后一次就是完整的那段
      const texts = results.map((result) => result.partial?.text ?? "").filter((text) => text !== "");
      assert.ok(texts.length >= 2, `至少看到两次逐字推送：${JSON.stringify(texts)}`);
      for (let i = 1; i < texts.length; i += 1) assert.ok(texts[i]?.startsWith(texts[i - 1] ?? ""), `全文只增：${JSON.stringify(texts)}`);
      assert.equal(texts.at(-1), pieces.join(""));
      // 思考落盘之后 partial 不再带思考（落盘的那块从 partial 扣掉）
      const thinkingSeen = results.some((result) => result.partial?.thinking === "先想想");
      const afterThinkingPersisted = results.filter((result) => mergedRecords(pushes.slice(0, pushes.findIndex((p) => p.result === result) + 1)).some((r) => r.role === "assistant" && JSON.stringify(r).includes("先想想")));
      assert.ok(afterThinkingPersisted.every((result) => (result.partial?.thinking ?? "") === ""), "思考块落盘后不再出现在 partial 里");
      assert.ok(thinkingSeen, "思考过程逐字推过");
      assert.ok(afterThinkingPersisted.length > 0);
      // 同一段话不出现两遍：任何一次推送之后，界面上的记录里有完整正文时 partial 里不再有它
      for (let i = 0; i < pushes.length; i += 1) {
        const merged = mergedRecords(pushes.slice(0, i + 1));
        const result = pushes[i]?.result;
        if (result?.ok !== true) continue;
        if (merged.some((r) => r.role === "assistant" && textOf(r) === pieces.join(""))) {
          assert.equal(result.partial?.text ?? "", "", `第 ${String(i)} 次推送重复了正文`);
        }
      }
      const final = mergedRecords(pushes);
      assert.equal(final.filter((r) => textOf(r) === pieces.join("")).length, 1);
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("节流：一阵密集增量只推少数几次，最后一次是全文", async () => {
    const rig = await makeRig();
    const pieces = Array.from({ length: 60 }, (_, i) => `字${String(i)}`);
    // 节流定时器由测试拨：增量每跨过一个 20 片的边界拨一次（第 60 片必拨），推送次数只取决于这张时间表，
    // 不取决于机器快慢。助手按它自己的轮询把相邻几片并成一条 delta，所以跨边界的是「哪一条 delta」随机器变
    const armed: { callback: () => void; ms: number; cancelled: boolean }[] = [];
    const partialTimer = (callback: () => void, ms: number): (() => void) => {
      const timer = { callback, ms, cancelled: false };
      armed.push(timer);
      return () => {
        timer.cancelled = true;
      };
    };
    const pending = (): typeof armed => armed.filter((timer) => !timer.cancelled);
    let streamed = "";
    const covered = (): number => {
      let count = 0;
      let length = 0;
      for (const piece of pieces) {
        length += piece.length;
        if (length > streamed.length) break;
        count += 1;
      }
      return count;
    };
    const fired: { text: string; armedInWindow: number; ms: number[] }[] = [];
    const timed: SshStreamer = (request) =>
      rig.rig.stream({
        ...request,
        onLine: (line) => {
          request.onLine(line);
          const event = parseFollowEvent(line);
          if (event?.kind === "turn-start") streamed = "";
          if (event?.kind !== "delta") return;
          const before = covered();
          streamed += event.text;
          if (Math.floor(covered() / 20) === Math.floor(before / 20)) return;
          const due = pending();
          fired.push({ text: streamed, armedInWindow: armed.length, ms: due.map((timer) => timer.ms) });
          armed.length = 0;
          for (const timer of due) timer.callback();
        },
      });
    const chat = rig.makeChat(timed, { partialThrottleMs: 100, partialTimer });
    try {
      await appendRows(rig, SID, [userRow("快说")]);
      await writePlan(rig, await replyPlan(rig, pieces, { gap: 0.01 }));
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, { host: HOST, dir: rig.workDir, sessionId: SID }, (update) => pushes.push(update));
      await waitFor(async () => chat.followState({ host: HOST, dir: rig.workDir, sessionId: SID }) === "live", 5000, "follow 在线");
      const sent = await chat.send({ host: HOST, dir: rig.workDir, sessionId: SID, isNew: false, text: "快说" });
      assert.ok(sent.started);
      await waitFor(async () => okResults(pushes).at(-1)?.turn === null && mergedRecords(pushes).some((r) => textOf(r) === pieces.join("")), 10_000, "回合结束");
      const partials = okResults(pushes).filter((result) => (result.partial?.text ?? "") !== "");
      // 每拨一次之前，那一窗里不论来了几条增量都只挂过一个 100ms 的定时器；拨一次推一次，推的是那一刻攒到的全文
      assert.equal(streamed, pieces.join(""));
      assert.ok(fired.length >= 1 && fired.length <= 3, `拨了 ${String(fired.length)} 次`);
      assert.deepEqual(
        fired.map((f) => [f.armedInWindow, f.ms]),
        fired.map(() => [1, [100]]),
      );
      assert.ok(partials.length <= 15, `推送太多：${String(partials.length)}`);
      assert.deepEqual(
        partials.map((result) => result.partial?.text),
        fired.map((f) => f.text),
      );
      assert.equal(partials.at(-1)?.partial?.text, pieces.join(""));
      assert.deepEqual(pending(), [], "整条落盘后不再挂节流推送");
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("被 stop 过再续：一次运行先吐 num_turns=0 的空 result 再跑真回合——第一个 result 不算结束", async () => {
    const rig = await makeRig();
    const chat = rig.makeChat(rig.rig.stream);
    try {
      await appendRows(rig, SID, [userRow("继续")]);
      const reply = await replyPlan(rig, ["第二", "个结果"]);
      // 开头插一个空 result（真机行为），之后才是真回合
      reply.splice(1, 0, { out: { type: "result", subtype: "success", is_error: false, result: "", num_turns: 0 } }, { sleep: 0.5 });
      await writePlan(rig, reply);
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, { host: HOST, dir: rig.workDir, sessionId: SID }, (update) => pushes.push(update));
      await waitFor(async () => chat.followState({ host: HOST, dir: rig.workDir, sessionId: SID }) === "live", 5000, "follow 在线");
      const sent = await chat.send({ host: HOST, dir: rig.workDir, sessionId: SID, isNew: false, text: "继续" });
      assert.ok(sent.started);
      await waitFor(async () => okResults(pushes).some((result) => result.partial?.text === "第二个结果"), 10_000, "第二个 result 之前的逐字");
      // 那一刻回合仍是在跑（第一个 result 没把它判成结束）
      const streaming = okResults(pushes).find((result) => result.partial?.text === "第二个结果");
      assert.equal(streaming?.turn?.turnId, sent.started ? sent.turnId : "");
      await waitFor(async () => okResults(pushes).at(-1)?.turn === null, 10_000, "进程退出后才结束");
      assert.equal(okResults(pushes).at(-1)?.turnFailure ?? null, null);
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("回合以认证失败结束：结束事件直接带出 turnFailure = auth", async () => {
    const rig = await makeRig();
    const chat = rig.makeChat(rig.rig.stream);
    try {
      await appendRows(rig, SID, [userRow("你好")]);
      await writePlan(rig, [
        { sleep: 0.4 },
        { out: { type: "result", subtype: "success", is_error: true, result: "Failed to authenticate. API Error: 401 OAuth token expired" } },
      ]);
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, { host: HOST, dir: rig.workDir, sessionId: SID }, (update) => pushes.push(update));
      await waitFor(async () => chat.followState({ host: HOST, dir: rig.workDir, sessionId: SID }) === "live", 5000, "follow 在线");
      assert.ok((await chat.send({ host: HOST, dir: rig.workDir, sessionId: SID, isNew: false, text: "你好" })).started);
      await waitFor(async () => okResults(pushes).some((result) => result.turnFailure?.code === "auth"), 10_000, "auth 失败");
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("断线重连：从上次偏移续上，期间新增的行不重不丢；旧的远端 follow 已退出", async () => {
    const rig = await makeRig();
    const tap = tapStreamer(rig.rig.stream);
    const chat = rig.makeChat(tap.streamer);
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => chat.followState(ref) === "live", 5000, "follow 在线");
      await appendRows(rig, SID, [userRow("二"), assistantRow("a2", { type: "text", text: "答二" })]);
      await waitFor(async () => mergedRecords(pushes).length === 4, 5000, "流式推来第二轮");
      // 网络断了：kill 当前连接（等同 ssh 断）
      const firstPid = tap.pids[0] ?? 0;
      tap.handles[0]?.kill();
      await appendRows(rig, SID, [userRow("三"), assistantRow("a3", { type: "text", text: "答三" })]);
      await waitFor(async () => tap.pids.length >= 2 && chat.followState(ref) === "live", 5000, "重连");
      await appendRows(rig, SID, [userRow("四"), assistantRow("a4", { type: "text", text: "答四" })]);
      await waitFor(async () => mergedRecords(pushes).length === 8, 5000, "重连后全部到齐");
      await waitGone(firstPid, "断开的那条远端 follow 已退出");
      const texts = mergedRecords(pushes).map(textOf);
      assert.deepEqual(texts, ["一", "答一", "二", "答二", "三", "答三", "四", "答四"]);
      // 每条记录在推送里只「新增」过一次（覆盖不算重复，但同 id 的内容不该变）
      const seen = new Map<string, string>();
      for (const result of okResults(pushes)) {
        for (const record of result.records) {
          const prev = seen.get(record.id);
          if (prev !== undefined && !result.reset) assert.equal(JSON.stringify(record), prev, "同一条记录被重复推且内容变了");
          seen.set(record.id, JSON.stringify(record));
        }
      }
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("流连不上：退回 2 秒轮询照样推新行；流恢复后轮询停", async () => {
    const rig = await makeRig();
    let broken = true;
    let attempts = 0;
    const flaky: SshStreamer = (request) => {
      attempts += 1;
      if (broken) {
        queueMicrotask(() => request.onExit({ code: 255, signal: null, stderr: "ssh: connect to host x port 22: Connection refused", spawnError: null, killed: false }));
        return { kill: () => undefined };
      }
      return rig.rig.stream(request);
    };
    const chat = rig.makeChat(flaky, { backoffMs: [100, 200, 300] });
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一")]);
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await appendRows(rig, SID, [assistantRow("a1", { type: "text", text: "答一" })]);
      await waitFor(async () => mergedRecords(pushes).length === 2, 5000, "轮询推来新行");
      assert.notEqual(chat.followState(ref), "live");
      assert.ok(attempts >= 2, "按退避在重试");
      broken = false;
      await waitFor(async () => chat.followState(ref) === "live", 5000, "流恢复");
      await appendRows(rig, SID, [userRow("二")]);
      await waitFor(async () => mergedRecords(pushes).length === 3, 5000, "流推来新行");
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一", "二"]);
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("不留孤儿：退订、换看另一条、stopAll 三种方式，远端 follow 都退出", async () => {
    const rig = await makeRig();
    const tap = tapStreamer(rig.rig.stream);
    const chat = rig.makeChat(tap.streamer);
    try {
      await appendRows(rig, SID, [userRow("一")]);
      await appendRows(rig, SID2, [userRow("二")]);
      const key = {};
      const refA = { host: HOST, dir: rig.workDir, sessionId: SID };
      const refB = { host: HOST, dir: rig.workDir, sessionId: SID2 };
      await chat.watch(key, refA, () => undefined);
      await waitFor(async () => tap.pids.length === 1, 5000, "A 的 follow");
      chat.unwatch(key);
      await waitGone(tap.pids[0] ?? 0, "退订后 A 的 follow 退出");
      // 同一窗口换看另一条：隐式退订旧的
      await chat.watch(key, refA, () => undefined);
      await waitFor(async () => tap.pids.length === 2, 5000, "A 的 follow（第二次）");
      await chat.watch(key, refB, () => undefined);
      await waitFor(async () => tap.pids.length === 3, 5000, "B 的 follow");
      await waitGone(tap.pids[1] ?? 0, "换看后 A 的 follow 退出");
      assert.ok(alive(tap.pids[2] ?? 0));
      chat.stopAll();
      await waitGone(tap.pids[2] ?? 0, "stopAll 后 B 的 follow 退出");
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("两个窗口看同一条：共用一条 follow；后来的窗口第一推是全量", async () => {
    const rig = await makeRig();
    const tap = tapStreamer(rig.rig.stream);
    const chat = rig.makeChat(tap.streamer);
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
      const first: RemoteTranscriptUpdate[] = [];
      const second: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => first.push(update));
      await waitFor(async () => chat.followState(ref) === "live", 5000, "follow 在线");
      await appendRows(rig, SID, [userRow("二")]);
      await waitFor(async () => mergedRecords(first).length === 3, 5000, "窗口一收到");
      await chat.watch({}, ref, (update) => second.push(update));
      assert.ok(second[0]?.result.ok && second[0].result.reset && second[0].result.records.length === 3);
      await appendRows(rig, SID, [assistantRow("a2", { type: "text", text: "答二" })]);
      await waitFor(async () => mergedRecords(first).length === 4 && mergedRecords(second).length === 4, 5000, "两个窗口都收到");
      assert.equal(tap.connects(), 1);
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("停过再续时 Claude Code 注入的一来一回，走流式路径同样被剔掉", async () => {
    const rig = await makeRig();
    const chat = rig.makeChat(rig.rig.stream);
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => chat.followState(ref) === "live", 5000, "follow 在线");
      // 续跑注入：isMeta 提示行 + 指向它的「No response requested.」应答行
      const prompt = await sessionRow(rig, {
        type: "user",
        isMeta: true,
        message: { role: "user", content: [{ type: "text", text: "Continue from where you left off." }] },
      });
      const answer = await sessionRow(rig, assistantRow("a-resume", { type: "text", text: "No response requested." }));
      answer["parentUuid"] = prompt["uuid"];
      const path = rig.sessionFile(SID);
      await writeFile(path, (await readFile(path, "utf8")) + `${JSON.stringify(prompt)}\n${JSON.stringify(answer)}\n`, "utf8");
      await appendRows(rig, SID, [userRow("二"), assistantRow("a2", { type: "text", text: "答二" })]);
      await waitFor(async () => mergedRecords(pushes).some((r) => textOf(r) === "答二"), 5000, "流推来续跑之后的行");
      const texts = mergedRecords(pushes).map(textOf);
      assert.ok(!texts.includes("No response requested."), JSON.stringify(texts));
      assert.ok(!texts.includes("Continue from where you left off."), JSON.stringify(texts));
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });
});

describe("拉取在飞时 follow 先到（轮询与 follow 交错）", { skip: POSIX_ONLY }, () => {

  /** 视图手里的会话文件行（私有状态，只给这里查不变式） */
  function viewLines(chat: RemoteChatService): string[] {
    const views: unknown = Reflect.get(chat, "watchViews");
    assert.ok(views instanceof Map);
    const lines: string[] = [];
    for (const view of views.values()) {
      const own: unknown = Reflect.get(view as object, "lines");
      assert.ok(Array.isArray(own));
      for (const line of own) lines.push(String(line));
    }
    return lines;
  }

  function cursorsForward(pushes: RemoteTranscriptUpdate[]): void {
    const cursors = okResults(pushes).map((result) => Number(result.cursor));
    for (let i = 1; i < cursors.length; i += 1) {
      assert.ok((cursors[i] ?? 0) >= (cursors[i - 1] ?? 0), `cursor moved backwards: ${JSON.stringify(cursors)}`);
    }
  }

  test("扣住的一次拉取在 follow 吃过同一段之后才回来：不再追加、偏移不退；行不重复，之后照常跟", async () => {
    const rig = await makeRig();
    let streamsDown = false;
    const streams: SshStream[] = [];
    const streamer: SshStreamer = (request) => {
      if (streamsDown) {
        setTimeout(() => request.onExit({ code: 255, signal: null, stderr: "ssh: connect to host x port 22: Connection refused", spawnError: null, killed: false }), 10);
        return { kill: () => undefined };
      }
      const stream = rig.rig.stream(request);
      streams.push(stream);
      return stream;
    };
    let hold: Promise<void> | null = null;
    let held = 0;
    let release: () => void = () => undefined;
    const exec: SshExecutor = async (request) => {
      const result = await rig.rig.exec(request);
      const gate = hold;
      if (gate !== null && held === 0 && helperRequestOf(request)?.cmd === "transcript") {
        held += 1;
        await gate;
      }
      return result;
    };
    const chat = rig.makeChat(streamer, { exec });
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => chat.followState(ref) === "live", 5000, "follow 在线");
      // follow 断开：退回轮询；下一次轮询读到「二 / 答二」，结果扣住
      streamsDown = true;
      for (const stream of streams) stream.kill();
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      await appendRows(rig, SID, [userRow("二"), assistantRow("a2", { type: "text", text: "答二" })]);
      await waitFor(async () => held > 0, 5000, "poll held");
      // follow 连回来：先吃「二 / 答二」，再吃「三」
      streamsDown = false;
      await waitFor(async () => mergedRecords(pushes).length === 4, 5000, "follow 吃了二 / 答二");
      await appendRows(rig, SID, [userRow("三")]);
      await waitFor(async () => mergedRecords(pushes).length === 5, 5000, "follow 吃了三");
      hold = null;
      release();
      await sleep(800);
      cursorsForward(pushes);
      await appendRows(rig, SID, [userRow("四")]);
      await waitFor(async () => mergedRecords(pushes).length === 6, 5000, "follow 吃了四");
      await sleep(300);
      cursorsForward(pushes);
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一", "二", "答二", "三", "四"]);
      const lines = viewLines(chat);
      assert.equal(new Set(lines).size, lines.length, "视图的行里有重复");
      const source = (await readFile(rig.sessionFile(SID), "utf8")).split("\n").filter((line) => line !== "");
      assert.deepEqual(lines, source, "视图的行恰好是会话文件的每一行");
      assert.equal(Number(okResults(pushes).at(-1)?.cursor), Buffer.byteLength(await readFile(rig.sessionFile(SID), "utf8")));
    } finally {
      release();
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("只靠轮询时会话文件被换成更短的：视图从头重读，不把新文件的行接在旧的后面", async () => {
    const rig = await makeRig();
    const chat = rig.makeChat(null);
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("旧的一"), assistantRow("o1", { type: "text", text: "旧的答一" }), userRow("旧的二"), assistantRow("o2", { type: "text", text: "旧的答二" })]);
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => mergedRecords(pushes).length === 4, 5000, "首屏");
      const path = rig.sessionFile(SID);
      const fresh = [await sessionRow(rig, userRow("新的一"))];
      await writeFile(`${path}.tmp`, fresh.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
      await rename(`${path}.tmp`, path);
      await waitFor(async () => mergedRecords(pushes).map(textOf).join() === "新的一", 5000, "换成新文件的内容");
      await appendRows(rig, SID, [assistantRow("n1", { type: "text", text: "新的答一" })]);
      await waitFor(async () => mergedRecords(pushes).length === 2, 5000, "新文件之后的追加");
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["新的一", "新的答一"]);
      const lines = viewLines(chat);
      assert.deepEqual(lines, (await readFile(path, "utf8")).split("\n").filter((line) => line !== ""));
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });
});

describe("FollowStream 退避", () => {
  test("连不上按阶梯退避（1s 2s 5s 15s 封顶的缩小版）；stop 后不再重连", async () => {
    const times: number[] = [];
    const states: string[] = [];
    const stream = new FollowStream({
      exec: () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null }),
      streamer: (request) => {
        times.push(Date.now());
        queueMicrotask(() => request.onExit({ code: 255, signal: null, stderr: "Connection refused", spawnError: null, killed: false }));
        return { kill: () => undefined };
      },
      target: "x",
      sessionId: SID,
      getOffset: () => 0,
      onEvent: () => undefined,
      onState: (state) => states.push(state),
      backoffMs: [40, 80, 160],
    });
    stream.start();
    await waitFor(async () => times.length >= 5, 3000, "重试五次");
    stream.stop();
    const gaps = times.slice(1).map((time, i) => time - (times[i] ?? 0));
    assert.ok((gaps[0] ?? 0) >= 35 && (gaps[1] ?? 0) >= 75 && (gaps[2] ?? 0) >= 150 && (gaps[3] ?? 0) >= 150, JSON.stringify(gaps));
    const count = times.length;
    await sleep(400);
    assert.equal(times.length, count);
    assert.equal(states.at(-1), "stopped");
  });
});

describe("回合结束 / 被停之后跟随仍在", { skip: POSIX_ONLY }, () => {
  test("界面式流程（发话后重看、停后重看）：回合正常结束与被停之后，follow 都还连着、新行照推", async () => {
    const rig = await makeRig();
    const tap = tapStreamer(rig.rig.stream);
    const chat = rig.makeChat(tap.streamer);
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    const key = {};
    const pushes: RemoteTranscriptUpdate[] = [];
    const rewatch = async (): Promise<void> => {
      chat.unwatch(key); // 界面 watchNonce+1：先退订再订阅
      await chat.watch(key, ref, (update) => pushes.push(update));
    };
    try {
      await appendRows(rig, SID, [userRow("一")]);
      await rewatch();
      await waitFor(async () => chat.followState(ref) === "live", 5000, "follow 在线");
      await writePlan(rig, await replyPlan(rig, ["答", "一"]));
      const first = await chat.send({ ...ref, isNew: false, text: "一" });
      assert.ok(first.started);
      await rewatch();
      await waitFor(async () => okResults(pushes).at(-1)?.turn === null && mergedRecords(pushes).some((r) => textOf(r) === "答一"), 10_000, "第一轮结束");
      await sleep(1500);
      assert.equal(chat.followState(ref), "live", "回合结束后 follow 仍在线");
      const pidAfterEnd = tap.pids.at(-1) ?? 0;
      assert.ok(alive(pidAfterEnd), "回合结束后远端 follow 进程还活着");
      await writePlan(rig, [{ sleep: 0.3 }, streamEvent({ type: "message_start", message: { id: "msg_s" } }), streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "写到一半" } }), { sleep: 30 }]);
      const second = await chat.send({ ...ref, isNew: false, text: "二" });
      assert.ok(second.started);
      await rewatch();
      await waitFor(async () => okResults(pushes).some((result) => result.partial?.text === "写到一半"), 10_000, "逐字");
      const stopped = await chat.stop({ ...ref, turnId: second.started ? second.turnId : "" });
      assert.equal(stopped.stopped, true);
      await rewatch();
      await waitFor(async () => okResults(pushes).at(-1)?.turn === null, 10_000, "停后回合结束");
      await sleep(1500);
      assert.equal(chat.followState(ref), "live", "停后 follow 仍在线");
      const pidAfterStop = tap.pids.at(-1) ?? 0;
      assert.ok(alive(pidAfterStop), "停后远端 follow 进程还活着");
      // 新行照样经 follow 推来（不是轮询）
      await appendRows(rig, SID, [userRow("三")]);
      await waitFor(async () => mergedRecords(pushes).some((r) => textOf(r) === "三"), 3000, "停后新行");
      const living = tap.pids.filter(alive);
      assert.equal(living.length, 1, `活着的 follow：${JSON.stringify(living)}`);
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });
});

describe("本机缓存先显示（互联电脑上的 Claude Code 会话）", { skip: POSIX_ONLY }, () => {
  const OFFLINE_STDERR = "ssh: connect to host example.com port 22: Connection refused";

  /** 可控的网络：offline 时一次性调用回 ssh 255、长连接立刻断；hold 在场时第一次读会话的调用扣住 */
  interface Net {
    offline: boolean;
    /** 只断长连接（follow 连不上、一次性调用照常） */
    streamsDown: boolean;
    streams: SshStream[];
    hold: Promise<void> | null;
    held: number;
    calls: number;
    exec: SshExecutor;
    streamer: SshStreamer;
  }

  function makeNet(rig: Rig): Net {
    const net: Net = {
      offline: false,
      streamsDown: false,
      streams: [],
      hold: null,
      held: 0,
      calls: 0,
      exec: async (request) => {
        net.calls += 1;
        if (net.offline) return { code: 255, stdout: "", stderr: OFFLINE_STDERR, timedOut: false, spawnError: null };
        const result = await rig.rig.exec(request);
        const gate = net.hold;
        if (gate !== null && net.held === 0 && helperRequestOf(request)?.cmd === "transcript") {
          net.held += 1;
          await gate;
        }
        return result;
      },
      streamer: (request) => {
        net.calls += 1;
        if (net.offline || net.streamsDown) {
          setTimeout(() => request.onExit({ code: 255, signal: null, stderr: OFFLINE_STDERR, spawnError: null, killed: false }), 10);
          return { kill: () => undefined };
        }
        const stream = rig.rig.stream(request);
        net.streams.push(stream);
        return stream;
      },
    };
    return net;
  }

  /** 推给界面的成功结果里，互联电脑真回的那些（先显示缓存的那一推除外） */
  function live(pushes: RemoteTranscriptUpdate[]): Extract<RemoteReadResult, { ok: true }>[] {
    return okResults(pushes).filter((result) => result.cached === undefined);
  }

  function cursorsForward(pushes: RemoteTranscriptUpdate[]): void {
    const cursors = live(pushes).map((result) => Number(result.cursor));
    for (let i = 1; i < cursors.length; i += 1) {
      assert.ok((cursors[i] ?? 0) >= (cursors[i - 1] ?? 0), `cursor moved backwards: ${JSON.stringify(cursors)}`);
    }
  }

  async function truth(rig: Rig, sid: string): Promise<string[]> {
    const chat = rig.makeChat(null);
    const result = await chat.read({ host: HOST, dir: rig.workDir, sessionId: sid });
    assert.ok(result.ok);
    return result.records.map(textOf);
  }

  async function openOnce(rig: Rig, cacheDir: string, sid: string, count: number): Promise<void> {
    const cache = new ViewCache({ dir: cacheDir, debounceMs: 20 });
    const chat = rig.makeChat(rig.rig.stream, { cache });
    const pushes: RemoteTranscriptUpdate[] = [];
    await chat.watch({}, { host: HOST, dir: rig.workDir, sessionId: sid }, (update) => pushes.push(update));
    await waitFor(async () => mergedRecords(pushes).length === count, 5000, "first open");
    chat.stopAll();
    await cache.flush();
  }

  const keyOf = (rig: Rig, sid: string): ViewCacheKey => ({ hostId: "local", dir: rig.workDir, sessionId: sid, linkId: null });

  test("重开：第一推是缓存、在任何网络调用落定之前（网络卡住也先画）；随后整份换成真的，之后照常跟；缓存跟着更新", async () => {
    const rig = await makeRig();
    const cacheDir = join(rig.rig.root, "view-cache");
    const net = makeNet(rig);
    let release: () => void = () => undefined;
    const chat = rig.makeChat(net.streamer, { exec: net.exec, cache: new ViewCache({ dir: cacheDir, debounceMs: 20 }) });
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
      await openOnce(rig, cacheDir, SID, 2);
      await appendRows(rig, SID, [userRow("关着时写的")]);
      // 「重启」之后：新的服务、新的缓存实例（同一个目录）；读会话的那次调用卡住
      net.hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pushes: RemoteTranscriptUpdate[] = [];
      let callsAtFirstPush = -1;
      const watching = chat.watch({}, ref, (update) => {
        if (pushes.length === 0) callsAtFirstPush = net.calls;
        pushes.push(update);
      });
      await waitFor(async () => pushes.length > 0, 5000, "cached push");
      const first = pushes[0]?.result;
      assert.ok(first?.ok === true && first.cached !== undefined && first.reset, JSON.stringify(first));
      assert.deepEqual(first.records.map(textOf), ["一", "答一"]);
      assert.equal(callsAtFirstPush, 0, "缓存那一推之前没有发出任何网络调用");
      await waitFor(async () => net.held > 0, 5000, "transcript read held");
      assert.equal(pushes.length, 1, "网络没回之前只有缓存那一推");
      net.hold = null;
      release();
      await watching;
      const firstLive = live(pushes)[0];
      assert.ok(firstLive?.reset === true, "互联电脑回的第一推是整份 reset");
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一", "关着时写的"]);
      await waitFor(async () => chat.followState(ref) === "live", 5000, "follow live");
      await appendRows(rig, SID, [assistantRow("a2", { type: "text", text: "答二" })]);
      await waitFor(async () => mergedRecords(pushes).length === 4, 5000, "follow extends");
      cursorsForward(pushes);
      chat.stopAll();
      const cache = new ViewCache({ dir: cacheDir });
      await waitFor(async () => (await cache.load(keyOf(rig, SID)))?.records.length === 4, 5000, "cache follows the view");
    } finally {
      release();
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  for (const [name, replace, grow] of [
    ["更短", (text: string) => `${text.replaceAll("旧", "新").split("\n")[0] ?? ""}\n`, false],
    ["一样长（同字节数，内容不同）", (text: string) => text.replaceAll("旧", "新"), false],
    ["更长（前缀不同）", (text: string) => text.replaceAll("旧", "新"), true],
  ] as const) {
    test(`关着时会话文件被换掉（${name}）：先画缓存，随后整份换成真的，没有「缓存后面接上不相干的行」`, async () => {
      const rig = await makeRig();
      const cacheDir = join(rig.rig.root, "view-cache");
      const chat = rig.makeChat(rig.rig.stream, { cache: new ViewCache({ dir: cacheDir, debounceMs: 20 }) });
      const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
      try {
        await appendRows(rig, SID, [userRow("旧的一"), assistantRow("o1", { type: "text", text: "旧的答一" }), userRow("旧的二")]);
        await openOnce(rig, cacheDir, SID, 3);
        const path = rig.sessionFile(SID);
        const before = await readFile(path, "utf8");
        const after = replace(before);
        if (name.startsWith("一样长")) assert.equal(Buffer.byteLength(after), Buffer.byteLength(before));
        await writeFile(`${path}.tmp`, after, "utf8");
        await rename(`${path}.tmp`, path);
        if (grow) await appendRows(rig, SID, [assistantRow("n2", { type: "text", text: "新的答二" })]);
        const expected = await truth(rig, SID);
        assert.ok(!expected.some((text) => text.includes("旧")));
        const pushes: RemoteTranscriptUpdate[] = [];
        await chat.watch({}, ref, (update) => pushes.push(update));
        const first = okResults(pushes)[0];
        assert.ok(first?.cached !== undefined);
        assert.deepEqual(first.records.map(textOf), ["旧的一", "旧的答一", "旧的二"]);
        assert.ok(live(pushes)[0]?.reset === true);
        assert.deepEqual(mergedRecords(pushes).map(textOf), expected);
        await waitFor(async () => chat.followState(ref) === "live", 5000, "follow live");
        await appendRows(rig, SID, [userRow("之后")]);
        await waitFor(async () => mergedRecords(pushes).length === expected.length + 1, 5000, "append");
        assert.deepEqual(mergedRecords(pushes).map(textOf), await truth(rig, SID));
        cursorsForward(pushes);
      } finally {
        chat.stopAll();
        await rig.rig.cleanup();
      }
    });
  }

  test("连不上：缓存留着、推一次 offline（缓存那份不动）；照常重试，连回来自己整份换成真的", async () => {
    const rig = await makeRig();
    const cacheDir = join(rig.rig.root, "view-cache");
    const net = makeNet(rig);
    const chat = rig.makeChat(net.streamer, { exec: net.exec, cache: new ViewCache({ dir: cacheDir, debounceMs: 20 }) });
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
      await openOnce(rig, cacheDir, SID, 2);
      const confirmedAt = (await new ViewCache({ dir: cacheDir }).load(keyOf(rig, SID)))?.cached?.confirmedAt;
      assert.ok(confirmedAt !== undefined);
      net.offline = true;
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => pushes.at(-1)?.result.ok === false, 5000, "told offline");
      const failure = pushes.at(-1)?.result;
      assert.ok(failure !== undefined && !failure.ok && failure.failure === "offline");
      assert.equal(okResults(pushes).length, 1);
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一"], "缓存的内容还在");
      await sleep(600);
      assert.equal(pushes.length, 2, "同一个失败不重复推");
      const stored = await new ViewCache({ dir: cacheDir }).load(keyOf(rig, SID));
      assert.equal(stored?.cached?.confirmedAt, confirmedAt, "连不上不算确认");
      await appendRows(rig, SID, [userRow("断网期间写的")]);
      const calls = net.calls;
      await waitFor(async () => net.calls > calls, 5000, "keeps retrying");
      net.offline = false;
      await waitFor(async () => pushes.at(-1)?.result.ok === true, 5000, "recovered");
      assert.ok(live(pushes)[0]?.reset === true);
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一", "断网期间写的"]);
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  // 视图在「还对不上快照」时打开，两种样子：刚启动快照还没有（null）、快照里暂时没有这个工作区（离线时侧栏少了它）
  for (const shape of ["no-snapshot", "workspace-absent"] as const) {
    test(`打开时对不上快照（${shape}）、互联电脑也连不上：快照回来、连上之后自己接上，不用点重试`, async () => {
      const rig = await makeRig();
      const cacheDir = join(rig.rig.root, "view-cache");
      const net = makeNet(rig);
      let snapshot: RemoteSnapshot | null = shape === "no-snapshot" ? null : { workspaces: [] };
      const chat = rig.makeChat(net.streamer, { exec: net.exec, cache: new ViewCache({ dir: cacheDir, debounceMs: 20 }), getSnapshot: () => snapshot });
      const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
      try {
        await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
        net.offline = true;
        const pushes: RemoteTranscriptUpdate[] = [];
        await chat.watch({}, ref, (update) => pushes.push(update));
        await waitFor(async () => pushes.at(-1)?.result.ok === false, 5000, "told not reachable");
        await sleep(400);
        // 侧栏同步回来了（快照有了这个工作区），互联电脑也连上了：没有任何用户操作
        snapshot = rig.snapshot;
        net.offline = false;
        await waitFor(async () => pushes.at(-1)?.result.ok === true, 5000, "recovered without retry");
        assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一"]);
        await waitFor(async () => chat.followState(ref) === "live", 5000, "follow 也起来了");
      } finally {
        chat.stopAll();
        await rig.rig.cleanup();
      }
    });
  }

  // 快照里有这个工作区，但它是本机存的旧名单（offline）：视图照常建起来轮询，
  // 不进待定；先画缓存（没缓存就什么都不画，只说连不上）；连上之后自己接上，只接一次（一个 reset、一个订阅者）
  for (const cached of [true, false]) {
    test(`打开时快照是存着的旧名单（连不上）${cached ? "、有缓存" : "、没打开过"}：连上后自己接上，只接一次`, async () => {
      const rig = await makeRig();
      const cacheDir = join(rig.rig.root, "view-cache");
      const net = makeNet(rig);
      const stale: RemoteSnapshot = {
        workspaces: rig.snapshot.workspaces.map((w) => ({ ...w, connection: { status: "offline" as const, triedAt: 2, reason: "timeout" as const, syncedAt: 1 } })),
      };
      const chat = rig.makeChat(net.streamer, { exec: net.exec, cache: new ViewCache({ dir: cacheDir, debounceMs: 20 }), getSnapshot: () => stale });
      const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
      try {
        await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
        if (cached) await openOnce(rig, cacheDir, SID, 2);
        net.offline = true;
        const pushes: RemoteTranscriptUpdate[] = [];
        await chat.watch({}, ref, (update) => pushes.push(update));
        await waitFor(async () => pushes.at(-1)?.result.ok === false, 5000, "told offline");
        const first = pushes[0]?.result;
        if (cached) assert.ok(first?.ok === true && first.cached !== undefined, "先画缓存");
        else assert.ok(first?.ok === false && first.failure === "offline", "没缓存：只说连不上（界面说没在这台电脑上打开过）");
        assert.equal(live(pushes).length, 0, "连不上时没有一推冒充互联电脑确认过");
        await sleep(300);
        const failures = pushes.filter((update) => !update.result.ok).length;
        assert.ok(failures <= 2, `同一个失败不反复推（${failures}）`);
        net.offline = false;
        await waitFor(async () => pushes.at(-1)?.result.ok === true, 5000, "recovered without retry");
        await waitFor(async () => chat.followState(ref) === "live", 5000, "follow 也起来了");
        await sleep(300);
        assert.equal(live(pushes).filter((result) => result.reset).length, 1, "只接一次：一个 reset");
        assert.equal(chat.watcherCount, 1);
        assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一"]);
      } finally {
        chat.stopAll();
        await rig.rig.cleanup();
      }
    });
  }

  test("打开时连不上、follow 一直连不上（退避到顶）：轮询照样把视图接回来", async () => {
    const rig = await makeRig();
    const net = makeNet(rig);
    const chat = rig.makeChat(net.streamer, { exec: net.exec, backoffMs: [50] });
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一")]);
      net.offline = true;
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => pushes.at(-1)?.result.ok === false, 5000, "told offline");
      await sleep(600); // follow 已经按封顶的间隔重试了好几轮
      net.streamsDown = true; // 流仍然起不来，只有一次性调用通了
      net.offline = false;
      await waitFor(async () => pushes.at(-1)?.result.ok === true, 5000, "recovered by polling");
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["一"]);
      net.streamsDown = false;
      await waitFor(async () => chat.followState(ref) === "live", 5000, "流回来后 follow 也上线");
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("会话文件不在了（missing）：缓存那一条删掉，下次打开没有缓存", async () => {
    const rig = await makeRig();
    const cacheDir = join(rig.rig.root, "view-cache");
    const cache = new ViewCache({ dir: cacheDir, debounceMs: 20 });
    const chat = rig.makeChat(rig.rig.stream, { cache });
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    try {
      await appendRows(rig, SID, [userRow("一")]);
      await openOnce(rig, cacheDir, SID, 1);
      await rm(rig.sessionFile(SID));
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => pushes.at(-1)?.result.ok === false, 5000, "told missing");
      const failure = pushes.at(-1)?.result;
      assert.ok(failure !== undefined && !failure.ok && failure.failure === "missing");
      chat.stopAll();
      await cache.flush();
      assert.equal(await new ViewCache({ dir: cacheDir }).load(keyOf(rig, SID)), null);
    } finally {
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("别人的会话：缓存那份照样是只读——显示着缓存、互联电脑还没回时，发话 / 停照旧被拒，不调任何助手", async () => {
    const rig = await makeRig();
    const cacheDir = join(rig.rig.root, "view-cache");
    const net = makeNet(rig);
    const chat = rig.makeChat(net.streamer, { exec: net.exec, cache: new ViewCache({ dir: cacheDir, debounceMs: 20 }) });
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID2 };
    let release: () => void = () => undefined;
    try {
      const sam = { id: testPersonId("b"), name: "Sam Lee" };
      rig.snapshot.workspaces[0]?.sessions.push({ host: HOST, dir: rig.workDir, id: SID2, title: "t", author: sam, state: "idle", lastActiveAt: 1 });
      await appendRows(rig, SID2, [userRow("Sam 说的")]);
      await openOnce(rig, cacheDir, SID2, 1);
      net.hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pushes: RemoteTranscriptUpdate[] = [];
      const watching = chat.watch({}, ref, (update) => pushes.push(update));
      await waitFor(async () => pushes.length > 0 && net.held > 0, 5000, "cached shown, cloud not answered");
      const calls = net.calls;
      const sent = await chat.send({ ...ref, isNew: false, text: "替他说" });
      assert.ok(!sent.started && "failure" in sent && sent.failure === "read-only");
      const stopped = await chat.stop({ ...ref, turnId: "abcdef012345" });
      assert.ok(!stopped.stopped && stopped.reason === "read-only");
      assert.equal(net.calls, calls);
      net.hold = null;
      release();
      await watching;
    } finally {
      release();
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });

  test("交错：缓存起步的视图 + follow 连上 + 一次拉取在飞（结果迟到）：偏移只进不退、行恰好吃一遍、视图等于文件", async () => {
    const rig = await makeRig();
    const cacheDir = join(rig.rig.root, "view-cache");
    const net = makeNet(rig);
    const chat = rig.makeChat(net.streamer, { exec: net.exec, cache: new ViewCache({ dir: cacheDir, debounceMs: 20 }) });
    const ref = { host: HOST, dir: rig.workDir, sessionId: SID };
    let release: () => void = () => undefined;
    try {
      await appendRows(rig, SID, [userRow("一"), assistantRow("a1", { type: "text", text: "答一" })]);
      await openOnce(rig, cacheDir, SID, 2);
      await appendRows(rig, SID, [userRow("二"), assistantRow("a2", { type: "text", text: "答二" })]);
      // 重开时 follow 还连不上：缓存 → 整份 reset（4 条）→ 退回轮询
      net.streamsDown = true;
      const pushes: RemoteTranscriptUpdate[] = [];
      await chat.watch({}, ref, (update) => pushes.push(update));
      assert.ok(okResults(pushes)[0]?.cached !== undefined);
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一", "二", "答二"]);
      net.hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      await appendRows(rig, SID, [userRow("三")]);
      await waitFor(async () => net.held > 0, 5000, "poll held");
      // follow 连上：先吃「三」，再吃「四」
      net.streamsDown = false;
      await waitFor(async () => mergedRecords(pushes).length === 5, 5000, "follow ate 三");
      await appendRows(rig, SID, [userRow("四")]);
      await waitFor(async () => mergedRecords(pushes).length === 6, 5000, "follow ate 四");
      net.hold = null;
      release();
      await sleep(800);
      cursorsForward(pushes);
      await appendRows(rig, SID, [userRow("五")]);
      await waitFor(async () => mergedRecords(pushes).length === 7, 5000, "still follows");
      await sleep(300);
      cursorsForward(pushes);
      assert.deepEqual(mergedRecords(pushes).map(textOf), ["一", "答一", "二", "答二", "三", "四", "五"]);
      const views: unknown = Reflect.get(chat, "watchViews");
      assert.ok(views instanceof Map);
      const lines = [...views.values()].flatMap((view: object) => {
        const own: unknown = Reflect.get(view, "lines");
        assert.ok(Array.isArray(own));
        return own.map(String);
      });
      const source = (await readFile(rig.sessionFile(SID), "utf8")).split("\n").filter((line) => line !== "");
      assert.deepEqual(lines, source, "视图的行恰好是会话文件的每一行（不重不丢）");
      chat.stopAll();
      const cache = new ViewCache({ dir: cacheDir });
      await waitFor(async () => (await cache.load(keyOf(rig, SID)))?.records.length === 7, 5000, "cache equals the view");
      assert.deepEqual((await cache.load(keyOf(rig, SID)))?.records.map(textOf), ["一", "答一", "二", "答二", "三", "四", "五"]);
    } finally {
      release();
      for (const stream of net.streams) stream.kill();
      chat.stopAll();
      await rig.rig.cleanup();
    }
  });
});
