/**
 * 一个对话槽的首页输入框（不属于任何会话的那一份草稿与引用）：按一个改写函数算出它要变成的样子。
 * 首页的草稿在发出第一句时被清空，所以发过之后再来，拿到的是空的一份，等于另开一段新的
 */
import type { TextQuote } from "../../../../shared/quote.ts";

export interface HomeComposer {
  draft: string;
  quotes: readonly TextQuote[];
}

export function homeKeyOf(slot: string): string {
  return `home:${slot}`;
}

export function nextHomeComposer(
  slot: string,
  drafts: ReadonlyMap<string, { text: string }>,
  quotes: ReadonlyMap<string, readonly TextQuote[]>,
  update: (current: HomeComposer) => HomeComposer,
): HomeComposer & { key: string } {
  const key = homeKeyOf(slot);
  const next = update({ draft: drafts.get(key)?.text ?? "", quotes: quotes.get(key) ?? [] });
  return { key, draft: next.draft, quotes: next.quotes };
}
