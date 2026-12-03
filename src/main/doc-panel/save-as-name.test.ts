import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { SAVE_AS_NAME_MAX, saveAsFileName } from "./service.ts";

/**
 * 另存为的默认文件名：句子在 renderer 按语言拼（`xxx 副本.md` / `xxx copy.md`），
 * 主进程只清洗。这里锁住清洗规则与退回原文名的边界。
 */
describe("saveAsFileName", () => {
  test("照用 renderer 给的名字（中文逐字不变）", () => {
    assert.equal(saveAsFileName("周报", "周报 副本.md"), "周报 副本.md");
    assert.equal(saveAsFileName("weekly", "weekly copy.md"), "weekly copy.md");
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
    assert.equal(saveAsFileName("周报"), "周报.md");
    assert.equal(saveAsFileName("周报", ""), "周报.md");
    assert.equal(saveAsFileName("周报", "   "), "周报.md");
    assert.equal(saveAsFileName("周报", " .md "), "周报.md");
  });

  test("超长建议名封顶，扩展名保持 .md", () => {
    const name = saveAsFileName("周报", "很".repeat(SAVE_AS_NAME_MAX + 50) + ".md");
    assert.equal(name, `${"很".repeat(SAVE_AS_NAME_MAX)}.md`);
    assert.ok(Array.from(name).length <= SAVE_AS_NAME_MAX + 3);
  });

  test("按码点封顶，不把代理对切成半个字符", () => {
    const name = saveAsFileName("周报", "😀".repeat(SAVE_AS_NAME_MAX + 5));
    assert.equal(Array.from(name.replace(/\.md$/, "")).length, SAVE_AS_NAME_MAX);
    assert.ok(name.endsWith(".md"));
    assert.doesNotMatch(name, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });
});
