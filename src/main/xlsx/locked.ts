/**
 * 「文件被别的程序占着」这一族错误的判定（Windows 上是 EBUSY / EPERM / EACCES）。
 *
 * 为什么单独一层：独占锁（FileShare.None）在**读**的时候就失败，而不只是最后的 rename；
 * `edit.ts` 与 `guard.ts` 两条写路径都要在 stat / readFile / 原子写三步上做同一套映射，
 * 否则一条路径把 file-locked 结构化、另一条把 errno 原样抛出去。
 *
 * `detail` 不携带 errno 原文：界面按 kind 说人话，技术细节留给日志。
 */

/** Windows / 网络盘上「文件被占用 / 拒绝访问」的三个 errno */
export const LOCKED_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

/** 结构化 file-locked 的 detail（英文事实，句子由 renderer / 工具层拼） */
export const LOCKED_DETAIL =
  "The file is open in another program; nothing was written and the original is unchanged";

/** 异常上的 errno（`EBUSY` / `EPERM` / `EACCES` …）；没有就空串 */
export function errorCodeOf(cause: unknown): string {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return "";
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}

/** 这次失败是不是「文件被占着」（独占锁在读 / 写 / rename 任一步都可能触发） */
export function isLockedError(cause: unknown): boolean {
  return LOCKED_CODES.has(errorCodeOf(cause));
}
