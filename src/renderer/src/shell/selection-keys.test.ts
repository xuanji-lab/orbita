import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { selectionKeys } from "./selection-keys.ts";

describe("划选浮条的键", () => {
  test("会话正文里：复制 / 引用 / 摘抄 / 评论，顺序到处一样", () => {
    const { keys, reasons } = selectionKeys({ comment: { why: null }, excerpt: { why: null }, quote: { why: null } });
    assert.deepEqual(keys.map((key) => key.name), ["copy", "quote", "excerpt", "comment"]);
    assert.deepEqual(reasons, []);
  });

  test("用不了的键照样在、变灰，底下一句为什么；两个键同一个理由只说一次", () => {
    const { keys, reasons } = selectionKeys({
      quote: { why: null },
      excerpt: { why: "出处不明" },
      comment: { why: "评论目前只能写在队友的共享会话上。" },
    });
    assert.deepEqual(
      keys.map((key) => [key.name, key.why]),
      [
        ["copy", null],
        ["quote", null],
        ["excerpt", "出处不明"],
        ["comment", "评论目前只能写在队友的共享会话上。"],
      ],
    );
    assert.deepEqual(reasons, ["出处不明", "评论目前只能写在队友的共享会话上。"]);
    assert.deepEqual(selectionKeys({ quote: { why: "同一句" }, excerpt: { why: "同一句" } }).reasons, ["同一句"]);
  });

  test("文档面板只有复制与引用", () => {
    assert.deepEqual(selectionKeys({ quote: { why: null } }).keys.map((key) => key.name), ["copy", "quote"]);
  });
});
