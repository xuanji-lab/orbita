/**
 * `docx:save` 的账：hash 冲突不覆盖、缺失文件不重建、原子写、备份（含保留份数）、
 * 同路径串行、写盘前的作者身份。前五条是「用户的原稿会不会丢」的防线，最后一条是
 * 「文档的作者是不是用户」（issue #275）。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { sha256Hex } from "./read.ts";
import { readZipEntryText } from "./zip.ts";
import { saveDocxFile } from "./write.ts";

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

describe("saveDocxFile", () => {
  test("hash 匹配：写入新内容，回 saved + 新 hash + size", async () => {
    const original = bytesOf("v1");
    await writeFile(path, original);
    const next = bytesOf("v2-longer");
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
    assert.deepEqual([...(await readFile(path))], [...next]);
  });

  test("备份：上一版原样复制进备份目录，回 backupPath", async () => {
    const original = bytesOf("first version");
    await writeFile(path, original);
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: bytesOf("second"),
      backupDir,
      now: () => Date.UTC(2026, 9, 24, 8, 0, 0),
    });
    assert.ok(result.kind === "saved" && result.backupPath !== null);
    assert.ok(result.backupPath !== null);
    assert.deepEqual([...(await readFile(result.backupPath))], [...original]);
    assert.ok(result.backupPath.startsWith(backupDir));
  });

  test("磁盘被外部改过：回 conflict(changed)，磁盘内容一个字节都不动", async () => {
    const original = bytesOf("mine");
    await writeFile(path, original);
    const external = bytesOf("someone else edited this");
    await writeFile(path, external);
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: bytesOf("my save"),
      backupDir,
    });
    assert.equal(result.kind, "conflict");
    assert.deepEqual(result.kind === "conflict" ? result.reason : null, "changed");
    // 冲突回执里要带磁盘现状的 hash：renderer 的「保留我的版本并覆盖」拿它当下一次
    // expectedHash。不带这项就只能重新读盘（丢掉自己的改动）
    assert.deepEqual(result, {
      kind: "conflict",
      reason: "changed",
      modifiedAt: (await stat(path)).mtimeMs,
      hash: hashOf(external),
    });
    assert.deepEqual([...(await readFile(path))], [...external]);
  });

  test("文件在外部被删：回 conflict(missing)，不悄悄重建", async () => {
    const result = await saveDocxFile({
      path: join(dir, "gone.docx"),
      expectedHash: hashOf(bytesOf("x")),
      data: bytesOf("y"),
      backupDir,
    });
    assert.deepEqual(result.kind === "conflict" ? result.reason : null, "missing");
    await assert.rejects(stat(join(dir, "gone.docx")));
  });

  test("Word 的 ~$ 占用文件还在：回 conflict(locked)，一个字节都不写；锁没了就能保存", async () => {
    const original = bytesOf("mine");
    await writeFile(path, original);
    // paper.docx 的 Word 锁文件（截掉首字符那种命名）
    const lock = join(dir, "~$aper.docx");
    await writeFile(lock, "owner");
    const blocked = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: bytesOf("my save"),
      backupDir,
    });
    assert.deepEqual(blocked, { kind: "conflict", reason: "locked", lockName: "~$aper.docx", modifiedAt: null });
    assert.deepEqual([...(await readFile(path))], [...original]);

    await rm(lock);
    const retried = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: bytesOf("my save"),
      backupDir,
    });
    assert.equal(retried.kind, "saved");
    assert.equal((await readFile(path)).toString(), "my save");
  });

  test("原子写：写完之后目录里没有临时文件残留", async () => {
    const original = bytesOf("v1");
    await writeFile(path, original);
    await saveDocxFile({ path, expectedHash: hashOf(original), data: bytesOf("v2"), backupDir });
    const left = (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(left, []);
  });

  test("备份只保留最近 keepBackups 份", async () => {
    let clock = Date.UTC(2026, 0, 1);
    let current = bytesOf("v0");
    await writeFile(path, current);
    for (let i = 1; i <= 4; i += 1) {
      clock += 1000;
      const next = bytesOf(`v${i}`);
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
      await Promise.all(backups.map(async (name) => (await readFile(join(perFile, name))).toString())),
      ["v2", "v3"],
    );
  });

  test("同路径串行：两条并发保存，后一条按前一条写入后的 hash 判冲突", async () => {
    const original = bytesOf("v1");
    await writeFile(path, original);
    const first = saveDocxFile({ path, expectedHash: hashOf(original), data: bytesOf("v2"), backupDir });
    const second = saveDocxFile({ path, expectedHash: hashOf(original), data: bytesOf("v3"), backupDir });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.kind, "saved");
    assert.equal(b.kind, "conflict");
    assert.equal((await readFile(path)).toString(), "v2");
  });

  test("没有 backupDir 时不备份（backupPath 为 null）", async () => {
    const original = bytesOf("v1");
    await writeFile(path, original);
    const result = await saveDocxFile({ path, expectedHash: hashOf(original), data: bytesOf("v2") });
    assert.ok(result.kind === "saved");
    assert.equal(result.backupPath, null);
  });

  test("拒绝写超过上限的内容", async () => {
    const original = bytesOf("v1");
    await writeFile(path, original);
    await assert.rejects(
      saveDocxFile({ path, expectedHash: hashOf(original), data: new Uint8Array(51 * 1024 * 1024) }),
      /Refusing to write/,
    );
  });

  /**
   * P0-5 的另一半：外部把盘上的文件换成 60 MB，保存时旧实现为了比一次 hash 把它整份读进
   * 内存（RSS +60 MB）。现在先 stat，超过上限就是结论，一个字节都不读。
   */
  test("盘上文件超过上限：先 stat 回 conflict(too-large)，一个字节都不读", async () => {
    const big = Buffer.alloc(4096, 0x41);
    await writeFile(path, big);
    let reads = 0;
    const readBytes = async (target: string): Promise<Buffer> => {
      reads += 1;
      return readFile(target);
    };
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(bytesOf("opened version")),
      data: bytesOf("v2"),
      backupDir,
      maxBytes: 1024,
      readBytes,
    });
    assert.deepEqual(result, {
      kind: "conflict",
      reason: "too-large",
      size: big.byteLength,
      modifiedAt: (await stat(path)).mtimeMs,
    });
    assert.equal(reads, 0);
    // 一个字节都没写：盘上还是那份超大文件
    assert.deepEqual([...(await readFile(path))], [...big]);
  });

  test("盘上文件正好等于上限：不算 too-large，照常比 hash 后写入", async () => {
    const original = bytesOf("0123456789");
    await writeFile(path, original);
    const result = await saveDocxFile({
      path,
      expectedHash: hashOf(original),
      data: bytesOf("v2"),
      maxBytes: original.byteLength,
    });
    assert.equal(result.kind, "saved");
  });

  test("备份目录按文件分开：同目录两个 docx 各有各的备份", async () => {
    const other = join(dir, "other.docx");
    await writeFile(path, bytesOf("a1"));
    await writeFile(other, bytesOf("b1"));
    await saveDocxFile({ path, expectedHash: hashOf(bytesOf("a1")), data: bytesOf("a2"), backupDir });
    await saveDocxFile({ path: other, expectedHash: hashOf(bytesOf("b1")), data: bytesOf("b2"), backupDir });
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
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document><w:body><w:p/></w:body></w:document>`);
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
