/**
 * formula-cache worker 的账（P0-1 / P0-2 / P0-5）：
 *   - 真正的 scan / apply 在**线程**里跑（这里直接起源码入口，验证消息协议与产物）；
 *   - 超时丢掉线程、下一次请求重建；
 *   - 线程崩溃只让这一次补缓存失败，不抛到调用方、文件一个字节不动；
 *   - 50 MB 工作簿：主线程事件循环最大停顿 < 200 ms。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import JSZip from "jszip";
import { readXlsxPreview } from "./read.ts";
import { FormulaCacheWorker } from "./cache-service.ts";
import { fillMissingFormulaCaches } from "../office/xlsx-cache.ts";
import { formulaCellKey } from "./cache-types.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-cache-worker-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 源码直跑时的线程入口（打包产物是 out/main/cache-worker.js） */
const sourceWorker = (): Worker => new Worker(new URL("./cache-worker.ts", import.meta.url));

/** 复制样张并去掉 E4 的缓存值（模拟 officecli 重算后的形态） */
async function sheetWithoutE4Cache(): Promise<string> {
  const zip = await JSZip.loadAsync(await readFile(join(FIXTURES, "grid-edited.xlsx")));
  const part = "xl/worksheets/sheet1.xml";
  const xml = await zip.file(part)?.async("string");
  assert.ok(xml !== undefined);
  const cell = /<((?:[A-Za-z0-9_.-]+:)?)c([^>]*\br="E4"[^>]*)>([\s\S]*?)<\/\1c>/;
  assert.ok(cell.test(xml));
  zip.file(
    part,
    xml.replace(cell, (_whole: string, prefix: string, attrs: string, inner: string) => {
      return `<${prefix}c${attrs}>${inner.replace(/<(?:[A-Za-z0-9_.-]+:)?v>[^<]*<\/(?:[A-Za-z0-9_.-]+:)?v>/, "")}</${prefix}c>`;
    }),
  );
  const path = join(dir, "worker.xlsx");
  await writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));
  return path;
}

describe("FormulaCacheWorker", () => {
  test("线程里 scan → apply：缺的格补上，其它表不变", async () => {
    const path = await sheetWithoutE4Cache();
    const engine = new FormulaCacheWorker({ entry: sourceWorker });
    try {
      const scan = await engine.scan(path);
      assert.ok(scan.kind === "missing");
      assert.ok(scan.cells.some((entry) => entry.sheet === "销售数据" && entry.cell === "E4"));

      const applied = await engine.apply(
        path,
        scan.fingerprint,
        new Map([[formulaCellKey("销售数据", "E4"), "660"]]),
      );
      assert.ok(applied.kind === "patched");
      assert.equal(applied.patched, 1);

      const preview = await readXlsxPreview(path);
      assert.ok(preview.kind === "workbook");
      assert.equal(preview.sheet.rows[3]?.[4]?.text, "660");
      assert.equal(preview.sheet.rows[3]?.[4]?.formula, "C4*D4");
    } finally {
      engine.dispose();
    }
  });

  test("超时丢掉线程，下一次请求重建（P0-5）", async () => {
    const path = await sheetWithoutE4Cache();
    let created = 0;
    const engine = new FormulaCacheWorker({
      entry: () => {
        created += 1;
        // 第一条线程永不回执；第二条才是真入口
        return created === 1 ? new Worker("setInterval(() => {}, 1000)", { eval: true }) : sourceWorker();
      },
      timeoutMs: 150,
    });
    try {
      await assert.rejects(engine.scan(path), /超时/);
      const scan = await engine.scan(path);
      assert.ok(scan.kind === "missing");
      assert.equal(created, 2);
    } finally {
      engine.dispose();
    }
  });

  test("线程崩溃：fill 只回 failed，不抛；文件一个字节不动", async () => {
    const path = await sheetWithoutE4Cache();
    const before = await readFile(path);
    const engine = new FormulaCacheWorker({
      entry: () => new Worker("throw new Error('boom')", { eval: true }),
    });
    try {
      const fill = await fillMissingFormulaCaches(
        path,
        async () => new Map([[formulaCellKey("销售数据", "E4"), "660"]]),
        { engine },
      );
      assert.equal(fill.kind, "failed");
      assert.deepEqual(await readFile(path), before);
    } finally {
      engine.dispose();
    }
  });
});

describe("50 MB 工作簿的主线程停顿（P0-2）", () => {
  /** 三张表 + 48 MB 不可压缩的媒体部件：整份 ≈ 48 MB，扫描 / 写回都在 worker 里 */
  async function bigWorkbook(): Promise<string> {
    const xmlEscape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const sheets = ["S1", "S2", "S3"];
    const workbook =
      `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
      sheets
        .map((name, index) => `<sheet name="${name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
        .join("") +
      `</sheets></workbook>`;
    const rels =
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      sheets
        .map(
          (_name, index) =>
            `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ` +
            `Target="worksheets/sheet${index + 1}.xml"/>`,
        )
        .join("") +
      `</Relationships>`;
    const zip = new JSZip();
    zip.file("[Content_Types].xml", "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"/>");
    zip.file("xl/workbook.xml", workbook);
    zip.file("xl/_rels/workbook.xml.rels", rels);
    sheets.forEach((name, index) => {
      zip.file(
        `xl/worksheets/sheet${index + 1}.xml`,
        `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
          `<sheetData><row r="1"><c r="A1"><f>${xmlEscape(`${index + 1}+1`)}</f></c></row></sheetData></worksheet>`,
      );
    });
    // STORE：真实工作簿里的图片 / 嵌入对象同样不可压缩，这样整份文件能达到 48 MB 量级
    zip.file("xl/media/image1.bin", randomBytes(48 * 1024 * 1024), { compression: "STORE" });
    const path = join(dir, "big.xlsx");
    await writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));
    return path;
  }

  test("scan + apply 期间事件循环最大停顿 < 200 ms", { timeout: 180_000 }, async () => {
    const path = await bigWorkbook();
    const size = (await readFile(path)).length;
    assert.ok(size > 40 * 1024 * 1024 && size < 50 * 1024 * 1024, `文件 ${size} 字节`);

    const engine = new FormulaCacheWorker({ entry: sourceWorker });
    const lags: number[] = [];
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      lags.push(now - last);
      last = now;
    }, 10);
    try {
      const fill = await fillMissingFormulaCaches(
        path,
        async (cells) => new Map(cells.map((entry) => [formulaCellKey(entry.sheet, entry.cell), "42"])),
        { engine },
      );
      assert.equal(fill.kind, "patched");
      assert.equal(fill.patched, 3);
    } finally {
      clearInterval(ticker);
      engine.dispose();
    }
    const maxLag = Math.max(...lags);
    assert.ok(maxLag < 200, `主线程最大停顿 ${maxLag.toFixed(1)} ms（采样 ${lags.length} 次）`);
  });
});
