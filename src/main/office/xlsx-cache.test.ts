/**
 * `fillMissingFormulaCaches` 的编排账：两阶段（scan → 取值 → apply）只在这里串起来，
 * 解压 / 写回的真实行为由 `xlsx/cache.test.ts` 与 `xlsx/cache-service.test.ts` 盖。
 *
 * 钉住的纪律：
 *   - 没有缺缓存：不调用 officecli 取值、不写盘；
 *   - 取值失败 / worker 崩溃：落成 failed，不向上抛（编辑本身不受影响）；
 *   - 扫描到写回之间冲突：原样报 conflict，不重试、不覆盖。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  fillMissingFormulaCaches,
  formulaCellKey,
  isNumericValue,
  MAX_CACHED_CELLS,
  type FormulaCacheApply,
  type FormulaCacheEngine,
  type FormulaCacheScan,
} from "./xlsx-cache.ts";

const FINGERPRINT = { size: 12, mtimeMs: 34, sha256: "f".repeat(64) };

function fakeEngine(scan: FormulaCacheScan, apply: FormulaCacheApply): {
  engine: FormulaCacheEngine;
  scans: string[];
  applies: { path: string; fingerprint: typeof FINGERPRINT; values: Map<string, string>; maxCells: number | undefined }[];
} {
  const scans: string[] = [];
  const applies: {
    path: string;
    fingerprint: typeof FINGERPRINT;
    values: Map<string, string>;
    maxCells: number | undefined;
  }[] = [];
  const engine: FormulaCacheEngine = {
    scan: async (path) => {
      scans.push(path);
      return scan;
    },
    apply: async (path, fingerprint, values, maxCells) => {
      applies.push({ path, fingerprint, values: new Map(values), maxCells });
      return apply;
    },
  };
  return { engine, scans, applies };
}

describe("isNumericValue", () => {
  test("数值文本才算；日期 / 字符串 / 空串不算", () => {
    for (const value of ["660", "-12", "0.5", ".25", "1e3", "2.5E-4"]) assert.equal(isNumericValue(value), true, value);
    for (const value of ["", "2026-01-02", "abc", "1,000", "55%"]) assert.equal(isNumericValue(value), false, value);
  });

  test("MAX_CACHED_CELLS 仍是 200", () => {
    assert.equal(MAX_CACHED_CELLS, 200);
  });
});

describe("fillMissingFormulaCaches", () => {
  test("没有缺失：不调用取值、不写盘", async () => {
    const { engine, applies } = fakeEngine({ kind: "none" }, { kind: "none", missing: 0 });
    let called = false;
    const result = await fillMissingFormulaCaches(
      "book.xlsx",
      async () => {
        called = true;
        return new Map();
      },
      { engine },
    );
    assert.deepEqual(result, { kind: "none", patched: 0, missing: 0 });
    assert.equal(called, false);
    assert.equal(applies.length, 0);
  });

  test("有缺失：先取值，再带着扫描指纹 apply", async () => {
    const { engine, applies } = fakeEngine(
      { kind: "missing", cells: [{ sheet: "表1", cell: "E4" }], total: 3, fingerprint: FINGERPRINT },
      { kind: "patched", patched: 1, missing: 3 },
    );
    const asked: { sheet: string; cell: string }[][] = [];
    const result = await fillMissingFormulaCaches(
      "book.xlsx",
      async (cells) => {
        asked.push(cells.map((entry) => ({ ...entry })));
        return new Map([[formulaCellKey("表1", "E4"), "660"]]);
      },
      { engine },
    );
    assert.deepEqual(asked, [[{ sheet: "表1", cell: "E4" }]]);
    assert.deepEqual(result, { kind: "patched", patched: 1, missing: 3 });
    assert.equal(applies.length, 1);
    assert.equal(applies[0]?.path, "book.xlsx");
    assert.deepEqual(applies[0]?.fingerprint, FINGERPRINT);
    assert.equal(applies[0]?.values.get(formulaCellKey("表1", "E4")), "660");
  });

  test("取值为空（officecli 没给数值）：不 apply、不写盘", async () => {
    const { engine, applies } = fakeEngine(
      { kind: "missing", cells: [{ sheet: "表1", cell: "E4" }], total: 3, fingerprint: FINGERPRINT },
      { kind: "none", missing: 3 },
    );
    const result = await fillMissingFormulaCaches("book.xlsx", async () => new Map(), { engine });
    assert.deepEqual(result, { kind: "none", patched: 0, missing: 3 });
    assert.equal(applies.length, 0);
  });

  test("取值抛错（officecli 挂了）：failed，不向上抛", async () => {
    const { engine, applies } = fakeEngine(
      { kind: "missing", cells: [{ sheet: "表1", cell: "E4" }], total: 1, fingerprint: FINGERPRINT },
      { kind: "patched", patched: 1, missing: 1 },
    );
    const result = await fillMissingFormulaCaches(
      "book.xlsx",
      async () => {
        throw new Error("officecli batch failed");
      },
      { engine },
    );
    assert.equal(result.kind, "failed");
    assert.match(result.reason ?? "", /officecli/);
    assert.equal(applies.length, 0);
  });

  test("扫描线程超时 / 崩溃：failed，不向上抛", async () => {
    const engine: FormulaCacheEngine = {
      scan: async () => {
        throw new Error("formula cache worker timed out after 30s");
      },
      apply: async () => {
        throw new Error("unreachable");
      },
    };
    const result = await fillMissingFormulaCaches("book.xlsx", async () => new Map(), { engine });
    assert.equal(result.kind, "failed");
    assert.match(result.reason ?? "", /timed out/);
  });

  test("扫描预算拒绝：skipped，不取值", async () => {
    const { engine } = fakeEngine({ kind: "skipped", reason: "zip-xml-budget" }, { kind: "none", missing: 0 });
    let called = false;
    const result = await fillMissingFormulaCaches(
      "book.xlsx",
      async () => {
        called = true;
        return new Map();
      },
      { engine },
    );
    assert.deepEqual(result, { kind: "skipped", patched: 0, missing: 0, reason: "zip-xml-budget" });
    assert.equal(called, false);
  });

  test("apply 冲突：conflict，不重试", async () => {
    const { engine, applies } = fakeEngine(
      { kind: "missing", cells: [{ sheet: "表1", cell: "E4" }], total: 1, fingerprint: FINGERPRINT },
      { kind: "conflict", reason: "content-changed" },
    );
    const result = await fillMissingFormulaCaches(
      "book.xlsx",
      async () => new Map([[formulaCellKey("表1", "E4"), "660"]]),
      { engine },
    );
    assert.deepEqual(result, {
      kind: "conflict",
      patched: 0,
      missing: 1,
      reason: "content-changed",
    });
    assert.equal(applies.length, 1);
  });
});
