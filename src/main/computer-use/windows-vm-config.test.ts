/**
 * Windows 软件机 manifest 读取与路径解析：校验 schema / 模板 / bridge / health，
 * 未知字段向前兼容；环境变量隔离 home 与 host.json。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { readWindowsVmManifest, windowsVmPaths } from "./windows-vm-config.ts";

function validManifest(): Record<string, unknown> {
  return {
    schema: 1,
    name: "orbita-windows-ltsc2024",
    appsandbox: {
      version: "0.1.15",
      apiVersion: "v1",
      exeSha256: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    template: {
      id: "template-0123456789abcdef",
      name: "orbita-windows-ltsc2024",
      guestOs: "windows11",
      edition: "Windows 11 IoT Enterprise LTSC 2024",
      build: "26100",
      ramMb: 4096,
      cpuCores: 2,
      hddGb: 64,
      testMode: true,
      sshEnabled: true,
      sshDeployKey: true,
    },
    iso: { sha256: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", file: "Win11LTSC.iso" },
    bridge: {
      version: "0.16.0",
      sha256: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    },
    health: { status: "passed", checkedAt: "2026-12-16T00:00:00.000Z", detail: "ok" },
  };
}

function writeManifest(dir: string, manifest: unknown): string {
  const file = path.join(dir, "manifest.json");
  fs.writeFileSync(file, typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  return file;
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "orbita-wvm-config-"));
}

describe("windowsVmPaths", () => {
  it("默认（Windows）：%APPDATA%\\orbita\\windows-vm 与 %ProgramData%\\AppSandbox\\host.json", () => {
    const paths = windowsVmPaths({
      env: {
        APPDATA: "C:\\Users\\u\\AppData\\Roaming",
        ProgramData: "C:\\ProgramData",
        SystemRoot: "C:\\Windows",
        ProgramFiles: "C:\\Program Files",
      },
      bridgeDir: "C:\\app\\guest-bridge\\bin",
    });
    assert.equal(paths.home, path.join("C:\\Users\\u\\AppData\\Roaming", "orbita", "windows-vm"));
    assert.equal(paths.manifest, path.join(paths.home, "manifest.json"));
    assert.equal(paths.hostJson, path.join("C:\\ProgramData", "AppSandbox", "host.json"));
    assert.equal(paths.sshExe, path.join("C:\\Windows", "System32", "OpenSSH", "ssh.exe"));
    assert.equal(paths.sshKey, path.join("C:\\ProgramData", "AppSandbox", "ssh", "id_appsandbox"));
    assert.equal(paths.sshKnownHosts, path.join("C:\\ProgramData", "AppSandbox", "ssh", "known_hosts"));
    assert.equal(paths.bridgeExe, path.join("C:\\app\\guest-bridge\\bin", "orbita-guest-bridge.exe"));
    assert.equal(paths.appsandboxExe, path.join("C:\\Program Files", "AppSandbox", "AppSandbox.exe"));
  });

  it("ORBITA_WINDOWS_VM_HOME / ORBITA_WINDOWS_VM_HOST_JSON 隔离测试路径", () => {
    const dir = tempDir();
    const home = path.join(dir, "home");
    const hostJson = path.join(dir, "fake-host.json");
    const paths = windowsVmPaths({
      env: {
        APPDATA: "C:\\Users\\u\\AppData\\Roaming",
        ProgramData: "C:\\ProgramData",
        ORBITA_WINDOWS_VM_HOME: home,
        ORBITA_WINDOWS_VM_HOST_JSON: hostJson,
      },
    });
    assert.equal(paths.home, home);
    assert.equal(paths.manifest, path.join(home, "manifest.json"));
    assert.equal(paths.hostJson, hostJson);
  });

  it("空串环境变量按未设处理", () => {
    const paths = windowsVmPaths({
      env: { APPDATA: "C:\\A", ProgramData: "C:\\P", ORBITA_WINDOWS_VM_HOME: "   ", ORBITA_WINDOWS_VM_HOST_JSON: "" },
    });
    assert.equal(paths.home, path.join("C:\\A", "orbita", "windows-vm"));
    assert.equal(paths.hostJson, path.join("C:\\P", "AppSandbox", "host.json"));
  });
});

describe("readWindowsVmManifest", () => {
  it("合法 manifest 解析成功（未知字段忽略）", () => {
    const dir = tempDir();
    const manifest = validManifest();
    manifest["futureField"] = { anything: true };
    const result = readWindowsVmManifest(writeManifest(dir, manifest));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.manifest.schema, 1);
    assert.equal(result.manifest.template.id, "template-0123456789abcdef");
    assert.equal(result.manifest.template.guestOs, "windows11");
    assert.equal(result.manifest.template.ramMb, 4096);
    assert.equal(result.manifest.bridge.version, "0.16.0");
    assert.equal(result.manifest.health.status, "passed");
    assert.equal(result.manifest.iso?.file, "Win11LTSC.iso");
  });

  it("iso 可缺省；edition / build 可缺省", () => {
    const dir = tempDir();
    const manifest = validManifest();
    delete manifest["iso"];
    const template = manifest["template"] as Record<string, unknown>;
    delete template["edition"];
    delete template["build"];
    const result = readWindowsVmManifest(writeManifest(dir, manifest));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.manifest.iso, undefined);
    assert.equal(result.manifest.template.edition, undefined);
  });

  it("缺文件：error=missing；坏 JSON：corrupt", () => {
    const dir = tempDir();
    const missing = readWindowsVmManifest(path.join(dir, "nope.json"));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error, "missing");

    const corrupt = readWindowsVmManifest(writeManifest(dir, "{not json"));
    assert.equal(corrupt.ok, false);
    if (!corrupt.ok) {
      assert.equal(corrupt.error, "corrupt");
      assert.match(corrupt.detail, /invalid JSON/);
    }
  });

  it("缺必填字段 / 类型不对：corrupt 且列字段", () => {
    const dir = tempDir();
    const manifest = validManifest();
    delete (manifest["template"] as Record<string, unknown>)["sshDeployKey"];
    const bridge = manifest["bridge"] as Record<string, unknown>;
    bridge["sha256"] = 42;
    const result = readWindowsVmManifest(writeManifest(dir, manifest));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error, "corrupt");
    assert.match(result.detail, /template\.sshDeployKey/);
    assert.match(result.detail, /bridge\.sha256/);
  });

  it("schema 不是 1：corrupt", () => {
    const dir = tempDir();
    const manifest = validManifest();
    manifest["schema"] = 2;
    const result = readWindowsVmManifest(writeManifest(dir, manifest));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, "corrupt");
      assert.match(result.detail, /schema/);
    }
  });

  it("health failed 仍能解析（由 probe 判阻断）；非 windows11 也照实解析", () => {
    const dir = tempDir();
    const manifest = validManifest();
    (manifest["template"] as Record<string, unknown>)["guestOs"] = "ubuntu2604lts";
    manifest["health"] = { status: "failed", checkedAt: "2026-12-16T00:00:00.000Z", detail: "uia failed" };
    const result = readWindowsVmManifest(writeManifest(dir, manifest));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.manifest.template.guestOs, "ubuntu2604lts");
    assert.equal(result.manifest.health.status, "failed");
    assert.equal(result.manifest.health.detail, "uia failed");
  });

  it("health 状态不认识：corrupt", () => {
    const dir = tempDir();
    const manifest = validManifest();
    manifest["health"] = { status: "maybe", checkedAt: "2026-12-16T00:00:00.000Z" };
    const result = readWindowsVmManifest(writeManifest(dir, manifest));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error, "corrupt");
  });

  it("哈希必须带 sha256: 前缀；bridge.version 只允许安全字符", () => {
    const dir = tempDir();
    const rawHash = validManifest();
    (rawHash["bridge"] as Record<string, unknown>)["sha256"] = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    const rawResult = readWindowsVmManifest(writeManifest(dir, rawHash));
    assert.equal(rawResult.ok, false);
    if (!rawResult.ok) {
      assert.equal(rawResult.error, "corrupt");
      assert.match(rawResult.detail, /bridge.sha256/);
    }
    const badVersion = validManifest();
    (badVersion["bridge"] as Record<string, unknown>)["version"] = "..\evil";
    const badVersionResult = readWindowsVmManifest(writeManifest(dir, badVersion));
    assert.equal(badVersionResult.ok, false);
    if (!badVersionResult.ok) {
      assert.equal(badVersionResult.error, "corrupt");
      assert.match(badVersionResult.detail, /bridge.version/);
    }
  });

  it("哈希必须是完整 sha256（63 位 / 非 hex 都拒）；health.checkedAt 必须是可解析时间", () => {
    const dir = tempDir();
    const shortHash = validManifest();
    (shortHash["iso"] as Record<string, unknown>)["sha256"] = `sha256:${"b".repeat(63)}`;
    const shortResult = readWindowsVmManifest(writeManifest(dir, shortHash));
    assert.equal(shortResult.ok, false);
    if (!shortResult.ok) {
      assert.equal(shortResult.error, "corrupt");
      assert.match(shortResult.detail, /iso/);
    }
    const badTime = validManifest();
    badTime["health"] = { status: "passed", checkedAt: "not-a-date", detail: "ok" };
    const timeResult = readWindowsVmManifest(writeManifest(dir, badTime));
    assert.equal(timeResult.ok, false);
    if (!timeResult.ok) {
      assert.equal(timeResult.error, "corrupt");
      assert.match(timeResult.detail, /health\.checkedAt/);
    }
  });

  it("template.adminUser 可选，记了就保留（只记用户名）", () => {
    const dir = tempDir();
    const manifest = validManifest();
    (manifest["template"] as Record<string, unknown>)["adminUser"] = "orbita";
    const result = readWindowsVmManifest(writeManifest(dir, manifest));
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.manifest.template.adminUser, "orbita");
  });

  it("iso 写了但字段不全：corrupt", () => {
    const dir = tempDir();
    const manifest = validManifest();
    manifest["iso"] = { sha256: "sha256:abc" };
    const result = readWindowsVmManifest(writeManifest(dir, manifest));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, "corrupt");
      assert.match(result.detail, /iso/);
    }
  });
});
