/**
 * 改动面板的可见性与按钮开关（纯函数，不读 React）。
 *
 * 为什么单独一个模块：面板有三种「有东西可说」的情况——正常的已提交改动（items 非空），
 * 编辑中断留下的可恢复批次（items 为空、backup 还在，P0-6），以及崩在准备阶段的
 * **空壳**（没有备份也没有 items：没有可回退的，但那个半成品目录得能给用户清掉）。
 * 把判断收在这里，组件只照结果渲染，`node --test` 也能直接钉住。
 */
import type { OfficeBatchState, OfficeChanges } from "../../../../shared/office.ts";

export interface OfficeChangesView {
  /** 面板是否出现 */
  visible: boolean;
  count: number;
  /** 备份在、可以回退 */
  canRevert: boolean;
  /** 中断批次（prepared / uncertain / preparing）允许显式放弃；含没有备份的空壳 */
  canDiscard: boolean;
  state: OfficeBatchState | null;
  /** items 为空但有备份：显示「上次编辑中断，可以回退」那一行 */
  recoverable: boolean;
}

export function officeChangesView(changes: OfficeChanges | null): OfficeChangesView {
  const state = changes?.state ?? null;
  const count = changes?.items.length ?? 0;
  const canRevert = changes !== null && changes.backup !== null;
  // 崩在准备阶段的空壳：有目录 / 清单，没有备份也没有改动
  const shell = changes !== null && count === 0 && changes.backup === null && state === "preparing";
  return {
    visible: changes !== null && (count > 0 || changes.backup !== null || shell),
    count,
    canRevert,
    // 空壳没有东西可回退，但用户可以（也只能）把它放弃掉
    canDiscard: state !== null && state !== "committed" && (canRevert || count === 0),
    state,
    recoverable: canRevert && count === 0,
  };
}

/**
 * 只有一条 preparing 空壳：没有备份、没有改动。面板只给「放弃」，不给「回退」
 * （回退按钮只在 `canRevert` 时渲染）。
 */
export function officeChangesEmptyShell(view: OfficeChangesView): boolean {
  return view.visible && view.count === 0 && !view.canRevert;
}
