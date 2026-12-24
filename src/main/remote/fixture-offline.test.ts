/**
 * fixture 的「断开一段时间」（ORBITA_REMOTE_FIXTURE_OFFLINE）：环境变量怎么读、断开时侧栏 / 对话区 / 留言 / 设置怎么回、
 * 连回来整份换回在线的。单独一个文件（单独一个进程）：断开的时间段是模块里的状态
 */
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteReadResult } from "../../shared/remote-sessions.ts";
import {
  fixtureHostOffline,
  fixtureOfflineWindowFromEnv,
  RemoteChatFixture,
  remoteFixture,
  RemoteNotesFixture,
  RemoteSetupFixture,
  setFixtureOfflineWindow,
} from "./fixture.ts";

const MIN = 60_000;

afterEach(() => setFixtureOfflineWindow(null));

describe("fixtureOfflineWindowFromEnv", () => {
  test("「断开」或「断开,连回来」毫秒，从 now 算；写得不对 / 连回来不晚于断开 → 不断开", () => {
    assert.deepEqual(fixtureOfflineWindowFromEnv("5000", 1000), { from: 6000, until: null });
    assert.deepEqual(fixtureOfflineWindowFromEnv(" 5000 , 20000 ", 1000), { from: 6000, until: 21000 });
    assert.equal(fixtureOfflineWindowFromEnv(undefined, 1000), null);
    assert.equal(fixtureOfflineWindowFromEnv("", 1000), null);
    for (const bad of ["abc", "5000,1000", "5000,5000", "1,2,3", "-5", "5e3"]) assert.equal(fixtureOfflineWindowFromEnv(bad, 1000), null, bad);
  });
});

describe("断开的那段时间（满载场景）", () => {
  const T0 = Date.now();
  const window = { from: T0 + 10 * MIN, until: T0 + 30 * MIN };

  test("断开前在线；断开时 gpubox 的工作区照样列断开那一刻的那份（时刻停住、不说在跑 / 在等、副本不说主人在线），labbox 不受影响；连回来整份换回在线的", () => {
    setFixtureOfflineWindow(window);
    const before = remoteFixture("full", window.from - 1);
    assert.ok(before.workspaces.every((w) => w.connection.status === "online"));
    assert.ok(before.workspaces.flatMap((w) => w.sessions).some((s) => s.state === "running" || s.state === "waiting"));

    const during = remoteFixture("full", window.from + 5 * MIN);
    const gpubox = during.workspaces.filter((w) => w.host === "gpubox");
    const labbox = during.workspaces.filter((w) => w.host === "labbox");
    assert.ok(gpubox.length > 0 && labbox.length > 0);
    for (const w of gpubox) {
      assert.equal(w.connection.status, "offline");
      assert.ok(w.connection.status === "offline" && w.connection.syncedAt !== null && w.connection.syncedAt <= window.from);
      assert.ok(w.sessions.every((s) => s.state !== "running" && s.state !== "waiting"));
      assert.ok(w.sessions.every((s) => s.origin === undefined || !s.origin.ownerOnline));
    }
    assert.ok(labbox.every((w) => w.connection.status === "online"));
    // 同一批会话（没有凭空多出 / 少了），最后活动停在断开那一刻
    const frozen = remoteFixture("full", window.from);
    assert.deepEqual(
      gpubox.flatMap((w) => w.sessions.map((s) => [s.id, s.lastActiveAt])),
      frozen.workspaces.filter((w) => w.host === "gpubox").flatMap((w) => w.sessions.map((s) => [s.id, s.lastActiveAt])),
    );
    const later = remoteFixture("full", window.from + 15 * MIN).workspaces.filter((w) => w.host === "gpubox");
    assert.deepEqual(later.flatMap((w) => w.sessions.map((s) => s.lastActiveAt)), gpubox.flatMap((w) => w.sessions.map((s) => s.lastActiveAt)));

    const after = remoteFixture("full", window.until + 1);
    assert.ok(after.workspaces.every((w) => w.connection.status === "online"));
    assert.ok(after.workspaces.flatMap((w) => w.sessions).some((s) => s.state === "running"));
  });

  test("断开时：读 / 发 / 停 / 留言 / 起名 / 认领 / 新建与移除共享工作区 / 共享都回连不上；连回来照常", () => {
    // 断开的时间段从「现在」开始，类里的方法按 Date.now() 判断
    setFixtureOfflineWindow({ from: Date.now() - 1000, until: null });
    assert.ok(fixtureHostOffline("full", "gpubox", Date.now()));
    assert.ok(!fixtureHostOffline("full", "labbox", Date.now()));
    const snapshot = remoteFixture("full", Date.now());
    const generative = snapshot.workspaces.find((w) => w.name === "生成模型");
    assert.ok(generative !== undefined && generative.me !== null);
    const mine = generative.sessions.find((s) => s.author?.id === generative.me && s.origin === undefined);
    assert.ok(mine !== undefined);
    const ref = { host: mine.host, dir: mine.dir, sessionId: mine.id };

    const chat = new RemoteChatFixture("full");
    const read = chat.read(ref, undefined);
    assert.ok(!read.ok && read.failure === "offline");
    const sent = chat.send({ ...ref, isNew: false, text: "接着做" });
    assert.ok(!sent.started && "failure" in sent && sent.failure === "offline");
    const fresh = chat.send({ host: mine.host, dir: mine.dir, sessionId: "99999999-9999-4999-8999-999999999999", isNew: true, text: "新开" });
    assert.ok(!fresh.started && "failure" in fresh && fresh.failure === "offline", "在互联电脑上新开会话也回连不上");
    const stopped = chat.stop({ ...ref, turnId: "t1" });
    assert.ok(!stopped.stopped && stopped.reason === "offline");

    const notes = new RemoteNotesFixture("full", () => undefined);
    const posted = notes.post({ host: generative.host, workspaceId: generative.id, to: "everyone", text: "x", about: null });
    assert.equal(posted.ok ? "ok" : posted.failure, "offline");
    const note = generative.notes.items[0];
    assert.ok(note !== undefined);
    const marked = notes.update({ host: generative.host, workspaceId: generative.id, noteId: note.id, action: "done" });
    assert.equal(marked.ok ? "ok" : marked.failure, "offline");

    const setup = new RemoteSetupFixture("full", "full");
    const named = setup.setName({ computerId: "gpubox", name: "Alex" });
    assert.equal(named.ok ? "ok" : named.failure, "offline");
    const adopted = setup.adopt({ computerId: "gpubox", personId: "f".repeat(32) });
    assert.equal(adopted.ok ? "ok" : adopted.failure, "offline");
    assert.equal(setup.probe({ id: "gpubox" }).reachable, false);
    const added = setup.addWorkspace({ computerId: "gpubox", dir: "/home/dev/notes", name: "notes" });
    assert.equal(added.ok ? "ok" : added.failure, "offline");
    const removed = setup.removeWorkspace({ host: "gpubox", dir: generative.dir });
    assert.equal(removed.ok ? "ok" : removed.failure, "offline");
    const linked = setup.link({ localWorkspaceId: "local-1", computerId: "gpubox", cloudWorkspaceId: generative.id });
    assert.equal(linked.ok ? "ok" : linked.failure, "offline");
    // labbox 不受影响
    assert.equal(setup.probe({ id: "labbox" }).reachable, true);

    setFixtureOfflineWindow(null);
    const back = chat.read(ref, undefined);
    assert.ok(back.ok && back.records.length > 0);
  });

  test("有人看着的会话：断开时推一份连不上，连回来推一份整份（reset）", async () => {
    setFixtureOfflineWindow(null);
    const snapshot = remoteFixture("full", Date.now());
    const generative = snapshot.workspaces.find((w) => w.name === "生成模型");
    const mine = generative?.sessions.find((s) => s.author?.id === generative.me && s.origin === undefined && s.state === "idle");
    assert.ok(mine !== undefined);
    const chat = new RemoteChatFixture("full");
    const pushed: string[] = [];
    const stop = chat.watch({ host: mine.host, dir: mine.dir, sessionId: mine.id }, (result) => pushed.push(result.ok ? (result.reset ? "reset" : "more") : result.failure));
    try {
      assert.deepEqual(pushed, ["reset"]);
      setFixtureOfflineWindow({ from: Date.now() - 1, until: null });
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      assert.deepEqual(pushed, ["reset", "offline"]);
      setFixtureOfflineWindow(null);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      assert.deepEqual(pushed, ["reset", "offline", "reset"]);
    } finally {
      stop();
    }
  });
});

/** 跑着的回合的形状（同 fixture-readonly.test.ts）：没回结果的调用只能是最后一条，且后面不再写正文；在写的正文前面没有这一轮的工具调用 */
function assertRunningShape(read: RemoteReadResult, where: string): void {
  assert.ok(read.ok, where);
  if (read.turn === null) return;
  const records = read.records;
  const lastUser = records.findLastIndex((item) => item.role === "user");
  const answered = new Set(records.flatMap((item) => (item.role === "tool" ? [item.toolCallId] : [])));
  const writing = read.partial ?? null;
  const partial = writing !== null && (writing.text !== "" || writing.thinking !== "");
  assert.notEqual(writing?.stopped, true, `${where}: 在跑的回合带着「已停止」的半截`);
  records.forEach((item, index) => {
    if (item.role !== "assistant") return;
    for (const block of item.content) {
      if (block.type !== "toolCall" || answered.has(block.toolCallId)) continue;
      assert.equal(index, records.length - 1, `${where}: 没回结果的调用后面又有记录`);
      assert.equal(partial, false, `${where}: 没回结果的调用后面在写正文`);
    }
  });
  if (partial) {
    const calls = records.slice(lastUser + 1).some((item) => item.role === "assistant" && item.content.some((block) => block.type === "toolCall"));
    assert.equal(calls, false, `${where}: 在写的正文跟在这一轮的工具调用后面`);
  }
}

test("回合跑到一半断开、再连回来：连不上时不往下放；连回来推整份，回合照旧在跑、形状对（不读成被打断、没有「已停止」）", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  setFixtureOfflineWindow(null);
  const generative = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  const refOf = (prefix: string) => {
    const row = generative?.sessions.find((s) => s.title.startsWith(prefix));
    assert.ok(row !== undefined, prefix);
    return { host: row.host, dir: row.dir, sessionId: row.id };
  };
  const chat = new RemoteChatFixture("full");
  for (const [name, ref, start] of [
    ["我发话起的", refOf("整理附录 B 的引理编号"), true],
    ["已经在跑的", refOf("跑 CIFAR-10 记忆化实验"), false],
  ] as const) {
    setFixtureOfflineWindow(null);
    let turnId: string | null = null;
    if (start) {
      const sent = chat.send({ ...ref, isNew: false, text: "接着跑" });
      assert.ok("turnId" in sent && sent.started);
      turnId = sent.turnId;
    }
    const pushes: RemoteReadResult[] = [];
    const stop = chat.watch(ref, (result) => pushes.push(result));
    try {
      // 发出去的那句过 3 秒才落进会话文件（fixture 演真实的空档，2026-12-21）：等它落了再断开
      t.mock.timers.tick(1_500);
      t.mock.timers.tick(1_500);
      const before = chat.read(ref, undefined);
      assert.ok(before.ok && before.turn !== null, name);
      turnId ??= before.turn.turnId;
      const recordsBefore = before.records.length;
      setFixtureOfflineWindow({ from: Date.now(), until: Date.now() + 10_000 });
      for (let i = 0; i < 6; i++) t.mock.timers.tick(1_000);
      const during = pushes.filter((result) => !result.ok);
      assert.equal(during.length, 1, `${name}: 断开时推一份连不上`);
      assert.ok(during[0] !== undefined && !during[0].ok && during[0].failure === "offline");
      for (let i = 0; i < 6; i++) t.mock.timers.tick(1_000);
      // 连不上那一推之后的第一推：整份
      const back = pushes[pushes.findIndex((result) => !result.ok) + 1];
      assert.ok(back !== undefined && back.ok && back.reset, `${name}: 连回来推整份`);
      assert.equal(back.turn?.turnId, turnId, `${name}: 还是同一轮在跑`);
      assert.equal(back.records.length, recordsBefore, `${name}: 连不上时互联电脑那边看不到，不往下放`);
      assertRunningShape(back, `${name} 连回来`);
      for (let i = 0; i < 6; i++) {
        t.mock.timers.tick(1_500);
        assertRunningShape(chat.read(ref, undefined), `${name} 之后第 ${i + 1} 拍`);
      }
    } finally {
      stop();
    }
  }
});
