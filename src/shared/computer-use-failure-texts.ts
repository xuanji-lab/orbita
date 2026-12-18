/**
 * 设置页 IPC 失败 / 指引的结构化结果 → 当前语言文案（H5 阶段 1）。
 *
 * 主进程只回 `code + detail/params`；主进程内部（auto-start / 日志）与 renderer 都从这里取句子，
 * 保证两边对同一 code 的文案一致，且切语言只需重算、不重取主进程旧句。
 *
 * 纯函数 + 纯数据：不 import node 内置、不 import electron，renderer 直接加载。
 */
import type {
  ComputerUseFailure,
  ComputerUseIsolationReason,
  ComputerUseProbeGuidance,
  EmergencyStopError,
} from "./computer-use.ts";
import type { ComputerUseUiTexts } from "./computer-use-texts.ts";

/** 这些码旧界面会带出具体 detail；renderer 组句时把它作为次要信息追加，而不是只叫用户看日志。 */
const DETAIL_CODES: ReadonlySet<ComputerUseFailure["code"]> = new Set([
  "start-failed",
  "qemu-start-failed",
  "screenshot-failed",
  "unknown",
]);

/** 失败码 → 文案（追加 detail 后的最终文本）。 */
export function computerUseFailureText(failure: ComputerUseFailure, texts: ComputerUseUiTexts): string {
  const base = baseFailureText(failure, texts);
  if (!DETAIL_CODES.has(failure.code)) return base;
  const detail = failure.detail?.trim();
  return detail === undefined || detail === "" ? base : `${base}${texts.failureDetailSeparator}${detail}`;
}

/** 基础模板（不追加通用 detail；单独抽出来供包装函数使用） */
function baseFailureText(failure: ComputerUseFailure, texts: ComputerUseUiTexts): string {
  const { code, detail, params } = failure;
  const causeText = (): string => {
    if (params?.causeCode === undefined) return "";
    return computerUseFailureText({ code: params.causeCode, ...(params.causeDetail === undefined ? {} : { detail: params.causeDetail }) }, texts);
  };
  switch (code) {
    case "platform-darwin":
      return texts.guidancePlatformDarwin;
    case "platform-other":
      return texts.guidancePlatformOther;
    case "dev-backend-refusal":
      return texts.devBackendRefusal;
    case "backend-switch-stop-failed":
      return texts.backendSwitchStopFailed(params?.backend ?? "", causeText());
    case "bridge-integrity-refused":
      return texts.bridgeIntegrityRefused(params?.reason ?? "", detail ?? "");
    case "start-cancelled":
      return texts.startCancelled;
    case "start-failed":
    case "qemu-start-failed":
      return texts.startFailed;
    case "sandbox-already-starting":
      return texts.sandboxAlreadyStarting;
    case "sandbox-already-running":
      return texts.sandboxAlreadyRunning;
    case "sandbox-already-stopping":
      return texts.sandboxAlreadyStopping;
    case "bridge-exe-missing":
      return texts.bridgeExeMissing(detail ?? "");
    case "sandbox-exe-missing":
      return texts.sandboxExeMissing(detail ?? "");
    case "another-sandbox-running":
      return texts.anotherSandboxRunning(detail ?? "");
    case "sandbox-window-closed-early":
      return texts.sandboxWindowClosedEarly(detail ?? "");
    case "wsb-launch-failed":
      return texts.wsbLaunchFailed(detail ?? "");
    case "bridge-ready-timeout":
      return texts.bridgeReadyTimeout(params?.seconds ?? 0);
    case "bridge-ping-failed":
      return texts.isolationBridgePingFailed(detail ?? "");
    case "sandbox-leftover-vms":
      return texts.sandboxLeftoverVms(detail ?? texts.unknownPids);
    case "windows-only":
      return texts.isolationWindowsOnly(detail ?? "");
    case "probe-not-wired":
      return texts.isolationProbeNotWired;
    case "probe-failed":
      return texts.isolationProbeFailed(detail ?? "");
    case "probe-crash":
      return texts.probeCrashReason;
    case "node-too-old":
      return texts.nodeTooOld(detail ?? "");
    case "sdk-unavailable":
      return texts.isolationBackendUnavailable;
    case "native-load-failed":
      return texts.mxcNativeLoadFailed(detail ?? "");
    case "isolation-unavailable":
      return texts.isolationUnavailable;
    case "isolation-starting-or-stopping":
      return texts.isolationStartingOrStopping;
    case "isolation-reconcile-failed":
      return texts.isolationReleaseFailed(detail ?? texts.unknownError);
    case "isolation-bridge-no-announcement":
    case "isolation-bridge-timeout":
      return texts.isolationBridgeNoAnnouncement;
    case "isolation-bridge-ping-failed":
      return texts.isolationBridgePingFailed(detail ?? "");
    case "isolation-stop-failed":
      return texts.isolationStopSessionFailed(detail ?? "");
    case "isolation-release-failed":
      return texts.isolationReleaseFailed(detail ?? "");
    case "isolation-residue":
      return texts.isolationResidue(detail ?? "");
    case "qemu-starting":
      return texts.qemuStarting;
    case "qemu-stop-failed":
      return texts.qemuStopFailed(detail ?? "");
    case "qemu-vm-files-missing":
      return texts.qemuVmFilesMissing((params?.missing ?? []).join(texts.listSeparator));
    case "qemu-no-free-ports":
      return texts.qemuNoFreePorts(params?.range ?? "");
    case "qemu-spawn-no-pid":
      return texts.qemuSpawnNoPid;
    case "qemu-monitor-timeout":
      return texts.qemuMonitorTimeout;
    case "sandbox-not-running":
      return texts.sandboxNotRunningHint;
    case "sandbox-starting":
      return texts.sandboxStartingHint;
    case "sandbox-stopping":
      return texts.sandboxStoppingHint;
    case "sandbox-error-state":
      return texts.sandboxErrorStateHint;
    case "region-unsupported":
      return texts.screenshotRegionUnsupported;
    case "screenshot-failed":
      return texts.screenshotFailed;
    case "unknown":
    default:
      return texts.unknownError;
  }
}

/** 探测指引（有序原因码列表）→ 当前语言的逐条文案 */
export function computerUseProbeGuidanceLines(
  guidance: readonly ComputerUseProbeGuidance[],
  texts: ComputerUseUiTexts,
): string[] {
  return guidance.map((item) => {
    switch (item.code) {
      case "platform-darwin":
        return texts.guidancePlatformDarwin;
      case "platform-other":
        return texts.guidancePlatformOther;
      case "home-edition":
        return texts.guidanceHomeEdition;
      case "edition-unknown":
        return texts.guidanceEditionUnknown;
      case "sandbox-feature-disabled":
        return texts.guidanceSandboxFeatureDisabled;
      case "hypervisor-conflict":
        return texts.guidanceHypervisorConflict;
      case "virtualization-off":
        return texts.guidanceVirtualizationOff;
      case "probe-crash":
        return texts.probeCrashGuidance;
    }
  });
}

/** L2b 依赖检查原因 → 当前语言文案 */
export function computerUseIsolationReasonText(reason: ComputerUseIsolationReason, texts: ComputerUseUiTexts): string {
  return computerUseFailureText(reason, texts);
}

/** 急停热键错误 → 当前语言文案 */
export function emergencyStopErrorText(error: EmergencyStopError, texts: ComputerUseUiTexts): string {
  switch (error.code) {
    case "hotkey-taken":
      return texts.emergencyHotkeyTaken((error.attempts ?? []).join(" / "));
    case "register-threw": {
      const detail = error.detail?.trim();
      return detail === undefined || detail === ""
        ? texts.emergencyRegisterFailed
        : `${texts.emergencyRegisterFailed}${texts.failureDetailSeparator}${detail}`;
    }
    case "not-wired":
      return texts.emergencyNotWired;
  }
}
