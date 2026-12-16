/**
 * 发布前组件校验（PR4-4 + guest 载荷门禁）：msb / libkrunfw 哈希、模板 manifest 健康与快照存在、
 * 以及「模板里烤的 guest 就是仓库 guest/」——清单完整、摘要一致、桥版本不落后。
 *
 * 正例：三个组件与 manifest 对齐、快照组在、guest 段与仓库 guest/ 一致 → ok 且无 issue。
 * 负例：二进制换了一个字节、模板健康 failed、快照组没了、旧模板没有 guest 段、
 * guest 缺文件、摘要不符、bridgeVersion 过旧、bridge.py 没有 display_probe → 每一条都出现在 issues 里。
 * 再加一条 CLI 线：不可发布时退出码必须非 0（发布脚本靠它拦）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareBridgeVersions,
  parseBridgeVersion,
  sha256Of,
} from "./microsandbox/guest-payload.mjs";
import { resolvePaths, verifyMicrosandboxComponents } from "./microsandbox/verify-components.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "microsandbox", "verify-components.mjs");
const TEMPLATE = "orbita-linux-desktop";
const BRIDGE_VERSION = "0.3.0-p1";

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** 一套假的仓库 guest/：四个必需文件，bridge.py 带 display_probe（与真源码同形） */
function guestFixture(guestDir) {
  mkdirSync(guestDir, { recursive: true });
  writeFileSync(path.join(guestDir, "bridge.py"), `BRIDGE_VERSION = "${BRIDGE_VERSION}"\n\ndef display_probe():\n    return {"ok": True}\n`, "utf8");
  writeFileSync(path.join(guestDir, "start-desktop.sh"), `#!/bin/sh\n. "$SCRIPT_DIR/x-display.sh"\n`, "utf8");
  writeFileSync(path.join(guestDir, "stop-desktop.sh"), `#!/bin/sh\n`, "utf8");
  writeFileSync(path.join(guestDir, "x-display.sh"), `orbita_clear_stale_x() { :; }\n`, "utf8");
  const files = {};
  for (const name of ["bridge.py", "start-desktop.sh", "stop-desktop.sh", "x-display.sh"]) {
    files[name] = sha256Of(readFileSync(path.join(guestDir, name)));
  }
  return files;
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
  const guestDir = options.guestDir ?? path.join(root, "guest");
  const guestFiles = options.guestFiles ?? guestFixture(guestDir);
  const manifest = {
    schema: 1,
    template: TEMPLATE,
    snapshot: TEMPLATE,
    baseImage: "debian:bookworm-slim",
    baseDigest: `sha256:${"a".repeat(64)}`,
    packages: ["xvfb", "openbox"],
    bridgeVersion: BRIDGE_VERSION,
    guest: { bridgeVersion: BRIDGE_VERSION, files: guestFiles },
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
  return { root, paths, msb, libkrunfw, manifestPath, manifest, guestDir, guestFiles };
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

/** 每条用例都带 fixture 的 guestDir：默认值会指向仓库真实 guest/，那会掩盖 fixture 的差异 */
function verify(f, extra = {}) {
  return verifyMicrosandboxComponents({ paths: f.paths, guestDir: f.guestDir, runMsb: fakeRunner(), ...extra });
}

function codes(report) {
  return report.issues.map((item) => item.code);
}

describe("发布前组件校验", () => {
  it("哈希对齐、模板健康、快照在、guest 一致 → 可发布（ok，无 issue）", async () => {
    const f = fixture();
    const report = await verify(f);
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.deepEqual(report.issues, []);
    assert.equal(report.msb.match, true);
    assert.equal(report.libkrunfw.match, true);
    assert.equal(report.template.healthy, true);
    assert.equal(report.template.snapshotListed, true);
    assert.equal(report.msb.version, "0.8.5");
    assert.equal(report.template.guestBridgeVersion, BRIDGE_VERSION);
    assert.deepEqual(report.template.guestFiles, f.manifest.guest.files);
    assert.equal(report.guestSource.bridgeVersion, BRIDGE_VERSION);
    assert.equal(report.guestSource.displayProbe, true);
  });

  it("msb 换了一个字节：报 msb-hash-mismatch，并给出期望/实测", async () => {
    const f = fixture();
    writeFileSync(f.msb, "fake-msb-binary-v2", "utf8");
    const report = await verify(f);
    assert.equal(report.ok, false);
    const issue = report.issues.find((item) => item.code === "msb-hash-mismatch");
    assert.ok(issue !== undefined, JSON.stringify(report.issues));
    assert.equal(issue.facts.expected, f.manifest.msbSha256);
    assert.notEqual(issue.facts.actual, f.manifest.msbSha256);
  });

  it("libkrunfw 缺失 / 哈希不符都会拦", async () => {
    const f = fixture();
    writeFileSync(f.libkrunfw, "tampered", "utf8");
    const report = await verify(f);
    assert.ok(report.issues.some((item) => item.code === "libkrunfw-hash-mismatch"));
  });

  it("模板 manifest 健康 failed：不可发布（health 的 detail 原样带上）", async () => {
    const f = fixture({ manifest: { health: { status: "failed", checkedAt: "2026-12-14T01:00:00.000Z", detail: "截图全黑" } } });
    const report = await verify(f);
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
    const report = await verify(f);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((item) => item.code === "template-corrupt"), JSON.stringify(report.issues));
  });

  it("快照组在 msb 里不存在：不可发布", async () => {
    const f = fixture();
    const report = await verify(f, { runMsb: fakeRunner({ snapshots: ["some-other-template"] }) });
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((item) => item.code === "template-snapshot-missing"));
  });

  it("msb 版本与 manifest 记的不一致：不可发布", async () => {
    const f = fixture();
    const runMsb = async (argv) =>
      argv[0] === "--version"
        ? { ok: true, stdout: "msb 0.9.0\n", stderr: "" }
        : { ok: true, stdout: JSON.stringify([TEMPLATE]), stderr: "" };
    const report = await verify(f, { runMsb });
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((item) => item.code === "msb-version-mismatch"));
  });

  it("旧模板（manifest 没有 guest 段）：template-guest-unrecorded，CLI 必须非 0 退出", async () => {
    const f = fixture();
    const parsed = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    delete parsed.guest;
    writeFileSync(f.manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    const report = await verify(f);
    assert.equal(report.ok, false);
    assert.ok(codes(report).includes("template-guest-unrecorded"), JSON.stringify(report.issues));

    const run = spawnSync(process.execPath, [SCRIPT, "--root", f.root], { encoding: "utf8" });
    assert.equal(run.status, 1, run.stderr);
    const cli = JSON.parse(run.stdout);
    assert.equal(cli.ok, false);
    assert.ok(codes(cli).includes("template-guest-unrecorded"), JSON.stringify(codes(cli)));
  });

  it("模板里没有 x-display.sh 的摘要：template-guest-file-missing（旧模板缺它就靠这条拦）", async () => {
    const f = fixture();
    const parsed = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    delete parsed.guest.files["x-display.sh"];
    writeFileSync(f.manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    const report = await verify(f);
    assert.equal(report.ok, false);
    const issue = report.issues.find((item) => item.code === "template-guest-file-missing");
    assert.ok(issue !== undefined, JSON.stringify(report.issues));
    assert.equal(issue.facts.name, "x-display.sh");
  });

  it("guest 源码改了但模板没重建：template-guest-hash-mismatch（expected=源码，actual=模板记录）", async () => {
    const f = fixture();
    writeFileSync(path.join(f.guestDir, "start-desktop.sh"), `#!/bin/sh\n. "$SCRIPT_DIR/x-display.sh"\n# reworked\n`, "utf8");
    const report = await verify(f);
    assert.equal(report.ok, false);
    const issue = report.issues.find((item) => item.code === "template-guest-hash-mismatch");
    assert.ok(issue !== undefined, JSON.stringify(report.issues));
    assert.equal(issue.facts.name, "start-desktop.sh");
    assert.equal(issue.facts.expected, sha256Of(readFileSync(path.join(f.guestDir, "start-desktop.sh"))));
    assert.equal(issue.facts.actual, f.manifest.guest.files["start-desktop.sh"]);
  });

  it("模板记录的文件在仓库 guest/ 里不存在：template-guest-unknown-file", async () => {
    const f = fixture();
    const parsed = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    parsed.guest.files["legacy-helper.sh"] = `sha256:${"b".repeat(64)}`;
    writeFileSync(f.manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    const report = await verify(f);
    assert.equal(report.ok, false);
    assert.ok(codes(report).includes("template-guest-unknown-file"), JSON.stringify(report.issues));
  });

  it("模板 bridgeVersion 落后于仓库 guest/bridge.py：template-guest-bridge-outdated", async () => {
    const f = fixture();
    const parsed = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    parsed.guest.bridgeVersion = "0.2.0-p1";
    writeFileSync(f.manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    const report = await verify(f);
    assert.equal(report.ok, false);
    const issue = report.issues.find((item) => item.code === "template-guest-bridge-outdated");
    assert.ok(issue !== undefined, JSON.stringify(report.issues));
    assert.equal(issue.facts.expected, BRIDGE_VERSION);
    assert.equal(issue.facts.actual, "0.2.0-p1");
    // 摘要仍然对：这条失败只来自版本落后，不能被哈希问题混淆
    assert.ok(!codes(report).includes("template-guest-hash-mismatch"));
  });

  it("仓库 guest/bridge.py 没有 display_probe：guest-source-no-display-probe（X 死会假绿）", async () => {
    const f = fixture();
    const bridge = path.join(f.guestDir, "bridge.py");
    writeFileSync(bridge, `BRIDGE_VERSION = "${BRIDGE_VERSION}"\n`, "utf8");
    const report = await verify(f);
    assert.equal(report.ok, false);
    assert.ok(codes(report).includes("guest-source-no-display-probe"), JSON.stringify(report.issues));
    // 顺带报摘要不符：模板里还是带 display_probe 的那版
    assert.ok(codes(report).includes("template-guest-hash-mismatch"));
  });

  it("manifest 的 guest 段写坏了（摘要不是 sha256）：template-corrupt，不让半成品字段蒙混", async () => {
    const f = fixture();
    const parsed = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    parsed.guest.files["bridge.py"] = "not-a-digest";
    writeFileSync(f.manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    const report = await verify(f);
    assert.equal(report.ok, false);
    assert.ok(codes(report).includes("template-corrupt"), JSON.stringify(report.issues));
  });

  it("模板 bridgeVersion 比仓库新（回滚发布）：不拦，只拦落后", async () => {
    const f = fixture();
    const parsed = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    parsed.guest.bridgeVersion = "0.3.1";
    writeFileSync(f.manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    const report = await verify(f);
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.equal(report.template.guestBridgeVersion, "0.3.1");
  });

  it("仓库 guest/ 缺必需文件：guest-source-missing", async () => {
    const f = fixture();
    rmSync(path.join(f.guestDir, "x-display.sh"));
    const report = await verify(f);
    assert.equal(report.ok, false);
    const issue = report.issues.find((item) => item.code === "guest-source-missing");
    assert.ok(issue !== undefined, JSON.stringify(report.issues));
    assert.deepEqual(issue.facts.files, ["x-display.sh"]);
  });

  it("CLI：目录里什么都没有时退出码非 0，stdout 仍是一份可解析的 JSON", () => {
    const empty = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-empty-"));
    const run = spawnSync(process.execPath, [SCRIPT, "--root", empty], { encoding: "utf8" });
    assert.equal(run.status, 1, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.ok, false);
    const issueCodes = codes(report);
    assert.ok(issueCodes.includes("msb-missing"), JSON.stringify(issueCodes));
    assert.ok(issueCodes.includes("template-missing"), JSON.stringify(issueCodes));
  });

  it("CLI：真实仓库 guest/ 下，旧模板仍然非 0 退出（默认 guestDir 指向仓库）", () => {
    const f = fixture();
    const parsed = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    delete parsed.guest;
    writeFileSync(f.manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    const run = spawnSync(process.execPath, [SCRIPT, "--root", f.root], { encoding: "utf8" });
    assert.equal(run.status, 1, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.guestSource.bridgeVersion, parseBridgeVersion(readFileSync(path.join(HERE, "microsandbox", "guest", "bridge.py"), "utf8")));
    assert.equal(report.guestSource.displayProbe, true);
  });
});

describe("guest 版本比较", () => {
  it("按数值段与预发布段排序", () => {
    assert.equal(compareBridgeVersions("0.3.0", "0.3.1"), -1);
    assert.equal(compareBridgeVersions("0.10.0", "0.9.0"), 1);
    assert.equal(compareBridgeVersions("0.3.0-p1", "0.3.0"), -1);
    assert.equal(compareBridgeVersions("0.3.0-p2", "0.3.0-p1"), 1);
    assert.equal(compareBridgeVersions("0.3.0-p1", "0.3.0-p1"), 0);
    assert.equal(compareBridgeVersions("0.3.0-p10", "0.3.0-p9"), 1);
    assert.equal(compareBridgeVersions("1.0", "1.0.0"), null);
  });

  it("从 bridge.py 源码里读 BRIDGE_VERSION", () => {
    assert.equal(parseBridgeVersion('BRIDGE_VERSION = "1.2.3"\n'), "1.2.3");
    assert.equal(parseBridgeVersion("# BRIDGE_VERSION = \"1.2.3\"\n"), null);
  });
});
