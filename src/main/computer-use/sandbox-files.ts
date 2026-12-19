/**
 * 沙箱产物的宿主侧清单与安全打开（P0-1）。
 *
 * 沙箱里的浏览器下载落进 `<userData>/computer-use/out/downloads/<标签>/`，高风险 / 超限 /
 * MOTW 失败的文件被移到同标签下的 `quarantine/`（download-quarantine.ts）。设置页要让用户
 * **看得见这些文件、并能安全打开**——但路径是磁盘上的外部输入，渲染进程不能直接拿一个路径
 * 去 `shell.openPath`：
 *
 *   1. 打开前把请求路径 realpath 一次，真实路径必须落在 downloads 根内（symlink / junction
 *      指向根外当场拒）；
 *   2. 只接受普通文件（目录 / 设备 / 不存在一律拒）；
 *   3. 清单本身只枚举两层：`downloads/<标签>/*` 与 `downloads/<标签>/quarantine/*`；
 *      更深的目录不递归（沙箱产物不会长在那里，递归只会把用户别的东西列出来）。
 *
 * 纯 node 模块 + 可注入的 open / realpath：单测在临时目录里跑，不需要 Electron。
 */
import { lstat, readdir, realpath as fsRealpath } from "node:fs/promises";
import { join } from "node:path";
import {
  COMPUTER_USE_DOWNLOADS_DIR,
  COMPUTER_USE_QUARANTINE_DIR,
  type ComputerUseOpenFileResult,
  type ComputerUseSandboxFile,
  type ComputerUseSandboxFilesResult,
} from "../../shared/computer-use-ops.ts";
import { isInside } from "../path-boundary.ts";

export interface SandboxFilesDeps {
  /** `<userData>/computer-use/out` */
  outDir: string;
  platform?: NodeJS.Platform;
  openPath?: (path: string) => Promise<string>;
  realpath?: (path: string) => Promise<string>;
}

/** downloads 根：所有可列 / 可打开的东西都在它下面 */
export function sandboxDownloadsRoot(outDir: string): string {
  return join(outDir, COMPUTER_USE_DOWNLOADS_DIR);
}

/**
 * 列出沙箱产物。按修改时间倒序（最新的下载最可能在找）。
 * 读不出来的目录跳过（一个标签被删了不该让整张清单失败）。
 */
export async function listSandboxFiles(deps: SandboxFilesDeps): Promise<ComputerUseSandboxFilesResult> {
  if ((deps.platform ?? process.platform) !== "win32") return { ok: false, code: "not-windows" };
  const root = sandboxDownloadsRoot(deps.outDir);
  const files: ComputerUseSandboxFile[] = [];
  let labels: string[];
  try {
    labels = await readdir(root);
  } catch {
    // 还没下载过：空清单不是错误（目录是启动沙箱时才建的）
    return { ok: true, files: [] };
  }
  for (const label of labels) {
    const labelDir = join(root, label);
    const labelInfo = await lstat(labelDir).catch(() => null);
    if (labelInfo === null || !labelInfo.isDirectory()) continue;
    const entries = await readdir(labelDir).catch(() => [] as string[]);
    for (const name of entries) {
      const path = join(labelDir, name);
      if (name.toLowerCase() === COMPUTER_USE_QUARANTINE_DIR) continue;
      const info = await lstat(path).catch(() => null);
      if (info === null || !info.isFile()) continue;
      files.push({
        name,
        path,
        size: info.size,
        modifiedAt: info.mtimeMs,
        kind: "downloads",
        label,
      });
    }
    const quarantineDir = join(labelDir, COMPUTER_USE_QUARANTINE_DIR);
    const quarantineInfo = await lstat(quarantineDir).catch(() => null);
    if (quarantineInfo === null || !quarantineInfo.isDirectory()) continue;
    const quarantined = await readdir(quarantineDir).catch(() => [] as string[]);
    for (const name of quarantined) {
      const path = join(quarantineDir, name);
      const info = await lstat(path).catch(() => null);
      if (info === null || !info.isFile()) continue;
      files.push({
        name,
        path,
        size: info.size,
        modifiedAt: info.mtimeMs,
        kind: "quarantine",
        label,
      });
    }
  }
  files.sort((left, right) => right.modifiedAt - left.modifiedAt);
  return { ok: true, files };
}

/**
 * 安全打开一个沙箱产物。
 *
 * 边界判据与「读盘入口」同一套（path-boundary.ts）：先词法判一次（快速拒掉明显越界），
 * 再 realpath 两侧判一次（堵住 symlink 跳板）。打不开 / 不存在 / 是目录都不抛，回原因码。
 */
export async function openSandboxFile(
  deps: SandboxFilesDeps,
  requested: string,
): Promise<ComputerUseOpenFileResult> {
  const root = sandboxDownloadsRoot(deps.outDir);
  const lexical = isInside(root, requested);
  if (!lexical) return { ok: false, code: "outside" };
  const realpath = deps.realpath ?? fsRealpath;
  let real: string;
  try {
    real = await realpath(requested);
  } catch {
    // 不存在 / 读不了：missing（不能与「解析后越界」混成同一个原因）
    return { ok: false, code: "missing" };
  }
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { ok: false, code: "missing" };
  }
  // 词法检查只看字符串，junction / symlink 解析到根外必须在这里按真实路径拒掉
  if (!isInside(realRoot, real)) return { ok: false, code: "outside" };
  const info = await lstat(real).catch(() => null);
  if (info === null) return { ok: false, code: "missing" };
  if (!info.isFile()) return { ok: false, code: "outside" };
  const open = deps.openPath;
  if (open === undefined) return { ok: false, code: "open-failed" };
  try {
    const message = await open(real);
    if (typeof message === "string" && message !== "") return { ok: false, code: "open-failed" };
    return { ok: true };
  } catch {
    return { ok: false, code: "open-failed" };
  }
}

/** 诊断包里用的「有多少产物」计数（不读内容） */
export async function countSandboxFiles(deps: SandboxFilesDeps): Promise<{ downloads: number; quarantine: number }> {
  const result = await listSandboxFiles(deps);
  if (!result.ok) return { downloads: 0, quarantine: 0 };
  return {
    downloads: result.files.filter((file) => file.kind === "downloads").length,
    quarantine: result.files.filter((file) => file.kind === "quarantine").length,
  };
}
