/**
 * 公式缓存 scan / apply 的账（P0-4 / P0-6）：
 *   - 扫出「有公式没缓存」的格，最多 maxCells，missing 照实报总数；
 *   - 只补数值结果，非数值一个字节不写；
 *   - 没有缺失 / 超过 ZIP 预算 / 不是 zip：结构化跳过，不抛；
 *   - 扫描到写回之间文件变了（哪怕同样大小）→ conflict，盘上文件原样；
 *   - 写回只换受影响的工作表，其它条目的**压缩字节**逐字节不变；
 *   - 带前缀与不带前缀的工作表都能补。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { readXlsxPreview } from "./read.ts";
import { applyFormulaCacheValuesInProcess, scanFormulaCachesInProcess } from "./cache.ts";
import { parseZipDirectory } from "./cache-zip.ts";
import { formulaCellKey } from "./cache-types.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-cache-scan-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** `<c …>…</c>`（允许前缀） */
const cellRe = (ref: string): RegExp =>
  new RegExp(`<((?:[A-Za-z0-9_.-]+:)?)c([^>]*\\br="${ref}"[^>]*)>([\\s\\S]*?)<\\/\\1c>`);

/** `<prefix:v>…</prefix:v>` */
const valueRe = /<(?:[A-Za-z0-9_.-]+:)?v>[^<]*<\/(?:[A-Za-z0-9_.-]+:)?v>/;

/** 复制样张并去掉指定格的缓存值（模拟 officecli 重算后的形态） */
async function withoutCaches(source: string, sheetXml: string, cells: readonly string[]): Promise<string> {
  const zip = await JSZip.loadAsync(await readFile(source));
  const xml = await zip.file(sheetXml)?.async("string");
  assert.ok(xml !== undefined);
  let next = xml;
  for (const ref of cells) {
    const cell = cellRe(ref);
    assert.ok(cell.test(next), `${ref} 应在样张里`);
    next = next.replace(cell, (_whole: string, prefix: string, attrs: string, inner: string) => {
      return `<${prefix}c${attrs}>${inner.replace(valueRe, "")}</${prefix}c>`;
    });
  }
  zip.file(sheetXml, next);
  const path = join(dir, `cached-${source.split(/[\\/]/).pop() as string}`);
  await writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));
  return path;
}

function valuesOf(pairs: readonly [string, string, string][]): Map<string, string> {
  return new Map(pairs.map(([sheet, cell, value]) => [formulaCellKey(sheet, cell), value]));
}

describe("scanFormulaCachesInProcess", () => {
  test("扫出缺缓存的格（含跨表公式），最多 maxCells，missing 报总数", async () => {
    const path = await withoutCaches(join(FIXTURES, "grid-edited.xlsx"), "xl/worksheets/sheet1.xml", ["E4", "E7"]);
    const scan = await scanFormulaCachesInProcess(path);
    assert.ok(scan.kind === "missing");
    assert.equal(scan.total, 3);
    assert.deepEqual(
      scan.cells.map((entry) => `${entry.sheet}!${entry.cell}`).sort(),
      ["汇总!B2", "销售数据!E4", "销售数据!E7"],
    );
    assert.equal(scan.cells.length, 3);
    assert.equal(scan.fingerprint.size, (await stat(path)).size);
    assert.match(scan.fingerprint.sha256, /^[0-9a-f]{64}$/);

    const capped = await scanFormulaCachesInProcess(path, 1);
    assert.ok(capped.kind === "missing");
    assert.equal(capped.cells.length, 1);
    assert.equal(capped.total, 3);
  });

  test("没有缺缓存 → none；不碰文件", async () => {
    const path = join(dir, "full.xlsx");
    await copyFile(join(FIXTURES, "grid-pristine.xlsx"), path);
    const before = await stat(path);
    assert.deepEqual(await scanFormulaCachesInProcess(path), { kind: "none" });
    assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
  });

  test("不是 zip / 空文件：skipped，不抛", async () => {
    const garbage = join(dir, "not-a-zip.xlsx");
    await writeFile(garbage, "nope");
    const skipped = await scanFormulaCachesInProcess(garbage);
    assert.ok(skipped.kind === "skipped");
    assert.match(skipped.reason, /not-a-zip|scan-failed/);

    const empty = join(dir, "empty.xlsx");
    await writeFile(empty, "");
    const emptyScan = await scanFormulaCachesInProcess(empty);
    assert.deepEqual(emptyScan, { kind: "skipped", reason: "empty-file" });
  });

  test("中央目录谎报 33 MB 工作表：解压前按预算跳过", async () => {
    const path = await withoutCaches(join(FIXTURES, "grid-edited.xlsx"), "xl/worksheets/sheet1.xml", ["E4"]);
    const bytes = Buffer.from(await readFile(path));
    // 找到 sheet1 的中央目录记录，把 self-reported uncompressedSize 改成 33 MB
    for (let offset = 0; offset + 46 <= bytes.length; offset += 1) {
      if (bytes.readUInt32LE(offset) !== 0x02014b50) continue;
      const nameLength = bytes.readUInt16LE(offset + 28);
      const name = bytes.toString("utf8", offset + 46, offset + 46 + nameLength);
      if (name !== "xl/worksheets/sheet1.xml") continue;
      bytes.writeUInt32LE(33 * 1024 * 1024, offset + 24);
      break;
    }
    await writeFile(path, bytes);
    const scan = await scanFormulaCachesInProcess(path);
    assert.ok(scan.kind === "skipped");
    assert.match(scan.reason, /zip-xml-budget/);
    assert.deepEqual(await readFile(path), bytes, "预检不该碰文件");
  });
});

describe("applyFormulaCacheValuesInProcess", () => {
  test("正常补写：只补数值格，其它 zip 条目的压缩字节不动", async () => {
    const path = await withoutCaches(join(FIXTURES, "grid-edited.xlsx"), "xl/worksheets/sheet1.xml", ["E4", "E7"]);
    const beforeBytes = Buffer.from(await readFile(path));
    const scan = await scanFormulaCachesInProcess(path);
    assert.ok(scan.kind === "missing");

    const result = await applyFormulaCacheValuesInProcess(
      path,
      scan.fingerprint,
      valuesOf([
        ["销售数据", "E4", "660"],
        ["销售数据", "E7", "2378"],
      ]),
    );
    assert.deepEqual(result, { kind: "patched", patched: 2, missing: 3 });

    const after = await readXlsxPreview(path);
    assert.ok(after.kind === "workbook");
    assert.equal(after.sheet.rows[3]?.[4]?.text, "660");
    assert.equal(after.sheet.rows[6]?.[4]?.text, "2378");
    assert.equal(after.sheet.rows[3]?.[4]?.formula, "C4*D4");
    assert.equal(after.sheet.rows[1]?.[4]?.text, "597");
    assert.equal(after.sheet.rows[2]?.[4]?.text, "2598");

    const beforeZip = parseZipDirectory(beforeBytes);
    const afterBytes = await readFile(path);
    const afterZip = parseZipDirectory(afterBytes);
    assert.ok(beforeZip.ok && afterZip.ok);
    const afterByName = new Map(afterZip.entries.map((entry) => [entry.name, entry]));
    for (const entry of beforeZip.entries) {
      if (entry.name === "xl/worksheets/sheet1.xml") continue;
      const next = afterByName.get(entry.name);
      assert.ok(next !== undefined, `缺少 ${entry.name}`);
      assert.deepEqual(
        afterBytes.subarray(next.dataOffset, next.dataOffset + next.compressedSize),
        beforeBytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize),
        `${entry.name} 的压缩字节被改动了`,
      );
    }
  });

  test("非数值结果：不写 <v>、不改文件", async () => {
    const path = await withoutCaches(join(FIXTURES, "grid-edited.xlsx"), "xl/worksheets/sheet1.xml", ["E4"]);
    const before = await readFile(path);
    const scan = await scanFormulaCachesInProcess(path);
    assert.ok(scan.kind === "missing");
    const result = await applyFormulaCacheValuesInProcess(
      path,
      scan.fingerprint,
      valuesOf([["销售数据", "E4", "2026-01-02"]]),
    );
    assert.deepEqual(result, { kind: "none", missing: 3 });
    assert.deepEqual(await readFile(path), before);
  });

  test("扫描之后内容变了（大小相同、mtime 也改回去）：conflict，不覆盖", async () => {
    const path = await withoutCaches(join(FIXTURES, "grid-edited.xlsx"), "xl/worksheets/sheet1.xml", ["E4"]);
    const scan = await scanFormulaCachesInProcess(path);
    assert.ok(scan.kind === "missing");

    const tampered = Buffer.from(await readFile(path));
    const last = tampered.length - 1;
    tampered[last] = (tampered[last] as number) ^ 0xff;
    await writeFile(path, tampered);
    const stamp = new Date(scan.fingerprint.mtimeMs);
    await utimes(path, stamp, stamp);

    const result = await applyFormulaCacheValuesInProcess(
      path,
      scan.fingerprint,
      valuesOf([["销售数据", "E4", "660"]]),
    );
    assert.equal(result.kind, "conflict");
    assert.deepEqual(await readFile(path), tampered);
  });

  test("扫描之后大小变了：conflict，不覆盖", async () => {
    const path = await withoutCaches(join(FIXTURES, "grid-edited.xlsx"), "xl/worksheets/sheet1.xml", ["E4"]);
    const scan = await scanFormulaCachesInProcess(path);
    assert.ok(scan.kind === "missing");
    const grown = Buffer.concat([await readFile(path), Buffer.from("tail")]);
    await writeFile(path, grown);
    const result = await applyFormulaCacheValuesInProcess(
      path,
      scan.fingerprint,
      valuesOf([["销售数据", "E4", "660"]]),
    );
    assert.equal(result.kind, "conflict");
    assert.deepEqual(await readFile(path), grown);
  });

  test("指纹对不上但文件仍是合法 zip：conflict 优先于「没有缺失」（不再扫第二遍）", async () => {
    const path = await withoutCaches(join(FIXTURES, "grid-edited.xlsx"), "xl/worksheets/sheet1.xml", ["E4"]);
    const scan = await scanFormulaCachesInProcess(path);
    assert.ok(scan.kind === "missing");
    const stale = { ...scan.fingerprint, sha256: "0".repeat(64) };
    const result = await applyFormulaCacheValuesInProcess(path, stale, valuesOf([["销售数据", "E4", "660"]]));
    assert.equal(result.kind, "conflict");
  });

  test("不带前缀（默认命名空间）的工作表同样能补", async () => {
    const path = await withoutCaches(join(FIXTURES, "grid-pristine.xlsx"), "xl/worksheets/sheet1.xml", ["E7"]);
    const scan = await scanFormulaCachesInProcess(path);
    assert.ok(scan.kind === "missing");
    const result = await applyFormulaCacheValuesInProcess(
      path,
      scan.fingerprint,
      valuesOf([["销售数据", "E7", "9999"]]),
    );
    assert.equal(result.kind, "patched");
    const after = await readXlsxPreview(path);
    assert.ok(after.kind === "workbook");
    assert.equal(after.sheet.rows[6]?.[4]?.text, "9999");
  });
});
