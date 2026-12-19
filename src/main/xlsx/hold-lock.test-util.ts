/**
 * 测试用：用 PowerShell 以 `FileShare.None` 占住一个文件（Windows 专属语义）。
 *
 * 为什么不用 `fs.open`：Node 在 Windows 上以 `FILE_SHARE_READ|WRITE|DELETE` 打开，
 * 根本挡不住别的进程；要制造真正的独占锁（readFile 阶段就 EBUSY）只能用
 * .NET 的 FileShare.None。非 Windows 平台调用方自己 skip。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

let counter = 0;

/**
 * 打开 `path` 并保持独占锁，直到调用返回的 release（或进程退出）。
 * `dir` 是放 PowerShell 脚本与 ready 标记的目录（测试自己的临时目录）。
 */
export async function holdExclusive(path: string, dir: string): Promise<() => void> {
  counter += 1;
  const script = join(dir, `hold-${counter}.ps1`);
  const marker = join(dir, `hold-${counter}.ready`);
  const quoted = path.replace(/'/g, "''");
  const markerQuoted = marker.replace(/'/g, "''");
  await writeFile(
    script,
    [
      `$fs = [System.IO.File]::Open('${quoted}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)`,
      `Set-Content -Path '${markerQuoted}' -Value 'ready'`,
      "Start-Sleep -Seconds 30",
      "$fs.Close()",
    ].join("\n"),
  );

  const child: ChildProcess = spawn(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
    { stdio: "ignore", windowsHide: true },
  );

  const deadline = Date.now() + 10_000;
  for (;;) {
    const ready = await readFile(marker, "utf8").catch(() => "");
    if (ready.includes("ready")) break;
    if (Date.now() > deadline) {
      child.kill();
      throw new Error("holdExclusive: PowerShell did not take the lock in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return () => {
    child.kill();
  };
}

/** 等文件不再被占（release 之后句柄关闭有一点延迟），最多等 `timeoutMs` */
export async function waitReadable(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await readFile(path);
      return;
    } catch (cause) {
      if (Date.now() > deadline) throw cause;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
