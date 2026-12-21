/**
 * 改动面板的可见性 / 按钮开关（纯函数）。钉住三件事：
 *   - items 为空但 backup 还在时面板仍然出现（P0-6），且只有回退与「放弃」；
 *   - 已提交批次不能「放弃」（必须走回退），uncertain / prepared 才给放弃按钮；
 *   - preparing 空壳（没有备份也没有改动）可见，但只能放弃——回退按钮只在 canRevert 时渲染。
 */
import { deepStrictEqual, equal } from "node:assert/strict";
import { describe, test } from "node:test";
import type { OfficeChanges } from "../../../../shared/office.ts";
import { officeChangesEmptyShell, officeChangesView } from "./office-changes.ts";

const item = { id: "1:0", command: "set" as const, path: "/Sheet1/B2", before: "42", after: "99", author: "agent" as const };

function changes(overrides: Partial<OfficeChanges> = {}): OfficeChanges {
  return { file: "/w/book.xlsx", items: [], backup: null, startedAt: null, state: null, ...overrides };
}

describe("OfficeChangesPanel 的可见性与按钮", () => {
  test("没有批次：整块不出现", () => {
    deepStrictEqual(officeChangesView(null), {
      visible: false,
      count: 0,
      canRevert: false,
      canDiscard: false,
      state: null,
      recoverable: false,
    });
    deepStrictEqual(officeChangesView(changes()), {
      visible: false,
      count: 0,
      canRevert: false,
      canDiscard: false,
      state: null,
      recoverable: false,
    });
  });

  test("正常批次：计数、可回退、不可放弃", () => {
    const view = officeChangesView(changes({ items: [item], backup: "/b/book/backup.xlsx", startedAt: 1, state: "committed" }));
    deepStrictEqual(view, {
      visible: true,
      count: 1,
      canRevert: true,
      canDiscard: false,
      state: "committed",
      recoverable: false,
    });
  });

  test("items 为空但备份还在（文件已写、清单未提交）：仍然可见、可回退、可放弃", () => {
    for (const state of ["prepared", "uncertain", "preparing"] as const) {
      const view = officeChangesView(changes({ backup: "/b/book/backup.xlsx", startedAt: 1, state }));
      deepStrictEqual(view, {
        visible: true,
        count: 0,
        canRevert: true,
        canDiscard: true,
        state,
        recoverable: true,
      });
    }
  });

  test("有清单但没有备份（备份失败 / 配额满）：可见但回退与放弃都不可用", () => {
    const view = officeChangesView(changes({ items: [item], startedAt: 1, state: "committed" }));
    deepStrictEqual(view, {
      visible: true,
      count: 1,
      canRevert: false,
      canDiscard: false,
      state: "committed",
      recoverable: false,
    });
  });

  test("preparing 空壳（没有备份、没有改动）：可见，只能放弃，不能回退（P0-6）", () => {
    const view = officeChangesView(changes({ startedAt: 1, state: "preparing" }));
    deepStrictEqual(view, {
      visible: true,
      count: 0,
      canRevert: false,
      canDiscard: true,
      state: "preparing",
      recoverable: false,
    });
    // 面板只在 canRevert 时渲染回退按钮：空壳上没有回退，只有放弃
    equal(officeChangesEmptyShell(view), true);
  });

  test("空壳判定不误伤：正常批次 / 可恢复批次 / 没有批次都不算空壳", () => {
    equal(officeChangesEmptyShell(officeChangesView(null)), false);
    equal(officeChangesEmptyShell(officeChangesView(changes())), false);
    equal(
      officeChangesEmptyShell(
        officeChangesView(changes({ items: [item], backup: "/b/book/backup.xlsx", startedAt: 1, state: "committed" })),
      ),
      false,
    );
    equal(
      officeChangesEmptyShell(officeChangesView(changes({ backup: "/b/book/backup.xlsx", startedAt: 1, state: "prepared" }))),
      false,
    );
    equal(
      officeChangesEmptyShell(officeChangesView(changes({ items: [item], startedAt: 1, state: "committed" }))),
      false,
    );
  });
});
