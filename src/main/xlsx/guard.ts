/**
 * 写前检查（保护表 / 共享公式 / 危险公式）——`edit_office` 走 OfficeCLI，写盘不经过
 * `edit.ts`，所以在**创建备份之前**先用这一份只读检查拦下。`fs:write-xlsx` 的补丁内核在
 * `edit.ts` 里边解包边做同一套判定（同一份工作簿不解两次），两边共用 `ooxml.ts` 的读法。
 *
 * 只读：不写盘、不建 ExcelJS 模型，只解 workbook.xml / rels 与目标表的 `sheetN.xml`。
 * 实际执行在 **xlsx worker**（`xlsx/service.ts` 的 guard 请求）：50 MB 的工作簿不能在
 * 主进程里解一遍，主进程只发消息。
 *
 * 拒绝的形状与 `XlsxWriteResult` 里同名分支一致，调用方（office/service.ts）直接把
 * `kind` 映射成稳定的 agent 错误码（保护表 / 共享公式 / 危险公式；读不开是普通错误）。
 */
import { readFile } from "node:fs/promises";
import JSZip from "jszip";
import type { XlsxWriteResult } from "../../shared/xlsx.ts";
import { unsafeFormulaOf } from "./formula.ts";
import { LOCKED_DETAIL, isLockedError } from "./locked.ts";
import {
  OLE2_MAGIC,
  ZIP_MAGIC,
  definedNamesOf,
  hasSheetProtection,
  readWorkbookIndex,
  refOf,
  scanCells,
  scanRows,
  sheetDataBody,
  sharedFormulaOf,
  startsWithBytes,
} from "./ooxml.ts";

/** 一个目标区间（1-based、含端点；单格就是两端相同） */
export interface XlsxGuardRegion {
  sheet: string;
  fromRow: number;
  fromCol: number;
  toRow: number;
  toCol: number;
}

/** 这次要写进去的公式（危险函数 / 外部引用 / URL） */
export interface XlsxGuardFormula {
  sheet: string;
  row: number;
  col: number;
  formula: string;
}

export interface XlsxGuardInput {
  /** 这次会碰到的所有工作表（保护表按表拒：整表 / 表格对象路径也算） */
  sheets: readonly string[];
  /** 单格 / 区间的目标（共享公式按格判） */
  regions: readonly XlsxGuardRegion[];
  /** 要写入的公式 */
  formulas: readonly XlsxGuardFormula[];
}

/** 拒绝的形状就是回执里的那几个分支（office/service.ts 直接透出 kind） */
export type XlsxGuardRefusal = Extract<
  XlsxWriteResult,
  { kind: "protected-sheet" | "shared-formula" | "unsafe-formula" | "unreadable" | "file-locked" }
>;

const failMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const inRegion = (region: XlsxGuardRegion, row: number, col: number): boolean =>
  row >= region.fromRow && row <= region.toRow && col >= region.fromCol && col <= region.toCol;

/**
 * 这份工作簿允许这次写入吗？允许回 null，拒绝回结构化结论（原文件一个字节没动）。
 * 调用方已确认扩展名是 `.xlsx` 并过了白名单。
 */
export async function guardXlsxWrite(path: string, input: XlsxGuardInput): Promise<XlsxGuardRefusal | null> {
  // 1) 纯文本就能判的那部分先判（不用解包）
  for (const target of input.formulas) {
    const unsafe = unsafeFormulaOf(target.formula);
    if (unsafe !== null) {
      return {
        kind: "unsafe-formula",
        sheet: target.sheet,
        row: target.row,
        col: target.col,
        rule: unsafe.rule,
        detail: unsafe.detail,
      };
    }
  }
  if (input.sheets.length === 0 && input.regions.length === 0) return null;

  // 独占锁（FileShare.None）在读文件时就 EBUSY / EPERM，等不到写盘；同样给结构化结论
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (cause) {
    if (isLockedError(cause)) return { kind: "file-locked", detail: LOCKED_DETAIL };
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

  // 2) 定义名间接引用（`=EVIL()` 展开成 WEBSERVICE 的那种）
  const definedNames = definedNamesOf(workbookXml);
  for (const target of input.formulas) {
    const unsafe = unsafeFormulaOf(target.formula, definedNames);
    if (unsafe !== null) {
      return {
        kind: "unsafe-formula",
        sheet: target.sheet,
        row: target.row,
        col: target.col,
        rule: unsafe.rule,
        detail: unsafe.detail,
      };
    }
  }

  const touched = new Set<string>([...input.sheets, ...input.regions.map((region) => region.sheet)]);
  for (const name of touched) {
    if (!names.includes(name)) {
      return { kind: "unreadable", reason: "sheet-missing", detail: `No sheet named "${name}"`, sheets: names };
    }
  }

  // 3) 保护表：这张表的所有写入都拒绝，不看 allow* 标志
  const regionBySheet = new Map<string, XlsxGuardRegion[]>();
  for (const region of input.regions) {
    const list = regionBySheet.get(region.sheet);
    if (list === undefined) regionBySheet.set(region.sheet, [region]);
    else list.push(region);
  }

  for (const name of touched) {
    const key = partOf.get(name);
    if (key === undefined) {
      return { kind: "unreadable", reason: "corrupt", detail: `No worksheet part for "${name}"`, sheets: names };
    }
    const entry = zip.file(key);
    if (entry === null) return { kind: "unreadable", reason: "corrupt", detail: `missing ${key}` };
    const xml = await entry.async("string");
    if (hasSheetProtection(xml)) {
      return {
        kind: "protected-sheet",
        sheet: name,
        detail: "The worksheet is protected (sheetProtection); writes through this path are refused",
      };
    }

    // 4) 共享公式：区间里已经存在的格，只要属于共享公式组就拒绝（组长与成员都一样）
    const regions = regionBySheet.get(name);
    if (regions === undefined) continue;
    const body = sheetDataBody(xml);
    if (body === null) continue;
    const rows = scanRows(body);
    if (rows === null) continue;
    for (const row of rows) {
      if (!regions.some((region) => row.number >= region.fromRow && row.number <= region.toRow)) continue;
      if (row.selfClosing) continue;
      const cells = scanCells(row.inner);
      if (cells === null) continue;
      for (const cell of cells) {
        if (!regions.some((region) => inRegion(region, row.number, cell.col))) continue;
        const shared = sharedFormulaOf(cell.body);
        if (shared === null) continue;
        return {
          kind: "shared-formula",
          sheet: name,
          row: row.number,
          col: cell.col,
          role: shared.role,
          detail:
            shared.role === "master"
              ? `${refOf(row.number, cell.col)} is the head of a shared formula; changing it alone would leave the whole group undefined`
              : `${refOf(row.number, cell.col)} is a member of a shared formula group; changing it alone would break the group`,
        };
      }
    }
  }
  return null;
}
