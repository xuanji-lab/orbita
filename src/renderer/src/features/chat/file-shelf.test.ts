import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cardDropTarget,
  closeFromShelf,
  flipCard,
  flipShelf,
  pruneMemory,
  rememberSwap,
  settleFlip,
  shelfLayout,
  shelfOrder,
  spineMark,
  spineTier,
  startFlip,
  stepFlip,
  wheelSteps,
  workspaceTagColor,
  WORKSPACE_TAG_PALETTE,
  SHELF_MAX_WIDTH,
} from "./file-shelf.ts";

const EMPTY = { recency: {}, closed: [] };

test("书脊挑放得下的最宽一档：6 本内 36，10 本内 20，再多一条线", () => {
  assert.equal(spineTier(0).width, 36);
  assert.equal(spineTier(6).width, 36);
  assert.equal(spineTier(7).width, 20);
  assert.equal(spineTier(10).width, 20);
  assert.equal(spineTier(11).width, 6);
  assert.equal(spineTier(30).width, 6);
  assert.equal(spineTier(80).width, 6);
});

test("每一档摆满都不超过 240", () => {
  for (const count of [6, 10, 30]) assert.ok(shelfLayout(count).width <= SHELF_MAX_WIDTH, String(count));
});

test("超过 30 本：多出的不摆，记成 +N", () => {
  assert.deepEqual({ shown: shelfLayout(34).shown, more: shelfLayout(34).more }, { shown: 30, more: 4 });
  assert.equal(shelfLayout(29).more, 0);
  assert.equal(shelfLayout(0).width, 0);
});

test("验收的几种会话数（开一张卡）：4 / 8 / 12 / 30 / 35 → 36 / 20 / 6 / 6 / 6 + N", () => {
  const tiers = [4, 8, 12, 30, 35].map((total) => shelfLayout(total - 1));
  assert.deepEqual(tiers.map((layout) => layout.tier.width), [36, 20, 6, 6, 6]);
  assert.deepEqual(tiers.map((layout) => layout.more), [0, 0, 0, 0, 4]);
});

test("状态标记只有一个：等你 > 出错 > 在跑 > 未读", () => {
  assert.equal(spineMark({ waiting: true, failed: true, running: true, unread: true }), "waiting");
  assert.equal(spineMark({ waiting: false, failed: true, running: true, unread: true }), "failed");
  assert.equal(spineMark({ waiting: false, failed: false, running: true, unread: true }), "running");
  assert.equal(spineMark({ waiting: false, failed: false, running: false, unread: true }), "unread");
  assert.equal(spineMark({ waiting: false, failed: false, running: false, unread: false }), null);
});

const sessions = [
  { id: "a", updatedAt: 100 },
  { id: "b", updatedAt: 300 },
  { id: "c", updatedAt: 200 },
  { id: "d", updatedAt: 50 },
];

test("书架按最近使用排，没记过的按 updatedAt；卡上的与关闭过的不在书架上", () => {
  assert.deepEqual(shelfOrder({ sessions, open: new Set(), memory: EMPTY }), ["b", "c", "a", "d"]);
  const memory = { recency: { d: 1000 }, closed: ["c"] };
  assert.deepEqual(shelfOrder({ sessions, open: new Set(["b"]), memory }), ["d", "a"]);
});

test("换卡：换下的插到书架最前，换上的不再算关闭过", () => {
  const memory = rememberSwap({ recency: {}, closed: ["c"] }, { left: ["a"], entered: ["c"] }, 5000);
  assert.deepEqual(memory.closed, []);
  assert.deepEqual(shelfOrder({ sessions, open: new Set(["c"]), memory }), ["a", "b", "d"]);
});

test("关闭：从书架里拿掉；删掉的会话不再记着", () => {
  const closed = closeFromShelf(EMPTY, "b");
  assert.deepEqual(shelfOrder({ sessions, open: new Set(), memory: closed }), ["c", "a", "d"]);
  const pruned = pruneMemory({ recency: { a: 1, gone: 2 }, closed: ["gone", "b"] }, new Set(["a", "b"]));
  assert.deepEqual(pruned, { recency: { a: 1 }, closed: ["b"] });
});

test("一路往后翻：顺序冻住，能翻过四本以上，不在两本之间来回跳", () => {
  let flip = startFlip("x", ["s1", "s2", "s3", "s4", "s5"]);
  const seen: (string | null)[] = [];
  for (let step = 0; step < 5; step += 1) {
    flip = stepFlip(flip, 1);
    seen.push(flipCard(flip));
  }
  assert.deepEqual(seen, ["s1", "s2", "s3", "s4", "s5"]);
  // 卡上原来那本一直在书架最前面
  assert.deepEqual(flipShelf(flip), ["x", "s1", "s2", "s3", "s4"]);
  // 再往后首尾相接回到原来那本
  assert.equal(flipCard(stepFlip(flip, 1)), "x");
});

test("反向滚就往回翻：从原来那本往回是书架最末一本", () => {
  const flip = stepFlip(startFlip("x", ["s1", "s2", "s3"]), -1);
  assert.equal(flipCard(flip), "s3");
  assert.deepEqual(flipShelf(flip), ["x", "s1", "s2"]);
});

test("停下后重排：停在的那本算用过、原来那本紧随其后；与冻结时看到的书架一致", () => {
  const all = [
    { id: "x", updatedAt: 900 },
    { id: "s1", updatedAt: 800 },
    { id: "s2", updatedAt: 700 },
    { id: "s3", updatedAt: 600 },
  ];
  let flip = startFlip("x", ["s1", "s2", "s3"]);
  flip = stepFlip(stepFlip(flip, 1), 1);
  const frozen = flipShelf(flip);
  const memory = settleFlip(EMPTY, flip, 10_000);
  const after = shelfOrder({ sessions: all, open: new Set([flipCard(flip) ?? ""]), memory });
  assert.deepEqual(after, frozen);
  assert.deepEqual(after, ["x", "s1", "s3"]);
});

test("翻回原来那本：不算换卡，书架记忆不动", () => {
  const flip = stepFlip(stepFlip(startFlip("x", ["s1"]), 1), -1);
  assert.equal(flipCard(flip), "x");
  assert.equal(settleFlip(EMPTY, flip, 1), EMPTY);
});

test("卡上是空的新任务：从书架第一本翻起；书架空就不动", () => {
  const flip = stepFlip(startFlip(null, ["s1", "s2"]), 1);
  assert.equal(flipCard(flip), "s1");
  assert.deepEqual(flipShelf(flip), ["s2"]);
  assert.equal(flipCard(stepFlip(startFlip("x", []), 1)), "x");
});

test("滚轮：鼠标一格一本，触控板累计满 60 px 一本，换方向清掉余量", () => {
  assert.deepEqual(wheelSteps(0, 100), { steps: 1, rest: 0 });
  assert.deepEqual(wheelSteps(0, -120), { steps: -1, rest: 0 });
  let state = { steps: 0, rest: 0 };
  let total = 0;
  for (let index = 0; index < 13; index += 1) {
    state = wheelSteps(state.rest, 10);
    total += state.steps;
  }
  assert.equal(total, 2);
  assert.equal(state.rest, 10);
  assert.deepEqual(wheelSteps(50, -10), { steps: 0, rest: -10 });
});

test("拖书脊进卡片区：不满三张吸附最近的缝；三张时换掉指针下那张", () => {
  assert.deepEqual(cardDropTarget({ count: 1, x: 90, seams: [0, 400] }), { kind: "insert", slot: 0 });
  assert.deepEqual(cardDropTarget({ count: 2, x: 390, seams: [0, 400, 800] }), { kind: "insert", slot: 1 });
  assert.deepEqual(cardDropTarget({ count: 3, x: 500, seams: [0, 300, 600, 900] }), { kind: "replace", index: 1 });
  assert.deepEqual(cardDropTarget({ count: 3, x: 990, seams: [0, 300, 600, 900] }), { kind: "replace", index: 2 });
});

test("标签色：工作区自己记的优先，没有按顺序取色板，星际空间没有颜色", () => {
  const workspaces = [{ id: "w1" }, { id: "w2", color: "rgb(18 52 86)" }, { id: "w3" }];
  assert.equal(workspaceTagColor(workspaces, "w1"), WORKSPACE_TAG_PALETTE[0]);
  assert.equal(workspaceTagColor(workspaces, "w2"), "rgb(18 52 86)");
  assert.equal(workspaceTagColor(workspaces, "w3"), WORKSPACE_TAG_PALETTE[2]);
  assert.equal(workspaceTagColor(workspaces, null), null);
  assert.equal(workspaceTagColor(workspaces, "gone"), null);
});
