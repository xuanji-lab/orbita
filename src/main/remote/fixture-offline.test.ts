/**
 * fixture 的「断开一段时间」（ORBITA_REMOTE_FIXTURE_OFFLINE）：环境变量怎么读、断开时侧栏 / 对话区 / 留言 / 设置怎么回、
 * 连回来整份换回在线的。单独一个文件（单独一个进程）：断开的时间段是模块里的状态
 */
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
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
    assert.ok(!fresh.started && "failure" in fresh && fresh.failure === "offline", "在云电脑上新开会话也回连不上");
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
