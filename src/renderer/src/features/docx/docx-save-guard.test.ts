import { deepStrictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { decideSave, type SaveGateInput } from "./docx-save-guard.ts";

const base: SaveGateInput = {
  hasUnsaved: true,
  conflict: false,
  oversize: false,
  lastWriteOk: true,
  enginePending: true,
};

const withInput = (patch: Partial<SaveGateInput>): SaveGateInput => ({ ...base, ...patch });

describe("docx 保存闸门", () => {
  test("没有待存改动：不动任何标志", () => {
    deepStrictEqual(
      decideSave(withInput({ hasUnsaved: false, enginePending: false, conflict: true })),
      { kind: "nothing" },
    );
  });

  test("正常路径：有待存改动就写盘", () => {
    deepStrictEqual(decideSave(base), { kind: "write" });
  });

  test("冲突优先于「引擎说干净」：关掉提示后再存一次也不清未保存", () => {
    // 冲突时引擎已经提交了基线（enginePending=false），如果先看它就会误清
    deepStrictEqual(
      decideSave(withInput({ conflict: true, enginePending: false, lastWriteOk: true })),
      { kind: "blocked-conflict" },
    );
    deepStrictEqual(
      decideSave(withInput({ conflict: true, enginePending: false, lastWriteOk: false })),
      { kind: "blocked-conflict" },
    );
  });

  test("写盘失败之后：引擎说干净也不能清，只能继续写", () => {
    deepStrictEqual(
      decideSave(withInput({ lastWriteOk: false, enginePending: false })),
      { kind: "write" },
    );
  });

  test("撤销回到磁盘上的那一份：上一次写盘确实成功才清干净", () => {
    deepStrictEqual(
      decideSave(withInput({ lastWriteOk: true, enginePending: false })),
      { kind: "clear-clean" },
    );
  });

  test("只读（页数超限）：不写盘，并让冲突先说话", () => {
    deepStrictEqual(decideSave(withInput({ oversize: true })), { kind: "blocked-oversize" });
    deepStrictEqual(
      decideSave(withInput({ oversize: true, conflict: true })),
      { kind: "blocked-conflict" },
    );
  });
});
