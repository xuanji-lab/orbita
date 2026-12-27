/**
 * 新建共享工作区那一行自己说的话（名字不合格、登记失败）只管这一行：名字一改、这一行一放弃，那句话就收掉。
 * warned = 侧栏顶上那一句是这一行说的
 */
interface NamingRow {
  busy: string | null;
  warned?: boolean;
}

/** 名字框里的字变了 */
export function namingEdited<T extends NamingRow>(row: T | null): { next: T | null; clearNote: boolean } {
  if (row === null || row.warned !== true) return { next: row, clearNote: false };
  return { next: { ...row, warned: false }, clearNote: true };
}

/** Esc 放弃：交出去之后放弃不了 */
export function namingCancelled<T extends NamingRow>(row: T | null): { next: T | null; clearNote: boolean } {
  if (row === null) return { next: null, clearNote: false };
  if (row.busy !== null) return { next: row, clearNote: false };
  return { next: null, clearNote: row.warned === true };
}
