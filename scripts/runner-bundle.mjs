/**
 * 安装包里的执行器：随包只带 Linux 的两份（互联电脑目前只支持 Linux；macOS 的那份没签名，先不带）。
 *
 * - `node scripts/runner-bundle.mjs check <目录>`：打包前查 bun run build:runner:dist 的产物，缺了就失败；
 * - electron-builder 的 afterPack 钩子：打完再查一遍包里的 resources/runner/，缺了就让整个打包失败。
 * 宁可不出安装包，也不出一个静默不带执行器、「用我自己的模型」在互联电脑上起不来的安装包。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const BUNDLED_RUNNER_TARGETS = ["linux-x64", "linux-arm64"];

/** 每一份要有能读的清单、清单里说的那个 .gz、大小对得上；空数组 = 都在 */
export function runnerBundleProblems(runnerDir, targets = BUNDLED_RUNNER_TARGETS) {
  const problems = [];
  for (const key of targets) {
    const dir = join(runnerDir, key);
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    } catch {
      problems.push(`${key}: no readable manifest.json in ${dir}`);
      continue;
    }
    const [os, arch] = key.split("-");
    if (manifest?.target?.os !== os || manifest?.target?.arch !== arch || typeof manifest.name !== "string") {
      problems.push(`${key}: manifest.json does not describe a ${key} runner`);
      continue;
    }
    const gz = join(dir, `${manifest.name}.gz`);
    if (!existsSync(gz)) {
      problems.push(`${key}: ${manifest.name}.gz is missing`);
      continue;
    }
    if (statSync(gz).size !== manifest.gzBytes) problems.push(`${key}: ${manifest.name}.gz is ${statSync(gz).size} bytes, the manifest says ${manifest.gzBytes}`);
  }
  return problems;
}

/** 打好的应用里 resources 在哪：macOS 在 .app 里面，Windows / Linux 在旁边 */
export function resourcesDirOf(context) {
  if (context.electronPlatformName === "darwin" || context.electronPlatformName === "mas") {
    return join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources");
  }
  return join(context.appOutDir, "resources");
}

function failure(where, problems) {
  return [
    `The Orbita runner is missing from ${where}, so no installer was made:`,
    ...problems.map((problem) => `  - ${problem}`),
    "Run `bun run build:runner:dist` (it needs network access the first time, to fetch bun's Linux targets) and package again.",
  ].join("\n");
}

export async function afterPack(context) {
  const dir = join(resourcesDirOf(context), "runner");
  const problems = runnerBundleProblems(dir);
  if (problems.length > 0) throw new Error(failure(`the packaged app (${dir})`, problems));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, dir] = process.argv.slice(2);
  if (command !== "check" || dir === undefined) {
    console.error("usage: node scripts/runner-bundle.mjs check <dir>");
    process.exit(2);
  }
  const problems = runnerBundleProblems(resolve(dir));
  if (problems.length > 0) {
    console.error(failure(resolve(dir), problems));
    process.exit(1);
  }
  console.log(`runner bundle ok: ${BUNDLED_RUNNER_TARGETS.join(", ")}`);
}
