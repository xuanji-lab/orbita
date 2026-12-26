/**
 * 失焦与卸载都会提交草稿：失焦刚提交、设置还没回来时卸载，不该把同一段文字再写一次。
 * lastCommitted 在设置值从外面变了时由调用方清掉。
 */
export function draftToCommit(draft: string, stored: string, lastCommitted: string | null): string | null {
  if (draft === stored || draft === lastCommitted) return null;
  return draft;
}
