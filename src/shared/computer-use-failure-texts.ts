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
    case "isolation-bridge-exe-missing":
      return texts.isolationBridgeExeMissing(detail ?? "");
    case "isolation-workspace-write-failed":
      return texts.isolationWorkspaceWriteFailed(params?.path ?? "", detail ?? "");
    case "isolation-no-workspace":
      return texts.isolationNoWorkspace;
    case "mxc-provision-incomplete":
      return texts.mxcProvisionIncomplete;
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
    case "guest-timeout": {
      const command = params?.action ?? "";
      const timeoutMs = params?.timeoutMs ?? 0;
      const budget = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
      return command.startsWith("cdp-")
        ? texts.guestBrowserTimeout(command, budget)
        : texts.guestDesktopTimeout(command, budget);
    }
    case "guest-protocol-error": {
      const variant = params?.variant ?? "";
      const command = params?.action ?? "";
      const detail = failure.detail ?? "";
      switch (variant) {
        case "window-shot-shape":
          return texts.bridgeWindowShotShape;
        case "window-list-shape":
          return texts.bridgeWindowListShape;
        case "uia-list-hwnd":
          return texts.bridgeUiaListHwnd;
        case "uia-list-items":
          return texts.bridgeUiaListItems;
        case "uia-list-generation":
          return texts.bridgeUiaListGeneration;
        case "uia-act-hwnd":
          return texts.bridgeUiaActHwnd;
        case "uia-act-action":
          return texts.bridgeUiaActAction;
        case "uia-act-pattern":
          return texts.bridgeUiaActPattern;
        case "ping-shape":
          return texts.bridgePingShape;
        case "shot-shape":
          return texts.bridgeShotShape;
        case "jpeg-missing":
          return texts.bridgeJpegMissing(command);
        case "jpeg-field-missing":
          return texts.bridgeJpegFieldMissing(command);
        case "jpeg-name-invalid":
          return texts.bridgeJpegNameInvalid(detail);
        case "jpeg-file-missing":
          return texts.bridgeJpegFileMissing;
        default:
          return detail;
      }
    }
    case "guest-transport-error":
      return texts.tcpChannelBroke(params?.action ?? "", detail ?? "");
    case "isolation-no-pointer":
      return texts.isolationNoPointer;
    case "clipboard-disabled":
      return texts.clipboardDisabled;
    case "sandbox-files-unsupported":
      return texts.sandboxFilesUnsupported;
    case "browser-too-many":
      return texts.tooManyBrowsers(params?.max ?? 0);
    case "browser-no-page":
      return texts.browserNoPage;
    case "browser-upload-not-found":
      return texts.browserUploadNotFound(params?.path ?? "");
    case "browser-upload-not-file":
      return texts.browserUploadNotFile(params?.path ?? "");
    case "browser-upload-empty":
      return texts.browserUploadEmpty(params?.path ?? "");
    case "browser-upload-bad-name":
      return texts.browserUploadBadName(params?.path ?? "");
    case "browser-upload-outside":
      return texts.browserUploadOutside(params?.path ?? "");
    case "browser-upload-forbidden":
      return texts.browserUploadForbidden(params?.path ?? "");
    case "browser-shot-shape":
      return texts.browserShotShape;
    case "qemu-unsupported":
      if (params?.capability === "windowShot") return texts.qemuRefuseWindowShot;
      if (params?.capability === "cdp") return texts.qemuRefuseCdp;
      return texts.qemuRefuseUia;
    case "qemu-bad-arguments":
      if (params?.command === "type") return texts.qemuTypeEmpty;
      if (params?.command === "key") return texts.qemuKeyEmpty;
      if (params?.command === "scroll") return texts.qemuScrollMissing;
      return texts.qemuClickMissing;
    case "qemu-unknown-command":
      return texts.qemuUnknownCommand(params?.command ?? "", (params?.supported ?? []).join(" / "));
    case "qemu-list-failed":
      return texts.qemuListFailed;
    case "qemu-window-list-shape":
      return texts.qemuWindowListShape;
    case "qemu-guest-unreachable":
      return texts.qemuGuestUnreachable(params?.port ?? 0, detail ?? "");
    case "qemu-guest-timeout":
      return texts.qemuGuestTimeout(params?.timeoutMs ?? 0, params?.port ?? 0);
    case "qemu-guest-http":
      return texts.qemuGuestHttp(params?.status ?? 0, params?.port ?? 0);
    case "qemu-guest-not-json":
      return texts.qemuGuestNotJson(params?.snippet ?? "");
    case "qemu-guest-not-object":
      return texts.qemuGuestNotObject;
    case "qemu-guest-refused":
      return detail === undefined || detail === "" ? texts.qemuGuestRefusedNoReason : detail;
    case "qemu-shot-http":
      return texts.qemuShotHttp(params?.status ?? 0);
    case "qemu-no-shot":
      return texts.qemuNoShot(detail ?? "");
    case "qemu-shot-bad-png":
      return texts.qemuShotBadPng;
    case "qemu-wait-cancelled":
      return texts.qemuWaitCancelled;
    case "qemu-wait-timeout": {
      const last =
        params?.causeCode === undefined
          ? texts.qemuWaitNotTried
          : computerUseFailureText(
              {
                code: params.causeCode,
                ...(params.causeDetail === undefined ? {} : { detail: params.causeDetail }),
              },
              texts,
            );
      return texts.qemuWaitTimeout(params?.seconds ?? 0, last);
    }
    case "qemu-desktop-wrong-size":
      return texts.qemuDesktopWrongSize;
    case "qemu-desktop-not-up":
      return texts.qemuDesktopNotUp;
    case "qemu-pointer-failed":
      switch (params?.variant) {
        case "closed":
          return texts.rfbClosed;
        case "unreachable":
          return texts.rfbUnreachable(params?.port ?? 0);
        case "not-rfb":
          return texts.rfbNotRfb(detail ?? "");
        case "refused":
          return texts.rfbRefused;
        case "auth-types":
          return texts.rfbAuthTypes(detail ?? "");
        case "none-rejected":
          return texts.rfbNoneRejected;
        default:
          return detail ?? texts.unknownError;
      }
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
