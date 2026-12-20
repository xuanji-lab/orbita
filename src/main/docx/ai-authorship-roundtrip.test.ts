/**
 * 作者身份的 OOXML 真往返（主进程 N 端到端）：用真的 folio 引擎写修订 / 批注、序列化成
 * docx，过主进程的 `stampDocxAuthor` / `saveDocxFile`，再用 folio 重开。
 *
 * 钉住的四件事：
 *   1. edit_docx 写进去的修订作者固定 Orbita AI；保存戳不改写它，重开后修订仍署名
 *      Orbita AI，接受 / 拒绝都生效；
 *   2. 用户自己的修订与批注保持用户名，不被当成工具名清洗；
 *   3. 原 creator 保留，lastModifiedBy 是当前保存用户；
 *   4. 没有 AI 修订的普通保存照常工作，正文与核心元数据都不回归。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDocx, createEmptyDocument } from "@stll/folio-core";
import { createFolioAITextRangeHandle } from "@stll/folio-core/ai-edits";
import { FolioDocxReviewer } from "@stll/folio-core/server";
import { DOCX_AI_AUTHOR } from "../../shared/docx.ts";
import { stampDocxAuthor } from "./metadata.ts";
import { sha256Hex } from "./read.ts";
import { saveDocxFile } from "./write.ts";
import { readZipEntryText } from "./zip.ts";

const NOW = Date.UTC(2026, 9, 24, 15, 32, 0);
const USER = "李四";
const CREATOR = "张三";

const arrayBufferOf = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

async function baseDocx(creator = CREATOR): Promise<Uint8Array> {
  const document = createEmptyDocument({ initialText: "旧话" });
  return new Uint8Array(await createDocx(document, { creator, application: "Microsoft Office Word" }));
}

function textOf(bytes: Uint8Array, part: string): string {
  const value = readZipEntryText(bytes, part);
  assert.ok(value !== null, `docx 缺少 ${part}`);
  return value;
}

describe("docx 作者身份：OOXML 真往返", () => {
  test("AI 修订署名 Orbita AI：保存戳不改它、保留 creator、lastModifiedBy 是保存用户、重开可裁决", async () => {
    const base = await baseDocx();
    const reviewer = await FolioDocxReviewer.fromBuffer(arrayBufferOf(base), { author: DOCX_AI_AUTHOR });
    const block = reviewer.snapshot().blocks.find((item) => item.text.includes("旧话"));
    assert.ok(block !== undefined);
    const handle = createFolioAITextRangeHandle({
      blockId: block.id,
      text: block.text,
      startOffset: 0,
      endOffset: 2,
    });
    assert.ok(handle !== null);
    const applied = reviewer.applyOperations(
      [{ id: "edit_docx", type: "replaceRange", range: handle, replace: "新话" }],
      { undefinedReferences: "refuse", mode: "tracked-changes" },
    );
    assert.equal(applied.applied.length, 1);
    assert.equal(applied.skipped.length, 0);

    const serialized = new Uint8Array(await reviewer.toBuffer());
    const stamped = stampDocxAuthor(serialized, { name: USER, now: NOW, previous: base });

    const core = textOf(stamped, "docProps/core.xml");
    assert.match(core, new RegExp(`<dc:creator>${CREATOR}</dc:creator>`));
    assert.match(core, new RegExp(`<cp:lastModifiedBy>${USER}</cp:lastModifiedBy>`));
    const documentXml = textOf(stamped, "word/document.xml");
    assert.match(documentXml, /<w:del\b[^>]*w:author="Orbita AI"/);
    assert.match(documentXml, /<w:ins\b[^>]*w:author="Orbita AI"/);
    assert.doesNotMatch(documentXml, new RegExp(`w:author="${USER}"`));

    const reopened = await FolioDocxReviewer.fromBuffer(arrayBufferOf(stamped));
    const changes = reopened.getChanges();
    assert.ok(changes.length >= 2);
    assert.deepEqual(
      new Set(changes.map((change) => change.author)),
      new Set([DOCX_AI_AUTHOR]),
    );
    for (const change of changes) assert.equal(reopened.acceptChange(change.id), true);
    assert.equal(reopened.getChanges().length, 0);
    const acceptedText = reopened.getContentAsText();
    assert.match(acceptedText, /新话/);
    assert.doesNotMatch(acceptedText, /旧话/);

    const rejected = await FolioDocxReviewer.fromBuffer(arrayBufferOf(stamped));
    for (const change of rejected.getChanges()) assert.equal(rejected.rejectChange(change.id), true);
    assert.equal(rejected.getChanges().length, 0);
    const rejectedText = rejected.getContentAsText();
    assert.match(rejectedText, /旧话/);
    assert.doesNotMatch(rejectedText, /新话/);
  });

  test("用户手动修订与批注仍是用户作者：保存戳只改 lastModifiedBy，不改 w:author", async () => {
    const base = await baseDocx();
    const reviewer = await FolioDocxReviewer.fromBuffer(arrayBufferOf(base), { author: USER });
    const block = reviewer.snapshot().blocks.find((item) => item.text.includes("旧话"));
    assert.ok(block !== undefined);
    const handle = createFolioAITextRangeHandle({
      blockId: block.id,
      text: block.text,
      startOffset: 0,
      endOffset: 2,
    });
    assert.ok(handle !== null);
    const applied = reviewer.applyOperations(
      [
        { id: "c1", type: "commentOnRange", range: handle, comment: { text: "我的批注" } },
        { id: "u1", type: "replaceRange", range: handle, replace: "改写" },
      ],
      { undefinedReferences: "refuse", mode: "tracked-changes" },
    );
    assert.equal(applied.applied.length, 2);
    assert.equal(applied.skipped.length, 0);

    const serialized = new Uint8Array(await reviewer.toBuffer());
    const saver = "王五";
    const stamped = stampDocxAuthor(serialized, { name: saver, now: NOW, previous: base });

    const core = textOf(stamped, "docProps/core.xml");
    assert.match(core, new RegExp(`<dc:creator>${CREATOR}</dc:creator>`));
    assert.match(core, new RegExp(`<cp:lastModifiedBy>${saver}</cp:lastModifiedBy>`));
    const comments = textOf(stamped, "word/comments.xml");
    assert.match(comments, new RegExp(`w:author="${USER}"`));
    assert.doesNotMatch(comments, new RegExp(`w:author="${saver}"`));
    assert.match(comments, /我的批注/);
    const documentXml = textOf(stamped, "word/document.xml");
    assert.match(documentXml, new RegExp(`<w:del\\b[^>]*w:author="${USER}"`));
    assert.match(documentXml, new RegExp(`<w:ins\\b[^>]*w:author="${USER}"`));
    assert.doesNotMatch(documentXml, new RegExp(`w:author="${saver}"`));

    const reopened = await FolioDocxReviewer.fromBuffer(arrayBufferOf(stamped));
    const threads = reopened.getComments();
    assert.equal(threads.length, 1);
    assert.equal(threads[0]?.author, USER);
    assert.equal(threads[0]?.text, "我的批注");
    const changes = reopened.getChanges();
    assert.ok(changes.length >= 2);
    assert.deepEqual(
      new Set(changes.map((change) => change.author)),
      new Set([USER]),
    );
  });

  test("无 AI 修订的普通保存不回归：保存成功、内容完整、creator 保留、工具名清除", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-docx-roundtrip-"));
    try {
      const path = join(dir, "paper.docx");
      const original = await baseDocx();
      await writeFile(path, original);
      const next = new Uint8Array(
        await createDocx(createEmptyDocument({ initialText: "正常保存的正文" }), {
          creator: CREATOR,
          application: "Stella",
        }),
      );
      const result = await saveDocxFile({
        path,
        expectedHash: sha256Hex(original),
        data: next,
        authorName: USER,
        now: () => NOW,
      });
      assert.equal(result.kind, "saved");
      const disk = new Uint8Array(await readFile(path));
      const core = textOf(disk, "docProps/core.xml");
      assert.match(core, new RegExp(`<dc:creator>${CREATOR}</dc:creator>`));
      assert.match(core, new RegExp(`<cp:lastModifiedBy>${USER}</cp:lastModifiedBy>`));
      const app = readZipEntryText(disk, "docProps/app.xml");
      if (app !== null) assert.doesNotMatch(app, /stella/i);

      const reopened = await FolioDocxReviewer.fromBuffer(arrayBufferOf(disk));
      assert.equal(reopened.getChanges().length, 0);
      assert.match(reopened.getContentAsText(), /正常保存的正文/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
