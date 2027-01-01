/**
 * 交给终端的命令里放不进一行的那个参数，写进 Orbita 自己数据目录下的一个文件：终端里那一行读它、读完就删。
 * 目录 0700、文件 0600，名字是随机的；目录那里不是一个真的目录（悬空的链接、别的东西）就不写，不出命令。
 * 用剩下的（人没按回车、终端先关了）在启动时清掉。
 */
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { TERMINAL_STAGE_LIMIT } from "../../shared/terminal.ts";

const STAGED_NAME = /^[0-9a-f]{32}$/;

async function ownDirectory(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const found = await lstat(dir);
    if (!found.isDirectory()) return false;
    await chmod(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

export async function stageTerminalText(dir: string, text: unknown): Promise<string | null> {
  if (typeof text !== "string" || text === "" || text.length > TERMINAL_STAGE_LIMIT) return null;
  if (!(await ownDirectory(dir))) return null;
  const path = join(dir, randomBytes(16).toString("hex"));
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch {
    return null;
  }
  try {
    await handle.writeFile(text, "utf8");
    await handle.close();
    return path;
  } catch {
    await handle.close().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
    return null;
  }
}

/** 启动时清掉上一次用剩下的：只动这个目录里 Orbita 起的名字 */
export async function sweepStagedTerminalText(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  await Promise.all(names.filter((name) => STAGED_NAME.test(name)).map((name) => rm(join(dir, name), { force: true }).catch(() => undefined)));
}
