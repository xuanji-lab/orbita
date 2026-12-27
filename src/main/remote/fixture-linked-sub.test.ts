import { test } from "node:test";
import assert from "node:assert/strict";
import { linkedSubCardOf, LINKED_SUB_STATES } from "../../shared/linked-sub.ts";
import { RemoteChatFixture, remoteFixture } from "./fixture.ts";

// 单独一个文件（单独一个进程）：fixture.test.ts 里移除共享工作区改的是模块里的名单

test("fixture：我那条 Orbita 在跑的会话交给 Claude Code 的子会话四种状态各一条；它的对话里交出去的那几步带着打开它们的卡", () => {
  const generative = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  assert.ok(generative !== undefined && generative.me !== null);
  const parent = generative.sessions.find((s) => s.title === "用自己的模型把 sampler.py 的注释改成英文");
  assert.ok(parent !== undefined && parent.agent !== undefined && parent.state === "running");
  const subs = generative.sessions.filter((s) => s.sub?.parent === parent.id);
  assert.deepEqual(subs.map((s) => s.sub?.state).sort(), [...LINKED_SUB_STATES].sort());
  for (const sub of subs) {
    assert.equal(sub.byAgent, true);
    assert.equal(sub.author?.id, parent.author?.id, "signed with the parent's author");
    assert.equal(sub.agent, undefined, "a Claude Code session");
  }
  const chat = new RemoteChatFixture("full");
  const read = chat.read({ host: parent.host, dir: parent.dir, sessionId: parent.id }, undefined);
  assert.ok(read.ok);
  const cards = read.records.flatMap((r) => (r.role === "tool" ? [linkedSubCardOf(r.details)] : [])).filter((card) => card !== null);
  assert.deepEqual(cards.map((card) => card.state).sort(), ["done", "failed", "stopped"]);
  for (const card of cards) assert.ok(subs.some((s) => s.id === card.sessionId), card.sessionId);
  const running = subs.find((s) => s.sub?.state === "running");
  assert.ok(running !== undefined);
  const live = chat.read({ host: running.host, dir: running.dir, sessionId: running.id }, undefined);
  assert.ok(live.ok && live.records.some((r) => r.role === "user"));
});
