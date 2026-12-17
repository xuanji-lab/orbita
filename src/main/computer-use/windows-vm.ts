/**
 * Windows 软件机（AppSandbox 外部服务）的 SandboxProvider。
 *
 * 职责边界：
 *   - AppSandbox 只做 VM 外壳：创建/启动/停止/删除、模板、VDD 显示、文件传输、SSH；
 *   - 像素 / UIA / CDP / 截图 / 窗口 / 剪贴板全部走 guest 里同一份 orbita-guest-bridge.exe，
 *     经 SSH `-L` 隧道 + `GuestBridgeTcpClient` 下发（协议与 WSB 完全同构）；
 *   - 文件上传/下载走 AppSandbox file_transfer（宿主暂存 ↔ C:\orbita-out），再交给 guest bridge；
 *   - 单台共享机（desktopScope: "shared"），桌面租约键固定全局独占。
 *
 * 不自动下载/安装 AppSandbox、不自动提权、不改防火墙；start 失败清理本次隧道与本地端口，
 * 若是本次 freshly create 的 VM 只停不删（25–40 GB 磁盘留给用户明确 destroy）。
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  COMPUTER_USE_DESKTOP_KEY,
  WINDOWS_VM_CPU_CORES,
  WINDOWS_VM_DEFAULT_NAME,
  WINDOWS_VM_HDD_GB,
  WINDOWS_VM_RAM_MB,
  computerUseGuestCommands,
  computerUseGuestTimeoutMs,
  mergeGuestAllowExe,
  parseComputerUseAdmission,
  parseComputerUseDelivery,
  parseComputerUseEvidence,
  type ComputerUseCaptureInfo,
  type ComputerUseDelivery,
  type ComputerUseGuestCommand,
  type ComputerUseScreenshotResult,
  type ComputerUseStartResult,
  type ComputerUseStopResult,
  type ComputerUseUiaActReply,
  type ComputerUseUiaActResult,
  type ComputerUseUiaAction,
  type ComputerUseUiaItem,
  type ComputerUseUiaListReply,
  type ComputerUseUiaListResult,
  type ComputerUseUiaRemovedItem,
  type ComputerUseViewerResult,
  type ComputerUseWindowInfo,
  type ComputerUseWindowListResult,
  type ComputerUseWindowShotResult,
  type SandboxState,
  type SandboxStatus,
  type WindowsVmErrorCode,
  type WindowsVmOpResult,
  type WindowsVmProbe,
} from "../../shared/computer-use.ts";
import type { ComputerUseUiAction } from "../../shared/computer-use-texts.ts";
import { AppsandboxClient, AppsandboxClientError, type AppsandboxSshInfo, type AppsandboxVm } from "./appsandbox-client.ts";
import {
  GuestBridgeTcpClient,
  GuestBridgeTcpError,
  type GuestBridgeTcpClientLike,
} from "./guest-bridge-tcp.ts";
import { clampMaxWidth } from "./sandbox.ts";
import { sandboxNotRunningText, sandboxReadinessError, type SandboxCapabilities } from "./provider.ts";
import { cuTexts } from "./ui-language.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";
import { readWindowsVmManifest, type WindowsVmPaths } from "./windows-vm-config.ts";
import {
  WindowsVmBridgeManager,
  errorTextOf,
  type TunnelHandle,
  type WindowsVmBridgePort,
} from "./windows-vm-bridge.ts";

export const WINDOWS_VM_CAPABILITIES: SandboxCapabilities = {
  gui: true,
  realPointer: true,
  screenshot: true,
  windows: true,
  uia: true,
  evidence: "value",
  cdp: true,
  sandboxFiles: true,
  desktopScope: "shared",
  snapshot: "none",
};

export interface WindowsVmProviderDeps {
  paths: WindowsVmPaths;
  /** 只读探测（运行时 start 闸门与 provider 启动前复核共用） */
  probe: () => Promise<WindowsVmProbe>;
  client?: AppsandboxClient;
  bridge?: WindowsVmBridgePort;
  createTcpClient?: (target: { host: string; port: number; token: string }) => GuestBridgeTcpClientLike;
  onStatus?: (status: SandboxStatus) => void;
  log?: (message: string) => void;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onlineTimeoutMs?: number;
  onlinePollMs?: number;
  stopTimeoutMs?: number;
  stopPollMs?: number;
  tunnelPingRetries?: number;
  tunnelPingRetryMs?: number;
  guestTimeoutMs?: number;
  fileTransferTimeoutMs?: number;
  fileTransferPollMs?: number;
  displayReadyTimeoutMs?: number;
  displayPollMs?: number;
  allowedApps?: () => string[] | Promise<string[]>;
  hostTempRoot?: string;
}

const GUEST_UPLOAD_PREFIX = "C:\\orbita-out\\upload\\";
const GUEST_DOWNLOAD_PREFIX = "C:\\orbita-out\\downloads\\";

/** 主进程内部的结构化失败：只带原因码 + 事实，不给用户拼句子 */
class WindowsVmFailureError extends Error {
  readonly code: WindowsVmErrorCode;
  readonly facts: Record<string, string>;

  constructor(code: WindowsVmErrorCode, facts: Record<string, string> = {}) {
    super(code);
    this.name = "WindowsVmFailureError";
    this.code = code;
    this.facts = facts;
  }
}

function guestFailure(
  code: WindowsVmErrorCode,
  facts: Record<string, string> = {},
): { ok: false; error: string; code: WindowsVmErrorCode; facts: Record<string, string> } {
  return { ok: false, error: code, code, facts };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 统一把抛出物归一成 { code, facts, text }：结构化错误逐层保留 code+facts，普通错误按 fallback 打包 */
function normalizeProviderFailure(
  cause: unknown,
  fallbackCode: WindowsVmErrorCode,
  fallbackFacts: Record<string, string> = {},
): { code: WindowsVmErrorCode; facts: Record<string, string>; text: string } {
  if (cause instanceof WindowsVmFailureError) {
    return { code: cause.code, facts: cause.facts, text: errorTextOf(cause) };
  }
  if (cause instanceof AppsandboxClientError) {
    return { code: cause.code as WindowsVmErrorCode, facts: cause.facts, text: errorTextOf(cause) };
  }
  const text = errorTextOf(cause);
  return { code: fallbackCode, facts: { ...fallbackFacts, detail: text.slice(0, 240) }, text };
}

function sleepDefault(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function captureFrom(resp: Record<string, unknown>): ComputerUseCaptureInfo | undefined {
  const maskedRegions = resp["maskedRegions"];
  if (typeof maskedRegions !== "number" || !Number.isFinite(maskedRegions) || maskedRegions < 0) return undefined;
  return {
    maskedRegions: Math.round(maskedRegions),
    maskListed: resp["maskListed"] === true,
    maskStale: resp["maskStale"] === true,
    maskCacheAgeMs: numberOr(resp["maskCacheAgeMs"], -1),
    userTyping: resp["userTyping"] === true,
  };
}

function deferredOf(resp: Record<string, unknown>): { yielded?: boolean; waitedMs?: number } {
  if (resp["yielded"] !== true) return {};
  return { yielded: true, ...(typeof resp["waitedMs"] === "number" ? { waitedMs: resp["waitedMs"] } : {}) };
}

function shapeScreenshot(jpeg: Uint8Array | undefined, resp: Record<string, unknown>): {
  jpeg: Uint8Array;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
  capture?: ComputerUseCaptureInfo;
} {
  if (jpeg === undefined || jpeg.length === 0) throw new Error(cuTexts().bridgeShotShape);
  const nativeWidth = resp["nativeWidth"];
  const nativeHeight = resp["nativeHeight"];
  const width = resp["width"];
  const height = resp["height"];
  if (
    typeof nativeWidth !== "number" ||
    typeof nativeHeight !== "number" ||
    nativeWidth <= 0 ||
    nativeHeight <= 0 ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error(cuTexts().bridgeShotShape);
  }
  const capture = captureFrom(resp);
  return {
    jpeg,
    width,
    height,
    nativeWidth,
    nativeHeight,
    ...(capture === undefined ? {} : { capture }),
  };
}

function shapeWindowShot(
  jpeg: Uint8Array | undefined,
  resp: Record<string, unknown>,
): {
  jpeg: Uint8Array;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
  hwnd: number;
  title: string;
  restoredFromMinimized: boolean;
  capture?: ComputerUseCaptureInfo;
} {
  const nativeWidth = resp["nativeWidth"];
  const nativeHeight = resp["nativeHeight"];
  const width = resp["width"];
  const height = resp["height"];
  const hwnd = resp["hwnd"];
  const title = resp["title"];
  if (
    jpeg === undefined ||
    jpeg.length === 0 ||
    typeof nativeWidth !== "number" ||
    typeof nativeHeight !== "number" ||
    nativeWidth <= 0 ||
    nativeHeight <= 0 ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    width <= 0 ||
    height <= 0 ||
    typeof hwnd !== "number" ||
    hwnd <= 0 ||
    typeof title !== "string"
  ) {
    throw new Error(cuTexts().bridgeWindowShotShape);
  }
  const capture = captureFrom(resp);
  return {
    jpeg,
    width,
    height,
    nativeWidth,
    nativeHeight,
    hwnd,
    title,
    restoredFromMinimized: resp["restoredFromMinimized"] === true,
    ...(capture === undefined ? {} : { capture }),
  };
}

function shapeWindowList(resp: Record<string, unknown>): ComputerUseWindowInfo[] {
  const list = resp["windows"];
  if (!Array.isArray(list)) throw new Error(cuTexts().bridgeWindowListShape);
  const windows: ComputerUseWindowInfo[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const hwnd = item["hwnd"];
    const title = item["title"];
    if (typeof hwnd !== "number" || hwnd <= 0 || typeof title !== "string") continue;
    windows.push({
      hwnd,
      title,
      process: typeof item["process"] === "string" ? item["process"] : "",
      className: typeof item["className"] === "string" ? item["className"] : "",
      x: numberOr(item["x"], 0),
      y: numberOr(item["y"], 0),
      w: numberOr(item["w"], 0),
      h: numberOr(item["h"], 0),
      minimized: item["minimized"] === true,
      visible: item["visible"] !== false,
    });
  }
  return windows;
}

const UIA_REF_TOKEN = /^g[1-9][0-9]*:r[1-9][0-9]*$/;
const UIA_ACTIONS: readonly string[] = ["invoke", "setValue", "selection"];

function shapeUiaList(resp: Record<string, unknown>): ComputerUseUiaListReply {
  const hwnd = resp["hwnd"];
  if (typeof hwnd !== "number" || hwnd <= 0) throw new Error(cuTexts().bridgeUiaListHwnd);
  const windowRaw = resp["window"];
  const window =
    isRecord(windowRaw)
      ? { title: stringOr(windowRaw["title"], ""), className: stringOr(windowRaw["className"], "") }
      : { title: "", className: "" };
  const list = resp["items"];
  if (!Array.isArray(list)) throw new Error(cuTexts().bridgeUiaListItems);
  const generation = resp["generation"];
  if (typeof generation !== "number" || !Number.isInteger(generation) || generation <= 0) {
    throw new Error(cuTexts().bridgeUiaListGeneration);
  }
  const items: ComputerUseUiaItem[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const ref = entry["ref"];
    if (typeof ref !== "string" || !UIA_REF_TOKEN.test(ref)) continue;
    const patterns: string[] = [];
    if (Array.isArray(entry["patterns"])) {
      for (const pattern of entry["patterns"]) {
        if (typeof pattern === "string" && pattern !== "") patterns.push(pattern);
      }
    }
    const item: ComputerUseUiaItem = {
      ref,
      stableId: stringOr(entry["stableId"], ""),
      name: stringOr(entry["name"], ""),
      controlType: stringOr(entry["controlType"], ""),
      automationId: stringOr(entry["automationId"], ""),
      className: stringOr(entry["className"], ""),
      x: numberOr(entry["x"], 0),
      y: numberOr(entry["y"], 0),
      w: numberOr(entry["w"], 0),
      h: numberOr(entry["h"], 0),
      patterns,
      enabled: entry["enabled"] !== false,
      offscreen: entry["offscreen"] === true,
      isPassword: entry["isPassword"] === true,
    };
    if (entry["change"] === "added" || entry["change"] === "changed") {
      item.change = entry["change"];
      if (Array.isArray(entry["changed"])) {
        const changed: string[] = [];
        for (const field of entry["changed"]) {
          if (typeof field === "string" && field !== "") changed.push(field);
        }
        if (changed.length > 0) item.changed = changed;
      }
    }
    items.push(item);
  }
  const removed: ComputerUseUiaRemovedItem[] = [];
  if (Array.isArray(resp["removed"])) {
    for (const entry of resp["removed"]) {
      if (!isRecord(entry)) continue;
      const stableId = typeof entry["stableId"] === "string" ? entry["stableId"] : "";
      if (stableId === "") continue;
      removed.push({
        stableId,
        name: stringOr(entry["name"], ""),
        controlType: stringOr(entry["controlType"], ""),
      });
    }
  }
  const reply: ComputerUseUiaListReply = {
    hwnd,
    window,
    generation,
    mode: resp["mode"] === "diff" ? "diff" : "full",
    items,
    removed,
    unchanged: Math.max(0, Math.round(numberOr(resp["unchanged"], 0))),
    rectMoved: Math.max(0, Math.round(numberOr(resp["rectMoved"], 0))),
    truncated: resp["truncated"] === true,
    passwordFields: Math.max(0, Math.round(numberOr(resp["passwordFields"], 0))),
    editFields: Math.max(0, Math.round(numberOr(resp["editFields"], 0))),
  };
  if (reply.mode === "diff") {
    const since = resp["since"];
    if (typeof since === "number" && Number.isInteger(since) && since > 0) reply.since = since;
  }
  if (typeof resp["note"] === "string" && resp["note"] !== "") reply.note = resp["note"];
  return reply;
}

function shapeUiaAct(resp: Record<string, unknown>): ComputerUseUiaActReply {
  const hwnd = resp["hwnd"];
  const action = resp["action"];
  const usedPattern = resp["usedPattern"];
  if (typeof hwnd !== "number" || hwnd <= 0) throw new Error(cuTexts().bridgeUiaActHwnd);
  if (typeof action !== "string" || !UIA_ACTIONS.includes(action)) {
    throw new Error(cuTexts().bridgeUiaActAction);
  }
  if (typeof usedPattern !== "string" || usedPattern === "") {
    throw new Error(cuTexts().bridgeUiaActPattern);
  }
  const reply: ComputerUseUiaActReply = {
    hwnd,
    action: action as ComputerUseUiaAction,
    usedPattern,
    name: stringOr(resp["name"], ""),
    controlType: stringOr(resp["controlType"], ""),
    autoSetFocus: resp["autoSetFocus"] !== false,
    elapsedMs: numberOr(resp["elapsedMs"], 0),
  };
  if (typeof resp["autoSetFocusWarning"] === "string" && resp["autoSetFocusWarning"] !== "") {
    reply.autoSetFocusWarning = resp["autoSetFocusWarning"];
  }
  const admission = parseComputerUseAdmission(resp);
  if (admission !== null) reply.admission = admission;
  const delivery = parseComputerUseDelivery(resp["delivery"]);
  if (delivery !== undefined) reply.delivery = delivery;
  const readback = parseComputerUseEvidence(resp["evidence"]);
  if (readback !== undefined) reply.evidence = readback;
  return reply;
}

export class WindowsVmSandboxProvider {
  readonly id = "windows-vm" as const;
  readonly capabilities: SandboxCapabilities = WINDOWS_VM_CAPABILITIES;

  private readonly deps: WindowsVmProviderDeps;
  private readonly paths: WindowsVmPaths;
  private readonly client: AppsandboxClient;
  private readonly bridge: WindowsVmBridgePort;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly listeners: Array<(status: SandboxStatus) => void> = [];
  private state: SandboxState = "off";
  private startedAt = 0;
  private bridgeVersion = "";
  private errorMessage: string | null = null;
  private errorCode: WindowsVmErrorCode | null = null;
  private errorFacts: Record<string, string> = {};
  private generation = 0;
  private startPromise: Promise<ComputerUseStartResult> | null = null;
  private stopPromise: Promise<ComputerUseStopResult> | null = null;
  private vmId: string | null = null;
  private tcp: GuestBridgeTcpClientLike | null = null;
  private tunnel: TunnelHandle | null = null;
  private logCounter = 0;

  constructor(deps: WindowsVmProviderDeps) {
    this.deps = deps;
    this.paths = deps.paths;
    this.client = deps.client ?? new AppsandboxClient({ hostJsonPath: deps.paths.hostJson });
    this.bridge =
      deps.bridge ??
      new WindowsVmBridgeManager({
        client: this.client,
        paths: deps.paths,
        ...(deps.hostTempRoot === undefined ? {} : { hostTempRoot: deps.hostTempRoot }),
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      });
    this.sleep = deps.sleep ?? sleepDefault;
    this.now = deps.now ?? (() => Date.now());
    if (deps.onStatus !== undefined) this.listeners.push(deps.onStatus);
  }

  private log(message: string): void {
    (this.deps.log ?? ((line: string) => console.log(`[computer-use/windows-vm] ${line}`)))(message);
  }

  subscribeStatus(listener: (status: SandboxStatus) => void): void {
    this.listeners.push(listener);
  }

  /** 只读探测（与 settings / runtime 的闸门共用同一份结论） */
  async probe(): Promise<WindowsVmProbe> {
    return await this.deps.probe();
  }

  private transition(next: SandboxState): void {
    this.state = next;
    const status = this.status();
    for (const listener of this.listeners) listener(status);
  }

  status(): SandboxStatus {
    switch (this.state) {
      case "off":
        return { state: "off" };
      case "starting":
        return { state: "starting", startedAt: this.startedAt, backend: "windows-vm" };
      case "running":
        return {
          state: "running",
          startedAt: this.startedAt,
          bridgeVersion: this.bridgeVersion,
          backend: "windows-vm",
        };
      case "stopping":
        return { state: "stopping" };
      case "error":
        return {
          state: "error",
          message: this.errorMessage ?? cuTexts().unknownError,
          backend: "windows-vm",
          ...(this.errorCode === null ? {} : { code: this.errorCode, facts: this.errorFacts }),
        };
    }
  }

  desktopKey(_sessionId: string): string {
    return COMPUTER_USE_DESKTOP_KEY;
  }

  private async cleanupRuntime(): Promise<void> {
    const tcp = this.tcp;
    this.tcp = null;
    if (tcp !== null) {
      try {
        tcp.close();
      } catch {
        // 已经断了
      }
    }
    const tunnel = this.tunnel;
    this.tunnel = null;
    if (tunnel !== null) {
      try {
        await tunnel.close();
      } catch {
        // 进程可能已经退出
      }
    }
  }

  private async cleanupOrphanTunnel(tunnel: TunnelHandle): Promise<void> {
    if (this.tunnel === tunnel) this.tunnel = null;
    await tunnel.close().catch(() => undefined);
  }

  async start(): Promise<ComputerUseStartResult> {
    if (this.state === "running") return { ok: true };
    if (this.startPromise !== null) return await this.startPromise;
    if (this.state === "stopping" && this.stopPromise !== null) await this.stopPromise;
    const running = this.doStart();
    this.startPromise = running;
    try {
      return await running;
    } finally {
      if (this.startPromise === running) this.startPromise = null;
    }
  }

  private async doStart(): Promise<ComputerUseStartResult> {
    const generation = ++this.generation;
    this.errorMessage = null;
    this.errorCode = null;
    this.errorFacts = {};
    this.startedAt = this.now();
    this.bridgeVersion = "";
    this.transition("starting");
    let freshlyCreated = false;
    let createdVmId: string | null = null;
    try {
      const probe = await this.deps.probe();
      if (!probe.ready) {
        const codes = probe.blockers.map((blocker) => blocker.code).join(" / ");
        throw new Error(cuTexts().windowsVmNotReady(codes));
      }
      const manifestRead = readWindowsVmManifest(this.paths.manifest);
      if (!manifestRead.ok) throw new Error(`manifest ${manifestRead.error}: ${manifestRead.detail}`);
      const manifest = manifestRead.manifest;
      const bridgeVersion = manifest.bridge.version;

      let vm = await this.client.findVmByName(WINDOWS_VM_DEFAULT_NAME);
      let vmId = vm !== null && typeof vm.id === "string" && vm.id !== "" ? vm.id : null;
      if (vmId === null) {
        const created = await this.client.create({
          name: WINDOWS_VM_DEFAULT_NAME,
          osType: "windows11",
          templateId: manifest.template.id,
          ramMb: WINDOWS_VM_RAM_MB,
          hddGb: WINDOWS_VM_HDD_GB,
          cpuCores: WINDOWS_VM_CPU_CORES,
          networkMode: 1,
          testMode: true,
          sshEnabled: true,
          sshDeployKey: true,
          // AppSandbox POST /v1/vms 强制 adminUser/adminPass（即使从模板克隆也要）：
          // 用户名固定在安全字符内，密码随机生成、只经 HTTP 请求体发送，不落日志/manifest/IPC。
          adminUser: "orbita",
          adminPass: randomBytes(24).toString("base64url"),
        });
        vmId = typeof created.id === "string" && created.id !== "" ? created.id : null;
        if (vmId === null) {
          vm = await this.client.findVmByName(WINDOWS_VM_DEFAULT_NAME);
          vmId = vm !== null && typeof vm.id === "string" && vm.id !== "" ? vm.id : null;
        }
        if (vmId === null) {
          throw new WindowsVmFailureError("create-no-vm-id", { templateId: manifest.template.id });
        }
        freshlyCreated = true;
        createdVmId = vmId;
        this.log(`已创建 Windows 软件机：${vmId}（模板 ${manifest.template.id}）`);
      }
      this.vmId = vmId;

      let startedByUs = false;
      const online = await this.waitOnlineAndSsh(vmId, generation, async (current) => {
        if (startedByUs) return;
        if (current.running === true) return;
        if (current.state === "stopped") {
          startedByUs = true;
          await this.client.start(vmId, { openDisplay: false });
        }
      });
      let sshInfo = online.sshInfo;
      this.log(`Windows 软件机在线：${vmId}`);

      const wasInstalled = await this.bridge.isInstalled(vmId, sshInfo, bridgeVersion);
      let installed = wasInstalled;
      if (!installed) {
        try {
          await this.bridge.deploy(vmId, sshInfo, bridgeVersion);
        } catch (cause: unknown) {
          if (cause instanceof AppsandboxClientError || cause instanceof WindowsVmFailureError) throw cause;
          throw new Error(cuTexts().windowsVmBridgeDeployFailed(errorTextOf(cause)));
        }
        // 重启一次触发自动登录与 Startup 脚本（只在本次确实投放时重启，重复 start 幂等）
        await this.client.stop(vmId);
        await this.waitForStopped(vmId, generation);
        await this.client.start(vmId, { openDisplay: false });
        const rebooted = await this.waitOnlineAndSsh(vmId, generation);
        sshInfo = rebooted.sshInfo;
        installed = true;
        this.log(`guest bridge 已投放，已重启一次并等到在线`);
      }

      let attached = false;
      let bridgeVersionReady = "";
      let localPort = 0;
      let lastAttachError = "bridge attach failed";
      for (let attachAttempt = 0; attachAttempt < 2 && !attached; attachAttempt += 1) {
        if (generation !== this.generation) {
          await this.cleanupRuntime();
          return { ok: false, error: cuTexts().startCancelled };
        }
        try {
          const bridgeInfo = await this.bridge.waitForBridgeInfo(vmId, bridgeVersion);
          const tcpChannel = bridgeInfo.tcp;
          if (tcpChannel === undefined) throw new Error(cuTexts().windowsVmBridgeNoTcp);
          const tunnel = await this.bridge.openTunnel(sshInfo, tcpChannel.port);
          if (generation !== this.generation) {
            await this.cleanupOrphanTunnel(tunnel);
            return { ok: false, error: cuTexts().startCancelled };
          }
          this.tunnel = tunnel;
          const target = { host: "127.0.0.1", port: tunnel.localPort, token: tcpChannel.token };
          const tcp =
            this.deps.createTcpClient === undefined
              ? new GuestBridgeTcpClient({
                  ...target,
                  connectTimeoutMs: 3000,
                  defaultTimeoutMs: this.deps.guestTimeoutMs ?? 45_000,
                  log: (line) => this.log(line),
                })
              : this.deps.createTcpClient(target);
          this.tcp = tcp;
          const retries = this.deps.tunnelPingRetries ?? 3;
          const retryDelay = this.deps.tunnelPingRetryMs ?? 500;
          let lastPingError = "ping failed";
          let pinged = false;
          for (let attempt = 0; attempt < retries; attempt += 1) {
            if (generation !== this.generation) break;
            try {
              await tcp.connect();
              await tcp.ping(10_000);
              pinged = true;
              break;
            } catch (cause: unknown) {
              lastPingError = errorMessage(cause);
              tcp.close();
              if (attempt + 1 < retries) await this.sleep(retryDelay);
            }
          }
          if (!pinged) throw new Error(lastPingError);
          if (generation !== this.generation) {
            await this.cleanupRuntime();
            return { ok: false, error: cuTexts().startCancelled };
          }
          bridgeVersionReady = bridgeInfo.version;
          localPort = tunnel.localPort;
          attached = true;
        } catch (cause: unknown) {
          lastAttachError = errorMessage(cause);
          await this.cleanupRuntime();
          // 已装过 bridge 但桥被杀 / 半途状态：重启 VM 一次让 Startup 脚本重新拉起桥再试一次
          if (attachAttempt === 0 && wasInstalled) {
            this.log(`guest bridge 连接失败（${lastAttachError}），重启 VM 自愈一次`);
            await this.client.stop(vmId);
            await this.waitForStopped(vmId, generation);
            await this.client.start(vmId, { openDisplay: false });
            const rebooted = await this.waitOnlineAndSsh(vmId, generation);
            sshInfo = rebooted.sshInfo;
          } else {
            break;
          }
        }
      }
      if (!attached) throw new Error(lastAttachError);
      this.vmId = vmId;
      this.bridgeVersion = bridgeVersionReady;
      this.transition("running");
      this.log(`Windows 软件机已就绪：guest bridge ${bridgeVersionReady}，本地端口 ${localPort}`);
      return { ok: true };
    } catch (cause: unknown) {
      const failure = normalizeProviderFailure(cause, "start-failed");
      const structured = cause instanceof WindowsVmFailureError || cause instanceof AppsandboxClientError;
      const message = errorTextOf(cause);
      this.log(`启动失败：${message}`);
      const keepVmId = createdVmId ?? this.vmId;
      if (generation !== this.generation) {
        // stop() 在启动过程中取消了这一局：清理本次已建的运行时与新建 VM（保留磁盘）
        await this.cleanupRuntime();
        if (freshlyCreated && keepVmId !== null) {
          await this.client.stop(keepVmId).catch(() => undefined);
        }
        return { ok: false, error: cuTexts().startCancelled };
      }
      await this.cleanupRuntime();
      if (freshlyCreated && keepVmId !== null) {
        // 本次新建的 VM 部署失败：停掉但保留磁盘（不误删 25–40 GB，留给用户明确 destroy）
        await this.client.stop(keepVmId).catch(() => undefined);
      }
      const errorText = structured ? failure.code : cuTexts().windowsVmStartFailed(message);
      this.errorMessage = errorText;
      this.errorCode = failure.code;
      this.errorFacts = failure.facts;
      this.transition("error");
      return { ok: false, error: errorText, code: failure.code, facts: failure.facts };
    }
  }

  private async waitForStopped(vmId: string, generation: number): Promise<void> {
    const timeoutMs = this.deps.stopTimeoutMs ?? 60_000;
    const pollMs = this.deps.stopPollMs ?? 500;
    const deadline = this.now() + timeoutMs;
    for (;;) {
      if (generation !== this.generation) throw new Error(cuTexts().startCancelled);
      const vm = await this.client.vm(vmId);
      if (vm.running !== true && (vm.state === "stopped" || vm.state === undefined)) return;
      if (this.now() >= deadline) throw new Error(`wait stopped timeout after ${timeoutMs}ms`);
      await this.sleep(pollMs);
    }
  }

  private async waitOnlineAndSsh(
    vmId: string,
    generation: number,
    onSnapshot?: (vm: AppsandboxVm) => Promise<void>,
  ): Promise<{ vm: AppsandboxVm; sshInfo: AppsandboxSshInfo }> {
    const timeoutMs = this.deps.onlineTimeoutMs ?? 180_000;
    const pollMs = this.deps.onlinePollMs ?? 1000;
    const deadline = this.now() + timeoutMs;
    let sshInfo: AppsandboxSshInfo | null = null;
    for (;;) {
      if (generation !== this.generation) throw new Error(cuTexts().startCancelled);
      const vm = await this.client.vm(vmId).catch(() => null);
      if (vm !== null) {
        if (onSnapshot !== undefined) await onSnapshot(vm);
        if (vm.state === "online" && vm.running === true) {
          sshInfo = await this.client.sshInfo(vmId).catch(() => null);
          if (sshInfo !== null && sshInfo.sshState === 4 && sshInfo.keyDeployed === true) {
            return { vm, sshInfo };
          }
        }
      }
      if (this.now() >= deadline) {
        throw new Error(cuTexts().windowsVmOnlineTimeout(Math.round(timeoutMs / 1000)));
      }
      await this.sleep(pollMs);
    }
  }

  async stop(): Promise<ComputerUseStopResult> {
    if (this.state === "off") return { ok: true };
    if (this.stopPromise !== null) return await this.stopPromise;
    const work = this.doStop();
    this.stopPromise = work;
    try {
      return await work;
    } finally {
      if (this.stopPromise === work) this.stopPromise = null;
    }
  }

  private async doStop(): Promise<ComputerUseStopResult> {
    const generation = ++this.generation;
    this.transition("stopping");
    await this.cleanupRuntime();
    const vmId = this.vmId;
    if (vmId !== null) {
      try {
        await this.client.displayClose(vmId).catch(() => undefined);
        await this.client.stop(vmId);
      } catch (cause: unknown) {
        const failure = normalizeProviderFailure(cause, "stop-failed");
        const structured = cause instanceof AppsandboxClientError || cause instanceof WindowsVmFailureError;
        const message = errorTextOf(cause);
        const errorText = structured ? failure.code : cuTexts().windowsVmStopFailed(message);
        if (generation === this.generation) {
          this.errorMessage = errorText;
          this.errorCode = failure.code;
          this.errorFacts = failure.facts;
          this.transition("error");
        }
        return { ok: false, error: errorText, code: failure.code, facts: failure.facts };
      }
    }
    if (generation === this.generation) {
      this.bridgeVersion = "";
      this.errorCode = null;
      this.errorFacts = {};
      this.transition("off");
    }
    return { ok: true };
  }

  async destroy(vmName: string = WINDOWS_VM_DEFAULT_NAME): Promise<WindowsVmOpResult> {
    const name = typeof vmName === "string" ? vmName.trim() : "";
    if (name === "") return { ok: false, code: "argument-invalid", facts: {} };
    let matchesCurrent = false;
    let generation = this.generation;
    try {
      // 目标必须与入参一致：按名字查，不用缓存的默认 vmId 冒充
      const found = await this.client.findVmByName(name);
      const targetId = found !== null && typeof found.id === "string" && found.id !== "" ? found.id : null;
      if (targetId === null) {
        // 错名 not-found 不动当前态、不清 tcp/隧道、也不推进 generation
        return { ok: false, code: "not-found", facts: { name } };
      }
      matchesCurrent = targetId === this.vmId || name === WINDOWS_VM_DEFAULT_NAME;
      if (matchesCurrent) {
        generation = ++this.generation;
        await this.cleanupRuntime();
      }
      await this.client.displayClose(targetId).catch(() => undefined);
      // stop 失败不能吞：保留 code+facts，且不继续 delete / 不假装 off
      await this.client.stop(targetId);
      await this.client.deleteVm(targetId);
      if (matchesCurrent) this.vmId = null;
      if (matchesCurrent && generation === this.generation) {
        this.bridgeVersion = "";
        this.errorCode = null;
        this.errorFacts = {};
        this.transition("off");
      }
      return { ok: true };
    } catch (cause: unknown) {
      const failure = normalizeProviderFailure(cause, "destroy-failed");
      if (matchesCurrent && generation === this.generation) {
        this.errorMessage = errorTextOf(cause);
        this.errorCode = failure.code;
        this.errorFacts = failure.facts;
        this.bridgeVersion = "";
        this.transition("error");
      }
      return { ok: false, code: failure.code, facts: failure.facts };
    }
  }

  async dispose(): Promise<void> {
    this.generation += 1;
    await this.cleanupRuntime();
    if (this.vmId !== null && this.state !== "off") {
      await this.client.stop(this.vmId).catch(() => undefined);
    }
    this.state = "off";
  }

  private readyTcp(what: ComputerUseUiAction): { tcp: GuestBridgeTcpClientLike } | { error: string } {
    if (this.state === "running" && this.tcp !== null) return { tcp: this.tcp };
    void what;
    if (this.state === "off") return { error: sandboxNotRunningText() };
    return { error: sandboxReadinessError(this.state) };
  }

  private commandTimeout(command: string, override?: number): number {
    if (override !== undefined) return override;
    if (this.deps.guestTimeoutMs !== undefined) return this.deps.guestTimeoutMs;
    return computerUseGuestTimeoutMs(command);
  }

  async screenshot(maxWidth?: number): Promise<ComputerUseScreenshotResult> {
    const gate = this.readyTcp("screenshot");
    if ("error" in gate) return { ok: false, error: gate.error };
    try {
      const reply = await gate.tcp.request(
        computerUseGuestCommands.screenshot,
        { maxWidth: clampMaxWidth(maxWidth) },
        this.commandTimeout(computerUseGuestCommands.screenshot),
      );
      const shot = shapeScreenshot(reply.jpeg, reply.resp);
      return {
        ok: true,
        jpegBase64: Buffer.from(shot.jpeg).toString("base64"),
        width: shot.width,
        height: shot.height,
        nativeWidth: shot.nativeWidth,
        nativeHeight: shot.nativeHeight,
        takenAt: this.now(),
        ...(shot.capture === undefined ? {} : { capture: shot.capture }),
      };
    } catch (cause: unknown) {
      return { ok: false, error: errorMessage(cause) };
    }
  }

  async windowShot(options: {
    hwnd?: number;
    title?: string;
    maxWidth?: number;
  }): Promise<ComputerUseWindowShotResult> {
    const gate = this.readyTcp("windowShot");
    if ("error" in gate) return { ok: false, error: gate.error };
    const fields: Record<string, unknown> = { maxWidth: clampMaxWidth(options.maxWidth) };
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    try {
      const reply = await gate.tcp.request(
        computerUseGuestCommands.winShot,
        fields,
        this.commandTimeout(computerUseGuestCommands.winShot),
      );
      const shot = shapeWindowShot(reply.jpeg, reply.resp);
      return {
        ok: true,
        jpegBase64: Buffer.from(shot.jpeg).toString("base64"),
        width: shot.width,
        height: shot.height,
        nativeWidth: shot.nativeWidth,
        nativeHeight: shot.nativeHeight,
        hwnd: shot.hwnd,
        title: shot.title,
        restoredFromMinimized: shot.restoredFromMinimized,
        takenAt: this.now(),
        ...(shot.capture === undefined ? {} : { capture: shot.capture }),
      };
    } catch (cause: unknown) {
      return { ok: false, error: errorMessage(cause) };
    }
  }

  async listWindows(timeoutMs?: number): Promise<ComputerUseWindowListResult> {
    const gate = this.readyTcp("windowList");
    if ("error" in gate) return { ok: false, error: gate.error };
    try {
      const reply = await gate.tcp.request(
        computerUseGuestCommands.winList,
        {},
        this.commandTimeout(computerUseGuestCommands.winList, timeoutMs),
      );
      return { ok: true, windows: shapeWindowList(reply.resp) };
    } catch (cause: unknown) {
      return { ok: false, error: errorMessage(cause) };
    }
  }

  async uiaList(options: {
    hwnd?: number;
    title?: string;
    maxItems?: number;
    since?: number;
  }): Promise<ComputerUseUiaListResult> {
    const gate = this.readyTcp("uiaList");
    if ("error" in gate) return { ok: false, error: gate.error };
    const fields: Record<string, unknown> = {};
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    if (options.maxItems !== undefined) fields["maxItems"] = options.maxItems;
    if (options.since !== undefined) fields["since"] = options.since;
    try {
      const reply = await gate.tcp.request(
        computerUseGuestCommands.uiaList,
        fields,
        this.commandTimeout(computerUseGuestCommands.uiaList),
      );
      return { ok: true, ...shapeUiaList(reply.resp) };
    } catch (cause: unknown) {
      return { ok: false, error: errorMessage(cause) };
    }
  }

  async uiaAct(options: {
    hwnd?: number;
    title?: string;
    ref?: string;
    name?: string;
    perform: ComputerUseUiaAction;
    value?: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaActResult> {
    const gate = this.readyTcp("uiaAct");
    if ("error" in gate) return { ok: false, error: gate.error };
    const fields: Record<string, unknown> = { action: options.perform };
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    if (options.ref !== undefined) fields["ref"] = options.ref;
    if (options.name !== undefined && options.name !== "") fields["name"] = options.name;
    if (options.value !== undefined) fields["value"] = options.value;
    if (options.timeoutMs !== undefined) fields["timeoutMs"] = options.timeoutMs;
    fields["allowExe"] = await this.guestAllowExe();
    try {
      const reply = await gate.tcp.request(
        computerUseGuestCommands.uiaAct,
        fields,
        this.commandTimeout(computerUseGuestCommands.uiaAct, options.timeoutMs),
      );
      return { ok: true, ...shapeUiaAct(reply.resp) };
    } catch (cause: unknown) {
      if (cause instanceof GuestBridgeTcpError && cause.kind === "rejected") {
        return { ok: false, error: cause.message, delivery: cause.delivery ?? "refused" };
      }
      return { ok: false, error: errorMessage(cause) };
    }
  }

  private async guestAllowExe(): Promise<string> {
    const read = this.deps.allowedApps;
    try {
      const list = read === undefined ? undefined : await read();
      return mergeGuestAllowExe(list).join(",");
    } catch (cause: unknown) {
      this.log(`读准入白名单失败（${errorMessage(cause)}），本次只认内置默认`);
      return mergeGuestAllowExe(undefined).join(",");
    }
  }

  async guestCommand(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<GuestCommandReply> {
    const gate = this.readyTcp("pixels");
    if ("error" in gate) return { ok: false, error: gate.error };
    const effectiveFields = { ...fields };
    if (
      command === computerUseGuestCommands.click ||
      command === computerUseGuestCommands.scroll ||
      command === computerUseGuestCommands.uiaAct
    ) {
      effectiveFields["allowExe"] = await this.guestAllowExe();
    }
    try {
      const reply = await gate.tcp.request(command, effectiveFields, this.commandTimeout(command));
      const admission = parseComputerUseAdmission(reply.resp);
      return {
        ok: true,
        resp: reply.resp,
        ...(admission === null ? {} : { admission }),
        ...deferredOf(reply.resp),
      };
    } catch (cause: unknown) {
      if (cause instanceof GuestBridgeTcpError && cause.kind === "rejected") {
        return { ok: false, error: cause.message, ...(cause.delivery === undefined ? {} : { delivery: cause.delivery }) };
      }
      return { ok: false, error: errorMessage(cause) };
    }
  }

  async guestCommandReply(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<GuestCommandReply> {
    const gate = this.readyTcp("browser");
    if ("error" in gate) return { ok: false, error: gate.error };
    if (command === computerUseGuestCommands.cdpUpload) return await this.uploadFile(fields);
    if (command === computerUseGuestCommands.cdpDownload) return await this.downloadFiles(fields);
    try {
      const reply = await gate.tcp.request(command, fields, this.commandTimeout(command));
      return { ok: true, resp: reply.resp };
    } catch (cause: unknown) {
      if (cause instanceof GuestBridgeTcpError && cause.kind === "rejected") {
        return { ok: false, error: cause.message, ...(cause.delivery === undefined ? {} : { delivery: cause.delivery }) };
      }
      return { ok: false, error: errorMessage(cause) };
    }
  }

  async guestShot(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<GuestShotReply> {
    const gate = this.readyTcp("browser");
    if ("error" in gate) return { ok: false, error: gate.error };
    try {
      const reply = await gate.tcp.request(command, fields, this.commandTimeout(command));
      if (reply.jpeg === undefined || reply.jpeg.length === 0) {
        return { ok: false, error: cuTexts().bridgeJpegMissing(command) };
      }
      return { ok: true, jpeg: reply.jpeg, resp: reply.resp };
    } catch (cause: unknown) {
      return { ok: false, error: errorMessage(cause) };
    }
  }

  private async waitTransfer(vmId: string, transferId: string): Promise<Record<string, unknown>> {
    const timeoutMs = this.deps.fileTransferTimeoutMs ?? 90_000;
    const pollMs = this.deps.fileTransferPollMs ?? 250;
    const deadline = this.now() + timeoutMs;
    for (;;) {
      const status = await this.client.fileTransferStatus(vmId, transferId);
      const state = typeof status["state"] === "string" ? status["state"] : "unknown";
      if (state === "completed") return status;
      if (state === "failed" || state === "cancelled" || state === "cancelling") {
        const errorName = typeof status["errorName"] === "string" ? status["errorName"] : state;
        const detail = typeof status["error"] === "string" ? status["error"] : "";
        throw new Error(`file transfer ${state}: ${errorName}${detail === "" ? "" : ` (${detail})`}`);
      }
      if (this.now() >= deadline) {
        await this.client.fileTransferCancel(vmId, transferId).catch(() => undefined);
        throw new Error(`file transfer timed out after ${timeoutMs}ms`);
      }
      await this.sleep(pollMs);
    }
  }

  private async transferFile(
    vmId: string,
    direction: "toGuest" | "fromGuest",
    hostPath: string,
    guestPath: string,
  ): Promise<void> {
    const started = await this.client.fileTransferStart(vmId, {
      direction,
      mode: "file",
      hostPath,
      guestPath,
      skipSymbolicLinks: true,
    });
    const transferId = typeof started["transferId"] === "string" ? started["transferId"] : "";
    if (transferId === "") {
      throw new AppsandboxClientError("app-sandbox-error", {
        errorName: "file_transfer_start_failed",
        detail: "transfer start reply had no transferId",
      });
    }
    await this.waitTransfer(vmId, transferId);
  }

  private async uploadFile(fields: Record<string, unknown>): Promise<GuestCommandReply> {
    const vmId = this.vmId;
    const tcp = this.tcp;
    if (vmId === null || tcp === null) return { ok: false, error: sandboxNotRunningText() };
    const hostPath = typeof fields["hostPath"] === "string" ? fields["hostPath"] : "";
    const guestPath = typeof fields["path"] === "string" ? fields["path"] : "";
    if (hostPath === "") return guestFailure("upload-host-missing");
    if (!guestPath.startsWith(GUEST_UPLOAD_PREFIX)) {
      return guestFailure("upload-target-invalid", { path: guestPath });
    }
    const name = guestPath.slice(GUEST_UPLOAD_PREFIX.length);
    if (name === "" || name.includes("/") || name.includes("\\") || name.includes("..") || name === ".") {
      return guestFailure("upload-name-invalid", { name });
    }
    try {
      await this.transferFile(vmId, "toGuest", hostPath, guestPath);
      const cdpFields: Record<string, unknown> = { ...fields };
      delete cdpFields["hostPath"];
      const reply = await tcp.request(
        computerUseGuestCommands.cdpUpload,
        { ...cdpFields, path: guestPath },
        this.commandTimeout(computerUseGuestCommands.cdpUpload),
      );
      return { ok: true, resp: reply.resp };
    } catch (cause: unknown) {
      const failure = normalizeProviderFailure(cause, "upload-failed");
      return { ok: false, error: failure.code, code: failure.code, facts: failure.facts };
    }
  }

  private async downloadFiles(fields: Record<string, unknown>): Promise<GuestCommandReply> {
    const vmId = this.vmId;
    const tcp = this.tcp;
    if (vmId === null || tcp === null) return { ok: false, error: sandboxNotRunningText() };
    const hostDir = typeof fields["hostDir"] === "string" ? fields["hostDir"] : "";
    const guestDir = typeof fields["dir"] === "string" ? fields["dir"] : "";
    if (hostDir === "") return guestFailure("download-host-missing");
    if (!guestDir.startsWith(GUEST_DOWNLOAD_PREFIX)) {
      return guestFailure("download-target-invalid", { dir: guestDir });
    }
    const label = guestDir.slice(GUEST_DOWNLOAD_PREFIX.length);
    if (label === "" || /[\\/]/.test(label) || label.includes("..") || label === ".") {
      return guestFailure("download-name-invalid", { label });
    }
    try {
      const cdpFields: Record<string, unknown> = { ...fields };
      delete cdpFields["hostDir"];
      const reply = await tcp.request(
        computerUseGuestCommands.cdpDownload,
        { ...cdpFields, dir: guestDir },
        this.commandTimeout(computerUseGuestCommands.cdpDownload),
      );
      const raw = reply.resp["files"];
      const names = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
      if (names.length === 0) {
        return guestFailure("download-no-files", { dir: guestDir });
      }
      const destRoot = path.resolve(hostDir);
      await mkdir(destRoot, { recursive: true });
      const saved: string[] = [];
      let firstFailure: { code: WindowsVmErrorCode; facts: Record<string, string> } | null = null;
      for (const candidate of names) {
        const name = path.win32.basename(candidate.replaceAll("/", "\\"));
        if (name === "" || name === "." || name === ".." || name.includes("..") || /[\\/]/.test(name)) continue;
        const dest = path.resolve(destRoot, name);
        if (path.dirname(dest) !== destRoot) continue;
        if (existsSync(dest)) {
          firstFailure ??= { code: "download-target-exists", facts: { path: dest } };
          continue;
        }
        this.logCounter += 1;
        const tempPath = path.join(destRoot, `${name}.${this.now()}.${this.logCounter}.orbita-tmp`);
        try {
          await rm(tempPath, { force: true });
          await this.transferFile(vmId, "fromGuest", tempPath, `${guestDir}\\${name}`);
          if (existsSync(dest)) {
            firstFailure ??= { code: "download-target-exists", facts: { path: dest } };
            await rm(tempPath, { force: true }).catch(() => undefined);
            continue;
          }
          await rename(tempPath, dest);
          saved.push(name);
        } catch (cause: unknown) {
          firstFailure ??= { code: "download-fetch-failed", facts: { name, detail: errorTextOf(cause) } };
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
      }
      if (saved.length === 0) {
        return firstFailure === null
          ? guestFailure("download-none-returned", { dir: guestDir })
          : guestFailure(firstFailure.code, firstFailure.facts);
      }
      return { ok: true, resp: { ...reply.resp, files: saved } };
    } catch (cause: unknown) {
      const failure = normalizeProviderFailure(cause, "download-failed");
      return { ok: false, error: failure.code, code: failure.code, facts: failure.facts };
    }
  }

  async openViewer(): Promise<ComputerUseViewerResult> {
    if (this.state !== "running" || this.vmId === null) {
      return { ok: false, error: "viewer-not-running", code: "viewer-not-running", facts: {} };
    }
    const vmId = this.vmId;
    try {
      const timeoutMs = this.deps.displayReadyTimeoutMs ?? 5_000;
      const pollMs = this.deps.displayPollMs ?? 250;
      const deadline = this.now() + timeoutMs;
      let status = await this.client.displayStatus(vmId);
      while (status["ready"] !== true && this.now() < deadline) {
        await this.sleep(pollMs);
        status = await this.client.displayStatus(vmId);
      }
      if (status["ready"] !== true) {
        return { ok: false, error: "viewer-not-ready", code: "viewer-not-ready", facts: {} };
      }
      await this.client.displayOpen(vmId);
      return { ok: true, target: "window", expiresAt: this.now() + 60_000 };
    } catch (cause: unknown) {
      const detail =
        cause instanceof AppsandboxClientError
          ? [cause.facts["errorName"], cause.facts["detail"], cause.facts["status"]]
              .filter((part) => part !== undefined && part !== "")
              .join(" ")
          : errorMessage(cause);
      return { ok: false, error: "viewer-failed", code: "viewer-failed", facts: { detail } };
    }
  }
}
