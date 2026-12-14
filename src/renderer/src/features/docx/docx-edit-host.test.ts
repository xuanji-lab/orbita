/**
 * 编辑宿主的两条硬规矩：
 *   1. 请求到的时候已经过了软 deadline → **不动编辑器**，回执明确「没写」；
 *   2. 没开着的文档一律 not-open，绝不兜底写盘。
 *
 * 以及第三轮的提交握手：apply 只写内存并回执，**ack accepted 之后才 commit**（记账 /
 * markDirty / 自动保存的触发点），ack accepted=false / cancel / ack 丢失一律 rollback。
 *
 * `api` 在模块加载时读 `window.orbita`（node 里没有 window），所以先把一个空壳塞进
 * `globalThis`，再用动态 import；回执走注入的记录器，不碰桥。时钟与 ack 定时器也注入，
 * 不真等 5 秒。
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  DocxAgentEditRequest,
  DocxEditAnswer,
  DocxEditGroup,
  DocxEditOutcome,
  DocxEditReplyMessage,
  DocxEditRequestMessage,
} from "@shared/docx";

// 必须先于动态 import：api.ts 顶层就执行 window.orbita ?? bridgeless()
(globalThis as { window?: unknown }).window = { orbita: undefined };

const { handleDocxEditAck, handleDocxEditCancel, handleDocxEditMessage, registerDocxEditHost } =
  await import("./docx-edit-host.ts");

const path = "C:/ws/paper.docx";

const request = (): DocxAgentEditRequest => ({ sessionId: "s1", workspaceId: "w1", path, replace: "新话", find: "旧话" });

const message = (overrides: Partial<DocxEditRequestMessage> = {}): DocxEditRequestMessage => ({
  requestId: "r1",
  sessionId: "s1",
  author: "张三",
  request: request(),
  // 相对现在：没注入时钟，直接按真实时间给一个很久以后 / 已经过去的时刻
  softDeadline: Date.now() + 10_000,
  hardDeadline: Date.now() + 60_000,
  ...overrides,
});

const applied = (groups: DocxEditGroup[] = [], pathName = path): DocxEditOutcome => ({
  ok: true,
  path: pathName,
  groups,
  skipped: [],
  note: null,
});

const group = (revisionIds: number[]): DocxEditGroup => ({
  id: "edit_docx",
  blockId: "B1",
  revisionIds,
  before: "旧话",
  after: "新话",
  reanchored: false,
});

/** 只跑注入的定时器：ack 丢失要等 5 s，测试不能真等 */
function fakeTimers(start = 0): {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  advance: (ms: number) => void;
  pending: () => number;
} {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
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
        let next: { id: number; at: number; run: () => void } | null = null;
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

/** 回执只记录、不投递（投递时机由测试控制，用来模拟消息晚到 / 丢失） */
function recorder(): { reply: (m: DocxEditReplyMessage) => void; messages: DocxEditReplyMessage[] } {
  const messages: DocxEditReplyMessage[] = [];
  return { reply: (m) => messages.push(m), messages };
}

/** 旧用例不关心 ack：定时器置空，别让 5 s 的 ack 定时器把测试进程拖住 */
const silentTiming = {
  now: () => Date.now(),
  setTimeout: () => 0,
  clearTimeout: () => undefined,
  ackTimeoutMs: 5_000,
};

interface FakeDocument {
  text: string;
  revisions: number[];
}

interface FakeHostCalls {
  commit: DocxEditOutcome[];
  rollback: DocxEditOutcome[];
}

/**
 * 假宿主：apply 真的改「文档内存」并登记修订；rollback 真的撤掉它们。
 * commit / rollback 的次数就是「主进程许可之后才标脏 / 自动保存」的代理。
 */
function fakeHost(
  doc: FakeDocument,
  calls: FakeHostCalls,
  apply: (input: {
    request: DocxAgentEditRequest;
    author: string;
    deadlines: { softDeadline: number; hardDeadline: number };
  }) => DocxEditAnswer | Promise<DocxEditAnswer>,
): Parameters<typeof registerDocxEditHost>[0] {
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

describe("handleDocxEditMessage", () => {
  let unregister: (() => void) | null = null;
  const replies: DocxEditReplyMessage[] = [];

  before(() => {
    replies.length = 0;
    unregister = registerDocxEditHost({
      path,
      apply: () => ({ decidedAt: Date.now(), outcome: applied() }),
      commit: () => undefined,
      rollback: () => undefined,
    });
  });

  after(() => {
    unregister?.();
  });

  it("软 deadline 已过：不调用 apply，回执 busy + notWritten", async () => {
    let appliedCount = 0;
    const off = registerDocxEditHost({
      path,
      apply: () => {
        appliedCount += 1;
        return { decidedAt: Date.now(), outcome: applied() };
      },
      commit: () => undefined,
      rollback: () => undefined,
    });
    replies.length = 0;
    const expired = message({ requestId: "expired", softDeadline: Date.now() - 1, hardDeadline: Date.now() + 50_000 });
    await handleDocxEditMessage(expired, { reply: (reply) => replies.push(reply), ...silentTiming });
    off();

    assert.equal(appliedCount, 0, "过期请求一个字都不能写");
    assert.equal(replies.length, 1);
    const outcome = replies[0]?.outcome;
    assert.equal(outcome?.ok, false);
    assert.equal(outcome !== undefined && outcome.ok === false ? outcome.reason : "", "busy");
    assert.equal(outcome !== undefined && outcome.ok === false ? outcome.notWritten : undefined, true);
  });

  it("窗口内：apply 拿到两道 deadline，回执原样转发并带上 decidedAt", async () => {
    let seen: { soft: number; hard: number } | null = null;
    const decidedAt = 1_234_567;
    const off = registerDocxEditHost({
      path,
      apply: (_request, _author, deadlines) => {
        seen = { soft: deadlines.softDeadline, hard: deadlines.hardDeadline };
        return { decidedAt, outcome: applied() };
      },
      commit: () => undefined,
      rollback: () => undefined,
    });
    replies.length = 0;
    const fresh = message({ requestId: "fresh" });
    await handleDocxEditMessage(fresh, { reply: (reply) => replies.push(reply), ...silentTiming });
    off();

    assert.deepEqual(seen, { soft: fresh.softDeadline, hard: fresh.hardDeadline });
    assert.equal(replies[0]?.requestId, "fresh");
    assert.equal(replies[0]?.decidedAt, decidedAt, "回执必须带 renderer 做结论的时刻");
    assert.equal(replies[0]?.outcome.ok, true);
  });

  it("软 deadline 已过的回执也带 decidedAt（不早于发请求的时刻）", async () => {
    replies.length = 0;
    const sentAt = Date.now();
    await handleDocxEditMessage(
      message({ requestId: "expired-2", softDeadline: Date.now() - 1, hardDeadline: Date.now() + 50_000 }),
      { reply: (reply) => replies.push(reply), ...silentTiming },
    );
    assert.equal(replies[0]?.decidedAt !== undefined, true);
    assert.ok((replies[0]?.decidedAt ?? 0) >= sentAt);
  });

  it("apply 抛错：兜成 engine 失败，仍带回执（不能让主进程等到超时）", async () => {
    const off = registerDocxEditHost({
      path,
      apply: () => {
        throw new Error("boom");
      },
      commit: () => undefined,
      rollback: () => undefined,
    });
    replies.length = 0;
    await handleDocxEditMessage(message({ requestId: "threw" }), {
      reply: (reply) => replies.push(reply),
      ...silentTiming,
    });
    off();
    const outcome = replies[0]?.outcome;
    assert.equal(outcome !== undefined && outcome.ok === false ? outcome.reason : "", "engine");
    assert.match(outcome !== undefined && outcome.ok === false ? outcome.error : "", /boom/);
    assert.equal(typeof replies[0]?.decidedAt, "number");
  });

  it("文档没开着：not-open，不兜底写盘", async () => {
    replies.length = 0;
    const other = request();
    await handleDocxEditMessage(
      message({ requestId: "closed", request: { ...other, path: "C:/ws/closed.docx" } }),
      { reply: (reply) => replies.push(reply), ...silentTiming },
    );
    const outcome: DocxEditOutcome | undefined = replies[0]?.outcome;
    assert.equal(outcome !== undefined && outcome.ok === false ? outcome.reason : "", "not-open");
  });
});

describe("提交握手：apply 只写内存，ack 之后才 commit", () => {
  it("ack accepted 之前既不 commit 也不 rollback；accepted 后只提交一次", async () => {
    const timers = fakeTimers();
    const doc: FakeDocument = { text: "旧话", revisions: [] };
    const calls: FakeHostCalls = { commit: [], rollback: [] };
    const host = fakeHost(doc, calls, () => {
      doc.text = "新话";
      return { decidedAt: 1_000, outcome: applied([group([7, 8])]) };
    });
    const off = registerDocxEditHost(host);
    const rec = recorder();

    await handleDocxEditMessage(message({ requestId: "handshake-ok" }), {
      reply: rec.reply,
      ...timers,
      ackTimeoutMs: 5_000,
    });

    assert.equal(doc.text, "新话", "apply 已经把修订写进内存");
    assert.deepEqual(calls.commit, [], "没收到 ack 之前不许提交（markDirty / 自动保存都不许发生）");
    assert.deepEqual(calls.rollback, []);

    handleDocxEditAck({ requestId: "handshake-ok", accepted: true });
    assert.equal(calls.commit.length, 1, "accepted 之后提交一次");
    assert.equal(calls.rollback.length, 0);
    assert.equal(timers.pending(), 0, "提交后 ack 定时器要清掉");

    // 重复 ack 不能再提交（pending 已删）
    handleDocxEditAck({ requestId: "handshake-ok", accepted: true });
    assert.equal(calls.commit.length, 1, "正常 ack 只提交一次");

    off();
  });

  it("ack accepted=false：整组回滚，不 commit、不标脏", async () => {
    const timers = fakeTimers();
    const doc: FakeDocument = { text: "旧话", revisions: [] };
    const calls: FakeHostCalls = { commit: [], rollback: [] };
    const host = fakeHost(doc, calls, () => {
      doc.text = "新话";
      return { decidedAt: 1_000, outcome: applied([group([7, 8])]) };
    });
    const off = registerDocxEditHost(host);

    await handleDocxEditMessage(message({ requestId: "handshake-reject" }), {
      reply: () => undefined,
      ...timers,
      ackTimeoutMs: 5_000,
    });
    handleDocxEditAck({ requestId: "handshake-reject", accepted: false });

    assert.equal(calls.commit.length, 0);
    assert.equal(calls.rollback.length, 1);
    assert.equal(doc.text, "旧话", "回滚后文档回到原样");
    assert.deepEqual(doc.revisions, []);
    off();
  });

  it("ack 丢失：5 秒到点自动回滚，文档回到原样", async () => {
    const timers = fakeTimers();
    const doc: FakeDocument = { text: "旧话", revisions: [] };
    const calls: FakeHostCalls = { commit: [], rollback: [] };
    const host = fakeHost(doc, calls, () => {
      doc.text = "新话";
      return { decidedAt: 1_000, outcome: applied([group([7, 8])]) };
    });
    const off = registerDocxEditHost(host);

    await handleDocxEditMessage(message({ requestId: "ack-lost" }), {
      reply: () => undefined,
      ...timers,
      ackTimeoutMs: 5_000,
    });
    assert.equal(calls.rollback.length, 0, "还没到点不许回滚");

    timers.advance(4_999);
    assert.equal(calls.rollback.length, 0);
    timers.advance(1);
    assert.equal(calls.rollback.length, 1, "ack 丢失必须回滚");
    assert.equal(calls.commit.length, 0);
    assert.deepEqual(doc.revisions, []);
    off();
  });

  it("cancel 在 apply 之前（请求刚登记、apply 还没跑）：apply 返回后先回滚再回执", async () => {
    const timers = fakeTimers();
    const doc: FakeDocument = { text: "旧话", revisions: [] };
    const calls: FakeHostCalls = { commit: [], rollback: [] };
    const rec = recorder();
    const host = fakeHost(doc, calls, () => {
      doc.text = "新话";
      // 模拟 cancel 抢在 apply 动编辑器前到达：主进程已经按最终超时结算
      handleDocxEditCancel({ requestId: "cancel-before" });
      return { decidedAt: 1_000, outcome: applied([group([7, 8])]) };
    });
    const off = registerDocxEditHost(host);

    await handleDocxEditMessage(message({ requestId: "cancel-before" }), {
      reply: rec.reply,
      ...timers,
      ackTimeoutMs: 5_000,
    });

    assert.equal(rec.messages.length, 1, "取消后仍要回执（主进程会丢弃，但协议上要回）");
    assert.equal(calls.rollback.length, 1);
    assert.equal(calls.commit.length, 0);
    assert.deepEqual(doc.revisions, []);
    assert.equal(timers.pending(), 0, "已取消的请求不再等 ack");
    off();
  });

  it("cancel 在 apply 中（apply 还没返回）：只标取消，返回后回滚、不回执前的许可", async () => {
    const timers = fakeTimers();
    const doc: FakeDocument = { text: "旧话", revisions: [] };
    const calls: FakeHostCalls = { commit: [], rollback: [] };
    const gate: { open: () => void } = { open: () => undefined };
    const host = fakeHost(doc, calls, async () => {
      await new Promise<void>((resolve) => {
        gate.open = resolve;
      });
      doc.text = "新话";
      return { decidedAt: 2_000, outcome: applied([group([7, 8])]) };
    });
    const off = registerDocxEditHost(host);
    const rec = recorder();

    const handled = handleDocxEditMessage(message({ requestId: "cancel-during" }), {
      reply: rec.reply,
      ...timers,
      ackTimeoutMs: 5_000,
    });
    // apply 还没返回：pending 在 applying 阶段
    handleDocxEditCancel({ requestId: "cancel-during" });
    assert.equal(rec.messages.length, 0, "apply 没回来之前不回执");
    gate.open();
    await handled;

    assert.equal(rec.messages.length, 1);
    assert.equal(calls.rollback.length, 1);
    assert.equal(calls.commit.length, 0);
    assert.deepEqual(doc.revisions, []);
    assert.equal(timers.pending(), 0);
    off();
  });

  it("cancel 在 apply 之后（已回执、等 ack）：立即回滚，不 commit", async () => {
    const timers = fakeTimers();
    const doc: FakeDocument = { text: "旧话", revisions: [] };
    const calls: FakeHostCalls = { commit: [], rollback: [] };
    const host = fakeHost(doc, calls, () => {
      doc.text = "新话";
      return { decidedAt: 1_000, outcome: applied([group([7, 8])]) };
    });
    const off = registerDocxEditHost(host);

    await handleDocxEditMessage(message({ requestId: "cancel-after" }), {
      reply: () => undefined,
      ...timers,
      ackTimeoutMs: 5_000,
    });
    handleDocxEditCancel({ requestId: "cancel-after" });

    assert.equal(calls.rollback.length, 1);
    assert.equal(calls.commit.length, 0);
    assert.deepEqual(doc.revisions, []);
    assert.equal(timers.pending(), 0);
    off();
  });
});

