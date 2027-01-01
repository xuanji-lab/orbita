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
import { constants as fsConstants, createReadStream, type ReadStream, type Stats } from "node:fs";
import { lstat, open, opendir, type FileHandle } from "node:fs/promises";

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

/** 悬空软链的码：不是系统报的，是 Orbita 自己认出来的（软链在、它指向的不在）；isUnreadable 认得它 */
export const DANGLING_LINK = "EDANGLING";

/**
 * 读的时候报 ENOENT，再看一眼这个位置本身（lstat，不跟软链）：什么都没有才是「没有」，回 true；
 * 位置上有东西（悬空软链）是「在、却读不出来」，抛 DANGLING_LINK。别的错原样抛
 */
export async function nothingAt(path: string, error: unknown): Promise<boolean> {
  if (!isNotFound(error)) throw error;
  try {
    await lstat(path);
  } catch (missing) {
    if (isNotFound(missing)) return true;
    throw missing;
  }
  throw Object.assign(new Error(`${path} is a link to something that is not there`), { code: DANGLING_LINK, syscall: "open", path });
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

/**
 * 该是普通文件的地方是目录或别的东西：同读不出来（isUnreadable 认得），抛。不拿它的 size：Windows 上目录打得开、size 是 0，
 * 当成空文件就会拿「空」去盖掉别处那份好的
 */
export function assertRegularFile(info: Pick<Stats, "isFile" | "isDirectory">, path: string): void {
  if (info.isFile()) return;
  throw Object.assign(new Error(`${path} is not a regular file`), { code: info.isDirectory() ? "EISDIR" : "EINVAL", syscall: "stat", path });
}

/**
 * 会话日志此刻是 0 字节、而知道它有过 knownBytes 字节（那边副本记着的、摘要记着的）：本机只追加、导入更新至少写一个换行，
 * 不会把有内容的日志写成空的——是被别处截断或占位。同读不出来，不是「空」：不拿它去换掉、删掉别处记着的东西
 */
export function isEmptiedLog(size: number, knownBytes: number): boolean {
  return size === 0 && knownBytes > 0;
}

declare const regular: unique symbol;

/** 确认过是普通文件的句柄与那一刻的大小：只有 openRegularFile 给得出 */
export interface RegularFile {
  readonly handle: FileHandle;
  readonly size: number;
  readonly [regular]: true;
}

/**
 * 只读、不等：该是普通文件的位置上是 FIFO 时，不带 O_NONBLOCK 的打开要一直等到有人来写，占着一个 libuv 文件线程。
 * 普通文件的读不受它影响。Windows 没有这个常量（盘上也没有 FIFO），就是普通的只读
 */
const READ_WITHOUT_WAITING = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);

/**
 * 打开一份本地记录来读：只认普通文件（同一个句柄 fstat），别的关掉句柄、照 assertRegularFile 抛；打不开的错原样抛。
 * 打开不等（READ_WITHOUT_WAITING）：是 FIFO 也立刻回来，由 fstat 认出不是普通文件
 */
export async function openRegularFile(path: string): Promise<RegularFile> {
  const handle = await open(path, READ_WITHOUT_WAITING);
  try {
    const info = await handle.stat();
    assertRegularFile(info, path);
    return { handle, size: info.size } as RegularFile;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** 整份读一份本地文件：只经 openRegularFile */
export async function readRegularFile(path: string): Promise<Buffer> {
  const { handle } = await openRegularFile(path);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

interface StreamRange {
  start?: number;
  end?: number;
  highWaterMark?: number;
  encoding?: BufferEncoding;
}

/** 从已确认是普通文件的句柄流式读（读完或销毁时关句柄；流建不起来就在这里关上）；path 只用于报错 */
export async function streamOf(path: string, file: RegularFile, range: StreamRange = {}): Promise<ReadStream> {
  try {
    return createReadStream(path, { ...range, fd: file.handle });
  } catch (error) {
    await file.handle.close();
    throw error;
  }
}

/** 流式读一份本地文件：只经 openRegularFile */
export async function streamRegularFile(path: string, range: StreamRange = {}): Promise<ReadStream> {
  return streamOf(path, await openRegularFile(path), range);
}
