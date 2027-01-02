/**
 * 原子写 —— 临时文件 + rename。
 *
 * AGENTS.md：「配置与会话元数据走原子写（临时文件 + rename），禁裸 `writeFileSync`」。
 * 理由是 rename 在同一文件系统内是原子的：进程在写到一半时被杀，磁盘上要么是旧的完整文件、
 * 要么是新的完整文件，**不会是半截 JSON**。半截 JSON 会让下次启动读不出配置。
 *
 * 抽到这里是因为已经有三个消费者（provider 除外的 settings / workspace / session）；
 * 在此之前它是三份逐字相同的代码。
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Windows 上杀软 / 搜索索引器可能瞬时锁住刚创建的临时文件或目标文件，rename 撞上就是
 * EPERM / EACCES / EBUSY（2026-08-31 真实咬过一次：meta.json 落盘失败）。这种锁通常
 * 几十毫秒内自己放开；一直有人读着（NTFS 上读的人不让换）时要等得久一些，一共约 1.6 秒。
 * 重试耗尽就照原样抛、原件不动、临时文件删掉，由调用方接。
 */
export const RETRY_DELAYS_MS: readonly number[] = [25, 50, 100, 200, 400, 800];

function isTransientLock(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY";
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 把 `value` 序列化成带尾换行的格式化 JSON，原子落到 `filePath`。 */
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * `mode`：覆盖已有文件时传它的权限位——rename 换掉的是整个 inode，不带它新文件会按 umask 落成 644，
 * 原来 600 / 755 的权限就悄悄丢了。临时文件上先 chmod 再 rename，没有「新文件短暂是 644」的窗口。
 */
export async function writeTextAtomic(filePath: string, text: string, options?: { mode?: number; durable?: boolean }): Promise<void> {
  await writeAtomic(filePath, text, options?.mode, options?.durable === true);
}

/** 二进制版（附图原图）：同一套临时文件 + rename——半张图比没有图更难排查 */
export async function writeBytesAtomic(filePath: string, bytes: Uint8Array): Promise<void> {
  await writeAtomic(filePath, bytes);
}

/** durable：换上去之前先落到盘上（fsync），断电也不会换成一份空的 */
async function writeAtomic(filePath: string, data: string | Uint8Array, mode?: number, durable = false): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    // 随机后缀：同一目标被并发写时两个临时文件不会互相踩
    const tempPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const handle = await open(tempPath, "wx", mode ?? 0o666);
      try {
        await (typeof data === "string" ? handle.writeFile(data, "utf8") : handle.writeFile(data));
        if (durable) await handle.sync();
      } finally {
        await handle.close();
      }
      if (mode !== undefined) await chmod(tempPath, mode);
      await rename(tempPath, filePath);
      return;
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientLock(error)) throw error;
      await sleep(delay);
    }
  }
}
