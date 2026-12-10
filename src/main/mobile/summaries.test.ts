import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AgentStats } from "../../shared/agent-ipc.ts";
import type { SessionMeta, SessionRecord } from "../../shared/session.ts";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { MobileCatalog, type CatalogDeps } from "./summaries.ts";
import { SessionStore } from "../session/store.ts";
import type { SessionSummary } from "../../shared/mobile.ts";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const metaOf = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  title: `任务 ${id.slice(0, 4)}`,
  titleSource: "auto",
  cwd: "/repo/orbita",
  workspaceId: "ws-1",
  providerId: "zai",
  modelId: "glm-5.3",
  thinkingLevel: "high",
  piSessionFile: "/data/pi-sessions/x.jsonl",
  pinned: false,
  archived: false,
  recentQueries: [],
  stats: null,
  createdAt: NOW - 10 * DAY,
  updatedAt: NOW - DAY,
  ...patch,
});

const said = (id: string, at: number, text: string): TranscriptItem => ({
  id,
  role: "assistant",
  timestamp: at,
  status: "complete",
  stopReason: "stop",
  model: { provider: "p", id: "m" },
  content: [{ type: "text", text }],
});

const planRecord = (id: string, at: number, awaiting: boolean): TranscriptItem => ({
  id,
  role: "tool",
  timestamp: at,
  toolCallId: id,
  toolName: "update_plan",
  input: {},
  content: [],
  status: "complete",
  isError: false,
  details: { awaiting },
});

interface World {
  metas: SessionMeta[];
  tails: Map<string, SessionRecord[]>;
  stats: Map<string, { size: number; mtimeMs: number }>;
  phases: Map<string, string>;
  tailReads: string[];
  /** 置真后 listMetas 抛错（模拟读会话表失败） */
  failMetas?: boolean;
}

function depsOf(world: World): CatalogDeps {
  return {
    listMetas: () => (world.failMetas === true ? Promise.reject(new Error("会话表读不出来")) : Promise.resolve(world.metas)),
    listWorkspaces: () => Promise.resolve([{ id: "ws-1", name: "璇玑" }]),
    tailRecords: (id) => {
      world.tailReads.push(id);
      return Promise.resolve(world.tails.get(id) ?? []);
    },
    tailStat: (id) => Promise.resolve(world.stats.get(id) ?? null),
    phaseOf: (id) => world.phases.get(id),
    now: () => NOW,
  };
}

function worldOf(metas: SessionMeta[]): World {
  const world: World = { metas, tails: new Map(), stats: new Map(), phases: new Map(), tailReads: [] };
  for (const meta of metas) {
    world.tails.set(meta.id, []);
    world.stats.set(meta.id, { size: 100, mtimeMs: 1 });
  }
  return world;
}

const byId = (sessions: SessionSummary[], id: string): SessionSummary => {
  const found = sessions.find((session) => session.id === id);
  assert.ok(found !== undefined, `清单里应该有 ${id}`);
  return found;
};

describe("sessions.list：清单的构建", () => {
  test("只列根会话：子会话、自动化新开的、归档的都不列；30 天窗口；倒序；truncated", async () => {
    const roots: SessionMeta[] = [];
    for (let i = 0; i < 205; i += 1) roots.push(metaOf(`00000000-0000-7000-8000-${String(i).padStart(12, "0")}`, { updatedAt: NOW - (i + 1) * 1000 }));
    const world = worldOf([
      ...roots,
      metaOf("10000000-0000-7000-8000-000000000001", { parentId: roots[0]?.id }), // 子会话
      metaOf("10000000-0000-7000-8000-000000000002", { automationId: "auto-1" }), // 自动化新开
      metaOf("10000000-0000-7000-8000-000000000003", { automationId: "auto-1", promoted: true, updatedAt: NOW + 1000 }), // 转成普通会话，最新
      metaOf("10000000-0000-7000-8000-000000000004", { archived: true, updatedAt: NOW }), // 归档
      metaOf("10000000-0000-7000-8000-000000000005", { updatedAt: NOW - 31 * DAY }), // 过了 30 天窗
    ]);
    const catalog = new MobileCatalog(depsOf(world));
    const { sessions, truncated } = await catalog.list();
    assert.equal(truncated, true);
    assert.equal(sessions.length, 200);
    // 最新动过的排最前（promoted 的自动化会话 updatedAt 比所有根会话都新）
    assert.equal(sessions[0]?.id, "10000000-0000-7000-8000-000000000003");
    assert.ok(!sessions.some((s) => s.id === "10000000-0000-7000-8000-000000000001"), "子会话不列");
    assert.ok(!sessions.some((s) => s.id === "10000000-0000-7000-8000-000000000002"), "自动化新开的会话不列");
    assert.ok(!sessions.some((s) => s.id === "10000000-0000-7000-8000-000000000004"), "归档不列");
    assert.ok(!sessions.some((s) => s.id === "10000000-0000-7000-8000-000000000005"), "过窗不列");
  });

  test("状态推导、lastLine、工作区名、子会话在跑数", async () => {
    const running = metaOf("20000000-0000-7000-8000-000000000001", { updatedAt: NOW - 1000 });
    const waiting = metaOf("20000000-0000-7000-8000-000000000002");
    const unreadDone = metaOf("20000000-0000-7000-8000-000000000003", { unread: { at: 5, failed: false } });
    const unreadFailed = metaOf("20000000-0000-7000-8000-000000000004", { unread: { at: 5, failed: true } });
    const child = metaOf("20000000-0000-7000-8000-00000000000c", { parentId: running.id });
    const world = worldOf([running, waiting, unreadDone, unreadFailed, child]);
    world.phases.set(running.id, "turn");
    world.phases.set(child.id, "turn");
    world.tails.set(running.id, [said("r1", 10, "第一行\n第二行")]);
    world.tails.set(waiting.id, [planRecord("p1", 10, true)]);
    const catalog = new MobileCatalog(depsOf(world));
    const { sessions } = await catalog.list();
    assert.equal(byId(sessions, running.id).state, "running");
    assert.equal(byId(sessions, running.id).lastLine, "第一行");
    assert.equal(byId(sessions, running.id).workspaceName, "璇玑");
    assert.equal(byId(sessions, running.id).childrenRunning, 1);
    assert.equal(byId(sessions, waiting.id).state, "waiting");
    assert.equal(byId(sessions, unreadDone.id).state, "done");
    assert.equal(byId(sessions, unreadFailed.id).state, "failed");
  });

  test("尾部一次最多读 40 条；其余沿用缓存或留空；文件没变不重读", async () => {
    const metas: SessionMeta[] = [];
    for (let i = 0; i < 45; i += 1) metas.push(metaOf(`30000000-0000-7000-8000-${String(i).padStart(12, "0")}`, { updatedAt: NOW - i * 1000 }));
    const world = worldOf(metas);
    for (const meta of metas) world.tails.set(meta.id, [said(`s-${meta.id}`, 10, `第 ${meta.id.slice(-2)} 条`)]);
    const catalog = new MobileCatalog(depsOf(world));
    const first = await catalog.list();
    assert.equal(world.tailReads.length, 40, "一次清单刷新最多读 40 个尾部");
    assert.equal(byId(first.sessions, metas[0]?.id ?? "").lastLine, "第 00 条");
    assert.equal(byId(first.sessions, metas[44]?.id ?? "").lastLine, null, "超预算的留空");
    // 第二轮把没读过的 5 条补上（渐进回填）；第三轮全都命中缓存，一个都不再读
    world.tailReads.length = 0;
    const second = await catalog.list();
    assert.equal(world.tailReads.length, 5);
    assert.equal(byId(second.sessions, metas[44]?.id ?? "").lastLine, "第 44 条");
    world.tailReads.length = 0;
    await catalog.list();
    assert.equal(world.tailReads.length, 0);
    // 变了一条：mtime 变了，只重读它
    const touched = metas[1]?.id ?? "";
    world.stats.set(touched, { size: 101, mtimeMs: 2 });
    world.tails.set(touched, [said("r2", 11, "新的最近一句")]);
    const third = await catalog.list();
    assert.deepEqual(world.tailReads, [touched]);
    assert.equal(byId(third.sessions, touched).lastLine, "新的最近一句");
  });
});

describe("只读加法：型号与用量", () => {
  const A = "50000000-0000-7000-8000-00000000000a";
  const stats: AgentStats = {
    tokens: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, total: 155 },
    cost: 0.25,
    contextUsage: { tokens: 1200, contextWindow: 200000, percent: 0.6 },
  };

  test("meta 有型号：summary 带 model / provider；导出会话的占位 provider 不给", async () => {
    const world = worldOf([metaOf(A), metaOf("50000000-0000-7000-8000-00000000000b", { providerId: "orbita:unassigned", modelId: "unknown" })]);
    const catalog = new MobileCatalog(depsOf(world));
    const { sessions } = await catalog.list();
    const mine = byId(sessions, A);
    assert.equal(mine.model, "glm-5.3");
    assert.equal(mine.provider, "zai");
    const imported = byId(sessions, "50000000-0000-7000-8000-00000000000b");
    assert.equal(imported.model, "unknown");
    assert.equal("provider" in imported, false, "导入会话还没选渠道，不给 provider");
  });

  test("没有账本就不带 usage（不伪造 0）；有 meta.stats 就映射", async () => {
    const withStats = metaOf(A, { stats });
    const withoutStats = metaOf("50000000-0000-7000-8000-00000000000c");
    const catalog = new MobileCatalog(depsOf(worldOf([withStats, withoutStats])));
    const { sessions } = await catalog.list();
    assert.deepEqual(byId(sessions, A).usage, {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
      totalTokens: 155,
      cost: 0.25,
      contextTokens: 1200,
      contextWindow: 200000,
      contextPercent: 0.6,
    });
    const bare = byId(sessions, withoutStats.id);
    assert.equal("usage" in bare, false, "没有账本就不带这个字段");
  });

  test("stats 事件比 meta.stats 新：增量推送里用事件里的那份", async () => {
    const meta = metaOf(A, { stats: null });
    const world = worldOf([meta]);
    const catalog = new MobileCatalog(depsOf(world));
    await catalog.list();
    const pushes: { changed: SessionSummary[]; removed: string[] }[] = [];
    catalog.subscribe((changed, removed) => pushes.push({ changed, removed }));
    catalog.onAgentEvent({ type: "stats", sessionId: A, stats } as AgentEvent);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const pushed = pushes.at(-1)?.changed.find((session) => session.id === A);
    assert.equal(pushed?.usage?.totalTokens, 155);
    assert.equal(pushed?.usage?.contextPercent, 0.6);
  });

  test("上下文不知道：contextTokens / contextPercent 是 null，contextWindow 是 0（不编数）", async () => {
    const unknown: AgentStats = { tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 }, cost: 0, contextUsage: null };
    const catalog = new MobileCatalog(depsOf(worldOf([metaOf(A, { stats: unknown })])));
    const usage = byId((await catalog.list()).sessions, A).usage;
    assert.ok(usage !== undefined);
    assert.equal(usage.contextTokens, null);
    assert.equal(usage.contextWindow, 0);
    assert.equal(usage.contextPercent, null);
  });
});

describe("新建任务与「跑完没看」的时序", () => {
  const A = "50000000-0000-7000-8000-00000000000a";
  const B = "50000000-0000-7000-8000-00000000000b";

  const flushAfter = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 500));

  test("noteStarted：meta 延迟落盘时补标，最终进快照并推给观看者", async () => {
    const world = worldOf([metaOf(A)]);
    const catalog = new MobileCatalog(depsOf(world));
    await catalog.list();
    const pushes: { changed: SessionSummary[]; removed: string[] }[] = [];
    catalog.subscribe((changed, removed) => pushes.push({ changed, removed }));

    // 刚 start：磁盘上还没有这条 meta（settleFirstTurn 还没跑）
    catalog.noteStarted(B);
    await flushAfter();
    assert.equal(catalog.snapshotIds().has(B), false, "meta 没落盘前不进清单");

    // meta 落盘了：600ms 的补标会把这条再标脏一次，下一次 flush 就能看到
    world.metas.push(metaOf(B, { updatedAt: NOW }));
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.ok(catalog.snapshotIds().has(B), "补标之后要进清单");
    assert.ok(pushes.some((push) => push.changed.some((session) => session.id === B)), "要推给在看清单的手机");
  });

  test("noteStarted 反复调用只有一颗活定时器，进快照后不再补", async () => {
    const world = worldOf([metaOf(A)]);
    const catalog = new MobileCatalog(depsOf(world));
    await catalog.list();
    const timersOf = (): Map<string, unknown> =>
      (catalog as unknown as { startedTimers: Map<string, unknown> }).startedTimers;
    catalog.noteStarted(B);
    for (let i = 0; i < 5; i += 1) catalog.noteStarted(B);
    assert.equal(timersOf().size, 1, "同一条会话不叠定时器");

    world.metas.push(metaOf(B, { updatedAt: NOW }));
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.ok(catalog.snapshotIds().has(B));
    // 再等过 3 秒那一档：已经进快照，不再排新的补标
    await new Promise((resolve) => setTimeout(resolve, 2_400));
    assert.equal(timersOf().has(B), false, "进快照后定时器自己退出");
  });

  test("手机正开着（tail.watch）的会话跑完：不标「跑完没看」；不看了再跑完照常标", async () => {
    const world = worldOf([metaOf(A)]);
    const catalog = new MobileCatalog(depsOf(world));
    await catalog.list();
    const pushes: { changed: SessionSummary[]; removed: string[] }[] = [];
    catalog.subscribe((changed, removed) => pushes.push({ changed, removed }));

    catalog.noteTailWatched(A);
    world.phases.set(A, "turn");
    catalog.onAgentEvent({ type: "phase", sessionId: A, phase: "turn" } as AgentEvent);
    await flushAfter();
    catalog.onAgentEvent({ type: "phase", sessionId: A, phase: "idle" } as AgentEvent);
    world.phases.delete(A);
    await flushAfter();
    assert.equal(pushes.at(-1)?.changed.find((session) => session.id === A)?.state, "idle", "开着看的会话不算没看");

    // 手机离开了这条会话：再跑完一轮就恢复「跑完没看」
    catalog.noteTailUnwatched(A);
    world.phases.set(A, "turn");
    catalog.onAgentEvent({ type: "phase", sessionId: A, phase: "turn" } as AgentEvent);
    await flushAfter();
    catalog.onAgentEvent({ type: "phase", sessionId: A, phase: "idle" } as AgentEvent);
    world.phases.delete(A);
    await flushAfter();
    assert.equal(pushes.at(-1)?.changed.find((session) => session.id === A)?.state, "done");
  });
});

describe("sessions.changed：增量推送", () => {
  const A = "40000000-0000-7000-8000-00000000000a";
  const B = "40000000-0000-7000-8000-00000000000b";

  function flushAfter(catalog: MobileCatalog): Promise<void> {
    void catalog;
    // 脏标记攒 400ms；测试里等它真的 flush
    return new Promise((resolve) => setTimeout(resolve, 500));
  }

  test("watch 后第一次推送是全量；之后只带变过的；删除推 removed", async () => {
    const world = worldOf([metaOf(A), metaOf(B)]);
    const catalog = new MobileCatalog(depsOf(world));
    await catalog.list();
    const pushes: { changed: SessionSummary[]; removed: string[] }[] = [];
    catalog.subscribe((changed, removed) => pushes.push({ changed, removed }));
    // 一条事件都不来时不推
    await flushAfter(catalog);
    assert.equal(pushes.length, 0);
    // B 的 phase 变了 → 第一次推送是全量（两条都在）
    world.phases.set(B, "turn");
    catalog.onAgentEvent({ type: "phase", sessionId: B, phase: "turn" } as AgentEvent);
    await flushAfter(catalog);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0]?.changed.length, 2);
    assert.equal(byId(pushes[0]?.changed ?? [], B).state, "running");
    // A 的 meta 变了（标题）→ 只带 A
    pushes.length = 0;
    world.metas = world.metas.map((meta) => (meta.id === A ? { ...meta, title: "新标题", updatedAt: NOW } : meta));
    catalog.onAgentEvent({ type: "title", sessionId: A, title: "新标题" } as AgentEvent);
    await flushAfter(catalog);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0]?.changed.length, 1);
    assert.equal(pushes[0]?.changed[0]?.title, "新标题");
    // B 被删 → removed
    pushes.length = 0;
    world.metas = world.metas.filter((meta) => meta.id !== B);
    catalog.onAgentEvent({ type: "title", sessionId: B, title: "x" } as AgentEvent);
    await flushAfter(catalog);
    assert.equal(pushes.length, 1);
    assert.deepEqual(pushes[0]?.removed, [B]);
  });

  test("跑完没看：idle 之后是 done，unread.clear 之后回 idle", async () => {
    const world = worldOf([metaOf(A)]);
    const catalog = new MobileCatalog(depsOf(world));
    await catalog.list();
    const pushes: { changed: SessionSummary[]; removed: string[] }[] = [];
    catalog.subscribe((changed, removed) => pushes.push({ changed, removed }));
    // 跑起来再停：从在跑变空闲。事件到达时运行态表还是旧值（订阅点在泵的入口），
    // flush 时才读新值——所以先在表里留着 turn 发 idle 事件，再改成没在跑
    world.phases.set(A, "turn");
    catalog.onAgentEvent({ type: "phase", sessionId: A, phase: "turn" } as AgentEvent);
    await flushAfter(catalog);
    catalog.onAgentEvent({ type: "phase", sessionId: A, phase: "idle" } as AgentEvent);
    world.phases.delete(A);
    await flushAfter(catalog);
    const last = pushes.at(-1)?.changed.find((s) => s.id === A);
    assert.equal(last?.state, "done", "跑完没看");
    // unread.clear：回到 idle
    catalog.clearSettled(A);
    await flushAfter(catalog);
    assert.equal(pushes.at(-1)?.changed.find((s) => s.id === A)?.state, "idle");
    // 之后再收到 idle 事件：没有变化就不推（settledRecently 没有被误标）
    pushes.length = 0;
    catalog.onAgentEvent({ type: "phase", sessionId: A, phase: "idle" } as AgentEvent);
    await flushAfter(catalog);
    assert.equal(pushes.length, 0);
  });

  test("未读来自落盘的 meta（重启后 settled 是空的）：清未读也要推状态变化", async () => {
    // 重启后的常见情况：meta.unread 有值、内存里 settledRecently 为空。
    // clearSettled 只看 settled 删没删到会漏标脏，别的手机会一直停在「跑完没看」
    const world = worldOf([metaOf(A, { unread: { at: 5, failed: false } })]);
    const catalog = new MobileCatalog(depsOf(world));
    const first = await catalog.list();
    assert.equal(byId(first.sessions, A).state, "done");
    const pushes: { changed: SessionSummary[]; removed: string[] }[] = [];
    catalog.subscribe((changed, removed) => pushes.push({ changed, removed }));
    // 手机端 unread.clear：主进程先把 meta.unread 落 null，再 clearSettled
    world.metas = world.metas.map((meta) => (meta.id === A ? { ...meta, unread: null } : meta));
    catalog.clearSettled(A);
    await flushAfter(catalog);
    assert.equal(pushes.length, 1, "清未读必须推一次");
    assert.equal(pushes[0]?.changed.find((s) => s.id === A)?.state, "idle");
  });

  test("增量刷新与全量清单同一个判据：子会话 / 自动化会话 / 归档的出了事件也进不了准入集合", async () => {
    const child = metaOf("40000000-0000-7000-8000-00000000000c", { parentId: A });
    const automation = metaOf("40000000-0000-7000-8000-00000000000d", { automationId: "auto-1" });
    const archived = metaOf("40000000-0000-7000-8000-00000000000e", { archived: true });
    const world = worldOf([metaOf(A), metaOf(B), child, automation, archived]);
    const catalog = new MobileCatalog(depsOf(world));
    const first = await catalog.list();
    assert.deepEqual(first.sessions.map((session) => session.id).sort(), [A, B]);
    assert.deepEqual([...catalog.snapshotIds()].sort(), [A, B]);
    const pushes: { changed: SessionSummary[]; removed: string[] }[] = [];
    catalog.subscribe((changed, removed) => pushes.push({ changed, removed }));
    // 新观看者的第一次推送固定是全量（哪怕什么都没变）；先让它发生完，后面的断言才只看「变了才推」
    catalog.onAgentEvent({ type: "title", sessionId: A, title: "任务 4000" });
    await flushAfter(catalog);
    assert.equal(pushes.length, 1, "第一次推送是全量");
    pushes.length = 0;

    // 任何带 sessionId 的 agent 事件都会标脏：phase、stats、fileTurn、title……这里用最短的 title
    for (const id of [child.id, automation.id, archived.id]) catalog.onAgentEvent({ type: "title", sessionId: id, title: "动了" });
    await flushAfter(catalog);
    assert.deepEqual([...catalog.snapshotIds()].sort(), [A, B], "三条都不该进准入集合");
    assert.equal(pushes.length, 0, "清单没变，观看者收不到推送");

    // 根会话出了事件：照常刷新并推给观看者
    world.metas = world.metas.map((meta) => (meta.id === A ? { ...meta, title: "A 的新标题" } : meta));
    catalog.onAgentEvent({ type: "title", sessionId: A, title: "A 的新标题" });
    await flushAfter(catalog);
    assert.equal(pushes.length, 1);
    assert.deepEqual(pushes[0]?.changed.map((session) => [session.id, session.title]), [[A, "A 的新标题"]]);

    // 在准入集合里的根会话被归档了：出一个事件就被请出去，观看者收到 removed
    world.metas = world.metas.map((meta) => (meta.id === B ? { ...meta, archived: true } : meta));
    catalog.onAgentEvent({ type: "title", sessionId: B, title: "B" });
    await flushAfter(catalog);
    assert.deepEqual([...catalog.snapshotIds()], [A]);
    assert.deepEqual(pushes.at(-1)?.removed, [B]);
    assert.deepEqual([...catalog.snapshotIds()], [A]);
    assert.deepEqual(pushes.at(-1)?.removed, [B]);
  });

  test("转录里有坏记录、或有会话的尾部读不出来：整张清单照常出，那一条留空值、一次读取只记一行日志", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-mobile-catalog-"));
    try {
      await mkdir(join(dir, "sessions"));
      const store = new SessionStore(join(dir, "sessions"));
      const log = (id: string): string => join(dir, "sessions", `${id}.jsonl`);
      // 真 SessionStore 读盘：parseLogLine 只拒非对象行，缺 content 的消息记录照样放行——坏记录就是这么进到
      // 手机清单里的。以前 lastAssistantLineOf 一碰它就是 TypeError，sessions.list 一直回 internal
      const badAssistant = { id: "x1", role: "assistant", timestamp: 2 };
      await writeFile(log(A), [JSON.stringify(said("a1", 1, "A 的上一句")), JSON.stringify(badAssistant), JSON.stringify(said("a2", 3, "A 的末尾这句"))].join("\n") + "\n");
      await writeFile(log(B), [JSON.stringify({ id: "x2", role: "user", timestamp: 1 }), JSON.stringify(badAssistant)].join("\n") + "\n");
      const C = "40000000-0000-7000-8000-00000000000c";
      await writeFile(log(C), `${JSON.stringify(said("c1", 1, "C 读不出来，看不到这句"))}\n`);
      const logs: string[] = [];
      const world = worldOf([metaOf(A), metaOf(B), metaOf(C)]);
      const catalog = new MobileCatalog({
        ...depsOf(world),
        tailRecords: async (id) => {
          // C：读盘出错
          if (id === C) throw new Error("EBUSY: resource busy");
          world.tailReads.push(id);
          return store.tailRecords(id);
        },
        tailStat: (id) => store.tailStat(id),
        log: (line) => logs.push(line),
      });

      const first = await catalog.list();
      assert.equal(first.sessions.length, 3, "一条坏会话不拖垮整张清单");
      assert.equal(byId(first.sessions, A).lastLine, "A 的末尾这句", "坏的那条跳过，取得到末尾这句");
      assert.equal(byId(first.sessions, B).lastLine, null, "只有坏记录：留空");
      assert.equal(byId(first.sessions, C).lastLine, null, "读不出来：留空");
      assert.equal(logs.length, 3, "每条坏会话一行");
      assert.match(logs[0] ?? "", new RegExp(`会话 ${A} 的转录尾部有 1 条读不了`));
      assert.match(logs[1] ?? "", new RegExp(`会话 ${B} 的转录尾部有 2 条读不了`));
      assert.match(logs[2] ?? "", new RegExp(`会话 ${C} 的转录尾部读不出汇总.*EBUSY`));

      // 文件没变：不重读，也不重复记
      await catalog.list();
      assert.equal(logs.length, 3);

      // 增量刷新：坏会话出一个事件，同一批里别的脏会话照常推给观看者——以前这一批整批静默丢掉
      const pushes: { changed: SessionSummary[]; removed: string[] }[] = [];
      catalog.subscribe((changed, removed) => pushes.push({ changed, removed }));
      catalog.onAgentEvent({ type: "title", sessionId: B, title: "动了" });
      catalog.onAgentEvent({ type: "title", sessionId: C, title: "动了" });
      await flushAfter(catalog);
      assert.equal(pushes.length, 1, "刷新做完了，观看者收到了");
      assert.deepEqual(pushes[0]?.changed.map((session) => session.id).sort(), [A, B, C]);
      assert.equal(logs.length, 3, "文件没变，日志不重复");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("增量刷新失败不再没人知道：记一条错误日志，下一次刷新照常", async () => {
    const world = worldOf([metaOf(A)]);
    const catalog = new MobileCatalog(depsOf(world));
    await catalog.list();
    const errors = mock.method(console, "error", () => undefined);
    try {
      world.failMetas = true;
      catalog.onAgentEvent({ type: "title", sessionId: A, title: "动了" });
      await flushAfter(catalog);
      assert.equal(errors.mock.callCount(), 1, "失败要留下一行错误日志");
      assert.match(String(errors.mock.calls[0]?.arguments[0]), /增量刷新失败/);
      // 链没被上一次失败卡住：下一次刷新照常
      world.failMetas = false;
      world.metas = world.metas.map((meta) => (meta.id === A ? { ...meta, title: "A 的新标题" } : meta));
      catalog.onAgentEvent({ type: "title", sessionId: A, title: "A 的新标题" });
      await flushAfter(catalog);
      assert.equal(errors.mock.callCount(), 1);
      const summary = [...(await catalog.list()).sessions].find((session) => session.id === A);
      assert.equal(summary?.title, "A 的新标题");
    } finally {
      errors.mock.restore();
    }
  });
});
