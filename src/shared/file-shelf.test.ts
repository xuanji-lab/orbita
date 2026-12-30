import { test } from "node:test";
import assert from "node:assert/strict";
import { FILE_SHELF_MEMORY_CAP, parseFileShelfMemory } from "./file-shelf.ts";

test("书架记忆：好条目留下，坏条目逐条丢", () => {
  const parsed = parseFileShelfMemory({
    recency: { a: 30, b: "20", "": 10, c: -1, d: Number.NaN, e: 5 },
    closed: ["x", "", 3, "x", "y"],
  });
  assert.deepEqual(parsed, { recency: { a: 30, e: 5 }, closed: ["x", "y"] });
});

test("书架记忆：不是对象就当没有", () => {
  assert.equal(parseFileShelfMemory(null), undefined);
  assert.equal(parseFileShelfMemory([1, 2]), undefined);
  assert.equal(parseFileShelfMemory("recency"), undefined);
  assert.deepEqual(parseFileShelfMemory({}), { recency: {}, closed: [] });
});

test("书架记忆：只留最近的那些，设置文件不一直长", () => {
  const recency: Record<string, number> = {};
  for (let index = 0; index < FILE_SHELF_MEMORY_CAP + 20; index += 1) recency[`s${index}`] = index + 1;
  const parsed = parseFileShelfMemory({ recency, closed: [] });
  const kept = Object.keys(parsed?.recency ?? {});
  assert.equal(kept.length, FILE_SHELF_MEMORY_CAP);
  assert.equal(kept.includes("s0"), false);
  assert.equal(kept.includes(`s${FILE_SHELF_MEMORY_CAP + 19}`), true);
});
