/** 按用户看到的字取第一个（emoji 序列、带声调的字母不拆开）；名字已过 personNameProblem 校验，万一是空的给「?」 */
export function avatarInitial(name: string): string {
  const trimmed = name.trim();
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(trimmed)[Symbol.iterator]();
  const first = segments.next();
  if (first.done === true) return "?";
  return first.value.segment.toLocaleUpperCase();
}
