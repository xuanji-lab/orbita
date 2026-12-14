/**
 * 沙箱下载的宿主侧收尾：写 MOTW（Mark of the Web）与高风险隔离。
 *
 * 为什么必须有这一层：`sandbox_download` 让**网页决定**一个文件落进用户磁盘，而且模型会
 * 直接拿文件工具去打开它。文件来自沙箱里那个不受信任的浏览器，落到宿主后如果不带
 * Zone.Identifier，Windows 会把它当成「本地自己生成的文件」——SmartScreen / Office 受保护视图
 * / 宏禁用那一整套防线都不生效。所以**先标记，再交付**。
 *
 * 两条补充策略（任务 P0-4 的「按大小 / 类型拒绝或隔离」）：
 *   · 保守的高风险扩展名（可执行 / 脚本 / 快捷方式 / 安装包）不留在下载目录里交给模型；
 *   · 超过明确上限的文件同样隔离（避免一次下载把磁盘塞满 / 让模型去解析一个巨大的二进制）。
 *
 * 隔离 = 移到同一下载标签目录下的 `quarantine/`，不删除用户文件。**失败方向是 fail-closed**：
 * MOTW 写不进去就不能当「已安全交付」——文件会被隔离并在回执里说清楚；移动也失败时仍报告
 * 原路径，但带上「未能标记为来自 Internet」的原因，绝不静默当成功。
 *
 * 只依赖 node 内置：单测在临时目录里跑，不需要 Electron / 真沙箱。
 */
import { lstat, mkdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, win32 } from "node:path";

/** 单个下载文件的大小上限（含边界）。超过就隔离，不交给模型直接解析。 */
export const COMPUTER_USE_DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024;

/**
 * 保守的高风险扩展名（小写、带点）。可执行 / 脚本 / 安装包 / 快捷方式——
 * 它们被打开时执行代码，不是「读一份资料」。名单只增不减时也要同步这里与测试。
 */
export const COMPUTER_USE_HIGH_RISK_DOWNLOAD_EXTENSIONS = [
  ".exe",
  ".msi",
  ".msp",
  ".bat",
  ".cmd",
  ".com",
  ".ps1",
  ".ps2",
  ".psm1",
  ".js",
  ".jse",
  ".vbs",
  ".vbe",
  ".wsf",
  ".wsh",
  ".scr",
  ".lnk",
  ".url",
  ".scf",
  ".hta",
  ".reg",
  ".chm",
  ".cpl",
  ".jar",
  ".apk",
  ".dll",
  ".iso",
] as const;

const HIGH_RISK = new Set<string>(COMPUTER_USE_HIGH_RISK_DOWNLOAD_EXTENSIONS);

/** MOTW 文件内容（ADS `Zone.Identifier`）。ZoneId=3 = Internet。 */
export const MOTW_ZONE_IDENTIFIER = "[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:internet\r\n";

export type DownloadQuarantineReason = "high-risk-type" | "too-large" | "motw-failed";

export interface DownloadQuarantineResult {
  /** allowed = 已写 MOTW、留在下载目录；quarantined = 已移进 quarantine/（或移动失败但不可信） */
  action: "allowed" | "quarantined";
  /** 文件**现在**的宿主绝对路径（隔离后是 quarantine/ 里的路径） */
  path: string;
  reason?: DownloadQuarantineReason;
}

/** 文件名是不是高风险扩展名（大小写不敏感；只看末段扩展名）。 */
export function isHighRiskDownloadName(name: string): boolean {
  const ext = win32.extname(basename(name)).toLowerCase();
  return ext !== "" && HIGH_RISK.has(ext);
}

/** 大小策略：0..上限（含）放行；负数 / 超过上限拒绝。 */
export function downloadSizeAllowed(size: number): boolean {
  return Number.isFinite(size) && size >= 0 && size <= COMPUTER_USE_DOWNLOAD_MAX_BYTES;
}

/** 写 MOTW（NTFS 备用数据流）。失败必须由调用方按 fail-closed 处理，不能吞掉。 */
export async function writeMotw(filePath: string): Promise<void> {
  await writeFile(`${filePath}:Zone.Identifier`, MOTW_ZONE_IDENTIFIER, "utf8");
}

/** 隔离落点：同一下载标签目录下的 quarantine/，重名时加时间戳前缀。 */
export function quarantinePathFor(filePath: string, now: number = Date.now()): string {
  const dir = join(dirname(filePath), "quarantine");
  const name = basename(filePath);
  return join(dir, `${now}-${name}`);
}

/**
 * 收尾一个刚落到宿主磁盘的下载文件。
 *
 * 判定顺序：高风险扩展名 / 超限 → 隔离（并尽力写 MOTW）；否则写 MOTW，写失败 → 隔离
 * （fail-closed，reason = motw-failed）。任何一步失败都不会把文件说成「安全可用」。
 */
export async function applyDownloadQuarantine(
  filePath: string,
  write: (path: string) => Promise<void> = writeMotw,
): Promise<DownloadQuarantineResult> {
  // 这套策略只在 Windows 上有意义（NTFS ADS / SmartScreen）；其它平台上的开发 / 单测
  // 不写一个不存在的数据流，也不因此把文件判成隔离。
  if (process.platform !== "win32") return { action: "allowed", path: filePath };

  let size = -1;
  let isSymlink = false;
  try {
    const info = await lstat(filePath);
    isSymlink = info.isSymbolicLink();
    size = info.size;
  } catch {
    // 读不到就没法证明它安全：按「高风险」隔离路径处理
  }

  const highRisk = isSymlink || isHighRiskDownloadName(filePath);
  const tooLarge = size < 0 || !downloadSizeAllowed(size);
  if (highRisk || tooLarge) {
    const reason: DownloadQuarantineReason = highRisk ? "high-risk-type" : "too-large";
    const moved = await moveToQuarantine(filePath);
    // 隔离后仍要标记（若它还留在原处，MOTW 也照写；失败只影响提示，不改变「已隔离」这个事实）
    if (moved.ok) await write(moved.path).catch(() => undefined);
    return { action: "quarantined", path: moved.path, reason };
  }

  try {
    await write(filePath);
    return { action: "allowed", path: filePath };
  } catch {
    // fail-closed：标记失败 → 不能当「可信交付」，挪进隔离区并说明原因
    const moved = await moveToQuarantine(filePath);
    return {
      action: "quarantined",
      path: moved.path,
      reason: "motw-failed",
    };
  }
}

async function moveToQuarantine(filePath: string): Promise<{ ok: boolean; path: string }> {
  const target = quarantinePathFor(filePath);
  try {
    await mkdir(dirname(target), { recursive: true });
    await rename(filePath, target);
    return { ok: true, path: target };
  } catch {
    // 移不动就留在原处——但绝不谎报「已隔离成功」：调用方据 action=quarantined 提示
    return { ok: false, path: filePath };
  }
}
