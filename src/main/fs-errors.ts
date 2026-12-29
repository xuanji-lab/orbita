/**
 * 「这里本来就没有」和「我读不出来」是两件事。
 *
 * 读磁盘失败时最容易写的是 `catch { return [] }`——它把两件事压成同一句话。
 * 代价在用户那边：22 条会话好端端躺在盘上，只因为目录权限坏了，
 * 侧栏说的却是「还没有任务」。用户据此去翻备份、去重装，
 * 而重装可能真的把它们删掉——**软件读不到，不等于用户没有。**
 *
 * 所以 catch 里必须看一眼原因：只有「查无此物」才配返回空。
 */
import { opendir } from "node:fs/promises";

/** 取 Node 的 errno（ENOENT / EACCES / ...）。不是 errno 错误就返回 null。 */
export function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * 系统读写盘报的错（errno 码：ENOENT、EACCES、EISDIR、EBUSY、ESTALE……），不论是哪一个码。
 * Node 自己的 `ERR_*`、没有 code 的（TypeError 这类）是程序错，回 null：调用方照抛，不当成「读不出来」吞掉
 */
export function ioErrorCode(error: unknown): string | null {
  const code = errorCode(error);
  return code !== null && /^E[A-Z0-9]+$/.test(code) ? code : null;
}

/** 它在、却读不出来：系统报的错里除 ENOENT 之外的每一个。只认这一条，不列白名单 */
export function isUnreadable(error: unknown): boolean {
  const code = ioErrorCode(error);
  return code !== null && code !== "ENOENT";
}

/**
 * 查无此物——文件或目录不存在。**只认 ENOENT。**
 *
 * 特意不含 `ENOTDIR`（该是目录的地方成了文件）和 `EACCES`（没权限）：
 * 它们都说明磁盘上的东西不是我们以为的样子，属于「读不出来」，该让用户看见。
 */
export function isNotFound(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

/**
 * 这个目录在、是目录、读得了。「某样东西不在了」只在它所在的目录读得出来时才是证据：
 * 整个目录不见了（盘没挂上、配置目录挪了）或读不了时，里面的每一样都是不知道
 */
export async function isReadableDir(path: string): Promise<boolean> {
  try {
    const dir = await opendir(path);
    await dir.close();
    return true;
  } catch {
    return false;
  }
}
