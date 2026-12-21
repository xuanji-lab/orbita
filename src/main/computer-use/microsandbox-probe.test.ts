/**
 * PR1-2：microsandbox 探测必须检查平台 / WHP / msb 版本与哈希 / 模板 manifest 与快照组，
 * 失败回原因码 + 事实（不下载、不提权）。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { snapshotListed, type MicrosandboxPaths, type MsbResult, type MsbRunner } from "./microsandbox-msb.ts";
import { probeMicrosandbox } from "./microsandbox-probe.ts";
import type { MicrosandboxTemplateManifest } from "./microsandbox-template.ts";

interface Fixture {
  dir: string;
  paths: MicrosandboxPaths;
  msbHash: string;
  manifest: MicrosandboxTemplateManifest;
}

function fixture(overrides: Partial<MicrosandboxTemplateManifest> = {}): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-msb-probe-"));
  const home = path.join(dir, "home");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const msb = path.join(binDir, "msb.exe");
  fs.writeFileSync(msb, "fake-msb-binary");
  fs.writeFileSync(path.join(binDir, "libkrunfw.dll"), "fake-libkrunfw");
  const manifestPath = path.join(home, "templates", "orbita-linux-desktop", "manifest.json");
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const msbHash = createHash("sha256").update("fake-msb-binary").digest("hex");
  const manifest: MicrosandboxTemplateManifest = {
    schema: 1,
    template: "orbita-linux-desktop",
    snapshot: "orbita-linux-desktop",
    baseImage: "debian:bookworm-slim",
    baseDigest: "sha256:abc",
    packages: ["chromium=1"],
    bridgeVersion: "0.2.0-p1",
    msbVersion: "0.8.5",
    msbSha256: msbHash,
    libkrunfwSha256: "x",
    createdAt: "2026-12-12T00:00:00.000Z",
    health: { status: "passed", checkedAt: "2026-12-12T00:00:00.000Z" },
    ...overrides,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const paths: MicrosandboxPaths = {
    root: dir,
    home,
    binDir,
    msb,
    libkrunfw: path.join(binDir, "libkrunfw.dll"),
    templatesDir: path.join(home, "templates"),
    templateManifest: manifestPath,
  };
  return { dir, paths, msbHash, manifest };
}

function reply(overrides: Partial<MsbResult> = {}): MsbResult {
  return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, ms: 1, ...overrides };
}

function runner(options: { version?: string; snapshotListed?: boolean } = {}): MsbRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push([...args]);
      if (args[0] === "--version") return reply({ stdout: `msb ${options.version ?? "0.8.5"}` });
      if (args[0] === "snapshot" && args[1] === "list") {
        return reply({ stdout: options.snapshotListed === false ? "[]" : '["orbita-linux-desktop"]' });
      }
      return reply();
    },
  };
}

describe("probeMicrosandbox", () => {
  it("平台 / WHP / msb / 模板都通过时 ready=true 且没有阻塞项", async () => {
    const fx = fixture();
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner(),
      platform: "win32",
      whp: async () => "enabled",
    });
    assert.equal(probe.ready, true);
    assert.deepEqual(probe.blockers, []);
    assert.equal(probe.msb.version, "0.8.5");
    assert.equal(probe.msb.sha256, fx.msbHash);
    assert.equal(probe.template.healthy, true);
  });

  it("msb 不存在时给 msb-missing + 期望路径", async () => {
    const fx = fixture();
    fs.rmSync(fx.paths.msb);
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner(),
      platform: "win32",
      whp: async () => "enabled",
    });
    assert.equal(probe.ready, false);
    const blocker = probe.blockers.find((item) => item.code === "msb-missing");
    assert.ok(blocker);
    assert.equal(blocker.facts.expectedPath, fx.paths.msb);
  });

  it("libkrunfw.dll 不在 msb.exe 旁边时给 libkrunfw-missing", async () => {
    const fx = fixture();
    fs.rmSync(fx.paths.libkrunfw);
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner(),
      platform: "win32",
      whp: async () => "enabled",
    });
    assert.equal(probe.ready, false);
    const blocker = probe.blockers.find((item) => item.code === "libkrunfw-missing");
    assert.ok(blocker);
    assert.equal(blocker.facts.expectedPath, fx.paths.libkrunfw);
  });

  it("WHP 未启用时给 whp-unavailable", async () => {
    const fx = fixture();
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner(),
      platform: "win32",
      whp: async () => "disabled",
    });
    assert.equal(probe.ready, false);
    assert.ok(probe.blockers.some((item) => item.code === "whp-unavailable"));
  });

  it("模板 manifest 损坏时给 template-corrupt，不冒充可用", async () => {
    const fx = fixture();
    fs.writeFileSync(fx.paths.templateManifest, "{not-json");
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner(),
      platform: "win32",
      whp: async () => "enabled",
    });
    assert.equal(probe.ready, false);
    assert.ok(probe.blockers.some((item) => item.code === "template-corrupt"));
  });

  it("版本与哈希不一致时两项都报，事实里带 expected/actual", async () => {
    const fx = fixture({ msbVersion: "0.8.4", msbSha256: "deadbeef" });
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner(),
      platform: "win32",
      whp: async () => "enabled",
    });
    const version = probe.blockers.find((item) => item.code === "msb-version-mismatch");
    const hash = probe.blockers.find((item) => item.code === "msb-hash-mismatch");
    assert.equal(version?.facts.expected, "0.8.4");
    assert.equal(version?.facts.actual, "0.8.5");
    assert.equal(hash?.facts.expected, "deadbeef");
    assert.equal(hash?.facts.actual, fx.msbHash);
  });

  it("快照组没列出时给 template-missing", async () => {
    const fx = fixture();
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner({ snapshotListed: false }),
      platform: "win32",
      whp: async () => "enabled",
    });
    assert.equal(probe.ready, false);
    assert.ok(probe.blockers.some((item) => item.code === "template-missing"));
  });

  it("快照组只按整名匹配：互为前缀不算存在（foo 不能命中 foobar）", () => {
    assert.equal(snapshotListed('["orbita-linux-desktop"]', "orbita-linux-desktop"), true);
    assert.equal(snapshotListed('{"snapshots":[{"name":"foobar"}]}', "foo"), false);
    assert.equal(snapshotListed('["orbita-linux-desktop-old"]', "orbita-linux-desktop"), false);
    assert.equal(snapshotListed("orbita-linux-desktop\norbita-other", "orbita-linux-desktop"), true);
    assert.equal(snapshotListed("foo-bar", "foo"), false);
    assert.equal(snapshotListed("[]", "orbita-linux-desktop"), false);
  });

  it("模板健康检查未通过时给 template-unhealthy", async () => {
    const fx = fixture({ health: { status: "failed", checkedAt: "2026-12-12T00:00:00.000Z", detail: "black" } });
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner(),
      platform: "win32",
      whp: async () => "enabled",
    });
    assert.equal(probe.ready, false);
    assert.ok(probe.blockers.some((item) => item.code === "template-unhealthy"));
  });

  it("非 Windows 平台给 unsupported-platform", async () => {
    const fx = fixture();
    const probe = await probeMicrosandbox({
      paths: fx.paths,
      runner: runner(),
      platform: "darwin",
      whp: async () => "unknown",
    });
    assert.ok(probe.blockers.some((item) => item.code === "unsupported-platform"));
  });
});
