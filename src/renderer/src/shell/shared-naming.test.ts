import { describe, it } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { namingCancelled, namingEdited } from "./shared-naming.ts";

const row = { kind: "folder" as const, parent: "/home/dev", busy: null };

describe("新建共享工作区那一行说的话：名字一改、一放弃就收掉", () => {
  it("说过话的行：名字一改就收掉那一句，行照旧能改；再改不再收", () => {
    const edited = namingEdited({ ...row, warned: true });
    strictEqual(edited.clearNote, true);
    deepStrictEqual(edited.next, { ...row, warned: false });
    deepStrictEqual(namingEdited(edited.next), { next: edited.next, clearNote: false });
  });

  it("没说过话的行改名字：什么都不动（别处的提示不被它收掉）", () => {
    const plain = { ...row };
    const edited = namingEdited(plain);
    strictEqual(edited.clearNote, false);
    strictEqual(edited.next, plain);
    deepStrictEqual(namingEdited(null), { next: null, clearNote: false });
  });

  it("放弃：行收起；说过话的连那一句一起收，没说过的不碰提示", () => {
    deepStrictEqual(namingCancelled({ ...row, warned: true }), { next: null, clearNote: true });
    deepStrictEqual(namingCancelled({ ...row }), { next: null, clearNote: false });
    deepStrictEqual(namingCancelled(null), { next: null, clearNote: false });
  });

  it("交出去之后放弃不了：行和提示都留着", () => {
    const busy = { ...row, busy: "新实验", warned: false };
    deepStrictEqual(namingCancelled(busy), { next: busy, clearNote: false });
  });
});
