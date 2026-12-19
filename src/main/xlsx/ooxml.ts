/**
 * `.xlsx` 的 OOXML 读法（zip 导航 + 一小段工作表 XML 的扫描）。
 *
 * 两个消费者，所以单独一层：
 *   - `edit.ts`：真正的写入内核，解包之后就着这些扫描结果打补丁；
 *   - `guard.ts`：`edit_office`（走 OfficeCLI）**在写盘 / 备份之前**的只读检查。
 *
 * 这里不建 ExcelJS 模型、不解整份工作簿：只读 workbook.xml、rels 与目标表的
 * `sheetN.xml`。50 MB 的工作簿在编辑路径上不该被主进程整份解析。
 *
 * **带前缀的 OOXML**（`<x:worksheet>` / `<x:row>`，OfficeCLI 重写过的文件）：所有匹配都
 * 容忍元素名与属性名的命名空间前缀，写回时由调用方沿用文件自己的前缀。
 */
import { basename, dirname } from "node:path";
import type JSZip from "jszip";
import { xlsxColumnIndex, xlsxColumnLabel } from "../../shared/office.ts";

/** zip 的本地文件头（真正的 .xlsx 是 OOXML = zip 容器） */
export const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
/** OLE2 复合文档头：加密的 .xlsx 与旧版 .xls 都长这样 */
export const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0];

/** 文件头是不是指定的那几个字节 */
export function startsWithBytes(buffer: Uint8Array, magic: readonly number[]): boolean {
  if (buffer.length < magic.length) return false;
  return magic.every((byte, index) => buffer[index] === byte);
}

/** XML 文本 / 属性值转义（`'` 与 `"` 都转：属性可能用任意一种引号写） */
const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

/**
 * 读一个属性值。属性名可带命名空间前缀（`r:id`）、也接受 `x:name` 这种带前缀的变体
 * （OfficeCLI 重写过的文件可能整份换前缀）。`sheetId` 不会被当成 `id`：正则要求
 * 名字前面是空白或文档开头，所以「前面紧贴 `sheet`」的写法匹配不上。
 */
export function attributeOf(attributes: string, name: string): string | null {
  const pattern = new RegExp(
    `(?:^|\\s)(?:[A-Za-z_][\\w.-]*:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
  );
  const match = pattern.exec(attributes);
  if (match === null) return null;
  return match[1] ?? match[2] ?? null;
}

/**
 * A1 写法 → 1-based 列号；不像单元格引用就回 null。
 * 列字母的换算与面板 / officecli 的路径同一套（`shared/office.ts` 的 xlsxColumn*）。
 */
export function columnOfRef(ref: string): number | null {
  const match = /^([A-Za-z]{1,3})\d+$/.exec(ref.trim());
  if (match === null) return null;
  return xlsxColumnIndex(match[1] ?? "") + 1;
}

export function refOf(row: number, col: number): string {
  return `${xlsxColumnLabel(col - 1)}${row}`;
}

/** 工作簿里的一张表：名字 + 关系 id（再经 rels 换到 sheetN.xml） */
export interface SheetRef {
  name: string;
  rid: string | null;
}

/** `<sheets>` 里的 `<sheet name="…" r:id="…"/>`（前缀容忍） */
export function parseSheets(workbookXml: string): SheetRef[] {
  const block = /<([A-Za-z_][\w.-]*:)?sheets\b[^>]*>([\s\S]*?)<\/\1?sheets>/.exec(workbookXml);
  const inner = block?.[2] ?? "";
  const sheets: SheetRef[] = [];
  const pattern = /<([A-Za-z_][\w.-]*:)?sheet\b([^>]*?)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(inner)) !== null) {
    const attributes = match[2] ?? "";
    const name = attributeOf(attributes, "name");
    if (name === null) continue;
    sheets.push({ name, rid: attributeOf(attributes, "id") });
  }
  return sheets;
}

/** `xl/_rels/workbook.xml.rels`：rId → 相对 workbook 的部件路径 */
export function parseRels(relsXml: string): Map<string, string> {
  const targets = new Map<string, string>();
  const pattern = /<([A-Za-z_][\w.-]*:)?Relationship\b([^>]*?)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(relsXml)) !== null) {
    const attributes = match[2] ?? "";
    // 只看工作表关系：styles / sharedStrings 这些 id 撞不上，但 Type 判定更稳
    const type = attributeOf(attributes, "Type") ?? "";
    if (type !== "" && !/\/worksheet$/.test(type)) continue;
    const id = attributeOf(attributes, "Id");
    const target = attributeOf(attributes, "Target");
    if (id === null || target === null) continue;
    targets.set(id, target);
  }
  return targets;
}

/** rels 里的目标（可能绝对 `/xl/…`、可能相对 `worksheets/…`）→ zip 里的键 */
export function resolvePartKey(workbookPath: string, target: string): string {
  if (target.startsWith("/")) return target.replace(/^\/+/, "");
  const base = workbookPath.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") base.pop();
    else base.push(segment);
  }
  return base.join("/");
}

/** `_rels/.rels` 里的 officeDocument 目标（正常就是 `xl/workbook.xml`） */
export function officeDocumentKey(relsXml: string): string | null {
  const pattern = /<([A-Za-z_][\w.-]*:)?Relationship\b([^>]*?)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(relsXml)) !== null) {
    const attributes = match[2] ?? "";
    const type = attributeOf(attributes, "Type") ?? "";
    if (!/\/officeDocument$/.test(type)) continue;
    const target = attributeOf(attributes, "Target");
    if (target !== null) return target.replace(/^\/+/, "");
  }
  return null;
}

/** 行 / 格元素的命名空间前缀（`<x:row>` 的 `x:`，无前缀为空串） */
type Prefix = string;

/** 一行 `<row>`：`start`/`end` 是它在 sheetData 里的位置（`inner` 只在不自闭合时有值） */
export interface RowElement {
  number: number;
  prefix: Prefix;
  attributes: string;
  inner: string;
  selfClosing: boolean;
  start: number;
  end: number;
}

/** 一格 `<c>`：`start`/`end` 是它在行内的位置，`body` 是不含开闭标签的内容 */
export interface CellElement {
  col: number;
  attributes: string;
  body: string;
  start: number;
  end: number;
}

const openTag = (name: string): RegExp => new RegExp(`<([A-Za-z_][\\w.-]*:)?${name}\\b([^>]*?)(/?)>`, "g");

/** 扫出 sheetData 里的行（行不嵌套，所以找下一个闭合标签就够） */
export function scanRows(inner: string): RowElement[] | null {
  const rows: RowElement[] = [];
  const open = openTag("row");
  let match: RegExpExecArray | null;
  let previous = 0;
  while ((match = open.exec(inner)) !== null) {
    const prefix = match[1] ?? "";
    const attributes = match[2] ?? "";
    const selfClosing = (match[3] ?? "") === "/";
    const start = match.index;
    const afterOpen = open.lastIndex;
    let body = "";
    let end = afterOpen;
    if (!selfClosing) {
      const close = inner.indexOf(`</${prefix}row>`, afterOpen);
      if (close < 0) return null; // 结构坏了：让调用方按 corrupt 拒绝
      body = inner.slice(afterOpen, close);
      end = close + `</${prefix}row>`.length;
    }
    const raw = attributeOf(attributes, "r");
    const parsed = raw === null ? null : Number.parseInt(raw, 10);
    const number = parsed !== null && Number.isFinite(parsed) ? parsed : previous + 1;
    rows.push({ number, prefix, attributes, inner: body, selfClosing, start, end });
    previous = number;
    open.lastIndex = end;
  }
  return rows;
}

/** 扫出一行里的格（格也不嵌套） */
export function scanCells(inner: string): CellElement[] | null {
  const cells: CellElement[] = [];
  const open = openTag("c");
  let match: RegExpExecArray | null;
  let previous = 0;
  while ((match = open.exec(inner)) !== null) {
    const prefix = match[1] ?? "";
    const attributes = match[2] ?? "";
    const selfClosing = (match[3] ?? "") === "/";
    const start = match.index;
    const afterOpen = open.lastIndex;
    let body = "";
    let end = afterOpen;
    if (!selfClosing) {
      const close = inner.indexOf(`</${prefix}c>`, afterOpen);
      if (close < 0) return null;
      body = inner.slice(afterOpen, close);
      end = close + `</${prefix}c>`.length;
    }
    const raw = attributeOf(attributes, "r");
    const col = raw === null ? null : columnOfRef(raw);
    cells.push({ col: col ?? previous + 1, attributes, body, start, end });
    previous = cells[cells.length - 1]?.col ?? previous + 1;
    open.lastIndex = end;
  }
  return cells;
}

/** 工作表 XML 里 `sheetData` 的内文；没有（或结构坏了）回 null */
export function sheetDataBody(xml: string): string | null {
  const open = /<([A-Za-z_][\w.-]*:)?sheetData\b([^>]*?)(\/?)>/.exec(xml);
  if (open === null) return null;
  if ((open[3] ?? "") === "/") return "";
  const openEnd = open.index + open[0].length;
  const close = xml.indexOf(`</${open[1] ?? ""}sheetData>`, openEnd);
  if (close < 0) return null;
  return xml.slice(openEnd, close);
}

/** 单元格 body 里的 `<f …>`（共享公式判定要用它的属性） */
export function formulaTagOf(body: string): { attributes: string; text: string } | null {
  const match = /<([A-Za-z_][\w.-]*:)?f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1?f>)/.exec(body);
  if (match === null) return null;
  return { attributes: match[2] ?? "", text: match[3] ?? "" };
}

/**
 * 这一格是不是共享公式的一环：`t="shared"` 且带 `ref` 是**组长**（组的定义在它身上），
 * 不带 `ref` 的是**成员**（公式由组长推出来）。不是共享公式回 null。
 */
export function sharedFormulaOf(body: string): { role: "master" | "member" } | null {
  const tag = formulaTagOf(body);
  if (tag === null) return null;
  if ((attributeOf(tag.attributes, "t") ?? "").toLowerCase() !== "shared") return null;
  const ref = attributeOf(tag.attributes, "ref");
  return { role: ref === null || ref.trim() === "" ? "member" : "master" };
}

/**
 * 工作表有没有 `<sheetProtection>`。**不看 allow* 标志**：保护表的写入一律拒绝——
 * 那些标志说的是 Excel 界面里允许点什么，不是「程序化写入安全」。
 */
export function hasSheetProtection(xml: string): boolean {
  return /<([A-Za-z_][\w.-]*:)?sheetProtection\b/.test(xml);
}

/**
 * 工作簿级定义名（`<definedName name="X">公式</definedName>`）→ 名字 → 公式原文。
 * 危险函数可以藏在这里：`=EVIL()` 单看是普通函数调用，展开才是 `WEBSERVICE(...)`。
 * 名字按大写建键（Excel 不区分大小写）；同名多份（不同 localSheetId）保留第一条。
 */
export function definedNamesOf(workbookXml: string): Map<string, string> {
  const names = new Map<string, string>();
  const pattern = /<([A-Za-z_][\w.-]*:)?definedName\b([^>]*?)>([\s\S]*?)<\/\1?definedName>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(workbookXml)) !== null) {
    const name = attributeOf(match[2] ?? "", "name");
    if (name === null || name.trim() === "") continue;
    const key = name.trim().toUpperCase();
    if (!names.has(key)) names.set(key, match[3] ?? "");
  }
  return names;
}

/** 工作簿索引：workbook.xml 原文 + 表名 → 工作表部件键 */
export interface WorkbookIndex {
  workbookKey: string;
  workbookXml: string;
  sheets: SheetRef[];
  partOf: Map<string, string>;
}

export type WorkbookIndexResult = { ok: true; index: WorkbookIndex } | { ok: false; detail: string };

/**
 * 解出工作簿索引（不建模型）。`detail` 是给 `unreadable` 的技术副行：缺哪个部件、
 * 哪张表没有工作表部件——调用方按 corrupt 拒绝。
 */
export async function readWorkbookIndex(zip: JSZip): Promise<WorkbookIndexResult> {
  const rootRels = zip.file("_rels/.rels");
  const workbookKey =
    (rootRels === null ? null : officeDocumentKey(await rootRels.async("string"))) ?? "xl/workbook.xml";
  const workbookEntry = zip.file(workbookKey);
  if (workbookEntry === null) return { ok: false, detail: `missing ${workbookKey}` };
  const workbookXml = await workbookEntry.async("string");

  const sheets = parseSheets(workbookXml);
  const relsKey = `${dirname(workbookKey).replace(/\\/g, "/")}/_rels/${basename(workbookKey)}.rels`;
  const relsEntry = zip.file(relsKey);
  if (relsEntry === null) return { ok: false, detail: `missing ${relsKey}` };
  const targets = parseRels(await relsEntry.async("string"));
  const partOf = new Map<string, string>();
  for (const sheet of sheets) {
    const target = sheet.rid === null ? undefined : targets.get(sheet.rid);
    if (target === undefined) continue;
    const key = resolvePartKey(workbookKey, target);
    if (zip.file(key) !== null) partOf.set(sheet.name, key);
  }
  return { ok: true, index: { workbookKey, workbookXml, sheets, partOf } };
}
