/**
 * 包里那点事：能不能写（zip / 正文 / XML 良构）、是不是签名包、六类保真事实，
 * 以及「整类消失」的判定。夹具直接拼 zip，不依赖本机装没装 Word。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { buildDocxFixture, docxFixtureEntries } from "./fixtures.test-util.ts";
import { readZipEntryText } from "./zip.ts";
import {
  checkXmlWellFormed,
  detectFidelityLoss,
  inspectDocxPackage,
  stripDocxSignatures,
  type DocxPackageFacts,
} from "./integrity.ts";

async function zipOf(entries: readonly (readonly [string, string])[]): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, text] of entries) zip.file(name, text);
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

describe("checkXmlWellFormed", () => {
  test("良构：声明 / 注释 / CDATA / 自闭合 / 实体 / 多命名空间属性", () => {
    const xml = `<?xml version="1.0"?><!-- c --><w:document xmlns:w="u"><w:body><w:p w:rsidR="1"><w:t a='b'>x &amp; y &#x20; z</w:t><w:br/></w:p><![CDATA[<raw>]]></w:body></w:document>`;
    assert.equal(checkXmlWellFormed(xml), null);
  });

  test("截断（少了闭合标签）判坏", () => {
    assert.match(checkXmlWellFormed(`<w:document><w:body><w:p>`) ?? "", /unclosed element/);
  });

  test("闭合标签错配判坏", () => {
    assert.match(checkXmlWellFormed(`<a><b></a></b>`) ?? "", /does not match/);
  });

  test("文本里的裸 & 与未知实体判坏", () => {
    assert.match(checkXmlWellFormed(`<a>x & y</a>`) ?? "", /bare "&"/);
    assert.match(checkXmlWellFormed(`<a>&nbsp;</a>`) ?? "", /unknown entity/);
  });

  test("属性没有引号判坏；没有根 / 两个根判坏", () => {
    assert.match(checkXmlWellFormed(`<a b=c/>`) ?? "", /not quoted/);
    assert.match(checkXmlWellFormed(`<!-- only -->`) ?? "", /no root element/);
    assert.match(checkXmlWellFormed(`<a/><b/>`) ?? "", /more than one root/);
  });

  test("根元素之外的文字判坏（半截下载 / 拼接产物）", () => {
    assert.match(checkXmlWellFormed(`junk<a/>`) ?? "", /text outside the root element/);
    assert.match(checkXmlWellFormed(`<a/>trailing`) ?? "", /text outside the root element/);
  });
});

describe("inspectDocxPackage", () => {
  test("正常包：部件清单、六类事实、未签名", async () => {
    const check = inspectDocxPackage(await buildDocxFixture("all"));
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.equal(check.facts.signed, false);
    assert.deepEqual(check.facts.signatureParts, []);
    assert.ok(check.facts.parts.includes("word/document.xml"));
    assert.ok(check.facts.parts.includes("word/header1.xml"));
    assert.ok(check.facts.parts.includes("word/footnotes.xml"));
    assert.equal(check.facts.features.headers, 1);
    assert.equal(check.facts.features.footers, 1);
    assert.equal(check.facts.features.notes, 1);
    assert.ok(check.facts.features.equations >= 1);
    assert.ok(check.facts.features.textBoxes >= 1);
    assert.ok(check.facts.features.contentControls >= 1);
    // 一处分节在段落上 + 一处在正文末尾
    assert.equal(check.facts.features.sections, 2);
  });

  test("签名包：_xmlsignatures/ 下的部件被列出", async () => {
    const entries = docxFixtureEntries("all");
    const check = inspectDocxPackage(
      await zipOf([
        ...entries,
        ["_xmlsignatures/origin.sigs", `<?xml version="1.0"?><SignatureOrigin xmlns="http://schemas.openxmlformats.org/package/2006/digital-signature"><Signature Id="1"/></SignatureOrigin>`],
        ["_xmlsignatures/sig1.xml", `<?xml version="1.0"?><Signature/>`],
      ]),
    );
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.equal(check.facts.signed, true);
    assert.deepEqual(check.facts.signatureParts, ["_xmlsignatures/origin.sigs", "_xmlsignatures/sig1.xml"]);
  });

  test("部件还在但内容被清空：空页眉/页脚/脚注都算 0（不是按部件名数）", async () => {
    const emptyHeader = `<w:hdr xmlns:w="w"><w:p/></w:hdr>`;
    const emptyFooter = `<w:ftr xmlns:w="w"><w:p><w:pPr/></w:p></w:ftr>`;
    const separatorOnly = `<w:footnotes xmlns:w="w"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote></w:footnotes>`;
    const entries = docxFixtureEntries("all").map(([name, text]) => {
      if (name === "word/header1.xml") return [name, emptyHeader] as const;
      if (name === "word/footer1.xml") return [name, emptyFooter] as const;
      if (name === "word/footnotes.xml") return [name, separatorOnly] as const;
      return [name, text] as const;
    });
    const check = inspectDocxPackage(await zipOf(entries));
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.ok(check.facts.parts.includes("word/header1.xml"), "部件名还在");
    assert.equal(check.facts.features.headers, 0);
    assert.equal(check.facts.features.footers, 0);
    assert.equal(check.facts.features.notes, 0);
  });

  test("页眉页脚内部的公式 / 文本框 / 内容控件 / 分节也计入（正文没有 sectPr）", async () => {
    const check = inspectDocxPackage(await buildDocxFixture("header-features"));
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.equal(check.facts.features.headers, 1);
    assert.equal(check.facts.features.footers, 1);
    assert.equal(check.facts.features.equations, 1);
    assert.equal(check.facts.features.textBoxes, 1);
    assert.equal(check.facts.features.contentControls, 1);
    assert.equal(check.facts.features.sections, 1);
  });

  test("签名部件被改名时，[Content_Types].xml 的 digital-signature 声明仍是第二信号", async () => {
    const entries = docxFixtureEntries("all").map(
      ([name, text]) =>
        [
          name,
          name === "[Content_Types].xml"
            ? text.replace("</Types>", `<Override PartName="/custom/sig.xml" ContentType="application/vnd.openxmlformats-package.digital-signature-xmlsignature+xml"/></Types>`)
            : text,
        ] as const,
    );
    const check = inspectDocxPackage(await zipOf(entries));
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.deepEqual(check.facts.signatureParts, ["[Content_Types].xml"]);
    assert.equal(check.facts.signed, true);
  });

  test("OLE2（密码保护）→ encrypted", () => {
    const bytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]);
    assert.deepEqual(inspectDocxPackage(bytes), { ok: false, reason: "encrypted", detail: "OLE2 container (password-protected)" });
  });

  test("不是 zip（文本 / 半截下载）→ not-zip", () => {
    assert.equal(inspectDocxPackage(new TextEncoder().encode("hello")).ok, false);
    const result = inspectDocxPackage(new TextEncoder().encode("hello"));
    assert.equal(result.ok ? null : result.reason, "not-zip");
  });

  test("zip 里没有 word/document.xml → no-document", async () => {
    const bytes = await zipOf([["[Content_Types].xml", `<?xml version="1.0"?><Types/>`]]);
    const result = inspectDocxPackage(bytes);
    assert.equal(result.ok ? null : result.reason, "no-document");
  });

  test("正文 XML 错配 → bad-xml（带定位）", async () => {
    const entries = docxFixtureEntries("all").map(
      ([name, text]) => [name, name === "word/document.xml" ? `<w:document><w:body><w:p></w:body></w:document>` : text] as const,
    );
    const result = inspectDocxPackage(await zipOf(entries));
    assert.equal(result.ok ? null : result.reason, "bad-xml");
    assert.match(result.ok ? "" : (result.detail ?? ""), /word\/document\.xml/);
  });
});

describe("stripDocxSignatures", () => {
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rIdSig" Type="http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin" Target="_xmlsignatures/origin.sigs"></Relationship></Relationships>`;
  const types = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/_xmlsignatures/origin.sigs" ContentType="application/vnd.openxmlformats-package.digital-signature-origin"></Override></Types>`;

  test("自闭合与空元素对两种写法都摘掉；签名部件与目录一起删", async () => {
    const bytes = await zipOf([
      ...docxFixtureEntries("plain"),
      ["_rels/.rels", rels],
      ["[Content_Types].xml", types],
      ["_xmlsignatures/origin.sigs", `<?xml version="1.0"?><SignatureOrigin/>`],
    ]);
    const stripped = stripDocxSignatures(bytes);
    assert.equal(stripped.unsigned, true);
    assert.equal(stripped.removed, 1);
    assert.equal(inspectDocxPackage(stripped.data).ok, true);
    const text = (name: string): string => {
      const found = listEntryText(stripped.data, name);
      assert.notEqual(found, null, name);
      return found as string;
    };
    assert.doesNotMatch(text("_rels/.rels"), /_xmlsignatures|digital-signature/);
    assert.doesNotMatch(text("[Content_Types].xml"), /_xmlsignatures|digital-signature/);
    assert.equal(listEntryText(stripped.data, "_xmlsignatures/origin.sigs"), null);
  });

  test("没有签名部件：原样返回，unsigned=true", async () => {
    const bytes = await buildDocxFixture("plain");
    const stripped = stripDocxSignatures(bytes);
    assert.equal(stripped.unsigned, true);
    assert.equal(stripped.removed, 0);
    assert.deepEqual([...stripped.data], [...bytes]);
  });
});

function listEntryText(bytes: Uint8Array, name: string): string | null {
  return readZipEntryText(bytes, name);
}

function facts(features: Partial<DocxPackageFacts["features"]>): DocxPackageFacts {
  return {
    parts: ["word/document.xml"],
    signed: false,
    signatureParts: [],
    features: {
      headers: 0,
      footers: 0,
      notes: 0,
      equations: 0,
      textBoxes: 0,
      contentControls: 0,
      sections: 0,
      ...features,
    },
  };
}

describe("detectFidelityLoss", () => {
  test("文本框整类消失 → 记为丢失", () => {
    const losses = detectFidelityLoss(facts({ textBoxes: 2 }), facts({ textBoxes: 0 }));
    assert.deepEqual(losses, [{ feature: "text-boxes", before: 2, after: 0 }]);
  });

  test("页眉页脚部件消失 → header-footer 丢失", () => {
    const losses = detectFidelityLoss(facts({ headers: 1, footers: 1 }), facts({ headers: 0, footers: 0 }));
    assert.deepEqual(losses, [{ feature: "header-footer", before: 2, after: 0 }]);
  });

  test("数量减少但没归零不算丢失（用户真删了一条脚注 / 少了一节）", () => {
    assert.deepEqual(detectFidelityLoss(facts({ equations: 3, sections: 4 }), facts({ equations: 1, sections: 2 })), []);
  });

  test("原本没有的东西出现在新包不算丢失", () => {
    assert.deepEqual(detectFidelityLoss(facts({}), facts({ textBoxes: 1, sections: 1 })), []);
  });

  test("六类各丢一遍，顺序固定", () => {
    const losses = detectFidelityLoss(
      facts({ headers: 1, notes: 1, equations: 1, textBoxes: 1, contentControls: 1, sections: 1 }),
      facts({}),
    );
    assert.deepEqual(
      losses.map((loss) => loss.feature),
      ["header-footer", "footnotes", "equations", "text-boxes", "content-controls", "sections"],
    );
  });
});
