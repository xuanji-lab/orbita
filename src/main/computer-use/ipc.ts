/**
 * computer use 的 IPC —— 四层契约的第 2 层。
 * 四个入口都是 renderer 发起、主进程执行；沙箱状态机每次迁移经 computerUseStatus 推给
 * renderer（主窗口广播，同 channel 域的 broadcastChannelEvent 形态）。
 * PR1 只落这层与契约层；preload / renderer 面（第 3、4 层）随 renderer 刀接上。
 */
import { ipcMain } from "electron";
import { mainWindows } from "../window/main-windows.ts";
import type {
  ComputerUseDiagnosticsResult,
  ComputerUseHandoffAnswer,
  ComputerUseOpenFileResult,
  ComputerUseSandboxFilesResult,
  ComputerUseTraceListResult,
  ComputerUseTraceReadResult,
} from "../../shared/computer-use-ops.ts";
import {
  computerUseBackendChoices,
  computerUseChannels,
  devBackendsEnabled,
  type ComputerUseBackendChoice,
  type ComputerUseProbeResult,
  type ComputerUseScreenshotOptions,
  type ComputerUseScreenshotResult,
  type ComputerUseStartResult,
  type ComputerUseStopResult,
  type EmergencyStopStatus,
  type SandboxStatus,
  type ComputerUseLeaseStatus,
} from "../../shared/computer-use.ts";
import { EMERGENCY_STOP_ACCELERATOR, type EmergencyStopController } from "./emergency-stop.ts";
import { toPublicStartResult, toPublicStopResult, type ComputerUseStartOutcome, type ComputerUseStopOutcome } from "./provider.ts";
import { desktopLeaseStatus, type ComputerUseLease } from "./lease.ts";

/**
 * IPC 真正要的那几个方法。**收窄成接口而不是吃 SandboxController**：现在有两个后端
 * （WSB 与 IsolationSession），renderer 面对的是运行时门面；测试注入一个只有
 * 这四个方法的假控制器就够。两个控制器结构上都满足它。
 */
export interface ComputerUseIpcController {
  probe(): Promise<ComputerUseProbeResult>;
  status(): SandboxStatus;
  /** 内部结果可能带兼容用的 `error` 整句；handler 在 IPC 边界剥离（见 toPublicStartResult） */
  start(): Promise<ComputerUseStartOutcome>;
  stop(): Promise<ComputerUseStopOutcome>;
  screenshot(options?: ComputerUseScreenshotOptions | number): Promise<ComputerUseScreenshotResult>;
}

/**
 * 停沙箱前的收尾钩子（可选）。PR3 用它把沙箱里的 Edge 先停掉：`cdp-stop` 只杀我们自己
 * 记录的那个进程树，桥已经不响应就算了——沙箱销毁会带走整个 VM。
 * **不做成等待**：停沙箱是用户按的按钮，不能被一条浏览器命令拖住 45 秒。
 */
export interface ComputerUseIpcHooks {
  beforeStop?: () => void;
  /**
   * 设置页要的可选后端列表。缺省读 `ORBITA_CU_DEV_BACKENDS`（缺席 = 只有 wsb / isolation-session）。
   * 主进程在接线处显式传一份，单测与其它调用方不必给。
   */
  backends?: () => readonly ComputerUseBackendChoice[];
  /** 沙箱产物清单（设置页 P0-1） */
  files?: () => Promise<ComputerUseSandboxFilesResult>;
  /** 安全打开一个产物（主进程判路径边界） */
  openFile?: (path: string) => Promise<ComputerUseOpenFileResult>;
  /** 审计回放：清单与单条 trace（P0-6）。sessionId 为空 = 没有打开的会话 */
  traceList?: (sessionId: string) => Promise<ComputerUseTraceListResult>;
  traceRead?: (sessionId: string, traceId: string) => Promise<ComputerUseTraceReadResult>;
  /** 一键诊断 zip（P0-4） */
  diagnostics?: (sessionId: string | null) => Promise<ComputerUseDiagnosticsResult>;
  /** 交接卡回答（P0-2）；返回是否真的结掉了一张挂起的卡 */
  answerHandoff?: (handoffId: string, answer: ComputerUseHandoffAnswer) => boolean;
}

/**
 * 会话授权的回答口（第四层的回答落到这里）。挂起表与落盘都在
 * `main/computer-use/consent.ts`，IPC 只做形状洗白再转交。
 *
 * 回答只有两种：`allowed` / `denied`。传别的（形状不对）一律丢弃并回 false——
 * 陈旧应答 / 坏载荷绝不能被当成「允许」。
 */
export interface ComputerUseConsentIpc {
  answer: (requestId: string, decision: "allowed" | "denied") => boolean;
}

export function registerComputerUseIpc(
  controller: ComputerUseIpcController,
  hooks: ComputerUseIpcHooks = {},
  /**
   * 急停热键的控制器（optional：旧测试 / 未接线的场景没有它）。设置页问注册状态，
   * 失败时如实显示「被占用」，不假装保护存在。
   */
  emergencyStop?: EmergencyStopController,
  /**
   * 桌面租约（optional：没有它时「归属」回空闲）。设置页的「正在被谁使用」读它，
   * 不另写一套状态——真源是 dispatch 拿锁用的同一份租约。
   */
  lease?: ComputerUseLease,
  /**
   * 会话授权的回答口（optional：旧测试 / 未接线的场景没有它——那时挂起的提问不存在，
   * 回答什么都是过时的）。返回是否真的结掉了一次挂起：renderer 不需要这个回执，
   * 状态变化走 `computerUseConsentState` 广播（所有窗口同步）。
   */
  consent?: ComputerUseConsentIpc,
): void {
  ipcMain.handle(computerUseChannels.computerUseProbe, (): Promise<ComputerUseProbeResult> => controller.probe());
  /**
   * 可选后端列表（只读）。每次现算：开发者开关是启动时的环境变量，变了要重启应用，
   * 所以这里不缓存也无需订阅。
   */
  const backends = hooks.backends ?? (() => computerUseBackendChoices(devBackendsEnabled(process.env)));
  ipcMain.handle(
    computerUseChannels.computerUseBackends,
    (): readonly ComputerUseBackendChoice[] => backends(),
  );
  ipcMain.handle(computerUseChannels.computerUseStatusGet, (): SandboxStatus => controller.status());
  ipcMain.handle(
    computerUseChannels.computerUseStart,
    async (): Promise<ComputerUseStartResult> => toPublicStartResult(await controller.start()),
  );
  ipcMain.handle(
    computerUseChannels.computerUseStop,
    async (): Promise<ComputerUseStopResult> => {
      hooks.beforeStop?.();
      return toPublicStopResult(await controller.stop());
    },
  );
  ipcMain.handle(
    computerUseChannels.computerUseScreenshot,
    (_event, options: unknown): Promise<ComputerUseScreenshotResult> => {
      // 旧调用方还传一个数字：照旧当 maxWidth。新调用方传 { maxWidth?, region? }。
      if (typeof options === "number") return controller.screenshot(options);
      if (typeof options !== "object" || options === null) return controller.screenshot();
      const record = options as { maxWidth?: unknown; region?: unknown };
      const maxWidth = typeof record.maxWidth === "number" ? record.maxWidth : undefined;
      const region = parseScreenshotRegion(record.region);
      return controller.screenshot({
        ...(maxWidth === undefined ? {} : { maxWidth }),
        ...(region === null ? {} : { region }),
      });
    },
  );
  ipcMain.handle(
    computerUseChannels.computerUseEmergencyStopState,
    (): EmergencyStopStatus =>
      emergencyStop?.status() ?? {
        accelerator: EMERGENCY_STOP_ACCELERATOR,
        preferred: EMERGENCY_STOP_ACCELERATOR,
        registered: false,
        error: { code: "not-wired" },
      },
  );
  /**
   * 桌面现在归谁（设置页「沙箱归属」）。每次现算：租约会因 idle / 硬上限 / 沙箱关闭
   * 在这里说话之前就已经无主，缓存一份就会让设置页继续显示一个已经结束的持有者。
   */
  ipcMain.handle(
    computerUseChannels.computerUseLeaseStatus,
    (): ComputerUseLeaseStatus => (lease === undefined ? null : desktopLeaseStatus(lease)),
  );
  /**
   * 会话授权的回答（确认行 / 输入框上方状态行）。入口只认两个字符串：别的值当坏载荷丢掉。
   * 返回 void：不管结没结，界面都听 `computerUseConsentState`（按 requestId 清挂起行）。
   */
  ipcMain.handle(
    computerUseChannels.computerUseConsentAnswer,
    (_event, requestId: unknown, decision: unknown): void => {
      if (consent === undefined || typeof requestId !== "string" || requestId === "") return;
      if (decision !== "allowed" && decision !== "denied") return;
      consent.answer(requestId, decision);
    },
  );
  /**
   * 沙箱产物（P0-1）：清单与安全打开。**路径只在主进程判**，renderer 拿结果。
   * 没接线时回 read-failed / open-failed——不假装成功，也不抛到界面上。
   */
  ipcMain.handle(
    computerUseChannels.computerUseFiles,
    async (): Promise<ComputerUseSandboxFilesResult> =>
      hooks.files === undefined ? { ok: false, code: "read-failed" } : hooks.files(),
  );
  ipcMain.handle(
    computerUseChannels.computerUseFileOpen,
    async (_event, path: unknown): Promise<ComputerUseOpenFileResult> => {
      if (hooks.openFile === undefined || typeof path !== "string" || path === "") {
        return { ok: false, code: "missing" };
      }
      return hooks.openFile(path);
    },
  );
  /**
   * 审计回放（P0-6）：sessionId 是 renderer 当前打开的会话。空串 = 没开会话，
   * 回 no-session（界面说「先打开一个会话」而不是「没有记录」——两件事不一样）。
   */
  ipcMain.handle(
    computerUseChannels.computerUseTraceList,
    async (_event, sessionId: unknown): Promise<ComputerUseTraceListResult> => {
      if (hooks.traceList === undefined || typeof sessionId !== "string" || sessionId === "") {
        return { ok: false, code: "no-session" };
      }
      return hooks.traceList(sessionId);
    },
  );
  ipcMain.handle(
    computerUseChannels.computerUseTraceRead,
    async (_event, sessionId: unknown, traceId: unknown): Promise<ComputerUseTraceReadResult> => {
      if (
        hooks.traceRead === undefined ||
        typeof sessionId !== "string" ||
        sessionId === "" ||
        typeof traceId !== "string" ||
        traceId === ""
      ) {
        return { ok: false, code: "not-found" };
      }
      return hooks.traceRead(sessionId, traceId);
    },
  );
  ipcMain.handle(
    computerUseChannels.computerUseDiagnostics,
    async (_event, sessionId: unknown): Promise<ComputerUseDiagnosticsResult> => {
      if (hooks.diagnostics === undefined) return { ok: false, code: "write-failed" };
      return hooks.diagnostics(typeof sessionId === "string" && sessionId !== "" ? sessionId : null);
    },
  );
  /** 交接卡回答：只认 done / cancelled；陈旧 id 由 waiter 丢弃（回 false） */
  ipcMain.handle(
    computerUseChannels.computerUseHandoffAnswer,
    (_event, handoffId: unknown, answer: unknown): boolean => {
      if (hooks.answerHandoff === undefined || typeof handoffId !== "string" || handoffId === "") return false;
      if (answer !== "done" && answer !== "cancelled") return false;
      return hooks.answerHandoff(handoffId, answer);
    },
  );
}

/** 主进程 → 所有主窗口：沙箱状态迁移。renderer 冷启动按 off 画（沙箱不跨应用存活）。 */
export function broadcastComputerUseStatus(status: SandboxStatus): void {
  for (const window of mainWindows.list()) {
    window.webContents.send(computerUseChannels.computerUseStatus, status);
  }
}

/** IPC 边界上的 region 洗白：只认四个非负整数；坏形状当没给（不把坏载荷下发） */
function parseScreenshotRegion(value: unknown): { x: number; y: number; width: number; height: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const pick = (key: string): number | null => (typeof record[key] === "number" ? (record[key] as number) : null);
  const x = pick("x");
  const y = pick("y");
  const width = pick("width");
  const height = pick("height");
  if (x === null || y === null || width === null || height === null) return null;
  if (![x, y, width, height].every((part) => Number.isInteger(part))) return null;
  if (x < 0 || y < 0 || width < 1 || height < 1) return null;
  return { x, y, width, height };
}
