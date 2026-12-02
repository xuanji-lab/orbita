import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { diffPrepKey } from "./diff-review.ts";

describe("改动对照的备份 + 重编只按文件做一次（diffPrepKey）", () => {
  it("同一文件里换块：键不变，不重新备份（否则第二块的「改前」其实是改后版）", () => {
    const ctx = { path: "/w/paper/main.tex" };
    assert.equal(diffPrepKey(ctx, { id: "h1" }), diffPrepKey(ctx, { id: "h2" }));
  });

  it("换了文件：键变，重新备份 + 重编", () => {
    assert.notEqual(diffPrepKey({ path: "/w/paper/main.tex" }, { id: "h1" }), diffPrepKey({ path: "/w/note/note.tex" }, { id: "h1" }));
  });
});
