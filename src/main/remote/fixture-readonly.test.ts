import { test } from "node:test";
import assert from "node:assert/strict";
import { RemoteChatFixture, remoteFixture } from "./fixture.ts";

// 单独一个文件（单独一个进程）：fixture.test.ts 里移除共享工作区改的是模块里的名单

test("fixture 也只让开会话的人接着聊：别人的、未署名的只读；我的照常；新开的不拦", () => {
  const workspaces = remoteFixture("full", Date.now()).workspaces;
  const generative = workspaces.find((w) => w.name === "生成模型");
  assert.ok(generative !== undefined && generative.me !== null);
  const byTitle = (prefix: string) => generative.sessions.find((s) => s.title.startsWith(prefix));
  const chat = new RemoteChatFixture("full");
  const reason = (prefix: string): string | null => {
    const row = byTitle(prefix);
    assert.ok(row !== undefined, prefix);
    return chat.readOnlyReason({ host: row.host, dir: row.dir, sessionId: row.id });
  };
  // Sam Lee 的（逐字在跑的那条、停在等他的那条）、未署名的：只读
  assert.equal(reason("把 U-Net 换成 DiT-S"), "not-mine");
  assert.equal(reason("确认最近邻用 DINOv2"), "not-mine");
  assert.equal(reason("Resume: fix flaky test"), "not-mine");
  // 我的：能发能停
  assert.equal(reason("跑 CIFAR-10 记忆化实验"), null);
  assert.equal(reason("推第 3 节的泛化界"), null);
  // 镜像照旧
  assert.equal(reason("把采样器换成 DPM-Solver++"), "mirror");
  // 新开（快照里还没有）
  assert.equal(chat.readOnlyReason({ host: generative.host, dir: generative.dir, sessionId: "0f0f0f0f-0000-4000-8000-000000000000" }), null);
});

test("fixture 的侧栏数据：没有「谁在让它干活 / 最后一轮谁发的」；等我的只有我开的那条；Sam Lee 那条对话里只有他发的话", () => {
  const sessions = remoteFixture("full", Date.now()).workspaces.flatMap((w) => w.sessions.map((s) => ({ s, me: w.me })));
  for (const { s } of sessions) {
    assert.equal(Object.hasOwn(s, "drivenBy"), false);
    assert.equal(Object.hasOwn(s, "lastDrivenBy"), false);
  }
  const waitingMine = sessions.filter(({ s, me }) => s.state === "waiting" && s.origin === undefined && me !== null && s.author?.id === me);
  assert.deepEqual(
    waitingMine.map(({ s }) => s.title),
    ["推第 3 节的泛化界：把 score matching 误差拆成两项"],
  );
  const dino = sessions.find(({ s }) => s.title.startsWith("确认最近邻用 DINOv2"))?.s;
  assert.ok(dino !== undefined);
  const read = new RemoteChatFixture("full").read({ host: dino.host, dir: dino.dir, sessionId: dino.id }, undefined);
  assert.ok(read.ok);
  assert.deepEqual([...new Set(read.authors.map((a) => a.author?.name))], ["Sam Lee"]);
});

test("offline 场景（演「睡醒后连不上、先看缓存」）：侧栏先是睡前那份（平常那组、一律空闲）；打开任何一条都读成连不上，侧栏随之变成连不上；别人的照旧只读", () => {
  const typical = remoteFixture("typical", Date.now()).workspaces;
  const before = remoteFixture("offline", Date.now()).workspaces;
  assert.deepEqual(
    before.map((w) => w.sessions.map((s) => s.id)),
    typical.map((w) => w.sessions.map((s) => s.id)),
  );
  assert.ok(before.every((w) => w.connection.status === "online"));
  assert.ok(before.flatMap((w) => w.sessions).every((s) => s.state === "idle"));
  const pushed: string[] = [];
  const chat = new RemoteChatFixture("offline", (snapshot) => pushed.push(snapshot.workspaces.map((w) => w.connection.status).join()));
  const row = before.flatMap((w) => w.sessions)[0];
  assert.ok(row !== undefined);
  const result = chat.read({ host: row.host, dir: row.dir, sessionId: row.id }, undefined);
  assert.ok(!result.ok && result.failure === "offline");
  assert.deepEqual(pushed, ["offline"], "读发现连不上：侧栏推一份「连不上」");
  chat.read({ host: row.host, dir: row.dir, sessionId: row.id }, undefined);
  assert.equal(pushed.length, 1, "只推一次");
  const after = remoteFixture("offline", Date.now()).workspaces;
  assert.ok(after.every((w) => w.connection.status === "offline"));
  const sams = before.flatMap((w) => w.sessions).find((s) => s.author !== null && s.author.name === "Sam Lee" && s.origin === undefined);
  assert.ok(sams !== undefined);
  assert.equal(chat.readOnlyReason({ host: sams.host, dir: sams.dir, sessionId: sams.id }), "not-mine");
});
