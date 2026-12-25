/**
 * 划选浮条上摆哪几个键、哪几个变灰、底下说哪几句为什么（QuoteToolbar 照这张单子画）。
 * 顺序到处一样：复制 / 引用 / 摘抄 / 评论；用不了的键照样在，变灰。
 */
export type SelectionKeyName = "copy" | "quote" | "excerpt" | "comment";

export interface SelectionKey {
  name: SelectionKeyName;
  /** null = 能用 */
  why: string | null;
}

/** 一个键的情况：缺席 = 这里不出这个键；why 为 null = 能用 */
export interface SelectionKeyInput {
  why: string | null;
}

export function selectionKeys(input: {
  quote?: SelectionKeyInput;
  excerpt?: SelectionKeyInput;
  comment?: SelectionKeyInput;
}): { keys: SelectionKey[]; reasons: string[] } {
  const keys: SelectionKey[] = [{ name: "copy", why: null }];
  for (const name of ["quote", "excerpt", "comment"] as const) {
    const key = input[name];
    if (key !== undefined) keys.push({ name, why: key.why });
  }
  const reasons = keys.flatMap((key) => (key.why === null ? [] : [key.why])).filter((why, index, all) => all.indexOf(why) === index);
  return { keys, reasons };
}
