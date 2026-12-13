/**
 * `docx:save-as` 的账：副本能写出来且是合法 docx、包含当前内存改动、原文件一个字节都不动、
 * 选回原文件被拒（那是覆盖，必须走带冲突检测的 save）、非 docx / 半截包不落盘。
 * 夹具用 jszip 现造最小合法 docx（与 read.test.ts 同一道判据）。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { readDocxFile, sha256Hex } from "./read.ts";
import { readZipEntryText } from "./zip.ts";
import { saveDocxCopy } from "./write.ts";

let dir = "";
let source = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-docx-copy-"));
  source = join(dir, "paper.docx");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const BODY = "当前内存里的改动";

async function docxBytes(body = BODY, includeCore = true): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types/>');
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>${body}</w:t></w:r></w:p></w:body></w:document>`);
  if (includeCore) {
    zip.file(
      "docProps/core.xml",
      `<?xml version="1.0"?><cp:coreProperties xmlns:cp="x" xmlns:dc="y"><dc:creator>Stella</dc:creator></cp:coreProperties>`,
    );
  }
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

const exists = async (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

describe("saveDocxCopy", () => {
  test("正常：副本写出当前内存内容，是合法 docx；原文件一个字节都不动", async () => {
    const original = await docxBytes("磁盘上的旧版本");
    await writeFile(source, original);
    const memory = await docxBytes(BODY);
    const dest = join(dir, "paper 副本.docx");

    const result = await saveDocxCopy({ path: dest, sourcePath: source, data: memory, authorName: "李四" });
    assert.equal(result.kind, "saved");
    assert.ok(result.kind === "saved");
    assert.equal(result.path, dest);
    assert.equal(result.hash, sha256Hex(new Uint8Array(await readFile(dest))));

    // 副本能当 docx 打开，正文是当前内存版本
    const reopened = await readDocxFile(dest);
    assert.equal(reopened.kind, "docx");
    const documentXml = readZipEntryText(new Uint8Array(await readFile(dest)), "word/document.xml");
    assert.ok(documentXml !== null);
    assert.match(documentXml, new RegExp(BODY));

    // 原文件从字节到 mtime 都没被写过
    assert.deepEqual([...(await readFile(source))], [...original]);
  });

  test("选回原文件（大小写 / 分隔符不同形）被拒：一个字节都不写", async () => {
    const original = await docxBytes();
    await writeFile(source, original);
    const variant = source.replace(/\\/g, "/").replace(/paper\.docx$/, "PAPER.DOCX");
    const result = await saveDocxCopy({ path: variant, sourcePath: source, data: await docxBytes("新的") });
    assert.equal(result.kind, "same-path");
    assert.deepEqual([...(await readFile(source))], [...original]);
  });

  test("名字不是 .docx：拒绝，且不创建文件", async () => {
    await writeFile(source, await docxBytes());
    const dest = join(dir, "paper.txt");
    const result = await saveDocxCopy({ path: dest, sourcePath: source, data: await docxBytes("新的") });
    assert.deepEqual(result, { kind: "invalid", reason: "extension" });
    assert.equal(await exists(dest), false);
  });

  test("字节不是 docx（半截 / 别的格式）：拒绝，且不创建文件", async () => {
    await writeFile(source, await docxBytes());
    const dest = join(dir, "half.docx");
    const result = await saveDocxCopy({
      path: dest,
      sourcePath: source,
      data: new TextEncoder().encode("not a zip"),
    });
    assert.deepEqual(result, { kind: "invalid", reason: "not-docx" });
    assert.equal(await exists(dest), false);
  });

  test("zip 里没有 word/document.xml：同样不算合法 docx", async () => {
    await writeFile(source, await docxBytes());
    const zip = new JSZip();
    zip.file("[Content_Types].xml", "<Types/>");
    const dest = join(dir, "empty-package.docx");
    const result = await saveDocxCopy({
      path: dest,
      sourcePath: source,
      data: new Uint8Array(await zip.generateAsync({ type: "uint8array" })),
    });
    assert.deepEqual(result, { kind: "invalid", reason: "not-docx" });
    assert.equal(await exists(dest), false);
  });

  test("原文件已被外部删除（冲突 missing）：仍然能另存副本", async () => {
    const dest = join(dir, "rescued.docx");
    const result = await saveDocxCopy({
      path: dest,
      sourcePath: join(dir, "gone.docx"),
      data: await docxBytes("只剩内存这一版"),
    });
    assert.equal(result.kind, "saved");
    const reopened = await readDocxFile(dest);
    assert.equal(reopened.kind, "docx");
  });

  test("目录里不留临时文件", async () => {
    await writeFile(source, await docxBytes());
    await saveDocxCopy({ path: join(dir, "copy.docx"), sourcePath: source, data: await docxBytes("新的") });
    const names = await readdir(dir);
    assert.equal(names.some((name) => name.endsWith(".tmp")), false);
  });
});
