/**
 * 渲染缓存 / 并发闸纯模块的自测：
 *   - 缓存键四个分量（realpath / mtime / size / 版本）任一变化都换键；
 *   - LRU 按条目数与总字节双上限淘汰，单条超预算不存；
 *   - invalidateFile 只清指定文件；
 *   - 并发闸最多同时跑 N 个任务，reject / 同步抛错也会释放 slot。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  ConcurrencyLimiter,
  OfficeRenderCache,
  renderCacheKey,
} from "./render-cache.ts";

describe("renderCacheKey", () => {
  const base = {
    realPath: "/tmp/a.xlsx",
    mtimeNs: "1700000000000000000",
    size: "42",
    contentHash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    version: "1.0.158",
  };

  test("五个分量任一变化都产生不同键", () => {
    const key = renderCacheKey(base);
    assert.equal(renderCacheKey({ ...base }), key);
    assert.notEqual(renderCacheKey({ ...base, realPath: "/tmp/b.xlsx" }), key);
    assert.notEqual(renderCacheKey({ ...base, mtimeNs: "1700000000000000001" }), key);
    assert.notEqual(renderCacheKey({ ...base, size: "43" }), key);
    assert.notEqual(renderCacheKey({ ...base, contentHash: "0".repeat(64) }), key);
    assert.notEqual(renderCacheKey({ ...base, version: "1.0.159" }), key);
  });
});

describe("OfficeRenderCache", () => {
  test("按条目数 LRU 淘汰：命中会刷新新鲜度", () => {
    const cache = new OfficeRenderCache({ maxEntries: 2, maxBytes: 1024 });
    assert.equal(cache.set("k-a", "/f/a", "AAA"), true);
    assert.equal(cache.set("k-b", "/f/b", "BBBB"), true);
    assert.equal(cache.get("k-a"), "AAA"); // a 变最新，b 最旧
    assert.equal(cache.set("k-c", "/f/c", "CC"), true);
    assert.equal(cache.size, 2);
    assert.equal(cache.get("k-b"), undefined);
    assert.equal(cache.get("k-a"), "AAA");
    assert.equal(cache.get("k-c"), "CC");
    assert.equal(cache.bytes, 5);
  });

  test("按总字节淘汰；单条超过预算直接不存；覆盖同键不重复计字节", () => {
    const cache = new OfficeRenderCache({ maxEntries: 10, maxBytes: 10 });
    assert.equal(cache.set("k1", "/f/1", "abcd"), true); // 4
    assert.equal(cache.set("k2", "/f/2", "efgh"), true); // 共 8
    assert.equal(cache.bytes, 8);
    assert.equal(cache.set("k3", "/f/3", "XYZ"), true); // 淘汰 k1 → 3+4=7
    assert.equal(cache.size, 2);
    assert.equal(cache.get("k1"), undefined);
    assert.equal(cache.get("k2"), "efgh");
    assert.equal(cache.get("k3"), "XYZ");
    assert.equal(cache.bytes, 7);

    // 覆盖 k2：旧 4 字节先扣掉，换成 6 字节后总计 9，未超预算
    assert.equal(cache.set("k2", "/f/2", "123456"), true);
    assert.equal(cache.bytes, 9);
    assert.equal(cache.get("k3"), "XYZ");
    assert.equal(cache.get("k2"), "123456");
    assert.equal(cache.size, 2);

    // 单条 11 字节 > 10：不缓存（同时清掉同键旧值），内存不越界
    assert.equal(cache.set("k2", "/f/2", "12345678901"), false);
    assert.equal(cache.get("k2"), undefined);
    assert.equal(cache.size, 1);
    assert.equal(cache.bytes, 3);
    assert.equal(cache.bytes <= 10, true);
  });

  test("多字节 UTF-8 按字节计账；空串不存", () => {
    const cache = new OfficeRenderCache({ maxEntries: 10, maxBytes: 100 });
    assert.equal(cache.set("k1", "/f/1", "中文"), true); // 6 字节
    assert.equal(cache.bytes, 6);
    assert.equal(cache.set("k2", "/f/2", ""), false);
    assert.equal(cache.size, 1);
  });

  test("invalidateFile 只清指定文件的全部版本；clear 全清", () => {
    const cache = new OfficeRenderCache({ maxEntries: 10, maxBytes: 1024 });
    cache.set("k-a1", "/f/a", "old");
    cache.set("k-a2", "/f/a", "new");
    cache.set("k-b1", "/f/b", "other");
    assert.equal(cache.invalidateFile("/f/a"), 2);
    assert.equal(cache.get("k-a1"), undefined);
    assert.equal(cache.get("k-a2"), undefined);
    assert.equal(cache.get("k-b1"), "other");
    assert.equal(cache.bytes, 5);
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.bytes, 0);
  });

  test("构造参数不合法直接报错", () => {
    assert.throws(() => new OfficeRenderCache({ maxEntries: 0 }), RangeError);
    assert.throws(() => new OfficeRenderCache({ maxBytes: 0 }), RangeError);
  });
});

describe("ConcurrencyLimiter", () => {
  test("最多同时跑 N 个，slot 释放后按 FIFO 补位", async () => {
    const limiter = new ConcurrencyLimiter(2);
    let active = 0;
    let maxActive = 0;
    const started: number[] = [];
    const tasks = Array.from({ length: 5 }, (_value, index) =>
      limiter.run(async () => {
        started.push(index);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return index;
      }),
    );
    const results = await Promise.all(tasks);
    assert.deepEqual(results, [0, 1, 2, 3, 4]);
    assert.equal(maxActive, 2);
    assert.equal(limiter.activeCount, 0);
    assert.equal(limiter.pendingCount, 0);
  });

  test("任务 reject 或同步抛错都会释放 slot，不会卡死后续任务", async () => {
    const limiter = new ConcurrencyLimiter(1);
    await assert.rejects(
      limiter.run(async () => {
        throw new Error("async boom");
      }),
      /async boom/,
    );
    await assert.rejects(
      limiter.run(() => {
        throw new Error("sync boom");
      }),
      /sync boom/,
    );
    const ok = await limiter.run(async () => "ok");
    assert.equal(ok, "ok");
    assert.equal(limiter.activeCount, 0);
    assert.equal(limiter.pendingCount, 0);
  });

  test("上限参数不合法直接报错", () => {
    assert.throws(() => new ConcurrencyLimiter(0), RangeError);
  });
});
