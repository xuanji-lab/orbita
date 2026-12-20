/**
 * OfficeCLI 保存时的同目录暂存文件清理。
 *
 * **实测（1.0.158，Windows）**：`batch` 落盘时先在工作簿同目录写一份
 * `.<stem>.batch-<32 位十六进制>.<ext>`（例：`book.xlsx` → `.book.batch-9a82…48.xlsx`），
 * 成功后 rename 覆盖目标；进程被 `taskkill /T /F` 强杀时这份暂存就留在原地——每取消 /
 * 超时一次就多一个，时间久了目录里全是隐藏垃圾。见本次验收的真实复现：
 * abort@250ms 后目录里剩 `.book.batch-<hex>.xlsx`。
 *
 * **只删自己的**：运行前给目录拍快照，运行后只删「这时新出现 + 名字精确匹配本文件的
 * batch-uuid 形态 + 是普通文件」的条目。别的东西一律不碰——用户自己的隐藏文件、
 * 上一次残留（不在本次快照差集里就留着，避免误删别人正在写的东西）、目录一概不动。
 * 同一文件的两次编辑本来就在 OfficeService 里按文件排队，不会互相看到对方的暂存。
 */
import { readdir, unlink } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

/** 把一段文本转成字面量正则片段 */
function literal(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 这个文件的 OfficeCLI 暂存名：`.<stem>.batch-<uuid>.<ext>`。
 * uuid 实测是 32 位小写十六进制、不带连字符；带连字符的 36 位形式也认（不同版本可能改）。
 * 大小写不敏感：Windows 文件系统本来就不区分。
 */
export function officeBatchTempMatcher(file: string): RegExp {
  const ext = extname(file);
  const stem = basename(file, ext);
  const escapedExt = literal(ext.slice(1));
  const uuid = "[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  return new RegExp(`^\\.${literal(stem)}\\.batch-(?:${uuid})\\.${escapedExt}$`, "i");
}

/** 这个名字是不是本文件的 batch 暂存（纯函数，便于钉住误删边界） */
export function isOfficeBatchTemp(file: string, name: string): boolean {
  return officeBatchTempMatcher(file).test(name);
}

/** 运行前快照：本文件此刻已有的 batch 暂存（文件名集合）。目录不存在 = 空集。 */
export async function snapshotOfficeBatchTemps(file: string): Promise<Set<string>> {
  const dir = dirname(file);
  const matcher = officeBatchTempMatcher(file);
  const names = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out = new Set<string>();
  for (const entry of names) {
    if (!entry.isFile() || !matcher.test(entry.name)) continue;
    out.add(entry.name);
  }
  return out;
}

/**
 * 运行后清理：只删这次新出现的、名字精确匹配的普通文件。返回实际删掉的文件名。
 * 删除失败（被占用 / 权限）不抛：它不能让一次已经成功的编辑变成失败。
 */
export async function sweepOfficeBatchTemps(file: string, before: ReadonlySet<string>): Promise<string[]> {
  const dir = dirname(file);
  const matcher = officeBatchTempMatcher(file);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !matcher.test(entry.name) || before.has(entry.name)) continue;
    await unlink(join(dir, entry.name)).catch(() => undefined);
    removed.push(entry.name);
  }
  return removed;
}
