/**
 * Windows Sandbox 生命周期 —— PR1 computer use 的主进程核心。
 *
 * 启动链：渲染 .wsb（原子写）→ 清掉上一局的 bridge.json 与 cmd 目录 → spawn
 * WindowsSandbox.exe → 轮询 out/bridge.json 等桥自我通告（默认 180s，冷启动实测 105s+）
 * → running。停止 = 杀掉我们 spawn 的 WindowsSandbox.exe（沙箱内一切状态随实例销毁）。
 *
 * 通道是映射文件夹里的文件对，不是网络：宿主防火墙把宿主↔沙箱 TCP 当不可测
 * （2026-10-10 真机：ICMP 通、TCP 被丢且随启动时好时坏；guest 回连方向稳定被丢），
 * 调防火墙规则要提权弹窗。文件通道每次可靠（bridge-ready.ts 有完整论证）。
 *
 * 状态机：off → starting →(bridge.json 就绪)→ running →(stop / 用户关窗)→ off，
 * starting 阶段超时 / spawn 失败 / 沙箱窗被提前关掉 → error（可 stop 回 off 或直接重试）。
 * 所有回调带 generation 校验——stop / dispose 之后，迟到的 exit / 通告不许改状态
 * （ZCode 的 generation 防陈旧绑定，同款纪律）。
 *
 * 本文件不 import electron：进程、文件系统、轮询全部依赖注入，node --test 直接可跑。
 */
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  BRIDGE_INFO_FILE,
  COMPUTER_USE_DESKTOP_KEY,
  COMPUTER_USE_CMD_DIR,
  COMPUTER_USE_DEFAULT_ALLOW_NETWORK,
  COMPUTER_USE_DEFAULT_ALLOW_AUDIO_INPUT,
  COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD,
  COMPUTER_USE_GUEST_BRIDGE_DIR,
  COMPUTER_USE_GUEST_OUT_DIR,
  COMPUTER_USE_SHUTDOWN_REQUEST_FILE,
  computerUseGuestCommands,
  type ComputerUseDelivery,
  type ComputerUseFailure,
  type ComputerUsePendingDialog,
  mergeGuestAllowExe,
  parseComputerUseAdmission,
  safeBrowserSessionId,
  type ComputerUseAdmission,
  type ComputerUseGuestCommand,
  type ComputerUseProbeResult,
  type ComputerUseScreenshotOptions,
  type ComputerUseScreenshotResult,
  type ComputerUseClipboardResult,
  type ComputerUseDialogResult,
  type ComputerUseUiaActResult,
  type ComputerUseUiaAction,
  type ComputerUseUiaFindResult,
  type ComputerUseUiaListResult,
  type ComputerUseUiaWaitResult,
  type ComputerUseUiaWmResult,
  type ComputerUseWinActResult,
  type ComputerUseWindowListResult,
  type ComputerUseWindowShotResult,
  type SandboxState,
  type SandboxStatus,
} from "../../shared/computer-use.ts";
import { writeTextAtomic } from "../atomic-write.ts";
import { probe as probeCapability } from "./capability.ts";
import { cuTexts } from "./ui-language.ts";
import type { ComputerUseUiAction } from "../../shared/computer-use-texts.ts";
import {
  controllerFailure,
  type ComputerUseStartOutcome,
  type ComputerUseStopOutcome,
  type SandboxCapabilities,
  type SandboxProviderId,
} from "./provider.ts";
import { computerUseFailureText } from "../../shared/computer-use-failure-texts.ts";
import type { ProbeDeps } from "./capability.ts";
import {
  fetchGuestScreenshot,
  fetchGuestShot,
  fetchGuestClipboard,
  fetchGuestDialog,
  fetchGuestUiaAct,
  fetchGuestUiaFind,
  fetchGuestUiaList,
  fetchGuestUiaWait,
  fetchGuestUiaWm,
  fetchGuestWindowList,
  fetchGuestWinAct,
  fetchGuestWindowShot,
  GuestCommandRejected,
  pingGuest,
  resetGuestCommandSeq,
  sendGuestCommand,
  startGuestTcpProbe,
} from "./bridge-client.ts";
import { BridgeReadyTimeoutError, waitForBridgeInfo, type BridgeInfo } from "./bridge-ready.ts";
import { announcedVersionAcceptable } from "./bridge-integrity.ts";
import type { ComputerUseBridgeVerdict } from "../../shared/computer-use-ops.ts";
import { isRemoteSessionImage, isSandboxMemoryImage, type SandboxProcessInfo } from "./process-list.ts";
import type { WsbCliPort, WsbInstance } from "./wsb-cli.ts";

/** guest 桥 exe 的文件名（guest-bridge 子代理的产物，宿主只按这个名字找） */
const GUEST_BRIDGE_EXE = "orbita-guest-bridge.exe";
const WSB_FILE_NAME = "session.wsb";
/** 映射进沙箱桌面的打包产物目录名（.wsb 的 MappedFolder 落点见 GUEST_APP_SANDBOX_FOLDER） */
const GUEST_APP_DIR_NAME = "orbita-app";
/**
 * 等桥通告的 deadline：Windows 11 25H2 真机实测冷启动（含首次拉镜像）可达 105 秒以上，
 * 60 秒会在沙箱还没进桌面时就误报超时。热启动（镜像已缓存）通常在 20 秒内。
 */
const BRIDGE_READY_TIMEOUT_MS = 180_000;
/** bridge.json 轮询间隔（映射文件夹同步是即时的，这个间隔只是读盘节奏） */
const BRIDGE_POLL_INTERVAL_MS = 500;
/** 沙箱内的固定用户桌面（.wsb 的映射目录只会落在它下面，这是 WSB 的固定行为） */
const WSB_DESKTOP_USER = "C:\\Users\\WDAGUtilityAccount\\Desktop";
/**
 * 桥目录在沙箱里的落点（.wsb 的 <SandboxFolder>，写死绝对 guest 路径）。
 *
 * **必须显式写**：MappedFolder 没有 SandboxFolder 时，WSB 按**宿主目录名**派生落点
 * （`...\dist\win-unpacked` → `Desktop\win-unpacked`），与代码里的假设无关。
 * 2026-10-24 真机咬过：三条映射都缺 SandboxFolder，`launch` 去 Desktop\orbita-app
 * 找 exe 直接扑空，沙箱侧配置也可能异常导致 LogonCommand 不跑。
 */
const GUEST_BRIDGE_SANDBOX_FOLDER = `${WSB_DESKTOP_USER}\\bin`;
/** 输出目录在沙箱里的落点（同上：显式 SandboxFolder） */
const GUEST_OUT_SANDBOX_FOLDER = `${WSB_DESKTOP_USER}\\out`;
/**
 * 打包产物目录在沙箱里的落点（同上：显式 SandboxFolder）。
 * COMPUTER_USE_GUEST_APP_EXE 从它拼出来，两边只有一个来源。
 */
const GUEST_APP_SANDBOX_FOLDER = `${WSB_DESKTOP_USER}\\${GUEST_APP_DIR_NAME}`;
/**
 * 打包产物的入口 exe 在 guest 里的路径（冒烟脚本按它 launch）。
 * 与 .wsb 里那条 app 映射的 SandboxFolder 同一个常量来源——改名字时不会只改一半。
 */
export const COMPUTER_USE_GUEST_APP_EXE = `${GUEST_APP_SANDBOX_FOLDER}\\orbita.exe`;

/**
 * L2（WSB）的能力声明 —— 全部取自这个后端已经在做的事，不是计划：
 *   - 真桌面 + 真指针：WSB 是一个 RDP 形态的完整桌面，`SendInput` 落得下去（P1 起就在用）；
 *   - 上传/下载能走：`out` 目录是双向映射的，宿主与 guest 看到同一份文件；
 *   - 不能快照：实例是「杀掉即销毁」，没有可回滚的中间态（重新起 = 冷启动 20–105 秒）；
 *   - 证据级别 `value`：桥跑在 guest 里，UIA 能读控件值（uia-list / uia-act 就在用它），
 *     所以 `confirmed` 在这里是真能拿到的，不是理论值。
 */
export const WSB_CAPABILITIES: SandboxCapabilities = {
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

// ── .wsb 生成 ──────────────────────────────────────────────────────────

export interface WsbRenderInput {
  /** 宿主的 guest-bridge 目录（内含 orbita-guest-bridge.exe），只读映射进沙箱 */
  bridgeDir: string;
  /** 宿主的输出目录，读写映射进沙箱（桥写 bridge.json / cmd 响应在这里，宿主轮询读） */
  outputDir: string;
  /**
   * 打包产物目录（`<repo>/dist/win-unpacked`，内含 orbita.exe），只读映射到沙箱
   * `C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app`。
   *
   * 只在**调用方确认它存在**时才传（sandbox.ts 的 start() 用 existsSync 判）：
   * 映射一个不存在的宿主目录会让整个 MappedFolder 失败、沙箱起不来——
   * 而没出包是开发时的常态，不该因此让人连「看一眼桌面」都用不了。
   * 真机验收步骤在 scripts/sandbox-ui-smoke.mjs 的头部注释里。
   */
  appDir?: string;
  /**
   * 沙箱是否允许出网。**缺省 = COMPUTER_USE_DEFAULT_ALLOW_NETWORK**（与开关做出来之前一致）。
   * false → `<Networking>Disable</Networking>`：沙箱里没有网络，只能做本地桌面自动化。
   * 只在这里转成 WSB 的两个字面值（官方 schema 只定义 Disable / Default，没有第三个）；
   * 缺省值本身在 shared/computer-use.ts——渲染层、effectiveAllowNetwork、控制器缺省分支
   * 都读同一份，改默认只改那里。
   */
  allowNetwork?: boolean;
  /**
   * 沙箱是否允许与宿主共享剪贴板（`.wsb` 的 ClipboardRedirection）。缺省 =
   * `COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD`（不允许）。只在 start() 读一次，下次启动生效。
   */
  allowClipboard?: boolean;
  /**
   * 沙箱是否允许麦克风输入（`.wsb` 的 AudioInput）。缺省 =
   * `COMPUTER_USE_DEFAULT_ALLOW_AUDIO_INPUT`（不允许）。只在 start() 读一次，下次启动生效。
   */
  allowAudioInput?: boolean;
  /** 架构（只在 vGPU 的缺省值上有意义：Arm64 上 WSB 默认关）。缺省 `process.arch`，测试可注入 */
  arch?: string;
}

/**
 * 沙箱的内存配额（MB）。**4GB 不是取整好看**：guest 空载 0.9–1.2GB + 每个 Edge 约 0.4GB，
 * 4 个实例需要 4GB（与 shared/computer-use.ts 的 COMPUTER_USE_BROWSER_MAX 配套）。
 * 不写这一项就退回 WSB 的默认值（不保证够），写进去才是一份可验收的契约。
 */
const WSB_MEMORY_IN_MB = 4096;

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * 渲染 .wsb。三个坑都处理在明面上：
 *  - XML 转义：宿主路径可含空格 / 中文 / &，全部过 escapeXml（含命令串里的 && → &amp;&amp;）；
 *  - 沙箱内落点：**每条映射都显式写 <SandboxFolder>**（绝对 guest 路径，写死在常量里）。
 *    不写的话 WSB 按**宿主目录名**派生落点（`...\dist\win-unpacked` → `Desktop\win-unpacked`），
 *    代码里假设的路径就全错（2026-10-24 真机：launch 扑空、桥可能压根没起）。
 *    显式写之后落点与宿主目录名无关，LogonCommand 里那条不加引号的 junction 也就不再
 *    受宿主末段名的空格 / cmd 特殊字符影响（原来的 junctionPathIssue 闸门因此删掉）。
 *  - 协议要求桥从固定路径 C:\orbita-bridge 跑，所以 LogonCommand 先用 junction（mklink /J，
 *    免提权）把 SandboxFolder 并到固定路径，再启动桥；&& 要 cmd 解释，整条命令包在
 *    cmd.exe /c 里。（junction + LogonCommand + 桌面落点均已在 Windows 11 25H2 真机验证，2026-10-10。）
 *
 * Networking 用 Default（沙箱能上网）：官方 .wsb 文档只定义 Disable / Default 两个值，
 * Default 即启用。**Default 是有意放开的攻击面**——v1 的 computer use 就是「沙箱里的网页自动化」，
 * 断网等于没有这个功能；代价是沙箱内的进程（含 agent 打开的网页）能访问网络与宿主所在内网，
 * 别把沙箱当成「防网络的隔离层」。想收紧的人可以在设置里关掉出网（`allowNetwork: false`
 * → Disable），那时沙箱只能做本地桌面自动化。
 *
 * **为什么是 .wsb 的 Networking 而不是宿主防火墙规则**：这台 VM 的网络由 WSB 自己按 .wsb 配置
 * 建，禁出网就是 schema 的一个字面值；宿主侧加防火墙规则要提权弹窗、要按 VM 的虚拟网卡认
 * （每局可能变），还可能在别的沙箱 / 用户自己的 VM 上误伤（仓规：不按镜像名杀，同理不对
 * 别人的网络下手）。代价是这个开关**只在启动沙箱时生效**：.wsb 只在 start() 里渲染一次，
 * 运行中的 VM 改不了网络——所以 UI 上写明「下次启动时生效」，不做自动重启（重启会砸掉
 * 正在跑的网页自动化，且一次 VM 冷启动真机实测可达 105 秒）。
 *
 * MemoryInMB = 4096：v1.5-1 起一个会话一个 Edge（最多 4 个实例）。10/23 真机实测，
 * 沙箱 guest 空载就占 0.9–1.2GB，每个 Edge 约 0.4GB——4 个实例叠加已经超过 2.5GB。
 * 配额不够时被动杀进程，现场是「Edge 莫名其妙退出，CDP 报没有在运行」，极难归因。
 * 元素顺序按官方 schema：MemoryInMB 在 Networking 之后、MappedFolders 之前。
 *
 * appDir（PR5，打包产物冒烟）：多一条**只读**映射，把 `<repo>/dist/win-unpacked` 放到沙箱
 * 桌面的 orbita-app/ 下（SandboxFolder 与 COMPUTER_USE_GUEST_APP_EXE 同源）。
 * 为什么只读：沙箱里跑的是一份待验收的产物，它不该回写宿主的打包目录（产物是构建结果，
 * 被沙箱改过就没法判断「验的是不是同一份」）。
 * 为什么用桌面子目录而不是 junction：SandboxFolder 直接指定落点就够了，多建一条 junction
 * 只会再给 cmd 引号规则添一个坑。
 */
export function renderWsbXml(input: WsbRenderInput): string {
  // 映射落点全部走显式 <SandboxFolder>（不靠目录名派生）。junction 的目标同时也是
  // SandboxFolder——否则「映射落在哪」与「junction 指向哪」会各说一套。
  const bridgeOnDesktop = GUEST_BRIDGE_SANDBOX_FOLDER;
  const outOnDesktop = GUEST_OUT_SANDBOX_FOLDER;
  const appDir = input.appDir;
  const appMapping =
    appDir === undefined || appDir === ""
      ? ""
      : `\n    <MappedFolder>\n      <HostFolder>${escapeXml(appDir)}</HostFolder>\n      <SandboxFolder>${escapeXml(GUEST_APP_SANDBOX_FOLDER)}</SandboxFolder>\n      <ReadOnly>true</ReadOnly>\n    </MappedFolder>`;
  // 出网开关直接落在官方 schema 的两个字面值上；元素顺序与微软文档一致（vGPU → Networking →
  // AudioInput → VideoInput → ProtectedClient → PrinterRedirection → ClipboardRedirection →
  // MemoryInMB → MappedFolders → LogonCommand），MemoryInMB 仍在 MappedFolders 之前。
  // 缺省取 shared 的常量，与控制器 / 设置页同源。
  const networking = (input.allowNetwork ?? COMPUTER_USE_DEFAULT_ALLOW_NETWORK) ? "Default" : "Disable";
  // 安全键**全部显式写出**，不依赖平台缺省（微软文档：剪贴板 / 音频缺省 Enable，
  // vGPU 非 Arm64 缺省 Enable、Arm64 缺省 Disable）。平台缺省随版本漂移时，这里仍是一份可验收的契约。
  const audioInput = (input.allowAudioInput ?? COMPUTER_USE_DEFAULT_ALLOW_AUDIO_INPUT) ? "Enable" : "Disable";
  const clipboard = (input.allowClipboard ?? COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD) ? "Enable" : "Disable";
  const vgpu = (input.arch ?? process.arch) === "arm64" ? "Disable" : "Enable";
  const guestCommand = [
    "cmd.exe /c \"",
    `mklink /J ${COMPUTER_USE_GUEST_BRIDGE_DIR} ${bridgeOnDesktop}`,
    "&&",
    `mklink /J ${COMPUTER_USE_GUEST_OUT_DIR} ${outOnDesktop}`,
    "&&",
    // 桥的标准输出/错误重定向进 out 目录：桥的日志自动落在宿主侧，沙箱出问题不用猜
    `${COMPUTER_USE_GUEST_BRIDGE_DIR}\\${GUEST_BRIDGE_EXE} --out-dir ${COMPUTER_USE_GUEST_OUT_DIR} --backend=wsb 1> ${COMPUTER_USE_GUEST_OUT_DIR}\\bridge.log 2>&1`,
    "\"",
  ].join(" ");
  return `<?xml version="1.0" encoding="utf-8"?>
<Configuration>
  <vGPU>${vgpu}</vGPU>
  <Networking>${networking}</Networking>
  <AudioInput>${audioInput}</AudioInput>
  <VideoInput>Disable</VideoInput>
  <ProtectedClient>Disable</ProtectedClient>
  <PrinterRedirection>Disable</PrinterRedirection>
  <ClipboardRedirection>${clipboard}</ClipboardRedirection>
  <MemoryInMB>${WSB_MEMORY_IN_MB}</MemoryInMB>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>${escapeXml(input.bridgeDir)}</HostFolder>
      <SandboxFolder>${escapeXml(GUEST_BRIDGE_SANDBOX_FOLDER)}</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>${escapeXml(input.outputDir)}</HostFolder>
      <SandboxFolder>${escapeXml(GUEST_OUT_SANDBOX_FOLDER)}</SandboxFolder>
      <ReadOnly>false</ReadOnly>
    </MappedFolder>${appMapping}
  </MappedFolders>
  <LogonCommand>
    <Command>${escapeXml(guestCommand)}</Command>
  </LogonCommand>
</Configuration>
`;
}

// ── 控制器 ─────────────────────────────────────────────────────────────

/**
 * 我们 spawn 出来的沙箱进程的最小面。收窄成接口而不是直接用 ChildProcess：
 * 状态机测试注入一个只有 on/kill 的假进程就行，不用碰真的子进程类型。
 *
 * pid / exitCode 是给「确认真的死了」用的（stop 的收尾链），**可选**：假进程可以不实现，
 * 那种情况下只剩 exit 事件一个信号源。
 */
export interface SandboxProcess {
  on(event: "exit", listener: (code: number | null) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  kill(): boolean;
  /** 进程 id（升级杀 `taskkill /PID <pid> /T /F` 要它） */
  readonly pid?: number;
  /** 退出码：null = 还在跑（Node 的 ChildProcess 语义）；没这个字段就只能靠 exit 事件判断 */
  readonly exitCode?: number | null;
}

/**
 * `yielded` / `waitedMs`（桥 0.11.0）是「这条动作被推迟过」的唯一回执信号：用户正在沙箱里
 * 打字/点击时，像素动作会被推到用户停手之后再做。两者都在成功支的顶层（和 resp 并列）。
 * **没让路时一个字都不多**：回执形状与改前逐字一致。
 */
export type GuestCommandReply =
  | {
      ok: true;
      resp: Record<string, unknown>;
      /** 应用级准入（桥 0.11.0）：只有 click / scroll 带；老桥带 targetExe 但不会是空串以外的值 */
      admission?: ComputerUseAdmission;
      /** 让路（桥 0.11.0）：用户刚输入过，这一下等过他停手 */
      yielded?: boolean;
      /** 实际推迟了多少毫秒（只有 yielded 时才有意义） */
      waitedMs?: number;
    }
  | {
      ok: false;
      error: string;
      delivery?: ComputerUseDelivery;
      /** 桥的机器可读错误码（password-field / dialog-pending） */
      errorCode?: string;
      /** 失败后会话仍可用（dialog-pending） */
      recoverable?: boolean;
      /** dialog-pending 时附带的对话框事实 */
      dialog?: ComputerUsePendingDialog;
    };

/**
 * 让路字段：桥只在自己推迟过动作时才写 `yielded:true`（连带 `waitedMs`）。
 * 其余情况一个字都不加——上层不能因为「没这字段」就当成「没让路」以外的意思。
 */
function deferredOf(resp: Record<string, unknown>): { yielded?: boolean; waitedMs?: number } {
  if (resp.yielded !== true) return {};
  return { yielded: true, ...(typeof resp.waitedMs === "number" ? { waitedMs: resp.waitedMs } : {}) };
}

/** 带 JPEG 兄弟文件的 guest 命令结果（cdp-shot 与像素截图共用） */
export type GuestShotReply =
  | { ok: true; jpeg: Uint8Array; resp: Record<string, unknown> }
  | { ok: false; error: string };

export interface SandboxDeps {
  /** userData/computer-use：session.wsb 与 out/（读写映射的宿主侧）都落这里 */
  computerUseDir: string;
  /** guest-bridge 目录（内含 orbita-guest-bridge.exe）。开发 = 仓库 guest-bridge/bin；打包 = resources/guest-bridge */
  bridgeDir: string;
  /** WindowsSandbox.exe 绝对路径（index.ts 用 capability.windowsSandboxExePath() 解出） */
  sandboxExePath: string;
  /**
   * 打包产物目录（`<repo>/dist/win-unpacked`）。**默认不传**：主进程的沙箱不需要它，
   * 只有 scripts/sandbox-ui-smoke.mjs（打包版 UI 冒烟）传——把待验收的产物只读映射进
   * 沙箱桌面的 orbita-app/。
   *
   * 不传 / 目录不存在时 .wsb 少一条映射，沙箱照常起（不能因为没出包就连「看一眼桌面」
   * 都用不了），但日志里会明说「没找到打包产物」。
   */
  appDir?: string;
  /**
   * 沙箱是否允许出网（每次 start() 读一次，写进 .wsb）。缺省 = COMPUTER_USE_DEFAULT_ALLOW_NETWORK
   * ——测试不注入时走与开关做出来之前完全一致的行为。允许返回 Promise：settings.read() 是异步的，
   * index.ts 里就是直接接它（SettingsStore 有缓存，命中时几乎零成本）。
   *
   * **只在 start() 读一次**：运行中改设置不影响已经在跑的 VM（.wsb 早已交给 WSB），
   * UI 上写明「下次启动沙箱时生效」。
   */
  allowNetwork?: () => boolean | Promise<boolean>;
  /**
   * 沙箱能否与宿主共享剪贴板（`.wsb` 的 ClipboardRedirection）。缺省 = shared 的
   * `COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD`（不允许）。与 allowNetwork 同一读法：只在 start()
   * 读一次，运行中改设置不影响已在跑的 VM。
   */
  allowClipboard?: () => boolean | Promise<boolean>;
  /** 沙箱能否用麦克风（`.wsb` 的 AudioInput）。缺省 = 不允许。同一条生效时机。 */
  allowAudioInput?: () => boolean | Promise<boolean>;
  /**
   * 读启动开关（allowNetwork / allowClipboard / allowAudioInput）的上限，缺省 2_000ms。
   * 超时按各自缺省并留日志。
   *
   * 为什么要有顶：这次读取卡在 start() 的启动路径上、且在 `deadline` 建立之前——
   * getter 悬挂（settings.read() 碰上被锁住的文件、未来换成远程读）会让状态机永远停在
   * starting 且没有任何兜底计时。一个上限把「starting 一定有 deadline」变成不变式。
   * 2 秒：读写一次本地 JSON 正常是毫秒级，2 秒已经足够宽容。测试传小值验超时路径。
   */
  allowNetworkTimeoutMs?: number;
  /**
   * 沙箱里的**应用级准入白名单**（设置 › 电脑使用 的 `allowedApps`，缺省 = 只认 msedge.exe）。
   * 控制器把 `effectiveGuestAllowExe(await settings.read())` 的结果交下来，注入到
   * click / scroll / uia-act 三条命令的 `allowExe` 字段里，由桥在 guest 内判定。
   *
   * **每条做准入判定的命令现读一次**（SettingsStore 有缓存，命中时几乎零成本）：
   * 与 allowNetwork 不同，这张表不写进 .wsb，改了下一条命令就生效。
   * 读失败 / 没注入按内置默认——准入是观察模式，读不动设置不该让输入命令发不出去。
   */
  allowedApps?: () => readonly string[] | Promise<readonly string[]>;
  /** 默认 process.platform，测试可注入。非 win32 时 start() 直接拒——先报平台，再谈文件 */
  platform?: NodeJS.Platform;
  /**
   * guest 桥完整性校验（P0-5）。index.ts 接 verifyBridge（开发 = pin sidecar，打包 = pin / 签名）。
   * 不注入 = 跳过（单测与旧调用方），生产必须接。
   */
  bridgeIntegrity?: () => Promise<ComputerUseBridgeVerdict>;
  /**
   * Windows Sandbox CLI（24H2+，可选）。探测不到 / 不支持的子命令时**整体回退**到现有的
   * `.wsb` + PID 路径：CLI 只是更准的观测与停止方式，不是新的必需依赖。
   * 不传 = 完全走旧路径（单测默认）。
   */
  wsbCli?: WsbCliPort;
  /** 真 spawn 在 index.ts 接线；测试注入假进程。**测试绝不许传真 spawn**（沙箱窗口是用户可见面） */
  spawnSandbox: (wsbPath: string) => SandboxProcess;
  /** 默认 existsSync */
  fileExists?: (path: string) => boolean;
  /** 等桥通告的 deadline，默认 180_000（冷启动实测 105s+）；测试传小值验超时路径 */
  readyTimeoutMs?: number;
  /** bridge.json 轮询间隔，默认 500ms；测试传小值 */
  bridgePollIntervalMs?: number;
  /**
   * 命令超时的覆盖值（测试传小值）。不传就按**命令类**取：cdp-* 走 COMPUTER_USE_CDP_TIMEOUT_MS，
   * 其余（像素 / 桌面）走 GUEST_COMMAND_TIMEOUT_MS（规则在 shared/computer-use.ts）。
   */
  guestTimeoutMs?: number;
  /** 状态机每次迁移的出口（index.ts 接 broadcastComputerUseStatus） */
  onStatus?: (status: SandboxStatus) => void;
  /** 默认 console.log */
  log?: (message: string) => void;
  /**
   * 升级杀：按 PID 再杀一次进程树。生产在 index.ts 接真 `taskkill /PID <pid> /T /F`
   * （沙箱是 launcher + WindowsSandboxClient 两棵树，单进程杀会留孤儿窗口与 ~2GB 的 VM）；
   * 不接就退回再调一次 child.kill()。**不许按镜像名杀**（仓规：禁 pkill/killall 式按名字匹配）。
   */
  killTreeByPid?: (pid: number) => void;
  /** kill 之后多久没确认退出就升级杀，默认 3_000；测试传小值 */
  killFallbackMs?: number;
  /** 升级之后再等多久仍不退出就收尾，默认 5_000；测试传小值 */
  killEscalationMs?: number;
  /**
   * 优雅关闭给多久：「关窗 + 替他按下确认框的 Ok」之后等这批 PID 自己消失。
   * 默认 25_000——真机实测从确认到 vmwp / vmmemWindowsSandbox 退出要 9~12 秒，
   * 留足确认框交互的余量；测试传小值。
   */
  gracefulCloseMs?: number;
  /**
   * stop() 的观察窗口（只在接了 listSandboxProcesses 时生效）：新架构下 stop 那一刻
   * 「基线差集」为空不代表没有沙箱——VM 可能晚几秒才出现（2026-10-27 的泄漏就是这个时序）。
   * 窗口内一直为空才算「真的没有要等的」。默认 10_000；测试传小值。
   */
  stopSettleMs?: number;
  /** 收尾轮询节奏，默认 500ms；测试传小值（只在 observation 路径上生效） */
  stopObserveIntervalMs?: number;
  /** guest 关机（桥已在跑）之后等多久，默认 40_000（真机实测 19.3 秒清空）；测试传小值 */
  guestShutdownMs?: number;
  /** guest 关机（沙箱还在启动、桥没登入）之后等多久，默认 60_000；测试传小值 */
  guestBootShutdownMs?: number;
  /**
   * stopping 的总预算，默认 90_000。超了还没确认退出就转 error（消息里写清还剩什么、
   * 怎么手动清），**不假装 off**——那会让「未启动」和「VM 还在吃 3~6GB」同时成立。
   */
  stopTotalTimeoutMs?: number;
  /**
   * 观测沙箱侧进程（镜像名 + PID），只读。
   *
   * 2026-10-23（Windows 更新后的新沙箱架构）实测：`WindowsSandbox.exe` 只是启动器——
   * 它把 VM 交给 WindowsSandboxServer 后 **0 秒就以 code 0 退出**，真正占内存的是
   * Server / RemoteSession / vmwp 三类进程。于是老办法（杀 launcher 的进程树）失效：
   * stop 时那个 child 早就没了。这里改成「启动前记基线、stop 时按新出现的进程收」，
   * 仍然**不按镜像名杀**——只碰我们自己启动后新出现的那些。
   * 带镜像名是为了挑出 RemoteSession 去**优雅关窗**（强杀它会从宿主泄漏 VM）。
   * 生产在 index.ts 用 tasklist 接；不接就只有旧架构的路径。
   */
  listSandboxProcesses?: () => SandboxProcessInfo[];
  /**
   * 让 guest 自己关机（首选路径，2026-11-13）。生产在 index.ts 实现两步：
   *   ① 原子写 `out/shutdown.request`——**「刚起就关」那一刻命令通道还没通**，只有文件能
   *      把意图带进沙箱：桥登入后第一件事就是读它并关机（guest-bridge 0.13.0）；
   *   ② 再发一条 `shutdown` 命令（桥已经在跑时走这条路，文件通道 / TCP 都行）。
   * 为什么不是「点窗口 X + 按确认框」：真机实测关窗脚本 33 秒里 18.7 秒花在 Add-Type 加载
   * WinForms、PowerShell 自己还要 7–29 秒启动，UIA 对确认框还会无限期阻塞——任何超时都不够。
   * 不接就只有关窗脚本那条老路。
   */
  requestGuestShutdown?: (outDir: string) => Promise<void>;
  /**
   * 关掉沙箱窗口：关窗 + 替用户按下沙箱自己的确认框（用 UI Automation 直接 Invoke Ok；
   * SendKeys 的 Enter 真机实测按不掉它）。光发 CloseMainWindow 会停在确认框上，没人按
   * 就等于没关，最后退回强杀而泄漏 VM。生产在 index.ts 跑 close-window-script.ts 生成的
   * 脚本。不发就只有强杀链——强杀会杀掉窗口进程却把 VM 留给宿主（2026-10-23 实测，各 ~3.5GB）。
   * **可以是异步的**（生产改成 spawn + 超时）：它内部可能要跑 30 秒以上，不许堵住主进程。
   */
  closeSandboxWindow?: (pid: number) => void | Promise<void>;
}

/**
 * stop() 发起 kill 之后等多久还没确认退出就升级杀。
 * 2026-10-14 真机咬两次：原来的 3 秒兜底定时器直接宣布 off，而进程根本没死——UI 显示
 * 「未启动」，宿主却留着 ~2GB 的孤儿 VM（第二次得按 PID 手动清）。
 */
const STOP_FALLBACK_MS = 3_000;
/** 升级杀之后再等多久仍不退出就收尾（并留下「进程可能未退出」的痕迹） */
const STOP_ESCALATION_MS = 5_000;
/**
 * guest 关机之后等多久（桥已经在跑）：2026-11-13 真机实测 shutdown 发出去
 * **19.3 秒**整条链（RemoteSession → Server → vmwp → vmmem）清空；给到 40 秒。
 */
const STOP_GUEST_SHUTDOWN_MS = 40_000;
/**
 * 「还在启动中」时等多久：guest 还没登入，桥读不到请求文件。真机实测从 spawn 到桥通告
 * 30–60 秒（映射文件夹热身 + 机器忙时的进程创建开销），加关机本身 15–20 秒。
 * 2026-11-13 验收第一轮给 60 秒不够：那台机器上 VM 在 60 秒时还没登入，白等一轮。
 * 给到 90 秒；超过它还没清，说明沙箱压根没起来，交给关窗脚本 / 强杀链。
 */
const STOP_GUEST_BOOT_MS = 90_000;
/**
 * 等 guest 开机 / 关机时的观测节奏（2 秒，不是 500ms）：真机忙时一次 tasklist 就要 1–20 秒，
 * 500ms 一轮等于在 VM 开机的同时持续往机器上加负载——2026-11-13 验收第一轮里，
 * 两轮「刚起就关」的 VM 在 60 秒内都没能登入，观测本身就是嫌疑之一。
 */
const BOOT_OBSERVE_INTERVAL_MS = 2_000;
/**
 * 优雅关窗（关窗 + 替用户按确认框的 Ok）之后等多久：
 * 2026-10-23 真机实测，确认框按下之后 RemoteSession → Server → vmwp → vmmemWindowsSandbox
 * 全部退出要 9~12 秒；这里给到 25 秒——以前给 15 秒时，确认框没人按（弹出到被关掉的那段时间
 * 也算在内）会卡在窗口上直接超时，白等一轮才退回强杀。
 */
const STOP_GRACEFUL_MS = 25_000;
/**
 * stop() 的**观察窗口**（只在接了 `listSandboxProcesses` 时生效）。
 *
 * 2026-10-27 真机验收咬一次：3 次停止里 1 次泄漏——`stop()` 10ms 就报 off，60 秒后
 * `RemoteSession` / `Server` / `vmwp` / `vmmemWindowsSandbox` 全在、窗口还开着。根因是
 * 新架构下启动器在 starting 阶段就 exit 0，`stop()` 时 child 已经是 null；而那一刻
 * `newSandboxPids()` 恰好还没看到任何进程（VM 正在起），于是「一只都没起来」被当成
 * 「没有要等的证据」立刻宣布 off。
 *
 * 所以空列表**不能**当即结论：要么连续 STOP_QUIET_ROUNDS 轮、间隔 STOP_OBSERVE_INTERVAL_MS
 * 都为空，要么看满这个窗口。窗口内一旦出现进程就转入正常收尾链（关窗 → 强杀 → 升级）。
 */
const STOP_SETTLE_MS = 10_000;
/** 观察窗口 / 收尾轮询的节奏（读一次 tasklist 约 50~200ms，500ms 不会把 CPU 打满） */
const STOP_OBSERVE_INTERVAL_MS = 500;
/** 观察窗口内连续这么多轮都为空，才允许把「空」当结论（单次空可能是 VM 还没起来） */
const STOP_QUIET_ROUNDS = 3;
/**
 * stopping 的总预算：超过它还没确认退出就转 error，**不假装 off**。
 * 120 秒 = 观察窗口 10s + guest 关机（刚起就关：等登入 90s；运行中：15~20s 就退）
 * + 关窗脚本 25s + 强杀 3s + 升级 5s + 真机 VM 收尾的抖动余量。
 * 为什么不是 60 秒：真机实测「刚起就关」这一档，VM 登入本身就要 30–60 秒（机器忙时更久），
 * 60 秒会把一次最终会干净的关闭判成失败，然后把用户推去做手动清 VM。
 * 转 error 时把「还剩哪些 PID / 怎么手动清」写进消息——UI 上「未启动」而 VM 还在吃
 * 3~6GB，比报一个错坑得多（攒几次会报「与该服务器建立的会话太多」，新沙箱都起不来）。
 */
const STOP_TOTAL_TIMEOUT_MS = 120_000;
/** 退出确认的轮询节奏：exit 事件是主路径，这个是兜底信号（二者取先到） */
const EXIT_POLL_INTERVAL_MS = 250;
/**
 * 读取出网开关的上限（见 deps.allowNetworkTimeoutMs 的理由）。
 * 2 秒：读一次本地 settings.json 正常是毫秒级，2 秒已足够宽容，超了就是真出事了。
 */
const ALLOW_NETWORK_READ_TIMEOUT_MS = 2_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class SandboxController {
  readonly id: SandboxProviderId = "wsb";
  readonly capabilities: SandboxCapabilities = WSB_CAPABILITIES;
  private readonly deps: SandboxDeps;
  private state: SandboxState = "off";
  /** 状态为 error 时的结构化原因（code + detail/params）；文案由 renderer 按语言组装 */
  private errorFailure: ComputerUseFailure | null = null;
  /** 每次新 start 递增；迟到的回调对不上号就丢弃 */
  private generation = 0;
  private bridge: BridgeInfo | null = null;
  private startedAt = 0;
  private child: SandboxProcess | null = null;
  /** start 前观测到的沙箱侧进程 PID（新架构下 stop 用它算「我们这只沙箱」） */
  private baselinePids: number[] = [];
  private stopFallbackTimer: NodeJS.Timeout | null = null;
  /** 升级杀之后的第二个窗口 */
  private escalationTimer: NodeJS.Timeout | null = null;
  /** 退出确认的轮询（exit 事件的兜底信号） */
  private exitWatchTimer: NodeJS.Timeout | null = null;
  /**
   * 这次 stop 是在 starting 阶段点的吗（2026-11-13）。决定 guest 关机等多久：
   * 刚起就关时桥还没登入，请求只能躺在 out/shutdown.request 里等它开机——真机 30–50 秒。
   */
  private stopRequestedWhileStarting = false;
  /**
   * 已经为哪一局起过收尾链。stop() 与 onChildExit 都会调 stopOrphans——2026-11-13 验收里
   * 「刚起就关」同时跑了两条（日志里「让 guest 自己关机」出现两次，关机请求也写了两遍）。
   * 一条就够：收尾链自己会等。
   */
  private stopChainGeneration = -1;
  /**
   * 我们这只沙箱在 Windows Sandbox CLI 里的 id（24H2+；拿不到 = null）。
   * 只在「启动前 list 为空、启动后 list 恰好一只」时记录——那才确定是我们的，
   * **绝不按镜像名 / 进程名猜**。停止时只按这个 id 发 wsb stop。
   */
  private cliInstanceId: string | null = null;

  constructor(deps: SandboxDeps) {
    this.deps = deps;
  }

  /** 一块共享屏幕：所有会话排队用同一个桌面（全局独占键） */
  desktopKey(): string {
    return COMPUTER_USE_DESKTOP_KEY;
  }

  /**
   * 宿主 cancel → guest 桥的取消标记（桥 0.17.0）。
   *
   * 写在 `out/cancel/<安全化会话 id>.json`：与 `shutdown.request` 同一条映射目录通道，
   * 不依赖 TCP 是否活着。**不等待桥回执**，也不看沙箱状态（没在跑时写下去也只是落在
   * 下一局会被清掉的目录里；桥起来时会先清 cancel 目录）。幂等：重复 cancel 覆盖同一个文件。
   *
   * 会话 id 是外部输入，必须按桥的同一把尺子安全化（`safeBrowserSessionId` 与 guest 的
   * `CdpSessions.SafeSessionId` 逐字一致），否则 `..\` 能把标记写出 out 目录。
   */
  async cancelGuest(sessionId: string): Promise<void> {
    const key = safeBrowserSessionId(sessionId);
    // cancelledAt 是**发出时刻**（毫秒）：桥拿它和命令请求里的 sentAt 比，
    // cancelledAt >= sentAt = 取消的是这一轮；更小 = 上一轮遗留，开始新命令时吃掉。
    await writeTextAtomic(
      join(this.outDir(), "cancel", `${key}.json`),
      `${JSON.stringify({ session: sessionId, at: new Date().toISOString(), cancelledAt: Date.now() })}\n`,
    );
  }

  status(): SandboxStatus {
    switch (this.state) {
      case "off":
        return { state: "off" };
      case "starting":
        return { state: "starting", startedAt: this.startedAt };
      case "running":
        return {
          state: "running",
          startedAt: this.startedAt,
          bridgeVersion: this.bridge?.version ?? "",
        };
      case "stopping":
        return { state: "stopping" };
      case "error":
        return { state: "error", error: this.errorFailure ?? { code: "unknown" } };
    }
  }

  /** 能力探测（全只读）。委托 capability.ts，这里只是门面。 */
  /**
   * 能力探测（全只读）。委托 capability.ts，这里只是门面。
   *
   * `deps` 只为运行时门面（runtime.ts）而开：L2b 的依赖检查要跟着同一份结果走，
   * 而 probeCapability 需要注入那个（会加载原生 DLL 的）探测函数。不传 = 不查 L2b。
   */
  probe(deps?: ProbeDeps): Promise<ComputerUseProbeResult> {
    return probeCapability(deps ?? {});
  }

  async start(): Promise<ComputerUseStartOutcome> {
    // 平台不对时这是第一个该报的事：先报平台，再谈文件存在性——macOS/Linux 上报
    // 「先运行 bun run build:bridge」是误导（桥编不了，编了也没沙箱可跑）。
    // 文案与 probe 指引读同一份（platformGuidance）：macOS 上要告诉用户浏览器档照常能用。
    const platform = this.deps.platform ?? process.platform;
    if (platform !== "win32") {
      return controllerFailure({ code: platform === "darwin" ? "platform-darwin" : "platform-other" });
    }
    if (this.deps.bridgeIntegrity !== undefined) {
      const verdict = await this.deps.bridgeIntegrity();
      if (!verdict.ok) {
        return controllerFailure({
          code: "bridge-integrity-refused",
          detail: verdict.detail,
          params: { reason: verdict.reason },
        });
      }
      if (verdict.devUnverified) {
        console.warn("[computer-use] 开发构建：guest 桥没有钉住哈希，按未校验运行（生产包会拒绝）");
      }
    }
    if (this.state === "starting") return controllerFailure({ code: "sandbox-already-starting" });
    if (this.state === "running") return controllerFailure({ code: "sandbox-already-running" });
    if (this.state === "stopping") return controllerFailure({ code: "sandbox-already-stopping" });
    // 廉价前置检查（两个文件存在性；reg query 那种秒级慢查询留给 probe，不拖在这里）
    const fileExists = this.deps.fileExists ?? existsSync;
    const bridgeExePath = join(this.deps.bridgeDir, GUEST_BRIDGE_EXE);
    if (!fileExists(bridgeExePath)) {
      return controllerFailure({ code: "bridge-exe-missing", detail: bridgeExePath });
    }
    if (!fileExists(this.deps.sandboxExePath)) {
      return controllerFailure({ code: "sandbox-exe-missing", detail: this.deps.sandboxExePath });
    }
    // 映射落点由 .wsb 的 <SandboxFolder> 写死，与宿主目录末段名无关——这里不再有
    // 「末段名带空格会切坏 junction」的闸门（路径不再进命令串）
    const outputDir = join(this.deps.computerUseDir, "out");

    // 起之前先看有没有上一只沙箱还在。**Windows 同时只允许一只**：旧的那只占着位置时，
    // 新的一只永远起不来——它的 bridge.json 早被清掉、不会再写，于是白等满 180 秒才报超时
    // （2026-11-13 验收：用户从「出错」态点启动，白等 180s × 1 次）。提前说清楚，
    // 比让人对着「启动中…」等三分钟强。
    // **只看真正占着 WSB 实例槽的那两个**（Server / RemoteSession），不看 vmwp / vmmem：
    // 后两个是上一台强杀后还没收完的壳（实测 6 分钟才自清），它们不挡新沙箱起来——
    // 一律拦会让「残留 VM 还没退完」这段时间里整个功能都用不了（2026-11-13 复测撞到）。
    const leftover = (this.deps.listSandboxProcesses?.() ?? []).filter((process) =>
      /WindowsSandboxServer|WindowsSandboxRemote/i.test(process.image),
    );
    if (leftover.length > 0) {
      const names = [...new Set(leftover.map((process) => process.image))].join(" / ");
      return controllerFailure({ code: "another-sandbox-running", detail: names });
    }

    // CLI（24H2+）能 list 时先用它看一眼：它比 tasklist 更能区分「是不是同一只沙箱」。
    // 探测不到 / 旧版 / 命令失败 → null（完全回退到下面的进程检查，行为与改前一致）。
    const cliLive = await this.listViaWsbCli();
    if (cliLive !== null && cliLive.length > 0) {
      const names = cliLive.map((instance) => instance.name ?? instance.id).join(" / ");
      return controllerFailure({ code: "another-sandbox-running", detail: names });
    }

    const generation = ++this.generation;
    this.cliInstanceId = null;
    // 新一局开始：上一局可能还有没走完的收尾链（兜底 / 升级窗口 / 退出轮询），先全清
    this.clearTimers();
    this.bridge = null;
    this.startedAt = Date.now();
    this.transition("starting");
    try {
      // .wsb 原子落盘（临时文件 + rename 的仓规同样管它）；读写映射的 out 目录顺手建好
      await mkdir(outputDir, { recursive: true });
      // 上一局残留的通告与命令文件必须先清掉，不然轮询会捡到上一局沙箱的死人文件；
      // 序号一并归零：guest 桥的快路径直探 cmd-000001.req.json，宿主接着上局的数字往下走
      // 会让它一直落空，只能等 4 秒一次的全量枚举（bridge-client.ts 的 resetGuestCommandSeq）
      await rm(join(outputDir, BRIDGE_INFO_FILE), { force: true });
      // 上一局「停止」可能落过关机请求而那只沙箱根本没登入（请求还躺着）：不清掉的话，
      // 这一局一登入就会被自己关掉。清它和清 bridge.json 是同一条纪律：开局先扫干净。
      await rm(join(outputDir, COMPUTER_USE_SHUTDOWN_REQUEST_FILE), { force: true });
      await rm(join(outputDir, COMPUTER_USE_CMD_DIR), { recursive: true, force: true });
      resetGuestCommandSeq();
      const wsbPath = join(this.deps.computerUseDir, WSB_FILE_NAME);
      // 打包产物映射（可选）：只有目录真的存在才写进 .wsb——映射一个不存在的宿主目录
      // 会让整个 MappedFolder 失败、沙箱根本起不来。缺产物时把下一步说清楚（写日志，
      // 因为沙箱本身没错，不该把它挡成启动失败）。
      const appDir = this.deps.appDir;
      const appMapped = appDir !== undefined && appDir !== "" && fileExists(appDir);
      if (appDir !== undefined && appDir !== "" && !appMapped) {
        this.log(
          `没有找到打包产物（${appDir}），本次沙箱不带 UI 冒烟映射——` +
            "要验打包版能否启动渲染，先在仓库根跑 bun run dist:win（出 dist/win-unpacked）再启动沙箱",
        );
      }
      await writeTextAtomic(
        wsbPath,
        renderWsbXml({
          bridgeDir: this.deps.bridgeDir,
          outputDir,
          ...(appMapped ? { appDir } : {}),
          allowNetwork: await this.allowNetwork(),
          allowClipboard: await this.allowClipboard(),
          allowAudioInput: await this.allowAudioInput(),
        }),
      );
      if (appMapped) this.log(`打包产物已只读映射进沙箱：${appDir} → ${COMPUTER_USE_GUEST_APP_EXE}`);

      // 新架构：启动器 spawn 后很快 exit 0，沙箱活在 Server/RemoteSession/vmwp 里。
      // 基线要在 spawn **之前**记——spawn 之后它们就开始出现
      this.baselinePids = (this.deps.listSandboxProcesses?.() ?? []).map((process) => process.pid);
      const child = this.deps.spawnSandbox(wsbPath);
      this.child = child;
      child.on("exit", (code) => this.onChildExit(generation, code));
      child.on("error", (cause) => this.onChildError(generation, cause));

      const readyTimeoutMs = this.deps.readyTimeoutMs ?? BRIDGE_READY_TIMEOUT_MS;
      const deadline = this.startedAt + readyTimeoutMs;
      const remainingMs = (): number => Math.max(deadline - Date.now(), 1);
      const info = await waitForBridgeInfo(outputDir, {
        timeoutMs: readyTimeoutMs,
        intervalMs: this.deps.bridgePollIntervalMs ?? BRIDGE_POLL_INTERVAL_MS,
        isCancelled: () => generation !== this.generation || this.phase() !== "starting",
      });
      if (info === null) {
        // 被取消：stop()/dispose() 已接管清理；若其实是沙箱进程先死（failLocal 已结算
        // 真实原因进 error 态），把真实原因带出来，不许吞成「已取消」
        if (this.phase() === "error") return controllerFailure(this.errorFailure ?? { code: "start-failed" });
        return controllerFailure({ code: "start-cancelled" });
      }
      // 通告 ≠ 能干活：映射文件夹 host→guest 方向开机后有 ~20 秒热身期（2026-10-10 实测），
      // 必须经命令通道 ping 通才算就绪。「running」的定义 = 桥真的能执行命令。
      // 先让 TCP 通道在**后台**开始连（桥 0.8.0）：真机上通告到了、guest 的网卡可能还要几秒
      // 才就绪，后台探活会短退避重试；它不等、不阻塞，也不影响下面的 ping（ping 没连上就走文件协议）。
      await startGuestTcpProbe(outputDir);
      // ping 用启动阶段的剩余预算（与等通告共享同一个 deadline）。
      let pinged: boolean;
      try {
        pinged = await this.pingWithCancel(outputDir, remainingMs(), generation);
      } catch (cause: unknown) {
        const failure: ComputerUseFailure = {
          code: "bridge-ping-failed",
          detail: cause instanceof Error ? cause.message : String(cause),
        };
        if (generation === this.generation && this.phase() === "starting") {
          this.failLocal(failure);
        }
        return controllerFailure(failure);
      }
      if (!pinged) {
        if (this.phase() === "error") return controllerFailure(this.errorFailure ?? { code: "start-failed" });
        return controllerFailure({ code: "start-cancelled" });
      }
      if (!announcedVersionAcceptable(info.version)) {
        const failure: ComputerUseFailure = {
          code: "bridge-integrity-refused",
          detail: info.version,
          params: { reason: "version-too-old" },
        };
        this.failLocal(failure);
        return controllerFailure(failure);
      }
      this.bridge = info;
      // CLI 口径的 id（只在启动前 list 为空、现在恰好一只时记录）：停的时候按它发 wsb stop。
      await this.rememberCliInstance();
      // 等到之后 stop() 可能已经把状态改走；只有还停在 starting 才轮得到我们宣布 running
      if (generation === this.generation && this.phase() === "starting") {
        this.transition("running");
      }
      return { ok: true };
    } catch (cause: unknown) {
      const failure: ComputerUseFailure =
        cause instanceof BridgeReadyTimeoutError
          ? { code: "bridge-ready-timeout", params: { seconds: cause.seconds } }
          : { code: "start-failed", detail: cause instanceof Error ? cause.message : String(cause) };
      if (generation === this.generation && this.phase() === "starting") {
        this.failLocal(failure);
        return controllerFailure(failure);
      }
      // 真实原因已由 onChildExit / onChildError 路径的 failLocal 结算出来（状态已是 error），原话带出
      return controllerFailure(failure);
    }
  }

  /**
   * 用 CLI 列实例。探测不可用 / 没有 list 能力 / 命令失败都回 null——**null 与空数组不同**：
   * null = 这条信息源不可用（调用方回退到 tasklist），[] = CLI 明确说没有实例。
   */
  private async listViaWsbCli(): Promise<WsbInstance[] | null> {
    const cli = this.deps.wsbCli;
    if (cli === undefined) return null;
    try {
      const probe = await cli.probe();
      if (!probe.available || !cli.supports("list")) {
        this.log(`Windows Sandbox CLI 未启用：${probe.reason ?? "不支持 list 命令"}（继续用进程观测）`);
        return null;
      }
      return await cli.list();
    } catch (cause: unknown) {
      this.log(
        `Windows Sandbox CLI list 失败，回退到进程观测：` +
          (cause instanceof Error ? cause.message : String(cause)),
      );
      return null;
    }
  }

  /**
   * 启动成功后记下 CLI 里的实例 id。只在「恰好一只」时记：启动前已经确认 list 为空，
   * 这一只就是我们自己的。多于一只说明期间有别人的沙箱起来了——不猜，留给 PID 收尾。
   */
  private async rememberCliInstance(): Promise<void> {
    const live = await this.listViaWsbCli();
    if (live === null || live.length !== 1) {
      if (live !== null && live.length > 1) {
        this.log(`Windows Sandbox CLI 看到 ${live.length} 只实例，无法确定哪只是我们的，停止时走 PID 收尾`);
      }
      return;
    }
    const instance = live[0];
    if (instance === undefined) return;
    this.cliInstanceId = instance.id;
    this.log(`Windows Sandbox CLI 记录实例 id=${instance.id}（停止时只按它发 wsb stop）`);
  }

  async stop(): Promise<ComputerUseStopOutcome> {
    if (this.state === "off" || this.state === "stopping") return { ok: true };
    if (this.state === "error" && !this.canObserveSandboxProcesses()) {
      // error 是可恢复态：清理干净回 off，让「停止」同时充当复位按钮。
      // 但**能观测沙箱进程时不能这么直接**：启动失败只杀了启动器，VM 可能已经起来
      // （Server / RemoteSession / vmwp），直接转 off 就是又一个「UI 干净、VM 还活着」。
      this.cleanup();
      this.transition("off");
      return { ok: true };
    }
    const generation = this.generation;
    // 启动时那次 rememberCliInstance 可能刚好撞上 CLI 不可用 / list 抖动（它只在恰好一只时记）。
    // 停止前再试一次：沙箱是单实例，启动前已确认 list 为空，现在唯一那只就是我们的。
    // 仍拿不到就保持 null，后面的进程收尾链照旧（绝不按镜像名猜）。
    if (this.state === "running" && this.cliInstanceId === null) {
      await this.rememberCliInstance();
    }
    // CLI（24H2+）优先：`wsb stop <我们记录的 id>` 是唯一能区分「我们这只 / 用户另一只」的
    // 停止方式。失败不挡住后面的收尾链——**收尾的确定性仍由原有的退出证据保证**。
    const cliId = this.cliInstanceId;
    this.cliInstanceId = null;
    if (cliId !== null && this.deps.wsbCli?.supports("stop") === true) {
      try {
        await this.deps.wsbCli.stop(cliId);
        this.log(`Windows Sandbox CLI 已停止实例 ${cliId}`);
      } catch (cause: unknown) {
        this.log(
          `Windows Sandbox CLI 停止失败（${cliId}），退回 PID / 关窗收尾：` +
            (cause instanceof Error ? cause.message : String(cause)),
        );
      }
    }
    // 「刚起就关」要走另一套预算：桥还没登入，命令通道是断的，只能靠 shutdown.request 文件
    this.stopRequestedWhileStarting = this.state === "starting";
    this.transition("stopping");
    this.cleanup();
    const child = this.child;
    // **「刚起就关」也走异步收尾链**（2026-11-13 验收咬到的根因）：
    // 早期 starting 时启动器（WindowsSandbox.exe）还活着，child !== null，老路径会当场
    // `child.kill()`——生产里那是 `taskkill /T /F` 打整棵启动器树，在 guest 登入之前就把
    // 沙箱连根拔掉：VM 于是成了没人管的孤儿（vmwp + 3.4GB），三连验收每轮 90 秒都等不到
    // 桥，原因就在这里。不杀它：启动器自己 0~3 秒就 exit 0，VM 继续开机；等到桥登入后
    // 由 shutdown.request / shutdown 命令让它自己关。真起不来时下面还有强杀链兜。
    if (child === null || (this.stopRequestedWhileStarting && this.canObserveSandboxProcesses())) {
      // 新架构（2026-10-23 Windows 更新后）：启动器在 starting 阶段就 exit 0 了，我们手上早就
      // 没有 child，可 VM 还在 WindowsSandboxServer / RemoteSession / vmwp 里跑。按「启动前
      // 基线 → 现在」的差集认我们自己那只，异步收尾（宣布 off 同样要有退出证据）。
      this.startStopChain(generation);
      return { ok: true };
    }
    // 退出这件事从此刻起有两个信号源：exit 事件（快路径）与 exitCode 轮询（兜底），
    // 谁先到算谁的（重复到达幂等，onChildExit 自己会挡住）。
    // **宣布 off 必须有退出证据**：真机上 taskkill 可能没杀成 / 只杀掉 launcher，
    // 盲宣布 off 会留下 ~2GB 的孤儿 VM（2026-10-14 咬两次）。
    this.watchExit(child);
    try {
      child.kill();
    } catch {
      // 杀不掉不是失败：升级链会再试（下面）
    }
    this.stopFallbackTimer = setTimeout(
      () => this.onStopFallback(child),
      this.deps.killFallbackMs ?? STOP_FALLBACK_MS,
    );
    return { ok: true };
  }

  /** 手动「看一眼」：向 guest 桥要一张沙箱桌面截图（文件协议）。只在 running 可用。 */
  async screenshot(options?: ComputerUseScreenshotOptions | number): Promise<ComputerUseScreenshotResult> {
    if (this.state !== "running" || this.bridge === null) {
      const code =
        this.state === "starting"
          ? ("sandbox-starting" as const)
          : this.state === "stopping"
            ? ("sandbox-stopping" as const)
            : this.state === "error"
              ? ("sandbox-error-state" as const)
              : ("sandbox-not-running" as const);
      return { ok: false, code };
    }
    const normalized = typeof options === "number" ? { maxWidth: options } : (options ?? {});
    try {
      const shot = await fetchGuestScreenshot(
        this.outDir(),
        {
          maxWidth: clampMaxWidth(normalized.maxWidth),
          ...(normalized.region === undefined ? {} : { region: normalized.region }),
        },
        this.deps.guestTimeoutMs,
      );
      return {
        ok: true,
        jpegBase64: Buffer.from(shot.jpeg).toString("base64"),
        width: shot.width,
        height: shot.height,
        nativeWidth: shot.nativeWidth,
        nativeHeight: shot.nativeHeight,
        ...(shot.originX === undefined ? {} : { originX: shot.originX }),
        ...(shot.originY === undefined ? {} : { originY: shot.originY }),
        takenAt: Date.now(),
        // 密码框遮罩与用户在场（桥 0.12.0）：原样透传，老桥没有就不写
        ...(shot.capture === undefined ? {} : { capture: shot.capture }),
      };
    } catch (cause: unknown) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      this.log(`截图失败：${detail}`);
      return { ok: false, code: "screenshot-failed", detail };
    }
  }

  /**
   * 按**窗口**截一张（桥 0.9.0 的 win-shot）。与 screenshot 的区别只在「拍谁」：
   * 这里只拍目标窗口自己的 surface，被别的窗口遮住也拍得到（PrintWindow），目标最小化时
   * 桥会先 SW_SHOWNOACTIVATE 恢复、等一帧再拍。
   *
   * **不占桌面租约**：这条路径不改焦点、不往桌面注入任何输入，也不依赖「屏幕上现在是什么」，
   * 所以 dispatch.ts 让它在别人持着 desktop:exclusive 时照常下发。
   *
   * 失败原话带出（尤其是桥那句「这个窗口拍不到（…）——改用整桌面截图或 computer_screenshot」）：
   * 宿主不改写它，模型靠那一句决定要不要换路。
   */
  async windowShot(
    options: { hwnd?: number; title?: string; maxWidth?: number },
  ): Promise<ComputerUseWindowShotResult> {
    const gate = this.notRunning("windowShot");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = { maxWidth: clampMaxWidth(options.maxWidth) };
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    try {
      const shot = await fetchGuestWindowShot(this.outDir(), fields, this.deps.guestTimeoutMs);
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
        takenAt: Date.now(),
        ...(shot.capture === undefined ? {} : { capture: shot.capture }),
      };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /**
   * 可截图的顶层窗口列表（win-list）。只读、不抢焦点。
   *
   * timeoutMs 可覆写：它开在「按标题拍窗口失败」的收尾路上（agent-requests.ts 拿它列候选），
   * 那条路已经白等过一次超时，不能再用 45s 把模型的下一次机会一起吃掉。
   */
  async listWindows(timeoutMs?: number): Promise<ComputerUseWindowListResult> {
    const gate = this.notRunning("windowList");
    if (gate !== null) return gate;
    try {
      const windows = await fetchGuestWindowList(this.outDir(), timeoutMs);
      return { ok: true, windows };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /**
   * 列出一个窗口里可动作的控件（桥 0.10.0 的 uia-list）。只读、不抢焦点。
   *
   * **不占桌面租约**：这条路径只读目标窗口自己的控件树（UIA），不改焦点、不往桌面注入
   * 任何输入（dispatch.ts 因此直接下发）。失败时桥给的人话原样带出。
   */
  async uiaList(options: {
    hwnd?: number;
    title?: string;
    maxItems?: number;
    since?: number;
  }): Promise<ComputerUseUiaListResult> {
    const gate = this.notRunning("uiaList");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = {};
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    if (options.maxItems !== undefined) fields["maxItems"] = options.maxItems;
    // since 只回变化（桥 0.14.0）。传的是上一代回执里的 generation，宿主不解释它的语义
    if (options.since !== undefined) fields["since"] = options.since;
    try {
      const reply = await fetchGuestUiaList(this.outDir(), fields);
      return { ok: true, ...reply };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /**
   * 对控件执行 UIA 模式（桥 0.10.0 的 uia-act）。不占桌面租约：调模式不移动前台焦点。
   * 动作集里没有 focus（桥 0.11.0 删）：Element.SetFocus 动的是桌面级焦点，与车道前提冲突。
   *
   * 回执里的 autoSetFocus 是桥读回来的真值；false 时调用方要把「可能抢了焦点」告诉模型。
   */
  async uiaAct(options: {
    hwnd?: number;
    title?: string;
    /** 带代次的 ref token（"g12:r3"）；桥要拿它跟该窗口最近一次 list 的代次比 */
    ref?: string;
    name?: string;
    perform: ComputerUseUiaAction;
    value?: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaActResult> {
    const gate = this.notRunning("uiaAct");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = { action: options.perform };
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    if (options.ref !== undefined) fields["ref"] = options.ref;
    if (options.name !== undefined && options.name !== "") fields["name"] = options.name;
    if (options.value !== undefined) fields["value"] = options.value;
    if (options.timeoutMs !== undefined) fields["timeoutMs"] = options.timeoutMs;
    // UIA 直接对控件动作（不按坐标），但目标窗口是同一个问题：它属于谁？同样的准入素材。
    fields["allowExe"] = await this.guestAllowExe();
    try {
      const reply = await fetchGuestUiaAct(this.outDir(), fields, this.deps.guestTimeoutMs);
      return { ok: true, ...reply };
    } catch (cause: unknown) {
      return this.rejectedUiaAct(cause);
    }
  }

  /**
   * uia-act 的失败回执。**桥回了 `ok:false` 就能断定是 `refused`**：那一下是桥自己说的
   * 「这次没做成」（参数不合法 / 控件没有这个模式 / 窗口已经不在了 / 模式调用报 E_FAIL），
   * 不是「不知道」——所以桥没带 `delivery` 时补 `refused`，否则模型会把「确定没发生」
   * 当成「可能已经发生」，白白先截图一轮（2026-11-22 真机：三条拒绝都是裸错误）。
   *
   * 超时 / 响应畸形（`GuestCommandRejected` 之外）**不带档位**：跨进程 UIA 调用可能已经
   * 落下去，只是回执没回来，断言 `refused` 会让模型放心重试一个其实已经生效的动作。
   */
  private rejectedUiaAct(cause: unknown): {
    ok: false;
    error: string;
    delivery?: ComputerUseDelivery;
    errorCode?: string;
  } {
    if (cause instanceof GuestCommandRejected) {
      return {
        ok: false,
        error: cause.message,
        delivery: cause.delivery ?? "refused",
        ...(cause.errorCode === undefined ? {} : { errorCode: cause.errorCode }),
      };
    }
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }

  /** 虚拟列表按属性定位（桥 0.18.0 的 uia-find）。只读、不抢焦点。 */
  async uiaFind(options: {
    hwnd?: number;
    title?: string;
    ref?: string;
    name?: string;
    property: "name" | "automationId" | "controlType" | "className";
    value: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaFindResult> {
    const gate = this.notRunning("uiaAct");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = { property: options.property, value: options.value };
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    if (options.ref !== undefined) fields["ref"] = options.ref;
    if (options.name !== undefined && options.name !== "") fields["name"] = options.name;
    if (options.timeoutMs !== undefined) fields["timeoutMs"] = options.timeoutMs;
    try {
      const reply = await fetchGuestUiaFind(this.outDir(), fields);
      return { ok: true, ...reply };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** 条件等待（桥 0.18.0 的 uia-wait）：只读、不抢焦点。 */
  async uiaWait(options: {
    hwnd?: number;
    title?: string;
    ref?: string;
    name?: string;
    condition: "exists" | "value" | "checked" | "expanded" | "selected" | "range";
    value?: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaWaitResult> {
    const gate = this.notRunning("uiaAct");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = { condition: options.condition };
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    if (options.ref !== undefined) fields["ref"] = options.ref;
    if (options.name !== undefined && options.name !== "") fields["name"] = options.name;
    if (options.value !== undefined) fields["value"] = options.value;
    if (options.timeoutMs !== undefined) fields["timeoutMs"] = options.timeoutMs;
    try {
      const reply = await fetchGuestUiaWait(this.outDir(), fields, this.deps.guestTimeoutMs);
      return { ok: true, ...reply };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** 会话内 PostMessage（桥 0.18.0 的 wm-act）：不抢前台。 */
  async uiaWm(options: {
    hwnd?: number;
    title?: string;
    ref?: string;
    name?: string;
    perform: "type" | "click";
    text?: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaWmResult> {
    const gate = this.notRunning("uiaAct");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = { action: options.perform };
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    if (options.ref !== undefined) fields["ref"] = options.ref;
    if (options.name !== undefined && options.name !== "") fields["name"] = options.name;
    if (options.text !== undefined) fields["text"] = options.text;
    if (options.timeoutMs !== undefined) fields["timeoutMs"] = options.timeoutMs;
    fields["allowExe"] = await this.guestAllowExe();
    try {
      const reply = await fetchGuestUiaWm(this.outDir(), fields, this.deps.guestTimeoutMs);
      return { ok: true, ...reply };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** 窗口动作（桥 0.18.0 的 win-act）：会移动前台，所以走桌面租约（dispatch 层已排）。 */
  async winAct(options: {
    hwnd?: number;
    title?: string;
    perform: "activate" | "minimize" | "maximize" | "restore" | "close";
  }): Promise<ComputerUseWinActResult> {
    const gate = this.notRunning("pixels");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = { action: options.perform };
    if (options.hwnd !== undefined) fields["hwnd"] = options.hwnd;
    if (options.title !== undefined && options.title.trim() !== "") fields["title"] = options.title.trim();
    try {
      const reply = await fetchGuestWinAct(this.outDir(), fields, this.deps.guestTimeoutMs);
      return { ok: true, ...reply };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** 文件对话框助手（桥 0.18.0 的 dialog）。 */
  async dialog(options: {
    perform: "fill" | "accept" | "cancel";
    path?: string;
  }): Promise<ComputerUseDialogResult> {
    const gate = this.notRunning("pixels");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = { action: options.perform };
    if (options.path !== undefined) fields["path"] = options.path;
    try {
      const reply = await fetchGuestDialog(this.outDir(), fields, this.deps.guestTimeoutMs);
      return { ok: true, ...reply };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** 剪贴板（桥 0.18.0 的 clipboard）：allow=false 时**不下发命令**，直接拒绝。 */
  async clipboard(options: {
    perform: "read" | "write";
    text?: string;
    allow: boolean;
  }): Promise<ComputerUseClipboardResult> {
    if (!options.allow) {
      return {
        ok: false,
        error:
          "剪贴板共享在设置里是关闭的——不会读也不会写沙箱剪贴板。需要传文件请用 sandbox_upload，" +
          "需要用户复制内容请让用户在沙箱里自己操作。",
      };
    }
    const gate = this.notRunning("pixels");
    if (gate !== null) return gate;
    const fields: Record<string, unknown> = { action: options.perform, allowClipboard: true };
    if (options.text !== undefined) fields["text"] = options.text;
    try {
      const reply = await fetchGuestClipboard(this.outDir(), fields, this.deps.guestTimeoutMs);
      return { ok: true, ...reply };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** 设置里是否允许共享剪贴板（WSB 的 ClipboardRedirection）。 */
  async clipboardAllowed(): Promise<boolean> {
    return await this.allowClipboard();
  }

  /**
   * agent 工具的通用命令下发（PR2 的 click / type / key / scroll 走它）。
   * 闸门与 screenshot 同一处：只有 running 才发得出去——没在跑时命令会石沉大海（上一局的
   * out/cmd 已被清空），等 45 秒超时再报错对模型毫无信息量。
   *
   * **回执载荷要带上**：像素输入的成功只意味着「事件已入队」（`unverifiable`），
   * 不是「已生效」——那一档由桥写在 resp.delivery 里，这一层不能替它猜（见
   * shared/computer-use.ts 的 ComputerUseDelivery）。
   * 回执只有成/败：这些命令的语义就是「事件已送出」，屏幕变成什么样要看下一张截图。
   * 例外是让路的两个字段（yielded / waitedMs）：它讲的是「这一下为什么晚了」，不是屏幕状态。
   */
  async guestCommand(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<GuestCommandReply> {
    const gate = this.notRunning("pixels");
    if (gate !== null) return gate;
    try {
      // 像素点击 / 滚动要带「打在谁身上」的判定素材：坐标 → hwnd → guest 内 PID →
      // 「是不是我们起的进程 / 在白名单里」只能在 guest 里做（PID 不跨 VM 边界）。
      // type / key 没有目标坐标，不带（打到前台焦点，本轮不在准入范围内）。
      if (command === computerUseGuestCommands.click || command === computerUseGuestCommands.scroll) {
        fields["allowExe"] = await this.guestAllowExe();
      }
      const resp = await sendGuestCommand(
        this.outDir(),
        command,
        fields,
        this.deps.guestTimeoutMs,
      );
      const admission = parseComputerUseAdmission(resp);
      return {
        ok: true,
        resp,
        ...(admission === null ? {} : { admission }),
        ...deferredOf(resp),
      };
    } catch (cause: unknown) {
      // 桥明确拒绝时把它说的那一档带出去（failed = 确定没做成，可以放心重试）；
      // 超时 / 桥没响应则不带：那时我们真的不知道那一下有没有生效。
      return this.rejected(cause);
    }
  }

  /** CDP 命令的通用下发（PR3 的 sandbox_* 工具组走它）。与 guestCommand 同一道闸门：
   * 只有 running 才发得出去。**回执载荷原样带回**（cdp 层自己读 port / running / text 等字段）。
   */
  async guestCommandReply(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<GuestCommandReply> {
    const gate = this.notRunning("browser");
    if (gate !== null) return gate;
    try {
      const resp = await sendGuestCommand(
        this.outDir(),
        command,
        fields,
        this.deps.guestTimeoutMs,
      );
      return { ok: true, resp };
    } catch (cause: unknown) {
      return this.rejected(cause);
    }
  }

  /**
   * 下发失败 → 回执。桥说了 `delivery` 就原样带出（`refused` = 确定没发出去）：
   * 超时 / 桥没响应时不带那一档——那时我们真的不知道那一下有没有生效，
   * 说成 `refused` 会让模型放心重试，而它可能已经点下去了。
   */
  private rejected(cause: unknown): {
    ok: false;
    error: string;
    delivery?: ComputerUseDelivery;
    errorCode?: string;
    recoverable?: boolean;
    dialog?: ComputerUsePendingDialog;
  } {
    const delivery = cause instanceof GuestCommandRejected ? cause.delivery : undefined;
    const errorCode = cause instanceof GuestCommandRejected ? cause.errorCode : undefined;
    const recoverable = cause instanceof GuestCommandRejected ? cause.recoverable : false;
    const dialog = cause instanceof GuestCommandRejected ? cause.dialog : undefined;
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
      ...(delivery === undefined ? {} : { delivery }),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(recoverable ? { recoverable: true } : {}),
      ...(dialog === undefined ? {} : { dialog }),
    };
  }

  /**
   * 带 JPEG 兄弟文件的 CDP 命令（cdp-shot）。与 screenshot 同一道闸门、同一套文件名闸门。
   */
  async guestShot(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<GuestShotReply> {
    const gate = this.notRunning("browser");
    if (gate !== null) return gate;
    try {
      const shot = await fetchGuestShot(
        this.outDir(),
        command,
        fields,
        this.deps.guestTimeoutMs,
      );
      return { ok: true, jpeg: shot.jpeg, resp: shot.resp };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** 应用退出前的总清理：作废全部回调、杀沙箱。不广播（退出中没人听了）。 */
  dispose(): void {
    this.generation += 1;
    this.clearTimers();
    const child = this.child;
    this.child = null;
    // 已经确认关干净了：别再起一次关窗脚本（本机实测它要 20~45 秒，应用退出时白烧 CPU），
    // 也别再落一个 shutdown.request（下次 start 还得清）
    if (this.state === "off") {
      this.bridge = null;
      return;
    }
    if (child !== null) {
      try {
        child.kill();
      } catch {
        // 应用都在退出了，没有更好的办法
      }
    } else {
      // 新架构：启动器早退了，沙箱活在 Server / RemoteSession / vmwp 里。应用正在退，
      // 没人听推送也来不及轮询——先试着让 guest 自己关机（最快的干净路径），发不出去
      // 就退回「关窗 + 按确认框 Ok」：真机实测 9~12 秒内整条链自行退出，VM 内存随之释放。
      // **这里不能强杀**：taskkill /F 打掉 RemoteSession 会把 vmwp + 3.5GB 的 VM 留给宿主，
      // 泄漏攒多了会报「与该服务器建立的会话太多」，连新沙箱都起不来。
      if (this.deps.requestGuestShutdown !== undefined && this.bridge !== null) {
        // 桥确认过就让它自己关机；不 await（进程都要退了），失败也不回头强杀——
        // 强杀会把 VM 漏给宿主。剩下的交给下次 start()：它开场就清掉遗留的 shutdown.request。
        void this.deps.requestGuestShutdown(this.outDir()).catch(() => undefined);
        return;
      }
      void this.closeSandboxWindowGracefully().then((sent) => {
        if (!sent) this.killOrphans(this.newSandboxProcesses());
      });
    }
    this.state = "off";
    this.bridge = null;
  }

  // ── 内部 ──

  /**
   * 这一局要不要出网。没注入 / 读失败 / 读超时都按缺省（COMPUTER_USE_DEFAULT_ALLOW_NETWORK，
   * 即允许）——读不动设置不该让沙箱起不来，默认方向是功能可用。
   *
   * 上限见 deps.allowNetworkTimeoutMs：这里是启动路径，不能无上限地等。
   */
  private async allowNetwork(): Promise<boolean> {
    return this.readStartupToggle("出网开关", this.deps.allowNetwork, COMPUTER_USE_DEFAULT_ALLOW_NETWORK, "允许出网");
  }

  /** 这一局能不能共享剪贴板。没注入 / 读失败 / 读超时都按缺省（不允许）。 */
  private async allowClipboard(): Promise<boolean> {
    return this.readStartupToggle(
      "剪贴板开关",
      this.deps.allowClipboard,
      COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD,
      "不允许剪贴板",
    );
  }

  /** 这一局能不能用麦克风。没注入 / 读失败 / 读超时都按缺省（不允许）。 */
  private async allowAudioInput(): Promise<boolean> {
    return this.readStartupToggle(
      "音频开关",
      this.deps.allowAudioInput,
      COMPUTER_USE_DEFAULT_ALLOW_AUDIO_INPUT,
      "不允许麦克风",
    );
  }

  /**
   * 启动时读一个布尔开关：没注入 / 读失败 / 读超时都按缺省。
   * 上限见 deps.allowNetworkTimeoutMs（三个开关共用同一条启动预算）：这里是启动路径，
   * 不能无上限地等；读不动设置也不该让沙箱起不来。
   */
  private async readStartupToggle(
    label: string,
    read: (() => boolean | Promise<boolean>) | undefined,
    fallback: boolean,
    fallbackText: string,
  ): Promise<boolean> {
    if (read === undefined) return fallback;
    const timeoutMs = this.deps.allowNetworkTimeoutMs ?? ALLOW_NETWORK_READ_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      // race 会给两个输入都挂上处理回调：超时之后 getter 才 reject 也不会变成 unhandledRejection
      const outcome = await Promise.race([
        Promise.resolve(read()),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        }),
      ]);
      if (outcome === "timeout") {
        this.log(`读${label}超过 ${timeoutMs}ms 没有返回，本次按缺省启动（${fallbackText}）`);
        return fallback;
      }
      return outcome ?? fallback;
    } catch (cause: unknown) {
      this.log(
        `读${label}失败（${cause instanceof Error ? cause.message : String(cause)}），本次按缺省启动（${fallbackText}）`,
      );
      return fallback;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * 下发给桥的准入白名单（逗号分隔，桥按自己收到的那份 ∪ 内置默认再规范化一次）。
   * 读设置失败 / 没注入 getter 都按内置默认：观察模式下这是「谁知道得少」的一侧，
   * 不会误放行比默认更多的东西，也不会让命令发不出去。
   */
  private async guestAllowExe(): Promise<string> {
    const read = this.deps.allowedApps;
    try {
      const list = read === undefined ? undefined : await read();
      return mergeGuestAllowExe(list).join(",");
    } catch (cause: unknown) {
      this.log(
        `读准入白名单失败（${cause instanceof Error ? cause.message : String(cause)}），本次只认内置默认`,
      );
      return mergeGuestAllowExe(undefined).join(",");
    }
  }

  /** 读写映射的宿主侧输出目录（桥的 bridge.json 与 cmd/ 都在它下面） */
  private outDir(): string {
    return join(this.deps.computerUseDir, "out");
  }

  /**
   * 「沙箱没在跑」的闸门。两个调用方（renderer 的「看一眼」与 agent 的工具）拿的是
   * 同一句话，所以这句里必须带**下一步怎么办**：agent 自己启不了沙箱，它只能把这句
   * 转告用户；只回一句「沙箱没运行」它大概率会重试。
   */
  private notRunning(what: ComputerUseUiAction): { ok: false; error: string } | null {
    if (this.state === "running" && this.bridge !== null) return null;
    return { ok: false, error: cuTexts().sandboxNotRunning(what, this.state) };
  }

  /**
   * 新架构下属于我们这只沙箱的进程：**启动前基线之外**的那些。
   *
   * 为什么是差集而不是镜像名：仓规禁按进程名杀（同机可能有别人的沙箱 / 用户自己的 VM），
   * 差值把「我们 spawn 之后才出现」钉死在这一局的范围内。基线没记（没接
   * listSandboxProcesses）时它返回空——旧架构路径完全不受影响。
   */
  private newSandboxProcesses(): SandboxProcessInfo[] {
    const list = this.deps.listSandboxProcesses;
    if (list === undefined) return [];
    const baseline = new Set(this.baselinePids);
    const seen = new Set<number>();
    const fresh: SandboxProcessInfo[] = [];
    for (const process of list()) {
      if (baseline.has(process.pid) || seen.has(process.pid)) continue;
      seen.add(process.pid);
      fresh.push(process);
    }
    return fresh;
  }

  private newSandboxPids(): number[] {
    return this.newSandboxProcesses().map((process) => process.pid);
  }

  /**
   * 给这只沙箱的 RemoteSession 窗口发「关窗 + 按 Ok」那一个动作。
   * 返回 true = 真的发出去了（此时应等它自己退出，不要强杀）。
   *
   * 注意它不只是 WM_CLOSE：关窗会弹沙箱自己的确认框，确认框没人按就永远不关，
   * 所以 deps 实现里带着「激活 + 校验前台 PID + 发 Enter」（见 close-window-script.ts）。
   */
  private async closeSandboxWindowGracefully(): Promise<boolean> {
    const close = this.deps.closeSandboxWindow;
    if (close === undefined) return false;
    // 先按「本局新增」找；找不到再用**全量**兜底（2026-10-27 真机，root cause）：
    // 基线是在 spawn **之前**记的，上一次强杀留下的 RemoteSession 会进入下一次基线 →
    // 差集永远漏掉它 → 每次都跳过优雅关窗 → 落到 taskkill → 又可能留残留（恶性循环）。
    // Windows Sandbox 是单实例，全量里那只 RemoteSession 就是我们的。
    const remote = (processes: readonly SandboxProcessInfo[]): SandboxProcessInfo | undefined =>
      processes.find((process) => isRemoteSessionImage(process.image));
    const window =
      remote(this.newSandboxProcesses()) ??
      remote(this.deps.listSandboxProcesses?.() ?? []);
    if (window === undefined) {
      this.log("没有 RemoteSession 进程（连全量也没有），退回强杀");
      return false;
    }
    this.log(`关闭沙箱窗口（pid ${window.pid}，UIA 按下确认框的 Ok）：等它自己收 VM（强杀会把 VM 留给宿主）`);
    try {
      // 生产实现是异步的（spawn + 超时）：它可能要跑 30 秒以上，不许堵住主进程的事件循环
      await close(window.pid);
      return true;
    } catch {
      // 发不出去就退回强杀链：宁可退化成旧行为，也不能让「关闭」本身失效
      this.log(`关窗脚本没发出去（pid ${window.pid}），退回强杀`);
      return false;
    }
  }

  private killOrphans(processes: readonly SandboxProcessInfo[]): void {
    if (processes.length === 0) return;
    // vmmemWindowsSandbox 只观测不杀：它不是控制台进程，taskkill 打不动，等 VM 自己收尾
    // （它的存在恰恰是「VM 还在」的强证据，留在 waitNoNewSandboxProcesses 的名单里）。
    const killable = processes.filter((process) => !isSandboxMemoryImage(process.image));
    if (killable.length === 0) {
      this.log(`剩下的是 VM 内存进程（${processes.map((p) => p.pid).join(", ")}），只等它自己消失，不 taskkill`);
      return;
    }
    const killTreeByPid = this.deps.killTreeByPid;
    const pids = killable.map((process) => process.pid);
    if (killTreeByPid === undefined) {
      this.log(`宿主里还有沙箱进程 ${pids.join(", ")}，但没有接 killTreeByPid，杀不了——按 PID 手动结束它`);
      return;
    }
    this.log(`按基线差集终止沙箱进程：${pids.join(", ")}`);
    for (const pid of pids) killTreeByPid(pid);
  }

  /**
   * stop() 的新架构收尾链（child 已经为 null），四级：
   *   a. **让 guest 自己关机**（首选，2026-11-13）：VM 停了窗口自然消失，不碰任何按钮；
   *   b. 没等到 → **关窗脚本**（CloseMainWindow + UIA 按 Ok，兜住「桥没起来」的沙箱）；
   *   c. 仍没等到 → 原有的强杀链（杀 → 等 → 升级再杀 → 再等）；
   *   d. 总预算到点还在 → 状态转 error，并给出能照做的清理指引（不假装 off）。
   *
   * 为什么不再把关窗当首选（2026-11-13 真机诊断，见 p1-close-reliable.md）：
   * 关窗脚本一共 33 秒里，PowerShell 自己启动 7 秒、`Add-Type System.Windows.Forms` 18.7 秒、
   * UIA 1.1 秒、等进程退 1.8 秒——脚本本身没错，是**固定开销不可压缩**；机器忙时
   * PowerShell 启动还要 20–29 秒，45 秒预算当场穿。而 guest 关机真机实测：
   * 命令 ↔ 回执 29ms，整条链（RemoteSession → Server → vmwp → vmmem）19.3 秒清空。
   *
   * 为什么先优雅：2026-10-23 真机验收发现，直接 taskkill 能杀掉 Server / RemoteSession，
   * **但 VM 不退**——vmwp.exe + vmmemWindowsSandbox（3.4GB）留了两分钟以上，
   * 而 vmwp 自己 taskkill 是拒绝访问（2026-11-13 复测仍然拒绝访问）。等于「关窗但泄漏 VM」。
   *
   * 与旧路径同一条纪律：**宣布 off 必须有退出证据**。2026-10-27 又咬一次：`pids` 首次为 0
   * 就宣布 off，而那一刻 VM 正在起——60 秒后 Server / RemoteSession / vmwp / vmmem 全在、
   * 窗口还开着。所以现在多一层「观察窗口」：空列表要连续几轮 + 看满窗口才算结论。
   */
  /** 每局只起一条收尾链（stop() 与 onChildExit 都会走到这里） */
  private startStopChain(generation: number): void {
    if (this.stopChainGeneration === generation) return;
    this.stopChainGeneration = generation;
    void this.stopOrphans(generation);
  }

  private async stopOrphans(generation: number): Promise<void> {
    const isCurrent = (): boolean => generation === this.generation && this.phase() === "stopping";
    const deadline = Date.now() + (this.deps.stopTotalTimeoutMs ?? STOP_TOTAL_TIMEOUT_MS);
    const remaining = (): number => Math.max(deadline - Date.now(), 1);

    // a. 观察窗口：新架构下启动器 exit 0 之后 VM 才慢慢出现，第一次看是空的不能当结论
    const appeared = await this.waitForSandboxProcesses(generation);
    if (!isCurrent()) return;
    if (!appeared) {
      // 连续 STOP_QUIET_ROUNDS 轮 + 看满窗口都为空：这才是「没有要等的证据」
      this.transition("off");
      return;
    }

    // b. 让 guest 自己关机：VM 停了窗口自然消失，不需要确认框、不需要 UIA。
    //    「刚起就关」时桥还没登入，命令发不进去——生产实现会先落 out/shutdown.request，
    //    桥登入后第一件事就是读它，所以这里等的窗口要盖住整个开机时间。
    let parallelClose: Promise<boolean> | null = null;
    if (this.deps.requestGuestShutdown !== undefined) {
      const wasStarting = this.stopRequestedWhileStarting;
      this.log(
        wasStarting
          ? "让 guest 自己关机（沙箱还在启动：先落 shutdown.request，桥登入后自己关）"
          : "让 guest 自己关机（shutdown /s /t 0 /f）：VM 自己停，不碰窗口和确认框",
      );
      // 「刚起就关」两条路一起跑：窗口这时可能还关得掉（2026-11-13 诊断：UIA 第 1 轮就按到 Ok，
      // 脚本 19 秒、整条链 33 秒），桥登入后又能自己关机（实测 47 秒）。谁先清空算谁的——
      // 这条分支本来就没有「用户体验上的顺序」，只有「哪条能用」。
      if (wasStarting && this.deps.closeSandboxWindow !== undefined) {
        this.log("同时让关窗脚本也跑一份：刚起就关时窗口可能还能直接关掉");
        parallelClose = this.closeSandboxWindowGracefully();
      }
      try {
        await this.deps.requestGuestShutdown(this.outDir());
      } catch (cause: unknown) {
        this.log(`guest 关机请求没发出去：${cause instanceof Error ? cause.message : String(cause)}`);
      }
      if (!isCurrent()) return;
      const guestMs = Math.min(
        wasStarting ? (this.deps.guestBootShutdownMs ?? STOP_GUEST_BOOT_MS) : (this.deps.guestShutdownMs ?? STOP_GUEST_SHUTDOWN_MS),
        remaining(),
      );
      if (await this.waitNoNewSandboxProcesses(guestMs, generation, BOOT_OBSERVE_INTERVAL_MS)) {
        if (isCurrent()) this.transition("off");
        return;
      }
      if (!isCurrent()) return;
      const left = this.newSandboxPids();
      if (left.length === 0) {
        this.transition("off");
        return;
      }
      this.log(`guest 关机 ${guestMs}ms 没等到沙箱退出（pid ${left.join(", ")}），退回关窗脚本`);
    }

    // c. 关窗脚本（强杀会把 VM 留给宿主；桥没起来 / 老桥不认 shutdown 时只剩这条路）
    // 剩余预算连「关窗之后等它收 VM」的窗口都不够就别跑了：脚本本身要 20–45 秒
    // （PowerShell 启动 + Add-Type），跑起来必然被截断，只会把日志写成
    // 「优雅关闭 1ms 没等到」这种假证据（2026-11-13 验收里真出现过）。
    const closeUsable = remaining() > (this.deps.gracefulCloseMs ?? STOP_GRACEFUL_MS);
    const closeSent =
      parallelClose !== null ? await parallelClose : closeUsable ? await this.closeSandboxWindowGracefully() : false;
    if (closeSent) {
      const gracefulMs = Math.min(this.deps.gracefulCloseMs ?? STOP_GRACEFUL_MS, remaining());
      if (await this.waitNoNewSandboxProcesses(gracefulMs, generation)) {
        if (isCurrent()) this.transition("off");
        return;
      }
      if (!isCurrent()) return;
      // 优雅关闭没生效（窗口卡住 / 用户拒绝 / 没接 closeSandboxWindow）：退回强杀链
      const left = this.newSandboxPids();
      if (left.length === 0) {
        this.transition("off");
        return;
      }
      this.log(`优雅关闭 ${gracefulMs}ms 没等到沙箱退出（pid ${left.join(", ")}），退回强杀`);
    }

    // d. 强杀 → 等 → 升级再杀 → 再等
    this.killOrphans(this.newSandboxProcesses());
    const fallbackMs = Math.min(this.deps.killFallbackMs ?? STOP_FALLBACK_MS, remaining());
    if (await this.waitNoNewSandboxProcesses(fallbackMs, generation)) {
      if (isCurrent()) this.transition("off");
      return;
    }
    if (!isCurrent()) return;
    // 升级：重新取一次差集——上一轮杀的过程中可能有新进程接上来（RemoteSession 会重起）
    const pids = this.newSandboxPids();
    if (pids.length === 0) {
      this.transition("off");
      return;
    }
    this.log(`沙箱进程 ${pids.join(", ")} 没有退出，升级：再按 PID 杀一次进程树`);
    this.killOrphans(this.newSandboxProcesses());
    const escalationMs = Math.min(this.deps.killEscalationMs ?? STOP_ESCALATION_MS, remaining());
    if (await this.waitNoNewSandboxProcesses(escalationMs, generation)) {
      if (isCurrent()) this.transition("off");
      return;
    }
    if (!isCurrent()) return;

    // d. 剩下的预算只观测、不再重复杀（vmwp 拒绝访问，反复 taskkill 没意义）
    const idleMs = remaining();
    this.log(`沙箱进程还没退出（pid ${this.newSandboxPids().join(", ")}），再等 ${idleMs}ms 看它会不会自己收尾`);
    if (await this.waitNoNewSandboxProcesses(idleMs, generation)) {
      if (isCurrent()) this.transition("off");
      return;
    }
    if (!isCurrent()) return;

    // e. 总预算到点还在：**不假装 off**。留一句能照做的清理指引（UI 上「未启动」而 VM 还在吃
    //    3~6GB，比报一个错坑得多）。
    const left = this.newSandboxPids();
    const leftText = left.length === 0 ? cuTexts().unknownPids : left.join(", ");
    this.log(`沙箱进程可能未退出：${leftText}——状态转 error，宿主里可能留着孤儿 VM`);
    this.transition("error", { code: "sandbox-leftover-vms", detail: leftText });
  }

  /**
   * 观察窗口：等到我们这只沙箱的进程出现（true），或看满窗口 + 连续 STOP_QUIET_ROUNDS 轮为空（false）。
   * 换了一局（generation 变了）立刻返回 false，调用方用 isCurrent() 收手。
   */
  private async waitForSandboxProcesses(generation: number): Promise<boolean> {
    const settleMs = this.deps.stopSettleMs ?? STOP_SETTLE_MS;
    const intervalMs = this.deps.stopObserveIntervalMs ?? STOP_OBSERVE_INTERVAL_MS;
    const deadline = Date.now() + settleMs;
    let quietRounds = 0;
    for (;;) {
      if (generation !== this.generation) return false;
      if (this.newSandboxPids().length > 0) return true;
      quietRounds += 1;
      // 两个条件都要满足：连续几轮空（排除单次采样落空）+ 看满窗口（排除 VM 还没起来）
      if (quietRounds >= STOP_QUIET_ROUNDS && Date.now() >= deadline) return false;
      await sleep(Math.min(intervalMs, Math.max(deadline - Date.now(), 1)));
    }
  }

  /**
   * 等到「启动后新出现的沙箱进程」**全部**消失（true）或窗口到点（false）；换了一局就立刻放弃。
   * 比「等指定 PID 消失」严格：收尾过程中新接上来的进程（RemoteSession 会重起）也算未退完。
   */
  private async waitNoNewSandboxProcesses(
    timeoutMs: number,
    generation: number,
    intervalOverrideMs?: number,
  ): Promise<boolean> {
    const intervalMs = intervalOverrideMs ?? this.deps.stopObserveIntervalMs ?? STOP_OBSERVE_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (generation !== this.generation || this.phase() !== "stopping") return false;
      if (this.newSandboxPids().length === 0) return true;
      if (Date.now() >= deadline) return false;
      await sleep(Math.min(intervalMs, Math.max(deadline - Date.now(), 1)));
    }
  }

  /** 有没有观测沙箱侧进程的能力（没有就只能把 child 退出当唯一证据，回到旧行为） */
  private canObserveSandboxProcesses(): boolean {
    return this.deps.listSandboxProcesses !== undefined;
  }

  /**
   * ping 握手包装：把「取消」与「真超时」分开——取消 resolve false（start 走取消结算），
   * ping 超时抛错（进 failLocal 宣布 error）。
   */
  private async pingWithCancel(outputDir: string, timeoutMs: number, generation: number): Promise<boolean> {
    // 三分支赛跑：ok=握手通 / fail=超时或错误响应（原话抛给 start 的 catch）/ wait=还没到点继续盯取消
    const pingPromise = pingGuest(outputDir, timeoutMs);
    for (;;) {
      const winner = await Promise.race([
        pingPromise.then(
          () => "ok" as const,
          () => "fail" as const,
        ),
        sleep(200).then(() => "wait" as const),
      ]);
      if (winner === "ok") return true;
      if (winner === "fail") await pingPromise; // 重新拿到真因抛出（这里必 rejected）
      if (generation !== this.generation || this.phase() !== "starting") return false;
    }
  }

  private onChildExit(generation: number, code: number | null): void {
    if (generation !== this.generation) return;
    this.child = null;
    if (this.state === "starting") {
      // 2026-10-23 Windows 更新后的新沙箱架构（真机实测）：WindowsSandbox.exe 只是启动器，
      // 它把 VM 交给 WindowsSandboxServer 后 **0 秒就以 0 退出**，而 guest 桥那边还在正常
      // 启动（实测桥随后就通告就绪）。旧代码把「启动器退出」当成「窗口关了」，于是明明起
      // 得来的沙箱被判 error。所以 code 0 / null 只记一笔、继续等桥；非 0 才是真失败。
      if (code === 0 || code === null) {
        this.log(`沙箱启动器已退出（code ${code ?? "null"}）——新架构由 WindowsSandboxServer 接管，继续等 guest 桥就绪`);
        return;
      }
      this.failLocal({ code: "sandbox-window-closed-early", detail: String(code) });
      return;
    }
    if (this.state === "stopping") {
      this.clearTimers();
      this.cleanup();
      if (this.canObserveSandboxProcesses()) {
        // child 退出只是「启动器 / 旧架构进程」的退出证据——新架构下 VM 活在 Server /
        // RemoteSession / vmwp / vmmem 里，还得按基线差集确认整条链退出（stopOrphans
        // 内部带观察窗口与 90 秒总预算，超时转 error 而不是假装 off）。
        // 2026-10-27：只把 child 退出当证据，导致「stop 10ms 就 off、60s 后 VM 全在」。
        this.startStopChain(generation);
        return;
      }
      // stopping = 我们 kill 的正常收尾（这里就是「确认退出」的那一下）；
      // running = 用户自己关了沙箱窗口
      this.transition("off");
      return;
    }
    if (this.state === "running") {
      this.clearTimers();
      this.cleanup();
      if (this.canObserveSandboxProcesses() && this.newSandboxPids().length > 0) {
        // 新架构：exit 的这个 child 只是启动器。Server / RemoteSession / vmwp / vmmem 还在，
        // 直接宣布 off 就是「UI 未启动、VM 仍在吃 2~3GB」。转入收尾链，由进程差集确认退出。
        this.log("启动器退出但沙箱进程仍在，转入收尾链（不能把启动器退出当成 VM 已退出）");
        this.stopRequestedWhileStarting = false;
        this.transition("stopping");
        this.startStopChain(generation);
        return;
      }
      this.transition("off");
    }
    // error：failLocal 已经清理并宣布过，不重复
  }

  /**
   * 退出确认的轮询信号。真进程的 exit 事件是主路径（onChildExit），这里只是「二者取先到」
   * 里的另一条：假进程 / 事件丢了的极端情况，靠 exitCode 也能把状态推到 off。
   */
  private watchExit(child: SandboxProcess): void {
    this.clearExitWatch();
    this.exitWatchTimer = setInterval(() => {
      if (child.exitCode === undefined || child.exitCode === null) return; // 没这个字段 / 还在跑
      this.onChildExit(this.generation, child.exitCode);
    }, EXIT_POLL_INTERVAL_MS);
  }

  /**
   * 兜底窗口到点：还没确认退出就升级一次——**按 PID 杀进程树**（不按镜像名）。
   * 升级之后进第二个窗口，仍不退才收尾（onEscalationDeadline）。
   */
  private onStopFallback(child: SandboxProcess): void {
    this.stopFallbackTimer = null;
    if (this.child !== child) return; // 已经确认退出 / 换了一局
    const fallbackMs = this.deps.killFallbackMs ?? STOP_FALLBACK_MS;
    this.log(`沙箱进程（pid ${child.pid ?? "未知"}）${fallbackMs}ms 内没有退出，升级：按 PID 杀进程树`);
    this.escalateKill(child);
    this.escalationTimer = setTimeout(
      () => this.onEscalationDeadline(child),
      this.deps.killEscalationMs ?? STOP_ESCALATION_MS,
    );
  }

  /** 升级杀：有 pid 且有注入点就走 taskkill 进程树，否则退回再调一次 child.kill() */
  private escalateKill(child: SandboxProcess): void {
    const pid = child.pid;
    if (pid !== undefined && this.deps.killTreeByPid !== undefined) {
      this.deps.killTreeByPid(pid);
      return;
    }
    try {
      child.kill();
    } catch {
      // 失败留到 onEscalationDeadline 收尾（那里会留下痕迹，不静默）
    }
  }

  /**
   * 升级之后仍不退出：收尾为 off，但**留下痕迹**——孤儿 VM 会吃 ~2GB，
   * 静默变成「未启动」比报错更坑（用户看着干净，机器里留着两个进程）。
   */
  private onEscalationDeadline(child: SandboxProcess): void {
    this.escalationTimer = null;
    if (this.child !== child) return; // 第二个窗口里退出了 / 换了一局
    if (this.canObserveSandboxProcesses()) {
      // 能观测就不能直接宣布 off：child 杀不死的时候 VM 往往正活着（vmwp 拒绝访问），
      // 交给同一条收尾链（观察 → 关窗 → 强杀 → 升级 → 超时转 error）。
      this.child = null;
      this.cleanup();
      void this.stopOrphans(this.generation);
      return;
    }
    const pid = child.pid ?? "未知";
    this.log(
      `沙箱进程（pid ${pid}）在升级杀之后仍未退出——状态收尾为 off，但宿主里可能留着孤儿 VM：` +
        "任务管理器里若见 WindowsSandboxClient / WindowsSandbox 占着内存，按 PID 手动结束它",
    );
    this.child = null;
    this.cleanup();
    this.transition("off");
  }

  private onChildError(generation: number, cause: Error): void {
    if (generation !== this.generation || this.state !== "starting") return;
    this.failLocal({ code: "wsb-launch-failed", detail: cause.message });
  }

  /** starting 阶段的失败收口：清理资源、杀进程、宣布 error（等桥的轮询靠 isCancelled 自行解开）。 */
  private failLocal(failure: ComputerUseFailure): void {
    const child = this.child;
    this.child = null;
    if (child !== null) {
      try {
        child.kill();
      } catch {
        // 同 stop()：留给兜底，不阻塞失败路径
      }
    }
    this.transition("error", failure);
  }

  private cleanup(): void {
    this.clearTimers();
    this.bridge = null;
  }

  /** 三个定时器一起清：兜底 / 升级窗口 / 退出轮询 */
  private clearTimers(): void {
    this.clearStopFallback();
    this.clearExitWatch();
    if (this.escalationTimer !== null) {
      clearTimeout(this.escalationTimer);
      this.escalationTimer = null;
    }
  }

  private clearExitWatch(): void {
    if (this.exitWatchTimer !== null) {
      clearInterval(this.exitWatchTimer);
      this.exitWatchTimer = null;
    }
  }

  private clearStopFallback(): void {
    if (this.stopFallbackTimer !== null) {
      clearTimeout(this.stopFallbackTimer);
      this.stopFallbackTimer = null;
    }
  }

  /** 读状态的真值（绕开 TS 对 this.state 的属性收窄——await 之后它可能是陈旧的） */
  private phase(): SandboxState {
    return this.state;
  }

  private transition(state: SandboxState, failure?: ComputerUseFailure): void {
    this.state = state;
    this.errorFailure = failure ?? null;
    const text = failure === undefined ? undefined : computerUseFailureText(failure, cuTexts());
    const detail =
      failure?.detail === undefined || text?.includes(failure.detail) === true ? "" : ` [detail: ${failure.detail}]`;
    this.log(`沙箱状态 → ${state}${text === undefined ? "" : `：${text}${detail}`}`);
    this.deps.onStatus?.(this.status());
  }

  private log(message: string): void {
    const log = this.deps.log;
    if (log !== undefined) log(message);
    else console.log(`[computer-use] ${message}`);
  }
}

/**
 * 回图宽度的夹取。**导出**是因为 L2b 的控制器（isolation-session.ts）走同一条回图路径：
 * 两处各写一份夹取规则，迟早会出现「WSB 回 4096、L2b 回 1280」这种难以解释的差异。
 */
export function clampMaxWidth(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1280;
  return Math.min(Math.max(Math.round(value), 320), 4096);
}
