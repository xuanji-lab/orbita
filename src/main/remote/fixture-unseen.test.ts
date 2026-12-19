/**
 * 复现路径的数据那一半（满载 fixture + 本机缓存，2026-12-20）：在线时打开我在跑的「跑 CIFAR-10 记忆化实验…」，
 * 跟到最后一步发出去、结果还没回时点去别处；断开后再打开——先推缓存那一份（没有运行态，最后一步没有结果），
 * 订阅回连不上；连回来推整份，回合照旧在跑。对话区拿这串读结果怎么说，见 renderer 的 remote-unanswered.test.ts。
 * 另验 Sam Lee 那条断在半路的会话（「Check seeds are logged per run」）：没在跑、最后一步没有结果。
 * 单独一个文件（单独一个进程）：断开的时间段是 fixture 模块里的状态。缓存写在临时目录。
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteReadResult, RemoteRecord } from "../../shared/remote-sessions.ts";
import { RemoteChatFixture, remoteFixture, setFixtureOfflineWindow } from "./fixture.ts";
import { ViewCache } from "./view-cache.ts";

afterEach(() => setFixtureOfflineWindow(null));

function generative(prefix: string): { host: string; dir: string; sessionId: string; author: string | null } {
  const workspace = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  const row = workspace?.sessions.find((s) => s.title.startsWith(prefix));
  assert.ok(row !== undefined, prefix);
  return { host: row.host, dir: row.dir, sessionId: row.id, author: row.author?.name ?? null };
}

/** 最后一条是 assistant、里面有没回结果的调用：回那几个调用 id */
function unansweredTail(records: readonly RemoteRecord[]): string[] {
  const answered = new Set(records.flatMap((record) => (record.role === "tool" ? [record.toolCallId] : [])));
  const last = records.at(-1);
  if (last?.role !== "assistant") return [];
  return last.content.flatMap((block) => (block.type === "toolCall" && !answered.has(block.toolCallId) ? [block.toolCallId] : []));
}

test("CIFAR：在线跟到最后一步没回结果 → 点去别处 → 断开后打开：缓存那一推没有运行态、最后一步没有结果，订阅连不上 → 连回来整份、照旧在跑", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const dir = await mkdtemp(join(tmpdir(), "orbita-fixture-unseen-"));
  try {
    const cache = new ViewCache({ dir, debounceMs: 10 });
    const chat = new RemoteChatFixture("full");
    const ref = generative("跑 CIFAR-10 记忆化实验");
    const key = { hostId: ref.host, dir: ref.dir, sessionId: ref.sessionId, linkId: null };

    const stop = chat.watch(ref, (result) => cache.observe(key, result));
    const now = (): Extract<RemoteReadResult, { ok: true }> => {
      const read = chat.read(ref, undefined);
      assert.ok(read.ok);
      return read;
    };
    for (let i = 0; i < 40 && unansweredTail(now().records).length === 0; i++) t.mock.timers.tick(1_500);
    const left = now();
    assert.ok(left.turn !== null, "离开时回合在跑");
    const pending = unansweredTail(left.records);
    assert.equal(pending.length, 1, "离开时最后一步结果还没回");
    stop();
    cache.release(key);
    await cache.flush();

    setFixtureOfflineWindow({ from: Date.now(), until: Date.now() + 20_000 });
    const cached = await cache.load(key);
    assert.ok(cached !== null && cached.cached !== undefined);
    assert.equal(cached.turn, null, "缓存那一推不带运行态");
    assert.deepEqual(unansweredTail(cached.records), pending, "缓存那一推的最后一步就是离开时没回结果的那一步");

    const pushes: RemoteReadResult[] = [];
    const stopAgain = chat.watch(ref, (result) => pushes.push(result));
    try {
      t.mock.timers.tick(1_500);
      assert.ok(pushes.length > 0 && pushes.every((result) => !result.ok && result.failure === "offline"));
      for (let i = 0; i < 16 && pushes.at(-1)?.ok !== true; i++) t.mock.timers.tick(1_500);
      const back = pushes.find((result) => result.ok);
      assert.ok(back !== undefined && back.ok && back.reset, "连回来推整份");
      assert.ok(back.turn !== null, "连回来回合照旧在跑");
    } finally {
      stopAgain();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Sam Lee 那条断在半路的会话：没有回合在跑，最后一步没有结果，头一步有", () => {
  const ref = generative("Check seeds are logged per run");
  assert.equal(ref.author, "Sam Lee");
  const read = new RemoteChatFixture("full").read(ref, undefined);
  assert.ok(read.ok);
  assert.equal(read.turn, null);
  assert.equal(read.turnFailure ?? null, null);
  assert.equal(unansweredTail(read.records).length, 1);
  assert.ok(read.records.some((record) => record.role === "tool"));
  assert.equal(new RemoteChatFixture("full").readOnlyReason(ref), "not-mine");
});
