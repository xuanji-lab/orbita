/**
 * 隔离后端的统一面（provider）——P3 之前只有两个后端，各自一套控制器，接口「大体对齐」；
 * 这里把它写成一个类型，让「谁能当隔离桌面」只有一个答案，第三个后端（QEMU）有地方可插。
 *
 * 为什么要这一层：上层已经有一份门面（runtime.ts）在「选谁」了，但「一个后端能做哪些事」
 * 还是靠后端 id 猜的（`runningBackend() === "isolation-session"` 这种）。id 只能回答
 * 「是谁」，回答不了「它能不能上传文件 / 有没有真实指针」。能力是后端自己的事实，由后端声明；
 * 上层只读声明，不猜 id——否则每加一个后端都要回来改一次这些 if。
 *
 * **能力声明必须与实现同源**：每个后端在 `capabilities` 里说的，就是它自己代码里做的事。
 * 说 `realPointer: false` 的后端，像素输入命令必须在它自己的控制器里拒（L2b 就是这么做的）；
 * 声明与实现分叉过一次就没人再信它了。
 *
 * 这个文件**只有类型与常量**：不 import electron、不 import 任何后端，避免把三个后端
 * 互相绑在一起（provider 是它们共同的底座，不是它们的上级）。
 */
import type {
  ComputerUseFailure,
  ComputerUseGuestCommand,
  ComputerUseScreenshotResult,
  ComputerUseStartResult,
  ComputerUseStopResult,
  SandboxStatus,
} from "../../shared/computer-use.ts";
import type { ComputerUseGuest } from "./agent-requests.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";

/** 设置页 / 控制器启动停止失败：只回结构化原因码 + 事实（H5 阶段 3 起不再带内部 `error` 整句） */
export type StartStopFailure = { ok: false } & ComputerUseFailure;

export type ComputerUseStartOutcome = { ok: true } | StartStopFailure;

export type ComputerUseStopOutcome = { ok: true } | StartStopFailure;

/** 控制器 / 运行时构造失败回执 */
export function controllerFailure(failure: ComputerUseFailure): StartStopFailure {
  return { ok: false, ...failure };
}

/** 控制器内部抛出的结构化失败（start/stop 等 catch 转成 ComputerUseFailure） */
export class ControllerFailureError extends Error {
  readonly failure: ComputerUseFailure;
  constructor(failure: ComputerUseFailure) {
    super(failure.code);
    this.name = "ControllerFailureError";
    this.failure = failure;
  }
}

/** 设置页 IPC 边界：对外只留 code + detail/params */
export function toPublicStartResult(result: ComputerUseStartOutcome): ComputerUseStartResult {
  if (result.ok) return { ok: true };
  return {
    ok: false,
    code: result.code,
    ...(result.detail === undefined ? {} : { detail: result.detail }),
    ...(result.params === undefined ? {} : { params: result.params }),
  };
}

export function toPublicStopResult(result: ComputerUseStopOutcome): ComputerUseStopResult {
  if (result.ok) return { ok: true };
  return {
    ok: false,
    code: result.code,
    ...(result.detail === undefined ? {} : { detail: result.detail }),
    ...(result.params === undefined ? {} : { params: result.params }),
  };
}

/**
 * 后端 id。`wsb` / `isolation-session` 是设置页可选的两个（shared 的 ComputerUseBackend）；
 * `qemu` 是 P3 的第三个位置：类型先齐，实现接在 P3-2，设置项到那时才开。
 */
export type SandboxProviderId = "wsb" | "isolation-session" | "qemu";

/**
 * 一个后端能做什么。**只写事实，不写愿望**：值取自这个后端已经在做的事，不是计划里打算做的事。
 *
 * 为什么这几项：L2b 的验收已经证明后端之间能力不同（会话里没有真实指针、没有共享映射目录），
 * P3 的 QEMU 又会是第三种形状（有真指针、有 GUI、能快照、但没有宿主机映射目录）。
 * 上层（上传/下载闸门、未来的 UI 能力行）按这些字段判断，就不再需要认识每个后端的名字。
 */
export interface SandboxCapabilities {
  /** 有没有一块真的图形桌面（能出画面）。false = 只有会话/无头，截图也无从谈起 */
  gui: boolean;
  /**
   * 有没有真实指针设备：`SendInput` 能落到桌面上。
   * false 时像素输入（click / type / key / scroll）一律不下发——它会「成功」但什么也没发生。
   */
  realPointer: boolean;
  /** 整桌面截图 */
  screenshot: boolean;
  /** 窗口枚举 + 按窗口截图（win-list / win-shot） */
  windows: boolean;
  /** UIAutomation 控件树（uia-list / uia-act） */
  uia: boolean;
  /**
   * 这个后端能提供什么级别的「动作生效证据」。
   *
   * 为什么要有这一项：像素动作的回执有五档（confirmed / partial / unverifiable /
   * suspected_noop / refused，见 shared/computer-use.ts），其中 confirmed 与 suspected_noop
   * **都要求有读回**。没有读回的后端（L3 的 Linux 桌面：没有 UIA、也没有按窗口截图）拿不到
   * 任何读回，所以它**永远**不能出这两档——否则模型会等一个永远不来的确认，然后开始瞎试。
   *
   *   value    有控件树，能读控件值（UIA）→ confirmed 有可能
   *   window   没有控件树，但有按窗口截图 / 窗口状态 → 读回最多到窗口一级
   *   none     没有任何精确读回：confirmed 与 suspected_noop 永不出现，工具层降级成
   *            unverifiable 并告诉模型「点完请截图确认」
   *
   * **一致性规则（单测逐后端校验，与实现同源）**：
   *   uia === true  ⇒ 必须是 "value"
   *   否则 windows === true ⇒ 必须是 "window"
   *   否则 ⇒ 必须是 "none"
   * 声明得比实现高（说了 value 却没有 UIA）就是「伪造证据」，比不说话更坏。
   */
  evidence: "value" | "window" | "none";
  /** guest 里 chromium 的调试口（cdp-* 车道） */
  cdp: boolean;
  /**
   * 浏览器车道的上传/下载：要把宿主文件放进 guest 的**映射目录**。
   * false = guest 里没有那个目录（文件会落进 guest 内部、宿主永远拿不到），必须在宿主侧就拒。
   */
  sandboxFiles: boolean;
  /** 桌面粒度：一块共享屏幕（全局独占）还是每会话一个桌面（每会话一把租约） */
  desktopScope: "shared" | "per-session";
  /** 整机快照能力：none = 只能冷启；overlay = qcow2 overlay 秒级回滚（P3 的 QEMU） */
  snapshot: "none" | "overlay";
}

/**
 * 一个隔离后端。两个已有控制器结构上就满足它（同一套 guest 车道方法），
 * 所以收编不需要包一层适配器——只是给它们加上 id / capabilities / desktopKey。
 */
export interface SandboxProvider extends ComputerUseGuest {
  readonly id: SandboxProviderId;
  readonly capabilities: SandboxCapabilities;
  status(): SandboxStatus;
  start(): Promise<ComputerUseStartOutcome>;
  stop(): Promise<ComputerUseStopOutcome>;
  /**
   * 桌面租约键。共享桌面用全局键（同一时间只允许一个会话用），
   * 每会话桌面用带 sessionId 的键（两个会话各用各的，互不排队）。
   */
  desktopKey(sessionId: string): string;
  /**
   * 可选：通知 guest 桥取消这一轮（桥 0.17.0 的 cancel 标记）。
   * 没实现 = 这一档只做宿主侧取消（旧行为）。
   */
  cancelGuest?(sessionId: string): Promise<void>;
  /**
   * 带 `resp` 原样回执的那条命令道。CDP 车道（cdp-*）走它：桥回的字段要一字不改地
   * 交给上层，不能在这一层被解释。`guestCommand` 是它的「只要成功/失败」版本。
   */
  guestCommandReply(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestCommandReply>;
  /** 带 JPEG 兄弟文件的命令（cdp-shot / 像素截图共用） */
  guestShot(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestShotReply>;
  /**
   * **可选**：状态迁移的推送。实现了的后端自己发，门面（runtime.ts）把它接到
   * deps.onStatus（= index.ts 的 broadcastComputerUseStatus）。
   *
   * 为什么是可选而不是人人必备：WSB / L2b 不是门面造的，它们在 index.ts 里各自接了
   * 自己的 onStatus；只有门面亲手造的 QEMU 需要这条接线。**没有实现 ≠ 不用推**：
   * 谁在别处推了，就在那边推完整（P0 就是「三个后端里有一个谁也没接」）。
   */
  subscribeStatus?(listener: (status: SandboxStatus) => void): void;
  /** 应用退出时的总清理（WSB 是同步的、其余是异步的，所以两边都允许） */
  dispose(): void | Promise<void>;
}

/** 后端没在跑 / 没就绪时的结构化原因码（三个后端同源，别各写一份） */
export function sandboxReadinessFailure(state: SandboxStatus["state"]): ComputerUseFailure {
  if (state === "starting") return { code: "sandbox-starting" };
  if (state === "stopping") return { code: "sandbox-stopping" };
  if (state === "error") return { code: "sandbox-error-state" };
  return { code: "sandbox-not-running" };
}

/** 没实现的后端（P3 的 QEMU 空位）统一原因码，文案在 formatter / 设置页 */
export function sandboxNotImplementedFailure(): ComputerUseFailure {
  return { code: "unknown", detail: "sandbox-not-implemented" };
}
