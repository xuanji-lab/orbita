import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { docTitle } from "../../shared/doc.ts";
import { SAVE_AS_NAME_MAX, saveAsFileName } from "./service.ts";

/**
 * 另存为的默认文件名：句子在 renderer 按语言拼（`xxx 副本.md` / `xxx copy.md`），
 * 主进程只清洗。这里锁住清洗规则、退回原文名的边界，以及两处剥后缀口径一致
 * （renderer 的 `docTitle()` 与主进程的兜底都走 `stripDocExtension`）。
 * 文案本身（中英后缀）由 `messages.test.ts` 钉住，这里只按同文拼名字。
 */
const zhCopy = (name: string): string => `${name} 副本.md`;
const enCopy = (name: string): string => `${name} copy.md`;

describe("saveAsFileName", () => {
  test("照用 renderer 给的名字（.md 中文逐字不变）", () => {
    assert.equal(saveAsFileName("周报.md", zhCopy(docTitle("周报.md"))), "周报 副本.md");
    assert.equal(saveAsFileName("weekly.md", enCopy(docTitle("weekly.md"))), "weekly copy.md");
  });

  test("没带扩展名就补 .md，扩展名大小写归一", () => {
    assert.equal(saveAsFileName("周报", "周报 副本"), "周报 副本.md");
    assert.equal(saveAsFileName("周报", "周报 副本.MD"), "周报 副本.md");
  });

  test("去掉路径分隔符与文件名非法字符", () => {
    assert.equal(saveAsFileName("a", "../逃出去/副本.md"), "..逃出去副本.md");
    assert.equal(saveAsFileName("a", "C:\\tmp\\副本.md"), "Ctmp副本.md");
    assert.equal(saveAsFileName("a", 'a<b>c:d"e|f?g*h.md'), "abcdefgh.md");
  });

  test("建议名缺席 / 空白 / 只剩扩展名 → 退回 <原名>.md", () => {
    assert.equal(saveAsFileName("周报.md"), "周报.md");
    assert.equal(saveAsFileName("周报.md", ""), "周报.md");
    assert.equal(saveAsFileName("周报.md", "   "), "周报.md");
    assert.equal(saveAsFileName("周报.md", " .md "), "周报.md");
  });

  test("超长建议名封顶，扩展名保持 .md", () => {
    const name = saveAsFileName("周报.md", "很".repeat(SAVE_AS_NAME_MAX + 50) + ".md");
    assert.equal(name, `${"很".repeat(SAVE_AS_NAME_MAX)}.md`);
    assert.ok(Array.from(name).length <= SAVE_AS_NAME_MAX + 3);
  });

  test("按码点封顶，不把代理对切成半个字符", () => {
    const name = saveAsFileName("周报.md", "😀".repeat(SAVE_AS_NAME_MAX + 5));
    assert.equal(Array.from(name.replace(/\.md$/, "")).length, SAVE_AS_NAME_MAX);
    assert.ok(name.endsWith(".md"));
    assert.doesNotMatch(name, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });
});

/** renderer 的拼法（`t.doc.saveAsCopy(docTitle(path))`）与主进程兜底必须对 .markdown / .txt 一致 */
describe("默认名对 .markdown / .txt 的口径", () => {
  test("zh：notes.markdown → notes 副本.md（.markdown 被剥掉，与 docTitle 一致）", () => {
    assert.equal(docTitle("C:\\ws\\notes.markdown"), "notes");
    assert.equal(saveAsFileName("notes.markdown", zhCopy(docTitle("notes.markdown"))), "notes 副本.md");
    // 建议名缺席时主进程兜底同样剥掉 .markdown，不会写出 notes.markdown.md
    assert.equal(saveAsFileName("notes.markdown"), "notes.md");
  });

  test("en：notes.txt → notes copy.md（.txt 被剥掉）", () => {
    assert.equal(docTitle("/ws/notes.txt"), "notes");
    assert.equal(saveAsFileName("notes.txt", enCopy(docTitle("notes.txt"))), "notes copy.md");
    assert.equal(saveAsFileName("notes.txt"), "notes.md");
  });

  test("大写扩展名不区分大小写：Notes.MD · Notes.MARKDOWN · Notes.TXT", () => {
    assert.equal(docTitle("/ws/Notes.MD"), "Notes");
    assert.equal(saveAsFileName("Notes.MD", zhCopy(docTitle("Notes.MD"))), "Notes 副本.md");
    assert.equal(saveAsFileName("Notes.MD"), "Notes.md");
    assert.equal(saveAsFileName("Notes.MARKDOWN"), "Notes.md");
    assert.equal(saveAsFileName("Notes.TXT"), "Notes.md");
  });
});
