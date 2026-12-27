/**
 * 本机这边的执行器从哪来：打包后随包带（resources/runner/<系统>-<处理器>/）；从源码跑时先用仓库里
 * `bun run build:runner` 做好的（build/runner/<系统>-<处理器>/，清单对得上当前版本与输入才用），
 * 没有才按需调 scripts/build-runner.mjs 现做、留在应用数据目录下（输入没变就不重做）。几处都是同一份清单 + 压缩包。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isRunnerBuild, RUNNER_TARGETS, runnerFileName, runnerTargetKey, RUNNER_VERSION, type RunnerSupply, type RunnerTarget } from "../../shared/remote-agent.ts";
import { RunnerBuildTimeout, type RunnerPackage, type RunnerSource } from "./runner-install.ts";

const BUILD_TIMEOUT_MS = 300_000;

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

/** 随包带了哪几份：清单与压缩包都在才算 */
export function bundledRunnerSupply(resourcesPath: string): RunnerSupply {
  const dir = join(resourcesPath, "runner");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    names = [];
  }
  const known = new Set(RUNNER_TARGETS.map(runnerTargetKey));
  return { kind: "bundled", targets: names.filter((name) => known.has(name) && existsSync(join(dir, name, "manifest.json"))).sort() };
}

/** 与 scripts/build-runner.mjs 的 inputsKey 同一个算法：版本 + 每个输入文件的路径、大小、修改时刻 */
async function inputsKeyOf(appRoot: string, inputs: readonly string[]): Promise<string> {
  const hash = createHash("sha256");
  hash.update(`${String(RUNNER_VERSION)}\n`);
  for (const path of [...inputs].sort()) {
    try {
      const info = await stat(resolve(appRoot, path));
      hash.update(`${path}\t${String(info.size)}\t${String(info.mtimeMs)}\n`);
    } catch {
      hash.update(`${path}\tmissing\n`);
    }
  }
  return hash.digest("hex");
}

/** 仓库里做好的那份：清单的版本、输入都对得上当前源码才用（改过执行器的源码就不用旧的） */
export async function prebuiltRunner(appRoot: string, target: RunnerTarget): Promise<RunnerPackage | null> {
  const dir = join(appRoot, "build", "runner", runnerTargetKey(target));
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  } catch {
    return null;
  }
  if (typeof manifest !== "object" || manifest === null) return null;
  const inputs: unknown = Reflect.get(manifest, "inputs");
  const key: unknown = Reflect.get(manifest, "inputsKey");
  if (!Array.isArray(inputs) || !inputs.every((input): input is string => typeof input === "string") || typeof key !== "string") return null;
  if ((await inputsKeyOf(appRoot, inputs)) !== key) return null;
  return packageIn(dir);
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
      { cwd: appRoot, timeout: BUILD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error === null) resolve();
        else if (error.killed === true) reject(new RunnerBuildTimeout(BUILD_TIMEOUT_MS / 1000));
        else reject(new Error(stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300) || error.message));
      },
    );
  });
}

export function devRunnerSource(appRoot: string, outDir: string, make: (target: RunnerTarget) => Promise<void> = (target) => build(appRoot, outDir, target)): RunnerSource {
  const building = new Map<string, Promise<RunnerPackage | null>>();
  return (target) => {
    const key = runnerTargetKey(target);
    const running = building.get(key);
    if (running !== undefined) return running;
    const next = prebuiltRunner(appRoot, target)
      .then(async (ready) => {
        if (ready !== null) return ready;
        await make(target);
        return packageIn(join(outDir, key));
      })
      .finally(() => building.delete(key));
    building.set(key, next);
    return next;
  };
}

/** 打包后随包带的那几份的文件名 */
export async function bundledRunnerNames(resourcesPath: string): Promise<string[]> {
  const found = await Promise.all(RUNNER_TARGETS.map((target) => packageIn(join(resourcesPath, "runner", runnerTargetKey(target)))));
  return found.flatMap((pkg) => (pkg === null ? [] : [runnerFileName(pkg.build)]));
}

/** 从源码跑时已经做好的那几份（仓库里的，或上次现做留下的）；一份都没有是 null。不现做 */
export async function devRunnerNames(appRoot: string, outDir: string): Promise<string[] | null> {
  const found = await Promise.all(
    RUNNER_TARGETS.map(async (target) => (await prebuiltRunner(appRoot, target)) ?? (await packageIn(join(outDir, runnerTargetKey(target))))),
  );
  const names = found.flatMap((pkg) => (pkg === null ? [] : [runnerFileName(pkg.build)]));
  return names.length === 0 ? null : names;
}
