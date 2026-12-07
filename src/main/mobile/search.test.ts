import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RevertRecord } from "../../shared/revert.ts";
import type { SessionMeta, SessionRecord } from "../../shared/session.ts";
import { CLOSING_SCAN_HEAD } from "../../shared/legacy-closing-scan.ts";
import { MOBILE_SEARCH } from "../../shared/mobile.ts";
import { MobileSearch, type SearchDeps } from "./search.ts";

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

const user = (id: string, at: number, text: string): TranscriptItem => ({ id, role: "user", timestamp: at, content: [{ type: "text", text }] });

const said = (id: string, at: number, text: string): TranscriptItem => ({
  id,
  role: "assistant",
  timestamp: at,
  status: "complete",
  stopReason: "stop",
  model: { provider: "p", id: "m" },
  content: [{ type: "text", text }],
});

const ran = (id: string, at: number, output: string): TranscriptItem => ({
  id,
  role: "tool",
  timestamp: at,
  toolCallId: id,
  toolName: "read",
  input: {},
  content: [{ type: "text", text: output }],
  status: "complete",
  isError: false,
});

const reverted = (id: string, at: number, targetMessageId: string): RevertRecord => ({
  role: "revert",
  id,
  targetMessageId,
  restored: [],
  timestamp: at,
});

interface World {
  metas: SessionMeta[];
  tails: Map<string, SessionRecord[]>;
  workspaces: readonly { id: string; name: string }[];
  /** 每个窗口几条记录（默认 4）；真实实现按字节，这里是它的等价模型 */
  perWindow?: number;
  /** 这些会话的转录读不出来 */
  broken?: Set<string>;
  /** 每读一个窗口，假时钟前进多少毫秒 */
  clockStepMs?: number;
  /** 第一次读窗口前先等它（并发测试用） */
  gate?: Promise<void>;
  failMetas?: boolean;
  clock: { t: number };
}

function worldOf(metas: SessionMeta[], tails: Record<string, SessionRecord[]> = {}): World {
  return { metas, tails: new Map(Object.entries(tails)), workspaces: [{ id: "ws-1", name: "璇玑" }], clock: { t: NOW } };
}

function depsOf(world: World, log: string[] = []): SearchDeps {
  const per = world.perWindow ?? 4;
  return {
    listMetas: () => (world.failMetas === true ? Promise.reject(new Error("会话表读不出来")) : Promise.resolve(world.metas)),
    listWorkspaces: () => Promise.resolve(world.workspaces),
    now: () => world.clock.t,
    log: (line) => log.push(line),
    tailWindow: async (id, options) => {
      if (world.gate !== undefined) await world.gate;
      if (world.broken?.has(id) === true) throw new Error("转录读不出来");
      if (world.clockStepMs !== undefined) world.clock.t += world.clockStepMs;
      const all = world.tails.get(id) ?? [];
      const end = options.endByte ?? all.length;
      const start = Math.max(0, end - per);
      return { records: all.slice(start, end), start, next: start, end: all.length };
    },
  };
}

function searcherOf(world: World, log: string[] = []): MobileSearch {
  return new MobileSearch(depsOf(world, log));
}

describe("搜索：候选集与顺序", () => {
  test("只搜清单窗口内的会话：根、未归档、30 天内；200 条之外 truncated", async () => {
    const metas = [
      metaOf("0199a0aa-6bb0-7cc0-8000-000000000001", { title: "协议 主会话" }),
      metaOf("0199a0aa-6bb0-7cc0-8000-000000000002", { parentId: "0199a0aa-6bb0-7cc0-8000-000000000001", title: "协议 子会话" }),
      metaOf("0199a0aa-6bb0-7cc0-8000-000000000003", { archived: true, title: "协议 归档" }),
      metaOf("0199a0aa-6bb0-7cc0-8000-000000000004", { updatedAt: NOW - 31 * DAY, title: "协议 老会话" }),
    ];
    const world = worldOf(metas);
    const outcome = await searcherOf(world).search({ query: "协议" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.deepEqual(outcome.result.hits.map((hit) => hit.sessionId), ["0199a0aa-6bb0-7cc0-8000-000000000001"]);
    assert.equal(outcome.result.truncated, false);

    // 205 条合格的根会话 → truncated
    const many = Array.from({ length: 205 }, (_, index) =>
      metaOf(`0199a0aa-6bb0-7cc0-8000-${String(index).padStart(12, "0")}`, { title: `任务 ${index}` }),
    );
    const truncatedRun = await searcherOf(worldOf(many)).search({ query: "不存在的词", limit: 1 });
    assert.equal(truncatedRun.ok, true);
    if (!truncatedRun.ok) return;
    assert.equal(truncatedRun.result.truncated, true);
  });

  test("按 updatedAt 倒序，同一时刻按 id 升序", async () => {
    const metas = [
      metaOf("0199a0aa-6bb0-7cc0-8000-00000000000b", { title: "协议 B", updatedAt: NOW - DAY }),
      metaOf("0199a0aa-6bb0-7cc0-8000-00000000000a", { title: "协议 A", updatedAt: NOW - DAY }),
      metaOf("0199a0aa-6bb0-7cc0-8000-00000000000c", { title: "协议 C", updatedAt: NOW - 2 * DAY }),
    ];
    const outcome = await searcherOf(worldOf(metas)).search({ query: "协议" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.deepEqual(
      outcome.result.hits.map((hit) => hit.sessionId),
      ["0199a0aa-6bb0-7cc0-8000-00000000000a", "0199a0aa-6bb0-7cc0-8000-00000000000b", "0199a0aa-6bb0-7cc0-8000-00000000000c"],
    );
    assert.equal(outcome.result.hits.every((hit) => hit.titleMatch && hit.matches.length === 0), true);
  });
});

describe("搜索：匹配口径", () => {
  test("标题命中、正文命中分开算；命中片段按时间倒序", async () => {
    const id = "0199a0aa-6bb0-7cc0-8000-000000000011";
    const world = worldOf([metaOf(id, { title: "别的标题" })], {
      [id]: [said("a1", NOW - 5, "先说协议的老版本"), user("u1", NOW - 4, "协议怎么定的"), said("a2", NOW - 3, "协议按能力位加")],
    });
    const outcome = await searcherOf(world).search({ query: "协议" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const hit = outcome.result.hits[0];
    assert.ok(hit);
    assert.equal(hit.titleMatch, false);
    assert.deepEqual(hit.matches.map((match) => match.entryId), ["a2", "u1", "a1"]);
    assert.equal(hit.moreMatches, 0);
    assert.equal(hit.partial, false);
    assert.equal(hit.workspaceId, "ws-1");
    assert.equal(hit.workspaceName, "璇玑");
  });

  test("大小写不敏感；标题命中但没有正文命中时 matches 为空", async () => {
    const id = "0199a0aa-6bb0-7cc0-8000-000000000012";
    const world = worldOf([metaOf(id, { title: "Protocol Design" })]);
    const outcome = await searcherOf(world).search({ query: "protocol" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.result.hits.length, 1);
    assert.equal(outcome.result.hits[0]?.titleMatch, true);
    assert.deepEqual(outcome.result.hits[0]?.matches, []);
  });

  test("回退掉的消息、工具输出、机器提问、子会话信封都不参与匹配", async () => {
    const id = "0199a0aa-6bb0-7cc0-8000-000000000013";
    const envelope = `<channel from="parent" kind="task">\n协议 是信封里的字\n</channel>`;
    const world = worldOf([metaOf(id, { title: "无关标题" })], {
      [id]: [
        user("u-old", NOW - 9, "协议 被回退掉的旧话"),
        reverted("r1", NOW - 8, "u-old"),
        user("u-envelope", NOW - 7, envelope),
        user("u-scan", NOW - 6, `${CLOSING_SCAN_HEAD}\n协议 是机器提问`),
        ran("t1", NOW - 5, "协议 是工具输出"),
        user("u-real", NOW - 4, "这句才是用户说的协议"),
      ],
    });
    const outcome = await searcherOf(world).search({ query: "协议" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const hit = outcome.result.hits[0];
    assert.ok(hit);
    assert.deepEqual(hit.matches.map((match) => match.entryId), ["u-real"]);
    assert.equal(hit.moreMatches, 0);
  });

  test("moreMatches 按记录数计，片段最多 3 条", async () => {
    const id = "0199a0aa-6bb0-7cc0-8000-000000000014";
    const records = Array.from({ length: 7 }, (_, index) => said(`a${index}`, NOW - 20 + index, `第 ${index} 条都在讲协议`));
    const world = worldOf([metaOf(id, { title: "协议 会话" })], { [id]: records });
    world.perWindow = 20;
    const outcome = await searcherOf(world).search({ query: "协议" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const hit = outcome.result.hits[0];
    assert.ok(hit);
    assert.equal(hit.matches.length, MOBILE_SEARCH.matchesPerSession);
    assert.equal(hit.moreMatches, 4);
    assert.equal(hit.moreMatches, 4);
  });
});

describe("搜索：分页与游标", () => {
  const sessionOf = (index: number, patch: Partial<SessionMeta> = {}): SessionMeta =>
    metaOf(`0199a0aa-6bb0-7cc0-8000-${String(index).padStart(12, "0")}`, patch);

  test("续页不重复、不漏，按顺序走完", async () => {
    const metas = Array.from({ length: 12 }, (_, index) => sessionOf(index, { title: `协议 ${index}`, updatedAt: NOW - index * 1000 }));
    const world = worldOf(metas);
    const search = searcherOf(world);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const outcome = await search.search({ query: "协议", limit: 5, ...(cursor === undefined ? {} : { cursor }) });
      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      pages += 1;
      seen.push(...outcome.result.hits.map((hit) => hit.sessionId));
      if (outcome.result.cursor === null) break;
      cursor = outcome.result.cursor;
      assert.ok(pages < 10, "分页没有收敛");
    }
    assert.deepEqual(
      seen,
      metas.map((meta) => meta.id),
    );
    assert.equal(new Set(seen).size, seen.length);
    assert.ok(pages >= 3);
  });

  test("一页扫满 10 条都没命中也要给游标，下一页接着扫", async () => {
    const metas = Array.from({ length: 12 }, (_, index) => sessionOf(index, { title: `任务 ${index}`, updatedAt: NOW - index * 1000 }));
    const world = worldOf(metas);
    const search = searcherOf(world);
    const first = await search.search({ query: "不存在的词" });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.deepEqual(first.result.hits, []);
    assert.ok(first.result.cursor !== null);
    const second = await search.search({ query: "不存在的词", cursor: first.result.cursor });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.deepEqual(second.result.hits, []);
    assert.equal(second.result.cursor, null);
  });

  test("游标被篡改、换了查询词、host 重启后都回 bad_request", async () => {
    const metas = Array.from({ length: 12 }, (_, index) => sessionOf(index, { title: `协议 ${index}`, updatedAt: NOW - index * 1000 }));
    const world = worldOf(metas);
    const search = searcherOf(world);
    const first = await search.search({ query: "协议", limit: 2 });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const cursor = first.result.cursor;
    assert.ok(cursor !== null);
    if (cursor === null) return;

    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
    assert.equal(failure(await search.search({ query: "协议", limit: 2, cursor: tampered })), "bad_request");
    assert.equal(failure(await search.search({ query: "设计", limit: 2, cursor })), "bad_request");
    assert.equal(failure(await search.search({ query: "协议", limit: 2, cursor: "not-a-cursor" })), "bad_request");
    // 同一个词、同一份 deps，新的 MobileSearch = host 重启（密钥换了一把）
    assert.equal(failure(await searcherOf(world).search({ query: "协议", limit: 2, cursor })), "bad_request");
  });

  test("翻页期间有新活动的会话不进这一轮（快照语义）", async () => {
    const metas = Array.from({ length: 8 }, (_, index) => sessionOf(index, { title: `协议 ${index}`, updatedAt: NOW - index * 1000 }));
    const world = worldOf(metas);
    const search = searcherOf(world);
    const first = await search.search({ query: "协议", limit: 2 });
    assert.equal(first.ok, true);
    if (!first.ok || first.result.cursor === null) return;
    // 一条会话在翻页期间刚更新：它排在游标之前，这一轮不该出现
    metas[7] = { ...metas[7]!, title: "协议 刚更新的", updatedAt: NOW + DAY };
    const second = await search.search({ query: "协议", limit: 10, cursor: first.result.cursor });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.result.hits.some((hit) => hit.sessionId === metas[7]?.id), false);
  });
});

describe("搜索：预算与 partial", () => {
  test("每条会话最多 8 个窗口，更早的没扫到就是 partial，并计入 partialSessions", async () => {
    const id = "0199a0aa-6bb0-7cc0-8000-000000000021";
    // 40 条记录、每窗 4 条：只能读到最近 32 条；最老那条里的「协议」搜不到
    const records: SessionRecord[] = [
      said("old", NOW - 100, "协议 藏在最早的消息里"),
      ...Array.from({ length: 38 }, (_, index) => said(`a${index}`, NOW - 90 + index, `第 ${index} 条普通消息`)),
      said("new", NOW - 1, "最近的协议说明"),
    ];
    const world = worldOf([metaOf(id, { title: "长会话" })], { [id]: records });
    const outcome = await searcherOf(world).search({ query: "协议" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const hit = outcome.result.hits[0];
    assert.ok(hit);
    assert.equal(hit.partial, true);
    assert.equal(hit.matches.length, 1);
    assert.equal(hit.matches[0]?.entryId, "new");
    assert.equal(outcome.result.partialSessions, 1);
  });

  test("窗口预算到点：停在完整扫描的会话之后，结果与游标都不丢", async () => {
    const metas = Array.from({ length: 9 }, (_, index) =>
      metaOf(`0199a0aa-6bb0-7cc0-8000-${String(index).padStart(12, "0")}`, { title: `协议 ${index}`, updatedAt: NOW - index * 1000 }),
    );
    const world = worldOf(metas);
    world.perWindow = 20;
    // 每读一个窗口前进 3 秒：第 4 条会话开始时已过 9 秒，超过 8 秒预算
    world.clockStepMs = 3_000;
    const search = searcherOf(world);
    const ids: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const outcome = await search.search({ query: "协议", limit: 10, ...(cursor === undefined ? {} : { cursor }) });
      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      pageSizes.push(outcome.result.hits.length);
      ids.push(...outcome.result.hits.map((hit) => hit.sessionId));
      if (outcome.result.cursor === null) break;
      cursor = outcome.result.cursor;
    }
    // 每页至少扫一条、最多 3 条（8 秒 / 每条 3 秒）；走完不重不漏
    assert.deepEqual(ids, metas.map((meta) => meta.id));
    assert.ok(pageSizes[0] === 3, `第一页 ${pageSizes[0]} 条`);
    assert.ok(pageSizes.every((size) => size >= 1 && size <= 3));
    assert.equal(ids.length, metas.length);
  });

  test("单条会话读失败只跳过，记一行日志，其余照常", async () => {
    const good = "0199a0aa-6bb0-7cc0-8000-000000000031";
    const broken = "0199a0aa-6bb0-7cc0-8000-000000000032";
    const world = worldOf(
      [metaOf(broken, { title: "协议 坏的", updatedAt: NOW - 1000 }), metaOf(good, { title: "协议 好的", updatedAt: NOW - 2000 })],
      { [good]: [user("u1", NOW - 2000, "协议 好的正文")] },
    );
    world.broken = new Set([broken]);
    const log: string[] = [];
    const outcome = await searcherOf(world, log).search({ query: "协议" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.deepEqual(outcome.result.hits.map((hit) => hit.sessionId), [good]);
    assert.equal(log.length, 1);
    assert.ok(log[0]?.includes(broken));
  });

  test("清单读失败是整页 internal（单条会话失败才跳过）", async () => {
    const world = worldOf([]);
    world.failMetas = true;
    const outcome = await searcherOf(world).search({ query: "协议" });
    assert.equal(failure(outcome), "internal");
  });
});

describe("搜索：并发与应答大小", () => {
  test("同一时刻只跑一条：再来的请求直接 busy，不排队", async () => {
    const id = "0199a0aa-6bb0-7cc0-8000-000000000041";
    const world = worldOf([metaOf(id, { title: "协议" })], { [id]: [user("u1", NOW - 1, "协议")] });
    let release: () => void = () => undefined;
    world.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const search = searcherOf(world);
    const first = search.search({ query: "协议" });
    assert.equal(failure(await search.search({ query: "协议" })), "busy");
    release();
    const outcome = await first;
    assert.equal(outcome.ok, true);
    // 跑完就腾出位置：下一条能正常跑
    release = () => undefined;
    const again = await search.search({ query: "协议" });
    assert.equal(again.ok, true);
  });

  test("应答只给片段：超长正文不会塞进结果", async () => {
    const id = "0199a0aa-6bb0-7cc0-8000-000000000042";
    const huge = `协议 ${"甲".repeat(30_000)} ${"乙".repeat(30_000)}秘密尾巴`;
    const world = worldOf([metaOf(id, { title: "长文" })], { [id]: [said("a1", NOW - 1, huge)] });
    world.perWindow = 20;
    const outcome = await searcherOf(world).search({ query: "协议" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const hit = outcome.result.hits[0];
    assert.ok(hit);
    assert.equal(hit.matches.length, 1);
    const snippet = hit.matches[0]?.snippet ?? "";
    assert.ok(snippet.includes("协议"));
    assert.ok([...snippet].length <= MOBILE_SEARCH.snippetChars);
    const payload = JSON.stringify(outcome.result);
    assert.equal(payload.includes("秘密尾巴"), false);
    assert.ok(payload.length < 4_000, `应答 ${payload.length} 字节，超了`);
  });
});

function failure(outcome: Awaited<ReturnType<MobileSearch["search"]>>): string {
  return outcome.ok ? "ok" : outcome.code;
}
