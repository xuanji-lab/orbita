/**
 * 本机这边备执行器：进度里有「本机在备」这一步、超时单说；从源码跑时先用仓库里做好的那份；
 * 打包后从 resources/runner/<系统>-<处理器>/ 读，随包带了哪几份按目录里真有的算。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { RUNNER_VERSION, runnerFileName, type RunnerInstallState, type RunnerTarget } from "../../shared/remote-agent.ts";
import { runnerPackage, runnerScript } from "./agent-test-rig.ts";
import { installRunner, RunnerBuildTimeout } from "./runner-install.ts";
import { bundledRunnerSource, bundledRunnerSupply, devRunnerSource, prebuiltRunner } from "./runner-source.ts";
import { POSIX_ONLY, makeTestRig } from "./test-rig.ts";

const LINUX_X64: RunnerTarget = { os: "linux", arch: "x64" };
const LINUX_ARM64: RunnerTarget = { os: "linux", arch: "arm64" };

/** 照 scripts/build-runner.mjs 写的同一份：清单 + 压缩包，带 inputs 与 inputsKey */
async function layRunner(dir: string, target: RunnerTarget, options: { root?: string; inputs?: string[]; version?: number; inputsKey?: string } = {}): Promise<string> {
  const binary = Buffer.from(`runner for ${target.os}-${target.arch}\n`);
  const gz = gzipSync(binary);
  const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
  const version = options.version ?? RUNNER_VERSION;
  const build = { version, target, sha256: sha(binary), bytes: binary.length, gzSha256: sha(gz), gzBytes: gz.length };
  const name = runnerFileName(build);
  const inputs = options.inputs ?? [];
  const key = options.inputsKey ?? (options.root === undefined ? "" : scriptInputsKey(options.root, inputs, version));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.gz`), gz);
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ ...build, name, inputs, inputsKey: key, buildMs: 1 }));
  return name;
}

/** scripts/build-runner.mjs 的 inputsKey，逐字抄来：两边算法一变就对不上 */
function scriptInputsKey(root: string, inputs: string[], version: number): string {
  const hash = createHash("sha256");
  hash.update(`${version}\n`);
  for (const path of [...inputs].sort()) {
    try {
      const info = statSync(resolve(root, path));
      hash.update(`${path}\t${info.size}\t${info.mtimeMs}\n`);
    } catch {
      hash.update(`${path}\tmissing\n`);
    }
  }
  return hash.digest("hex");
}

async function scratch(): Promise<{ dir: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "runner-prep-"));
  return { dir, done: () => rm(dir, { recursive: true, force: true }) };
}

describe("放执行器的进度：本机在备那一步", { skip: POSIX_ONLY }, () => {
  test("先问那台电脑，再在本机备（备的时候停在 local），然后才上传", async () => {
    const rig = await makeTestRig();
    try {
      const states: RunnerInstallState["phase"][] = [];
      let phaseWhileSourcing: string | undefined;
      const pkg = runnerPackage(runnerScript());
      const result = await installRunner({
        exec: rig.exec,
        target: "local",
        source: async () => {
          phaseWhileSourcing = states.at(-1);
          return pkg;
        },
        onState: (state) => states.push(state.phase),
      });
      assert.ok(result.ok);
      assert.equal(phaseWhileSourcing, "local");
      assert.deepEqual(states.slice(0, 3), ["preparing", "local", "uploading"]);
    } finally {
      await rig.cleanup();
    }
  });

  test("本机备超时：失败说 build-timeout；别的错说 build", async () => {
    const rig = await makeTestRig();
    try {
      const seen: RunnerInstallState[] = [];
      const timedOut = await installRunner({ exec: rig.exec, target: "local", source: () => Promise.reject(new RunnerBuildTimeout(300)), onState: (state) => seen.push(state) });
      assert.equal(timedOut.ok ? null : timedOut.failure, "build-timeout");
      assert.equal(seen.at(-1)?.phase, "failed");
      const broken = await installRunner({ exec: rig.exec, target: "local", source: () => Promise.reject(new Error("bun: not found")), onState: () => undefined });
      assert.equal(broken.ok ? null : broken.failure, "build");
    } finally {
      await rig.cleanup();
    }
  });
});

describe("从源码跑：先用仓库里 bun run build:runner 做好的那份", () => {
  test("清单对得上：直接用，不现做", async () => {
    const { dir, done } = await scratch();
    try {
      await writeFile(join(dir, "entry.ts"), "export {};\n");
      const name = await layRunner(join(dir, "build", "runner", "linux-x64"), LINUX_X64, { root: dir, inputs: ["entry.ts"] });
      let made = 0;
      const source = devRunnerSource(dir, join(dir, "out"), async () => {
        made += 1;
      });
      const pkg = await source(LINUX_X64);
      assert.equal(made, 0);
      assert.ok(pkg !== null);
      assert.equal(runnerFileName(pkg.build), name);
    } finally {
      await done();
    }
  });

  test("源码改过（输入的修改时刻变了）：不用旧的，现做到应用数据目录", async () => {
    const { dir, done } = await scratch();
    try {
      await writeFile(join(dir, "entry.ts"), "export {};\n");
      await layRunner(join(dir, "build", "runner", "linux-x64"), LINUX_X64, { root: dir, inputs: ["entry.ts"] });
      const later = new Date(Date.now() + 60_000);
      await utimes(join(dir, "entry.ts"), later, later);
      assert.equal(await prebuiltRunner(dir, LINUX_X64), null);
      const out = join(dir, "out");
      let made = 0;
      const source = devRunnerSource(dir, out, async (target) => {
        made += 1;
        await layRunner(join(out, `${target.os}-${target.arch}`), target);
      });
      const pkg = await source(LINUX_X64);
      assert.equal(made, 1);
      assert.ok(pkg !== null);
    } finally {
      await done();
    }
  });

  test("版本不对、没有清单、没写输入：都不用", async () => {
    const { dir, done } = await scratch();
    try {
      await layRunner(join(dir, "build", "runner", "linux-x64"), LINUX_X64, { root: dir, inputs: [], version: RUNNER_VERSION + 1 });
      assert.equal(await prebuiltRunner(dir, LINUX_X64), null);
      assert.equal(await prebuiltRunner(dir, LINUX_ARM64), null);
      await layRunner(join(dir, "build", "runner", "linux-arm64"), LINUX_ARM64, { inputsKey: "not-a-key" });
      assert.equal(await prebuiltRunner(dir, LINUX_ARM64), null);
    } finally {
      await done();
    }
  });

  test("现做失败照样抛给安装那一步", async () => {
    const { dir, done } = await scratch();
    try {
      const source = devRunnerSource(dir, join(dir, "out"), () => Promise.reject(new RunnerBuildTimeout(300)));
      await assert.rejects(source(LINUX_X64), RunnerBuildTimeout);
    } finally {
      await done();
    }
  });
});

describe("打包后：从 resources/runner/<系统>-<处理器>/ 读", () => {
  test("Linux 两份都读得出；没带的 macOS 是 null；带了哪几份按目录里真有的算", async () => {
    const { dir, done } = await scratch();
    try {
      const resources = join(dir, "Resources");
      const x64 = await layRunner(join(resources, "runner", "linux-x64"), LINUX_X64);
      const arm64 = await layRunner(join(resources, "runner", "linux-arm64"), LINUX_ARM64);
      await mkdir(join(resources, "runner", "darwin-arm64"), { recursive: true });
      const source = bundledRunnerSource(resources);
      const a = await source(LINUX_X64);
      const b = await source(LINUX_ARM64);
      assert.equal(a === null ? null : runnerFileName(a.build), x64);
      assert.equal(b === null ? null : runnerFileName(b.build), arm64);
      assert.equal(await source({ os: "darwin", arch: "arm64" }), null);
      assert.deepEqual(bundledRunnerSupply(resources), { kind: "bundled", targets: ["linux-arm64", "linux-x64"] });
      assert.deepEqual(bundledRunnerSupply(join(dir, "nothing-here")), { kind: "bundled", targets: [] });
    } finally {
      await done();
    }
  });
});
