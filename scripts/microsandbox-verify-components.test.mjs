/**
 * 发布前组件校验（PR4-4）：msb / libkrunfw 哈希、模板 manifest 健康与快照存在。
 *
 * 正例：三个组件与 manifest 对齐、快照组在 → ok 且无 issue。
 * 负例：二进制换了一个字节、模板健康 failed、快照组没了 → 每一条都出现在 issues 里。
 * 再加一条 CLI 线：不可发布时退出码必须非 0（发布脚本靠它拦）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { resolvePaths, verifyMicrosandboxComponents } from "./microsandbox/verify-components.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "microsandbox", "verify-components.mjs");
const TEMPLATE = "orbita-linux-desktop";

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** 造一套「已就绪」的组件目录，返回真实哈希（负例里再改文件/改 manifest） */
function fixture(options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-verify-"));
  const binDir = path.join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const msb = path.join(binDir, "msb.exe");
  const libkrunfw = path.join(binDir, "libkrunfw.dll");
  writeFileSync(msb, "fake-msb-binary-v1", "utf8");
  writeFileSync(libkrunfw, "fake-libkrunfw-v1", "utf8");
  const home = path.join(root, "msb-home");
  const manifestDir = path.join(home, "templates", TEMPLATE);
  mkdirSync(manifestDir, { recursive: true });
  const manifest = {
    schema: 1,
    template: TEMPLATE,
    snapshot: TEMPLATE,
    baseImage: "debian:bookworm-slim",
    baseDigest: `sha256:${"a".repeat(64)}`,
    packages: ["xvfb", "openbox"],
    bridgeVersion: "0.14.0",
    msbVersion: "0.8.5",
    msbSha256: sha256(msb),
    libkrunfwSha256: sha256(libkrunfw),
    createdAt: "2026-12-14T00:00:00.000Z",
    health: { status: "passed", checkedAt: "2026-12-14T00:00:00.000Z", detail: "screenshot ok" },
    ...options.manifest,
  };
  const manifestPath = path.join(manifestDir, "manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const paths = resolvePaths({ root });
  return { root, paths, msb, libkrunfw, manifestPath, manifest };
}

/** 假 msb：--version 与 snapshot list 的形状与真命令一致（snapshotListed 只认名字） */
function fakeRunner(options = {}) {
  return async (argv) => {
    if (argv[0] === "--version") return { ok: true, stdout: "msb 0.8.5\n", stderr: "" };
    if (argv[0] === "snapshot" && argv[1] === "list") {
      const groups = options.snapshots ?? [TEMPLATE];
      return { ok: true, stdout: JSON.stringify(groups), stderr: "" };
    }
    return { ok: false, stdout: "", stderr: `unexpected: ${argv.join(" ")}` };
  };
}

describe("发布前组件校验", () => {
  it("哈希对齐、模板健康、快照在 → 可发布（ok，无 issue）", async () => {
    const f = fixture();
    const report = await verifyMicrosandboxComponents({ paths: f.paths, runMsb: fakeRunner() });
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.deepEqual(report.issues, []);
    assert.equal(report.msb.match, true);
    assert.equal(report.libkrunfw.match, true);
    assert.equal(report.template.healthy, true);
    assert.equal(report.template.snapshotListed, true);
    assert.equal(report.msb.version, "0.8.5");
  });

  it("msb 换了一个字节：报 msb-hash-mismatch，并给出期望/实测", async () => {
    const f = fixture();
    writeFileSync(f.msb, "fake-msb-binary-v2", "utf8");
    const report = await verifyMicrosandboxComponents({ paths: f.paths, runMsb: fakeRunner() });
    assert.equal(report.ok, false);
    const issue = report.issues.find((item) => item.code === "msb-hash-mismatch");
    assert.ok(issue !== undefined, JSON.stringify(report.issues));
    assert.equal(issue.facts.expected, f.manifest.msbSha256);
    assert.notEqual(issue.facts.actual, f.manifest.msbSha256);
  });

  it("libkrunfw 缺失 / 哈希不符都会拦", async () => {
    const f = fixture();
    writeFileSync(f.libkrunfw, "tampered", "utf8");
    const report = await verifyMicrosandboxComponents({ paths: f.paths, runMsb: fakeRunner() });
    assert.ok(report.issues.some((item) => item.code === "libkrunfw-hash-mismatch"));
  });

  it("模板 manifest 健康 failed：不可发布（health 的 detail 原样带上）", async () => {
    const f = fixture({ manifest: { health: { status: "failed", checkedAt: "2026-12-14T01:00:00.000Z", detail: "截图全黑" } } });
    const report = await verifyMicrosandboxComponents({ paths: f.paths, runMsb: fakeRunner() });
    assert.equal(report.ok, false);
    const issue = report.issues.find((item) => item.code === "template-unhealthy");
    assert.ok(issue !== undefined, JSON.stringify(report.issues));
    assert.equal(issue.facts.status, "failed");
    assert.equal(issue.facts.detail, "截图全黑");
  });

  it("模板 manifest 缺字段：报 template-corrupt（字段规则来自运行时同一份实现）", async () => {
    const f = fixture();
    const parsed = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    delete parsed.bridgeVersion;
    writeFileSync(f.manifestPath, JSON.stringify(parsed), "utf8");
    const report = await verifyMicrosandboxComponents({ paths: f.paths, runMsb: fakeRunner() });
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((item) => item.code === "template-corrupt"), JSON.stringify(report.issues));
  });

  it("快照组在 msb 里不存在：不可发布", async () => {
    const f = fixture();
    const report = await verifyMicrosandboxComponents({
      paths: f.paths,
      runMsb: fakeRunner({ snapshots: ["some-other-template"] }),
    });
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((item) => item.code === "template-snapshot-missing"));
  });

  it("msb 版本与 manifest 记的不一致：不可发布", async () => {
    const f = fixture();
    const runMsb = async (argv) =>
      argv[0] === "--version"
        ? { ok: true, stdout: "msb 0.9.0\n", stderr: "" }
        : { ok: true, stdout: JSON.stringify([TEMPLATE]), stderr: "" };
    const report = await verifyMicrosandboxComponents({ paths: f.paths, runMsb });
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((item) => item.code === "msb-version-mismatch"));
  });

  it("CLI：目录里什么都没有时退出码非 0，stdout 仍是一份可解析的 JSON", () => {
    const empty = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-empty-"));
    const run = spawnSync(process.execPath, [SCRIPT, "--root", empty], { encoding: "utf8" });
    assert.equal(run.status, 1, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.ok, false);
    const codes = report.issues.map((item) => item.code);
    assert.ok(codes.includes("msb-missing"), JSON.stringify(codes));
    assert.ok(codes.includes("template-missing"), JSON.stringify(codes));
  });
});
