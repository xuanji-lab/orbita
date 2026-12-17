/**
 * 设置页 · Windows 软件机（PR5）视图派生测试：探测行、facts、启动置灰、
 * 网络行归因、停止确认、destroy 错误码与中英文案完整性。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  windowsVmProbeSkeleton,
  type WindowsVmBlockerCode,
  type WindowsVmProbe,
} from "../../../../shared/computer-use.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  allowNetworkRow,
  backendBlockedStartText,
  backendBlockedText,
  fallbackBackendChoices,
  sandboxFeatureInfoFor,
  sandboxFeatureLabelFor,
  sandboxStateInfoFor,
  stopConfirmFor,
  stoppingNoteFor,
  windowsVmBlocksStart,
  windowsVmFactLines,
  joinProbeLines,
  windowsVmOpErrorText,
  windowsVmProbeLines,
} from "./computer-use-view.ts";

const ALL_CODES: readonly WindowsVmBlockerCode[] = [
  "feature-disabled",
  "unsupported-platform",
  "appsandbox-missing",
  "appsandbox-unreachable",
  "appsandbox-auth",
  "appsandbox-version-mismatch",
  "appsandbox-capability-missing",
  "openssh-missing",
  "template-missing",
  "template-unhealthy",
  "template-not-windows11",
  "ssh-not-ready",
  "bridge-missing",
  "bridge-hash-mismatch",
  "bridge-version-mismatch",
  "vm-invalid-config",
  "insufficient-memory",
  "insufficient-disk",
  "insufficient-cpu",
  "instance-limit",
  "app-sandbox-error",
];

function readyProbe(overrides: Partial<WindowsVmProbe> = {}): WindowsVmProbe {
  const probe = windowsVmProbeSkeleton("win32");
  probe.ready = true;
  probe.appsandbox = {
    present: true,
    version: "0.1.15",
    apiVersion: "v1",
    exeSha256: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    expectedVersion: "0.1.15",
  };
  probe.template = {
    present: true,
    id: "template-0123456789abcdef",
    name: "orbita-windows-ltsc2024",
    ready: true,
    guestOs: "windows11",
    error: null,
  };
  probe.vm = {
    name: "orbita-windows",
    id: null,
    state: null,
    running: false,
    ramMb: null,
    cpuCores: null,
    hddGb: null,
  };
  probe.bridge = { localVersion: "0.16.0", localSha256: "sha256:bbbb", installedVersion: null };
  probe.ssh = { sshExePath: "C:\\Windows\\System32\\OpenSSH\\ssh.exe", keyPresent: true, sshState: null };
  return { ...probe, ...overrides };
}

describe("Windows 软件机 · 探测行与 facts", () => {
  test("ready=true 只回一行就绪；未探测回未探测；blocker 带原因码与事实", () => {
    for (const table of [zh, en]) {
      assert.deepEqual(windowsVmProbeLines(readyProbe(), table), [table.computerUse.windowsVmReady]);
      assert.deepEqual(windowsVmProbeLines(null, table), [table.computerUse.windowsVmNotProbed]);
    }
    const probe = readyProbe();
    probe.ready = false;
    probe.blockers.push({
      code: "appsandbox-missing",
      facts: { hostJsonPath: "C:\\ProgramData\\AppSandbox\\host.json" },
    });
    const zhLines = windowsVmProbeLines(probe, zh);
    assert.equal(zhLines.length, 1);
    assert.match(zhLines[0] ?? "", /AppSandbox/);
    assert.match(zhLines[0] ?? "", /host\.json/);
    const enLines = windowsVmProbeLines(probe, en);
    assert.match(enLines[0] ?? "", /AppSandbox/i);
    assert.doesNotMatch(enLines[0] ?? "", /[\u4e00-\u9fff]/);
  });

  test("英文探测行的括号与分隔符是半角（不泄漏中文标点）", () => {
    const probe = readyProbe();
    probe.ready = false;
    probe.blockers.push({
      code: "appsandbox-missing",
      facts: { hostJsonPath: "C:\\ProgramData\\AppSandbox\\host.json" },
    });
    const lines = windowsVmProbeLines(probe, en);
    assert.doesNotMatch(lines.join(""), /[（）；，]/);
    assert.match(lines[0] ?? "", / \(C:\\ProgramData\\AppSandbox\\host\.json\)$/);
    const zhLines = windowsVmProbeLines(probe, zh);
    assert.match(zhLines[0] ?? "", /（C:\\ProgramData\\AppSandbox\\host\.json）$/);
    assert.match(joinProbeLines(["a", "b"], en), /^a; b$/);
    assert.equal(joinProbeLines(["a", "b"], zh), "a；b");
    // 不靠对象身份：复制出来的表只要带稳定 lang 字段也按语言派生标点
    assert.equal(joinProbeLines(["a", "b"], { ...en }), "a; b");
    assert.equal(joinProbeLines(["a", "b"], { ...zh }), "a；b");
  });

  test("资源 blocker 的 facts 数字显示在设置页行里", () => {
    const probe = readyProbe();
    probe.ready = false;
    probe.blockers.push({ code: "insufficient-disk", facts: { freeGb: "10", requiredGb: "64" } });
    const enLines = windowsVmProbeLines(probe, en);
    assert.match(enLines[0] ?? "", /10 GB \/ 64 GB/);
    const mem = readyProbe();
    mem.ready = false;
    mem.blockers.push({ code: "insufficient-memory", facts: { hostRamMb: "2048", requiredMb: "4096" } });
    assert.match(windowsVmProbeLines(mem, en)[0] ?? "", /2048 MB \/ 4096 MB/);
  });

  test("facts 行：AppSandbox / 模板 / VM / bridge / SSH 的可复核事实", () => {
    const probe = readyProbe();
    probe.vm = {
      name: "orbita-windows",
      id: "vm-0123456789abcdef",
      state: "online",
      running: true,
      ramMb: 4096,
      cpuCores: 2,
      hddGb: 64,
    };
    probe.ssh.sshState = 4;
    const lines = windowsVmFactLines(probe, en);
    assert.equal(lines.length, 5);
    assert.match(lines[0] ?? "", /AppSandbox 0\.1\.15/);
    assert.match(lines[0] ?? "", /API v1/);
    assert.match(lines[1] ?? "", /template-0123456789abcdef/);
    assert.match(lines[2] ?? "", /orbita-windows.*online.*4096 MB \/ 2 vCPU \/ 64 GB/);
    assert.match(lines[3] ?? "", /0\.16\.0/);
    assert.match(lines[4] ?? "", /ssh\.exe/);
    for (const line of lines) assert.doesNotMatch(line, /[\u4e00-\u9fff]/);
    assert.deepEqual(windowsVmFactLines(null, zh), []);
  });
});

describe("Windows 软件机 · 启动闸门与错误文案", () => {
  test("只有拿到 ready=true 的探测才允许点启动", () => {
    assert.equal(windowsVmBlocksStart("microsandbox", null), false);
    assert.equal(windowsVmBlocksStart("windows-vm", undefined), true);
    assert.equal(windowsVmBlocksStart("windows-vm", null), true);
    const notReady = readyProbe({ ready: false });
    assert.equal(windowsVmBlocksStart("windows-vm", notReady), true);
    assert.equal(windowsVmBlocksStart("windows-vm", readyProbe()), false);
  });

  test("destroy 错误映射：已知 blocker code 用 blocker 文案，操作码用 opErrors，facts 括注", () => {
    const noDisplay = windowsVmOpErrorText("appsandbox-missing", { hostJsonPath: "C:\\host.json" }, en);
    assert.match(noDisplay, /AppSandbox/);
    assert.match(noDisplay, /host\.json/);
    const notFound = windowsVmOpErrorText("not-found", { name: "orbita-windows" }, zh);
    assert.match(notFound, /找不到/);
    assert.match(notFound, /orbita-windows/);
    const failed = windowsVmOpErrorText("destroy-failed", { detail: "boom" }, en);
    assert.match(failed, /Deleting the Windows VM failed/);
    assert.match(failed, /boom/);
  });

  test("后端被门挡住 / 能力卡 / 状态行 / 停止确认 / 停止说明 / 网络行都按 windows-vm 分支", () => {
    for (const table of [zh, en]) {
      assert.equal(backendBlockedText("windows-vm", table), table.computerUse.backendWindowsVmBlocked);
      assert.equal(backendBlockedStartText("windows-vm", table), table.computerUse.backendWindowsVmBlockedStart);
      assert.equal(sandboxFeatureLabelFor("windows-vm", table), table.computerUse.sandboxFeatureWindowsVm);
      assert.equal(sandboxFeatureInfoFor("windows-vm", table), table.computerUse.sandboxFeatureInfoWindowsVm);
      assert.equal(sandboxStateInfoFor("windows-vm", table), table.computerUse.sandboxStateInfoWindowsVm);
      assert.equal(stopConfirmFor("windows-vm", table), table.computerUse.stopConfirmWindowsVm);
      assert.equal(stoppingNoteFor("stopping", "windows-vm", table), table.computerUse.stoppingNoteWindowsVm);
      const network = allowNetworkRow("windows-vm", table);
      assert.equal(network.editable, false);
      if (!network.editable) {
        assert.equal(network.reason, table.computerUse.allowNetworkLockedWindowsVm);
        assert.equal(network.info, table.computerUse.allowNetworkInfoLockedWindowsVm);
      }
    }
    const zhNetwork = allowNetworkRow("windows-vm", zh);
    if (!zhNetwork.editable) assert.match(zhNetwork.reason, /断不了|虚拟网络/);
  });

  test("后端列表拉取失败回退：windows-vm 已启用（非 feature-disabled）时补进列表", () => {
    const enabled = readyProbe();
    assert.deepEqual(
      fallbackBackendChoices(null, enabled).map((choice) => choice.id),
      ["wsb", "isolation-session", "windows-vm"],
    );
    const disabled = readyProbe({ ready: false });
    disabled.blockers.push({ code: "feature-disabled", facts: {} });
    assert.deepEqual(
      fallbackBackendChoices(null, disabled).map((choice) => choice.id),
      ["wsb", "isolation-session"],
    );
    assert.deepEqual(
      fallbackBackendChoices(null).map((choice) => choice.id),
      ["wsb", "isolation-session"],
    );
  });
});

describe("Windows 软件机 · 中英文案完整", () => {
  test("所有 blocker code 与 op 错误在两份表里都有非空文案；英文无 CJK", () => {
    for (const code of ALL_CODES) {
      const zhText = zh.computerUse.windowsVmBlockers[code];
      const enText = en.computerUse.windowsVmBlockers[code];
      assert.ok(typeof zhText === "string" && zhText.length > 0, `zh missing ${code}`);
      assert.ok(typeof enText === "string" && enText.length > 0, `en missing ${code}`);
      assert.doesNotMatch(enText, /[\u4e00-\u9fff]/, `en blocker ${code} has CJK`);
    }
    for (const code of [
      "argument-invalid",
      "not-found",
      "start-failed",
      "stop-failed",
      "upload-failed",
      "download-failed",
      "destroy-failed",
    ] as const) {
      assert.ok(zh.computerUse.windowsVmOpErrors[code].length > 0);
      assert.ok(en.computerUse.windowsVmOpErrors[code].length > 0);
      assert.doesNotMatch(en.computerUse.windowsVmOpErrors[code], /[\u4e00-\u9fff]/);
    }
  });

  test("硬边界与 Viewer 文案：两语言都有 4 GB / 64 GB / 25–40 GB 与外部 AppSandbox 说明，英文不夹中文", () => {
    for (const table of [zh, en]) {
      const boundary = table.computerUse.windowsVmHardBoundary;
      assert.match(boundary, /AppSandbox/);
      assert.match(boundary, /4 GB/);
      assert.match(boundary, /64 GB/);
      assert.match(boundary, /25–40 GB/);
      assert.match(table.computerUse.windowsVmInstallGuide, /AppSandbox/);
    }
    for (const key of [
      "windowsVmProbe",
      "windowsVmProbeInfo",
      "windowsVmReady",
      "windowsVmNotProbed",
      "windowsVmProbing",
      "windowsVmReprobe",
      "windowsVmViewer",
      "windowsVmViewerFailed",
      "windowsVmHardBoundary",
      "windowsVmInstallGuide",
      "windowsVmDestroy",
      "windowsVmDestroyInfo",
      "windowsVmDestroyConfirm",
      "windowsVmDestroyConfirmAction",
      "windowsVmDestroyFailed",
      "backendWindowsVmBlocked",
      "backendWindowsVmBlockedStart",
      "sandboxFeatureWindowsVm",
      "sandboxFeatureInfoWindowsVm",
      "sandboxStateInfoWindowsVm",
      "stopConfirmWindowsVm",
      "stoppingNoteWindowsVm",
      "allowNetworkLockedWindowsVm",
      "allowNetworkInfoLockedWindowsVm",
    ] as const) {
      const text = en.computerUse[key] as unknown;
      assert.ok(typeof text === "string" && text.length > 0, `en key ${key}`);
      assert.doesNotMatch(text as string, /[\u4e00-\u9fff]/, `en key ${key} has CJK`);
    }
  });

  test("facts 构造器：英文界面不出现中文，数字/版本原样拼出", () => {
    const lines = windowsVmFactLines(readyProbe(), en);
    assert.match(lines[2] ?? "", /orbita-windows/);
    for (const line of lines) assert.doesNotMatch(line, /[\u4e00-\u9fff]/);
    const zhLines = windowsVmFactLines(readyProbe(), zh);
    assert.match(zhLines[0] ?? "", /AppSandbox/);
  });
});
