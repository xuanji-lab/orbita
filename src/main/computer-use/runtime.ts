/**
 * 隔离桌面的运行时门面 —— 在 WSB（L2）、IsolationSession（L2b）与 QEMU 的 Linux 桌面 VM（L3）
 * 之间按设置选一个。
 *
 * 为什么需要它：两个控制器各有完整的生命周期与车道方法，但应用只认「当前那只隔离桌面」。
 * 让上层（ipc / agent-requests / dispatch / cdp）按设置各查一次后端，会有好几份「选谁」的
 * 判断散在各处，迟早互相不一致。这里只有一份。
 *
 * 三个后端（L2 / L2b / P3 的 QEMU）**各自是一个 SandboxProvider**（见 provider.ts）：
 * 「能做哪些事」由后端自己声明（capabilities），这里只负责选谁、并把它的话原样转出去。
 * 为什么不在这里按 id 判断：id 只能回答「是谁」，回答不了「它能不能上传文件」——
 * 每加一个后端就要回来改一次 if，而漏改一次就是「命令发下去、它成功了、但什么也没发生」。
 *
 * 三条纪律：
 *   1. **启动一个后端前先把另一个停掉**：不同后端各自一份 OS 资源（一个 VM / 一个 OS 会话），
 *      同时起来就是两份隔离同时跑，设置页说不清现在用的是哪个，租约也说不对。
 *   2. **status 只报真话**：报「正在跑的那只」，两只都没跑就是 off。设置改了但没重启时，
 *      UI 上显示的还是真的在跑那只（设置页那一行常驻说明「下次启动生效」）。
 *   3. **桌面租约的粒度跟着后端变**：L2 是一块共享屏幕（全局独占键），L2b 是每会话一个桌面
 *      （`desktop:session:<id>`），L3 现在只有一台 VM 所以也是共享屏幕。这里给出状态真值，
 *      dispatch 按它算键。
 */
import {
  COMPUTER_USE_DEFAULT_ALLOW_AUDIO_INPUT,
  COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD,
  COMPUTER_USE_DEFAULT_ALLOW_NETWORK,
  COMPUTER_USE_DEFAULT_IDLE_TIMEOUT_MINUTES,
  COMPUTER_USE_DESKTOP_KEY,
  devBackendsEnabled,
  type ComputerUseFailure,
  type ComputerUseRunningFacts,
  type ComputerUseBackend,
  type ComputerUseProbeResult,
  type ComputerUseClipboardResult,
  type ComputerUseDialogResult,
  type ComputerUseScreenshotOptions,
  type ComputerUseScreenshotResult,
  type ComputerUseUiaActResult,
  type ComputerUseUiaAction,
  type ComputerUseUiaFindResult,
  type ComputerUseUiaListResult,
  type ComputerUseUiaWaitResult,
  type ComputerUseUiaWmResult,
  type ComputerUseWinActResult,
  type ComputerUseWindowListResult,
  type ComputerUseWindowShotResult,
  type SandboxStatus,
} from "../../shared/computer-use.ts";
import type { ComputerUseGuest } from "./agent-requests.ts";
import type { IsolationSessionController, IsolationSessionProbe } from "./isolation-session.ts";
import { QemuSandboxProvider } from "./qemu.ts";
import {
  controllerFailure,
  sandboxNotImplementedFailure,
  sandboxReadinessFailure,
  type ComputerUseStartOutcome,
  type ComputerUseStopOutcome,
  type SandboxCapabilities,
  type SandboxProvider,
} from "./provider.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";

/** 门面要的那部分控制器（两个控制器结构上都满足它） */
/** 门面要的后端面：provider（统一面）+ 各自的能力探测 */
export type BackendController = SandboxProvider;

/**
 * 可选车道方法的入参，直接取自 ComputerUseGuest：门面只转发、不改语义，签名不该在
 * 两处各抄一份（抄一份就迟早漂移，漂移的那天是「参数在门面被悄悄吞掉」）。
 */
type GuestLaneArg<K extends keyof ComputerUseGuest> = Parameters<NonNullable<ComputerUseGuest[K]>>[0];

export interface ComputerUseRuntimeDeps {
  wsb: SandboxProvider & {
    probe(options?: { isolationProbe?: () => Promise<IsolationSessionProbe> }): Promise<ComputerUseProbeResult>;
  };
  isolation: IsolationSessionController;
  /** 当前设置选的后端（每次 start 现读，改设置下一次启动生效） */
  backend: () => ComputerUseBackend | Promise<ComputerUseBackend>;
  /**
  /**
   * 开发者后端（qemu）是否放行。缺省读 `ORBITA_CU_DEV_BACKENDS`（缺席 = 关）。
   * 单测注入一个常量，**不要**在测试里改进程环境。
   */
  devBackends?: () => boolean;
  /**
   * 当前设置里的「允许沙箱出网」（每次 start 现读）。只有 QEMU 后端用它——WSB 的开关
   * 由控制器自己的 deps.allowNetwork 读，L2b 根本做不到（backendNetworkControl）。
   * 缺省 = 允许（与 effectiveAllowNetwork 同缺省；不传它的调用方是单测 / 不关心网络的环境）。
   */
  allowNetwork?: () => boolean | Promise<boolean>;
  /** 当前设置里的剪贴板 / 麦克风开关（每次 start 现读；只对 wsb 写进 .wsb，其它后端不读）。 */
  allowClipboard?: () => boolean | Promise<boolean>;
  allowAudioInput?: () => boolean | Promise<boolean>;
  /** L3 的后端（QEMU）。不传就用默认配置自己造一个——单测与不关心镜像路径的调用方不必给 */
  qemu?: SandboxProvider;
  /**
   * **状态迁移的唯一出口**（index.ts 接 `broadcastComputerUseStatus` + 租约作废）。
   *
   * WSB / L2b 由自己的构造参数直推（它们在 index.ts 里就接了）；QEMU 这只**是门面造的**，
   * 所以必须从这里转一手，否则 `computer-use:status` 对 qemu 一条都不推——真机 P0：
   * VM 明明起来了，设置页一直「未启动」，「关闭」还是灰的，用户停不掉。
   */
  onStatus?: (status: SandboxStatus) => void;
  /** 能力探测里的 L2b 依赖检查 */
  probeIsolation: () => Promise<IsolationSessionProbe>;
  /** 预检：桥文件与完整性（P0-4）；不传 = 这一项「未检查」 */
  bridgeCheck?: () => { ok: boolean; detail?: string };
  bridgeIntegrityCheck?: () => Promise<{ ok: boolean; detail?: string }>;
  /** 预检：映射目录可写性（P0-4）；不传 = 这一项「未检查」 */
  mappedDirCheck?: () => { ok: boolean; detail?: string };
  /**
   * 空闲自动停止的分钟数（0 = 关闭；缺省 30）。每次计时开始时现读——改了设置，
   * 下一次空闲计时就用新值，不需要重启。
   */
  idleTimeoutMinutes?: () => number | Promise<number>;
  /**
   * 现在有没有人持有桌面租约。**持有期间不自动停**：那可能是用户正在操作 / 一个会话
   * 刚拿到桌面还没下发命令；到点看到租约就重新计时，等它放开。
   * 不传 = 视为没有租约（单测 / 不关心租约的环境）。
   */
  leaseHeld?: () => boolean;
  /** 假时钟（单测）：now / setTimeout / clearTimeout 可注入。缺省 = 真实定时器 */
  timers?: ComputerUseIdleTimers;
  log?: (message: string) => void;
}

/** 空闲计时用的时钟面（测试注入假实现来验 30 分钟边界，不真等半小时） */
export interface ComputerUseIdleTimers {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ComputerUseRuntime extends ComputerUseGuest {
  status(): SandboxStatus;
  start(): Promise<ComputerUseStartOutcome>;
  /**
   * 自动启沙箱用：当前 off 才启动；并发调用与 `start()` 共用同一次启动（single-flight）。
   * 非 off（running / starting / stopping / error）不重复启动，沿用各车道现有的 readiness 错误；
   * 直接 `start()` 仍保持原有「先停别的后端再启动」语义。
   */
  ensureRunning(): Promise<ComputerUseStartOutcome>;
  stop(): Promise<ComputerUseStopOutcome>;
  probe(): Promise<ComputerUseProbeResult>;
  /** 现在实际在跑哪个后端（两个都没跑 = null）。只用于日志与状态文案 */
  runningBackend(): ComputerUseBackend | null;
  /** 空闲自动停止的预定时刻（毫秒）；null = 不计时（没在跑 / 关了 / 正忙 / 有租约） */
  idleStopAt(): number | null;
  /**
   * 正在跑的那只启动时定下来的事实；一只都没跑 = null。**agent 那边一律以它为准**：
   * 设置是「下一次启动」的意图，不是现在这个沙箱的样子。
   */
  runningFacts(): Promise<ComputerUseRunningFacts | null>;
  /**
   * 现在在跑那个后端的能力声明；一个都没跑 = null。
   * 上层按它判断「这件事这个后端做不做得到」，不要再认 id（见 index.ts 的上传/下载闸门）。
   */
  capabilities(): SandboxCapabilities | null;
  /**
   * 门面自己一定会答：只读正在跑那只后端的剪贴板开关，没在跑 / 没实现都回 false。
   * 对 ComputerUseGuest 而言它是可选的（没实现的后端就是「不支持」），对门面而言不是。
   */
  clipboardAllowed(): Promise<boolean>;
  /** 桌面租约键（L2 = 全局独占；L2b = 每会话一个） */
  desktopKey(sessionId: string): string;
  /** 通知桥取消这一轮（后端不支持时是 no-op） */
  cancelGuest(sessionId: string): Promise<void>;
  guestCommandReply(...args: Parameters<ComputerUseGuest["guestCommand"]>): Promise<GuestCommandReply>;
  guestShot(...args: Parameters<ComputerUseGuest["guestCommand"]>): Promise<GuestShotReply>;
  dispose(): Promise<void>;
}

export function createComputerUseRuntime(deps: ComputerUseRuntimeDeps): ComputerUseRuntime {
  const log = deps.log ?? ((message: string) => console.log(`[computer-use] ${message}`));

  /**
   * 后端注册表。顺序即优先级：`running()` 取第一个「不在 off 的」。
   * QEMU 也在这张表里（P3 的空位），它的 status() 恒为 off——注册在这里是为了让
   * 「谁在跑」这件事只有一处枚举，而不是每个方法各写一份 if。
   */
  const onStatus = deps.onStatus;
  const qemu: SandboxProvider =
    deps.qemu ??
    new QemuSandboxProvider({
      ...(deps.allowNetwork === undefined ? {} : { allowNetwork: deps.allowNetwork }),
      ...(onStatus === undefined ? {} : { onStatus }),
    });
  /**
   * 注入进来的 provider（单测的真 provider + 假 VM、或将来的换实现）不走上面的构造参数，
   * 但仍须接到同一条广播上——这条 P0 的成因就是「有一条路没接上」。
   * 没有 subscribeStatus 的实现（纯假件）自然跳过：它们自己决定要不要发事件。
   */
  if (deps.qemu !== undefined && onStatus !== undefined) qemu.subscribeStatus?.(onStatus);
  const providers: readonly SandboxProvider[] = [deps.isolation, deps.wsb, qemu];

  /** 本门面亲手启动的那一局的两个事实；没在跑 = null。见 ComputerUseRunningFacts 的理由 */
  let startedFacts: ComputerUseRunningFacts | null = null;

  // ── 空闲自动停止（PR3 可靠性）────────────────────────────────────────
  //
  // 一台隔离桌面是几 GB 的常驻资源。running 且**没有在飞命令、没有持有桌面租约**时开始
  // 计时；任何命令活动都会重置计时（见 withActivity），到点走正常 stop。0 = 关闭。
  const idleTimers: ComputerUseIdleTimers =
    deps.timers ?? {
      now: () => Date.now(),
      setTimeout: (callback, ms) => {
        const handle = setTimeout(callback, ms);
        // 空闲计时器不该把进程留在事件循环里（测试 / 退出时的自然行为都靠这一下）
        (handle as { unref?: () => void }).unref?.();
        return handle;
      },
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    };
  /** 正在执行的命令数（包住所有 guest 车道方法；start/stop 自己的握手不算） */
  let inFlightCommands = 0;
  /** 当前这一轮空闲计时的世代：重置 / 取消时 +1，迟到的定时器回调据此作废 */
  let idleGeneration = 0;
  let idleHandle: unknown = null;
  let idleMinutesInEffect = COMPUTER_USE_DEFAULT_IDLE_TIMEOUT_MINUTES;
  let idleDueAt: number | null = null;

  const clearIdleTimer = (): void => {
    idleDueAt = null;
    idleGeneration += 1;
    if (idleHandle !== null) {
      idleTimers.clearTimeout(idleHandle);
      idleHandle = null;
    }
  };

  const readIdleMinutes = async (): Promise<number> => {
    const read = deps.idleTimeoutMinutes;
    if (read === undefined) return COMPUTER_USE_DEFAULT_IDLE_TIMEOUT_MINUTES;
    try {
      const value = await read();
      return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : COMPUTER_USE_DEFAULT_IDLE_TIMEOUT_MINUTES;
    } catch (cause: unknown) {
      log(
        `读不到空闲自动停止设置，按缺省 ${COMPUTER_USE_DEFAULT_IDLE_TIMEOUT_MINUTES} 分钟：` +
          (cause instanceof Error ? cause.message : String(cause)),
      );
      return COMPUTER_USE_DEFAULT_IDLE_TIMEOUT_MINUTES;
    }
  };

  /**
   * 命令活动包一层：活动期间清掉空闲计时（在飞不自动停），结束时重新开始计。
   * 只包车道方法——`start()` 内部的 ping / 等通告是启动本身的一部分，不应该重置计时。
   */
  const withActivity = async <T>(run: () => Promise<T> | T): Promise<T> => {
    inFlightCommands += 1;
    clearIdleTimer();
    try {
      return await run();
    } finally {
      inFlightCommands = Math.max(0, inFlightCommands - 1);
      if (inFlightCommands === 0) void armIdle();
    }
  };

  /**
   * 「现在在跑的是谁」。**不缓存**：后端自己的状态机就是真值，缓存一份迟早与它分叉
   * （start 失败、用户点停止、会话自己退出，每一条都要维护缓存）。
   */
  const runningProvider = (): SandboxProvider | null => providers.find((p) => p.status().state !== "off") ?? null;

  /** 对外仍报 backend id（三个都能在设置里选到）。 */
  const running = (): ComputerUseBackend | null => runningProvider()?.id ?? null;

  const controllerOf = (backend: ComputerUseBackend): SandboxProvider => {
    if (backend === "wsb") return deps.wsb;
    if (backend === "isolation-session") return deps.isolation;
    return qemu;
  };

  /**
   * 启动：先把另一个停掉。**停不掉就不启动**——两个隔离同时活着比「启动失败」更难解释，
   * 而且用户下一次点停止时不知道自己在停哪一个。
   */
  const startOnce = async (): Promise<ComputerUseStartOutcome> => {
    const wanted = await deps.backend();
    /**
     * 开发者后端的门（**真闸门，不是只藏 UI**）。
     *
     * 位置要在「停别的后端」之前：一个本来就不允许启动的档位，不该先把正在跑的
     * 沙箱拆掉再说不行——用户点一次「启动」就丢掉手上正在用的桌面，比拒绝本身更糟。
     * 文案是给人看的整句（含自备镜像与环境变量），不是错误码：设置页原样显示它。
     */
    const devAllowed = deps.devBackends ?? (() => devBackendsEnabled(process.env));
    if (wanted === "qemu" && !devAllowed()) {
      return controllerFailure({ code: "dev-backend-refusal" });
    }
    // 三个后端各自一份整机资源（WSB 的 VM / MXC 的 OS 会话 / QEMU 的 VM），同时起两只是
    // 两份隔离同时在跑：设置页说不清现在用的是哪个，租约也说不对。所以先停别的。
    const others = providers.filter((provider) => provider.id !== wanted && provider.status().state !== "off");
    for (const other of others) {
      log(`切换隔离后端：先停掉 ${other.id}`);
      const stopped = await other.stop();
      if (stopped.ok === false) {
        return controllerFailure({
          code: "backend-switch-stop-failed",
          params: {
            backend: other.id,
            causeCode: stopped.code,
            ...(stopped.detail === undefined ? {} : { causeDetail: stopped.detail }),
          },
        });
      }
    }
    // 启动前读一次开关：这就是这一局真正生效的那个值（WSB 的 .wsb / QEMU 的 -netdev 都在
    // start 里各读一次同一个 SettingsStore；同一时刻同一个值）。记下来给模型用。
    const allowNetwork = await readAllowNetwork();
    // 剪贴板 / 麦克风同一条纪律：**启动时读一次**，运行中改设置只影响下一局。
    // 设置页拿这组值区分「已保存」与「运行中生效」，所以即使非 wsb 也记一份（它不读 .wsb，
    // 但 UI 要能说「这个后端不用这两项」，而不是拿设置冒充运行值）。
    const allowClipboard = await readStartupToggle(
      "剪贴板开关",
      deps.allowClipboard,
      COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD,
    );
    const allowAudioInput = await readStartupToggle(
      "音频开关",
      deps.allowAudioInput,
      COMPUTER_USE_DEFAULT_ALLOW_AUDIO_INPUT,
    );
    const result = await controllerOf(wanted).start();
    // 只有真的起来了才记账：失败时 started 必须清空，否则下一轮会拿一个不存在的沙箱的事实
    startedFacts =
      result.ok === false ? null : { backend: wanted, allowNetwork, allowClipboard, allowAudioInput };
    if (result.ok === true) void armIdle();
    return result;
  };

  /** 并发 single-flight：同时只跑一次真正启动，后来者复用同一个结果；结束后允许正常再次启动 */
  let startInFlight: Promise<ComputerUseStartOutcome> | null = null;
  const start = (): Promise<ComputerUseStartOutcome> => {
    if (startInFlight !== null) return startInFlight;
    const pending = startOnce().finally(() => {
      startInFlight = null;
    });
    startInFlight = pending;
    return pending;
  };

  const ensureRunning = (): Promise<ComputerUseStartOutcome> => {
    if (startInFlight !== null) return startInFlight;
    // 只有后端真的 off 才自动启动；starting/stopping/error 不擅自重启，交给 dispatch 原有的
    // readiness 错误把原因说清楚。
    if (runningProvider() === null) return start();
    return Promise.resolve({ ok: true });
  };

  const stop = async (): Promise<ComputerUseStopOutcome> => {
    // 不管停的是哪只 / 停没停成，计时器先清：停完之后没有「空闲」可计
    clearIdleTimer();
    const current = running();
    if (current === null) {
      startedFacts = null;
      return { ok: true };
    }
    const result = await controllerOf(current).stop();
    // 停失败时那只可能还在跑：只在一只都不剩时才把账清掉
    if (runningProvider() === null) startedFacts = null;
    return result;
  };

  /** 开始（或重新开始）空闲计时。没在跑 / 关了 / 正在执行命令时都不排定时器 */
  const armIdle = async (): Promise<void> => {
    clearIdleTimer();
    const current = runningProvider();
    if (current === null || current.status().state !== "running") return;
    if (inFlightCommands > 0) return;
    // 世代必须在 **await 之前** 取：读设置期间来了命令 / 停了沙箱，都会 clearIdleTimer
    // 并把 idleGeneration +1；取晚了就看不出来，会排一枚本该死掉的定时器。
    const generation = idleGeneration;
    const minutes = await readIdleMinutes();
    if (idleGeneration !== generation) return;
    idleMinutesInEffect = minutes;
    if (!(minutes > 0)) return;
    idleDueAt = idleTimers.now() + minutes * 60_000;
    const handle = idleTimers.setTimeout(() => {
      void onIdleFire(generation);
    }, minutes * 60_000);
    // 读设置期间可能又重置过：这一枚定时器已经作废就立刻清掉
    if (idleGeneration !== generation) {
      idleTimers.clearTimeout(handle);
      return;
    }
    idleHandle = handle;
  };

  /**
   * 到点：只有「真的还 running + 没有在飞命令 + 没有持有租约」才停。
   * 后两种情况的处理是**重新计时**（不能停，也不该丢掉计时器——否则租约释放后就再也不会停）。
   */
  const onIdleFire = async (generation: number): Promise<void> => {
    if (generation !== idleGeneration) return;
    idleHandle = null;
    const current = runningProvider();
    if (current === null || current.status().state !== "running") return;
    if (inFlightCommands > 0 || deps.leaseHeld?.() === true) {
      log(`空闲自动停止到点，但有命令在跑 / 桌面租约仍被持有，重新计时 ${idleMinutesInEffect} 分钟`);
      void armIdle();
      return;
    }
    log(`空闲 ${idleMinutesInEffect} 分钟，自动停止隔离桌面（${current.id}）`);
    const result = await stop();
    if (result.ok === false) log(`空闲自动停止失败：${result.code}${result.detail === undefined ? "" : `（${result.detail}）`}`);
  };

  /**
   * 能力探测：WSB 那套 + L2b 的依赖检查。**L2b 的探测失败不拖累 WSB 的结论**——
   * 它是可选后端，探测本身出错只该让那一行显示原因。
   */
  const probe = async (): Promise<ComputerUseProbeResult> => {
    try {
      return await deps.wsb.probe({
        isolationProbe: deps.probeIsolation,
        ...(deps.bridgeCheck === undefined ? {} : { bridgeCheck: deps.bridgeCheck }),
        ...(deps.bridgeIntegrityCheck === undefined ? {} : { bridgeIntegrityCheck: deps.bridgeIntegrityCheck }),
        ...(deps.mappedDirCheck === undefined ? {} : { mappedDirCheck: deps.mappedDirCheck }),
      });
    } catch (cause: unknown) {
      // 探测自己挂了也要给出一份「什么都不知道」的结果：设置页不能因为探测失败而空白
      log(`能力探测失败：${cause instanceof Error ? cause.message : String(cause)}`);
      const isolation = await deps.probeIsolation().catch(() => ({
        available: false,
        reason: { code: "probe-crash" as const },
        nodeVersion: process.versions.node,
        nodeOk: false,
      }));
      return {
        platformOk: process.platform === "win32",
        edition: "unknown",
        editionOk: false,
        featureState: "unknown",
        sandboxExeFound: false,
        hypervisorState: "unknown",
        isolationTier: "l1",
        isolationSession: isolation,
        wsl2: "unknown",
        ready: false,
        guidance: [{ code: "probe-crash" }],
      };
    }
  };

  const notRunning = <T>(reason: ComputerUseFailure): Extract<T, { ok: false }> =>
    ({ ok: false, reason }) as unknown as Extract<T, { ok: false }>;

  /**
   * 车道方法的入口：后端既要**存在**，也要**running**（2026-11-28 验收 P3-2）。
   * 没在跑 / starting / stopping / error 三态都回结构化原因码，句子由 agent formatter 渲染。
   */
  const lane = (): { provider: SandboxProvider } | { reason: ComputerUseFailure } => {
    const provider = runningProvider();
    if (provider === null) return { reason: sandboxReadinessFailure("off") };
    const state = provider.status().state;
    if (state !== "running") return { reason: sandboxReadinessFailure(state) };
    return { provider };
  };

  /**
   * 启动时读一次出网开关。读不到按缺省（允许）——与 WSB 控制器「读超时就按缺省并留日志」
   * 同一条纪律：一次读设置失败不该让沙箱起不来。
   */
  const readAllowNetwork = async (): Promise<boolean> => {
    const read = deps.allowNetwork;
    if (read === undefined) return COMPUTER_USE_DEFAULT_ALLOW_NETWORK;
    try {
      const value = await read();
      return typeof value === "boolean" ? value : COMPUTER_USE_DEFAULT_ALLOW_NETWORK;
    } catch (cause: unknown) {
      log(`读不到出网开关，启动按缺省（允许）：${cause instanceof Error ? cause.message : String(cause)}`);
      return COMPUTER_USE_DEFAULT_ALLOW_NETWORK;
    }
  };

  /** 剪贴板 / 麦克风：缺注入 / 读失败 / 读超时都按缺省（关）——与各自控制器同一条纪律。 */
  const readStartupToggle = async (
    label: string,
    read: (() => boolean | Promise<boolean>) | undefined,
    fallback: boolean,
  ): Promise<boolean> => {
    if (read === undefined) return fallback;
    try {
      const value = await read();
      return typeof value === "boolean" ? value : fallback;
    } catch (cause: unknown) {
      log(`读不到${label}，启动按缺省：${cause instanceof Error ? cause.message : String(cause)}`);
      return fallback;
    }
  };

  return {
    runningFacts: async (): Promise<ComputerUseRunningFacts | null> => {
      const current = runningProvider();
      // 只有「真的在跑」的那只才有事实可说：starting / error 时拿它去告诉模型「有没有网」
      // 都是猜（error 的沙箱可能早就没了）
      if (current === null || current.status().state !== "running") return null;
      if (startedFacts !== null && startedFacts.backend === current.id) return startedFacts;
      // 这只不是经这里启动的（或账与状态对不上）：后端 id 仍是真的（它就在跑），开关只能
      // 按当下设置尽力而为，并留一行日志——宁可这样说，也不能拿设置里的**后端**去冒充它。
      log(`运行中的 ${current.id} 没有启动记录，出网开关按当前设置算`);
      return { backend: current.id, allowNetwork: await readAllowNetwork() };
    },
    status: (): SandboxStatus => {
      const backend = running();
      if (backend === null) return { state: "off" };
      const status = controllerOf(backend).status();
      // 运行中把**启动时**生效的隐私开关带上（设置页区分「已保存 / 运行中生效」）。
      // 只在 running 且账本对得上时附：老记录 / 不是经这里启动的一局，宁可不报也不冒充。
      if (status.state !== "running" || startedFacts === null || startedFacts.backend !== backend) {
        return status;
      }
      return { ...status, runningFacts: startedFacts };
    },
    start,
    ensureRunning,
    stop,
    probe,
    runningBackend: running,
    idleStopAt: (): number | null => idleDueAt,
    capabilities: (): SandboxCapabilities | null => runningProvider()?.capabilities ?? null,
    desktopKey: (sessionId: string): string => {
      const provider = runningProvider();
      // 没在跑：全局独占键（保守——让人排队，总比两个人同时点同一个不存在的桌面强）
      if (provider === null) return COMPUTER_USE_DESKTOP_KEY;
      return provider.desktopKey(sessionId);
    },
    cancelGuest: async (sessionId: string): Promise<void> => {
      const provider = runningProvider();
      if (provider === null || provider.cancelGuest === undefined) return;
      await provider.cancelGuest(sessionId);
    },
    screenshot: async (options?: ComputerUseScreenshotOptions | number): Promise<ComputerUseScreenshotResult> => {
      const provider = runningProvider();
      if (provider === null) return { ok: false, code: "sandbox-not-running" };
      const state = provider.status().state;
      if (state !== "running") {
        const code =
          state === "starting"
            ? ("sandbox-starting" as const)
            : state === "stopping"
              ? ("sandbox-stopping" as const)
              : ("sandbox-error-state" as const);
        return { ok: false, code };
      }
      return withActivity(() => provider.screenshot(options));
    },
    windowShot: async (options): Promise<ComputerUseWindowShotResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseWindowShotResult>(target.reason);
      return withActivity(() => target.provider.windowShot(options));
    },
    listWindows: async (timeoutMs?: number): Promise<ComputerUseWindowListResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseWindowListResult>(target.reason);
      return withActivity(() => target.provider.listWindows(timeoutMs));
    },
    uiaList: async (options): Promise<ComputerUseUiaListResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseUiaListResult>(target.reason);
      return withActivity(() => target.provider.uiaList(options));
    },
    uiaAct: async (options: {
      hwnd?: number;
      title?: string;
      ref?: string;
      name?: string;
      perform: ComputerUseUiaAction;
      value?: string;
      timeoutMs?: number;
    }): Promise<ComputerUseUiaActResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseUiaActResult>(target.reason);
      return withActivity(() => target.provider.uiaAct(options));
    },
    // ── 桥 0.18.0 的可选车道（P0：这些曾经一条都没转发，于是 applyComputerUseRequest
    //    在门面上看见 undefined，把真机请求判成 wrong-lane）──────────────────
    //
    // 纪律与上面几条相同：先过 lane()（没就绪回既有 readiness 码、不发命令），running 时
    // 只调当前 provider 一次并包 withActivity。**唯一的不同**是这些方法在 provider 上是可选的：
    // 没实现（QEMU 这一档）就回结构化拒绝，绝不抛 TypeError、也不伪成功。
    uiaFind: async (options: GuestLaneArg<"uiaFind">): Promise<ComputerUseUiaFindResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseUiaFindResult>(target.reason);
      const run = target.provider.uiaFind;
      if (run === undefined) return { ok: false, reason: sandboxNotImplementedFailure() };
      return withActivity(() => run.call(target.provider, options));
    },
    uiaWait: async (options: GuestLaneArg<"uiaWait">): Promise<ComputerUseUiaWaitResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseUiaWaitResult>(target.reason);
      const run = target.provider.uiaWait;
      if (run === undefined) return { ok: false, reason: sandboxNotImplementedFailure() };
      return withActivity(() => run.call(target.provider, options));
    },
    uiaWm: async (options: GuestLaneArg<"uiaWm">): Promise<ComputerUseUiaWmResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseUiaWmResult>(target.reason);
      const run = target.provider.uiaWm;
      if (run === undefined) return { ok: false, reason: sandboxNotImplementedFailure() };
      return withActivity(() => run.call(target.provider, options));
    },
    winAct: async (options: GuestLaneArg<"winAct">): Promise<ComputerUseWinActResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseWinActResult>(target.reason);
      const run = target.provider.winAct;
      if (run === undefined) return { ok: false, reason: sandboxNotImplementedFailure() };
      return withActivity(() => run.call(target.provider, options));
    },
    dialog: async (options: GuestLaneArg<"dialog">): Promise<ComputerUseDialogResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseDialogResult>(target.reason);
      const run = target.provider.dialog;
      if (run === undefined) return { ok: false, reason: sandboxNotImplementedFailure() };
      return withActivity(() => run.call(target.provider, options));
    },
    clipboard: async (options: GuestLaneArg<"clipboard">): Promise<ComputerUseClipboardResult> => {
      const target = lane();
      if ("reason" in target) return notRunning<ComputerUseClipboardResult>(target.reason);
      const run = target.provider.clipboard;
      if (run === undefined) return { ok: false, reason: sandboxNotImplementedFailure() };
      return withActivity(() => run.call(target.provider, options));
    },
    /**
     * 只读**正在跑的那只**后端的剪贴板开关；没在跑 / 没实现 / 后端不支持 / 读失败都按关闭。
     * 不走 withActivity：这是读设置值，不是命令，不该重置空闲计时（也不该让沙箱因为
     * 一次「能不能用剪贴板」的询问而多活 30 分钟）。
     */
    clipboardAllowed: async (): Promise<boolean> => {
      const target = lane();
      if ("reason" in target) return false;
      const read = target.provider.clipboardAllowed;
      if (read === undefined) return false;
      try {
        return (await read.call(target.provider)) === true;
      } catch (cause: unknown) {
        log(`读不到剪贴板开关，按关闭处理：${cause instanceof Error ? cause.message : String(cause)}`);
        return false;
      }
    },
    guestCommand: async (command, fields) => {
      const target = lane();
      if ("reason" in target) return notRunning<GuestCommandReply>(target.reason);
      return withActivity(() => target.provider.guestCommand(command, fields));
    },
    guestCommandReply: async (command, fields) => {
      const target = lane();
      if ("reason" in target) return notRunning<GuestCommandReply>(target.reason);
      return withActivity(() => target.provider.guestCommandReply(command, fields));
    },
    guestShot: async (command, fields) => {
      const target = lane();
      if ("reason" in target) return notRunning<GuestShotReply>(target.reason);
      return withActivity(() => target.provider.guestShot(command, fields));
    },
    dispose: async (): Promise<void> => {
      clearIdleTimer();
      // 全部都收：一只可能停在 error（资源还在），另一只可能是上一局残留
      for (const provider of providers) {
        await Promise.resolve(provider.dispose()).catch(() => undefined);
      }
    },
  };
}
