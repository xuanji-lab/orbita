/**
 * 人的方头像上写哪个字（2026-12-24）：名字的第一个字（按用户看到的字算——emoji 序列、带声调的字母不拆开），拉丁字母大写。
 * 名字是本人起的、已经过 personNameProblem 校验（不会只有空白）；万一是空的给一个中性的「?」
 */
export function avatarInitial(name: string): string {
  const trimmed = name.trim();
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(trimmed)[Symbol.iterator]();
  const first = segments.next();
  if (first.done === true) return "?";
  return first.value.segment.toLocaleUpperCase();
}
