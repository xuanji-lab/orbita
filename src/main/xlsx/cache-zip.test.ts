/**
 * ZIP 预检与重打包的账（P0-3 / P0-6）：
 *   - 预算必须在解压之前拒绝：条目数、总解压字节、单个 XML、压缩比、ZIP64、加密；
 *   - 解压按单条硬上限截断，构造包撒谎也解不出大对象；
 *   - 重打包只换目标条目，其它条目的**压缩字节**原样保留。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import {
  checkZipBudget,
  crc32,
  DEFAULT_ZIP_BUDGET,
  parseZipDirectory,
  readZipEntry,
  rewriteZip,
  ZIP_MAX_XML_BYTES,
} from "./cache-zip.ts";

async function buildZip(files: Record<string, string | Buffer>, compression: "DEFLATE" | "STORE" = "DEFLATE"): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer", compression });
}

const SAMPLE: Record<string, string> = {
  "[Content_Types].xml": "<Types/>",
  "xl/workbook.xml": "<workbook><sheets><sheet name=\"S1\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>",
  "xl/_rels/workbook.xml.rels": "<Relationships><Relationship Id=\"rId1\" Type=\"worksheet\" Target=\"worksheets/sheet1.xml\"/></Relationships>",
  "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1"><f>1+1</f></c></row></sheetData></worksheet>`,
};

/** 中央目录里某条记录的偏移（只在小测试文件上逐字节找签名） */
function centralRecord(bytes: Buffer, name: string): number {
  const needle = Buffer.from(name, "utf8");
  for (let offset = 0; offset + 46 <= bytes.length; offset += 1) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) continue;
    const nameLength = bytes.readUInt16LE(offset + 28);
    if (offset + 46 + nameLength > bytes.length) continue;
    if (bytes.subarray(offset + 46, offset + 46 + nameLength).equals(needle)) return offset;
  }
  throw new Error(`没有找到 ${name} 的中央目录记录`);
}

describe("parseZipDirectory / 预算", () => {
  test("正常 xlsx 目录能读出来；条目名与数据偏移对得上", async () => {
    const bytes = await buildZip(SAMPLE);
    const parsed = parseZipDirectory(bytes);
    assert.ok(parsed.ok);
    const names = parsed.entries.filter((entry) => !entry.name.endsWith("/")).map((entry) => entry.name).sort();
    assert.deepEqual(names, Object.keys(SAMPLE).sort());
    const sheet = parsed.entries.find((entry) => entry.name === "xl/worksheets/sheet1.xml");
    assert.ok(sheet !== undefined);
    const read = readZipEntry(bytes, sheet, ZIP_MAX_XML_BYTES);
    assert.ok(read.ok);
    assert.match(read.data.toString("utf8"), /<f>1\+1<\/f>/);
    assert.deepEqual(checkZipBudget(bytes, parsed.entries), { ok: true });
  });

  test("不是 zip / 截断：not-a-zip，不抛", async () => {
    for (const bytes of [Buffer.from("nope"), Buffer.alloc(0), Buffer.from("PK\u0003\u0004truncated")]) {
      const parsed = parseZipDirectory(bytes);
      assert.equal(parsed.ok, false);
    }
  });

  test("ZIP64 标记：结构化解压前拒绝", () => {
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    const parsed = parseZipDirectory(eocd);
    assert.ok(!parsed.ok);
    assert.match(parsed.reason, /zip64/);
  });

  test("条目数 / 总解压字节 / 单个 XML / 压缩比都按预算拒绝", async () => {
    const bytes = await buildZip(SAMPLE);
    const parsed = parseZipDirectory(bytes);
    assert.ok(parsed.ok);

    assert.equal(
      checkZipBudget(bytes, parsed.entries, { ...DEFAULT_ZIP_BUDGET, maxEntries: 1 }).ok,
      false,
    );
    assert.equal(
      checkZipBudget(bytes, parsed.entries, { ...DEFAULT_ZIP_BUDGET, maxTotalUncompressedBytes: 10 }).ok,
      false,
    );
    const xml = checkZipBudget(bytes, parsed.entries, { ...DEFAULT_ZIP_BUDGET, maxXmlBytes: 4 });
    assert.ok(!xml.ok);
    assert.match(xml.reason, /zip-xml-budget/);
    // 1 MB 的重复 XML 才会压出高压缩比（小部件 ZIP 往往直接 STORE）
    const repetitive = await buildZip({ "xl/worksheets/huge.xml": "<row/>".repeat(200_000) });
    const repetitiveParsed = parseZipDirectory(repetitive);
    assert.ok(repetitiveParsed.ok);
    const ratio = checkZipBudget(repetitive, repetitiveParsed.entries, {
      ...DEFAULT_ZIP_BUDGET,
      ratioMinBytes: 1,
      maxCompressionRatio: 1.01,
    });
    assert.ok(!ratio.ok);
    assert.match(ratio.reason, /zip-ratio-budget/);
  });

  test("改中央目录里的解压尺寸（谎报）也躲不过单 XML 预算", async () => {
    const bytes = await buildZip(SAMPLE);
    const patched = Buffer.from(bytes);
    const record = centralRecord(patched, "xl/worksheets/sheet1.xml");
    patched.writeUInt32LE(33 * 1024 * 1024, record + 24);
    const parsed = parseZipDirectory(patched);
    assert.ok(parsed.ok);
    const budget = checkZipBudget(patched, parsed.entries);
    assert.ok(!budget.ok);
    assert.match(budget.reason, /zip-xml-budget/);
  });

  test("加密标志：预算拒绝（公式缓存不处理加密包）", async () => {
    const bytes = await buildZip(SAMPLE);
    const patched = Buffer.from(bytes);
    const record = centralRecord(patched, "xl/worksheets/sheet1.xml");
    patched.writeUInt16LE(patched.readUInt16LE(record + 8) | 0x0001, record + 8);
    const parsed = parseZipDirectory(patched);
    assert.ok(parsed.ok);
    const budget = checkZipBudget(patched, parsed.entries);
    assert.ok(!budget.ok);
    assert.match(budget.reason, /zip-encrypted/);
  });

  test("解压硬上限：超过上限直接拒绝，不先解完", async () => {
    const bytes = await buildZip(SAMPLE);
    const parsed = parseZipDirectory(bytes);
    assert.ok(parsed.ok);
    const sheet = parsed.entries.find((entry) => entry.name === "xl/worksheets/sheet1.xml");
    assert.ok(sheet !== undefined);
    const read = readZipEntry(bytes, sheet, 8);
    assert.ok(!read.ok);
    assert.match(read.reason, /zip-entry-too-large/);
  });
});

describe("rewriteZip", () => {
  test("只换目标条目：其它条目的压缩字节逐字节保持，输出仍是可读 zip", async () => {
    const before = await buildZip(SAMPLE);
    const parsed = parseZipDirectory(before);
    assert.ok(parsed.ok);
    const replacement = "<worksheet><sheetData><row r=\"1\"><c r=\"A1\"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>";
    const rewritten = rewriteZip(before, parsed.entries, new Map([["xl/worksheets/sheet1.xml", Buffer.from(replacement)]]));
    assert.ok(rewritten.ok);
    const after = rewritten.bytes;

    const afterParsed = parseZipDirectory(after);
    assert.ok(afterParsed.ok);
    const afterByName = new Map(afterParsed.entries.map((entry) => [entry.name, entry]));
    for (const entry of parsed.entries) {
      const next = afterByName.get(entry.name);
      assert.ok(next !== undefined, `缺少 ${entry.name}`);
      if (entry.name === "xl/worksheets/sheet1.xml") continue;
      // 压缩数据原样拷贝（不是「重新压缩后内容相同」）
      assert.deepEqual(
        after.subarray(next.dataOffset, next.dataOffset + next.compressedSize),
        before.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize),
        `${entry.name} 的压缩字节被改动了`,
      );
    }

    const zip = await JSZip.loadAsync(after);
    assert.equal(await zip.file("xl/workbook.xml")?.async("string"), SAMPLE["xl/workbook.xml"]);
    assert.match(await zip.file("xl/worksheets/sheet1.xml")?.async("string") ?? "", /<v>2<\/v>/);
  });

  test("crc32 与标准值一致", () => {
    assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  });
});
