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
import {
  microsandboxPaths,
  parseDoctorHypervisor,
  probeWhp,
  snapshotListed,
  type MicrosandboxPaths,
  type MsbResult,
  type MsbRunner,
} from "./microsandbox-msb.ts";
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

/**
 * ORBITA_MSB_HOME 是**整套隔离**（2026-12-13 首期验收）。
 *
 * 只换 `home` 的时候，验收 / 冒烟会话照样把 Registry 与诊断写进产品的
 * `%APPDATA%\orbita\microsandbox`：两个进程各写一份对账结论，界面上就会出现「我没建过
 * 这台」的行。这条测试把「root / home / templates 一起跟」钉住。
 */
describe("microsandboxPaths：ORBITA_MSB_HOME 隔离整套状态目录", () => {
  const appData = path.join(os.tmpdir(), "orbita-paths-appdata");

  it("设了 ORBITA_MSB_HOME：root / home / templates 都在隔离目录下，bin 仍留在产品根", () => {
    const iso = path.join(os.tmpdir(), "orbita-paths-iso");
    const paths = microsandboxPaths({
      appDataDir: appData,
      env: { ORBITA_MSB_HOME: iso },
    });
    assert.equal(paths.root, iso, "Registry / diagnostics 的落点必须跟着走");
    assert.equal(paths.home, iso);
    assert.equal(paths.templatesDir, path.join(iso, "templates"));
    assert.equal(paths.templateManifest, path.join(iso, "templates", "orbita-linux-desktop", "manifest.json"));
    assert.equal(paths.binDir, path.join(appData, "orbita", "microsandbox", "bin"));
    assert.equal(paths.msb, path.join(appData, "orbita", "microsandbox", "bin", "msb.exe"));
  });

  it("ORBITA_MSB_PATH 单独设：只换二进制，状态目录仍是产品路径", () => {
    const msb = path.join(os.tmpdir(), "phase0", "msb.exe");
    const paths = microsandboxPaths({ appDataDir: appData, env: { ORBITA_MSB_PATH: msb } });
    assert.equal(paths.msb, msb);
    assert.equal(paths.libkrunfw, path.join(os.tmpdir(), "phase0", "libkrunfw.dll"));
    assert.equal(paths.root, path.join(appData, "orbita", "microsandbox"));
    assert.equal(paths.home, path.join(appData, "orbita", "microsandbox", "msb-home"));
  });

  it("空串 / 全空白按没设处理（PowerShell 里 $env:X=\"\" 很常见）", () => {
    for (const value of ["", "   "]) {
      const paths = microsandboxPaths({ appDataDir: appData, env: { ORBITA_MSB_HOME: value } });
      assert.equal(paths.root, path.join(appData, "orbita", "microsandbox"), JSON.stringify(value));
      assert.equal(paths.home, path.join(appData, "orbita", "microsandbox", "msb-home"));
    }
  });
});

/**
 * WHP 探测（2026-12-13 首期验收 F2：原来只认 8s 超时的 WMI 查询，本机实测 6.5–29s，
 * 于是每次都是 whp-unknown、microsandbox 一台都起不来）。
 *
 * 现在的顺序：dll 存在性 → `msb doctor`（实测 64ms）→ PowerShell 回退（25s）。
 */
describe("probeWhp：优先 msb doctor，回退 PowerShell", () => {
  const dllPresent = () => true;
  const dllMissing = () => false;
  const doctorReply = (stdout: string, ok = true): MsbResult => ({
    ok,
    code: ok ? 0 : 1,
    stdout,
    stderr: "",
    timedOut: false,
    ms: 5,
  });
  const doctorRunner = (reply: MsbResult, calls: string[][] = []): MsbRunner => ({
    async run(args) {
      calls.push([...args]);
      return reply;
    },
  });

  it("doctor 打 ✓：enabled，且不再跑 PowerShell", async () => {
    let powershell = 0;
    const verdict = await probeWhp({
      platform: "win32",
      present: dllPresent,
      runner: doctorRunner(doctorReply("  • Platform            Windows x86_64\n  ✓ Hypervisor          Windows Hypervisor Platform\n")),
      runPowerShell: async () => {
        powershell += 1;
        return null;
      },
    });
    assert.equal(verdict, "enabled");
    assert.equal(powershell, 0, "doctor 已经给了答案，不该再等一条 10–29s 的 WMI");
  });

  it("doctor 打 ✗：disabled", async () => {
    const verdict = await probeWhp({
      platform: "win32",
      present: dllPresent,
      runner: doctorRunner(doctorReply("  ✗ Hypervisor          Windows Hypervisor Platform\n")),
      runPowerShell: async () => "1",
    });
    assert.equal(verdict, "disabled");
  });

  it("doctor 跑不起来：回退 PowerShell（InstallState=1 → enabled）", async () => {
    const verdict = await probeWhp({
      platform: "win32",
      present: dllPresent,
      runner: doctorRunner(doctorReply("spawn msb ENOENT", false)),
      runPowerShell: async () => "1\n",
    });
    assert.equal(verdict, "enabled");
  });

  it("两路都读不出来：unknown（不猜成 enabled）", async () => {
    const verdict = await probeWhp({
      platform: "win32",
      present: dllPresent,
      runner: doctorRunner(doctorReply("no hypervisor line", true)),
      runPowerShell: async () => null,
    });
    assert.equal(verdict, "unknown");
  });

  it("WinHvPlatform.dll 不在：disabled，doctor 都不问", async () => {
    const calls: string[][] = [];
    const verdict = await probeWhp({
      platform: "win32",
      present: dllMissing,
      runner: doctorRunner(doctorReply("✓ Hypervisor"), calls),
    });
    assert.equal(verdict, "disabled");
    assert.deepEqual(calls, []);
  });

  it("powershell: false（msb 都不在）：直接 unknown，不等那条 10–29s 的查询", async () => {
    let powershell = 0;
    const verdict = await probeWhp({
      platform: "win32",
      present: dllPresent,
      runner: doctorRunner(doctorReply("spawn msb ENOENT", false)),
      powershell: false,
      runPowerShell: async () => {
        powershell += 1;
        return "1";
      },
    });
    assert.equal(verdict, "unknown");
    assert.equal(powershell, 0);
  });

  it("非 Windows：unknown", async () => {
    assert.equal(await probeWhp({ platform: "darwin", present: dllPresent }), "unknown");
  });

  it("parseDoctorHypervisor：认勾 / 认叉，认不出回 null", () => {
    assert.equal(parseDoctorHypervisor("  ✓ Hypervisor  Windows Hypervisor Platform"), "enabled");
    assert.equal(parseDoctorHypervisor("  × Hypervisor  Windows Hypervisor Platform"), "disabled");
    assert.equal(parseDoctorHypervisor("  • Hypervisor  Windows Hypervisor Platform"), null);
    assert.equal(parseDoctorHypervisor("  ✓ libkrunfw  C:\bin\libkrunfw.dll"), null);
  });
});
