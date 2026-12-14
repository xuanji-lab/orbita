/**
 * 跨进程时序（主进程状态机 × renderer 提交握手）的集成测试。
 *
 * 这两段代码分属 `tsconfig.node.json` / `tsconfig.web.json` 两个项目，放进任一
 * `.ts` 测试都会被 TS6307 挡住；所以放在 scripts 的 .mjs 里跑真实模块（Node 类型剥离）。
 *
 * 钉的是 2026-12-14 第三轮的残余竞态：renderer 在 hardDeadline-1 ms 决定保留、
 * 主进程直到最终宽限（60 s + 30 s）之后才收到回执——主进程必须发 cancel（不是 ack），
 * renderer 收到后整组回滚、不 commit（不标脏 / 不自动保存），文档内容不变。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPendingDocxEdit } from "../src/main/docx/edit-pending.ts";

// 必须先于动态 import：renderer 的 api.ts 顶层读 window.orbita
globalThis.window = { orbita: undefined };

const { handleDocxEditMessage, handleDocxEditAck, handleDocxEditCancel, registerDocxEditHost } = await import(
  "../src/renderer/src/features/docx/docx-edit-host.ts"
);

const path = "C:/ws/paper.docx";

const request = () => ({ sessionId: "s1", workspaceId: "w1", path, replace: "新话", find: "旧话" });
const message = (overrides = {}) => ({
  requestId: "r1",
  sessionId: "s1",
  author: "张三",
  request: request(),
  softDeadline: 10_000,
  hardDeadline: 60_000,
  ...overrides,
});
const group = (revisionIds) => ({
  id: "edit_docx",
  blockId: "B1",
  revisionIds,
  before: "旧话",
  after: "新话",
  reanchored: false,
});
const applied = (groups) => ({ ok: true, path, groups, skipped: [], note: null });

function fakeTimers(start = 0) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      seq += 1;
      timers.set(seq, { at: now + ms, run: fn });
      return seq;
    },
    clearTimeout: (handle) => {
      if (typeof handle === "number") timers.delete(handle);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (next === null || timer.at < next.at) next = { id, at: timer.at, run: timer.run };
        }
        if (next === null) break;
        timers.delete(next.id);
        now = next.at;
        next.run();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

function fakeHost(doc, calls, apply) {
  return {
    path,
    apply: (req, author, deadlines) => apply({ request: req, author, deadlines }),
    commit: (outcome) => {
      calls.commit.push(outcome);
      if (outcome.ok) doc.revisions = [...doc.revisions, ...outcome.groups.flatMap((g) => g.revisionIds)];
    },
    rollback: (outcome) => {
      calls.rollback.push(outcome);
      if (outcome.ok) {
        const drop = new Set(outcome.groups.flatMap((g) => g.revisionIds));
        doc.revisions = doc.revisions.filter((id) => !drop.has(id));
        if (doc.revisions.length === 0) doc.text = "旧话";
      }
    },
  };
}

describe("主进程最终超时 × renderer 提交握手", () => {
  it("59999ms 决定保留、91s 回执才到：主进程发 cancel，renderer 不 commit，文档不变", async () => {
    const mainClock = fakeTimers();
    const settled = [];
    let cancelSent = 0;
    const pending = createPendingDocxEdit(
      mainClock,
      { softDeadline: 10_000, hardDeadline: 60_000 },
      (outcome, source) => {
        settled.push(outcome);
        // ipc.ts 在同一回调里把 cancel 发给 renderer；这里记录发送次数，手工投递
        if (source === "timeout") cancelSent += 1;
      },
      { ok: false, reason: "busy", error: "hard deadline" },
      30_000,
    );

    const rendererTimers = fakeTimers();
    let rendererNow = 0;
    const doc = { text: "旧话", revisions: [] };
    const calls = { commit: [], rollback: [] };
    const host = fakeHost(doc, calls, () => {
      // apply 一直跑到硬 deadline 前 1 ms 才回来：决定本身在窗口内
      doc.text = "新话";
      rendererNow = 59_999;
      return { decidedAt: 59_999, outcome: applied([group([7, 8])]) };
    });
    const off = registerDocxEditHost(host);
    const delayed = [];

    await handleDocxEditMessage(message({ requestId: "late-arrival" }), {
      reply: (reply) => delayed.push(reply),
      now: () => rendererNow,
      setTimeout: rendererTimers.setTimeout,
      clearTimeout: rendererTimers.clearTimeout,
      ackTimeoutMs: 5_000,
    });

    assert.equal(delayed.length, 1);
    assert.equal(delayed[0].decidedAt, 59_999);
    assert.equal(doc.text, "新话", "renderer 已把修订写进内存，但还没得到提交许可");
    assert.deepEqual(calls.commit, []);

    // 最终宽限（60 s + 30 s）到点仍收不到回执：主进程结算 busy，并发 cancel
    mainClock.advance(90_000);
    assert.equal(settled.length, 1);
    assert.equal(settled[0].ok, false);
    assert.equal(cancelSent, 1, "最终超时要发 cancel，不发 ack");
    handleDocxEditCancel({ requestId: "late-arrival" });

    // 回执 91 s 才到主进程：请求已经结算，只能丢弃
    mainClock.advance(1_000);
    assert.equal(pending.reply(delayed[0].outcome, 59_999), "dropped");

    assert.equal(calls.commit.length, 0, "cancel 之后 renderer 绝不 commit（不 markDirty / 不自动保存）");
    assert.equal(calls.rollback.length, 1);
    assert.equal(doc.text, "旧话", "文件内容回到原样");
    assert.deepEqual(doc.revisions, []);
    off();
  });

  it("正常时序：回执在窗口内到达 → 结算成功发 ack → renderer 只 commit 一次", async () => {
    const mainClock = fakeTimers();
    const settled = [];
    let ack = null;
    const pending = createPendingDocxEdit(
      mainClock,
      { softDeadline: 10_000, hardDeadline: 60_000 },
      (outcome, source) => {
        settled.push(outcome);
        if (source === "reply") ack = outcome.ok;
      },
      { ok: false, reason: "busy", error: "hard deadline" },
      30_000,
    );

    const rendererTimers = fakeTimers();
    const doc = { text: "旧话", revisions: [] };
    const calls = { commit: [], rollback: [] };
    const host = fakeHost(doc, calls, () => {
      doc.text = "新话";
      return { decidedAt: 1_000, outcome: applied([group([7, 8])]) };
    });
    const off = registerDocxEditHost(host);
    const replies = [];

    await handleDocxEditMessage(message({ requestId: "normal" }), {
      reply: (reply) => replies.push(reply),
      now: () => 1_000,
      setTimeout: rendererTimers.setTimeout,
      clearTimeout: rendererTimers.clearTimeout,
      ackTimeoutMs: 5_000,
    });
    assert.equal(pending.reply(replies[0].outcome, 1_000), "settled");
    assert.equal(ack, true, "窗口内的成功回执 → ack accepted");
    handleDocxEditAck({ requestId: "normal", accepted: true });

    assert.equal(calls.commit.length, 1);
    assert.equal(calls.rollback.length, 0);
    assert.equal(doc.text, "新话");
    assert.deepEqual(doc.revisions, [7, 8]);
    assert.equal(rendererTimers.pending(), 0);
    off();
  });
});
