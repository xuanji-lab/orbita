/**
 * docx 测试夹具（只在测试里用）：拼出**真实结构**的最小 OOXML 包，覆盖六类保真事实
 * ——页眉页脚、脚注、OMML 公式、文本框、内容控件（SDT）、分节。
 *
 * 为什么手拼而不是放二进制样本进仓：夹具要能被读、被改、被单独看见（哪一类丢了一眼
 * 就知道），也不给仓库塞二进制。`all` 是六类齐全的一份，其余变体只带一类，用来在
 * 保存闸门里单独触发某一类丢失。
 *
 * 命名空间按 Word 的真实写法给全（`w` / `r` / `m` / `v` / `wp` / `a` / `wps`）：
 * folio 的解析器按命名空间 URI 认元素，少一个就会被当成未知节点。
 */
import JSZip from "jszip";

export type DocxFixtureKind =
  | "plain"
  | "all"
  | "header-footer"
  | "footnotes"
  | "equations"
  | "textbox"
  | "sdt"
  | "sections"
  /** 页眉页脚里带公式 / 文本框 / 内容控件 / 分节（正文没有 sectPr）：闸门必须扫部件内部 */
  | "header-features";

const NAMESPACES = [
  `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`,
  `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`,
  `xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"`,
  `xmlns:v="urn:schemas-microsoft-com:vml"`,
  `xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"`,
  `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"`,
  `xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"`,
].join(" ");

function has(kind: DocxFixtureKind, feature: "header-footer" | "footnotes" | "equations" | "textbox" | "sdt" | "sections"): boolean {
  if (kind === "header-features") return feature === "header-footer";
  return kind === "all" || kind === feature;
}

const HEADER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${NAMESPACES}><w:p><w:r><w:t>HEADER-MARK</w:t></w:r></w:p></w:hdr>`;
const FOOTER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${NAMESPACES}><w:p><w:r><w:t>FOOTER-MARK</w:t></w:r></w:p></w:ftr>`;
const FOOTNOTES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes ${NAMESPACES}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>FOOTNOTE-MARK</w:t></w:r></w:p></w:footnote></w:footnotes>`;
/** 页眉里放公式 / 文本框 / 内容控件；页脚里再放一处分节——全部只在部件内部 */
const RICH_HEADER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${NAMESPACES}><w:p><w:r><w:t>HEADER-MARK</w:t></w:r><m:oMath><m:r><m:t>H=1</m:t></m:r></m:oMath></w:p><w:p><w:r><w:pict><v:shape id="hshape" type="#_x0000_t202"><v:textbox><w:txbxContent><w:p><w:r><w:t>HEADER-TEXTBOX</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p><w:sdt><w:sdtPr><w:id w:val="654321"/><w:alias w:val="HEADER-SDT"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>HEADER-SDT-MARK</w:t></w:r></w:p></w:sdtContent></w:sdt></w:hdr>`;
const RICH_FOOTER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${NAMESPACES}><w:p><w:r><w:t>FOOTER-MARK</w:t></w:r></w:p><w:p><w:pPr><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:pPr><w:r><w:t>FOOTER-SECTION</w:t></w:r></w:p></w:ftr>`;
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${NAMESPACES}><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`;
const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${NAMESPACES}></w:numbering>`;

function contentTypes(kind: DocxFixtureKind): string {
  const overrides = [
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`,
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>`,
    `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`,
  ];
  if (has(kind, "header-footer")) {
    overrides.push(`<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>`);
    overrides.push(`<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>`);
  }
  if (has(kind, "footnotes")) {
    overrides.push(`<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>`);
  }
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    overrides.join("") +
    `</Types>`
  );
}

function documentRels(kind: DocxFixtureKind): string {
  const rels = [
    `<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    `<Relationship Id="rId14" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>`,
  ];
  if (has(kind, "header-footer")) {
    rels.push(`<Relationship Id="rId11" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>`);
    rels.push(`<Relationship Id="rId12" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>`);
  }
  if (has(kind, "footnotes")) {
    rels.push(`<Relationship Id="rId13" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>`);
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join("")}</Relationships>`;
}

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;

function sectionProps(kind: DocxFixtureKind, extra = ""): string {
  const refs = has(kind, "header-footer")
    ? `<w:headerReference w:type="default" r:id="rId11"/><w:footerReference w:type="default" r:id="rId12"/>`
    : "";
  return `<w:sectPr>${refs}<w:pgSz w:w="11906" w:h="16838"/>${extra}</w:sectPr>`;
}

function documentXml(kind: DocxFixtureKind): string {
  const body = [`<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>BODY-PARAGRAPH</w:t></w:r></w:p>`];
  if (has(kind, "equations")) {
    body.push(`<w:p><w:r><w:t xml:space="preserve">Equation: </w:t></w:r><m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></w:p>`);
  }
  if (has(kind, "textbox")) {
    body.push(
      `<w:p><w:r><w:pict><v:shape id="shape1" type="#_x0000_t202"><v:textbox><w:txbxContent><w:p><w:r><w:t>TEXTBOX-MARK</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>`,
    );
  }
  if (has(kind, "sdt")) {
    body.push(
      `<w:sdt><w:sdtPr><w:id w:val="123456"/><w:alias w:val="SDT-ALIAS"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>SDT-MARK</w:t></w:r></w:p></w:sdtContent></w:sdt>`,
    );
  }
  if (has(kind, "footnotes")) {
    body.push(
      `<w:p><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r><w:r><w:t xml:space="preserve"> after note</w:t></w:r></w:p>`,
    );
  }
  if (has(kind, "sections")) {
    const first = sectionProps(kind);
    body.push(`<w:p><w:pPr>${first}</w:pPr><w:r><w:t>SECTION-ONE-END</w:t></w:r></w:p>`);
    body.push(`<w:p><w:r><w:t>SECTION-TWO-BODY</w:t></w:r></w:p>`);
  }
  // header-features：正文一处 sectPr 都不放，分节只存在于页脚部件里（专门验「扫全包」）
  if (kind !== "header-features") body.push(sectionProps(kind, has(kind, "sections") ? `<w:cols w:num="2"/>` : ""));
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>${body.join("")}</w:body></w:document>`;
}

/** 夹具的完整条目清单（名字 → XML 文本），顺序固定，便于断言部件清单 */
export function docxFixtureEntries(kind: DocxFixtureKind = "all"): (readonly [string, string])[] {
  const entries: (readonly [string, string])[] = [
    ["[Content_Types].xml", contentTypes(kind)],
    ["_rels/.rels", ROOT_RELS],
    ["word/_rels/document.xml.rels", documentRels(kind)],
    ["word/document.xml", documentXml(kind)],
    ["word/styles.xml", STYLES],
    ["word/numbering.xml", NUMBERING],
  ];
  if (has(kind, "header-footer")) {
    entries.push(
      ["word/header1.xml", kind === "header-features" ? RICH_HEADER : HEADER],
      ["word/footer1.xml", kind === "header-features" ? RICH_FOOTER : FOOTER],
    );
  }
  if (has(kind, "footnotes")) entries.push(["word/footnotes.xml", FOOTNOTES]);
  return entries;
}

/** 打包成字节（DEFLATE，与 Word 产出的包同一种压缩方式） */
export async function buildDocxFixture(kind: DocxFixtureKind = "all"): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, text] of docxFixtureEntries(kind)) zip.file(name, text);
  return new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

/** 读回一个包的条目名与全部 XML 文本（断言保真用） */
export async function readDocxFixture(bytes: Uint8Array): Promise<{ parts: string[]; xml: Record<string, string> }> {
  const zip = await JSZip.loadAsync(bytes);
  const parts = Object.keys(zip.files)
    .filter((name) => zip.files[name]?.dir !== true)
    .sort();
  const xml: Record<string, string> = {};
  for (const name of parts) {
    if (!/\.(?:xml|rels)$/i.test(name)) continue;
    xml[name] = (await zip.file(name)?.async("string")) ?? "";
  }
  return { parts, xml };
}
