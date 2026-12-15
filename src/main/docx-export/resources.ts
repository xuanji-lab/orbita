/**
 * 源文本里的本地资源引用 —— 在 pandoc 之前判边界。
 *
 * **为什么不能交给 pandoc 自己判**：pandoc 会照源里的 `![](...)` / `\includegraphics{}`
 * / `\input{}` / `.bib` / `\graphicspath` 去读盘，`--resource-path` 只影响相对路径往哪儿找，
 * 不会拦住 `../`、绝对路径或根内一个指向根外的软链接。导出工具因此会变成「读授权根外
 * 文件」的后门（读到的字节会被嵌进 docx）。这里把源文本里能看出路径的引用先扫出来，
 * realpath 之后必须落在授权根之一；越界就在 spawn 之前失败，不写目标。
 *
 * **LaTeX 要递归扫**：主源 `\input{chapters/ch}` 之后，ch.tex 里的图片 / .bib / 再一层
 * `\input` 同样是 pandoc 会读的文件。只扫主源等于留了一个一行的绕过面（验收实测：
 * ch.tex 里的 `../../outside/secret.png` 会被嵌进产物）。
 *
 * **相对路径按 pandoc 的主源工作目录语义**（本仓用真 pandoc 3.9 实测）：`\input` 与
 * 被 include 文件里的 `\includegraphics` 都相对**主源所在目录**解析，不是相对被 include
 * 文件自己的目录。这里因此只有 `base = dirname(sourcePath)` 一个基准。
 *
 * **`\graphicspath` 也算资源引用**：pandoc 3.9 实测支持它（`\graphicspath{{../outside/}}`
 * 能让 pandoc 读根外图片），所以每个 entry 都要判界，`\includegraphics` 的候选也要把
 * entry 拼进来判——即使某个 pandoc 版本不支持，也不能留未来的绕过口。
 *
 * **两条不越权的判据**：
 * - 根**内**缺失的资源不在这里报错：路径没有越界，缺失该由 pandoc 给出它原有的诊断
 *   （缺失的图 / 找不到的 .bib 是作者的排版问题，不是安全边界问题）。
 * - URL / 锚点 / data URI 不是本地路径：pandoc 不会按文件读，扫描时直接跳过，
 *   避免把 `https://…/a.png` 当成「根外的相对路径」误拒。
 *
 * **递归不会卡死**：深度上限、被 include 文件数上限、**祖先链**检测真环（a → b → a /
 * 自环：pandoc 实测会无限递归，因此在 spawn 前记 `latex-include-cycle` 失败关闭）；
 * 重复但不在当前链上的 include（菱形）按真实路径去重，只扫一次。超限按越界失败
 * （`latex-include-limit`），不静默放行。
 *
 * 扫描是纯函数（`scanResourceRefs` / `scanGraphicsPaths`），判界才碰盘
 * （`findResourceViolations` / `findDocumentViolations`），realpath 与读文件都可注入——
 * Windows 上普通用户造软链接常报 EPERM，测试用注入证明同一条判定。
 */
import { readFile as fsReadFile, realpath as fsRealpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DocxExportResourceRef,
  DocxExportResourceSource,
  DocxInputFormat,
} from "../../shared/docx-export.ts";
import { isInside } from "../path-boundary.ts";

/** 源里扫到的一处引用（还没解析成绝对路径） */
export interface ScannedResourceRef {
  /** 源文本里的原样片段（模型能 grep 到） */
  ref: string;
  /** 引用里的路径原文（可能带 <>、引号、%20） */
  spec: string;
  source: DocxExportResourceSource;
}

/** `\graphicspath{{figs/}{/abs/}}` 里的一项 */
export interface ScannedGraphicsPath {
  /** 整条 `\graphicspath{…}` 原样片段（模型能 grep 到） */
  ref: string;
  /** 这一项的目录原文 */
  spec: string;
}

/** pandoc 省略扩展名时会试的几个（`\includegraphics{fig}` / `\input{ch}`） */
const IMPLICIT_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".pdf",
  ".svg",
  ".gif",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".eps",
  ".tex",
  ".bib",
] as const;

/** `\input` / `\include` 只补 `.tex`（pandoc 不会为它试图片扩展名） */
const TEX_INCLUDE_EXTENSIONS = [".tex"] as const;

/**
 * 递归扫 include 的默认上限。真实论文很少超过 4 层、几十个文件；给足余量，同时让
 * 恶意构造的长链 / 一堆 include 在很短时间内停下。
 */
export const MAX_INCLUDE_DEPTH = 8;
export const MAX_INCLUDE_FILES = 64;

const MARKDOWN_INLINE_IMAGE = /!\[[^\]]*\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const MARKDOWN_DEFINITION = /^ {0,3}\[([^\]]+)\]:[ \t]*(<[^>]*>|\S+)(?:[ \t]+.*)?$/gm;
const MARKDOWN_IMAGE_REFERENCE = /!\[([^\]]*)\]\[([^\]]*)\]/g;
const MARKDOWN_IMAGE_SHORTCUT = /!\[([^\]]+)\](?![([])/g;

const LATEX_INCLUDEGRAPHICS = /\\includegraphics\s*(?:\[[^\]]*\]\s*)*\{([^}]*)\}/g;
const LATEX_INPUT = /\\(?:input|include)\s*\{([^}]*)\}/g;
const LATEX_BIBLIOGRAPHY = /\\bibliography\s*\{([^}]*)\}/g;
const LATEX_ADD_BIBRESOURCE = /\\addbibresource\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
const LATEX_GRAPHICSPATH = /\\graphicspath\s*\{((?:\s*\{[^}]*\})*)\s*\}/g;
const LATEX_GRAPHICSPATH_ENTRY = /\{([^}]*)\}/g;

const REMOTE_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const DRIVE_PREFIX = /^[a-z]:/i;
const FILE_SCHEME = /^file:/i;

/**
 * 引用原文 → 本地路径；不是本地路径（URL / 锚点 / data URI）返回 null。
 * `file:` 是本地路径，转成系统路径继续判（否则它就成了绕过边界的另一条写法）。
 */
export function localSpecOf(raw: string): string | null {
  let spec = raw.trim();
  if (spec.startsWith("<") && spec.endsWith(">")) spec = spec.slice(1, -1).trim();
  // Markdown / TeX 都用反斜杠转义空格（`figs/a\ b.png`）：按 pandoc 的理解还原
  spec = spec.replace(/\\ /g, " ");
  if (spec === "") return null;
  if (spec.startsWith("#")) return null;
  if (spec.startsWith("//")) return null;
  if (FILE_SCHEME.test(spec)) return fileUriPathOf(spec);
  if (REMOTE_SCHEME.test(spec) && !DRIVE_PREFIX.test(spec)) return null;
  return decodePercent(spec);
}

/**
 * `file:` URI → 本地路径。
 *
 * **相对 file URI 也是本地路径**：真 pandoc 3.9 / 3.12.1 实测（本仓 E2E）会把
 * `![](file:../../outside/secret.png)`、`![](file:./x.png)`、`![](<file:…>)`、
 * `\includegraphics{file:../../outside/secret.png}` 当相对路径读盘并嵌进产物。
 * 以前 fileURLToPath 对相对 URI 抛错，就被当成「不是本地路径」跳过——正好是绕过边界
 * 的一条。现在：
 * - 绝对 file URL（`file://host/…` / `file:///C:/…` / `file:/C:/…`）继续走
 *   fileURLToPath（顺带解百分号编码与 UNC）；
 * - 相对 file URI 去掉 `file:` 后当本地相对路径返回，交给同一条判界；
 * - 编码形式（`%2e%2e` / `%2f`）先解码再判，编码不能绕过。
 */
function fileUriPathOf(spec: string): string | null {
  const rest = spec.replace(FILE_SCHEME, "");
  if (rest === "") return null;
  if (rest.startsWith("/") || rest.startsWith("\\") || DRIVE_PREFIX.test(rest)) {
    try {
      return fileURLToPath(spec);
    } catch {
      // URL 解析不了（如 `file:///../../x`）：按原文解码后继续判界，绝不静默放行
    }
  }
  const decoded = decodePercent(rest);
  return decoded === "" ? null : decoded;
}

function decodePercent(spec: string): string {
  if (!/%[0-9a-f]{2}/i.test(spec)) return spec;
  try {
    return decodeURIComponent(spec);
  } catch {
    return spec;
  }
}

/** Markdown 的代码块 / 行内代码里写的是示例，不是真引用 */
function stripMarkdownCode(text: string): string {
  return text
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, "")
    .replace(/`[^`\n]*`/g, "");
}

/** LaTeX 注释掉的 \includegraphics 不该阻断导出；`\%` 不是注释 */
function stripLatexComments(text: string): string {
  return text.replace(/(?<!\\)%[^\n]*/g, "");
}

function normalizeId(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** 从源文本里扫出所有像本地资源的引用（不看盘、不判边界） */
export function scanResourceRefs(format: DocxInputFormat, text: string): ScannedResourceRef[] {
  return format === "markdown" ? scanMarkdown(text) : scanLatex(text);
}

function scanMarkdown(text: string): ScannedResourceRef[] {
  const body = stripMarkdownCode(text);
  const refs: ScannedResourceRef[] = [];

  const definitions = new Map<string, string>();
  for (const match of body.matchAll(MARKDOWN_DEFINITION)) {
    const id = normalizeId(match[1] ?? "");
    const target = localSpecOf(match[2] ?? "");
    if (id !== "" && target !== null) definitions.set(id, target);
  }

  // 引用式图片：![alt][id] / ![alt][]
  for (const match of body.matchAll(MARKDOWN_IMAGE_REFERENCE)) {
    const alt = match[1] ?? "";
    const explicit = match[2] ?? "";
    const target = definitions.get(normalizeId(explicit === "" ? alt : explicit));
    if (target === undefined) continue;
    refs.push({ ref: match[0], spec: target, source: "markdown-image-reference" });
  }
  // 快捷式图片：![alt]（后面不是 ( 或 [）
  for (const match of body.matchAll(MARKDOWN_IMAGE_SHORTCUT)) {
    const target = definitions.get(normalizeId(match[1] ?? ""));
    if (target === undefined) continue;
    refs.push({ ref: match[0], spec: target, source: "markdown-image-reference" });
  }
  // 行内图片：![alt](path "title")
  for (const match of body.matchAll(MARKDOWN_INLINE_IMAGE)) {
    const spec = localSpecOf(match[1] ?? "");
    if (spec === null) continue;
    refs.push({ ref: match[0], spec, source: "markdown-image" });
  }

  refs.push(...scanYamlResources(text));
  return refs;
}

/**
 * YAML front matter 里 pandoc 会**按路径读盘**的键。
 *
 * 除了 .bib，pandoc 的 citeproc 还会读 `csl`（样式文件）与 `citation-abbreviations`
 * （缩写表）：两者都能指向根外文件，解析失败时 pandoc 会把文件内容回显到报错里
 * （验收实测 3.12.1）。键名大小写敏感（3.9 实测 `CSL:` / `Csl:` 不读，只有 `csl:` 读）。
 */
const YAML_RESOURCE_KEYS = new Map<string, DocxExportResourceSource>([
  ["bibliography", "yaml-bibliography"],
  ["csl", "yaml-csl"],
  ["citation-abbreviations", "yaml-citation-abbreviations"],
]);

function scanYamlResources(text: string): ScannedResourceRef[] {
  const normalized = text.replace(/^\uFEFF/, "");
  const front = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/.exec(normalized);
  if (front === null) return [];
  const lines = (front[1] ?? "").split(/\r?\n/);
  const refs: ScannedResourceRef[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const entry = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[index] ?? "");
    if (entry === null) continue;
    const key = entry[1] ?? "";
    const source = YAML_RESOURCE_KEYS.get(key);
    if (source === undefined) continue;
    const raw = stripYamlComment(entry[2] ?? "").trim();
    if (raw === "") {
      for (let next = index + 1; next < lines.length; next += 1) {
        const item = /^\s*-\s+(.+)$/.exec(lines[next] ?? "");
        if (item === null) break;
        pushLocal(
          refs,
          `${key}: ${item[1] ?? ""}`,
          (item[1] ?? "").trim().replace(/^["']|["']$/g, ""),
          source,
        );
      }
      continue;
    }
    for (const spec of splitYamlList(raw)) {
      pushLocal(refs, `${key}: ${raw}`, spec, source);
    }
  }
  return refs;
}

function stripYamlComment(value: string): string {
  return value.replace(/\s+#.*$/, "");
}

/** `[a.bib, b.bib]` / `a.bib, b.bib` / `"a.bib"` → 逐个条目 */
function splitYamlList(raw: string): string[] {
  let value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  return value
    .split(",")
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter((item) => item !== "");
}

function scanLatex(text: string): ScannedResourceRef[] {
  const body = stripLatexComments(text);
  const refs: ScannedResourceRef[] = [];
  for (const match of body.matchAll(LATEX_INCLUDEGRAPHICS)) {
    pushLocal(refs, match[0], match[1] ?? "", "latex-includegraphics");
  }
  for (const match of body.matchAll(LATEX_INPUT)) {
    pushLocal(refs, match[0], match[1] ?? "", "latex-input");
  }
  for (const match of body.matchAll(LATEX_BIBLIOGRAPHY)) {
    for (const spec of (match[1] ?? "").split(",")) {
      pushLocal(refs, match[0], spec, "latex-bibliography");
    }
  }
  for (const match of body.matchAll(LATEX_ADD_BIBRESOURCE)) {
    for (const spec of (match[1] ?? "").split(",")) {
      pushLocal(refs, match[0], spec, "latex-bibliography");
    }
  }
  return refs;
}

/**
 * `\graphicspath{{figs/}{/abs/}}` 的每一项（原样目录串）。pandoc 3.9 实测会按它找图，
 * 所以它和图片引用一样要判界。
 */
export function scanGraphicsPaths(text: string): ScannedGraphicsPath[] {
  const body = stripLatexComments(text);
  const entries: ScannedGraphicsPath[] = [];
  for (const match of body.matchAll(LATEX_GRAPHICSPATH)) {
    for (const entry of (match[1] ?? "").matchAll(LATEX_GRAPHICSPATH_ENTRY)) {
      const spec = (entry[1] ?? "").trim();
      if (spec === "" || spec.startsWith("|")) continue;
      entries.push({ ref: match[0].trim(), spec });
    }
  }
  return entries;
}

/** 只收本地路径：URL 当本地路径判会把正常网页图误拒；`|` 是 shell-escape，不算文件 */
function pushLocal(
  refs: ScannedResourceRef[],
  ref: string,
  spec: string,
  source: DocxExportResourceSource,
): void {
  if (spec.trim().startsWith("|")) return;
  const local = localSpecOf(spec);
  if (local === null) return;
  refs.push({ ref: ref.trim(), spec: local, source });
}

export interface ResourceBoundaryOptions {
  /** 已授权、已 realpath 的根；空数组视为「没有边界」（调用方应传源目录兜底） */
  roots: readonly string[];
  /** 相对路径的解析基准：主源的目录（pandoc 的 include 语义也是它） */
  sourcePath: string;
  /** realpath 可注入（测试造不出软链接时用），默认 fs.realpath */
  realpath?: (path: string) => Promise<string>;
  /**
   * `\graphicspath` 的目录（绝对路径）：`\includegraphics` 除了按原文找，还要按这些
   * 目录拼出的候选再判一次——pandoc 会走这条搜索路径。
   */
  graphicsPaths?: readonly string[];
}

export interface DocumentBoundaryOptions extends ResourceBoundaryOptions {
  /** 读被 include 的文件（测试注入）；null = 读不了（缺失 / 目录 / 无权限） */
  readText?: (path: string) => Promise<string | null>;
  /** 递归深度上限（主源为第 0 层），默认 MAX_INCLUDE_DEPTH */
  maxIncludeDepth?: number;
  /** 被 include 的文件数上限，默认 MAX_INCLUDE_FILES */
  maxIncludeFiles?: number;
}

/** 一次判界要用的两套根：词法根（调用方原样传的）与真实根（realpath 后） */
interface BoundaryContext {
  lexicalRoots: readonly string[];
  realRoots: readonly string[];
  realpath: (path: string) => Promise<string>;
}

interface PathVerdict {
  /** 真实路径；null = 不存在 / 读不出来 */
  real: string | null;
  /** 越界时要报的路径；null = 没越界 */
  violation: string | null;
}

interface ViolationSink {
  violations: DocxExportResourceRef[];
  record: (ref: ScannedResourceRef, path: string, source?: DocxExportResourceSource) => void;
}

function createSink(): ViolationSink {
  const violations: DocxExportResourceRef[] = [];
  const seen = new Set<string>();
  return {
    violations,
    record: (ref, path, source = ref.source): void => {
      const key = `${source}\u0000${ref.ref}\u0000${path}`;
      if (seen.has(key)) return;
      seen.add(key);
      violations.push({ ref: ref.ref, path, source });
    },
  };
}

async function boundaryContextOf(
  roots: readonly string[],
  realpath: (path: string) => Promise<string>,
): Promise<BoundaryContext | null> {
  // 词法根（调用方原样传的）与真实根各一份：根本身可能是个软链接，
  // 两条都要能判——只有两侧配对才不会把根内资源误拒。
  const lexicalRoots = roots.map((root) => resolve(root));
  const realRoots = await realRootsOf(roots, realpath);
  if (realRoots.length === 0) {
    // 没有任何可解析的根：没有可比较的边界，不伪造拒绝（调用方负责传根）
    return null;
  }
  return { lexicalRoots, realRoots, realpath };
}

function inRoots(roots: readonly string[], path: string): boolean {
  return roots.some((root) => isInside(root, path));
}

/**
 * 一个候选路径的判定：
 * 1) 已存在：按真实路径判（根内软链接指到根外要拒；根本身是软链接不误拒）；
 * 2) 缺失：路径词法越界（根外缺失也算）拒绝，否则放行给 pandoc 的诊断；
 * 3) 省略扩展名：`candidate + .png` 这类真实文件落在根外也要拒。
 */
async function judgePath(
  candidate: string,
  context: BoundaryContext,
  extensions: readonly string[],
): Promise<PathVerdict> {
  const real = await context.realpath(candidate).catch(() => null);
  if (real !== null) {
    return inRoots(context.realRoots, real)
      ? { real, violation: null }
      : { real: null, violation: real };
  }
  if (!inRoots(context.lexicalRoots, candidate)) return { real: null, violation: candidate };
  if (extname(candidate) !== "") return { real: null, violation: null };
  for (const extension of extensions) {
    const extended = await context.realpath(`${candidate}${extension}`).catch(() => null);
    if (extended === null) continue;
    return inRoots(context.realRoots, extended)
      ? { real: extended, violation: null }
      : { real: null, violation: extended };
  }
  return { real: null, violation: null };
}

/** 引用的候选顺序：原文路径，然后是 `\graphicspath` 各目录拼出来的（pandoc 的搜索路径） */
function candidatesFor(
  ref: ScannedResourceRef,
  base: string,
  graphicsPaths: readonly string[],
): string[] {
  const primary = isAbsolute(ref.spec) ? resolve(ref.spec) : resolve(base, ref.spec);
  if (ref.source !== "latex-includegraphics" || graphicsPaths.length === 0) return [primary];
  return [primary, ...graphicsPaths.map((dir) => resolve(dir, ref.spec))];
}

function implicitExtensionsFor(source: DocxExportResourceSource): readonly string[] {
  return source === "latex-input" ? TEX_INCLUDE_EXTENSIONS : IMPLICIT_EXTENSIONS;
}

/** 逐条引用判界；返回值只经由 sink（调用方据此去重 / 合并） */
async function collectRefViolations(
  refs: readonly ScannedResourceRef[],
  base: string,
  graphicsPaths: readonly string[],
  context: BoundaryContext,
  sink: ViolationSink,
): Promise<void> {
  for (const ref of refs) {
    // `C:foo` 是盘符相对路径（不是绝对路径）：语义随进程当前目录变，一律当越界
    if (DRIVE_PREFIX.test(ref.spec) && !isAbsolute(ref.spec)) {
      sink.record(ref, resolve(ref.spec));
      continue;
    }
    for (const candidate of candidatesFor(ref, base, graphicsPaths)) {
      const verdict = await judgePath(candidate, context, implicitExtensionsFor(ref.source));
      if (verdict.violation !== null) {
        sink.record(ref, verdict.violation);
        break;
      }
      // 候选真的存在就不再看后面的：pandoc 找到文件就停
      if (verdict.real !== null) break;
    }
  }
}

/**
 * 把每条引用解析成绝对路径，realpath 后必须落在某个 root 内；返回越界的那几条。
 *
 * 缺失资源（realpath 抛错）**不报**——路径没越界，pandoc 自己会给诊断。但同一个
 * 候选带常见扩展名后若真实存在且落在根外（`\includegraphics{../x}` → `../x.png`
 * 是根外的软链接），仍然要拒。
 */
export async function findResourceViolations(
  refs: readonly ScannedResourceRef[],
  options: ResourceBoundaryOptions,
): Promise<DocxExportResourceRef[]> {
  if (refs.length === 0) return [];
  const context = await boundaryContextOf(options.roots, options.realpath ?? fsRealpath);
  if (context === null) return [];
  const sink = createSink();
  await collectRefViolations(
    refs,
    dirname(options.sourcePath),
    options.graphicsPaths ?? [],
    context,
    sink,
  );
  return sink.violations;
}

/**
 * 整份文档判界：Markdown 与单文件 LaTeX 等价于 `findResourceViolations`；LaTeX 还会
 * 递归读 `\input` / `\include` 的文件（详见文件头）。
 *
 * 越界 include **本身**就是一条 violation（不看它里面写了什么）；根内缺失的 include
 * 不报（pandoc 自己的诊断）。真环记 `latex-include-cycle`（pandoc 不会自己停下），
 * 超深度 / 超文件数记 `latex-include-limit`，两者都失败关闭。
 */
export async function findDocumentViolations(
  format: DocxInputFormat,
  text: string,
  options: DocumentBoundaryOptions,
): Promise<DocxExportResourceRef[]> {
  if (format !== "latex") {
    return findResourceViolations(scanResourceRefs(format, text), options);
  }
  const realpath = options.realpath ?? fsRealpath;
  const context = await boundaryContextOf(options.roots, realpath);
  if (context === null) return [];
  const readText =
    options.readText ?? ((path: string) => fsReadFile(path, "utf8").catch(() => null));
  const maxDepth = options.maxIncludeDepth ?? MAX_INCLUDE_DEPTH;
  const maxFiles = options.maxIncludeFiles ?? MAX_INCLUDE_FILES;
  const base = dirname(options.sourcePath);
  const sink = createSink();

  // 祖先链（当前 include 路径上的真实路径，含主源）：命中祖先才是真环。
  // 全局 scanned 只用来去重「同一文件被多条路径 include」（非环）——不能让环因为
  // 「这个文件已经扫过」而被跳过，pandoc 自己并不会因此停下来。
  const sourceReal = await realpath(resolve(options.sourcePath)).catch(() => null);
  const scanned = sourceReal === null ? new Set<string>() : new Set<string>([sourceReal]);
  const graphicsPaths: string[] = [];
  let filesRead = 0;

  const walk = async (frameText: string, depth: number, ancestors: ReadonlySet<string>): Promise<void> => {
    const body = stripLatexComments(frameText);

    // `\graphicspath` 先于本文件的 includegraphics 生效（pandoc 是流式读的）
    for (const entry of scanGraphicsPaths(body)) {
      const spec = localSpecOf(entry.spec);
      if (spec === null) continue;
      const dir = isAbsolute(spec) ? resolve(spec) : resolve(base, spec);
      graphicsPaths.push(dir);
      const verdict = await judgePath(dir, context, []);
      if (verdict.violation !== null) {
        sink.record({ ref: entry.ref, spec: entry.spec, source: "latex-graphicspath" }, verdict.violation);
      }
    }

    const refs = scanLatex(frameText);
    await collectRefViolations(
      refs.filter((ref) => ref.source !== "latex-input"),
      base,
      graphicsPaths,
      context,
      sink,
    );

    for (const ref of refs) {
      if (ref.source !== "latex-input") continue;
      if (DRIVE_PREFIX.test(ref.spec) && !isAbsolute(ref.spec)) {
        sink.record(ref, resolve(ref.spec));
        continue;
      }
      const candidate = isAbsolute(ref.spec) ? resolve(ref.spec) : resolve(base, ref.spec);
      const verdict = await judgePath(candidate, context, TEX_INCLUDE_EXTENSIONS);
      if (verdict.violation !== null) {
        sink.record(ref, verdict.violation);
        continue;
      }
      // 根内缺失：交给 pandoc 的 "Could not load include file" 诊断
      if (verdict.real === null) continue;
      // 真环（a → b → a / 自环）：pandoc 实测会无限递归直到超时，必须在 spawn 前拒，
      // 不能指望它的「循环告警」——它没有。
      if (ancestors.has(verdict.real)) {
        sink.record(ref, verdict.real, "latex-include-cycle");
        continue;
      }
      // 重复但不在当前链上（菱形 include）：已经扫过就不再展开
      if (scanned.has(verdict.real)) continue;
      if (depth + 1 > maxDepth || filesRead + 1 > maxFiles) {
        sink.record(ref, verdict.real, "latex-include-limit");
        continue;
      }
      const child = await readText(verdict.real);
      if (child === null) continue;
      filesRead += 1;
      scanned.add(verdict.real);
      await walk(child, depth + 1, new Set([...ancestors, verdict.real]));
    }
  };

  await walk(text, 0, sourceReal === null ? new Set<string>() : new Set([sourceReal]));
  return sink.violations;
}

async function realRootsOf(
  roots: readonly string[],
  realpath: (path: string) => Promise<string>,
): Promise<string[]> {
  const resolved: string[] = [];
  for (const root of roots) {
    try {
      resolved.push(await realpath(root));
    } catch {
      // 根暂时读不出来（被挪走）也不连累别的根；词法根仍是有效边界
      resolved.push(resolve(root));
    }
  }
  return resolved;
}
