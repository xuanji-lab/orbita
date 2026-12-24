import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { avatarInitial } from "./person-avatar.ts";

describe("人的方头像上的字", () => {
  it("名字的第一个字，拉丁字母大写；中文、emoji 序列、组合字符不拆", () => {
    strictEqual(avatarInitial("Sam Lee"), "S");
    strictEqual(avatarInitial("jordan"), "J");
    strictEqual(avatarInitial("周航"), "周");
    strictEqual(avatarInitial("  alex"), "A");
    strictEqual(avatarInitial("\u{1F469}‍\u{1F4BB} Alex"), "\u{1F469}‍\u{1F4BB}");
    strictEqual(avatarInitial("émile"), "É");
    strictEqual(avatarInitial(""), "?");
  });
});
