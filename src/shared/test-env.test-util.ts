/**
 * 测试按这台机器真能做什么来跳过，而不是按平台猜：建不了软链、没有某个命令时给 `{ skip }` 一个原因。
 * 只给测试用（文件名里的 `.test-util`），不进任何打包入口。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function probeSymlinks(): string | false {
  const dir = mkdtempSync(join(tmpdir(), "orbita-link-probe-"));
  try {
    writeFileSync(join(dir, "target"), "");
    symlinkSync(join(dir, "target"), join(dir, "link"), "file");
    return false;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
    return `这台机器建不了软链（${code}；Windows 没开开发者模式时就是 EPERM）`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 建不了文件 / 目录软链时的跳过原因；目录链接改用 junction 的测试不需要它 */
export const NO_SYMLINKS: string | false = probeSymlinks();

/** 这台机器上找不到 name 这个命令时的跳过原因 */
export function missingTool(name: string): string | false {
  const probe = spawnSync(name, ["--version"], { stdio: "ignore", timeout: 10_000 });
  return probe.error === undefined ? false : `这台机器上没有 ${name}`;
}
