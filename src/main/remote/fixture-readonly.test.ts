import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteReadResult } from "../../shared/remote-sessions.ts";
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

test("fixture 停下我起的回合：在写的半截回复留着、标 stopped；再发一句就换成新一轮在写的", () => {
  const generative = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  const row = generative?.sessions.find((s) => s.title.startsWith("整理附录 B 的引理编号"));
  assert.ok(row !== undefined);
  const ref = { host: row.host, dir: row.dir, sessionId: row.id };
  const chat = new RemoteChatFixture("full");
  const sent = chat.send({ ...ref, isNew: false, text: "把引理编号按出现顺序重排" });
  assert.ok("turnId" in sent && sent.started);
  assert.deepEqual(chat.stop({ ...ref, turnId: sent.turnId }), { stopped: true });
  const after = chat.read(ref, undefined);
  assert.ok(after.ok);
  assert.equal(after.turn, null);
  assert.equal(after.partial?.stopped, true);
  assert.equal(after.partial?.turnId, sent.turnId);
  assert.notEqual(after.partial?.text, "");
  const again = chat.send({ ...ref, isNew: false, text: "接着来" });
  assert.ok(again.started);
  const next = chat.read(ref, undefined);
  assert.ok(next.ok);
  assert.equal(next.partial?.stopped, undefined);
});

/**
 * 跑着的回合给界面的形状要是真实数据源会给的：在写的正文（partial）只能是这一轮的尾巴，且这一轮还没有工具调用——
 * 写在没回结果的调用后面，那个调用会被画成「被你打断」；写在工具之后，过程块会被当成「在回答」提前落定。
 * 没回结果的调用只能是最后一条记录（后面再有东西也会被判打断）。
 */
function assertRunningShape(read: RemoteReadResult, where: string): { partial: boolean; pending: boolean } {
  assert.ok(read.ok, where);
  if (read.turn === null) return { partial: false, pending: false };
  const records = read.records;
  const lastUser = records.findLastIndex((item) => item.role === "user");
  const turnRecords = records.slice(lastUser + 1);
  const answered = new Set(records.flatMap((item) => (item.role === "tool" ? [item.toolCallId] : [])));
  const writing = read.partial ?? null;
  const partial = writing !== null && (writing.text !== "" || writing.thinking !== "");
  let pending = false;
  records.forEach((item, index) => {
    if (item.role !== "assistant") return;
    for (const block of item.content) {
      if (block.type !== "toolCall" || answered.has(block.toolCallId)) continue;
      assert.equal(index, records.length - 1, `${where}: 没回结果的调用后面又有记录`);
      assert.equal(partial, false, `${where}: 没回结果的调用后面在写正文`);
      pending = true;
    }
  });
  if (partial) {
    const calls = turnRecords.some((item) => item.role === "assistant" && item.content.some((block) => block.type === "toolCall"));
    assert.equal(calls, false, `${where}: 在写的正文跟在这一轮的工具调用后面`);
  }
  return { partial, pending };
}

test("fixture 在跑的回合跨几拍看：不出现被打断的调用，在写的正文只在这一轮第一个工具之前（别人起的与我发话起的都一样）", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const generative = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  const refOf = (prefix: string) => {
    const row = generative?.sessions.find((s) => s.title.startsWith(prefix));
    assert.ok(row !== undefined, prefix);
    return { host: row.host, dir: row.dir, sessionId: row.id };
  };
  const chat = new RemoteChatFixture("full");

  // 已经在跑的那条：看 12 拍，每拍都对，且确实出现过「调用在跑」
  const running = refOf("跑 CIFAR-10 记忆化实验");
  let sawPending = false;
  const stopRunning = chat.watch(running, () => {
    sawPending = assertRunningShape(chat.read(running, undefined), "CIFAR").pending || sawPending;
  });
  for (let i = 0; i < 12; i++) t.mock.timers.tick(1_500);
  stopRunning();
  assert.equal(sawPending, true);

  // 我发话起的：从开场在写一直看到这一轮收尾
  const mine = refOf("整理附录 B 的引理编号");
  let sawPartial = false;
  const stopMine = chat.watch(mine, () => {
    sawPartial = assertRunningShape(chat.read(mine, undefined), "send").partial || sawPartial;
  });
  const sent = chat.send({ ...mine, isNew: false, text: "把引理编号按出现顺序重排" });
  assert.ok(sent.started);
  sawPartial = assertRunningShape(chat.read(mine, undefined), "send").partial || sawPartial;
  const turnOf = () => {
    const read = chat.read(mine, undefined);
    return read.ok ? read.turn : null;
  };
  for (let i = 0; i < 12 && turnOf() !== null; i++) t.mock.timers.tick(1_500);
  stopMine();
  const end = chat.read(mine, undefined);
  assert.ok(end.ok);
  assert.equal(end.turn, null);
  assert.equal(end.partial, null);
  assert.equal(sawPartial, true);
});
