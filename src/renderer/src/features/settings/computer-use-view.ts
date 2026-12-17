/**
 * 「电脑使用」设置页的纯派生层：五态状态机 → 界面形态的全部换算。
 * 不碰 React、不碰 IPC（api 调用都留在 SettingsView.tsx），`node --test` 直接测
 * （computer-use-view.test.ts）。规矩照 shell/row-status.ts：图标 + 文字说话，
 * 颜色只是第二信号，tone 只装 CSS 变量名、不装裸色（设计系统硬规则）。
 */
import type { IconName } from "../../shell/Icon";
import type { Messages } from "../../messages-en.ts";
import {
  COMPUTER_USE_DEFAULT_ALLOW_NETWORK,
  COMPUTER_USE_DEFAULT_BACKEND,
  COMPUTER_USE_DEFAULT_BROWSER,
  backendNetworkControl,
  computerUseBackendChoices,
  type ComputerUseBackend,
  type ComputerUseBackendChoice,
  type ComputerUseBrowser,
  type ComputerUseProbeResult,
  type ComputerUseScreenshotResult,
  type MicrosandboxProbe,
  type WindowsVmBlockerCode,
  type WindowsVmErrorCode,
  type WindowsVmProbe,
  type SandboxAdmission,
  type SandboxInstanceErrorCode,
  type SandboxInstanceRow,
  type SandboxInstanceState,
  type SandboxState,
  type SandboxStatus,
} from "../../../../shared/computer-use.ts";
import type { AppSettings, SettingsPatch } from "../../../../shared/settings.ts";
import { computerUsePlatformSupport, type ComputerUsePlatformSupport } from "../../../../shared/computer-use-platform.ts";

/**
 * 设置 › 电脑使用 这一页画什么：平台支持 → 控件 / 警示卡 / 中性提示。
 *
 * 非 Windows 上一整组控件全是「点了必失败」——start 在主进程就拒，模型那边也不注册工具。
 * 所以整页换成一张说明卡（不渲染任何会真去启动沙箱的按钮），但**入口不藏**：藏掉会让
 * 用户以为页面坏了。判定与主进程、agent 工具注册读同一个谓词（shared/computer-use-platform.ts）。
 *
 * 第三种是 preload 桥没就绪（`api.platform` 是空串，见 renderer/src/api.ts 的 bridgeless）：
 * 此刻全部 IPC 都不可用，再报一张「平台不支持」的卡就是把故障归错地方——既不给控件也不给卡，
 * 只留一句中性提示。空串 / 缺字段都走这一支。
 */
export type ComputerUsePage =
  | { kind: "controls" }
  | { kind: "unsupported"; support: ComputerUsePlatformSupport }
  | { kind: "unknown" };

export function computerUsePage(platform: string | null | undefined): ComputerUsePage {
  const value = typeof platform === "string" ? platform.trim() : "";
  if (value === "") return { kind: "unknown" };
  const support = computerUsePlatformSupport(value);
  return support.supported ? { kind: "controls" } : { kind: "unsupported", support };
}

/** 正在途中的那次点击；null = 没有在途动作 */
export type SandboxActionPending = "start" | "stop" | null;

export interface SandboxControl {
  canStart: boolean;
  canStop: boolean;
  canScreenshot: boolean;
}

/**
 * 五态 → 三个动作的可用性。规则来自主进程控制器的真实语义（src/main/computer-use/sandbox.ts）：
 *   start 只在 off / error 有意义（error 直接重试）；stop 幂等，starting / running / error
 *   都可点——starting 时它是「取消启动」，error 时它是「复位回 off」；截图只在 running。
 * pending 只压自己那颗按钮：starting 的 60 秒窗口里 start 本来就因状态被压着，
 * stop 必须随时可点，所以 start 在途不压 stop。
 */
export function sandboxControl(state: SandboxState, pending: SandboxActionPending): SandboxControl {
  return {
    canStart: (state === "off" || state === "error") && pending !== "start",
    canStop: (state === "starting" || state === "running" || state === "error") && pending !== "stop",
    canScreenshot: state === "running",
  };
}

/**
 * 状态兜底轮询：**事件不是唯一真相**。
 *
 * 真机 P0（2026-11-28）：QEMU 后端起起来了（进程在、端口在、截图是桌面），但主进程一条
 * `computer-use:status` 都没推——设置页一直「未启动」，「关闭」还是灰的，用户在界面上
 * 停不掉那台 VM。事件那一处已经补上（qemu.ts 每次迁移都发），但「漏一条就把用户锁死」
 * 这件事不能只靠事件：任何非稳态（启动中 / 运行中 / 关闭中）都可能在下一秒变，界面
 * 必须自己问一次主进程。
 *
 * 周期按「现在最可能发生什么」定：
 *   非稳态 / 刚点完动作 → 1.5 s（本来就在等状态变，慢一拍就难看）；
 *   off / error      → 5 s（稳定态，但**不是不轮询**：漏事件的现场恰恰是「界面说 off、
 *                        实际在跑」，若不轮询，用户永远等不到「关闭」变可点）。
 */
export const SANDBOX_STATUS_POLL_BUSY_MS = 1_500;
export const SANDBOX_STATUS_POLL_IDLE_MS = 5_000;

export function sandboxStatusPollMs(state: SandboxState, pending: boolean): number {
  if (pending) return SANDBOX_STATUS_POLL_BUSY_MS;
  return state === "starting" || state === "running" || state === "stopping"
    ? SANDBOX_STATUS_POLL_BUSY_MS
    : SANDBOX_STATUS_POLL_IDLE_MS;
}

/**
 * 两次拉到的状态是否等价（相等就不 setState，免得每 1.5–5 秒白重渲染整页）。
 * 只比这套状态机真有的字段：五个分支的并集（message / startedAt / bridgeVersion /
 * backend / agentUserName）；off 与 stopping 没有额外字段。
 */
export function sameSandboxStatus(a: SandboxStatus, b: SandboxStatus): boolean {
  if (a.state !== b.state) return false;
  const left = a as { message?: string; startedAt?: number; bridgeVersion?: string; backend?: string; agentUserName?: string };
  const right = b as typeof left;
  return (
    left.message === right.message &&
    left.startedAt === right.startedAt &&
    left.bridgeVersion === right.bridgeVersion &&
    left.backend === right.backend &&
    left.agentUserName === right.agentUserName
  );
}

export interface StatusVisual {
  icon: IconName;
  /** CSS 变量名（不写裸色），调用方挂到图标的 color 上 */
  tone: string;
  label: string;
  spin: boolean;
}

/** 五态 → 图标 / 颜色变量 / 文字。running 是唯一的上色态（success 绿），转场态画转圈。 */
export function statusVisual(state: SandboxState, t: Messages): StatusVisual {
  switch (state) {
    case "off":
      return { icon: "circle-off", tone: "var(--color-text-tertiary)", label: t.computerUse.states.off, spin: false };
    case "starting":
      return {
        icon: "loader-circle",
        tone: "var(--color-text-secondary)",
        label: t.computerUse.states.starting,
        spin: true,
      };
    case "running":
      return { icon: "circle-check", tone: "var(--color-success)", label: t.computerUse.states.running, spin: false };
    case "stopping":
      return {
        icon: "loader-circle",
        tone: "var(--color-text-secondary)",
        label: t.computerUse.states.stopping,
        spin: true,
      };
    case "error":
      return { icon: "triangle-alert", tone: "var(--color-danger)", label: t.computerUse.states.error, spin: false };
  }
}

/**
 * 出网开关的当前值：**缺席 = 缺省**（与主进程 `effectiveAllowNetwork`、控制器缺省分支读的是
 * 同一个 `COMPUTER_USE_DEFAULT_ALLOW_NETWORK`）。
 * 解析层只在用户真的动过开关时落这个键，所以 UI 必须自己兜这一层——
 * 否则新用户看到的是 Off，而沙箱实际在联网。
 */
export function allowNetworkEnabled(settings: AppSettings): boolean {
  return settings.computerUse?.allowNetwork ?? COMPUTER_USE_DEFAULT_ALLOW_NETWORK;
}

/**
 * 点一下开关要发的补丁。**只发自己改的那个键**：`SettingsStore.write` 对 computerUse 做
 * 按键合并（同 drawer / lastUsed），整对象回写会把手写的 allowedApps / browser 冲掉。
 */
export function allowNetworkPatch(enabled: boolean): Pick<SettingsPatch, "computerUse"> {
  return { computerUse: { allowNetwork: enabled } };
}

/**
 * 「允许沙箱出网」这一行在这只后端上能不能动——派生层，不碰组件。
 *
 * 为什么要有这一格：这个开关连着三个后端，其中 L2b（isolation-session）做不到断网
 * （它就在用户自己这台机器的另一个登录会话里）。以前设置页对三个后端一视同仁：用户把
 * 开关关掉，界面说「已关」，而 L2b 照样联网——**设置骗人**。现在这一行在后端做不到时
 * 变成不可操作，并把原因写在行底；**已存的值一个字节也不改**（只是不让编辑），所以
 * 换回 wsb / qemu 时用户原来的选择还在。
 *
 * 判定只读 shared 的 `backendNetworkControl`：提示词那边用的是同一个谓词，两边不会分叉。
 */
export type AllowNetworkRow =
  | { editable: true }
  /** reason / info 是那一行的人话（i18n 表里来，不在这里拼） */
  | { editable: false; reason: string; info: string };

export function allowNetworkRow(backend: ComputerUseBackend, t: Messages): AllowNetworkRow {
  if (backendNetworkControl(backend) === "enforced") return { editable: true };
  // 归因按后端分开：microsandbox / windows-vm 是独立 VM，不是「你自己电脑上的另一个登录会话」。
  if (backend === "microsandbox") {
    return {
      editable: false,
      reason: t.computerUse.allowNetworkLockedMicrosandbox,
      info: t.computerUse.allowNetworkInfoLockedMicrosandbox,
    };
  }
  if (backend === "windows-vm") {
    return {
      editable: false,
      reason: t.computerUse.allowNetworkLockedWindowsVm,
      info: t.computerUse.allowNetworkInfoLockedWindowsVm,
    };
  }
  return { editable: false, reason: t.computerUse.allowNetworkLocked, info: t.computerUse.allowNetworkInfoLocked };
}

/**
 * 沙箱浏览器的当前值：**缺席 = 缺省**（与主进程 `effectiveGuestBrowser`、桥的缺省读的是
 * 同一个 `COMPUTER_USE_DEFAULT_BROWSER`）。解析层只在用户真的选过时才落这个键。
 */
export function browserChoice(settings: AppSettings): ComputerUseBrowser {
  return settings.computerUse?.browser ?? COMPUTER_USE_DEFAULT_BROWSER;
}

/** 选一个浏览器：同样只发 browser 这一个键（不碰 allowNetwork / allowedApps） */
export function browserPatch(browser: ComputerUseBrowser): Pick<SettingsPatch, "computerUse"> {
  return { computerUse: { browser } };
}

/**
 * 「沙箱浏览器」这一行画不画。
 *
 * microsandbox 的 guest 桥把 edge / auto / chrome 一律当 chromium（bridge.py），宿主这个
 * 选择对它不生效——继续显示并允许点，就是让用户以为能选（2026-12-13 首期验收 F3）。
 * 收成一个谓词而不是在 JSX 里写 `backend !== "microsandbox"`：这条规则要能被单测直接钉住，
 * 也要让「又把它画回来」在源码守卫里红掉。
 */
export function showsBrowserChoice(backend: ComputerUseBackend): boolean {
  return backend !== "microsandbox";
}

/**
 * 隔离后端（L2 Window沙箱 / L2b 多会话隔离）的当前值。缺席 = 缺省（wsb）：
 * P2 是可选升级，不是默认路径。
 */
export function backendChoice(settings: AppSettings): ComputerUseBackend {
  return settings.computerUse?.backend ?? COMPUTER_USE_DEFAULT_BACKEND;
}

/** 换后端：只发 backend 一个键。**改完不自动重启**：正在跑的会话按它启动时的档位继续，
 *  设置页那一行常驻说明这件事（与出网开关同一条纪律）。 */
export function backendPatch(backend: ComputerUseBackend): Pick<SettingsPatch, "computerUse"> {
  return { computerUse: { backend } };
}

/** 设置页要画的一档后端 */
export interface BackendOptionView {
  id: ComputerUseBackend;
  /** 开发者后端（实验）：UI 用文字 / 图标标出来，不靠颜色 */
  experimental: boolean;
  /**
   * 已存但不在主进程给的可选列表里（开发者开关关着）。**照样画出来、保持选中、不可点**：
   * 静默把用户存的 qemu 改回 wsb 是在改写他的设置，而且下一次开开关时他又要重选一次。
   */
  locked: boolean;
}

export interface BackendChoicesView {
  options: readonly BackendOptionView[];
  /**
   * 存的是开发者后端、但开关没开：**保留选中态 + 在行下画一行警示 + 启动置灰**。
   * 主进程那边同样会拒（runtime.start 的第一道门），这里只是不让用户无谓地试。
   */
  devBlocked: boolean;
}

/**
 * 主进程给的可选列表 + 已存值 → 设置页要画的形态（纯函数，单测直接验三种状态）。
 *
 * 三态：
 *   开关开（列表含 qemu）           → 三档，qemu 标实验，可以点；
 *   开关关（列表两档）+ 存的是 wsb / isolation-session → 两档；
 *   开关关 + 存的是 qemu             → 两档 + 一个锁住的 qemu（选中），devBlocked = true。
 */
export function backendChoicesView(
  saved: ComputerUseBackend,
  choices: readonly ComputerUseBackendChoice[],
): BackendChoicesView {
  const options: BackendOptionView[] = choices.map((choice) => ({ ...choice, locked: false }));
  if (!choices.some((choice) => choice.id === saved)) {
    // 只有 qemu 会被门挡住；它的能力与开关都写在 shared 的声明里，不在这里按名字猜别的后端
    options.push({ id: saved, experimental: true, locked: true });
  }
  return { options, devBlocked: options.some((option) => option.id === saved && option.locked) };
}

/**
 * 选项 → 芯片文字。浏览器名是专有名词，不翻译（翻成「边缘」只会更难认）；
 * 只有 auto 是行为而不是名字，交回 i18n。
 */
export function browserLabel(choice: ComputerUseBrowser, autoLabel: string): string {
  if (choice === "edge") return "Edge";
  if (choice === "chrome") return "Chrome";
  if (choice === "brave") return "Brave";
  if (choice === "chromium") return "Chromium";
  return autoLabel;
}

export type ProbeVisual = { kind: "ready" } | { kind: "not-ready"; guidance: string[] };

/**
 * 探测结果 → 展示形态。guidance 是主进程给好的人话（一条一行），按行拆开、丢空行；
 * 就绪时 guidance 恒为 null，不就绪而 guidance 又空（理论外）就只剩未就绪的标题行。
 */
export function probeVisual(result: ComputerUseProbeResult): ProbeVisual {
  if (result.ready) return { kind: "ready" };
  const guidance = (result.guidance ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return { kind: "not-ready", guidance };
}

/**
 * 探测结果说平台不对 → 「启动」没有意义：主进程 start() 同样会拒（先报平台那条）。
 * 探测还没做过（null）不拦——状态机 / 主进程自己会兜底，别把首次进入页面就置灰当成默认。
 */
export function probeBlocksStart(result: ComputerUseProbeResult | null): boolean {
  return result !== null && result.platformOk === false;
}

/**
 * microsandbox 探测 → 设置页要显示的行。**原因码 → 界面语言**的翻译在 messages 里，
 * 这里只拼 facts（路径 / 版本 / 哈希），不替主进程猜原因。
 */
export function microsandboxProbeLines(
  probe: MicrosandboxProbe | null,
  t: Messages,
): string[] {
  if (probe === null) return [t.computerUse.microsandboxNotProbed];
  if (probe.ready) return [t.computerUse.microsandboxReady];
  const lines = probe.blockers.map((blocker) => {
    const base = t.computerUse.microsandboxBlockers[blocker.code] ?? blocker.code;
    const suffix = microsandboxFactSuffix(blocker.facts);
    return suffix === "" ? base : `${base}${localizedParen(t, suffix)}`;
  });
  return lines.length === 0 ? [t.computerUse.microsandboxNotProbed] : lines;
}

/** 当前文案表是不是中文：读表上的稳定语言字段（不靠对象身份；复制出来的表也一样） */
function isZhTable(t: Messages): boolean {
  return t.lang === "zh";
}

/** 把括号里的可复核事实按界面语言拼回去 */
function localizedParen(t: Messages, value: string): string {
  return isZhTable(t) ? `（${value}）` : ` (${value})`;
}

/** 多条探测提示的连接符（中文分号 / 英文分号） */
export function joinProbeLines(lines: readonly string[], t: Messages): string {
  return lines.join(isZhTable(t) ? "；" : "; ");
}

/** facts 里最适合给人看的那一个（路径优先，其次版本/哈希），没有就空串 */
function microsandboxFactSuffix(facts: Record<string, string>): string {
  const order = ["expectedPath", "manifestPath", "snapshot", "expected", "actual", "platform", "detail"];
  for (const key of order) {
    const value = facts[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return "";
}

/**
 * microsandbox 的「启动」什么时候该置灰：**探测没完成也不让点**。
 *
 * 之前只在 `probe !== null && !probe.ready` 时置灰，于是「还在探测」（undefined）与
 * 「探测结果读失败」（null）都能点，点下去吃到的是 msb 的一屏原文。现在只有
 * 「拿到了结果且 ready」才放行；主进程 start 里还会再复核一次（settings.json 可以手写）。
 */
export function microsandboxBlocksStart(
  backend: ComputerUseBackend,
  probe: MicrosandboxProbe | null | undefined,
): boolean {
  if (backend !== "microsandbox") return false;
  return probe === undefined || probe === null || probe.ready !== true;
}

/** 后端被门挡住时的行下警示：qemu 与 microsandbox 的开关和环境变量不是同一个 */
export function backendBlockedText(backend: ComputerUseBackend, t: Messages): string {
  if (backend === "microsandbox") return t.computerUse.backendMicrosandboxBlocked;
  if (backend === "windows-vm") return t.computerUse.backendWindowsVmBlocked;
  return t.computerUse.backendDevBlocked;
}

/** 同一件事放在「启动」按钮旁边的短句 */
export function backendBlockedStartText(backend: ComputerUseBackend, t: Messages): string {
  if (backend === "microsandbox") return t.computerUse.backendMicrosandboxBlockedStart;
  if (backend === "windows-vm") return t.computerUse.backendWindowsVmBlockedStart;
  return t.computerUse.backendDevBlockedStart;
}

/** 能力卡那一行的标题：microsandbox 不是 Windows Sandbox，不能一律写 Windows */
export function sandboxFeatureLabelFor(backend: ComputerUseBackend, t: Messages): string {
  if (backend === "microsandbox") return t.computerUse.sandboxFeatureMicrosandbox;
  if (backend === "windows-vm") return t.computerUse.sandboxFeatureWindowsVm;
  return t.computerUse.sandboxFeature;
}

/**
 * 能力卡里「为什么用沙箱」那句：WSB 关闭即丢弃，microsandbox 的 stop **保留实例磁盘**
 * （下次启动复用）。同一句话套到 microsandbox 上就是骗人，所以按 backend 分支。
 */
export function sandboxFeatureInfoFor(backend: ComputerUseBackend, t: Messages): string {
  if (backend === "microsandbox") return t.computerUse.sandboxFeatureInfoMicrosandbox;
  if (backend === "windows-vm") return t.computerUse.sandboxFeatureInfoWindowsVm;
  return t.computerUse.sandboxFeatureInfo;
}

/** 状态行 info：启动要等多久 / 关闭会发生什么，两个后端的答案不同 */
export function sandboxStateInfoFor(backend: ComputerUseBackend, t: Messages): string {
  if (backend === "microsandbox") return t.computerUse.sandboxStateInfoMicrosandbox;
  if (backend === "windows-vm") return t.computerUse.sandboxStateInfoWindowsVm;
  return t.computerUse.sandboxStateInfo;
}

/** 关闭前的确认句：microsandbox 要说明「磁盘保留」，别让用户以为关掉就清空 */
export function stopConfirmFor(backend: ComputerUseBackend, t: Messages): string {
  if (backend === "microsandbox") return t.computerUse.stopConfirmMicrosandbox;
  if (backend === "windows-vm") return t.computerUse.stopConfirmWindowsVm;
  return t.computerUse.stopConfirm;
}

/** 关闭中的常驻说明：WSB 会整个销毁，microsandbox 只停实例、保留磁盘 */
export function stoppingNoteFor(state: SandboxState, backend: ComputerUseBackend, t: Messages): string | null {
  if (state !== "stopping") return null;
  if (backend === "microsandbox") return t.computerUse.stoppingNoteMicrosandbox;
  if (backend === "windows-vm") return t.computerUse.stoppingNoteWindowsVm;
  return t.computerUse.stoppingNote;
}

/**
 * 后端列表拉取失败时的回退：默认两档；如果探测证明 microsandbox **已启用**
 * （没有 `feature-disabled`），就把它补进列表——否则 flag 开着的用户在这一次
 * 读取失败里会看不到自己正在用的那一档。已存的选择由 `backendChoicesView` 保证可见。
 */
export function fallbackBackendChoices(
  probe: MicrosandboxProbe | null,
  windowsProbe: WindowsVmProbe | null = null,
): readonly ComputerUseBackendChoice[] {
  const enabled = probe !== null && !probe.blockers.some((blocker) => blocker.code === "feature-disabled");
  const windowsEnabled =
    windowsProbe !== null && !windowsProbe.blockers.some((blocker) => blocker.code === "feature-disabled");
  return computerUseBackendChoices(false, enabled, windowsEnabled);
}

/** Windows 软件机探测 → 设置页要显示的行（原因码 → 界面语言；facts 拼路径/版本/数字） */
export function windowsVmProbeLines(probe: WindowsVmProbe | null, t: Messages): string[] {
  if (probe === null) return [t.computerUse.windowsVmNotProbed];
  if (probe.ready) return [t.computerUse.windowsVmReady];
  const lines = probe.blockers.map((blocker) => {
    const base = t.computerUse.windowsVmBlockers[blocker.code] ?? blocker.code;
    const suffix = windowsVmBlockerFactSuffix(blocker.code, blocker.facts, t);
    return suffix === "" ? base : `${base}${localizedParen(t, suffix)}`;
  });
  return lines.length === 0 ? [t.computerUse.windowsVmNotProbed] : lines;
}

/** 资源类 blocker 把关键数字一起拼出来（设置页能直接看到 10 / 64 这类事实） */
function windowsVmBlockerFactSuffix(code: string, facts: Record<string, string>, t: Messages): string {
  if (code === "insufficient-disk") return `${facts.freeGb ?? "?"} GB / ${facts.requiredGb ?? "?"} GB`;
  if (code === "insufficient-cpu") return `${facts.hostCores ?? "?"} / ${facts.requiredCores ?? "?"}`;
  if (code === "insufficient-memory") {
    if (facts.hostRamMb !== undefined) return `${facts.hostRamMb} MB / ${facts.requiredMb ?? "?"} MB`;
    if (facts.availableBytes !== undefined) {
      return (
        `${facts.availableBytes} / ${facts.reserveBytes ?? "?"} / ${facts.instanceBytes ?? "?"}`
      );
    }
  }
  if (code === "instance-limit") {
    const names = facts.names ?? "";
    return `${facts.instances ?? "?"} / ${facts.maxInstances ?? "?"}${names === "" ? "" : localizedParen(t, names)}`;
  }
  return windowsVmFactSuffix(facts);
}

function windowsVmFactSuffix(facts: Record<string, string>): string {
  const order = [
    "hostJsonPath",
    "manifestPath",
    "bridgeExePath",
    "sshExePath",
    "sshKeyPath",
    "expectedPath",
    "templateId",
    "templateName",
    "name",
    "expected",
    "actual",
    "field",
    "missing",
    "status",
    "detail",
    "platform",
    "reason",
    "freeGb",
    "requiredGb",
    "hostCores",
    "requiredCores",
    "hostRamMb",
    "requiredMb",
    "totalBytes",
    "availableBytes",
    "reserveBytes",
    "instanceBytes",
    "targetPresent",
  ];
  for (const key of order) {
    const value = facts[key];
    if (typeof value === "string" && value !== "") return value;
  }
  const extra = Object.entries(facts)
    .filter(([key, value]) => value !== "" && !order.includes(key))
    .map(([key, value]) => `${key}=${value}`);
  return extra.join(", ");
}

/** 探测事实行（路径 / 版本 / 哈希 / 数字）：给用户看的可复核事实，不替主进程猜原因 */
export function windowsVmFactLines(probe: WindowsVmProbe | null, t: Messages): string[] {
  if (probe === null) return [];
  const none = t.computerUse.windowsVmFactNone;
  const shortSha = (sha: string | null): string => (sha === null || sha === "" ? "" : `${sha.slice(0, 19)}…`);
  return [
    t.computerUse.windowsVmFacts.appsandbox(
      probe.appsandbox.version ?? none,
      probe.appsandbox.apiVersion ?? none,
      shortSha(probe.appsandbox.exeSha256),
    ),
    t.computerUse.windowsVmFacts.template(
      probe.template.id ?? none,
      probe.template.guestOs ?? none,
      probe.template.ready,
    ),
    t.computerUse.windowsVmFacts.vm(
      probe.vm.name,
      probe.vm.state ?? none,
      probe.vm.ramMb === null ? none : String(probe.vm.ramMb),
      probe.vm.cpuCores === null ? none : String(probe.vm.cpuCores),
      probe.vm.hddGb === null ? none : String(probe.vm.hddGb),
    ),
    t.computerUse.windowsVmFacts.bridge(
      probe.bridge.localVersion ?? none,
      shortSha(probe.bridge.localSha256),
      probe.bridge.installedVersion ?? none,
    ),
    t.computerUse.windowsVmFacts.ssh(
      probe.ssh.sshExePath,
      probe.ssh.keyPresent,
      probe.ssh.sshState === null ? none : String(probe.ssh.sshState),
    ),
  ];
}

/** windows-vm 启动前必须探测通过（与 microsandbox 同一个口径：未探测也不让点） */
export function windowsVmBlocksStart(
  backend: ComputerUseBackend,
  probe: WindowsVmProbe | null | undefined,
): boolean {
  if (backend !== "windows-vm") return false;
  return probe === undefined || probe === null || probe.ready !== true;
}

/** destroy 操作失败：code + facts → 界面语言 */
export function windowsVmOpErrorText(
  code: WindowsVmErrorCode,
  facts: Record<string, string>,
  t: Messages,
): string {
  const known = t.computerUse.windowsVmBlockers[code as WindowsVmBlockerCode];
  if (known !== undefined) {
    const suffix = windowsVmFactSuffix(facts);
    return suffix === "" ? known : `${known}${localizedParen(t, suffix)}`;
  }
  const op = t.computerUse.windowsVmOpErrors[code as keyof typeof t.computerUse.windowsVmOpErrors];
  const base = op ?? code;
  const suffix = windowsVmFactSuffix(facts);
  return suffix === "" ? base : `${base}${localizedParen(t, suffix)}`;
}

export type ShotView =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ok"; src: string; width: number; height: number; takenAt: number }
  | { kind: "failed"; message: string };

/** 截图回执 → 展示形态：成功带 data URL 与元信息；失败只留主进程给的原因原话。 */
export function shotFromResult(result: ComputerUseScreenshotResult): ShotView {
  if (result.ok) {
    return {
      kind: "ok",
      src: `data:${result.mime ?? "image/jpeg"};base64,${result.jpegBase64}`,
      width: result.nativeWidth,
      height: result.nativeHeight,
      takenAt: result.takenAt,
    };
  }
  return { kind: "failed", message: result.error };
}

/** 截图元信息（机器事实）：原始桌面尺寸 + 拍摄时间。mono 字形由组件的样式管。 */
export function shotMeta(width: number, height: number, takenAt: number, t: Messages): string {
  return `${width} × ${height} · ${t.time.dateTime(takenAt)}`;
}

// ── 每会话实例列表（PR2）─────────────────────────────────────────

export interface SandboxInstanceStateVisual {
  icon: IconName;
  label: string;
  /** CSS 变量名（设计系统：颜色是第二信号，tone 只装变量） */
  tone: string;
  spin: boolean;
}

/**
 * 实例状态 → 图标 / 文字 / 色调。与主徽标（五态）分开：这里是八档，
 * orphan / missing 是对账结果，不是生命周期迁移，文案必须说得出区别。
 */
export function instanceStateVisual(state: SandboxInstanceState, t: Messages): SandboxInstanceStateVisual {
  const labels = t.computerUse.instanceStates;
  switch (state) {
    case "creating":
      return { icon: "loader-circle", label: labels.creating, tone: "var(--color-text-secondary)", spin: true };
    case "starting":
      return { icon: "loader-circle", label: labels.starting, tone: "var(--color-text-secondary)", spin: true };
    case "running":
      return { icon: "monitor", label: labels.running, tone: "var(--color-accent)", spin: false };
    case "stopping":
      return { icon: "loader-circle", label: labels.stopping, tone: "var(--color-text-secondary)", spin: true };
    case "stopped":
      return { icon: "square", label: labels.stopped, tone: "var(--color-text-tertiary)", spin: false };
    case "error":
      return { icon: "triangle-alert", label: labels.error, tone: "var(--color-danger)", spin: false };
    case "orphan":
      return { icon: "circle-help", label: labels.orphan, tone: "var(--color-warning)", spin: false };
    case "missing":
      return { icon: "circle-off", label: labels.missing, tone: "var(--color-danger)", spin: false };
  }
}

/** 接管来的实例没有用户会话键，用「接管自 <msb 名>」；普通实例显示分配键 */
export function instanceRowTitle(row: SandboxInstanceRow, t: Messages): string {
  if (row.sessionId.startsWith("adopted:")) return t.computerUse.instanceSessionAdopted(row.msbName);
  if (row.sessionId === "") return row.msbName;
  return row.sessionId;
}

/** 端口行：孤儿实例的端口要 inspect 才知道（列表里还没读过），别编一个 0 给用户看 */
export function instanceRowInfo(row: SandboxInstanceRow, t: Messages): string {
  if (row.hostPort <= 0 || row.viewerPort <= 0) return t.computerUse.instancePortsUnknown;
  return t.computerUse.instancePorts(row.hostPort, row.viewerPort);
}

/** 字节 → MB（整数）；非数字给 0 */
function megabytes(value: string | number): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number / (1024 * 1024)) : 0;
}

/** 准入一句话：还能建几台，或为什么不能建。 */
export function instanceAdmissionLine(admission: SandboxAdmission, t: Messages): string {
  if (admission.ok) return t.computerUse.instanceCapacity(admission.facts.instances, admission.facts.maxInstances);
  if (admission.code === "instance-limit") {
    return t.computerUse.instanceLimit(admission.facts.instances, admission.facts.maxInstances);
  }
  return t.computerUse.instanceMemoryShort(
    megabytes(admission.facts.availableBytes),
    megabytes(admission.facts.reserveBytes),
    megabytes(admission.facts.instanceBytes),
  );
}

/**
 * 操作失败 → 一句界面语言的话。主进程只回原因码 + 事实（四层契约的纪律），
 * 句子在这里按界面语言拼；`facts.reason` 只是主进程日志里的原文，附在括号里帮助排查。
 */
export function instanceFailureText(
  failure: { code: SandboxInstanceErrorCode; facts: Record<string, string> },
  t: Messages,
): string {
  const sentence = t.computerUse.instanceError[failure.code];
  if (failure.code === "instance-limit") {
    return t.computerUse.instanceLimit(
      Number(failure.facts["instances"] ?? 0),
      Number(failure.facts["maxInstances"] ?? 0),
    );
  }
  if (failure.code === "insufficient-memory") {
    return t.computerUse.instanceMemoryShort(
      megabytes(failure.facts["availableBytes"] ?? 0),
      megabytes(failure.facts["reserveBytes"] ?? 0),
      megabytes(failure.facts["instanceBytes"] ?? 0),
    );
  }
  const detail = failure.facts["reason"]?.trim() ?? "";
  return detail === "" ? sentence : `${sentence}${t.computerUse.instanceDetail(detail)}`;
}

/**
 * 实例列表错误条的生命周期（PR2 F3）。
 *
 * 操作失败的那句话必须活到用户**下一次操作开始**：操作后的刷新（pull）成功不能清它，
 * 否则错误存在不超过一帧，用户只看到“按钮没反应”。刷新自己失败时换成刷新失败的话。
 */
export type InstanceErrorEvent =
  | { kind: "operation-started" }
  | { kind: "operation-failed"; text: string }
  | { kind: "refresh-failed"; text: string }
  | { kind: "refresh-succeeded" };

export function instanceErrorAfter(current: string | null, event: InstanceErrorEvent): string | null {
  switch (event.kind) {
    case "operation-started":
      return null;
    case "operation-failed":
    case "refresh-failed":
      return event.text;
    case "refresh-succeeded":
      return current;
  }
}

/** 这台实例的按钮可用性（与主进程语义同源：忙的档位不许再叠一个动作） */
export interface SandboxInstanceActions {
  canStop: boolean;
  canReset: boolean;
  canDestroy: boolean;
  canViewer: boolean;
  canAdopt: boolean;
}

export function instanceActions(row: SandboxInstanceRow): SandboxInstanceActions {
  const busy = row.state === "creating" || row.state === "starting" || row.state === "stopping";
  const orphan = row.state === "orphan";
  return {
    canStop: !busy && !orphan && row.state !== "missing",
    canReset: !busy && !orphan && row.state !== "missing",
    canDestroy: !busy,
    canViewer: row.state === "running" && !orphan,
    canAdopt: orphan,
  };
}
