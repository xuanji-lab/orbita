import { deepStrictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { isFieldSubmitKey, isSubmitKey, type FieldKeyEvent, type SubmitKeyEvent } from "./composer-keys.ts";

const event = (patch: Partial<SubmitKeyEvent>): SubmitKeyEvent => ({
  key: "Enter",
  shiftKey: false,
  isComposing: false,
  keyCode: 13,
  ...patch,
});

describe("isSubmitKey", () => {
  it("裸 Enter 是发送", () => {
    deepStrictEqual(isSubmitKey(event({})), true);
  });

  it("Shift+Enter 是换行，不是发送", () => {
    deepStrictEqual(isSubmitKey(event({ shiftKey: true })), false);
  });

  it("别的键都不是发送", () => {
    deepStrictEqual(isSubmitKey(event({ key: "a" })), false);
    deepStrictEqual(isSubmitKey(event({ key: "Escape" })), false);
  });

  // 这两条是真实事故：中文输入法里 Enter 是确认候选词，不判组词就会把没上屏的词发出去
  it("输入法组词中的 Enter 不是发送（isComposing）", () => {
    deepStrictEqual(isSubmitKey(event({ isComposing: true })), false);
  });

  it("输入法组词中的 Enter 不是发送（只置 keyCode 229 的那些输入法）", () => {
    deepStrictEqual(isSubmitKey(event({ keyCode: 229 })), false);
  });
});

const field = (patch: Partial<Omit<FieldKeyEvent, "nativeEvent">> & { isComposing?: boolean }): FieldKeyEvent => {
  const { isComposing = false, ...rest } = patch;
  return { key: "Enter", metaKey: false, ctrlKey: false, keyCode: 13, ...rest, nativeEvent: { isComposing } };
};

describe("isFieldSubmitKey · 单行框（enter）", () => {
  it("裸 Enter 是提交", () => {
    deepStrictEqual(isFieldSubmitKey(field({}), "enter"), true);
  });

  it("带修饰键的 Enter 也是提交（单行框没有换行可做，保持原行为）", () => {
    deepStrictEqual(isFieldSubmitKey(field({ metaKey: true }), "enter"), true);
    deepStrictEqual(isFieldSubmitKey(field({ ctrlKey: true }), "enter"), true);
  });

  it("别的键不是提交", () => {
    deepStrictEqual(isFieldSubmitKey(field({ key: "a" }), "enter"), false);
    deepStrictEqual(isFieldSubmitKey(field({ key: "Escape" }), "enter"), false);
  });

  // 真实事故：设置 › 云电脑填名字，中文输入法下按 Enter 上屏英文，名字直接被保存
  it("输入法组词中的 Enter 不是提交（isComposing）", () => {
    deepStrictEqual(isFieldSubmitKey(field({ isComposing: true }), "enter"), false);
  });

  it("输入法组词中的 Enter 不是提交（只置 keyCode 229 的那些输入法）", () => {
    deepStrictEqual(isFieldSubmitKey(field({ keyCode: 229 }), "enter"), false);
  });

  it("组词结束后的下一下 Enter 照常提交", () => {
    deepStrictEqual(isFieldSubmitKey(field({ isComposing: true }), "enter"), false);
    deepStrictEqual(isFieldSubmitKey(field({}), "enter"), true);
  });
});

describe("isFieldSubmitKey · 多行框（mod-enter）", () => {
  it("Cmd+Enter / Ctrl+Enter 是提交", () => {
    deepStrictEqual(isFieldSubmitKey(field({ metaKey: true }), "mod-enter"), true);
    deepStrictEqual(isFieldSubmitKey(field({ ctrlKey: true }), "mod-enter"), true);
  });

  it("裸 Enter 是换行，不是提交", () => {
    deepStrictEqual(isFieldSubmitKey(field({}), "mod-enter"), false);
  });

  it("Cmd/Ctrl 加别的键不是提交", () => {
    deepStrictEqual(isFieldSubmitKey(field({ key: "a", metaKey: true }), "mod-enter"), false);
  });

  it("输入法组词中的 Cmd/Ctrl+Enter 不是提交", () => {
    deepStrictEqual(isFieldSubmitKey(field({ metaKey: true, isComposing: true }), "mod-enter"), false);
    deepStrictEqual(isFieldSubmitKey(field({ ctrlKey: true, keyCode: 229 }), "mod-enter"), false);
  });
});
