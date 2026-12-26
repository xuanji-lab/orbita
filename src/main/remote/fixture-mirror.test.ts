import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteReadResult, RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { RemoteChatFixture, remoteFixture } from "./fixture.ts";

// 单独一个文件（单独一个进程）：fixture.test.ts 里移除共享工作区改的是模块里的名单，会把「生成模型」连同镜像行一起拿掉

test("fixture 的镜像会话：Sam Lee / 我另一台 / jordan（离线）各有，离线的不说在跑；读带同步状态；格式认不得 → unsupported-format", () => {
  const sessions = remoteFixture("full", Date.now()).workspaces.flatMap((w) => w.sessions);
  const mirrors = sessions.filter((s) => s.origin !== undefined);
  assert.deepEqual([...new Set(mirrors.map((s) => s.author?.name))].sort(), ["Alex Lin", "Ines", "Sam Lee", "jordan"]);
  for (const s of mirrors) {
    assert.match(s.origin?.linkId ?? "", /^lk-[0-9a-f]{16}$/);
    if (s.origin?.ownerOnline === false) assert.equal(s.state, "idle");
  }
  const jordan = mirrors.find((s) => s.author?.name === "jordan");
  assert.equal(jordan?.origin?.ownerOnline, false);
  const chat = new RemoteChatFixture("full");
  const running = mirrors.find((s) => s.title.startsWith("把采样器换成 DPM-Solver++"));
  assert.ok(running !== undefined && jordan !== undefined);
  assert.equal(running.state, "running");
  const ref = { host: running.host, dir: running.dir, sessionId: running.id };
  assert.equal(chat.readOnlyReason(ref), "mirror");
  const read = chat.read(ref, undefined);
  assert.ok(read.ok);
  assert.equal(read.mirror?.ownerOnline, true);
  assert.ok(read.records.some((r) => r.role === "user" && r.content.some((b) => b.type === "image" && b.data === "")));
  assert.ok(read.records.some((r) => Reflect.get(r, "omitted") === "too-large"));
  assert.ok(read.records.some((r) => r.role === "file-turn"));
  const offline = chat.read({ host: jordan.host, dir: jordan.dir, sessionId: jordan.id }, undefined);
  assert.equal(offline.ok ? offline.mirror?.ownerOnline : null, false);
  const unreadable = mirrors.find((s) => s.origin?.readable === false);
  assert.ok(unreadable !== undefined);
  const failed = chat.read({ host: unreadable.host, dir: unreadable.dir, sessionId: unreadable.id }, undefined);
  assert.equal(failed.ok ? "ok" : failed.failure, "unsupported-format");
  const cc = sessions.find((s) => s.origin === undefined && s.author?.name === "Alex Lin" && s.host === running.host);
  assert.ok(cc !== undefined);
  assert.equal(chat.readOnlyReason({ host: cc.host, dir: cc.dir, sessionId: cc.id }), null);
});

test("fixture 的镜像会话打开着时主人停止共享：打开的那份收到 missing，快照里没有它了并推给侧栏", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const snapshots: RemoteSnapshot[] = [];
  const chat = new RemoteChatFixture("full", (snapshot) => snapshots.push(snapshot));
  const ema = remoteFixture("full", Date.now())
    .workspaces.flatMap((w) => w.sessions)
    .find((s) => s.title.startsWith("试一下 EMA 衰减"));
  assert.ok(ema !== undefined);
  const ref = { host: ema.host, dir: ema.dir, sessionId: ema.id };
  const pushed: RemoteReadResult[] = [];
  const stop = chat.watch(ref, (result) => pushed.push(result));
  try {
    assert.equal(pushed[0]?.ok, true);
    t.mock.timers.tick(6_000);
    assert.equal(pushed.length, 1);
    t.mock.timers.tick(3_000);
    const last = pushed.at(-1);
    assert.equal(last?.ok === false ? last.failure : "ok", "missing");
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0]?.workspaces.flatMap((w) => w.sessions).some((s) => s.id === ema.id), false);
    t.mock.timers.tick(10_000);
    assert.equal(pushed.length, 2);
  } finally {
    stop();
  }
});

test("fixture 的归档副本：Sam Lee 两条、jordan（离线）一条、Ines（离线，只剩归档副本）两条，带 archived；照样能读", () => {
  const sessions = remoteFixture("full", Date.now()).workspaces.flatMap((w) => w.sessions);
  const archived = sessions.filter((s) => s.origin?.archived === true);
  assert.deepEqual(archived.map((s) => s.author?.name).sort(), ["Ines", "Ines", "Sam Lee", "Sam Lee", "jordan"]);
  const chat = new RemoteChatFixture("full");
  for (const s of archived) {
    const read = chat.read({ host: s.host, dir: s.dir, sessionId: s.id }, undefined);
    assert.equal(read.ok, true);
  }
});

test("fixture 的聊天副本：Sam Lee 共享了一条聊天、另一条经引用开给同伴，我另一台电脑也有一条；只读、读得出", () => {
  const sessions = remoteFixture("full", Date.now()).workspaces.flatMap((w) => w.sessions);
  const chats = sessions.filter((s) => s.origin?.chat === true);
  assert.deepEqual(chats.map((s) => s.author?.name).sort(), ["Alex Lin", "Sam Lee", "Sam Lee"]);
  assert.deepEqual(chats.filter((s) => s.origin?.referred === true).map((s) => s.author?.name), ["Sam Lee"]);
  assert.ok(sessions.some((s) => s.origin !== undefined && s.origin.chat === undefined), "智能体任务的副本不带聊天标记");
  const fixtureChat = new RemoteChatFixture("full");
  for (const s of chats) {
    const ref = { host: s.host, dir: s.dir, sessionId: s.id };
    assert.equal(fixtureChat.readOnlyReason(ref), "mirror");
    const read = fixtureChat.read(ref, undefined);
    assert.ok(read.ok);
    assert.ok(read.records.length >= 2);
  }
});

test("fixture 的共享聊天带工具活动：读附件、开网页、写进聊天文件夹，同伴只读地看得到；读附件的结果没有内容", () => {
  const sessions = remoteFixture("full", Date.now()).workspaces.flatMap((w) => w.sessions);
  const shared = sessions.find((s) => s.origin?.chat === true && s.title === "DDPM 和 score matching 到底差在哪");
  assert.ok(shared !== undefined);
  const fixtureChat = new RemoteChatFixture("full");
  const ref = { host: shared.host, dir: shared.dir, sessionId: shared.id };
  assert.equal(fixtureChat.readOnlyReason(ref), "mirror");
  const read = fixtureChat.read(ref, undefined);
  assert.ok(read.ok);
  const tools = read.records.filter((r) => r.role === "tool");
  assert.deepEqual(tools.map((r) => (r.role === "tool" ? r.toolName : "")), ["read_pdf", "browser_navigate", "write"]);
  const pdf = tools[0];
  assert.ok(pdf !== undefined && pdf.role === "tool");
  assert.ok(pdf.content.every((block) => block.type !== "text" || block.text === ""));
});
