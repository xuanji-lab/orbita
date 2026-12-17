/**
 * Windows 软件机（PR5-1）：feature flag 默认关、后端列表与能力谓词、资源常量、
 * 剪贴板命令常量与 Viewer 判别联合。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COMPUTER_USE_CLIPBOARD_MAX_CHARS,
  COMPUTER_USE_DEFAULT_BACKEND,
  COMPUTER_USE_WINDOWS_VM_ENV,
  WINDOWS_VM_CPU_CORES,
  WINDOWS_VM_DEFAULT_NAME,
  WINDOWS_VM_GUEST_BRIDGE_DIR,
  WINDOWS_VM_GUEST_OUT_DIR,
  WINDOWS_VM_HDD_GB,
  WINDOWS_VM_INSTANCE_BYTES,
  WINDOWS_VM_OVERHEAD_MB,
  WINDOWS_VM_RAM_MB,
  backendNetworkControl,
  computerUseBackendChoices,
  computerUseGuestCommands,
  isComputerUseBackend,
  windowsVmEnabled,
  windowsVmProbeSkeleton,
  type ComputerUseViewerResult,
  type WindowsVmProbe,
} from "./computer-use.ts";

describe("windows-vm feature flag", () => {
  it("缺席 / 空串 / 0 / off / 其它值都是关", () => {
    assert.equal(windowsVmEnabled({}), false);
    assert.equal(windowsVmEnabled({ [COMPUTER_USE_WINDOWS_VM_ENV]: "" }), false);
    assert.equal(windowsVmEnabled({ [COMPUTER_USE_WINDOWS_VM_ENV]: "0" }), false);
    assert.equal(windowsVmEnabled({ [COMPUTER_USE_WINDOWS_VM_ENV]: "off" }), false);
    assert.equal(windowsVmEnabled({ [COMPUTER_USE_WINDOWS_VM_ENV]: "enabled" }), false);
  });

  it("1 / true / yes / on 不分大小写、允许首尾空白都算开", () => {
    for (const value of ["1", "true", "TRUE", "yes", "Yes", "on", "ON", " on "]) {
      assert.equal(windowsVmEnabled({ [COMPUTER_USE_WINDOWS_VM_ENV]: value }), true, value);
    }
  });

  it("flag 关时后端列表与改动前逐项相同（三参数显式传 false）", () => {
    assert.deepEqual(computerUseBackendChoices(false, false, false), [
      { id: "wsb", experimental: false },
      { id: "isolation-session", experimental: false },
    ]);
    assert.deepEqual(computerUseBackendChoices(true, false, false), [
      { id: "wsb", experimental: false },
      { id: "isolation-session", experimental: false },
      { id: "qemu", experimental: true },
    ]);
    assert.deepEqual(computerUseBackendChoices(false, true, false), [
      { id: "wsb", experimental: false },
      { id: "isolation-session", experimental: false },
      { id: "microsandbox", experimental: true },
    ]);
  });

  it("打开时才追加 windows-vm，排在末尾且标实验", () => {
    assert.deepEqual(computerUseBackendChoices(false, false, true), [
      { id: "wsb", experimental: false },
      { id: "isolation-session", experimental: false },
      { id: "windows-vm", experimental: true },
    ]);
    assert.deepEqual(computerUseBackendChoices(true, true, true), [
      { id: "wsb", experimental: false },
      { id: "isolation-session", experimental: false },
      { id: "qemu", experimental: true },
      { id: "microsandbox", experimental: true },
      { id: "windows-vm", experimental: true },
    ]);
  });

  it("windows-vm 是可识别的 backend，但默认后端仍是 wsb", () => {
    assert.equal(isComputerUseBackend("windows-vm"), true);
    assert.equal(isComputerUseBackend("nope"), false);
    assert.equal(COMPUTER_USE_DEFAULT_BACKEND, "wsb");
  });

  it("网络控制谓词：windows-vm 断不了网（不宣称 enforced）", () => {
    assert.equal(backendNetworkControl("windows-vm"), "not-enforceable");
  });

  it("硬边界常量与 AppSandbox API 同口径", () => {
    assert.equal(WINDOWS_VM_RAM_MB, 4096);
    assert.equal(WINDOWS_VM_CPU_CORES, 2);
    assert.equal(WINDOWS_VM_HDD_GB, 64);
    assert.equal(WINDOWS_VM_OVERHEAD_MB, 512);
    assert.equal(WINDOWS_VM_INSTANCE_BYTES, (4096 + 512) * 1024 ** 2);
    assert.equal(WINDOWS_VM_DEFAULT_NAME, "orbita-windows");
    assert.equal(WINDOWS_VM_GUEST_BRIDGE_DIR, "C:\\orbita-bridge");
    assert.equal(WINDOWS_VM_GUEST_OUT_DIR, "C:\\orbita-out");
  });

  it("剪贴板命令是 additive 的两个名字，上限与 guest 桥同值", () => {
    assert.equal(computerUseGuestCommands.clipboardGet, "clipboard-get");
    assert.equal(computerUseGuestCommands.clipboardSet, "clipboard-set");
    assert.equal(COMPUTER_USE_CLIPBOARD_MAX_CHARS, 10_000);
  });

  it("Viewer 回执是判别联合：url / window / 失败三支先收窄再读", () => {
    const urlResult: ComputerUseViewerResult = { ok: true, url: "http://127.0.0.1:9/vnc", expiresAt: 1 };
    const windowResult: ComputerUseViewerResult = { ok: true, target: "window", expiresAt: 1 };
    const failed: ComputerUseViewerResult = { ok: false, error: "nope" };
    assert.equal(urlResult.ok && "url" in urlResult, true);
    assert.equal(windowResult.ok && "url" in windowResult, false);
    if (windowResult.ok && "target" in windowResult) assert.equal(windowResult.target, "window");
    assert.equal(failed.ok, false);
  });

  it("探测骨架字段齐全且 ready=false", () => {
    const probe: WindowsVmProbe = windowsVmProbeSkeleton("win32");
    assert.equal(probe.ready, false);
    assert.equal(probe.platform, "win32");
    assert.deepEqual(probe.blockers, []);
    assert.equal(probe.appsandbox.present, false);
    assert.equal(probe.template.present, false);
    assert.equal(probe.vm.name, WINDOWS_VM_DEFAULT_NAME);
    assert.equal(probe.bridge.localVersion, null);
    assert.equal(probe.ssh.sshExePath, "");
  });
});
