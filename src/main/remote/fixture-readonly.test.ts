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

test("offline 场景：侧栏照样列两小时前同步到的那份（平常那组、连不上、一律不说在跑 / 在等，时刻停在那时）；打开任何一条都读成连不上；发 / 停回连不上；别人的照旧只读", () => {
  const now = Date.now();
  const typical = remoteFixture("typical", now).workspaces;
  const offline = remoteFixture("offline", now).workspaces;
  assert.deepEqual(
    offline.map((w) => w.sessions.map((s) => s.id)),
    typical.map((w) => w.sessions.map((s) => s.id)),
  );
  for (const w of offline) {
    assert.equal(w.connection.status, "offline");
    assert.ok(w.connection.status === "offline" && w.connection.syncedAt !== null && Math.abs(now - 2 * 60 * 60_000 - w.connection.syncedAt) < 60_000);
  }
  assert.ok(offline.flatMap((w) => w.sessions).every((s) => s.state === "idle"));
  // 时刻停在同步那一刻：过一会儿再拼，最后活动与上次同步都不跟着走
  const later = remoteFixture("offline", now + 10 * 60_000).workspaces;
  assert.deepEqual(
    later.flatMap((w) => w.sessions.map((s) => s.lastActiveAt)),
    offline.flatMap((w) => w.sessions.map((s) => s.lastActiveAt)),
  );
  assert.deepEqual(later[0]?.connection.status === "offline" && later[0].connection.syncedAt, offline[0]?.connection.status === "offline" && offline[0].connection.syncedAt);
  const chat = new RemoteChatFixture("offline");
  const mine = offline.flatMap((w) => w.sessions).find((s) => s.author !== null && s.author.name === "Alex Lin");
  assert.ok(mine !== undefined);
  const ref = { host: mine.host, dir: mine.dir, sessionId: mine.id };
  const result = chat.read(ref, undefined);
  assert.ok(!result.ok && result.failure === "offline");
  const sent = chat.send({ ...ref, isNew: false, text: "接着做" });
  assert.ok(!sent.started && "failure" in sent && sent.failure === "offline");
  const stopped = chat.stop({ ...ref, turnId: "t1" });
  assert.ok(!stopped.stopped && stopped.reason === "offline");
  const sams = offline.flatMap((w) => w.sessions).find((s) => s.author !== null && s.author.name === "Sam Lee" && s.origin === undefined);
  assert.ok(sams !== undefined);
  assert.equal(chat.readOnlyReason({ host: sams.host, dir: sams.dir, sessionId: sams.id }), "not-mine");
});

test("fixture 停下我起的回合：在写的半截回复留着、标 stopped；再发一句就换成新一轮在写的", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const generative = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  const row = generative?.sessions.find((s) => s.title.startsWith("整理附录 B 的引理编号"));
  assert.ok(row !== undefined);
  const ref = { host: row.host, dir: row.dir, sessionId: row.id };
  const chat = new RemoteChatFixture("full");
  const sent = chat.send({ ...ref, isNew: false, text: "把引理编号按出现顺序重排" });
  assert.ok("turnId" in sent && sent.started);
  // 用户那一行与开场那句过几秒才出现（同真实一支，2026-12-21）：等它们出来再停
  t.mock.timers.tick(3_000);
  assert.ok(chat.read(ref, undefined).ok);
  assert.deepEqual(chat.stop({ ...ref, turnId: sent.turnId }), { stopped: true });
  const after = chat.read(ref, undefined);
  assert.ok(after.ok);
  assert.equal(after.turn, null);
  assert.equal(after.partial?.stopped, true);
  assert.equal(after.partial?.turnId, sent.turnId);
  assert.notEqual(after.partial?.text, "");
  const again = chat.send({ ...ref, isNew: false, text: "接着来" });
  assert.ok(again.started);
  t.mock.timers.tick(3_000);
  const next = chat.read(ref, undefined);
  assert.ok(next.ok);
  assert.equal(next.partial?.stopped, undefined);
});

test("fixture 发出去之后：回合马上在跑，用户那一行过几秒才落进记录；还没落就停了，那一行就不会再来", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const generative = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  const row = generative?.sessions.find((s) => s.title.startsWith("整理附录 B 的引理编号"));
  assert.ok(row !== undefined);
  const ref = { host: row.host, dir: row.dir, sessionId: row.id };
  const chat = new RemoteChatFixture("full");
  const texts = (read: RemoteReadResult): string[] =>
    read.ok ? read.records.flatMap((r) => (r.role === "user" && r.content[0]?.type === "text" ? [r.content[0].text] : [])) : [];
  const before = texts(chat.read(ref, undefined)).length;
  const sent = chat.send({ ...ref, isNew: false, text: "同一句" });
  assert.ok("turnId" in sent && sent.started);
  const early = chat.read(ref, undefined);
  assert.ok(early.ok && early.turn?.turnId === sent.turnId);
  assert.equal(texts(early).length, before);
  assert.equal(early.partial ?? null, null);
  t.mock.timers.tick(3_000);
  const landed = chat.read(ref, undefined);
  assert.deepEqual(texts(landed).slice(before), ["同一句"]);
  assert.ok(landed.ok && landed.partial !== null && landed.partial !== undefined);
  // 同一句再发一次：是另一条（id 不同）
  assert.deepEqual(chat.stop({ ...ref, turnId: sent.turnId }), { stopped: true });
  const second = chat.send({ ...ref, isNew: false, text: "同一句" });
  assert.ok("turnId" in second && second.started);
  t.mock.timers.tick(3_000);
  const twice = chat.read(ref, undefined);
  assert.deepEqual(texts(twice).slice(before), ["同一句", "同一句"]);
  assert.ok(twice.ok);
  const ids = twice.records.filter((r) => r.role === "user").slice(before).map((r) => r.id);
  assert.notEqual(ids[0], ids[1]);
  // 还没落就停：那一行不会再来
  assert.deepEqual(chat.stop({ ...ref, turnId: second.turnId }), { stopped: true });
  const third = chat.send({ ...ref, isNew: false, text: "来不及落" });
  assert.ok("turnId" in third && third.started);
  assert.deepEqual(chat.stop({ ...ref, turnId: third.turnId }), { stopped: true });
  t.mock.timers.tick(10_000);
  assert.deepEqual(texts(chat.read(ref, undefined)).slice(before), ["同一句", "同一句"]);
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

test("fixture 的模型与思考档（2026-12-21）：照收；选 fable 演「用不了这个模型」——几秒后这一轮失败、那一行不来", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const generative = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  const row = generative?.sessions.find((s) => s.title.startsWith("画训练集大小与 FID 的关系图"));
  assert.ok(row !== undefined);
  const ref = { host: row.host, dir: row.dir, sessionId: row.id };
  const chat = new RemoteChatFixture("full");
  const users = (): number => {
    const read = chat.read(ref, undefined);
    return read.ok ? read.records.filter((r) => r.role === "user").length : -1;
  };
  const before = users();
  const ok = chat.send({ ...ref, isNew: false, text: "换 sonnet 跑", model: "sonnet", effort: "high" });
  assert.ok("turnId" in ok && ok.started);
  t.mock.timers.tick(3_000);
  assert.equal(users(), before + 1);
  assert.deepEqual(chat.stop({ ...ref, turnId: ok.turnId }), { stopped: true });
  const refused = chat.send({ ...ref, isNew: false, text: "换 fable 跑", model: "fable" });
  assert.ok("turnId" in refused && refused.started);
  t.mock.timers.tick(3_000);
  const after = chat.read(ref, undefined);
  assert.ok(after.ok);
  assert.equal(after.turn, null);
  assert.equal(after.turnFailure?.turnId, refused.turnId);
  assert.equal(after.turnFailure?.code, "failed");
  assert.equal(users(), before + 1);
});
