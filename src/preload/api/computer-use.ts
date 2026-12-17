/**
 * computer use 的 contextBridge 面 —— 四层契约的第 3 层。
 *
 * 唯一调用方是主窗口「设置 › 电脑使用」：能力探测、沙箱启停、手动「看一眼」截图。
 * agent 进程驱动沙箱是 PR2/3 的事，不经这条桥（同 browser 域：agent 走自己的直连）。
 */
import { ipcRenderer } from "electron";
import {
  WINDOWS_VM_DEFAULT_NAME,
  computerUseChannels,
  type ComputerUseBackendChoice,
  type ComputerUseLeaseStatus,
  type ComputerUseProbeResult,
  type ComputerUseScreenshotResult,
  type ComputerUseStartResult,
  type ComputerUseStopResult,
  type ComputerUseViewerResult,
  type MicrosandboxProbe,
  type SandboxInstanceListResult,
  type SandboxInstanceOpResult,
  type WindowsVmOpResult,
  type WindowsVmProbe,
  type EmergencyStopStatus,
  type SandboxStatus,
} from "../../shared/computer-use.ts";

export const computerUseApi = {
  /** 能力探测（全只读）：Windows 版本、沙箱功能状态、可执行文件在不在；未就绪时给手动开启指引 */
  probe: (): Promise<ComputerUseProbeResult> => ipcRenderer.invoke(computerUseChannels.computerUseProbe),
  /**
   * 现在有哪些后端可选（只读）。开发者后端（qemu）只在 `ORBITA_CU_DEV_BACKENDS` 开着时才在
   * 列表里——设置页不再硬编码三档，免得「UI 能选、主进程不认」。
   */
  backends: (): Promise<readonly ComputerUseBackendChoice[]> =>
    ipcRenderer.invoke(computerUseChannels.computerUseBackends),
  /** 生成 .wsb 并启动沙箱。回执只说这次调用本身，最新状态一律听 onStatus 的推送 */
  start: (): Promise<ComputerUseStartResult> => ipcRenderer.invoke(computerUseChannels.computerUseStart),
  /** 停止沙箱（幂等）；starting 时它是「取消启动」，error 时它兼任复位 */
  stop: (): Promise<ComputerUseStopResult> => ipcRenderer.invoke(computerUseChannels.computerUseStop),
  /** 对沙箱桌面截一张；maxWidth 缺省时主进程按 1280 处理（夹取 320–4096） */
  screenshot: (maxWidth?: number): Promise<ComputerUseScreenshotResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseScreenshot, maxWidth),
  /**
   * 取当前状态（挂载时拉一次）。**为什么需要它**：沙盒是应用级的，不随设置页卸载；
   * 而这里只订阅状态迁移的推送——用户离开设置页再回来（组件重挂载）时，初始 state 是 off，
   * 之后没有新的迁移可听，于是徽标永远按未启动画：停不掉正在跑的沙盒，点启动还会报
   * 「沙箱已经在运行」（2026-10-27 真机 P1，稳定复现 3/3）。
   * 这**不违背**「沙箱不跨应用存活」：应用活着但页面切走时，状态真实存在于主进程。
   */
  status: (): Promise<SandboxStatus> => ipcRenderer.invoke(computerUseChannels.computerUseStatusGet),
  /**
   * 订阅沙箱状态机的每次迁移，返回退订函数。
   */
  /** 急停热键的注册状态（设置页每次挂载问一次；失败时如实说「被占用」） */
  emergencyStopState: (): Promise<EmergencyStopStatus> =>
    ipcRenderer.invoke(computerUseChannels.computerUseEmergencyStopState),
  /**
   * 桌面现在归谁（设置页「沙箱归属」一行）。无主返回 null（空闲）；有主时带会话标题与
   * 已持有毫秒数。数据源是主进程的桌面租约，不另写一套状态。
   */
  leaseStatus: (): Promise<ComputerUseLeaseStatus> =>
    ipcRenderer.invoke(computerUseChannels.computerUseLeaseStatus),
  /**
   * 回答主进程挂起的电脑使用授权提问（确认行上的「允许本会话 / 拒绝」）。
   * 提问本体在 `agent.onEvent` 的 `computerUseConsentAsk`——按 requestId 对号。
   * 陈旧的请求号在主机侧被丢弃；状态变化一律听 `computerUseConsentState`。
   */
  answerConsent: (requestId: string, decision: "allowed" | "denied"): Promise<void> =>
    ipcRenderer.invoke(computerUseChannels.computerUseConsentAnswer, requestId, decision),
  /** microsandbox 的详细探测（只读）；feature flag 关闭时回 null */
  microsandboxProbe: (): Promise<MicrosandboxProbe | null> =>
    ipcRenderer.invoke(computerUseChannels.computerUseMicrosandboxProbe),
  /** Windows 软件机的只读探测；flag 关闭时回 feature-disabled 的诊断回执 */
  windowsVmProbe: (): Promise<WindowsVmProbe> =>
    ipcRenderer.invoke(computerUseChannels.computerUseWindowsVmProbe),
  /** 删除 Windows 软件机与磁盘（不可恢复；二次确认由调用方做） */
  windowsVmDestroy: (vmName: string = WINDOWS_VM_DEFAULT_NAME): Promise<WindowsVmOpResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseWindowsVmDestroy, vmName),
  /** 打开当前沙箱的 Viewer；主进程把 URL 交给内置浏览器，renderer 只拿回执 */
  openViewer: (): Promise<ComputerUseViewerResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseViewer),
  /**
   * 实例列表（PR2）：Registry 的每台微 VM + 准入事实 + 对账时间。
   * 每次操作后再拉一次（状态以主进程为准，不在 renderer 里自己猜）。
   */
  instances: (): Promise<SandboxInstanceListResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseInstances),
  /** 为一条会话键分配实例（幂等）；「新建实例」按钮用一个新键调它 */
  createInstance: (sessionId: string): Promise<SandboxInstanceOpResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseInstanceCreate, sessionId),
  stopInstance: (instanceId: string): Promise<SandboxInstanceOpResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseInstanceStop, instanceId),
  resetInstance: (instanceId: string): Promise<SandboxInstanceOpResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseInstanceReset, instanceId),
  destroyInstance: (instanceId: string): Promise<SandboxInstanceOpResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseInstanceDestroy, instanceId),
  adoptInstance: (msbName: string): Promise<SandboxInstanceOpResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseInstanceAdopt, msbName),
  /** 打开某台实例的 Viewer（主进程发一次性 ticket 并交给内置浏览器） */
  instanceViewer: (instanceId: string): Promise<ComputerUseViewerResult> =>
    ipcRenderer.invoke(computerUseChannels.computerUseInstanceViewer, instanceId),
  onStatus: (listener: (status: SandboxStatus) => void): (() => void) => {
    const handler = (_event: unknown, status: SandboxStatus): void => listener(status);
    ipcRenderer.on(computerUseChannels.computerUseStatus, handler);
    return () => ipcRenderer.removeListener(computerUseChannels.computerUseStatus, handler);
  },
} as const;
