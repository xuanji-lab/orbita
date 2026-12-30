/**
 * 助手回的、要原样显示的路径名单（~/ 打头：~/.orbita-shared/…、~/.claude/…、~/.ssh/…）。认不出的项丢掉；
 * 不是数组、或一项都认不出：null（= 没什么要说的）
 */
const SHOWN_PATH = /^~\/[^\u0000-\u001f\u007f]{1,300}$/;
const MAX_SHOWN_PATHS = 50;

export function parseShownPaths(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out = [...new Set(raw.filter((item): item is string => typeof item === "string" && SHOWN_PATH.test(item) && !item.split("/").includes("..")))].slice(0, MAX_SHOWN_PATHS);
  return out.length === 0 ? null : out;
}
