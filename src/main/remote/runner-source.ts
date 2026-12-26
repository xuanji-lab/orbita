/**
 * 本机这边的执行器从哪来：打包后随包带（resources/runner/<系统>-<处理器>/），开发时按需调 scripts/build-runner.mjs
 * 现做、留在应用数据目录下（输入没变就不重做）。两处都是同一份清单 + 压缩包。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRunnerBuild, runnerFileName, runnerTargetKey, RUNNER_VERSION, type RunnerTarget } from "../../shared/remote-agent.ts";
import type { RunnerPackage, RunnerSource } from "./runner-install.ts";

async function packageIn(dir: string): Promise<RunnerPackage | null> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  } catch {
    return null;
  }
  if (!isRunnerBuild(manifest) || manifest.version !== RUNNER_VERSION) return null;
  const build = manifest;
  const gzPath = join(dir, `${runnerFileName(build)}.gz`);
  if (!existsSync(gzPath)) return null;
  return {
    build,
    readGz: async (offset, length) => {
      const handle = await open(gzPath, "r");
      try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
}

export function bundledRunnerSource(resourcesPath: string): RunnerSource {
  return (target) => packageIn(join(resourcesPath, "runner", runnerTargetKey(target)));
}

function bunPath(): string {
  const local = join(homedir(), ".bun", "bin", "bun");
  return existsSync(local) ? local : "bun";
}

function build(appRoot: string, outDir: string, target: RunnerTarget): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      bunPath(),
      [join(appRoot, "scripts", "build-runner.mjs"), "--target", runnerTargetKey(target), "--out", outDir],
      { cwd: appRoot, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error === null) resolve();
        else reject(new Error(stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300) || error.message));
      },
    );
  });
}

export function devRunnerSource(appRoot: string, outDir: string): RunnerSource {
  const building = new Map<string, Promise<RunnerPackage | null>>();
  return (target) => {
    const key = runnerTargetKey(target);
    const running = building.get(key);
    if (running !== undefined) return running;
    const next = build(appRoot, outDir, target)
      .then(() => packageIn(join(outDir, key)))
      .finally(() => building.delete(key));
    building.set(key, next);
    return next;
  };
}
