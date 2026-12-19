/**
 * `fs:write-xlsx` 的实做（契约在 `shared/xlsx.ts`）。**纯模块**（同 `read.ts` 的先例）：
 * 不 import electron，白名单校验在 ipc.ts 做完才把真实路径传进来，`node --test` 能直接加载。
 *
 * **只动目标单元格的那段 XML，别的部件一个字节不改。** 这件事是本模块的全部理由：
 *
 *   - 用 ExcelJS「读进来 → 改一格 → 整份写回去」会把所有它不认识的部件悄悄丢掉——图表、
 *     数据透视表、切片器、自定义 XML 都不在它的模型里。用户改一个数字，图表就没了，
 *     而且没有任何提示。这与「不改坏别的东西」正好相反。
 *   - 所以这里走 **OOXML zip 级补丁**：JSZip 只解出目标工作表的 `xl/worksheets/sheetN.xml`，
 *     在其中定位到那一格的 `<c>`（没有就按列序插一个），替换成新的 `<c>`；样式（`s="…"`）
 *     原样带上，公式、合并区、条件格式、数据验证、图片、列宽、冻结窗格都在**别的 XML
 *     部件里**，我们连碰都不碰。写测试时逐条比对 zip 条目的字节可以证明这一点。
 *
 * 几条硬规矩：
 *   1. **原子写**：先写同目录的临时文件再 rename 盖过去；失败就删临时文件，原文件不动。
 *      文件被别的程序占着（Windows 的 EBUSY / EPERM / EACCES）回结构化的 `file-locked`，
 *      不把 errno 甩给界面。
 *   2. **冲突闸**：调用方带来的指纹（mtime + size）与盘上不符就回 `conflict`、不写盘——
 *      agent 的 `edit_office` 改过同一份文件时，人这边的未保存改动不会被悄悄覆盖。
 *   3. **只认可编辑窗口**（`XLSX_PREVIEW_ROWS × XLSX_PREVIEW_COLS`）：面板没显示过的格
 *      不写，越界回 `out-of-window`，不静默丢弃。
 *   4. **不重算**：写进去的公式只有 `<f>` 没有 `<v>`——我们不是计算引擎，假装算过就是
 *      在表里放假数据。界面据此标「未计算」，数值要 Excel 打开后才更新。
 *   5. **保护表一律不写**：工作表 XML 里有 `<sheetProtection>` 就拒（`protected-sheet`），
 *      不看 allow* 标志——那是 Excel 界面里的允许项，不是「程序化写入安全」。
 *   6. **共享公式一律不碰**：组长（`<f t="shared" ref="…">`）与成员（`t="shared"` 无 ref）
 *      的单格写值 / 清空 / 改公式都拒绝（`shared-formula`）——现有 API 没有「整组替换」
 *      语义，拒绝比悄悄改坏别处的公式好。
 *   7. **危险公式不进文件**：`WEBSERVICE` / `RTD` / `DDE` / `CALL` / `HYPERLINK` / `IMAGE`
 *      之类，以及外部工作簿引用 / URL / 定义名间接引用（见 `formula.ts`）回 `unsafe-formula`。
 *
 * 字符串值一律写 `t="inlineStr"`：`= + - @` 开头的字符串也是文本，不会被当成公式。
 *
 * **带前缀的 OOXML**（`<x:worksheet>` / `<x:row>`，OfficeCLI 重写过的文件）：写回时
 * 沿用文件自己的前缀，不去改它的写法——`read.ts` 的兼容模式只归一化内存副本，原文件
 * 一直是带前缀的样子，我们改一个格不该顺手把它整份重写成另一种风格。
 */
import { randomBytes } from "node:crypto";
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import JSZip from "jszip";
import { xlsxColumnLabel } from "../../shared/office.ts";
import {
  XLSX_MAX_BYTES,
  XLSX_PREVIEW_COLS,
  XLSX_PREVIEW_ROWS,
  type XlsxCellEdit,
  type XlsxFingerprint,
  type XlsxWriteResult,
} from "../../shared/xlsx.ts";
import { unsafeFormulaOf } from "./formula.ts";
import { LOCKED_DETAIL, isLockedError } from "./locked.ts";
import {
  OLE2_MAGIC,
  ZIP_MAGIC,
  attributeOf,
  columnOfRef,
  definedNamesOf,
  escapeXml,
  hasSheetProtection,
  readWorkbookIndex,
  refOf,
  scanCells,
  scanRows,
  sharedFormulaOf,
  startsWithBytes,
} from "./ooxml.ts";

export interface XlsxEditOptions {
  /** 以下三个只为测试注入更小的上限，生产路径用契约常量 */
  limit?: number;
  maxRows?: number;
  maxCols?: number;
  /** 测试注入：「临时文件 → 原文件」那一步（验原子写失败时原文件不动、临时文件不残留） */
  commit?: (from: string, to: string) => Promise<void>;
}

/** 归一化之后的一格改动：坐标已过窗口校验，公式已去掉前导 `=` */
interface CellEdit {
  sheet: string;
  row: number;
  col: number;
  /** null = 清空；`formula` 有值时忽略它 */
  value: string | number | null;
  formula: string | null;
}

const failMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** 结构化 file-locked（原文件没动；detail 不带 errno 原文） */
const fileLocked = (): XlsxWriteResult => ({ kind: "file-locked", detail: LOCKED_DETAIL });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** 一格的 XML。样式（`s`）原样带上；公式优先于值；null 值 = 清空但留样式 */
function cellXml(prefix: string, row: number, col: number, style: string | null, edit: CellEdit): string {
  const p = prefix;
  const attrs = [` r="${refOf(row, col)}"`];
  if (style !== null && style !== "") attrs.push(` s="${escapeXml(style)}"`);
  if (edit.formula !== null) return `<${p}c${attrs.join("")}><${p}f>${escapeXml(edit.formula)}</${p}f></${p}c>`;
  if (edit.value === null) return `<${p}c${attrs.join("")}/>`;
  if (typeof edit.value === "number") {
    return `<${p}c${attrs.join("")}><${p}v>${edit.value}</${p}v></${p}c>`;
  }
  return (
    `<${p}c${attrs.join("")} t="inlineStr"><${p}is><${p}t xml:space="preserve">` +
    `${escapeXml(edit.value)}</${p}t></${p}is></${p}c>`
  );
}

interface RowPatchResult {
  inner: string;
  /** 往共享公式（组长或成员）里写值 / 清空 / 改公式：整组会失去定义，这一格不写 */
  refused: SharedFormulaRefusal | null;
}

/** 被共享公式拒掉的那一格（role 进回执） */
type SharedFormulaRefusal = CellEdit & { role: "master" | "member" };

/** 一行的改写：目标格替换、缺的格按列序插入，其它格与空白一个字节不动 */
function patchRow(inner: string, prefix: string, row: number, edits: readonly CellEdit[]): RowPatchResult {
  const cells = scanCells(inner);
  if (cells === null) return { inner, refused: null };

  const ops: { start: number; end: number; text: string; order: number }[] = [];
  for (const edit of edits) {
    const existing = cells.find((cell) => cell.col === edit.col);
    if (existing !== undefined) {
      // 共享公式的组长与成员都不单独改写：组长是整组定义的来源，成员的公式由组长推出来
      const shared = sharedFormulaOf(existing.body);
      if (shared !== null) return { inner, refused: { ...edit, role: shared.role } };
      const style = attributeOf(existing.attributes, "s");
      ops.push({
        start: existing.start,
        end: existing.end,
        text: cellXml(prefix, row, edit.col, style, edit),
        order: edit.col,
      });
      continue;
    }
    const anchor = cells.find((cell) => cell.col > edit.col);
    const at = anchor?.start ?? inner.length;
    ops.push({ start: at, end: at, text: cellXml(prefix, row, edit.col, null, edit), order: edit.col });
  }
  ops.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);

  let out = "";
  let cursor = 0;
  for (const op of ops) {
    if (op.start < cursor) continue; // 重叠的插入点已经过（不会发生，防御）
    out += inner.slice(cursor, op.start);
    out += op.text;
    cursor = op.end;
  }
  out += inner.slice(cursor);
  return { inner: out, refused: null };
}

/** 一行里最右边那格的列号（新建行的插入点按它算维度） */
function dimensionOf(xml: string): { top: number; left: number; bottom: number; right: number } | null {
  const match = /<([A-Za-z_][\w.-]*:)?dimension\b([^>]*?)\/?>/.exec(xml);
  if (match === null) return null;
  const ref = attributeOf(match[2] ?? "", "ref");
  if (ref === null) return null;
  const parts = ref.split(":");
  const first = parts[0] ?? "";
  const last = parts[1] ?? first;
  const firstCol = columnOfRef(first);
  const lastCol = columnOfRef(last);
  const firstRow = Number.parseInt(first.replace(/^[A-Za-z]+/, ""), 10);
  const lastRow = Number.parseInt(last.replace(/^[A-Za-z]+/, ""), 10);
  if (firstCol === null || lastCol === null || !Number.isFinite(firstRow) || !Number.isFinite(lastRow)) return null;
  return { top: firstRow, left: firstCol, bottom: lastRow, right: lastCol };
}

/** 新写的格伸出了 `<dimension>` 就把它撑大（只撑不放：缩回去没有意义，也更容易出错） */
function expandDimension(xml: string, maxRow: number, maxCol: number): string {
  const current = dimensionOf(xml);
  if (current === null) return xml;
  if (maxRow <= current.bottom && maxCol <= current.right) return xml;
  const bottom = Math.max(maxRow, current.bottom);
  const right = Math.max(maxCol, current.right);
  const ref = `${xlsxColumnLabel(current.left - 1)}${current.top}:${xlsxColumnLabel(right - 1)}${bottom}`;
  return xml.replace(
    /(<([A-Za-z_][\w.-]*:)?dimension\b[^>]*?\sref\s*=\s*)("[^"]*"|'[^']*')/,
    (_whole, head: string) => `${head}"${ref}"`,
  );
}

/**
 * 把一批改动打进一张表的 XML。返回 null = 结构不像一张工作表（调用方按 corrupt 拒绝）。
 * 除 `sheetData` 里被改的那几格（以及为新行、新格插入的标签）之外，整段 XML 原样保留。
 */
function patchSheetXml(
  xml: string,
  edits: readonly CellEdit[],
): { xml: string } | { refused: SharedFormulaRefusal } | null {
  const open = /<([A-Za-z_][\w.-]*:)?sheetData\b([^>]*?)(\/?)>/.exec(xml);
  if (open === null) return null;
  const prefix = open[1] ?? "";
  const selfClosing = (open[3] ?? "") === "/";
  const openStart = open.index;
  const openEnd = openStart + open[0].length;
  let body = "";
  // 闭合标签之后的那一段（原样拼回去）
  let tail = xml.slice(openEnd);
  if (!selfClosing) {
    const close = xml.indexOf(`</${prefix}sheetData>`, openEnd);
    if (close < 0) return null;
    body = xml.slice(openEnd, close);
    tail = xml.slice(close + `</${prefix}sheetData>`.length);
  }

  const rows = scanRows(body);
  if (rows === null) return null;

  // 按行分组（同一行的多格一起改写，row 的 XML 只重建一次）
  const byRow = new Map<number, CellEdit[]>();
  for (const edit of edits) {
    const list = byRow.get(edit.row);
    if (list === undefined) byRow.set(edit.row, [edit]);
    else list.push(edit);
  }

  const replacements = new Map<number, string>(); // 行号 → 新的整段 row XML
  const additions: { row: number; text: string }[] = [];
  for (const [rowNumber, rowEdits] of byRow) {
    const existing = rows.find((row) => row.number === rowNumber);
    if (existing !== undefined) {
      const patched = patchRow(existing.inner, existing.prefix, rowNumber, rowEdits);
      if (patched.refused !== null) return { refused: patched.refused };
      // 自闭合的 `<row r="5"/>` 也要展开成带内容的行：新格得有个地方待着
      replacements.set(
        rowNumber,
        `<${existing.prefix}row${existing.attributes}>${patched.inner}</${existing.prefix}row>`,
      );
      continue;
    }
    const inner = rowEdits
      .slice()
      .sort((a, b) => a.col - b.col)
      .map((edit) => cellXml(prefix, rowNumber, edit.col, null, edit))
      .join("");
    additions.push({ row: rowNumber, text: `<${prefix}row r="${rowNumber}">${inner}</${prefix}row>` });
  }

  // 重建 sheetData 的内容：逐行复制（改过的换成新的），新增行按行号插到正确位置
  let out = "";
  let cursor = 0;
  const pending = additions.slice().sort((a, b) => a.row - b.row);
  const flushAdditions = (before: number): void => {
    let next = pending[0];
    while (next !== undefined && next.row < before) {
      out += next.text;
      pending.shift();
      next = pending[0];
    }
  };
  for (const row of rows) {
    flushAdditions(row.number);
    out += body.slice(cursor, row.start);
    out += replacements.get(row.number) ?? body.slice(row.start, row.end);
    cursor = row.end;
  }
  out += body.slice(cursor);
  for (const addition of pending) out += addition.text;

  const rebuilt = selfClosing
    ? `<${prefix}sheetData>${out}</${prefix}sheetData>`
    : `<${prefix}sheetData${open[2] ?? ""}>${out}</${prefix}sheetData>`;
  const patchedXml = xml.slice(0, openStart) + rebuilt + tail;
  const maxRow = Math.max(...edits.map((edit) => edit.row));
  const maxCol = Math.max(...edits.map((edit) => edit.col));
  return { xml: expandDimension(patchedXml, maxRow, maxCol) };
}

/** 请求里的一格改动 → 归一化形态；形状不对回一句人话 */
function normalizeEdit(edit: XlsxCellEdit, index: number): CellEdit | string {
  if (!isRecord(edit)) return `第 ${index + 1} 条改动不是对象`;
  if (typeof edit.sheet !== "string" || edit.sheet.trim() === "") return `第 ${index + 1} 条改动缺工作表名`;
  if (!Number.isInteger(edit.row) || !Number.isInteger(edit.col)) {
    return `第 ${index + 1} 条改动的行列不是整数（行列是 1-based）`;
  }
  const formulaRaw = typeof edit.formula === "string" ? edit.formula.trim().replace(/^=/, "").trim() : null;
  const formula = formulaRaw === null || formulaRaw === "" ? null : formulaRaw;
  if (formula !== null) {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(formula)) return `第 ${index + 1} 条改动的公式里有控制字符`;
    return { sheet: edit.sheet, row: edit.row, col: edit.col, value: null, formula };
  }
  const value = edit.value ?? null;
  if (value !== null && typeof value !== "string" && typeof value !== "number") {
    return `第 ${index + 1} 条改动的值既不是字符串也不是数字`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return `第 ${index + 1} 条改动是 NaN / Infinity，Excel 存不了这种数`;
  }
  return { sheet: edit.sheet, row: edit.row, col: edit.col, value, formula: null };
}

/**
 * 把一批单元格改动写回一份 .xlsx（调用方已过白名单并确认 `.xlsx` 扩展名）。
 *
 * 见文件顶注释：只动目标单元格的 XML，原子写，冲突闸，窗口闸，不重算公式；
 * 保护表、共享公式、危险公式在写盘前拒绝。
 * `expected` 缺席 = 不比对指纹（内部 / 测试用；界面永远带指纹）。
 */
export async function writeXlsxCells(
  path: string,
  edits: readonly XlsxCellEdit[],
  expected?: XlsxFingerprint,
  options: XlsxEditOptions = {},
): Promise<XlsxWriteResult> {
  const limit = options.limit ?? XLSX_MAX_BYTES;
  const maxRows = options.maxRows ?? XLSX_PREVIEW_ROWS;
  const maxCols = options.maxCols ?? XLSX_PREVIEW_COLS;
  const commit = options.commit ?? rename;

  const normalized: CellEdit[] = [];
  const byCell = new Map<string, CellEdit>();
  for (const [index, edit] of edits.entries()) {
    const result = normalizeEdit(edit, index);
    if (typeof result === "string") return { kind: "failed", error: result };
    byCell.set(`${result.sheet}\u0000${result.row}\u0000${result.col}`, result);
  }
  for (const edit of byCell.values()) normalized.push(edit);

  // stat / readFile 也可能被独占锁拦住（FileShare.None 在读的时候就 EBUSY / EPERM，
  // 等不到 rename）；这两步同样给结构化结论，原文件没动。
  const stats = await stat(path).catch((cause: unknown) => {
    if (isLockedError(cause)) return null;
    throw cause;
  });
  if (stats === null) return fileLocked();
  if (!stats.isFile()) throw new Error(`Not a file: ${path}`);
  if (stats.size > limit) return { kind: "too-large", limit, size: stats.size };
  if (expected !== undefined && (stats.size !== expected.size || stats.mtimeMs !== expected.mtimeMs)) {
    return { kind: "conflict", size: stats.size, modifiedAt: stats.mtimeMs };
  }
  // 没有要写的东西：一个字节都不碰（也不算失败——界面本来就不该在这种时候发请求）
  if (normalized.length === 0) {
    return { kind: "ok", cells: 0, size: stats.size, modifiedAt: stats.mtimeMs };
  }

  const outOfWindow = normalized.filter(
    (edit) => edit.row < 1 || edit.col < 1 || edit.row > maxRows || edit.col > maxCols,
  );
  if (outOfWindow.length > 0) {
    return {
      kind: "out-of-window",
      rows: maxRows,
      cols: maxCols,
      edits: outOfWindow.map((edit) => ({
        sheet: edit.sheet,
        row: edit.row,
        col: edit.col,
        ...(edit.formula === null ? { value: edit.value } : { formula: edit.formula }),
      })),
    };
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (cause) {
    if (isLockedError(cause)) return fileLocked();
    throw cause;
  }
  if (startsWithBytes(bytes, OLE2_MAGIC)) {
    return { kind: "unreadable", reason: "password", detail: "OLE2 container (encrypted workbook or legacy .xls)" };
  }
  if (!startsWithBytes(bytes, ZIP_MAGIC)) {
    return { kind: "unreadable", reason: "corrupt", detail: "Not a zip container — not an .xlsx file" };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (cause) {
    return { kind: "unreadable", reason: "corrupt", detail: failMessage(cause) };
  }

  const opened = await readWorkbookIndex(zip);
  if (!opened.ok) return { kind: "unreadable", reason: "corrupt", detail: opened.detail };
  const { sheets, partOf, workbookXml } = opened.index;
  const names = sheets.map((sheet) => sheet.name);
  if (names.length === 0) return { kind: "unreadable", reason: "corrupt", detail: "workbook has no sheets" };

  // 危险公式：在打补丁之前、看完整份工作簿（定义名可能把 WEBSERVICE 藏起来）之后
  const definedNames = definedNamesOf(workbookXml);
  for (const edit of normalized) {
    if (edit.formula === null) continue;
    const unsafe = unsafeFormulaOf(edit.formula, definedNames);
    if (unsafe !== null) {
      return {
        kind: "unsafe-formula",
        sheet: edit.sheet,
        row: edit.row,
        col: edit.col,
        rule: unsafe.rule,
        detail: unsafe.detail,
      };
    }
  }

  // 需要改哪几张表：表名 → 那张表的 zip 键
  const wanted = new Set(normalized.map((edit) => edit.sheet));
  for (const name of wanted) {
    if (!names.includes(name)) {
      return { kind: "unreadable", reason: "sheet-missing", detail: `No sheet named "${name}"`, sheets: names };
    }
  }

  // 逐张表打补丁（先在内存里全部算完，任何一张拒绝就整体不写）
  for (const name of wanted) {
    const key = partOf.get(name);
    if (key === undefined) {
      return { kind: "unreadable", reason: "corrupt", detail: `No worksheet part for "${name}"`, sheets: names };
    }
    const entry = zip.file(key);
    if (entry === null) return { kind: "unreadable", reason: "corrupt", detail: `missing ${key}` };
    const xml = await entry.async("string");
    // 保护表：不看 allow* 标志，这张表的所有写入都拒绝
    if (hasSheetProtection(xml)) {
      return {
        kind: "protected-sheet",
        sheet: name,
        detail: "The worksheet is protected (sheetProtection); writes through this path are refused",
      };
    }
    const sheetEdits = normalized.filter((edit) => edit.sheet === name);
    const patched = patchSheetXml(xml, sheetEdits);
    if (patched === null) return { kind: "unreadable", reason: "corrupt", detail: `${key} has no sheetData` };
    if ("refused" in patched) {
      const refused = patched.refused;
      const where = refOf(refused.row, refused.col);
      return {
        kind: "shared-formula",
        sheet: refused.sheet,
        row: refused.row,
        col: refused.col,
        role: refused.role,
        detail:
          refused.role === "master"
            ? `${where} is the head of a shared formula; changing it alone would leave the whole group undefined`
            : `${where} is a member of a shared formula group; changing it alone would break the group`,
      };
    }
    zip.file(key, patched.xml);
  }

  let output: Buffer;
  try {
    output = await zip.generateAsync({ type: "nodebuffer" });
  } catch (cause) {
    return { kind: "failed", error: `打包失败：${failMessage(cause)}` };
  }

  // 原子写：同目录临时文件 → rename。失败就删临时文件，原文件一个字节不动
  const tempPath = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.orbita-tmp`);
  try {
    await writeFile(tempPath, output);
    await commit(tempPath, path);
  } catch (cause) {
    await unlink(tempPath).catch(() => undefined);
    // 文件被 Excel / WPS / 同步盘占着时 Windows 回 EBUSY / EPERM / EACCES：给结构化结论，
    // 不把 errno 原文甩到界面上
    if (isLockedError(cause)) return fileLocked();
    return { kind: "failed", error: failMessage(cause) };
  }

  const after = await stat(path);
  return { kind: "ok", cells: normalized.length, size: after.size, modifiedAt: after.mtimeMs };
}
