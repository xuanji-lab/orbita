/**
 * 导出失败文案：Electron 的 IPC 包装要先剥掉再认原因码。
 * 回归来自 2026-12-20 独立验收：`cause.message.startsWith("docx-invalid:")` 永不命中，
 * 用户看到的是 `Error invoking remote method 'doc:export-doc': Error: …` 的英文包装串。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { docExportErrorMessage } from "./doc-export-error.ts";

const INVALID = "生成的 Word 文件不完整，没有写入任何文件。";

describe("docExportErrorMessage", () => {
  test("真实 IPC 包装串里带 docx-invalid 原因码 → 人话", () => {
    const wrapped = new Error("Error invoking remote method 'doc:export-doc': Error: docx-invalid:not-zip");
    assert.equal(docExportErrorMessage(wrapped, INVALID), INVALID);
  });

  test("没有包装也认（单测 / 同进程抛的）", () => {
    assert.equal(docExportErrorMessage(new Error("docx-invalid:bad-xml"), INVALID), INVALID);
  });

  test("别的错误只剥包装，不改写", () => {
    const gone = new Error("Error invoking remote method 'doc:export-doc': Error: DOC_GONE: 文档不在了");
    assert.equal(docExportErrorMessage(gone, INVALID), "DOC_GONE: 文档不在了");
  });

  test("不是 Error 的值也能上屏", () => {
    assert.equal(docExportErrorMessage("boom", INVALID), "boom");
  });
});
