import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { exportFileName, exportNameSuffix } from "./service.ts";

/**
 * 导出「通用 Markdown」的默认文件名：后缀由 renderer 按界面语言给
 * （zh ` (通用)` / en ` (plain)`），主进程只清洗后拼到标题后。
 * 文案本身（两个后缀串）由 `messages.test.ts` 钉住，这里锁住拼接与清洗规则，
 * 以及其它导出格式（docx / pdf / md）仍旧不加后缀。
 */
const zhSuffix = " (通用)";
const enSuffix = " (plain)";

describe("exportFileName", () => {
  test("通用 Markdown：后缀跟着界面语言，中文逐字不变", () => {
    assert.equal(exportFileName("论文", zhSuffix, "md"), "论文 (通用).md");
    assert.equal(exportFileName("论文", enSuffix, "md"), "论文 (plain).md");
  });

  test("其它导出格式不带后缀（renderer 传空串）", () => {
    for (const ext of ["docx", "pdf", "md"]) assert.equal(exportFileName("论文", "", ext), `论文.${ext}`);
  });

  test("后缀缺席 = 不加后缀（今天的行为）", () => {
    assert.equal(exportFileName("论文", undefined, "md"), "论文.md");
    assert.equal(exportFileName("论文", "   ", "md"), "论文.md");
  });

  test("后缀里的路径分隔符与非法字符被清掉，首部空格保留", () => {
    assert.equal(exportFileName("论文", " (通/用)", "md"), "论文 (通用).md");
    assert.equal(exportFileName("论文", ' (a:b*c?"d)', "md"), "论文 (abcd).md");
    assert.equal(exportFileName("论文", " (a\\b)", "md"), "论文 (ab).md");
  });

  test("后缀尾部的点与空格收掉（Windows 会静默吃掉它们）", () => {
    assert.equal(exportNameSuffix(" (通用) "), " (通用)");
    assert.equal(exportNameSuffix(" (通用)..."), " (通用)");
  });

  test("标题已有文档扩展名也只用一份（与 docTitle 口径一致）", () => {
    assert.equal(exportFileName("论文.md", zhSuffix, "md"), "论文 (通用).md");
    assert.equal(exportFileName("论文.MARKDOWN", zhSuffix, "md"), "论文 (通用).md");
  });
});
