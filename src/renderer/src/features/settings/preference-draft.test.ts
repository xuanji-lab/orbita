import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { draftToCommit } from "./preference-draft.ts";

describe("draftToCommit（偏好文本框的提交判定）", () => {
  test("和已存的一样：不写", () => {
    assert.equal(draftToCommit("A", "A", null), null);
  });

  test("改过：写草稿（含清空成空串）", () => {
    assert.equal(draftToCommit("B", "A", null), "B");
    assert.equal(draftToCommit("", "A", null), "");
  });

  test("失焦刚写过、设置还没回来就卸载：同一段不再写第二次", () => {
    assert.equal(draftToCommit("B", "A", "B"), null);
  });

  test("写过之后又改了：照写新的", () => {
    assert.equal(draftToCommit("C", "A", "B"), "C");
  });
});
