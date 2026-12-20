/**
 * Orbita AI 修订署名的真实 folio 往返（renderer 侧重开审阅行）：
 * 用真的 folio 引擎写带修订的 docx、序列化、重开，再把修订清单交给审阅条分组。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createDocx, createEmptyDocument } from "@stll/folio-core";
import { createFolioAITextRangeHandle } from "@stll/folio-core/ai-edits";
import { FolioDocxReviewer } from "@stll/folio-core/server";
import { DOCX_AI_AUTHOR } from "../../../../shared/docx.ts";
import { buildReviewRows, reviewAuthorLabel } from "./docx-review.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";

const USER = "李四";

const arrayBufferOf = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

async function baseDocx(): Promise<Uint8Array> {
  const document = createEmptyDocument({ initialText: "旧话" });
  return new Uint8Array(await createDocx(document, { creator: "张三", application: "Microsoft Office Word" }));
}

describe("Orbita AI 修订署名：真实 docx 重开后的审阅行", () => {
  test("folio 序列化 → 重开：AI 替换折成一行 Orbita AI，整组接受 / 拒绝都生效", async () => {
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
    const saved = new Uint8Array(await reviewer.toBuffer());

    const reopened = await FolioDocxReviewer.fromBuffer(arrayBufferOf(saved));
    const changes = reopened.getChanges();
    assert.ok(changes.length >= 2);
    assert.deepEqual(
      new Set(changes.map((change) => change.author)),
      new Set([DOCX_AI_AUTHOR]),
    );
    const rows = buildReviewRows([], changes);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.author, DOCX_AI_AUTHOR);
    assert.equal(rows[0]?.author, "Orbita AI");
    assert.equal(rows[0]?.ours, false);
    assert.equal(rows[0]?.kind, "replace");
    assert.equal(rows[0]?.before, "旧话");
    assert.equal(rows[0]?.after, "新话");
    assert.deepEqual(rows[0]?.revisionIds, changes.map((change) => change.id));
    assert.equal(reviewAuthorLabel(rows[0]!, zh.docx), "Orbita AI");
    assert.equal(reviewAuthorLabel(rows[0]!, en.docx), "Orbita AI");

    for (const id of rows[0]?.revisionIds ?? []) assert.equal(reopened.acceptChange(id), true);
    assert.equal(reopened.getChanges().length, 0);
    const accepted = reopened.getContentAsText();
    assert.match(accepted, /新话/);
    assert.doesNotMatch(accepted, /旧话/);

    const rejected = await FolioDocxReviewer.fromBuffer(arrayBufferOf(saved));
    const rejectedRows = buildReviewRows([], rejected.getChanges());
    assert.equal(rejectedRows.length, 1);
    for (const id of rejectedRows[0]?.revisionIds ?? []) assert.equal(rejected.rejectChange(id), true);
    assert.equal(rejected.getChanges().length, 0);
    const restored = rejected.getContentAsText();
    assert.match(restored, /旧话/);
    assert.doesNotMatch(restored, /新话/);
  });

  test("用户手动修订与批注重开后仍是用户作者", async () => {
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
    const saved = new Uint8Array(await reviewer.toBuffer());

    const reopened = await FolioDocxReviewer.fromBuffer(arrayBufferOf(saved));
    const threads = reopened.getComments();
    assert.equal(threads.length, 1);
    assert.equal(threads[0]?.author, USER);
    assert.equal(threads[0]?.text, "我的批注");
    const rows = buildReviewRows([], reopened.getChanges());
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.author, USER);
    assert.equal(rows[0]?.ours, false);
    assert.equal(reviewAuthorLabel(rows[0]!, zh.docx), USER);
  });
});
