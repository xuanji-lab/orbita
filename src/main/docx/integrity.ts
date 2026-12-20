/**
 * docx 落盘前的**包级**判定：这份字节到底还是一个能打开的 Word 文档吗，它带着哪些
 * 会让保存变危险的东西（数字签名 / 页眉页脚 / 脚注 / 公式 / 文本框 / 内容控件 / 分节）。
 *
 * 只在主进程用（纯模块，不 import electron）：`saveDocxFile` 在覆盖前调它，导出流水线
 * 在替换目标前调它。两个问题分开答：
 *
 * 1. **能写吗**（`inspectDocxPackage`）：zip 中央目录读得出、`word/document.xml` 在、
 *    正文 XML 良构。三件事都便宜（只解压一个条目），换来的是「坏产物绝不覆盖原文件」。
 *    XML 良构用本文件的小扫描器而不是引 XML 库：本仓已有 `pptx/xml.ts` 是**宽容**解析
 *    （坏闭合也能建树），这里要的恰恰是严格——少一个 `</w:p>` 的包 Word 打不开。
 * 2. **会丢东西吗**（`detectFidelityLoss`）：把磁盘上那一版的六类事实与要写的那份比。
 *    引擎的选择性保存只补丁改过的 XML，别的部件一个字节不动；整份重排（full repack）
 *    则可能把模型没建出来的东西丢掉（2026-12-19 实测：VML 文本框在 repack 后消失，
 *    选择性保存保留）。所以丢失先拦下来，由界面明确问一句再写。
 *
 * 签名按 OOXML 的物理位置判：数字签名都在 `_xmlsignatures/` 下（`origin.sigs` 是签名
 * 来源部件），改包一定作废签名——不是「提示一下」，是禁止覆盖原文件。
 */
import { readZipEntryText, listZipEntryNames, rewriteZipEntries } from "./zip.ts";
import {
  DOCX_FIDELITY_FEATURES,
  type DocxFidelityFeature,
  type DocxFidelityLoss,
  type DocxIntegrityReason,
} from "../../shared/docx.ts";

export type { DocxFidelityFeature, DocxFidelityLoss, DocxIntegrityReason };

export { DOCX_FIDELITY_FEATURES };

/**
 * 六类保真事实。数量是**包级**的（页眉 / 页脚按部件数，其余按正文标记数）：
 * 少了是「整类消失」，不是「少了一条」——后者可能是用户真的删了。
 */
export interface DocxFeatureFacts {
  /** `word/header*.xml` 部件数 */
  headers: number;
  /** `word/footer*.xml` 部件数 */
  footers: number;
  /** `word/footnotes.xml` / `word/endnotes.xml` 是否存在（1/0） */
  notes: number;
  /** 正文里的 `<m:oMath`（OMML 公式） */
  equations: number;
  /** `<w:txbxContent` / `<wps:txbx`（VML 与 DrawingML 文本框） */
  textBoxes: number;
  /** `<w:sdt`（内容控件） */
  contentControls: number;
  /** `<w:sectPr`（分节 / 页面设置） */
  sections: number;
}

/** 包级事实：部件清单、签名、六类保真计数 */
export interface DocxPackageFacts {
  /** zip 里的条目名（中央目录顺序，含目录外的一切） */
  parts: string[];
  signed: boolean;
  /** `_xmlsignatures/` 下的条目名（签字来源 + 各签名） */
  signatureParts: string[];
  features: DocxFeatureFacts;
}

export type DocxPackageCheck =
  | { ok: true; facts: DocxPackageFacts }
  | { ok: false; reason: DocxIntegrityReason; detail: string | null };

const EMPTY_FEATURES: DocxFeatureFacts = {
  headers: 0,
  footers: 0,
  notes: 0,
  equations: 0,
  textBoxes: 0,
  contentControls: 0,
  sections: 0,
};

const NAMED_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos"]);
const ENTITY_PATTERN = /^&(#\d+|#x[0-9a-fA-F]+|[A-Za-z][\w.-]*);/;
const NAME_PATTERN = /^[A-Za-z_:][\w.:-]*/;

/**
 * 严格 XML 良构检查：标签必须按名字配对闭合、文本里不能有裸 `<` / `&`、属性必须有引号、
 * 只能有一个根元素。返回 null = 良构，否则是一句定位到偏移的原因。
 *
 * **不校验 DTD**（OOXML 不用），也不做命名空间解析——坏包最常见的样子是截断
 * （少一半标签）与错配（`</w:p>` 配到 `<w:r>`），这两种这里都拦得住。
 */
export function checkXmlWellFormed(xml: string): string | null {
  const text = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const stack: string[] = [];
  let roots = 0;
  let i = 0;
  let rootClosedAt = -1;

  const fail = (offset: number, message: string): string => `${message} (at offset ${offset})`;

  const checkText = (start: number, end: number, outsideRoot = false): string | null => {
    if (outsideRoot && text.slice(start, end).trim() !== "") {
      return fail(start, "text outside the root element");
    }
    for (let at = start; at < end; at += 1) {
      const ch = text[at];
      if (ch === "<") return fail(at, 'unexpected "<" in text');
      if (ch !== "&") continue;
      const match = ENTITY_PATTERN.exec(text.slice(at, Math.min(end, at + 40)));
      if (match === null) return fail(at, 'bare "&" in text');
      const entity = match[1] as string;
      if (!entity.startsWith("#") && !NAMED_ENTITIES.has(entity)) {
        return fail(at, `unknown entity &${entity};`);
      }
      at += match[0].length - 1;
    }
    return null;
  };

  while (i < text.length) {
    const open = text.indexOf("<", i);
    if (open < 0) {
      const trailing = checkText(i, text.length, stack.length === 0);
      if (trailing !== null) return trailing;
      break;
    }
    const textProblem = checkText(i, open, stack.length === 0);
    if (textProblem !== null) return textProblem;
    i = open;

    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) return fail(i, "unterminated comment");
      i = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end < 0) return fail(i, "unterminated CDATA section");
      i = end + 3;
      continue;
    }
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end < 0) return fail(i, "unterminated processing instruction");
      i = end + 2;
      continue;
    }
    if (text.startsWith("<!", i)) {
      // DOCTYPE（含内部子集）：跳过，不建节点
      let depth = 0;
      let at = i + 2;
      for (; at < text.length; at += 1) {
        const ch = text[at];
        if (ch === "[") depth += 1;
        else if (ch === "]") depth = Math.max(0, depth - 1);
        else if (ch === ">" && depth === 0) break;
      }
      if (at >= text.length) return fail(i, "unterminated declaration");
      i = at + 1;
      continue;
    }

    if (text[i + 1] === "/") {
      const match = NAME_PATTERN.exec(text.slice(i + 2));
      if (match === null) return fail(i, "malformed closing tag");
      const name = match[0];
      let at = i + 2 + name.length;
      while (at < text.length && /\s/.test(text[at] as string)) at += 1;
      if (text[at] !== ">") return fail(at, `malformed closing tag </${name}>`);
      const expected = stack.pop();
      if (expected === undefined) return fail(i, `closing tag </${name}> without an open element`);
      if (expected !== name) return fail(i, `closing tag </${name}> does not match <${expected}>`);
      if (stack.length === 0) rootClosedAt = at + 1;
      i = at + 1;
      continue;
    }

    const match = NAME_PATTERN.exec(text.slice(i + 1));
    if (match === null) return fail(i, "malformed start tag");
    const name = match[0];
    let at = i + 1 + name.length;
    let selfClosing = false;
    for (;;) {
      const beforeSpace = at;
      while (at < text.length && /\s/.test(text[at] as string)) at += 1;
      if (at >= text.length) return fail(at, `unterminated start tag <${name}>`);
      if (text[at] === ">") {
        at += 1;
        break;
      }
      if (text[at] === "/" && text[at + 1] === ">") {
        selfClosing = true;
        at += 2;
        break;
      }
      if (at === beforeSpace) return fail(at, `attribute in <${name}> must be separated by whitespace`);
      const attribute = NAME_PATTERN.exec(text.slice(at));
      if (attribute === null) return fail(at, `malformed attribute in <${name}>`);
      at += attribute[0].length;
      while (at < text.length && /\s/.test(text[at] as string)) at += 1;
      if (text[at] !== "=") return fail(at, `attribute ${attribute[0]} in <${name}> has no value`);
      at += 1;
      while (at < text.length && /\s/.test(text[at] as string)) at += 1;
      const quote = text[at];
      if (quote !== '"' && quote !== "'") return fail(at, `attribute ${attribute[0]} in <${name}> is not quoted`);
      const close = text.indexOf(quote, at + 1);
      if (close < 0) return fail(at, `unterminated attribute value in <${name}>`);
      const valueProblem = checkText(at + 1, close);
      if (valueProblem !== null) return valueProblem;
      at = close + 1;
    }

    if (rootClosedAt >= 0 && stack.length === 0) {
      return fail(i, "more than one root element");
    }
    if (stack.length === 0) roots += 1;
    if (!selfClosing) {
      if (stack.length >= 4096) return fail(i, "elements nested too deeply");
      stack.push(name);
    } else if (stack.length === 0) {
      rootClosedAt = at;
    }
    i = at;
  }

  if (stack.length > 0) return fail(text.length, `unclosed element <${stack[stack.length - 1]}>`);
  if (roots !== 1) return fail(0, roots === 0 ? "no root element" : "more than one root element");
  return null;
}

function isOle2(bytes: Uint8Array): boolean {
  return bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/**
 * 「这个部件里还有东西」的判据：非空白文字，或一个承载内容的元素。
 *
 * 只看部件名会把「整份重排保留了空的 header1.xml」当成页眉还在——那正是静默丢页眉
 * 的形态（2026-12-20 主会话预审指出）。域（页码 / 日期）、图片、表格、文本框、
 * 内容控件、公式、脚注引用都算内容；空段落与段落属性不算。
 */
const NON_EMPTY_TEXT = /<w:t(?:\s[^>]*)?>[^<]*\S[^<]*<\/w:t>/;
const CONTENT_ELEMENT =
  /<(?:w:tbl|w:drawing|w:pict|w:object|w:fldSimple|w:instrText|w:fldChar|w:sdt|w:txbxContent|m:oMath|w:hyperlink|w:footnoteReference|w:endnoteReference|w:br|w:tab|w:sym|w:noBreakHyphen)\b/;

function hasContent(xml: string): boolean {
  return NON_EMPTY_TEXT.test(xml) || CONTENT_ELEMENT.test(xml);
}

/** 脚注 / 尾注里「有实际内容」的条数：Word 固定写进去的分隔符（id -1 / 0）不算 */
function countNotes(xml: string): number {
  const pattern = /<w:(footnote|endnote)\b([^>]*)>([\s\S]*?)<\/w:\1>/g;
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const attrs = match[2] ?? "";
    if (/w:type="(?:separator|continuationSeparator|continuationNotice)"/.test(attrs)) continue;
    if (hasContent(match[3] ?? "")) count += 1;
  }
  return count;
}

function featuresOf(
  documentXml: string,
  headerXmls: readonly string[],
  footerXmls: readonly string[],
  notesXmls: readonly string[],
): DocxFeatureFacts {
  // 六类事实扫**所有相关 XML 部件**：页眉页脚里也能有公式 / 文本框 / 控件 / 分节，
  // 脚注尾注里可能有公式；只扫正文会让这些内容整类消失时闸门判不出来
  const all = [documentXml, ...headerXmls, ...footerXmls, ...notesXmls].join("\n");
  return {
    headers: headerXmls.filter(hasContent).length,
    footers: footerXmls.filter(hasContent).length,
    notes: notesXmls.reduce((sum, xml) => sum + countNotes(xml), 0),
    equations: countMatches(all, /<m:oMath\b/g),
    textBoxes: countMatches(all, /<w:txbxContent\b/g) + countMatches(all, /<wps:txbx\b/g),
    contentControls: countMatches(all, /<w:sdt\b/g),
    sections: countMatches(all, /<w:sectPr\b/g),
  };
}

/**
 * 判一份 docx 字节能不能安全落盘，并记下它的部件清单 / 签名 / 六类事实。
 * 解压正文 + 页眉页脚 + 脚注尾注（都是小部件）：50 MB 的包在这里仍只是一次量级的
 * inflate，换来的是「部件还在但内容被清空」也判得出来。
 */
export function inspectDocxPackage(bytes: Uint8Array): DocxPackageCheck {
  if (bytes.byteLength === 0) return { ok: false, reason: "not-zip", detail: "empty file" };
  if (isOle2(bytes)) return { ok: false, reason: "encrypted", detail: "OLE2 container (password-protected)" };
  const parts = listZipEntryNames(bytes)?.filter((name) => !name.endsWith("/"));
  if (parts === undefined) return { ok: false, reason: "not-zip", detail: "no readable zip central directory" };
  const documentXml = readZipEntryText(bytes, "word/document.xml");
  if (documentXml === null) return { ok: false, reason: "no-document", detail: "word/document.xml is missing or unreadable" };
  const problem = checkXmlWellFormed(documentXml);
  if (problem !== null) return { ok: false, reason: "bad-xml", detail: `word/document.xml: ${problem}` };

  const signatureParts = signatureEvidence(parts, readZipEntryText(bytes, "[Content_Types].xml"));
  // 页眉页脚 / 脚注尾注各自解压一份（都小）：六类事实与「部件还在但内容被清空」都靠它
  const textsOf = (pattern: RegExp): string[] =>
    parts
      .filter((part) => pattern.test(part.toLowerCase()))
      .map((part) => readZipEntryText(bytes, part))
      .filter((text): text is string => text !== null);
  return {
    ok: true,
    facts: {
      parts,
      signed: signatureParts.length > 0,
      signatureParts,
      features: featuresOf(
        documentXml,
        textsOf(/^word\/header\d*\.xml$/),
        textsOf(/^word\/footer\d*\.xml$/),
        textsOf(/^word\/(?:footnotes|endnotes)\.xml$/),
      ),
    },
  };
}

/** 六类保真里的一类；顺序即界面展示顺序 */
function countsOf(facts: DocxPackageFacts): Readonly<Record<DocxFidelityFeature, number>> {
  return {
    "header-footer": facts.features.headers + facts.features.footers,
    footnotes: facts.features.notes,
    equations: facts.features.equations,
    "text-boxes": facts.features.textBoxes,
    "content-controls": facts.features.contentControls,
    sections: facts.features.sections,
  };
}

/**
 * 比较磁盘上那一版与要写的那份：某类东西**整类消失**才算丢失（用户真删了一条脚注、
 * 少了一节，不该被当成保真事故）。部件层面的判断并进「页眉页脚」这一族：页眉部件
 * 一个不剩，即使正文里的引用还在，也已经丢了内容。
 */
export function detectFidelityLoss(before: DocxPackageFacts, after: DocxPackageFacts): DocxFidelityLoss[] {
  const left = countsOf(before);
  const right = countsOf(after);
  const losses: DocxFidelityLoss[] = [];
  for (const feature of DOCX_FIDELITY_FEATURES) {
    if (left[feature] > 0 && right[feature] === 0) {
      losses.push({ feature, before: left[feature], after: right[feature] });
    }
  }
  return losses;
}

const SIGNATURE_PREFIX = "_xmlsignatures/";

/**
 * 数字签名的两个证据：签名部件的物理前缀（`origin.sigs` + 每个签名一个 xml），
 * 以及 `[Content_Types].xml` 里声明过的 digital-signature 内容类型。第二条是兜底：
 * 签名部件被改名 / 放在别处时，内容类型声明仍会露出来——签名包必须拒绝覆盖，
 * 宁可误拦一份普通文件（回 signed，用户还能另存副本），也不能静默作废一个签名。
 */
function signatureEvidence(parts: readonly string[], contentTypes: string | null): string[] {
  const found = parts.filter((name) => !name.endsWith("/") && name.toLowerCase().startsWith(SIGNATURE_PREFIX));
  if (found.length > 0) return found;
  if (contentTypes !== null && /digital-signature/i.test(contentTypes)) return ["[Content_Types].xml"];
  return [];
}

export function signaturePartsOf(bytes: Uint8Array): string[] {
  const names = listZipEntryNames(bytes);
  if (names === null) return [];
  return signatureEvidence(names, readZipEntryText(bytes, "[Content_Types].xml"));
}

/**
 * 从一段 XML 里删掉「符合条件」的元素，其余字节不动。两种写法都认：自闭合
 * （`<Override .../>`）与空元素对（`<Relationship ...></Relationship>`）——
 * OOXML 的 rels / Content_Types 两种写法都见得到，漏一种就是一条指向空处的引用。
 */
function dropElements(xml: string, tag: string, keep: (element: string) => boolean): string {
  const pattern = new RegExp(`<${tag}\\b[^>]*/>|<${tag}\\b[^>]*>\\s*</${tag}>`, "g");
  return xml.replace(pattern, (element) => (keep(element) ? element : ""));
}

/**
 * 把签名从一份包里**拿掉**（另存副本用）。
 *
 * 副本是「改了正文的另一份文件」：留着 `_xmlsignatures/` 只会让 Word 说「签名无效」，
 * 比没有签名更糟。所以一起删三处——签名部件本身、`_rels/.rels` 里指向它们的
 * relationship、`[Content_Types].xml` 里的声明——副本就是一份诚实的未签名文档，
 * 界面上明确写「副本未签名，原签名不适用于副本」。
 *
 * 不是签名包 / zip 结构异常时就原样返回（调用方按 `removed === 0` 处理）。
 */
export function stripDocxSignatures(bytes: Uint8Array): { data: Uint8Array; removed: number; unsigned: boolean } {
  const names = listZipEntryNames(bytes) ?? [];
  const files = names.filter((name) => !name.endsWith("/") && name.toLowerCase().startsWith(SIGNATURE_PREFIX));
  const contentTypes = readZipEntryText(bytes, "[Content_Types].xml");
  const declared = contentTypes !== null && /digital-signature/i.test(contentTypes);
  if (files.length === 0 && !declared) return { data: bytes, removed: 0, unsigned: true };
  // 目录条目（`_xmlsignatures/`）也一起丢：留下空目录只会让包里多一条无主路径
  const drop = new Set(names.filter((name) => name.toLowerCase().startsWith(SIGNATURE_PREFIX)));
  try {
    const data = rewriteZipEntries(
      bytes,
      ["_rels/.rels", "[Content_Types].xml"],
      (name, text) => {
        if (name === "_rels/.rels") {
          return dropElements(text, "Relationship", (element) => !element.toLowerCase().includes(SIGNATURE_PREFIX));
        }
        return dropElements(
          text,
          "Override",
          (element) => !element.toLowerCase().includes(`/${SIGNATURE_PREFIX}`),
        ).replace(/<Default\b[^>]*ContentType="[^"]*digital-signature[^"]*"[^>]*\/>/gi, "");
      },
      drop,
    );
    return { data, removed: files.length, unsigned: true };
  } catch {
    // 结构异常：不冒险改包，如实说「可能还带着签名部件」（unsigned=false）
    return { data: bytes, removed: 0, unsigned: false };
  }
}
