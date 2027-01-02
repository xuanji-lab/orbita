import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteAuthor, RemoteSessionSummary, RemoteSnapshot, RemoteTranscriptUpdate } from "../../shared/remote-sessions.ts";
import { RemoteChatService, parseTurnFailure } from "./chat-service.ts";
import { loadRemoteConfig, readRemoteConfigState, type RemoteConfig } from "./config.ts";
import { createInterconnectSwitch } from "./interconnect-switch.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, helperRequestOf, installFakeClaude, makeTestRig, nameOnRig, sleep, testPersonId, waitFor, type TestRig } from "./test-rig.ts";
import { NO_NOTES } from "./notes.ts";
import { HANDOFF_SENDING_GRACE_MS, judgeStart } from "../handoff/service.ts";

const SID = "aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa";
const SID2 = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

const ME_ID = testPersonId("a");

function makeConfig(claudePath: string | null, me: { id: string; name: string } | null = { id: ME_ID, name: "Alex" }): RemoteConfig {
  return { hosts: [{ id: "local", name: "本地扮演的服务器", ssh: "local", claudeConfigDir: null, claudePath, me }], links: [] };
}

interface Rig {
  rig: TestRig;
  chat: RemoteChatService;
  workDir: string;
  sidebarSyncs: () => number;
  turns: string[];
  snapshot: RemoteSnapshot;
  config: RemoteConfig;
}

async function makeChatRig(options: { withClaude?: boolean; fakeClaudeSleep?: string } = {}): Promise<Rig> {
  const rig = await makeTestRig(options.fakeClaudeSleep === undefined ? {} : { FAKE_CLAUDE_SLEEP: options.fakeClaudeSleep });
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME_ID, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
  let claudePath: string | null = null;
  if (options.withClaude !== false) {
    claudePath = await installFakeClaude(rig, join(rig.root, "record.txt"));
  }
  const config = makeConfig(claudePath);
  const snapshot: RemoteSnapshot = {
    workspaces: [
      { id: "ws-000000000001", host: "本地扮演的服务器", dir: workDir, name: "ddpm", me: ME_ID, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES },
    ],
  };
  let sidebarSyncs = 0;
  const turns: string[] = [];
  const chat = new RemoteChatService({
    onTurn: (ref, state, turnId) => {
      turns.push(`${ref.sessionId === SID ? "SID" : ref.sessionId}:${state}:${turnId === null ? "-" : "t"}`);
    },
    exec: rig.exec,
    loadConfig: () => Promise.resolve(config),
    getSnapshot: () => snapshot,
    requestSidebarSync: () => {
      sidebarSyncs += 1;
    },
    intervalMs: 30,
  });
  return { rig, chat, workDir, sidebarSyncs: () => sidebarSyncs, turns, snapshot, config };
}

/** 发话和打开都会报同一轮在跑；主进程那边同一轮同一状态只认一次，这里也只看变化 */
function edges(turns: readonly string[]): string[] {
  return turns.filter((turn, index) => index === 0 || turns[index - 1] !== turn);
}

function refOf(rig: Rig, sessionId: string): { host: string; dir: string; sessionId: string } {
  return { host: "本地扮演的服务器", dir: rig.workDir, sessionId };
}

async function appendSessionLines(rig: Rig, sessionId: string, lines: Record<string, unknown>[]): Promise<void> {
  const dir = join(rig.rig.home, ".claude", "projects", "-proj");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  const existing = await readFileOrEmpty(path);
  const base = existing === "" ? 0 : existing.trimEnd().split("\n").length;
  // 真 claude 记的是 realpath 后的 cwd（macOS /var → /private/var），与登记口径一致
  const cwd = await realpath(rig.workDir);
  const text = lines
    .map((line, index) =>
      JSON.stringify({
        uuid: `u${base + index}`,
        parentUuid: base + index === 0 ? null : `u${base + index - 1}`,
        timestamp: new Date(1_800_000_000_000 + (base + index) * 1000).toISOString(),
        cwd,
        ...line,
      }),
    )
    .join("\n");
  await writeFile(path, existing + text + "\n", "utf8");
}

async function readFileOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

describe("RemoteChatService 读记录", { skip: POSIX_ONLY }, () => {
  test("全量读：转换 + 署名 + reset；增量读只给新行；游标对不上自动从头重读", async () => {
    const rig = await makeChatRig();
    try {
      await appendSessionLines(rig, SID, [
        { type: "user", message: { role: "user", content: "帮我看看" } },
        { type: "assistant", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "看了" }] } },
      ]);
      const ref = refOf(rig, SID);
      const first = await rig.chat.read(ref);
      assert.ok(first.ok);
      assert.equal(first.reset, true);
      assert.deepEqual(first.records.map((record) => record.role), ["user", "assistant"]);
      assert.equal(first.turn, null);
      await appendSessionLines(rig, SID, [
        { type: "user", message: { role: "user", content: "再看" } },
        { type: "assistant", message: { id: "m2", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "又看了" }] } },
      ]);
      const second = await rig.chat.read(ref, first.cursor);
      assert.ok(second.ok);
      assert.equal(second.reset, false);
      assert.deepEqual(second.records.map((record) => (record.role === "user" && record.content[0]?.type === "text" ? record.content[0].text : record.role)), ["再看", "assistant"]);
      const third = await rig.chat.read(ref, second.cursor);
      assert.ok(third.ok);
      assert.equal(third.records.length, 0);
      // 游标对不上（重启丢了缓存）：从头重读 + reset
      const fourth = await rig.chat.read(ref, "999999999");
      assert.ok(fourth.ok);
      assert.equal(fourth.reset, true);
      assert.equal(fourth.records.length, 4);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("失败码：会话不在名单 / 不存在 → missing；没快照 → offline", async () => {
    const rig = await makeChatRig();
    try {
      const outside = await rig.chat.read({ host: "本地扮演的服务器", dir: "/不在名单", sessionId: SID });
      assert.deepEqual(outside.ok ? null : [outside.failure], ["missing"]);
      const missing = await rig.chat.read(refOf(rig, SID));
      assert.deepEqual(missing.ok ? null : [missing.failure], ["missing"]);
      const noSnapshot = new RemoteChatService({
        exec: rig.rig.exec,
        loadConfig: () => Promise.resolve(makeConfig(null)),
        getSnapshot: () => null,
        requestSidebarSync: () => undefined,
      });
      const offline = await noSnapshot.read(refOf(rig, SID));
      assert.deepEqual(offline.ok ? null : [offline.failure], ["offline"]);
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("RemoteChatService watch", { skip: POSIX_ONLY }, () => {
  test("订阅即推全量；有新行推增量；没变化不推；退订停轮询", async () => {
    const rig = await makeChatRig();
    try {
      await appendSessionLines(rig, SID, [{ type: "user", message: { role: "user", content: "第一句" } }]);
      const pushes: RemoteTranscriptUpdate[] = [];
      const key = {};
      await rig.chat.watch(key, refOf(rig, SID), (update) => pushes.push(update));
      assert.equal(pushes.length, 1);
      assert.ok(pushes[0]?.result.ok && pushes[0].result.reset);
      await sleep(80);
      assert.equal(pushes.length, 1);
      await appendSessionLines(rig, SID, [{ type: "assistant", message: { id: "m9", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "回了" }] } }]);
      await waitFor(async () => pushes.length >= 2, 3000, "增量推送");
      const delta = pushes.at(-1);
      assert.ok(delta !== undefined && delta.result.ok && !delta.result.reset && delta.result.records.length === 1);
      rig.chat.unwatch(key);
      assert.equal(rig.chat.watcherCount, 0);
      await appendSessionLines(rig, SID, [{ type: "user", message: { role: "user", content: "没人看了" } }]);
      await sleep(80);
      assert.equal(pushes.length, 2);
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("RemoteChatService 发话 / 停", { skip: POSIX_ONLY }, () => {
  test("选的模型与思考档原样交到助手的 start、进 claude 的 argv；没选两个字段都不出现", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const starts: Record<string, unknown>[] = [];
      const exec: typeof rig.rig.exec = (request) => {
        const payload = helperRequestOf(request);
        if (payload?.cmd === "start") starts.push(payload.args);
        return rig.rig.exec(request);
      };
      const chat = new RemoteChatService({
        exec,
        loadConfig: () => Promise.resolve(rig.config),
        getSnapshot: () => rig.snapshot,
        requestSidebarSync: () => undefined,
        intervalMs: 30,
      });
      const record = join(rig.rig.root, "record.txt");
      const argv = async (): Promise<string> => {
        await waitFor(async () => (await readFileOrEmpty(record)).includes("argv:"), 6000, "假 claude 起来");
        return (await readFile(record, "utf8")).split("\n")[0] ?? "";
      };
      const ref = refOf(rig, SID);
      const turnEnded = async (): Promise<boolean> => {
        const read = await chat.read(ref);
        return read.ok && read.turn === null;
      };
      const chosen = await chat.send({ ...ref, isNew: true, text: "选了", model: "sonnet[1m]", effort: "xhigh" });
      assert.ok(chosen.started);
      assert.equal(starts.length, 1);
      assert.equal(starts[0]?.["model"], "sonnet[1m]");
      assert.equal(starts[0]?.["effort"], "xhigh");
      const first = await argv();
      assert.ok(first.includes(" --model sonnet[1m]") && first.includes(" --effort xhigh"), first);
      await waitFor(turnEnded, 6000, "回合结束");

      await writeFile(record, "", "utf8");
      const plain = await chat.send({ ...ref, isNew: false, text: "没选" });
      assert.ok(plain.started);
      assert.equal(starts.length, 2);
      assert.ok(!("model" in (starts[1] ?? {})) && !("effort" in (starts[1] ?? {})), JSON.stringify(starts[1]));
      const second = await argv();
      assert.ok(!second.includes("--model") && !second.includes("--effort"), second);
      await waitFor(turnEnded, 6000, "回合结束");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("发话起了回合、触发侧栏同步、账本署名；同会话再发吃 busy；停掉后 not-running", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "30" });
    try {
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "你好" });
      assert.ok(sent.started);
      assert.equal(rig.sidebarSyncs(), 1);
      const busy = await rig.chat.send({ ...ref, isNew: false, text: "插队" });
      assert.equal(busy.started, false);
      if (!busy.started && "busy" in busy) assert.equal(busy.busy?.name, "Alex");
      const stopped = await rig.chat.stop({ ...ref, turnId: sent.turnId });
      assert.equal(stopped.stopped, true);
      assert.equal(rig.sidebarSyncs(), 2);
      const again = await rig.chat.stop({ ...ref, turnId: sent.turnId });
      assert.deepEqual(again, { stopped: false, reason: "not-running", detail: "not-running" });
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("停的那次回来时互联已经关了：不因回合变了去看关着时打开的会话，开回来才看", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "30" });
    try {
      const interconnect = createInterconnectSwitch(true);
      const ref = refOf(rig, SID);
      const shown: string[] = [];
      let afterOff = 0;
      let chat: RemoteChatService | null = null;
      const exec: typeof rig.rig.exec = async (request) => {
        if (!interconnect.on()) afterOff += 1;
        const result = await rig.rig.exec(request);
        if (helperRequestOf(request)?.cmd === "stop") {
          interconnect.set(false);
          await chat?.watch({}, ref, (update) => shown.push(update.result.ok ? "ok" : update.result.failure));
        }
        return result;
      };
      chat = new RemoteChatService({
        exec,
        loadConfig: () => Promise.resolve(rig.config),
        getSnapshot: () => rig.snapshot,
        requestSidebarSync: () => undefined,
        intervalMs: 30,
        interconnect,
      });
      const sent = await chat.send({ ...ref, isNew: true, text: "你好" });
      assert.ok(sent.started);
      assert.deepEqual(await chat.stop({ ...ref, turnId: sent.turnId }), { stopped: true });
      await sleep(200);
      assert.equal(afterOff, 0);
      assert.deepEqual(shown, ["offline"]);
      interconnect.set(true);
      await waitFor(async () => shown.includes("ok"), 10_000, "开回来照常看");
      chat.stopAll();
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("失败码：名单外的目录 unknown-workspace；连不上 offline", async () => {
    const rig = await makeChatRig();
    try {
      // 快照里有、服务器名单里没有（刚被删）：快照校验过、助手拒
      const ghostDir = join(rig.rig.root, "ghost");
      await mkdir(ghostDir, { recursive: true });
      rig.snapshot.workspaces.push({
        id: "ws-000000000002",
        host: "本地扮演的服务器",
        dir: ghostDir,
        name: "ghost",
        me: ME_ID,
        connection: { status: "online", syncedAt: 1 },
        sessions: [],
        notes: NO_NOTES,
      });
      const unknown = await rig.chat.send({ host: "本地扮演的服务器", dir: ghostDir, sessionId: SID, isNew: true, text: "x" });
      assert.ok(!unknown.started && "failure" in unknown && unknown.failure === "unknown-workspace");
      const offlineChat = new RemoteChatService({
        exec: () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host x port 22: Connection refused", timedOut: false, spawnError: null }),
        loadConfig: () => Promise.resolve(makeConfig(null)),
        getSnapshot: () => rig.snapshot,
        requestSidebarSync: () => undefined,
      });
      const offline = await offlineChat.send({ ...refOf(rig, SID), isNew: true, text: "x" });
      assert.ok(!offline.started && "failure" in offline && offline.failure === "offline");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("新开台的窗口期：发话后会话文件还没落盘，读回空记录 + 活回合而不是 missing", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "30" });
    const ref = refOf(rig, SID);
    let turnId: string | null = null;
    try {
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "你好" });
      assert.ok(sent.started);
      turnId = sent.turnId;
      // 假 claude 不落会话文件——正好模拟「claude 起来了但文件还没写出」的窗口
      const early = await rig.chat.read(ref);
      assert.ok(early.ok, `窗口期不该 missing：${early.ok ? "" : early.detail}`);
      assert.equal(early.records.length, 0);
      assert.equal(early.turn?.turnId, sent.turnId);
      assert.deepEqual(early.turn?.by, { id: ME_ID, name: "Alex" });
    } finally {
      // 睡 30 秒的那一轮是这个测试起的：停掉它（助手按 pid 文件收进程组）再删目录，不留到下一个测试
      if (turnId !== null) assert.deepEqual(await rig.chat.stop({ ...ref, turnId }), { stopped: true });
      await rig.rig.cleanup();
    }
  });

  test("没起名不起回合：本机没记身份 → no-name（一条 ssh 都不发）；名册里没有本机记着的 id → no-name", async () => {
    const rig = await makeChatRig();
    try {
      const calls = rig.rig.calls();
      const nameless = new RemoteChatService({
        exec: rig.rig.exec,
        loadConfig: () => Promise.resolve(makeConfig(null, null)),
        getSnapshot: () => rig.snapshot,
        requestSidebarSync: () => undefined,
      });
      const refused = await nameless.send({ ...refOf(rig, SID), isNew: true, text: "x" });
      assert.ok(!refused.started && "failure" in refused && refused.failure === "no-name");
      assert.equal(rig.rig.calls(), calls);
      // 本机记着一个 id，但互联电脑的名册里没有（名册被清过）：助手拒，同样是 no-name
      const forgotten = new RemoteChatService({
        exec: rig.rig.exec,
        loadConfig: () => Promise.resolve(makeConfig(null, { id: testPersonId("f"), name: "Alex" })),
        getSnapshot: () => rig.snapshot,
        requestSidebarSync: () => undefined,
      });
      const refused2 = await forgotten.send({ ...refOf(rig, SID), isNew: true, text: "x" });
      assert.ok(!refused2.started && "failure" in refused2 && refused2.failure === "no-name");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("改名之后，对话区里这个人过去的消息署名换成新名字（账本只记 id，名字按名册现查）", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "你好" });
      assert.ok(sent.started);
      // 账本按「同文 + 时间相近」把回合对到用户行上：时间戳取现在，才对得上刚起的回合
      await appendSessionLines(rig, SID, [{ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "你好" } }]);
      const authorOfFirst = async (): Promise<unknown> => {
        const result = await rig.chat.read(ref);
        return result.ok ? result.authors[0]?.author : null;
      };
      await waitFor(async () => (await authorOfFirst()) !== null && (await authorOfFirst()) !== undefined, 5000, "用户消息对上署名");
      assert.deepEqual(await authorOfFirst(), { id: ME_ID, name: "Alex" });
      await nameOnRig(rig.rig, ME_ID, "Alexander");
      assert.deepEqual(await authorOfFirst(), { id: ME_ID, name: "Alexander" });
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("onTurn：发出去被接住立刻报在跑；看着它跑完报一次跑完；停掉报跑完；打开时就已经结束的不报", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "1" });
    try {
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "你好" });
      assert.ok(sent.started);
      assert.deepEqual(rig.turns, ["SID:running:t"]);
      await appendSessionLines(rig, SID, [{ type: "user", message: { role: "user", content: "你好" } }]);
      const key = {};
      await rig.chat.watch(key, ref, () => undefined);
      await waitFor(async () => rig.turns.includes("SID:waiting:t"), 8000, "跑完上报");
      await sleep(120);
      assert.deepEqual(edges(rig.turns), ["SID:running:t", "SID:waiting:t"]);
      rig.chat.unwatch(key);
      const seen = rig.turns.length;

      const again = {};
      await rig.chat.watch(again, ref, () => undefined);
      await sleep(120);
      assert.equal(rig.turns.length, seen, "打开时已经结束：不再报");
      rig.chat.unwatch(again);

      const second = await rig.chat.send({ ...ref, isNew: false, text: "再来" });
      assert.ok(second.started);
      const stopped = await rig.chat.stop({ ...ref, turnId: second.turnId });
      assert.equal(stopped.stopped, true);
      assert.deepEqual(edges(rig.turns.slice(seen)), ["SID:running:t", "SID:waiting:t"]);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("onTurn：看着它出错收尾报 failed", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const claudePath = join(rig.rig.fakeBin, "claude");
      await writeFile(claudePath, "#!/bin/sh\ncat > /dev/null\nsleep 1\necho 'Not logged in · Please run /login' >&2\nexit 1\n", "utf8");
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "你好" });
      assert.ok(sent.started, JSON.stringify(sent));
      await appendSessionLines(rig, SID, [{ type: "user", message: { role: "user", content: "你好" } }]);
      const key = {};
      await rig.chat.watch(key, ref, () => undefined);
      await waitFor(async () => rig.turns.includes("SID:failed:t"), 8000, "收尾上报");
      assert.deepEqual(edges(rig.turns), ["SID:running:t", "SID:failed:t"]);
      rig.chat.unwatch(key);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("回合失败检测：假 claude 只在 stderr 说 Not logged in 并以 1 退出 → 读记录时 turnFailure auth，原话带上", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const claudePath = join(rig.rig.fakeBin, "claude");
      await writeFile(claudePath, "#!/bin/sh\ncat > /dev/null\necho 'Not logged in · Please run /login' >&2\nexit 1\n", "utf8");
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "你好" });
      assert.ok(sent.started, JSON.stringify(sent));
      await appendSessionLines(rig, SID, [{ type: "user", message: { role: "user", content: "你好" } }]);
      let failure: { code: string; detail: string } | null = null;
      await waitFor(async () => {
        const result = await rig.chat.read(ref);
        if (result.ok && result.turnFailure !== null && result.turnFailure !== undefined) {
          failure = { code: result.turnFailure.code, detail: result.turnFailure.detail };
          return true;
        }
        return false;
      }, 5000, "turnFailure 检出");
      assert.deepEqual(failure, { code: "auth", detail: "Not logged in · Please run /login" });
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("回合失败检测：假 claude 吐 is_error 的认证失败 result → turnFailure.code = auth", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const claudePath = join(rig.rig.fakeBin, "claude");
      await writeFile(
        claudePath,
        '#!/bin/sh\ncat > /dev/null\necho \'{"type":"result","is_error":true,"result":"Failed to authenticate. API Error: 401 OAuth token expired"}\'\n',
        "utf8",
      );
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "你好" });
      assert.ok(sent.started);
      // 假 claude 不写会话文件（真的才写）：补一条用户行让 transcript 有文件可读
      await appendSessionLines(rig, SID, [{ type: "user", message: { role: "user", content: "你好" } }]);
      let failure: string | null = null;
      await waitFor(async () => {
        const result = await rig.chat.read(ref);
        if (result.ok && result.turnFailure !== null && result.turnFailure !== undefined) {
          failure = result.turnFailure.code;
          return true;
        }
        return false;
      }, 5000, "turnFailure 检出");
      assert.equal(failure, "auth");
    } finally {
      await rig.rig.cleanup();
    }
  });
});

function listed(rig: Rig, id: string, author: RemoteAuthor | null): RemoteSessionSummary {
  return { host: "本地扮演的服务器", dir: rig.workDir, id, title: "t", author, state: "idle", lastActiveAt: 1 };
}

describe("只有开会话的人能接着聊（2026-12-19）", { skip: POSIX_ONLY }, () => {
  const SAM: RemoteAuthor = { id: testPersonId("b"), name: "Sam Lee" };

  test("别人的、未署名的会话：发话（续 / 冒充新开）与停在主进程就拒（read-only），一个助手调用都不发", async () => {
    const rig = await makeChatRig();
    try {
      rig.snapshot.workspaces[0]?.sessions.push(listed(rig, SID, SAM), listed(rig, SID2, null));
      const calls = rig.rig.calls();
      for (const sid of [SID, SID2]) {
        const ref = refOf(rig, sid);
        for (const isNew of [false, true]) {
          assert.deepEqual(await rig.chat.send({ ...ref, isNew, text: "替他说一句" }), {
            started: false,
            failure: "read-only",
            detail: "this session was not started by you; only the person who started it can send to it",
          });
        }
        assert.deepEqual(await rig.chat.stop({ ...ref, turnId: "abcdef012345" }), {
          stopped: false,
          reason: "read-only",
          detail: "this session was not started by you; only the person who started it can stop it",
        });
      }
      assert.equal(rig.rig.calls(), calls, "被拒的发话 / 停没有产生任何 ssh 调用");
      assert.equal(rig.sidebarSyncs(), 0);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("我的会话（含我另一台电脑上开的，同一个身份）照常续、停；另一台在跑时这台发吃 busy、写明是我", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "30" });
    try {
      const ref = refOf(rig, SID);
      const first = await rig.chat.send({ ...ref, isNew: true, text: "在台式机上开" });
      assert.ok(first.started);
      rig.snapshot.workspaces[0]?.sessions.push(listed(rig, SID, { id: ME_ID, name: "Alex" }));
      // 另一台电脑：认领了同一个名字（同一个身份 id）的另一个客户端
      const laptop = new RemoteChatService({
        exec: rig.rig.exec,
        loadConfig: () => Promise.resolve(rig.config),
        getSnapshot: () => rig.snapshot,
        requestSidebarSync: () => undefined,
      });
      const busy = await laptop.send({ ...ref, isNew: false, text: "笔记本上接着说" });
      assert.ok(!busy.started && "busy" in busy);
      assert.deepEqual(busy.busy, { id: ME_ID, name: "Alex" });
      assert.deepEqual(await laptop.stop({ ...ref, turnId: first.turnId }), { stopped: true });
      const resumed = await laptop.send({ ...ref, isNew: false, text: "笔记本上接着说" });
      assert.ok(resumed.started);
      assert.deepEqual(await rig.chat.stop({ ...ref, turnId: resumed.turnId }), { stopped: true });
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("快照里还没有这条（刚开、侧栏没同步到）：主进程交给助手，助手按它记着的主人认出不是 Sam 的，同样回 read-only，我的回合不受影响", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "30" });
    try {
      const ref = refOf(rig, SID);
      const mine = await rig.chat.send({ ...ref, isNew: true, text: "我开的" });
      assert.ok(mine.started);
      await nameOnRig(rig.rig, SAM.id, SAM.name);
      const samConfig: RemoteConfig = { ...rig.config, hosts: rig.config.hosts.map((host) => ({ ...host, me: SAM })) };
      const samSnapshot: RemoteSnapshot = { workspaces: (rig.snapshot.workspaces ?? []).map((w) => ({ ...w, me: SAM.id, sessions: [] })) };
      const sam = new RemoteChatService({
        exec: rig.rig.exec,
        loadConfig: () => Promise.resolve(samConfig),
        getSnapshot: () => samSnapshot,
        requestSidebarSync: () => undefined,
      });
      const sent = await sam.send({ ...ref, isNew: false, text: "替他说" });
      assert.ok(!sent.started && "failure" in sent && sent.failure === "read-only", JSON.stringify(sent));
      const stopped = await sam.stop({ ...ref, turnId: mine.turnId });
      assert.equal(stopped.stopped ? "stopped" : stopped.reason, "read-only");
      const live = await rig.chat.read(ref);
      assert.equal(live.ok ? live.turn?.turnId : null, mine.turnId, "我的回合还在跑");
      assert.deepEqual(await rig.chat.stop({ ...ref, turnId: mine.turnId }), { stopped: true });
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("parseTurnFailure", () => {
  test("认证失败 / 其他失败 / 正常结束", () => {
    const auth = parseTurnFailure("t1", { data: '{"type":"result","is_error":true,"result":"Failed to authenticate: OAuth token expired"}\n' });
    assert.deepEqual(auth, { turnId: "t1", code: "auth", detail: "Failed to authenticate: OAuth token expired" });
    const failed = parseTurnFailure("t1", { data: '{"type":"result","is_error":true,"result":"工具炸了"}\n' });
    assert.equal(failed?.code, "failed");
    assert.equal(parseTurnFailure("t1", { data: '{"type":"result","is_error":false,"result":"好"}\n' }), null);
    assert.equal(parseTurnFailure("t1", { data: "" }), null);
  });
  test("没登录 / 登录过期 / 外部 API key 无效（官方文档 errors 页的说法）都是 auth；只在 stderr 留一句话的也认", () => {
    for (const text of ["Not logged in · Please run /login", "Login expired · Please run /login", "Invalid API key · Fix external API key"]) {
      assert.equal(parseTurnFailure("t1", { data: `${JSON.stringify({ type: "result", is_error: true, result: text })}\n` })?.code, "auth", text);
      assert.deepEqual(parseTurnFailure("t1", { data: `${text}\n` }), { turnId: "t1", code: "auth", detail: text });
    }
    // 不是 JSON、也不像认证失败的杂话：不当失败（没有退出码可看，不猜）
    assert.equal(parseTurnFailure("t1", { data: "Warning: something\n" }), null);
    assert.equal(
      parseTurnFailure("t1", { data: `Not logged in · Please run /login\n${JSON.stringify({ type: "result", is_error: true, result: "工具炸了" })}\n` })?.code,
      "failed",
    );
  });
  test("回合开始前就拒了命令行（不认 --effort / --model 的值）：没有 result、只有一句「error:」→ failed，原话给界面；有 result 时不看它", () => {
    const line = "error: option '--effort <level>' argument 'turbo' is invalid. Allowed choices are low, medium, high, xhigh, max.";
    assert.deepEqual(parseTurnFailure("t1", { data: `${line}\n` }), { turnId: "t1", code: "failed", detail: line });
    assert.equal(parseTurnFailure("t1", { data: `${line}\n${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "好" })}\n` }), null);
    assert.equal(parseTurnFailure("t1", { data: "Warning: error: not at the start\n" }), null);
  });
});

describe("交给互联电脑：问一轮的结局（turnOutcome，2026-12-21）", { skip: POSIX_ONLY }, () => {
  test("在跑 → running；结束 → ended 带最后的 result 正文；智能体开的在账本 start 里记 via agent", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const claudePath = join(rig.rig.fakeBin, "claude");
      await writeFile(
        claudePath,
        [
          "#!/bin/sh",
          "cat > /dev/null",
          'echo \'{"type":"system","subtype":"init"}\'',
          "sleep 1",
          // printf %s：dash 的 echo 会把 \\n 变成真换行，result 那一行就断了
          'printf \'%s\\n\' \'{"type":"result","subtype":"success","is_error":false,"result":"三组都跑完了\\nORBITA-STATUS: done"}\'',
          "",
        ].join("\n"),
        "utf8",
      );
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "交接", byAgent: true });
      assert.ok(sent.started, JSON.stringify(sent));
      assert.deepEqual(await rig.chat.turnOutcome(ref, sent.turnId), { state: "running" });
      let outcome: unknown = null;
      await waitFor(async () => {
        outcome = await rig.chat.turnOutcome(ref, sent.turnId);
        return (outcome as { state: string }).state === "ended";
      }, 6000, "回合结束");
      assert.deepEqual(outcome, { state: "ended", failure: null, finalText: "三组都跑完了\nORBITA-STATUS: done" });
      const ledger = (await readFile(join(rig.rig.home, ".orbita-shared", "ledger.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { kind: string; via?: string });
      assert.equal(ledger.find((entry) => entry.kind === "start")?.via, "agent");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("登录失效 → ended + auth；没有这一轮的输出 → ended + failed；连不上 → unreachable", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const claudePath = join(rig.rig.fakeBin, "claude");
      await writeFile(claudePath, "#!/bin/sh\ncat > /dev/null\necho 'Not logged in · Please run /login' >&2\nexit 1\n", "utf8");
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "交接", byAgent: true });
      assert.ok(sent.started);
      let outcome: { state: string; failure?: { code: string } | null; finalText?: string | null } = { state: "running" };
      await waitFor(async () => {
        outcome = await rig.chat.turnOutcome(ref, sent.turnId);
        return outcome.state === "ended";
      }, 6000, "回合结束");
      assert.equal(outcome.failure?.code, "auth");
      assert.equal(outcome.finalText, null);
      const missing = await rig.chat.turnOutcome(ref, "0123456789ab");
      assert.equal(missing.state, "ended");
      assert.equal(missing.state === "ended" ? missing.failure?.code : null, "failed");
      assert.equal(missing.state === "ended" ? missing.noOutput : null, true, "没有输出文件这件事单独标出来：交接据此给刚从账本认出的那一轮起步时间");
      const offlineChat = new RemoteChatService({
        exec: () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host x port 22: Connection timed out", timedOut: false, spawnError: null }),
        loadConfig: () => Promise.resolve(makeConfig(null)),
        getSnapshot: () => rig.snapshot,
        requestSidebarSync: () => undefined,
      });
      assert.equal((await offlineChat.turnOutcome(ref, sent.turnId)).state, "unreachable");
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("交给互联电脑：账本里这条会话起过哪几轮（turnStarts）", { skip: POSIX_ONLY }, () => {
  const offlineExec = () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host x port 22: Connection timed out", timedOut: false, spawnError: null });

  test("还没起过 → 读全了的空列表；起了一轮 → 有它；连不上 → unreachable（不当成没起过）", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const ref = refOf(rig, SID);
      assert.deepEqual(await rig.chat.turnStarts(ref), { kind: "listed", turns: [], attempts: [], windowAge: null, exhaustive: true, requestIds: true });
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "交接", byAgent: true, requestId: "5e5e5e5e-0000-4000-8000-000000000001" });
      assert.ok(sent.started, JSON.stringify(sent));
      const listed = await rig.chat.turnStarts(ref);
      assert.equal(listed.kind, "listed");
      if (listed.kind === "listed") assert.deepEqual(listed.turns, [{ turnId: sent.turnId, notStarted: null, requestId: "5e5e5e5e-0000-4000-8000-000000000001" }], "发送带的请求 id 记进了 start 行、原样回来");
      const plain = await rig.chat.turnStarts(refOf(rig, SID2));
      assert.ok(plain.kind === "listed" && plain.turns.length === 0);
      const offlineChat = new RemoteChatService({ exec: offlineExec, loadConfig: () => Promise.resolve(makeConfig(null)), getSnapshot: () => rig.snapshot, requestSidebarSync: () => undefined });
      assert.equal((await offlineChat.turnStarts(ref)).kind, "unreachable");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("不看会话文件、不按名册筛：start 早过了 60 秒、没有会话文件、起的人不在名册里，照样列出来", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const shared = join(rig.rig.home, ".orbita-shared");
      await mkdir(shared, { recursive: true, mode: 0o700 });
      const old = Date.now() - 10 * 60_000;
      await writeFile(join(shared, "ledger.jsonl"), `${JSON.stringify({ t: old, sessionId: SID, turnId: "0123456789ab", kind: "start", by: { id: testPersonId("z") }, cwd: rig.workDir, title: "" })}\n`, { mode: 0o600 });
      const listed = await rig.chat.turnStarts(refOf(rig, SID));
      assert.equal(listed.kind, "listed");
      if (listed.kind === "listed") assert.deepEqual(listed.turns, [{ turnId: "0123456789ab", notStarted: null, requestId: null }], "老助手记下的 start 行没有请求 id");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("账本读不了 → unknown（不当成空）；账本只读了尾部 → windowAge 说尾部最早那一笔距今多久", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const shared = join(rig.rig.home, ".orbita-shared");
      await mkdir(shared, { recursive: true, mode: 0o700 });
      const ledger = join(shared, "ledger.jsonl");
      const filler = `${JSON.stringify({ t: Date.now() - 3_600_000, sessionId: SID2, turnId: "000000000001", kind: "start", by: { id: ME_ID }, cwd: "", title: "x".repeat(900) })}\n`;
      await writeFile(ledger, filler.repeat(Math.ceil((4 * 1024 * 1024 + 4096) / filler.length)), { mode: 0o600 });
      const truncated = await rig.chat.turnStarts(refOf(rig, SID));
      assert.equal(truncated.kind, "listed");
      if (truncated.kind === "listed") {
        assert.ok(truncated.windowAge !== null && truncated.windowAge >= 3_500_000 && truncated.windowAge < 3_700_000, String(truncated.windowAge));
        assert.deepEqual(truncated.turns, []);
      }
      await rm(ledger);
      await mkdir(ledger);
      const unreadable = await rig.chat.turnStarts(refOf(rig, SID));
      assert.equal(unreadable.kind, "unknown");
      if (unreadable.kind === "unknown") assert.match(unreadable.detail, /ledger\.jsonl/);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("发出去了、账本里还没有 start 的那一次：留了 .err 是起不来（带原因）；没有包装进程、过了 60 秒是起不来；刚写下的是还在起", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const runs = join(rig.rig.home, ".orbita-shared", "runs", SID);
      await mkdir(runs, { recursive: true, mode: 0o700 });
      const past = new Date(Date.now() - 5 * 60_000);
      await writeFile(join(runs, "00000000000a.json"), "{}");
      await writeFile(join(runs, "00000000000a.err"), "claude not found (tried PATH)");
      await writeFile(join(runs, "00000000000b.json"), "{}");
      await writeFile(join(runs, "00000000000b.log"), "Traceback (most recent call last):\nOSError: boom\n");
      await utimes(join(runs, "00000000000b.json"), past, past);
      await writeFile(join(runs, "00000000000c.json"), "{}");
      const listed = await rig.chat.turnStarts(refOf(rig, SID));
      assert.equal(listed.kind, "listed");
      if (listed.kind !== "listed") return;
      const failed = listed.attempts.map((attempt) => attempt.failed);
      assert.equal(listed.attempts.length, 3);
      assert.ok(failed.includes("claude not found (tried PATH)"), JSON.stringify(failed));
      assert.ok(failed.includes("the turn runner never recorded a start: OSError: boom"), JSON.stringify(failed));
      assert.ok(failed.includes(null), "刚写下的那一次还在起");
      const stale = listed.attempts.find((attempt) => attempt.failed?.includes("boom") === true);
      assert.ok(stale !== undefined && stale.age >= 5 * 60_000 - 5_000);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("start 行坏了、包装进程却起来了（.started 在 / pid 还活着）：attempts 说起了、不说没起来；带着请求 id 的那一笔认成起了，不判 not-started", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const shared = join(rig.rig.home, ".orbita-shared");
      const runs = join(shared, "runs", SID);
      await mkdir(runs, { recursive: true, mode: 0o700 });
      const request = "5e5e5e5e-0000-4000-8000-00000000000d";
      const past = new Date(Date.now() - 5 * 60_000);
      await writeFile(join(shared, "ledger.jsonl"), `{"t": ${String(past.getTime())}, "sessionId": "${SID}", "turnId": "00000000000d", "kind": "sta\n`, { mode: 0o600 });
      await writeFile(join(runs, "00000000000d.json"), JSON.stringify({ sessionId: SID, turnId: "00000000000d", requestId: request }));
      await writeFile(join(runs, "00000000000d.started"), "");
      await writeFile(join(runs, "00000000000d.log"), "");
      await writeFile(join(runs, "00000000000e.json"), "{}");
      await writeFile(join(runs, "00000000000e.pid"), JSON.stringify({ pid: process.pid, pgid: process.pid, turnId: "00000000000e" }));
      for (const name of ["00000000000d.json", "00000000000e.json"]) await utimes(join(runs, name), past, past);
      const listed = await rig.chat.turnStarts(refOf(rig, SID));
      assert.equal(listed.kind, "listed");
      if (listed.kind !== "listed") return;
      assert.deepEqual(listed.turns, [], "坏的那一行不算 start");
      const byId = new Map(listed.attempts.map((attempt) => [attempt.turnId, attempt]));
      assert.deepEqual(
        { ...byId.get("00000000000d"), age: 0 },
        { age: 0, failed: null, requestId: request, turnId: "00000000000d", started: true },
        ".started 在：是起了，不是「never recorded a start」",
      );
      assert.equal(byId.get("00000000000e")?.started, true, "pid 还活着：是起了");
      assert.equal(byId.get("00000000000e")?.failed, null);
      const age = 6 * 60_000;
      assert.deepEqual(judgeStart(listed, { after: null, requestId: request }, age), { kind: "started", turnId: "00000000000d" });
      assert.notEqual(judgeStart(listed, { after: "0123456789ab" }, age).kind, "not-started", "认不出是哪一笔的：说不准，也不是没起来");
      assert.notEqual(judgeStart({ ...listed, attempts: listed.attempts.map((attempt) => ({ ...attempt, started: false })) }, { after: "0123456789ab" }, age).kind, "not-started", "老客户端只看 failed：一样不是没起来");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("老助手没有 turn-starts：有会话文件时从 transcript 的账本回合认，但不算读全（exhaustive = false）；没有会话文件 → unknown", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const exec = (request: Parameters<typeof rig.rig.exec>[0]) =>
        helperRequestOf(request)?.cmd === "turn-starts"
          ? Promise.resolve({ code: 0, stdout: `${JSON.stringify({ ok: false, error: { code: "unknown-command", message: "unknown cmd: turn-starts" } })}\n`, stderr: "", timedOut: false, spawnError: null })
          : rig.rig.exec(request);
      const old = new RemoteChatService({ exec, loadConfig: () => Promise.resolve(rig.config), getSnapshot: () => rig.snapshot, requestSidebarSync: () => undefined });
      const shared = join(rig.rig.home, ".orbita-shared");
      await mkdir(shared, { recursive: true, mode: 0o700 });
      await writeFile(join(shared, "ledger.jsonl"), `${JSON.stringify({ t: Date.now() - 10 * 60_000, sessionId: SID, turnId: "0123456789ab", kind: "start", by: { id: ME_ID }, cwd: rig.workDir, title: "" })}\n`, { mode: 0o600 });
      const blind = await old.turnStarts(refOf(rig, SID));
      assert.equal(blind.kind, "unknown");
      await appendSessionLines(rig, SID, [{ type: "user", message: { role: "user", content: "hi" } }]);
      const seen = await old.turnStarts(refOf(rig, SID));
      assert.deepEqual(seen, { kind: "listed", turns: [{ turnId: "0123456789ab", notStarted: null, requestId: null }], attempts: [], windowAge: null, exhaustive: false, requestIds: false });
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("turnStarts 的上限：裁掉了的就不算看全（真的助手、摆好的账本与 runs/）", { skip: POSIX_ONLY }, () => {
  const MINE = "5e5e5e5e-0000-4000-8000-0000000000c1";
  const PRIOR = "0000000000a0";
  const OURS = "0000000000a1";
  const hex = (n: number): string => n.toString(16).padStart(12, "0");
  const startLine = (t: number, turnId: string, requestId?: string): string =>
    JSON.stringify({ t, sessionId: SID, turnId, kind: "start", by: { id: ME_ID }, cwd: "", title: "", ...(requestId !== undefined ? { requestId } : {}) });
  const endLine = (t: number, turnId: string): string => JSON.stringify({ t, sessionId: SID, turnId, kind: "turn", error: null });
  const ask = { first: HANDOFF_SENDING_GRACE_MS / 2, second: HANDOFF_SENDING_GRACE_MS * 2 };

  /** 这条会话：更早的一轮、这一笔起的那一轮（5 分钟前发出）、之后又起了 later 轮；回发出的时刻。本机那一问的 age 在回答到了之后量，跟真的一样不比那边量的短 */
  async function ledgerWithLater(rig: Awaited<ReturnType<typeof makeChatRig>>, later: number): Promise<number> {
    const shared = join(rig.rig.home, ".orbita-shared");
    await mkdir(shared, { recursive: true, mode: 0o700 });
    const sentAt = Date.now() - 5 * 60_000;
    const lines = [startLine(sentAt - 60_000, PRIOR), endLine(sentAt - 59_000, PRIOR), startLine(sentAt + 1_000, OURS, MINE), endLine(sentAt + 2_000, OURS)];
    for (let i = 0; i < later; i += 1) lines.push(startLine(sentAt + 10_000 + i * 100, hex(0x100 + i)), endLine(sentAt + 10_050 + i * 100, hex(0x100 + i)));
    await writeFile(join(shared, "ledger.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
    return sentAt;
  }

  for (const later of [201, 200, 199]) {
    test(`这一笔之后同一会话又起了 ${String(later)} 轮：带着请求 id 问，那一轮照样回来、认成起了；不带 id 问，裁掉了就压低 windowAge，凭 id 判也只是说不准`, async () => {
      const rig = await makeChatRig({ fakeClaudeSleep: "0" });
      try {
        const sentAt = await ledgerWithLater(rig, later);
        const sending = { after: PRIOR, requestId: MINE };
        const asked = await rig.chat.turnStarts(refOf(rig, SID), MINE);
        let age = Date.now() - sentAt;
        assert.equal(asked.kind, "listed");
        if (asked.kind !== "listed") return;
        assert.equal(asked.windowAge, null, "问的那一笔哪儿都看过了");
        assert.deepEqual(asked.turns.find((turn) => turn.turnId === OURS), { turnId: OURS, notStarted: null, requestId: MINE });
        for (const at of [ask.first, ask.second]) assert.deepEqual(judgeStart(asked, sending, age + at), { kind: "started", turnId: OURS });
        const plain = await rig.chat.turnStarts(refOf(rig, SID));
        age = Date.now() - sentAt;
        assert.equal(plain.kind, "listed");
        if (plain.kind !== "listed") return;
        assert.equal(plain.turns.length, Math.min(200, later + 2));
        const cut = later + 2 > 200;
        assert.equal(plain.turns.some((turn) => turn.turnId === OURS), later + 1 <= 200);
        if (later + 1 > 200) assert.ok(plain.windowAge !== null && plain.windowAge < age, `裁到了这一笔：${String(plain.windowAge)}`);
        else if (cut) assert.ok(plain.windowAge !== null && plain.windowAge >= age, `只裁掉更早的那一轮：窗口仍盖到发出的时候，${String(plain.windowAge)}`);
        else assert.equal(plain.windowAge, null);
        for (const at of [ask.first, ask.second]) {
          const verdict = judgeStart(plain, sending, age + at);
          if (later + 1 > 200) assert.equal(verdict.kind, "undecided", `裁掉了：第 ${at === ask.first ? "一" : "二"} 问说不准，不判没起来`);
          else assert.deepEqual(verdict, { kind: "started", turnId: OURS });
        }
      } finally {
        await rig.rig.cleanup();
      }
    });
  }

  for (const count of [21, 20, 19]) {
    test(`还没记下 start 的 ${String(count)} 次（上限 20）：这一笔是最早的那次；裁掉了就压低 windowAge，两问都说不准；没裁掉就认出它起了`, async () => {
      const rig = await makeChatRig({ fakeClaudeSleep: "0" });
      try {
        const runs = join(rig.rig.home, ".orbita-shared", "runs", SID);
        await mkdir(runs, { recursive: true, mode: 0o700 });
        const oursAt = new Date(Date.now() - 3 * 60_000);
        await writeFile(join(runs, `${OURS}.json`), JSON.stringify({ sessionId: SID, turnId: OURS, requestId: MINE }));
        await writeFile(join(runs, `${OURS}.started`), "");
        await utimes(join(runs, `${OURS}.json`), oursAt, oursAt);
        for (let i = 0; i < count - 1; i += 1) {
          const turnId = hex(0x200 + i);
          const at = new Date(Date.now() - 60_000 - i * 1_000);
          await writeFile(join(runs, `${turnId}.json`), JSON.stringify({ sessionId: SID, turnId, requestId: `5e5e5e5e-0000-4000-8000-${hex(0x200 + i)}` }));
          await writeFile(join(runs, `${turnId}.err`), "claude not found (tried PATH)");
          await utimes(join(runs, `${turnId}.json`), at, at);
        }
        const listed = await rig.chat.turnStarts(refOf(rig, SID), MINE);
        assert.equal(listed.kind, "listed");
        if (listed.kind !== "listed") return;
        const age = Date.now() - oursAt.getTime() + 1_000;
        assert.equal(listed.attempts.length, Math.min(count, 20));
        const sending = { after: PRIOR, requestId: MINE };
        if (count > 20) {
          assert.ok(listed.windowAge !== null && listed.windowAge < age, String(listed.windowAge));
          for (const at of [ask.first, ask.second]) assert.equal(judgeStart(listed, sending, age + at).kind, "undecided");
        } else {
          assert.equal(listed.windowAge, null);
          for (const at of [ask.first, ask.second]) assert.deepEqual(judgeStart(listed, sending, age + at), { kind: "started", turnId: OURS });
        }
      } finally {
        await rig.rig.cleanup();
      }
    });
  }

  test("老助手的回答（没有 windowAll，200 轮里没有这一笔）：windowAge 当 0，两问都说不准，不判没起来；新助手同样的账本凭 id 认出", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const sentAt = await ledgerWithLater(rig, 200);
      const stripped = async (request: Parameters<typeof rig.rig.exec>[0]) => {
        if (helperRequestOf(request)?.cmd !== "turn-starts") return rig.rig.exec(request);
        const result = await rig.rig.exec({ ...request, stdin: request.stdin?.replace(`,"requestId":"${MINE}"`, "") });
        const old = JSON.parse(result.stdout) as { ok: boolean; data: Record<string, unknown> };
        delete old.data["windowAll"];
        old.data["windowAge"] = null;
        return { ...result, stdout: `${JSON.stringify(old)}\n` };
      };
      const older = new RemoteChatService({ exec: stripped, loadConfig: () => Promise.resolve(rig.config), getSnapshot: () => rig.snapshot, requestSidebarSync: () => undefined });
      const answer = await older.turnStarts(refOf(rig, SID), MINE);
      const age = Date.now() - sentAt;
      assert.equal(answer.kind, "listed");
      if (answer.kind !== "listed") return;
      assert.equal(answer.windowAge, 0);
      assert.equal(answer.turns.some((turn) => turn.turnId === OURS), false);
      const sending = { after: PRIOR, requestId: MINE };
      for (const at of [ask.first, ask.second]) assert.equal(judgeStart(answer, sending, age + at).kind, "undecided");
      assert.deepEqual(judgeStart(await rig.chat.turnStarts(refOf(rig, SID), MINE), sending, age + ask.second), { kind: "started", turnId: OURS });
    } finally {
      await rig.rig.cleanup();
    }
  });

  /**
   * 两道上限一起压窗口：近的那道是 near、远的是 far（都是那边的钟上距今多久），这一笔发在两者之间。
   * 窗口取近的那道：过了宽限的第一问、第二问都说不准；取远的那道就会判成没起来
   */
  const MIN = 60_000;
  const between = { near: 4 * MIN, sent: 6 * MIN, far: 10 * MIN };
  const sendingAsk = [between.sent, between.sent + MIN];
  const sendingOf = { after: PRIOR, requestId: MINE };

  async function failedAttempts(rig: Awaited<ReturnType<typeof makeChatRig>>, youngest: number, oldestAge: number): Promise<void> {
    const runs = join(rig.rig.home, ".orbita-shared", "runs", SID);
    await mkdir(runs, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 21; i += 1) {
      const turnId = hex(0x300 + i);
      const at = new Date(youngest - (i === 20 ? oldestAge : MIN + i * 1_000));
      await writeFile(join(runs, `${turnId}.json`), JSON.stringify({ sessionId: SID, turnId }));
      await writeFile(join(runs, `${turnId}.err`), "claude not found (tried PATH)");
      await utimes(join(runs, `${turnId}.json`), at, at);
    }
  }

  async function tailFiller(age: number): Promise<string> {
    const filler = `${JSON.stringify({ t: Date.now() - age, sessionId: SID2, turnId: "000000000001", kind: "start", by: { id: ME_ID }, cwd: "", title: "x".repeat(900) })}\n`;
    return filler.repeat(Math.ceil((4 * 1024 * 1024 + 4096) / filler.length));
  }

  function assertBetween(answer: Awaited<ReturnType<RemoteChatService["turnStarts"]>>): void {
    assert.equal(answer.kind, "listed");
    if (answer.kind !== "listed") return;
    assert.equal(answer.turns.some((turn) => turn.requestId === MINE), false);
    for (const age of sendingAsk) {
      assert.ok(age > HANDOFF_SENDING_GRACE_MS && age < between.far);
      assert.equal(judgeStart(answer, sendingOf, age).kind, "undecided", `发出去 ${String(age / MIN)} 分钟的那一问：说不准，不判没起来`);
    }
    assert.ok(answer.windowAge !== null && answer.windowAge >= between.near - 5_000 && answer.windowAge < between.sent, `窗口取近的那道：${String(answer.windowAge)}`);
  }

  test("两道上限（attempts 20 次 + 轮数 200，不带 id 问）：这一笔起的那次在 4～10 分钟之间被裁掉——过了宽限的两问都说不准", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const now = Date.now();
      const shared = join(rig.rig.home, ".orbita-shared");
      await mkdir(shared, { recursive: true, mode: 0o700 });
      const lines = [startLine(now - between.far - 30_000, PRIOR)];
      for (let i = 0; i < 200; i += 1) lines.push(startLine(now - 2 * MIN + i * 100, hex(0x100 + i)), endLine(now - 2 * MIN + i * 100 + 50, hex(0x100 + i)));
      await writeFile(join(shared, "ledger.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
      await failedAttempts(rig, now, between.near);
      const runs = join(shared, "runs", SID);
      const oursAt = new Date(now - between.sent + 30_000);
      await writeFile(join(runs, `${OURS}.json`), JSON.stringify({ sessionId: SID, turnId: OURS, requestId: MINE }));
      await writeFile(join(runs, `${OURS}.started`), "");
      await utimes(join(runs, `${OURS}.json`), oursAt, oursAt);
      const answer = await rig.chat.turnStarts(refOf(rig, SID));
      assertBetween(answer);
      if (answer.kind === "listed") {
        assert.equal(answer.attempts.length, 20);
        assert.equal(answer.attempts.some((entry) => entry.turnId === OURS), false, "这一笔起的那次被 attempts 上限裁掉了");
      }
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("两道上限（账本只读尾部 4 MiB + attempts 20 次）：这一笔的 start 在尾窗之前，窗口 4 分钟、attempts 裁到 10 分钟——过了宽限的两问都说不准", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const now = Date.now();
      const shared = join(rig.rig.home, ".orbita-shared");
      await mkdir(shared, { recursive: true, mode: 0o700 });
      const head = `${startLine(now - between.sent + 30_000, OURS, MINE)}\n${endLine(now - between.sent + 31_000, OURS)}\n`;
      await writeFile(join(shared, "ledger.jsonl"), head + (await tailFiller(between.near)), { mode: 0o600 });
      await failedAttempts(rig, now, between.far);
      assertBetween(await rig.chat.turnStarts(refOf(rig, SID), MINE));
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("两道上限（账本只读尾部 4 MiB + 轮数 200，不带 id 问）：尾窗盖到 10 分钟前，这一笔起的那一轮被轮数上限裁掉——过了宽限的两问都说不准", async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const now = Date.now();
      const shared = join(rig.rig.home, ".orbita-shared");
      await mkdir(shared, { recursive: true, mode: 0o700 });
      const lines = [startLine(now - between.near - 30_000, OURS, MINE), endLine(now - between.near - 29_000, OURS)];
      for (let i = 0; i < 200; i += 1) lines.push(startLine(now - 2 * MIN + i * 100, hex(0x100 + i)), endLine(now - 2 * MIN + i * 100 + 50, hex(0x100 + i)));
      await writeFile(join(shared, "ledger.jsonl"), (await tailFiller(between.far)) + `${lines.join("\n")}\n`, { mode: 0o600 });
      assertBetween(await rig.chat.turnStarts(refOf(rig, SID)));
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("turnStarts / turnOutcome：设置里没有那台", () => {
  const ref = { host: "本地扮演的服务器", dir: "/srv/x", sessionId: SID };
  const noExec = () => Promise.reject(new Error("must not connect"));
  test("remote.json 读得清楚、里面没有它 → gone；读不清楚或没给判断办法 → 当问不到，不收尾；互联关着 → 问不到、不连", async () => {
    const empty = () => Promise.resolve({ hosts: [], links: [] });
    const readable = new RemoteChatService({ exec: noExec, loadConfig: empty, readConfig: () => Promise.resolve({ state: "ok", config: { hosts: [], links: [] } }), getSnapshot: () => ({ workspaces: [] }), requestSidebarSync: () => undefined });
    assert.equal((await readable.turnStarts(ref)).kind, "gone");
    assert.equal((await readable.turnOutcome(ref, "0123456789ab")).state, "gone");
    const damaged = new RemoteChatService({ exec: noExec, loadConfig: empty, readConfig: () => Promise.resolve({ state: "damaged", keptAs: null, partial: { hosts: [], links: [] } }), getSnapshot: () => ({ workspaces: [] }), requestSidebarSync: () => undefined });
    assert.equal((await damaged.turnStarts(ref)).kind, "unreachable");
    assert.equal((await damaged.turnOutcome(ref, "0123456789ab")).state, "unreachable");
    const throwing = new RemoteChatService({ exec: noExec, loadConfig: empty, readConfig: () => Promise.reject(new Error("EACCES")), getSnapshot: () => ({ workspaces: [] }), requestSidebarSync: () => undefined });
    assert.equal((await throwing.turnStarts(ref)).kind, "unreachable");
    const off = new RemoteChatService({ exec: noExec, loadConfig: () => Promise.resolve(makeConfig(null)), getSnapshot: () => ({ workspaces: [] }), requestSidebarSync: () => undefined, interconnect: createInterconnectSwitch(false) });
    assert.equal((await off.turnStarts(ref)).kind, "unreachable");
  });

  test("找那台与读不读得清楚出自同一次读：读得出来的 JSON 里没它才是 gone；没有文件、坏了的、有读不出的条目、读完那一刻正好修好的都不是", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-config-readable-"));
    try {
      const path = join(dir, "remote.json");
      let reads = 0;
      let afterRead: (() => Promise<void>) | null = null;
      // 不论先读的是哪一份：头一次读完就修好
      const pause = async () => {
        const once = afterRead;
        afterRead = null;
        await once?.();
      };
      const service = new RemoteChatService({
        exec: noExec,
        loadConfig: async () => {
          reads += 1;
          const config = await loadRemoteConfig(path, () => undefined);
          await pause();
          return config;
        },
        readConfig: async () => {
          reads += 1;
          const read = await readRemoteConfigState(path, () => undefined);
          await pause();
          return read;
        },
        getSnapshot: () => ({ workspaces: [] }),
        requestSidebarSync: () => undefined,
      });
      const kind = async () => (await service.turnStarts(ref)).kind;
      assert.equal(await kind(), "unreachable", "no file: not known to be removed");
      await writeFile(path, JSON.stringify({ hosts: [], links: [] }));
      assert.equal(await kind(), "gone");
      await writeFile(path, "{ not json");
      assert.equal(await kind(), "unreachable");
      await writeFile(path, JSON.stringify({ hosts: [{ id: "h1", ssh: "x" }] }));
      assert.equal(await kind(), "unreachable", "an entry that does not parse may be that computer");
      await writeFile(path, "{ not json");
      afterRead = () => writeFile(path, JSON.stringify({ hosts: [], links: [] }));
      reads = 0;
      assert.equal(await kind(), "unreachable", "the read that found nothing was the damaged one");
      assert.equal(reads, 1);
      await writeFile(path, "{ not json");
      afterRead = () => writeFile(path, JSON.stringify({ hosts: [], links: [] }));
      reads = 0;
      assert.equal(await kind(), "unreachable", "second call, same interleaving");
      assert.equal(reads, 1);
      assert.equal(await kind(), "gone", "after the repair a clean read without it is gone");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("turnOutcome 的边角（验收补，2026-12-21）", () => {
  test("问的时候还没有快照 / remote.json 里没这台：当连不上（unreachable），不当这一轮失败", async () => {
    const ref = { host: "本地扮演的服务器", dir: "/srv/x", sessionId: SID };
    let execCalls = 0;
    const exec = () => {
      execCalls += 1;
      return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null });
    };
    const noSnapshot = new RemoteChatService({ exec, loadConfig: () => Promise.resolve(makeConfig(null)), getSnapshot: () => null, requestSidebarSync: () => undefined });
    assert.equal((await noSnapshot.turnOutcome(ref, "0123456789ab")).state, "unreachable");
    const noHost = new RemoteChatService({
      exec,
      loadConfig: () => Promise.resolve({ hosts: [], links: [] }),
      getSnapshot: () => ({ workspaces: [] }),
      requestSidebarSync: () => undefined,
    });
    assert.equal((await noHost.turnOutcome(ref, "0123456789ab")).state, "unreachable");
    assert.equal(execCalls, 0);
  });

  test("最后的 result 行比 256 KB 的尾窗还长：往前多读一段接起来，照样拿到完整的回答", { skip: POSIX_ONLY }, async () => {
    const rig = await makeChatRig({ fakeClaudeSleep: "0" });
    try {
      const claudePath = join(rig.rig.fakeBin, "claude");
      await writeFile(
        claudePath,
        [
          "#!/bin/sh",
          "cat > /dev/null",
          'echo \'{"type":"system","subtype":"init"}\'',
          "printf '%s' '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"BEGIN'",
          "head -c 400000 /dev/zero | tr '\\0' 'x'",
          "printf '%s\\n' '\\nORBITA-STATUS: done\"}'",
          "",
        ].join("\n"),
        "utf8",
      );
      const ref = refOf(rig, SID);
      const sent = await rig.chat.send({ ...ref, isNew: true, text: "交接", byAgent: true });
      assert.ok(sent.started, JSON.stringify(sent));
      let outcome: { state: string; failure?: unknown; finalText?: string | null } = { state: "running" };
      await waitFor(async () => {
        outcome = await rig.chat.turnOutcome(ref, sent.turnId);
        return outcome.state === "ended";
      }, 8000, "回合结束");
      assert.equal(outcome.failure, null);
      assert.equal(outcome.finalText?.length, "BEGIN".length + 400_000 + "\nORBITA-STATUS: done".length);
      assert.ok(outcome.finalText?.startsWith("BEGINxxx"));
      assert.ok(outcome.finalText?.endsWith("x\nORBITA-STATUS: done"));
    } finally {
      await rig.rig.cleanup();
    }
  });
});
