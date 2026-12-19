/**
 * writeXlsxCells 的账：改值 / 改公式 / 清空 / 新行 / 字符串转义，以及**别的部件一个字节
 * 都没动**（样式、合并区、列宽、冻结窗格、条件格式、数据验证、图片、另一张表）、
 * 冲突拒绝、越界拒绝、太大拒绝、坏文件、共享公式组长、原子写失败。
 *
 * 样张现造（ExcelJS 写、我们补）：比往仓里塞二进制样张可控。保真那几条用两种证据：
 *   1. 目标表之外的 zip 条目逐字节相等（样式 / 媒体 / 另一张表都在这里）；
 *   2. 目标表的 XML 去掉被改的那一格后与改前**完全相同**——证明补丁只碰了那一格。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS, { type Buffer as ExcelJsBuffer } from "exceljs";
import JSZip from "jszip";
import { writeXlsxCells } from "./edit.ts";
import { readXlsxPreview } from "./read.ts";
import { holdExclusive, waitReadable } from "./hold-lock.test-util.ts";
import { XLSX_MAX_BYTES, XLSX_PREVIEW_COLS, XLSX_PREVIEW_ROWS } from "../../shared/xlsx.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-xlsx-edit-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 1×1 的透明 PNG（够证明媒体条目原样带过去了） */
const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * 样张：两张表 + 样式（粗体 / 红字 / 黄底 / 边框）+ 合并区 + 列宽 + 冻结 + 条件格式 +
 * 数据验证 + 图片。目标表里 C5 是空的（改值的落点），D2:D4 是一组共享公式。
 */
async function sampleWorkbook(path: string): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  const data = workbook.addWorksheet("Data");
  data.getCell("A1").value = "name";
  data.getCell("B1").value = "qty";
  data.getCell("A1").font = { bold: true, color: { argb: "FFFF0000" } };
  data.getCell("A1").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } };
  data.getCell("B2").value = 5;
  data.getCell("B2").border = { top: { style: "thin" } };
  data.getCell("B2").numFmt = "0.00";
  data.mergeCells("A3:C3");
  data.getCell("A3").value = "merged";
  data.getColumn(2).width = 33;
  data.views = [{ state: "frozen", xSplit: 1, ySplit: 1, topLeftCell: "B2" }];
  data.addConditionalFormatting({
    ref: "B2:B10",
    rules: [
      {
        type: "cellIs",
        operator: "greaterThan",
        priority: 1,
        formulae: ["3"],
        style: { fill: { type: "pattern", pattern: "solid", bgColor: { argb: "FF00FF00" } } },
      },
    ],
  });
  data.getCell("A2").dataValidation = { type: "list", allowBlank: true, formulae: ['"a,b,c"'] };
  // 共享公式：D2 是组长（ref 由 ExcelJS 写出来），D3 / D4 是成员
  data.getCell("C2").value = 2;
  data.getCell("D2").value = { formula: "C2*2", result: 4 };
  data.getCell("D3").value = { sharedFormula: "D2", result: 6 };
  data.getCell("D4").value = { sharedFormula: "D2", result: 8 };
  // ExcelJS 的 d.ts 自带一个假的 Buffer（extends ArrayBuffer），与 node 的 Buffer 不兼容
  const imageId = workbook.addImage({ buffer: PIXEL_PNG as unknown as ExcelJsBuffer, extension: "png" });
  data.addImage(imageId, "F2:F6");

  const other = workbook.addWorksheet("Other");
  other.getCell("A1").value = "keep me";
  other.getCell("A1").font = { italic: true };
  await workbook.xlsx.writeFile(path);
}

/** 目标工作表在 zip 里的键（ExcelJS 总是把第一张表写成 sheet1.xml） */
const SHEET_PART = "xl/worksheets/sheet1.xml";

/**
 * 保护表样张：Locked 带 `<sheetProtection>`（且开了几个 allow 标志），Open 不保护。
 * allow 标志不影响判定：表被保护就整张拒。
 */
async function protectedWorkbook(path: string): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  const locked = workbook.addWorksheet("Locked");
  locked.getCell("A1").value = "keep";
  locked.getCell("B2").value = 1;
  await locked.protect("pw", { selectLockedCells: true, formatCells: true, insertRows: true });
  const open = workbook.addWorksheet("Open");
  open.getCell("A1").value = "free";
  await workbook.xlsx.writeFile(path);
}

/** 往 workbook.xml 里插一条**公式型**定义名（ExcelJS 只会写引用型，危险函数只能手造） */
async function withDefinedName(path: string, name: string, formula: string): Promise<void> {
  const zip = await readZip(path);
  const part = zip.file("xl/workbook.xml");
  assert.ok(part !== null);
  const xml = await part.async("string");
  const block = `<definedNames><definedName name="${name}">${formula}</definedName></definedNames>`;
  const patched = xml.includes("</definedNames>")
    ? xml.replace("</definedNames>", `${block}</definedNames>`)
    : xml.replace("</workbook>", `${block}</workbook>`);
  zip.file("xl/workbook.xml", patched);
  await writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));
}

const readZip = async (path: string): Promise<JSZip> => JSZip.loadAsync(await readFile(path));

/** zip 里每个条目的字节 */
async function zipEntries(zip: JSZip): Promise<Map<string, Buffer>> {
  const entries = new Map<string, Buffer>();
  for (const name of Object.keys(zip.files)) {
    const entry = zip.file(name);
    if (entry === null) continue;
    entries.set(name, await entry.async("nodebuffer"));
  }
  return entries;
}

async function sheetXml(path: string): Promise<string> {
  const zip = await readZip(path);
  const part = zip.file(SHEET_PART);
  assert.ok(part !== null, `缺少 ${SHEET_PART}`);
  return part.async("string");
}

/** 一格在 XML 里的整段（`<c r="…"/>` 或 `<c r="…">…</c>`） */
function cellTag(xml: string, ref: string): string {
  const start = xml.indexOf(`<c r="${ref}"`);
  assert.ok(start >= 0, `XML 里找不到 ${ref}`);
  const openEnd = xml.indexOf(">", start);
  if (xml[openEnd - 1] === "/") return xml.slice(start, openEnd + 1);
  const close = xml.indexOf("</c>", openEnd);
  assert.ok(close >= 0, `${ref} 没有闭合`);
  return xml.slice(start, close + "</c>".length);
}

/** 目标表 XML 去掉指定几格之后剩下的部分（用来证明「别的字节没变」） */
function withoutCells(xml: string, refs: readonly string[]): string {
  let out = xml;
  for (const ref of refs) out = out.replace(cellTag(out, ref), "");
  return out;
}

const openWorkbook = async (path: string): Promise<{ workbook: ExcelJS.Workbook; data: ExcelJS.Worksheet }> => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const data = workbook.getWorksheet("Data");
  assert.ok(data !== undefined);
  return { workbook, data };
};

/** `sheetData` 之前 / 之内 / 之后的三个切片（新格格会撑大 `<dimension>`，它在前面的切片里） */
function splitSheetData(xml: string): { head: string; body: string; tail: string } {
  const start = xml.indexOf("<sheetData");
  assert.ok(start >= 0);
  const openEnd = xml.indexOf(">", start) + 1;
  const close = xml.indexOf("</sheetData>");
  return { head: xml.slice(0, start), body: xml.slice(openEnd, close), tail: xml.slice(close) };
}

const DIMENSION = /<dimension ref="[^"]*"\/>/;

/** 目标表除 `sheetData` 内容与 `<dimension>` 之外一个字节没变（新建行的场合不能直接用整串相等） */
function assertOnlySheetDataGrew(beforeXml: string, afterXml: string, addedRow: string): void {
  const before = splitSheetData(beforeXml);
  const after = splitSheetData(afterXml);
  assert.equal(after.head.replace(DIMENSION, ""), before.head.replace(DIMENSION, ""));
  assert.equal(after.tail, before.tail);
  assert.equal(after.body.replace(addedRow, ""), before.body);
  assert.notEqual(after.head, before.head, "dimension 应该被撑大");
}

describe("writeXlsxCells —— 只动指定的格", () => {
  test("改一个已有的格：值对了，目标表之外的 zip 条目逐字节相同，目标表只有那一格变了", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    const beforeXml = await sheetXml(path);
    const beforeEntries = await zipEntries(await readZip(path));

    // B2 是带边框 + numFmt 的格：改它的值，样式必须跟着留在同一格里
    const result = await writeXlsxCells(path, [{ sheet: "Data", row: 2, col: 2, value: 42 }]);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.cells, 1);

    const afterXml = await sheetXml(path);
    assert.equal(cellTag(afterXml, "B2").includes("<v>42</v>"), true);
    // 去掉被改的那一格，整张表 XML 与改前完全相同（dimension 不用撑：B2 本来就在范围内）
    assert.equal(withoutCells(afterXml, ["B2"]), withoutCells(beforeXml, ["B2"]));

    // 其它 zip 条目（styles / media / 另一张表 / content-types …）一个字节都没动
    const afterEntries = await zipEntries(await readZip(path));
    assert.deepEqual([...afterEntries.keys()].sort(), [...beforeEntries.keys()].sort());
    for (const [name, bytes] of beforeEntries) {
      if (name === SHEET_PART) continue;
      assert.equal(Buffer.compare(bytes, afterEntries.get(name) as Buffer), 0, `${name} 被改动了`);
    }
    assert.notEqual(Buffer.compare(before, await readFile(path)), 0, "文件应当真的被写过");

    // 读回来：值、样式、合并、列宽、冻结、条件格式、数据验证、图片、另一张表全都在
    const original = await openWorkbook(path);
    const cell = original.data.getCell("B2");
    assert.equal(cell.value, 42);
    assert.equal(cell.numFmt, "0.00", "改值不该顺手把数字格式抹掉");
    assert.equal(cell.border?.top?.style, "thin");
    const header = original.data.getCell("A1");
    assert.equal(header.font?.bold, true);
    assert.equal(header.fill?.type, "pattern");
    assert.equal(original.data.getCell("B2").border?.top?.style, "thin");
    assert.equal(original.data.getCell("B2").numFmt, "0.00");
    assert.equal(original.data.getColumn(2).width, 33);
    assert.deepEqual(original.data.model.merges, ["A3:C3"]);
    // 条件格式不在 ExcelJS 的公开类型里（运行时在 worksheet 上），按模型读
    assert.equal((original.data as unknown as { conditionalFormattings: unknown[] }).conditionalFormattings.length, 1);
    assert.equal(original.data.getCell("A2").dataValidation?.type, "list");
    assert.equal(original.data.getImages().length, 1);
    assert.equal(original.workbook.getWorksheet("Other")?.getCell("A1").value, "keep me");
    assert.deepEqual(original.data.views, [
      {
        workbookViewId: 0,
        rightToLeft: false,
        state: "frozen",
        xSplit: 1,
        ySplit: 1,
        topLeftCell: "B2",
        showRuler: true,
        showRowColHeaders: true,
        showGridLines: true,
        zoomScale: 100,
        zoomScaleNormal: 100,
      },
    ]);
  });

  test("写一个空格子（新行）：值对了，表里只有新插入的那行变了，dimension 撑大", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const beforeXml = await sheetXml(path);
    assert.equal(beforeXml.includes('<c r="C5"'), false, "C5 本来必须是空格");

    const result = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, value: 42 }]);
    assert.equal(result.kind, "ok");
    const afterXml = await sheetXml(path);
    const tag = cellTag(afterXml, "C5");
    assert.equal(tag, '<c r="C5"><v>42</v></c>');
    assertOnlySheetDataGrew(beforeXml, afterXml, `<row r="5">${tag}</row>`);
    assert.equal((await openWorkbook(path)).data.getCell("C5").value, 42);
  });

  test("改一个字符串：尖括号 / 引号 / 中文原样进去，预览读到同一条文本", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const text = `a<b>&"c" 中文`;
    const result = await writeXlsxCells(path, [
      { sheet: "Data", row: 5, col: 1, value: text },
      { sheet: "Data", row: 6, col: 1, value: "线段的长度" },
    ]);
    assert.equal(result.kind, "ok");
    const { data } = await openWorkbook(path);
    assert.equal(data.getCell("A5").value, text);
    assert.equal(data.getCell("A6").value, "线段的长度");

    const preview = await readXlsxPreview(path);
    assert.equal(preview.kind, "workbook");
    if (preview.kind !== "workbook") return;
    assert.equal(preview.sheet.rows[4]?.[0]?.text, text);
  });

  test("写公式：只有 <f> 没有 <v>（不假装算过），读回来 formula 原文在、缓存值空缺", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const beforeXml = await sheetXml(path);
    const result = await writeXlsxCells(path, [
      { sheet: "Data", row: 5, col: 2, formula: "=SUM(B2:B4)" },
    ]);
    assert.equal(result.kind, "ok");
    const xml = await sheetXml(path);
    const tag = cellTag(xml, "B5");
    assert.equal(tag.includes("<f>SUM(B2:B4)</f>"), true);
    assert.equal(tag.includes("<v>"), false, "没有重算，就不能写缓存值");
    assert.equal(beforeXml.includes('<c r="B5"'), false);
    assertOnlySheetDataGrew(beforeXml, xml, `<row r="5">${tag}</row>`);

    const { data } = await openWorkbook(path);
    assert.equal(data.getCell("B5").formula, "SUM(B2:B4)");
    const preview = await readXlsxPreview(path);
    assert.equal(preview.kind, "workbook");
    if (preview.kind !== "workbook") return;
    const cell = preview.sheet.rows[4]?.[1];
    assert.equal(cell?.formula, "SUM(B2:B4)");
    assert.equal(cell?.text, "");
  });

  test("清空一格：值没了、样式还在（粗体 / 底色 / numFmt 不被顺手抹掉）", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const result = await writeXlsxCells(path, [{ sheet: "Data", row: 1, col: 1, value: null }]);
    assert.equal(result.kind, "ok");
    const { data } = await openWorkbook(path);
    const cell = data.getCell("A1");
    assert.equal(cell.value, null);
    assert.equal(cell.font?.bold, true);
    assert.equal(cell.fill?.type, "pattern");
    const xml = await sheetXml(path);
    assert.equal(/<c r="A1"[^>]*\/>/.test(xml), true, "清空后留一个带样式的空 <c/>");
  });

  test("一行里改两格 + 写到一个还不存在的行：新行按行号插进去，dimension 撑大", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const result = await writeXlsxCells(path, [
      { sheet: "Data", row: 2, col: 1, value: "apple" },
      { sheet: "Data", row: 2, col: 3, value: 7 },
      { sheet: "Data", row: 9, col: 2, value: "добавлено" },
    ]);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.cells, 3);
    const { data } = await openWorkbook(path);
    assert.equal(data.getCell("A2").value, "apple");
    assert.equal(data.getCell("C2").value, 7);
    assert.equal(data.getCell("B9").value, "добавлено");
    // 同一行的其它格与样式还在
    assert.equal(data.getCell("B2").value, 5);
    assert.equal(data.getCell("B2").numFmt, "0.00");
    const xml = await sheetXml(path);
    // 行序仍然是升序（Excel 认这个）
    const rowNumbers = [...xml.matchAll(/<row r="(\d+)"/g)].map((match) => Number(match[1]));
    assert.deepEqual(rowNumbers, [...rowNumbers].sort((a, b) => a - b));
    assert.equal(/<dimension ref="A1:[A-Z]+9"\/>/.test(xml), true, `dimension 要撑到第 9 行：${xml.slice(0, 400)}`);
  });

  test("同一格给了两次：后给的覆盖先给的（一次保存里不该写两遍）", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const result = await writeXlsxCells(path, [
      { sheet: "Data", row: 5, col: 3, value: 1 },
      { sheet: "Data", row: 5, col: 3, value: 2 },
    ]);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.cells, 1);
    const { data } = await openWorkbook(path);
    assert.equal(data.getCell("C5").value, 2);
  });

  test("写回之后指纹变了：回执带回新的 size / modifiedAt", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    const result = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, value: 42 }]);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    const bytes = await readFile(path);
    assert.equal(result.size, bytes.byteLength);
    assert.notEqual(result.size, before.byteLength);
    assert.equal(Number.isFinite(result.modifiedAt), true);
  });
});

describe("writeXlsxCells —— 拒绝的时候一个字节都不写", () => {
  test("冲突：指纹对不上就回 conflict，文件原样", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const stale = { mtimeMs: 1, size: 999 };
    const before = await readFile(path);
    const result = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, value: 42 }], stale);
    assert.equal(result.kind, "conflict");
    if (result.kind !== "conflict") return;
    assert.equal(result.size, before.byteLength);
    assert.equal(Buffer.compare(before, await readFile(path)), 0);
  });

  test("指纹一致就正常写（mtime + size 都从预览回执原样带回来）", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const preview = await readXlsxPreview(path);
    assert.equal(preview.kind, "workbook");
    if (preview.kind !== "workbook") return;
    const result = await writeXlsxCells(
      path,
      [{ sheet: "Data", row: 5, col: 3, value: 42 }],
      { mtimeMs: preview.modifiedAt, size: preview.size },
    );
    assert.equal(result.kind, "ok");
  });

  test("越界：行 / 列超过可编辑窗口 → out-of-window，附上被拒的那几条", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    const result = await writeXlsxCells(path, [
      { sheet: "Data", row: XLSX_PREVIEW_ROWS + 1, col: 1, value: "x" },
      { sheet: "Data", row: 1, col: XLSX_PREVIEW_COLS + 1, value: "y" },
      { sheet: "Data", row: 2, col: 2, value: 1 },
    ]);
    assert.equal(result.kind, "out-of-window");
    if (result.kind !== "out-of-window") return;
    assert.equal(result.rows, XLSX_PREVIEW_ROWS);
    assert.equal(result.cols, XLSX_PREVIEW_COLS);
    assert.deepEqual(
      result.edits.map((edit) => `${edit.row}:${edit.col}`),
      [`${XLSX_PREVIEW_ROWS + 1}:1`, `1:${XLSX_PREVIEW_COLS + 1}`],
    );
    assert.equal(Buffer.compare(before, await readFile(path)), 0, "越界时连合法的那条也不写");
  });

  test("越界：小于 1 的行列（0-based 混进来）同样拒绝", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const result = await writeXlsxCells(path, [{ sheet: "Data", row: 0, col: 0, value: "x" }]);
    assert.equal(result.kind, "out-of-window");
  });

  test("太大：超过上限直接拒绝，不读内容", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const size = (await readFile(path)).byteLength;
    const result = await writeXlsxCells(path, [{ sheet: "Data", row: 2, col: 2, value: 1 }], undefined, {
      limit: size - 1,
    });
    assert.equal(result.kind, "too-large");
    if (result.kind !== "too-large") return;
    assert.equal(result.limit, size - 1);
    assert.equal(result.size, size);
    assert.equal(XLSX_MAX_BYTES > size, true);
  });

  test("不是 zip → corrupt；OLE2 头（加密 / 旧版 .xls）→ password", async () => {
    const text = join(dir, "note.xlsx");
    await writeFile(text, "这不是工作簿");
    assert.equal((await writeXlsxCells(text, [{ sheet: "S", row: 1, col: 1, value: 1 }])).kind, "unreadable");
    const encrypted = join(dir, "locked.xlsx");
    await writeFile(encrypted, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]));
    const result = await writeXlsxCells(encrypted, [{ sheet: "S", row: 1, col: 1, value: 1 }]);
    assert.equal(result.kind, "unreadable");
    if (result.kind !== "unreadable") return;
    assert.equal(result.reason, "password");
  });

  test("表名不存在 → sheet-missing，并把现在的表名带回去", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const result = await writeXlsxCells(path, [{ sheet: "Nope", row: 1, col: 1, value: 1 }]);
    assert.equal(result.kind, "unreadable");
    if (result.kind !== "unreadable") return;
    assert.equal(result.reason, "sheet-missing");
    assert.deepEqual(result.sheets, ["Data", "Other"]);
  });

  test("形状不对的改动 → failed（行列必须是整数、值只能是字符串 / 数字 / null）", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    assert.equal(
      (await writeXlsxCells(path, [{ sheet: "Data", row: 1.5, col: 1, value: 1 }])).kind,
      "failed",
    );
    assert.equal(
      (await writeXlsxCells(path, [{ sheet: "", row: 1, col: 1, value: 1 }])).kind,
      "failed",
    );
    assert.equal(
      (
        await writeXlsxCells(path, [
          { sheet: "Data", row: 1, col: 1, value: Number.POSITIVE_INFINITY },
        ])
      ).kind,
      "failed",
    );
    assert.equal(Buffer.compare(before, await readFile(path)), 0);
  });

  test("共享公式：组长与成员的单格写值 / 清空 / 改公式都拒绝；混合批次整批不写", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    const cases: { row: number; role: "master" | "member"; value?: string | number | null; formula?: string }[] = [
      { row: 2, role: "master", value: 1 },
      { row: 2, role: "master", value: null },
      { row: 2, role: "master", formula: "C2*3" },
      { row: 3, role: "member", value: 100 },
      { row: 3, role: "member", value: null },
      { row: 3, role: "member", formula: "C3*3" },
    ];
    for (const entry of cases) {
      const edit =
        entry.formula === undefined
          ? { sheet: "Data", row: entry.row, col: 4, value: entry.value ?? null }
          : { sheet: "Data", row: entry.row, col: 4, formula: entry.formula };
      const refused = await writeXlsxCells(path, [edit]);
      assert.equal(refused.kind, "shared-formula", `应拒绝：${JSON.stringify(edit)}`);
      if (refused.kind !== "shared-formula") continue;
      assert.deepEqual([refused.sheet, refused.row, refused.col], ["Data", entry.row, 4]);
      assert.equal(refused.role, entry.role);
      assert.equal(Buffer.compare(before, await readFile(path)), 0, `${entry.role} 被拒时文件不该变`);
    }

    // 混合批次：一个合法格 + 一个成员格 → 整批不写（全有全无）
    const mixed = await writeXlsxCells(path, [
      { sheet: "Data", row: 5, col: 3, value: 42 },
      { sheet: "Data", row: 3, col: 4, value: 100 },
    ]);
    assert.equal(mixed.kind, "shared-formula");
    assert.equal(Buffer.compare(before, await readFile(path)), 0);

    // 组还在：两格仍是 t="shared"，没有被单格改写拆掉
    const xml = await sheetXml(path);
    assert.equal((xml.match(/<f t="shared"/g) ?? []).length, 3);
  });

  test("原子写失败：原文件一个字节不动，临时文件不残留", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    const result = await writeXlsxCells(
      path,
      [{ sheet: "Data", row: 5, col: 3, value: 42 }],
      undefined,
      {
        commit: async () => {
          throw new Error("disk full");
        },
      },
    );
    assert.equal(result.kind, "failed");
    if (result.kind !== "failed") return;
    assert.match(result.error, /disk full/);
    assert.equal(Buffer.compare(before, await readFile(path)), 0);
    const leftovers = (await readdir(dir)).filter((name) => name !== "book.xlsx");
    assert.deepEqual(leftovers, []);
  });

  test("空改动：不写盘、回 ok(0)", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    const result = await writeXlsxCells(path, []);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.cells, 0);
    assert.equal(Buffer.compare(before, await readFile(path)), 0);
  });
});

describe("writeXlsxCells —— 带前缀的 OOXML（OfficeCLI 重写过的文件）", () => {
  test("沿用文件自己的前缀，不把整份改写成另一种风格", async () => {
    const path = join(dir, "prefixed.xlsx");
    await sampleWorkbook(path);
    // 模拟 OfficeCLI 的重写：元素名与属性名都加上 `x:`（`xmlns` 不动，它是标准写法）
    const zip = await readZip(path);
    const part = zip.file(SHEET_PART);
    assert.ok(part !== null);
    const xml = await part.async("string");
    const prefixed = xml.replace(/<[^>]*>/g, (tag) => {
      const named = tag.replace(/^<(\/?)([A-Za-z_][\w.-]*)/, (_whole, slash: string, name: string) => `<${slash}x:${name}`);
      return named.replace(/(\s)([A-Za-z_][\w.-]*)(=)/g, (_whole, space: string, name: string, eq: string) =>
        name === "xmlns" ? _whole : `${space}x:${name}${eq}`,
      );
    });
    assert.match(prefixed, /<x:worksheet/);
    zip.file(SHEET_PART, prefixed);
    await writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));

    const result = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, value: 42 }]);
    assert.equal(result.kind, "ok");
    const after = await sheetXml(path);
    assert.match(after, /<x:c (?:x:)?r="C5"><x:v>42<\/x:v><\/x:c>/);
    // 原来带前缀的元素没被换回无前缀的写法
    assert.match(after, /<x:sheetData/);
  });
});


describe("writeXlsxCells —— 保护表：所有写入都拒绝", () => {
  test("值 / 公式 / 清空都回 protected-sheet，文件一个字节不动", async () => {
    const path = join(dir, "protected.xlsx");
    await protectedWorkbook(path);
    const before = await readFile(path);
    const edits = [
      { sheet: "Locked", row: 1, col: 1, value: "overwrite" },
      { sheet: "Locked", row: 3, col: 1, formula: "SUM(B2:B4)" },
      { sheet: "Locked", row: 2, col: 2, value: null },
    ];
    for (const edit of edits) {
      const result = await writeXlsxCells(path, [edit]);
      assert.equal(result.kind, "protected-sheet", `应拒绝：${JSON.stringify(edit)}`);
      if (result.kind !== "protected-sheet") continue;
      assert.equal(result.sheet, "Locked");
      assert.equal(Buffer.compare(before, await readFile(path)), 0);
    }
  });

  test("混合批次：保护表一条 + 不保护表一条 → 整批不写；只写不保护表照常成功，非目标部件不变", async () => {
    const path = join(dir, "protected.xlsx");
    await protectedWorkbook(path);
    const beforeEntries = await zipEntries(await JSZip.loadAsync(await readFile(path)));
    const before = await readFile(path);
    const mixed = await writeXlsxCells(path, [
      { sheet: "Locked", row: 1, col: 1, value: "x" },
      { sheet: "Open", row: 2, col: 1, value: "fine" },
    ]);
    assert.equal(mixed.kind, "protected-sheet");
    assert.equal(Buffer.compare(before, await readFile(path)), 0, "整批都不落盘");

    const openOnly = await writeXlsxCells(path, [{ sheet: "Open", row: 2, col: 1, value: "fine" }]);
    assert.equal(openOnly.kind, "ok");
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(path);
    assert.equal(workbook.getWorksheet("Open")?.getCell("A2").value, "fine");
    assert.equal(workbook.getWorksheet("Locked")?.getCell("A1").value, "keep");

    // 被保护表自己的 XML 逐字节不变；其它非目标部件也都不变
    const afterEntries = await zipEntries(await JSZip.loadAsync(await readFile(path)));
    for (const [name, bytes] of beforeEntries) {
      if (name === "xl/worksheets/sheet2.xml") continue; // 这次只改了 Open
      assert.equal(Buffer.compare(bytes, afterEntries.get(name) as Buffer), 0, `${name} 被改动了`);
    }
  });
});

describe("writeXlsxCells —— 危险公式不进文件", () => {
  test("WEBSERVICE / 嵌套 / _xlfn / 外部工作簿 / URL：回 unsafe-formula 并带位置", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    const cases: { formula: string; rule: string }[] = [
      { formula: '=WEBSERVICE("https://example.com")', rule: "WEBSERVICE" },
      { formula: '=IF(B2>0,SUM(B2:B4),WEBSERVICE("https://example.com"))', rule: "WEBSERVICE" },
      { formula: '=_xlfn.HYPERLINK("https://example.com","x")', rule: "HYPERLINK" },
      { formula: "=[1]Sheet1!A1", rule: "external-reference" },
      { formula: '=INDIRECT("[book.xlsx]Sheet1!A1")', rule: "external-reference" },
      { formula: '="https://example.com/a.csv"', rule: "url" },
    ];
    for (const entry of cases) {
      const result = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, formula: entry.formula }]);
      assert.equal(result.kind, "unsafe-formula", `应拒绝：${entry.formula}`);
      if (result.kind !== "unsafe-formula") continue;
      assert.deepEqual([result.sheet, result.row, result.col], ["Data", 5, 3]);
      assert.equal(result.rule, entry.rule);
      assert.equal(Buffer.compare(before, await readFile(path)), 0);
    }
  });

  test("定义名间接引用：=EVIL() 展开成 WEBSERVICE 也拒绝；正常公式照常写", async () => {
    const path = join(dir, "defined.xlsx");
    await sampleWorkbook(path);
    await withDefinedName(path, "EVIL", 'WEBSERVICE("https://example.com")');
    const before = await readFile(path);
    const blocked = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, formula: "=EVIL()" }]);
    assert.equal(blocked.kind, "unsafe-formula");
    if (blocked.kind === "unsafe-formula") assert.equal(blocked.rule, "WEBSERVICE");
    assert.equal(Buffer.compare(before, await readFile(path)), 0);

    const safe = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, formula: "=SUM(B2:B4)" }]);
    assert.equal(safe.kind, "ok");
  });

  test("普通公式不误伤：SUM / IF / 结构化引用照常写进去", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const result = await writeXlsxCells(path, [
      { sheet: "Data", row: 5, col: 3, formula: "=SUM(B2:B4)" },
      { sheet: "Data", row: 6, col: 3, formula: '=IF(B2>0,"ok","no")' },
    ]);
    assert.equal(result.kind, "ok");
  });
});

describe("writeXlsxCells —— 字符串按字面量写", () => {
  test("= + - @ 开头的字符串仍是 inlineStr，不会被解释成公式", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const values = ["=SUM(B2:B4)", "+1", "-1", "@x", "- 1"];
    const result = await writeXlsxCells(
      path,
      values.map((value, index) => ({ sheet: "Data", row: 5 + index, col: 3, value })),
    );
    assert.equal(result.kind, "ok");
    const xml = await sheetXml(path);
    for (const [index, value] of values.entries()) {
      const tag = cellTag(xml, `C${5 + index}`);
      assert.match(tag, /t="inlineStr"/, `${value} 应写成文本`);
      assert.equal(tag.includes("<f>"), false, `${value} 不该变成公式`);
    }
    const { data } = await openWorkbook(path);
    for (const [index, value] of values.entries()) {
      assert.equal(data.getCell(`C${5 + index}`).value, value);
    }
    const preview = await readXlsxPreview(path);
    assert.equal(preview.kind, "workbook");
    if (preview.kind !== "workbook") return;
    assert.equal(preview.sheet.rows[4]?.[2]?.text, values[0]);
    assert.equal(preview.sheet.rows[4]?.[2]?.formula, undefined);
  });
});

describe("writeXlsxCells —— 文件被占用（EBUSY / EPERM / EACCES）", () => {
  const lockedError = (code: string): Error =>
    Object.assign(new Error(`${code}: resource busy or locked, rename`), { code });

  test("三种 errno 都回 file-locked；detail 不带 errno，临时文件清理、原文件不动", async () => {
    const path = join(dir, "book.xlsx");
    await sampleWorkbook(path);
    const before = await readFile(path);
    for (const code of ["EBUSY", "EPERM", "EACCES"]) {
      const result = await writeXlsxCells(
        path,
        [{ sheet: "Data", row: 5, col: 3, value: 42 }],
        undefined,
        {
          commit: async () => {
            throw lockedError(code);
          },
        },
      );
      assert.equal(result.kind, "file-locked", `${code} 应回 file-locked`);
      if (result.kind !== "file-locked") continue;
      assert.doesNotMatch(result.detail, /EBUSY|EPERM|EACCES|errno/);
      assert.equal(Buffer.compare(before, await readFile(path)), 0);
      const leftovers = (await readdir(dir)).filter((name) => name !== "book.xlsx");
      assert.deepEqual(leftovers, [], `${code} 失败后不该残留临时文件`);
    }
  });

  test(
    "真实 EPERM（Windows 只读属性挡住 rename）：同样回 file-locked",
    { skip: process.platform === "win32" ? false : "只读属性在 POSIX 上不挡 rename" },
    async () => {
      const path = join(dir, "book.xlsx");
      await sampleWorkbook(path);
      const before = await readFile(path);
      await chmod(path, 0o444);
      try {
        const result = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, value: 42 }]);
        assert.equal(result.kind, "file-locked");
        if (result.kind === "file-locked") assert.doesNotMatch(result.detail, /EPERM|errno/);
      } finally {
        await chmod(path, 0o666);
      }
      assert.equal(Buffer.compare(before, await readFile(path)), 0);
      const leftovers = (await readdir(dir)).filter((name) => name !== "book.xlsx");
      assert.deepEqual(leftovers, []);
    },
  );

  test(
    "真实独占锁（FileShare.None）：readFile 阶段就回 file-locked，原文件不变",
    { skip: process.platform === "win32" ? false : "FileShare.None 是 Windows 语义" },
    async () => {
      const path = join(dir, "book.xlsx");
      await sampleWorkbook(path);
      const before = await readFile(path);
      const release = await holdExclusive(path, dir);
      try {
        const result = await writeXlsxCells(path, [{ sheet: "Data", row: 5, col: 3, value: 42 }]);
        assert.equal(result.kind, "file-locked");
        if (result.kind === "file-locked") assert.doesNotMatch(result.detail, /EBUSY|EPERM|EACCES|errno/);
      } finally {
        release();
      }
      await waitReadable(path);
      assert.equal(Buffer.compare(before, await readFile(path)), 0);
      // hold-*.ps1 / hold-*.ready 是锁工具自己留下的；不能有 .orbita-tmp
      const leftovers = (await readdir(dir)).filter(
        (name) => name !== "book.xlsx" && !name.startsWith("hold-"),
      );
      assert.deepEqual(leftovers, []);
    },
  );
});
