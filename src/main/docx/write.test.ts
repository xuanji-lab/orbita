/**
 * `docx:save` 的账：hash 冲突不覆盖、缺失文件不重建、原子写、备份（含保留份数）、
 * 同路径串行、写盘前的作者身份。前五条是「用户的原稿会不会丢」的防线，最后一条是
 * 「文档的作者是不是用户」（issue #275）。
 *
 * 2026-12-19 起还多四道：坏产物不落盘、签名包禁止覆盖（原文件与签名不动）、六类保真
 * 整类消失先拦、签名文档的另存副本（副本摘掉签名部件）。夹具是真实结构的 docx，
 * 不是随手几个字节——落盘前现在会验 `word/document.xml`。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { sha256Hex } from "./read.ts";
import { readZipEntryText } from "./zip.ts";
import { listZipEntryNames } from "./zip.ts";
import { saveDocxCopy, saveDocxFile } from "./write.ts";
import { buildDocxFixture, docxFixtureEntries } from "./fixtures.test-util.ts";

let dir = "";
let backupDir = "";
let path = "";

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const hashOf = (bytes: Uint8Array): string => sha256Hex(bytes);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-docx-save-"));
  backupDir = join(dir, "backups");
  path = join(dir, "paper.docx");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 一份真实的 plain docx，正文段落换成 marker（用来造「不同版本」） */
async function docxBytes(marker: string): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, xml] of docxFixtureEntries("plain")) {
    zip.file(name, name === "word/document.xml" ? xml.replace("BODY-PARAGRAPH", marker) : xml);
  }
  return new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

/** 按部件名替换 XML 造变体（用来模拟「部件还在、内容被整份重排清空」） */
async function docxBytesWithParts(kind: Parameters<typeof docxFixtureEntries>[0], replace: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, xml] of docxFixtureEntries(kind)) zip.file(name, replace[name] ?? xml);
  return new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

/** 一个 sectPr 都没有的包（坏重排可能产出这种）：用来触发分节整类消失 */
async function docxBytesWithoutSections(): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, xml] of docxFixtureEntries("plain")) {
    zip.file(name, name === "word/document.xml" ? xml.replace(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g, "") : xml);
  }
  return new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

describe("saveDocxFile", () => {
  test("hash 匹配：写入新内容，回 saved + 新 hash + size", async () => {
    const original = await docxBytes("v1");
    await writeFile(path, original);
    const next = await docxBytes("v2-longer");
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: next,
      backupDir,
    });
    assert.equal(result.kind, "saved");
    assert.ok(result.kind === "saved");
    assert.equal(result.hash, hashOf(next));
    assert.equal(result.size, next.byteLength);
    assert.deepEqual(result.fidelityLosses, []);
    assert.deepEqual([...(await readFile(path))], [...next]);
  });

  test("备份：上一版原样复制进备份目录，回 backupPath", async () => {
    const original = await docxBytes("first version");
    await writeFile(path, original);
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: await docxBytes("second"),
      backupDir,
      now: () => Date.UTC(2026, 9, 24, 8, 0, 0),
    });
    assert.ok(result.kind === "saved" && result.backupPath !== null);
    assert.ok(result.backupPath !== null);
    assert.deepEqual([...(await readFile(result.backupPath))], [...original]);
    assert.ok(result.backupPath.startsWith(backupDir));
  });

  test("磁盘被外部改过：回 conflict(changed)，磁盘内容一个字节都不动", async () => {
    const original = await docxBytes("mine");
    await writeFile(path, original);
    const external = await docxBytes("someone else edited this");
    await writeFile(path, external);
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: await docxBytes("my save"),
      backupDir,
    });
    assert.equal(result.kind, "conflict");
    assert.deepEqual(result.kind === "conflict" ? result.reason : null, "changed");
    assert.deepEqual([...(await readFile(path))], [...external]);
  });

  test("文件在外部被删：回 conflict(missing)，不悄悄重建", async () => {
    const result = await saveDocxFile({
      path: join(dir, "gone.docx"),
      expectedHash: hashOf(await docxBytes("x")),
      data: await docxBytes("y"),
      backupDir,
    });
    assert.deepEqual(result.kind === "conflict" ? result.reason : null, "missing");
    await assert.rejects(stat(join(dir, "gone.docx")));
  });

  test("原子写：写完之后目录里没有临时文件残留", async () => {
    const original = await docxBytes("v1");
    await writeFile(path, original);
    await saveDocxFile({ path, expectedHash: hashOf(original), data: await docxBytes("v2"), backupDir });
    const left = (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(left, []);
  });

  test("备份只保留最近 keepBackups 份", async () => {
    let clock = Date.UTC(2026, 0, 1);
    let current = await docxBytes("v0");
    await writeFile(path, current);
    for (let i = 1; i <= 4; i += 1) {
      clock += 1000;
      const next = await docxBytes(`v${String(i)}`);
      const result = await saveDocxFile({
        path,
        expectedHash: hashOf(current),
        data: next,
        backupDir,
        keepBackups: 2,
        now: () => clock,
      });
      assert.equal(result.kind, "saved");
      current = next;
    }
    const perFile = join(backupDir, (await readdir(backupDir))[0]!);
    const backups = (await readdir(perFile)).sort();
    assert.equal(backups.length, 2);
    // 留下的是最新的两份（v2、v3 之前的磁盘内容，即 v2 与 v3）
    assert.deepEqual(
      await Promise.all(backups.map(async (name) => sha256Hex(await readFile(join(perFile, name))))),
      [sha256Hex(await docxBytes("v2")), sha256Hex(await docxBytes("v3"))],
    );
  });

  test("同路径串行：两条并发保存，后一条按前一条写入后的 hash 判冲突", async () => {
    const original = await docxBytes("v1");
    await writeFile(path, original);
    const first = saveDocxFile({ path, expectedHash: hashOf(original), data: await docxBytes("v2"), backupDir });
    const second = saveDocxFile({ path, expectedHash: hashOf(original), data: await docxBytes("v3"), backupDir });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.kind, "saved");
    assert.equal(b.kind, "conflict");
    assert.deepEqual([...(await readFile(path))], [...(await docxBytes("v2"))]);
  });

  test("没有 backupDir 时不备份（backupPath 为 null）", async () => {
    const original = await docxBytes("v1");
    await writeFile(path, original);
    const result = await saveDocxFile({ path, expectedHash: hashOf(original), data: await docxBytes("v2") });
    assert.ok(result.kind === "saved");
    assert.equal(result.backupPath, null);
  });

  test("拒绝写超过上限的内容", async () => {
    const original = await docxBytes("v1");
    await writeFile(path, original);
    await assert.rejects(
      saveDocxFile({ path, expectedHash: hashOf(original), data: new Uint8Array(51 * 1024 * 1024) }),
      /Refusing to write/,
    );
  });

  test("备份目录按文件分开：同目录两个 docx 各有各的备份", async () => {
    const other = join(dir, "other.docx");
    await writeFile(path, await docxBytes("a1"));
    await writeFile(other, await docxBytes("b1"));
    await saveDocxFile({ path, expectedHash: hashOf(await docxBytes("a1")), data: await docxBytes("a2"), backupDir });
    await saveDocxFile({ path: other, expectedHash: hashOf(await docxBytes("b1")), data: await docxBytes("b2"), backupDir });
    const dirs = await readdir(backupDir);
    assert.equal(dirs.length, 2);
    await mkdir(join(backupDir, dirs[0]!), { recursive: true });
  });
});

/** 造一份带 core.xml 的 docx，模拟 renderer 引擎序列化出来的包 */
async function docxWithCreator(creator: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "docProps/core.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"` +
      ` xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"` +
      ` xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      `<dc:creator>${creator}</dc:creator><cp:lastModifiedBy>${creator}</cp:lastModifiedBy>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">2026-10-22T15:59:25Z</dcterms:created>` +
      `<dcterms:modified xsi:type="dcterms:W3CDTF">2026-10-22T15:59:25Z</dcterms:modified>` +
      `</cp:coreProperties>`,
  );
  zip.file("docProps/app.xml", `<?xml version="1.0"?><Properties><Application>stella</Application></Properties>`);
  zip.file(
    "word/document.xml",
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/></w:body></w:document>`,
  );
  return new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

describe("saveDocxFile 的作者身份", () => {
  test("引擎写了工具名：磁盘上变成用户名，回执 hash 与磁盘一致", async () => {
    const original = await docxWithCreator("Stella");
    await writeFile(path, original);
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: await docxWithCreator("Stella"),
      authorName: "李四",
      now: () => Date.UTC(2026, 9, 24, 15, 32, 0),
    });
    assert.equal(result.kind, "saved");
    const disk = await readFile(path);
    const core = readZipEntryText(new Uint8Array(disk), "docProps/core.xml");
    assert.ok(core !== null);
    assert.match(core, /<dc:creator>李四<\/dc:creator>/);
    assert.match(core, /<cp:lastModifiedBy>李四<\/cp:lastModifiedBy>/);
    assert.match(core, /<dcterms:modified[^>]*>2026-10-24T15:32:00Z<\/dcterms:modified>/);
    // 回执的 hash 是**写下去的那份字节**，renderer 拿它当下一次的 expectedHash
    assert.ok(result.kind === "saved");
    assert.equal(result.hash, hashOf(new Uint8Array(disk)));
  });

  test("原文档作者是别人：creator 保持原值，lastModifiedBy 是用户", async () => {
    const original = await docxWithCreator("张三");
    await writeFile(path, original);
    await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: await docxWithCreator("张三"),
      authorName: "李四",
    });
    const core = readZipEntryText(new Uint8Array(await readFile(path)), "docProps/core.xml");
    assert.ok(core !== null);
    assert.match(core, /<dc:creator>张三<\/dc:creator>/);
    assert.match(core, /<cp:lastModifiedBy>李四<\/cp:lastModifiedBy>/);
  });

  test("序列化丢了作者：沿用磁盘上一版的作者", async () => {
    const original = await docxWithCreator("张三");
    await writeFile(path, original);
    await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: await docxWithCreator(""),
      authorName: "李四",
    });
    const core = readZipEntryText(new Uint8Array(await readFile(path)), "docProps/core.xml");
    assert.ok(core !== null);
    assert.match(core, /<dc:creator>张三<\/dc:creator>/);
  });
});

describe("saveDocxFile：坏产物不落盘（P0-1）", () => {
  test("不是 zip / 缺正文 / 正文 XML 错配：回 invalid，原文件与备份都不动", async () => {
    const original = await docxBytes("keep-me");
    await writeFile(path, original);
    const before = hashOf(await readFile(path));

    const notZip = await saveDocxFile({ path, expectedHash: hashOf(original), data: bytesOf("not a zip"), backupDir });
    assert.equal(notZip.kind === "invalid" ? notZip.reason : "saved", "not-zip");

    const emptyZip = new Uint8Array(await new JSZip().generateAsync({ type: "uint8array" }));
    const noBody = await saveDocxFile({ path, expectedHash: hashOf(original), data: emptyZip, backupDir });
    assert.equal(noBody.kind === "invalid" ? noBody.reason : "saved", "no-document");

    const badEntries = docxFixtureEntries("plain").map(
      ([name, xml]) => [name, name === "word/document.xml" ? "<w:document><w:body><w:p></w:body></w:document>" : xml] as const,
    );
    const badZip = new JSZip();
    for (const [name, xml] of badEntries) badZip.file(name, xml);
    const badXml = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: new Uint8Array(await badZip.generateAsync({ type: "uint8array", compression: "DEFLATE" })),
      backupDir,
    });
    assert.equal(badXml.kind === "invalid" ? badXml.reason : "saved", "bad-xml");

    assert.equal(hashOf(await readFile(path)), before);
    await assert.rejects(readdir(backupDir), "一个字节都没写，也不该留备份");
  });
});

describe("saveDocxFile：签名包禁止覆盖（P0-2，策略 A）", () => {
  async function signedDocx(): Promise<Uint8Array> {
    const zip = new JSZip();
    for (const [name, xml] of docxFixtureEntries("plain")) zip.file(name, xml);
    zip.file(
      "_xmlsignatures/origin.sigs",
      `<?xml version="1.0"?><SignatureOrigin xmlns="http://schemas.openxmlformats.org/package/2006/digital-signature"><Signature Id="1"/></SignatureOrigin>`,
    );
    zip.file("_xmlsignatures/sig1.xml", `<?xml version="1.0"?><Signature/>`);
    zip.file("_xmlsignatures/_rels/origin.sigs.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`);
    return new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
  }

  test("回 signed（带签名部件清单），原文件与签名逐字节不变，也不建备份", async () => {
    const original = await signedDocx();
    await writeFile(path, original);
    const before = hashOf(await readFile(path));
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: await docxBytes("changed body"),
      backupDir,
    });
    assert.equal(result.kind, "signed");
    assert.ok(result.kind === "signed");
    assert.deepEqual(result.signatureParts, [
      "_xmlsignatures/origin.sigs",
      "_xmlsignatures/sig1.xml",
      "_xmlsignatures/_rels/origin.sigs.rels",
    ]);
    assert.equal(hashOf(await readFile(path)), before);
    await assert.rejects(readdir(backupDir));
  });

  test("另存副本：同目录新文件、签名部件被摘掉、原文件仍是签名包", async () => {
    const original = await signedDocx();
    await writeFile(path, original);
    // 引擎的选择性保存会把没改的部件整份搬运，所以拿到的字节里可能还带着签名部件；
    // 副本必须把这些摘掉（留着就是一份「签名无效」的文件）
    const result = await saveDocxCopy({ path, data: original });
    assert.equal(result.kind, "saved");
    assert.ok(result.kind === "saved");
    assert.equal(result.path, join(dir, "paper (copy).docx"));
    assert.equal(result.unsigned, true);
    assert.equal(result.signaturesRemoved, 3);
    const copy = await readFile(result.path);
    const names = listZipEntryNames(new Uint8Array(copy)) ?? [];
    assert.deepEqual(names.filter((name) => name.startsWith("_xmlsignatures/")), []);
    const rels = readZipEntryText(new Uint8Array(copy), "_rels/.rels") ?? "";
    assert.doesNotMatch(rels, /_xmlsignatures|digital-signature/);
    // 原文件与签名一个字节不动
    assert.deepEqual([...(await readFile(path))], [...original]);
  });

  test("另存副本：序列化字节本来就没签名时也算未签名（摘 0 个），并写明", async () => {
    await writeFile(path, await signedDocx());
    const result = await saveDocxCopy({ path, data: await docxBytes("editor output") });
    assert.ok(result.kind === "saved");
    assert.equal(result.signaturesRemoved, 0);
    assert.equal(result.unsigned, true);
  });

  test("副本不撞名：已有一份 (copy) 时写 (copy 2)", async () => {
    await writeFile(path, await docxBytes("original"));
    await writeFile(join(dir, "paper (copy).docx"), await docxBytes("old copy"));
    const result = await saveDocxCopy({ path, data: await docxBytes("new copy") });
    assert.ok(result.kind === "saved");
    assert.equal(result.kind === "saved" ? result.path : "", join(dir, "paper (copy 2).docx"));
  });

  test("副本内容必须是能打开的 docx：坏字节回 invalid 且不写文件", async () => {
    await writeFile(path, await docxBytes("original"));
    const result = await saveDocxCopy({ path, data: bytesOf("nope") });
    assert.equal(result.kind, "invalid");
    const files = (await readdir(dir)).filter((name) => name.includes("(copy"));
    assert.deepEqual(files, []);
  });
});

describe("saveDocxFile：六类保真闸门（P0-4）", () => {
  test("文本框整类消失：回 fidelity 且不写；确认后才写并回丢失清单", async () => {
    // 磁盘上那一版带文本框；引擎整份重排后文本框没了（folio 0.62 的实测行为）
    const original = await buildDocxFixture("textbox");
    await writeFile(path, original);
    const next = await buildDocxFixture("plain");
    const refused = await saveDocxFile({ path, expectedHash: hashOf(original), data: next, backupDir });
    assert.equal(refused.kind, "fidelity");
    assert.deepEqual(refused.kind === "fidelity" ? refused.losses : [], [{ feature: "text-boxes", before: 1, after: 0 }]);
    assert.deepEqual([...(await readFile(path))], [...original]);
    await assert.rejects(readdir(backupDir));

    const confirmed = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: next,
      backupDir,
      allowFidelityLoss: true,
    });
    assert.equal(confirmed.kind, "saved");
    assert.deepEqual(confirmed.kind === "saved" ? confirmed.fidelityLosses : [], [{ feature: "text-boxes", before: 1, after: 0 }]);
    assert.deepEqual([...(await readFile(path))], [...next]);
  });

  test("页眉页脚 / 脚注 / 公式 / 控件 / 分节整类消失也各拦一次", async () => {
    const cases = [
      ["header-footer", "header-footer"],
      ["footnotes", "footnotes"],
      ["equations", "equations"],
      ["sdt", "content-controls"],
      ["sections", "sections"],
    ] as const;
    for (const [kind, feature] of cases) {
      const original = await buildDocxFixture(kind);
      await writeFile(path, original);
      // 分节是每份 Word 文档都有的（正文末尾的 sectPr）；要让它「整类消失」只能造一份
      // 一个 sectPr 都没有的包（坏重排真会产出这种）
      const data = kind === "sections" ? await docxBytesWithoutSections() : await docxBytes("no features");
      const result = await saveDocxFile({ path, expectedHash: hashOf(original), data });
      assert.equal(result.kind, "fidelity", kind);
      assert.deepEqual(result.kind === "fidelity" ? result.losses.map((loss) => loss.feature) : [], [feature], kind);
    }
  });

  test("页眉页脚 / 脚注部件还在、内容被清空：fidelity 拦下（按内容判，不按部件名）", async () => {
    const original = await buildDocxFixture("all");
    await writeFile(path, original);
    const emptied = await docxBytesWithParts("all", {
      "word/header1.xml": `<w:hdr xmlns:w="w"><w:p/></w:hdr>`,
      "word/footer1.xml": `<w:ftr xmlns:w="w"><w:p><w:pPr/></w:p></w:ftr>`,
      "word/footnotes.xml": `<w:footnotes xmlns:w="w"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote></w:footnotes>`,
    });
    const result = await saveDocxFile({ path, expectedHash: hashOf(original), data: emptied, backupDir });
    assert.equal(result.kind, "fidelity");
    assert.deepEqual(result.kind === "fidelity" ? result.losses.map((loss) => loss.feature) : [], ["header-footer", "footnotes"]);
    assert.deepEqual([...(await readFile(path))], [...original], "原文件一个字节都没写");
  });

  test("页眉页脚内部的公式 / 文本框 / 控件 / 分节消失也拦（正文本来就没有这些）", async () => {
    const original = await buildDocxFixture("header-features");
    await writeFile(path, original);
    const emptied = await docxBytesWithParts("header-features", {
      "word/header1.xml": `<w:hdr xmlns:w="w"><w:p/></w:hdr>`,
      "word/footer1.xml": `<w:ftr xmlns:w="w"><w:p/></w:ftr>`,
    });
    const result = await saveDocxFile({ path, expectedHash: hashOf(original), data: emptied, backupDir });
    assert.equal(result.kind, "fidelity");
    assert.deepEqual(
      result.kind === "fidelity" ? result.losses.map((loss) => loss.feature) : [],
      ["header-footer", "equations", "text-boxes", "content-controls", "sections"],
    );
    assert.deepEqual([...(await readFile(path))], [...original]);
  });

  test("数量减少但不归零不拦（用户真删了一条脚注 / 少了一节）", async () => {
    const original = await buildDocxFixture("sections");
    await writeFile(path, original);
    // 只留一处分节
    const oneSection = docxFixtureEntries("plain");
    const zip = new JSZip();
    for (const [name, xml] of oneSection) zip.file(name, xml);
    const forked = new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
    const result = await saveDocxFile({ path, expectedHash: hashOf(original), data: forked });
    assert.equal(result.kind, "saved");
  });
});
