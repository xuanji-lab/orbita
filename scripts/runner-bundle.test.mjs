import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { minimatch } from "minimatch";
import { afterPack, BUNDLED_RUNNER_TARGETS, resourcesDirOf, runnerBundleProblems } from "./runner-bundle.mjs";
import { readSource } from "../src/shared/source-text.test-util.ts";

const pkg = JSON.parse(readSource(new URL("../package.json", import.meta.url)));

function layRunner(dir, key, { gzBytes, name = `orbita-runner-v1-${key}-0123456789abcdef` } = {}) {
  const [os, arch] = key.split("-");
  mkdirSync(join(dir, key), { recursive: true });
  const gz = Buffer.from(`gz of ${key}`);
  writeFileSync(join(dir, key, `${name}.gz`), gz);
  writeFileSync(join(dir, key, "manifest.json"), JSON.stringify({ version: 1, target: { os, arch }, name, gzBytes: gzBytes ?? gz.length }));
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "runner-bundle-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("安装包带执行器：脚本的接线", () => {
  it("dist 与 dist:win 先做 Linux 的两份并核对，失败就不往下打包", () => {
    for (const script of ["dist", "dist:win"]) {
      const steps = pkg.scripts[script].split(" && ");
      assert.equal(steps[0], "bun run build:runner:dist", script);
      const packaging = steps.findIndex((step) => step.includes("electron-builder") || step.includes("dist-mac.mjs"));
      assert.ok(packaging > 0, script);
    }
    const dist = pkg.scripts["build:runner:dist"];
    assert.match(dist, /--target linux-x64/);
    assert.match(dist, /--target linux-arm64/);
    assert.doesNotMatch(dist, /darwin/);
    assert.match(dist, /--out build\/runner && node scripts\/runner-bundle\.mjs check build\/runner$/);
  });

  it("extraResources 只带 Linux 的清单与 .gz，放进 resources/runner/；macOS 的与解压后的二进制不带", () => {
    const entry = pkg.build.extraResources.find((each) => each.from === "build/runner");
    assert.equal(entry.to, "runner");
    const taken = (path) => entry.filter.some((pattern) => minimatch(path, pattern));
    for (const key of BUNDLED_RUNNER_TARGETS) {
      assert.ok(taken(`${key}/manifest.json`), key);
      assert.ok(taken(`${key}/orbita-runner-v1-${key}-0123456789abcdef.gz`), key);
      assert.ok(!taken(`${key}/orbita-runner-v1-${key}-0123456789abcdef`), `${key} binary`);
    }
    assert.ok(!taken("darwin-arm64/manifest.json"));
    assert.ok(!taken("darwin-arm64/orbita-runner-v1-darwin-arm64-0123456789abcdef.gz"));
    assert.deepEqual(BUNDLED_RUNNER_TARGETS, ["linux-x64", "linux-arm64"]);
  });

  it("打完查一遍包里的执行器：afterPack 指向这个脚本", () => {
    assert.equal(pkg.build.afterPack, "./scripts/runner-bundle.mjs");
  });
});

describe("runnerBundleProblems：两份都要有清单与 .gz", () => {
  it("都在：没问题", () => {
    const { dir, done } = scratch();
    try {
      for (const key of BUNDLED_RUNNER_TARGETS) layRunner(dir, key);
      assert.deepEqual(runnerBundleProblems(dir), []);
    } finally {
      done();
    }
  });
  it("少一份、少 .gz、大小不对、清单说的是别的系统：都说出来", () => {
    const { dir, done } = scratch();
    try {
      layRunner(dir, "linux-x64", { gzBytes: 999 });
      assert.equal(runnerBundleProblems(dir).length, 2);
      rmSync(join(dir, "linux-x64"), { recursive: true });
      layRunner(dir, "linux-x64");
      rmSync(join(dir, "linux-x64", "orbita-runner-v1-linux-x64-0123456789abcdef.gz"));
      layRunner(dir, "linux-arm64");
      writeFileSync(join(dir, "linux-arm64", "manifest.json"), JSON.stringify({ target: { os: "darwin", arch: "arm64" }, name: "x", gzBytes: 1 }));
      const problems = runnerBundleProblems(dir);
      assert.equal(problems.length, 2);
      assert.match(problems[0], /linux-x64: .*\.gz is missing/);
      assert.match(problems[1], /linux-arm64: manifest\.json does not describe/);
    } finally {
      done();
    }
  });
});

describe("afterPack：打好的包里没有执行器就让打包失败", () => {
  const mac = (appOutDir) => ({ appOutDir, electronPlatformName: "darwin", packager: { appInfo: { productFilename: "orbita" } } });
  const win = (appOutDir) => ({ appOutDir, electronPlatformName: "win32", packager: { appInfo: { productFilename: "orbita" } } });
  it("macOS 在 .app/Contents/Resources，Windows 在 resources", () => {
    assert.equal(resourcesDirOf(mac("/out/mac-arm64")), join("/out/mac-arm64", "orbita.app", "Contents", "Resources"));
    assert.equal(resourcesDirOf(win("/out/win-unpacked")), join("/out/win-unpacked", "resources"));
  });
  it("带了：过；没带：抛错，说清楚怎么补", async () => {
    const { dir, done } = scratch();
    try {
      const resources = join(dir, "orbita.app", "Contents", "Resources", "runner");
      for (const key of BUNDLED_RUNNER_TARGETS) layRunner(resources, key);
      await afterPack(mac(dir));
      await assert.rejects(afterPack(win(dir)), /The Orbita runner is missing from the packaged app[\s\S]*bun run build:runner:dist/);
    } finally {
      done();
    }
  });
});
