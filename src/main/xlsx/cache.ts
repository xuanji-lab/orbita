/**
 * 公式缓存的两阶段实做（scan / apply）。**只在 formula-cache worker 线程里跑**：
 * 解压、扫 XML、重打包、算哈希都是几十到几百毫秒的同步活，放主进程就是窗口假死
 * （P0-1 / P0-2）。主进程一侧只通过 `cache-service.ts` 发消息。
 *
 * 为什么是两阶段而不是一次跑完：补值要问 OfficeCLI（子进程，只能在主进程侧协调），
 * 中间隔着一次外部调用，文件随时可能被用户 / 另一个窗口改掉。所以 scan 返回文件指纹，
 * apply 再校验一遍指纹——不一致就拒绝写回，坏产物不覆盖好文件（P0-4）。
 *
 * 这一层不 import electron，`node --test` 能直接加载（测试用它当 worker 的等价实现）。
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { XLSX_MAX_BYTES } from "../../shared/xlsx.ts";
import { writeBytesAtomic } from "../atomic-write.ts";
import {
  checkZipBudget,
  parseZipDirectory,
  readZipEntry,
  rewriteZip,
  type ZipEntry,
  ZIP_MAX_OUTPUT_BYTES,
  ZIP_MAX_UNCOMPRESSED_BYTES,
  ZIP_MAX_XML_BYTES,
} from "./cache-zip.ts";
import {
  formulaCellKey,
  isNumericValue,
  MAX_CACHED_CELLS,
  type FormulaCacheApply,
  type FormulaCacheFingerprint,
  type FormulaCacheScan,
  type FormulaCellRef,
} from "./cache-types.ts";

/** 扫出来的一格（比对外契约多一个 zip 内的工作表路径） */
export interface MissingFormulaCell extends FormulaCellRef {
  xmlName: string;
}

const skipped = (reason: string): FormulaCacheScan => ({ kind: "skipped", reason });

const failMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** `<sheet name="…" r:id="…"/>`（属性顺序不固定，逐个取） */
function parseWorkbookSheets(xml: string): { name: string; rid: string }[] {
  const out: { name: string; rid: string }[] = [];
  for (const match of xml.matchAll(/<(?:[A-Za-z0-9_.-]+:)?sheet\b[^>]*\/?>/g)) {
    const name = /\bname="([^"]*)"/.exec(match[0])?.[1];
    const rid = /\br:id="([^"]*)"/.exec(match[0])?.[1];
    if (name !== undefined && rid !== undefined) out.push({ name, rid });
  }
  return out;
}

/** rels：`Id → Target`（target 相对 `xl/`） */
function parseRels(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of xml.matchAll(/<Relationship\b[^>]*\/?>/g)) {
    const id = /\bId="([^"]*)"/.exec(match[0])?.[1];
    const target = /\bTarget="([^"]*)"/.exec(match[0])?.[1];
    if (id !== undefined && target !== undefined) map.set(id, target);
  }
  return map;
}

/** 工作表 XML 路径归一化：`/xl/worksheets/sheet1.xml` / `worksheets/sheet1.xml` → `xl/worksheets/sheet1.xml` */
function worksheetPath(target: string): string {
  const cleaned = target.replace(/^\/+/, "");
  return cleaned.startsWith("xl/") ? cleaned : `xl/${cleaned}`;
}

/** `<c r="A1" …>…</c>`（允许前缀；自闭合的格不可能带公式，不匹配） */
const cellPattern = (): RegExp => /<((?:[A-Za-z0-9_.-]+:)?)c\b([^>]*)>([\s\S]*?)<\/\1c>/g;

/** 给一格的内文插入 `<prefix:v>value</prefix:v>`（紧跟 `</f>` / 自闭合 `<f/>` 之后） */
function withCachedValue(inner: string, prefix: string, value: string): string {
  const formula = /<((?:[A-Za-z0-9_.-]+:)?)f\b[^>]*\/>|<((?:[A-Za-z0-9_.-]+:)?)f\b[^>]*>[\s\S]*?<\/\2f>/.exec(
    inner,
  );
  if (formula === null) return inner;
  const tag = prefix === "" ? "v" : `${prefix}v`;
  const insertAt = (formula.index ?? 0) + formula[0].length;
  return `${inner.slice(0, insertAt)}<${tag}>${value}</${tag}>${inner.slice(insertAt)}`;
}

/** 解压预算的游标：整包累计，避免「很多个 32 MB 的表」把总预算撑破 */
interface ReadBudget {
  left: number;
}

type PartRead = { kind: "ok"; text: string } | { kind: "absent" } | { kind: "over"; reason: string };

function readXmlPart(bytes: Buffer, entries: readonly ZipEntry[], name: string, budget: ReadBudget): PartRead {
  const entry = entries.find((candidate) => candidate.name === name);
  if (entry === undefined) return { kind: "absent" };
  const cap = Math.min(ZIP_MAX_XML_BYTES, budget.left);
  if (cap <= 0) return { kind: "over", reason: "zip-uncompressed-budget" };
  const read = readZipEntry(bytes, entry, cap);
  if (!read.ok) {
    return { kind: "over", reason: read.reason.startsWith("zip-entry-too-large") ? "zip-xml-budget" : "zip-corrupt" };
  }
  budget.left -= read.data.length;
  return { kind: "ok", text: read.data.toString("utf8") };
}

type MissingScan = { kind: "ok"; missing: MissingFormulaCell[]; total: number } | { kind: "skipped"; reason: string };

/** 在解压后的工作表 XML 里找「有公式、没有缓存值」的格（不修改任何东西） */
function scanMissingInZip(bytes: Buffer, entries: readonly ZipEntry[]): MissingScan {
  const budget: ReadBudget = { left: ZIP_MAX_UNCOMPRESSED_BYTES };
  const workbook = readXmlPart(bytes, entries, "xl/workbook.xml", budget);
  if (workbook.kind === "absent") return { kind: "ok", missing: [], total: 0 };
  if (workbook.kind === "over") return { kind: "skipped", reason: workbook.reason };
  const rels = readXmlPart(bytes, entries, "xl/_rels/workbook.xml.rels", budget);
  if (rels.kind === "absent") return { kind: "ok", missing: [], total: 0 };
  if (rels.kind === "over") return { kind: "skipped", reason: rels.reason };

  const targets = parseRels(rels.text);
  const missing: MissingFormulaCell[] = [];
  for (const sheet of parseWorkbookSheets(workbook.text)) {
    const target = targets.get(sheet.rid);
    if (target === undefined) continue;
    const xmlName = worksheetPath(target);
    const part = readXmlPart(bytes, entries, xmlName, budget);
    if (part.kind === "absent") continue;
    if (part.kind === "over") return { kind: "skipped", reason: part.reason };
    for (const match of part.text.matchAll(cellPattern())) {
      const inner = match[3] as string;
      if (!/<(?:[A-Za-z0-9_.-]+:)?f\b/.test(inner)) continue;
      if (/<(?:[A-Za-z0-9_.-]+:)?v\b/.test(inner)) continue;
      const cell = /\br="([A-Za-z]{1,3}[0-9]{1,7})"/.exec(match[2] as string)?.[1];
      if (cell !== undefined) missing.push({ sheet: sheet.name, cell, xmlName });
    }
  }
  return { kind: "ok", missing, total: missing.length };
}

interface OpenedZip {
  bytes: Buffer;
  entries: ZipEntry[];
}

/** 读文件 + 预检（预算拒绝是结构化结论，不是异常） */
async function openForCache(path: string): Promise<{ kind: "ok"; zip: OpenedZip } | { kind: "skipped"; reason: string }> {
  const stats = await stat(path);
  if (!stats.isFile()) return { kind: "skipped", reason: "not-a-file" };
  if (stats.size === 0) return { kind: "skipped", reason: "empty-file" };
  if (stats.size > XLSX_MAX_BYTES) return { kind: "skipped", reason: "file-too-large" };
  const bytes = await readFile(path);
  const parsed = parseZipDirectory(bytes);
  if (!parsed.ok) return { kind: "skipped", reason: parsed.reason };
  const budget = checkZipBudget(bytes, parsed.entries);
  if (!budget.ok) return { kind: "skipped", reason: budget.reason };
  return { kind: "ok", zip: { bytes, entries: parsed.entries } };
}

/**
 * 第一阶段：扫出缺缓存的格 + 文件指纹。没有缺失时返回 `none`（主进程不会 spawn OfficeCLI）。
 */
export async function scanFormulaCachesInProcess(
  path: string,
  maxCells: number = MAX_CACHED_CELLS,
): Promise<FormulaCacheScan> {
  try {
    const opened = await openForCache(path);
    if (opened.kind === "skipped") return skipped(opened.reason);
    const scan = scanMissingInZip(opened.zip.bytes, opened.zip.entries);
    if (scan.kind === "skipped") return skipped(scan.reason);
    if (scan.missing.length === 0) return { kind: "none" };
    const stats = await stat(path);
    return {
      kind: "missing",
      cells: scan.missing.slice(0, maxCells).map(({ sheet, cell }) => ({ sheet, cell })),
      total: scan.total,
      fingerprint: { size: opened.zip.bytes.length, mtimeMs: stats.mtimeMs, sha256: sha256(opened.zip.bytes) },
    };
  } catch (cause) {
    return skipped(`scan-failed:${failMessage(cause)}`);
  }
}

/**
 * 第二阶段：按扫描时的指纹重新校验文件，只补「这次扫描到的格」里取值是数值的那些，
 * 只重写受影响的工作表条目，原子落盘。
 */
export async function applyFormulaCacheValuesInProcess(
  path: string,
  fingerprint: FormulaCacheFingerprint,
  values: ReadonlyMap<string, string>,
  maxCells: number = MAX_CACHED_CELLS,
): Promise<FormulaCacheApply> {
  const before = await stat(path);
  if (before.size !== fingerprint.size || before.mtimeMs !== fingerprint.mtimeMs) {
    return { kind: "conflict", reason: "stat-changed" };
  }
  if (before.size > XLSX_MAX_BYTES) return { kind: "skipped", reason: "file-too-large" };
  const bytes = await readFile(path);
  // 先验内容指纹再看结构：文件在这中间被改过就是 conflict，而不是拿新文件继续补
  if (sha256(bytes) !== fingerprint.sha256) return { kind: "conflict", reason: "content-changed" };
  const parsed = parseZipDirectory(bytes);
  if (!parsed.ok) return { kind: "skipped", reason: parsed.reason };
  const zipBudget = checkZipBudget(bytes, parsed.entries);
  if (!zipBudget.ok) return { kind: "skipped", reason: zipBudget.reason };
  const opened: OpenedZip = { bytes, entries: parsed.entries };

  const scan = scanMissingInZip(opened.bytes, opened.entries);
  if (scan.kind === "skipped") return { kind: "skipped", reason: scan.reason };
  if (scan.missing.length === 0) return { kind: "none", missing: 0 };

  const wanted = scan.missing.slice(0, maxCells);
  const byXml = new Map<string, MissingFormulaCell[]>();
  for (const entry of wanted) {
    const list = byXml.get(entry.xmlName) ?? [];
    list.push(entry);
    byXml.set(entry.xmlName, list);
  }

  const replacements = new Map<string, Uint8Array>();
  let patched = 0;
  const readBudget: ReadBudget = { left: ZIP_MAX_UNCOMPRESSED_BYTES };
  for (const [xmlName, cells] of byXml) {
    const read = readXmlPart(opened.bytes, opened.entries, xmlName, readBudget);
    if (read.kind !== "ok") continue;
    const wantedByCell = new Map(cells.map((entry) => [entry.cell, entry]));
    const next = read.text.replace(cellPattern(), (block: string, prefix: string, attrs: string, inner: string) => {
      const cell = /\br="([A-Za-z]{1,3}[0-9]{1,7})"/.exec(attrs)?.[1];
      const entry = cell === undefined ? undefined : wantedByCell.get(cell);
      if (entry === undefined) return block;
      const value = values.get(formulaCellKey(entry.sheet, entry.cell));
      if (value === undefined || !isNumericValue(value)) return block;
      patched += 1;
      return `<${prefix}c${attrs}>${withCachedValue(inner, prefix, value.trim())}</${prefix}c>`;
    });
    if (next !== read.text) replacements.set(xmlName, Buffer.from(next, "utf8"));
  }
  if (patched === 0 || replacements.size === 0) return { kind: "none", missing: scan.total };

  const rewritten = rewriteZip(opened.bytes, opened.entries, replacements);
  if (!rewritten.ok) return { kind: "skipped", reason: rewritten.reason };
  if (rewritten.bytes.length > ZIP_MAX_OUTPUT_BYTES) return { kind: "skipped", reason: "zip-output-too-large" };
  // 产物自检：结构读不回来就整份丢弃，绝不拿一个坏 zip 盖好文件（P0-4）
  const output = parseZipDirectory(rewritten.bytes);
  if (!output.ok || output.entries.length !== opened.entries.length) {
    return { kind: "skipped", reason: "zip-output-corrupt" };
  }

  // 生成产物之后、rename 之前再看一眼：这期间文件又被改过就丢弃产物（P0-4）
  const latest = await stat(path);
  if (latest.size !== fingerprint.size || latest.mtimeMs !== fingerprint.mtimeMs) {
    return { kind: "conflict", reason: "changed-during-apply" };
  }
  await writeBytesAtomic(path, rewritten.bytes);
  return { kind: "patched", patched, missing: scan.total };
}
