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
 *   3. **桌面租约的粒度跟着后端变**：L2 是一块共享屏幕（全局独占键），L2b 与 microsandbox
 *      是每会话一个桌面（`desktop:session:<id>`），L3 现在只有一台 VM 所以也是共享屏幕。
 *      这里给出状态真值，dispatch 按它算键。
 *   4. **工具按会话路由（PR3）**：microsandbox 每会话一台微 VM，所以 `computer_*` /
 *      `sandbox_*` 走 `forSession(sessionId)` 落到这个会话自己那台；其它后端本来就是
 *      「一份隔离」，`forSession` 返回同一只，行为与改之前逐字一致。**闸门也不看 default
 *      键那台**：default 只是设置页「启动 / 关闭」那一台，会话实例在跑就该能用（PR3 验收）。
 */
import {
  COMPUTER_USE_DEFAULT_ALLOW_NETWORK,
  COMPUTER_USE_DESKTOP_KEY,
  COMPUTER_USE_WINDOWS_VM_ENV,
  SANDBOX_INSTANCE_BYTES,
  SANDBOX_MAX_INSTANCES_DEFAULT,
  devBackendsEnabled,
  microsandboxEnabled,
  windowsVmEnabled,
  windowsVmProbeSkeleton,
  type ComputerUseRunningFacts,
  type ComputerUseBackend,
  type ComputerUseProbeResult,
  type ComputerUseScreenshotResult,
  type ComputerUseStartResult,
  type ComputerUseStopResult,
  type ComputerUseViewerResult,
  type MicrosandboxProbe,
  type WindowsVmOpResult,
  type WindowsVmProbe,
  type SandboxAdmission,
  type SandboxInstanceErrorCode,
  type SandboxInstanceListResult,
  type SandboxInstanceOpResult,
  type ComputerUseUiaActResult,
  type ComputerUseUiaAction,
  type ComputerUseUiaListResult,
  type ComputerUseWindowListResult,
  type ComputerUseWindowShotResult,
  type SandboxStatus,
} from "../../shared/computer-use.ts";
import type { ComputerUseGuest } from "./agent-requests.ts";
import type { IsolationSessionController, IsolationSessionProbe } from "./isolation-session.ts";
import { MicrosandboxFarm } from "./microsandbox-farm.ts";
import { QemuSandboxProvider } from "./qemu.ts";
import { WindowsVmSandboxProvider, type WindowsVmProviderDeps } from "./windows-vm.ts";
import {
  sandboxNotRunningText,
  sandboxReadinessError,
  type SandboxCapabilities,
  type SandboxProvider,
} from "./provider.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";
import { cuTexts } from "./ui-language.ts";

/** 门面要的那部分控制器（两个控制器结构上都满足它） */
/** 门面要的后端面：provider（统一面）+ 各自的能力探测 */
export type BackendController = SandboxProvider;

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
   * microsandbox 后端是否放行。缺省读 `ORBITA_CU_MICROSANDBOX`（缺席 = 关）。
   * 与 devBackends 同一条纪律：启动时读一次，单测注入常量。
   */
  microsandboxEnabled?: () => boolean;
  /**
   * Windows 软件机后端是否放行。缺省读 `ORBITA_CU_WINDOWS_VM`（缺席 = 关）。
   * 与 microsandbox 同一道门：关闭时后端列表与启动路径完全不变。
   */
  windowsVmEnabled?: () => boolean;
  /** Windows 软件机只读探测（由 index 注入真实路径；未接线时返回 feature-disabled） */
  windowsVmProbe?: () => Promise<WindowsVmProbe>;
  /** 删除 Windows 软件机与磁盘（优先走 provider.destroy；未接线时 feature-disabled） */
  windowsVmDestroy?: (vmName: string) => Promise<WindowsVmOpResult>;
  /** 单测：直接注入 Windows 软件机 provider（只在 flag 开时进 providers） */
  windowsVm?: SandboxProvider;
  /** 生产：flag 开时由门面造 provider（onStatus 由门面接） */
  windowsVmDeps?: Omit<WindowsVmProviderDeps, "onStatus">;
  /**
   * microsandbox 后端（L4）。不传就用默认配置自己造一个——与 qemu 同一条接线：
   * 门面造的 provider 必须经 onStatus 广播状态，否则设置页停不掉它。
   */
  microsandbox?: SandboxProvider;
  /**
   * 当前设置里的「允许沙箱出网」（每次 start 现读）。只有 QEMU 后端用它——WSB 的开关
   * 由控制器自己的 deps.allowNetwork 读，L2b 根本做不到（backendNetworkControl）。
   * 缺省 = 允许（与 effectiveAllowNetwork 同缺省；不传它的调用方是单测 / 不关心网络的环境）。
   */
  allowNetwork?: () => boolean | Promise<boolean>;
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
  log?: (message: string) => void;
}

/**
 * 按会话路由的 guest 面（PR3）：与 `ComputerUseGuest` 同一套车道方法，另带 CDP 车道要的
 * `guestCommandReply` / `guestShot` 与当前后端的能力声明。
 *
 * 为什么要这一层：`computer_*` 与 `sandbox_*` 都是**会话**发起的，而 microsandbox 后端
 * 每会话一台微 VM——工具必须落到这个会话自己那台，而不是默认键那一台（PR3-1）。
 * 其它后端（WSB / L2b / QEMU）本来就是「一份隔离」，会话 id 只影响租约与日志，
 * `forSession` 对它们返回的就是同一只 provider，行为与改之前逐字一致。
 */
export interface ComputerUseSessionLane extends ComputerUseGuest {
  guestCommandReply(...args: Parameters<ComputerUseGuest["guestCommand"]>): Promise<GuestCommandReply>;
  guestShot(...args: Parameters<ComputerUseGuest["guestCommand"]>): Promise<GuestShotReply>;
  /** 当前后端的能力声明（与 `runtime.capabilities()` 同一个答案；没在跑 = null） */
  capabilities(): SandboxCapabilities | null;
}

export interface ComputerUseRuntime extends ComputerUseGuest {
  /**
   * 按会话取车道入口（PR3）：microsandbox 落到该会话自己的实例（default 键那台在不在跑
   * 都不影响）；其它后端与全局一致。每次调用现算（实例可能刚被起 / 停），不缓存 provider。
   */
  forSession(sessionId: string): ComputerUseSessionLane;
  status(): SandboxStatus;
  start(): Promise<ComputerUseStartResult>;
  stop(): Promise<ComputerUseStopResult>;
  probe(): Promise<ComputerUseProbeResult>;
  /** 现在实际在跑哪个后端（两个都没跑 = null）。只用于日志与状态文案 */
  runningBackend(): ComputerUseBackend | null;
  /** microsandbox 的详细探测（只读）；没接这个后端时回一条 unsupported 结果 */
  microsandboxProbe(): Promise<MicrosandboxProbe>;
  /** Windows 软件机的只读探测；flag 关时回 feature-disabled 诊断回执 */
  windowsVmProbe(): Promise<WindowsVmProbe>;
  /** 删除 Windows 软件机与磁盘（flag 关时回 feature-disabled） */
  windowsVmDestroy(vmName: string): Promise<WindowsVmOpResult>;
  /** 打开当前后端的 Viewer（只有 microsandbox 实现） */
  openViewer(): Promise<ComputerUseViewerResult>;
  /** 实例列表（PR2）：只有 microsandbox farm 在时才非空；其余时候回 feature-disabled 的空表 */
  instances(): Promise<SandboxInstanceListResult>;
  /** 为一条会话键分配实例（幂等） */
  instanceCreate(sessionId: string): Promise<SandboxInstanceOpResult>;
  instanceStop(instanceId: string): Promise<SandboxInstanceOpResult>;
  instanceReset(instanceId: string): Promise<SandboxInstanceOpResult>;
  instanceDestroy(instanceId: string): Promise<SandboxInstanceOpResult>;
  instanceAdopt(msbName: string): Promise<SandboxInstanceOpResult>;
  instanceViewer(instanceId: string): Promise<ComputerUseViewerResult>;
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
  /** 桌面租约键（L2 = 全局独占；L2b = 每会话一个；microsandbox = 每会话一台微 VM） */
  desktopKey(sessionId: string): Promise<string>;
  guestCommandReply(...args: Parameters<ComputerUseGuest["guestCommand"]>): Promise<GuestCommandReply>;
  guestShot(...args: Parameters<ComputerUseGuest["guestCommand"]>): Promise<GuestShotReply>;
  dispose(): Promise<void>;
}

/** feature 关 / 后端不是 farm 时的空实例表（设置页不会显示这一组，但接口形状要完整） */
function emptyInstanceList(): SandboxInstanceListResult {
  const admission: SandboxAdmission = {
    ok: true,
    facts: {
      instances: 0,
      maxInstances: SANDBOX_MAX_INSTANCES_DEFAULT,
      totalBytes: 0,
      availableBytes: 0,
      reserveBytes: 0,
      instanceBytes: SANDBOX_INSTANCE_BYTES,
    },
  };
  return { instances: [], admission, reconciledAt: null };
}

function instanceFailure(code: SandboxInstanceErrorCode): SandboxInstanceOpResult {
  return { ok: false, code, facts: {} };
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
   * microsandbox（L4）。**只有 feature flag 打开时才造**：关闭时连 provider 都不存在，
   * 现有三档的行为与列表完全不变（PR1-1）。构造本身只读路径，不 spawn / 不建目录。
   */
  const microsandboxOn = deps.microsandboxEnabled ?? (() => microsandboxEnabled(process.env));
  /** Windows 软件机的 feature flag（默认关；与 microsandbox 同一个判定语义） */
  const windowsVmOn = deps.windowsVmEnabled ?? (() => windowsVmEnabled(process.env));
  const disabledWindowsVmProbe = (reason?: string): WindowsVmProbe => {
    const probe = windowsVmProbeSkeleton(process.platform);
    probe.blockers.push({
      code: "feature-disabled",
      facts: {
        env: COMPUTER_USE_WINDOWS_VM_ENV,
        ...(reason === undefined ? {} : { reason }),
      },
    });
    return probe;
  };
  /**
   * 设置页主徽标接到 farm 的**聚合**状态（PR4-1）：任意一台实例在跑就显示运行中，不再只看
   * default 那一台。farm 造好之前这个绑定还是 null（TDZ），而 onStatus 只在实例真正迁移时
   * 才被调用——那时已经赋值。
   */
  let ownFarm: MicrosandboxFarm | null = null;
  const microsandbox: SandboxProvider | null =
    deps.microsandbox ??
    (microsandboxOn()
      ? (ownFarm = new MicrosandboxFarm({
          ...(onStatus === undefined
            ? {}
            : {
                onStatus: () => {
                  const status = ownFarm?.status();
                  if (status !== undefined) onStatus(status);
                },
              }),
        }))
      : null);
  /**
   * 注入进来的 provider（单测的真 provider + 假 VM、或将来的换实现）不走上面的构造参数，
   * 但仍须接到同一条广播上——这条 P0 的成因就是「有一条路没接上」。
   * 没有 subscribeStatus 的实现（纯假件）自然跳过：它们自己决定要不要发事件。
   */
  /**
   * Windows 软件机（PR5）。与 microsandbox 同一道门：flag 关时不造、不进 providers；
   * flag 开时优先用注入的 provider（单测），否则用注入的 deps 造真 provider。
   */
  const windowsVm: SandboxProvider | null = !windowsVmOn()
    ? null
    : (deps.windowsVm ??
      (deps.windowsVmDeps === undefined
        ? null
        : new WindowsVmSandboxProvider({
            ...deps.windowsVmDeps,
            ...(onStatus === undefined ? {} : { onStatus }),
          })));
  if (deps.qemu !== undefined && onStatus !== undefined) qemu.subscribeStatus?.(onStatus);
  if (deps.microsandbox !== undefined && onStatus !== undefined) microsandbox?.subscribeStatus?.(onStatus);
  // 自造的 provider 已在构造参数里拿了 onStatus，不能再订阅一次（会广播两遍）
  if (deps.windowsVm !== undefined && windowsVm !== null && onStatus !== undefined) {
    windowsVm.subscribeStatus?.(onStatus);
  }
  /** farm 是多实例调度器；注入进来的 provider（单测假件）不是 farm，实例接口对它回 feature-disabled */
  const farm: MicrosandboxFarm | null = microsandbox instanceof MicrosandboxFarm ? microsandbox : null;
  const providers: readonly SandboxProvider[] = [
    deps.isolation,
    deps.wsb,
    qemu,
    ...(microsandbox === null ? [] : [microsandbox]),
    ...(windowsVm === null ? [] : [windowsVm]),
  ];

  /** 本门面亲手启动的那一局的两个事实；没在跑 = null。见 ComputerUseRunningFacts 的理由 */
  let startedFacts: ComputerUseRunningFacts | null = null;

  /**
   * 「现在在跑的是谁」。**不缓存**：后端自己的状态机就是真值，缓存一份迟早与它分叉
   * （start 失败、用户点停止、会话自己退出，每一条都要维护缓存）。
   */
  const runningProvider = (): SandboxProvider | null => providers.find((p) => p.status().state !== "off") ?? null;

  /** 对外仍报 backend id（三个都能在设置里选到）。 */
  const running = (): ComputerUseBackend | null => runningProvider()?.id ?? null;

  /** 能力声明（没在跑 = null）。门面与「按会话车道」读同一份。 */
  const capabilitiesNow = (): SandboxCapabilities | null => runningProvider()?.capabilities ?? null;

  const windowsVmProbeNow = async (): Promise<WindowsVmProbe | null> => {
    if (deps.windowsVmProbe !== undefined) return await deps.windowsVmProbe();
    if (windowsVm !== null) {
      const withProbe = windowsVm as SandboxProvider & { probe?: () => Promise<WindowsVmProbe> };
      if (withProbe.probe !== undefined) return await withProbe.probe();
    }
    return null;
  };

  const controllerOf = (backend: ComputerUseBackend): SandboxProvider => {
    if (backend === "wsb") return deps.wsb;
    if (backend === "isolation-session") return deps.isolation;
    if (backend === "microsandbox") {
      if (microsandbox === null) throw new Error(cuTexts().microsandboxRefusal);
      return microsandbox;
    }
    if (backend === "windows-vm") {
      if (windowsVm === null) throw new Error(cuTexts().windowsVmRefusal);
      return windowsVm;
    }
    return qemu;
  };

  /**
   * 启动：先把另一个停掉。**停不掉就不启动**——两个隔离同时活着比「启动失败」更难解释，
   * 而且用户下一次点停止时不知道自己在停哪一个。
   */
  const start = async (): Promise<ComputerUseStartResult> => {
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
      return { ok: false, error: cuTexts().devBackendRefusal };
    }
    /**
     * microsandbox 的 feature flag 是**真闸门**，不是只藏 UI：关闭时即使 settings.json
     * 里手写 `microsandbox`，start 也在这里拒，且不会先把别的后端停掉。
     */
    if (wanted === "microsandbox" && (microsandbox === null || !microsandboxOn())) {
      return { ok: false, error: cuTexts().microsandboxRefusal };
    }
    /**
     * Windows 软件机的 feature flag 与探测闸门同样放在「停别的后端」之前：
     * flag 关时手写 settings 也被拒；flag 开但探测未过时先拒绝，不拆正在跑的沙箱。
     * 这一波只落探测与契约，provider 接入在下一波——未接线时同样明确拒绝。
     */
    if (wanted === "windows-vm") {
      if (!windowsVmOn() || windowsVm === null) return { ok: false, error: cuTexts().windowsVmRefusal };
      const windowsProbe = await windowsVmProbeNow();
      if (windowsProbe === null) {
        return { ok: false, error: cuTexts().windowsVmNotReady("not-wired") };
      }
      if (!windowsProbe.ready) {
        const codes = windowsProbe.blockers.map((blocker) => blocker.code).join(" / ");
        return { ok: false, error: cuTexts().windowsVmNotReady(codes) };
      }
    }
    /**
     * 探测复核放在「停别的后端」**之前**：模板 / 二进制可能在两次点击之间被删掉。
     * 一个本来起不来的档位不该先把正在跑的沙箱拆掉再报错（与 qemu 那道门同一个理由）。
     * 设置页在探测没完成 / 没通过时已经把「启动」置灰，这里是第二道。
     */
    if (wanted === "microsandbox" && microsandbox !== null) {
      const provider = microsandbox as SandboxProvider & { probe?: () => Promise<MicrosandboxProbe> };
      if (provider.probe !== undefined) {
        const probe = await provider.probe();
        if (!probe.ready) {
          const codes = probe.blockers.map((blocker) => blocker.code).join(" / ");
          return { ok: false, error: cuTexts().msbNotReady(codes) };
        }
      }
    }
    // 三个后端各自一份整机资源（WSB 的 VM / MXC 的 OS 会话 / QEMU 的 VM），同时起两只是
    // 两份隔离同时在跑：设置页说不清现在用的是哪个，租约也说不对。所以先停别的。
    const others = providers.filter((provider) => provider.id !== wanted && provider.status().state !== "off");
    for (const other of others) {
      log(`切换隔离后端：先停掉 ${other.id}`);
      const stopped = await other.stop();
      if (stopped.ok === false) {
        return { ok: false, error: cuTexts().backendSwitchStopFailed(other.id, stopped.error) };
      }
    }
    // 启动前读一次开关：这就是这一局真正生效的那个值（WSB 的 .wsb / QEMU 的 -netdev 都在
    // start 里各读一次同一个 SettingsStore；同一时刻同一个值）。记下来给模型用。
    const allowNetwork = await readAllowNetwork();
    const result = await controllerOf(wanted).start();
    // 只有真的起来了才记账：失败时 started 必须清空，否则下一轮会拿一个不存在的沙箱的事实
    startedFacts = result.ok === false ? null : { backend: wanted, allowNetwork };
    return result;
  };

  const stop = async (): Promise<ComputerUseStopResult> => {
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

  /**
   * 能力探测：WSB 那套 + L2b 的依赖检查。**L2b 的探测失败不拖累 WSB 的结论**——
   * 它是可选后端，探测本身出错只该让那一行显示原因。
   */
  const probe = async (): Promise<ComputerUseProbeResult> => {
    try {
      return await deps.wsb.probe({ isolationProbe: deps.probeIsolation });
    } catch (cause: unknown) {
      // 探测自己挂了也要给出一份「什么都不知道」的结果：设置页不能因为探测失败而空白
      log(`能力探测失败：${cause instanceof Error ? cause.message : String(cause)}`);
      const isolation = await deps.probeIsolation().catch(() => ({
        available: false,
        reason: cuTexts().probeCrashReason,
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
        guidance: cuTexts().probeCrashGuidance,
      };
    }
  };

  const notRunning = <T>(error: string = sandboxNotRunningText()): Extract<T, { ok: false }> =>
    ({ ok: false, error }) as unknown as Extract<T, { ok: false }>;

  /**
   * 车道方法的入口：后端既要**存在**，也要**running**（2026-11-28 验收 P3-2）。
   *
   * 以前只判「存在」（`running()` 把 state !== "off" 的都算「在跑」），于是 starting /
   * stopping / error 三态都会把命令发给一个还没有桥的控制器——回执变成「没找到标题包含…
   * 的窗口」，模型读到的是窗口名而不是真原因，接着换个窗口名重试。现在这三种状态直接回
   * 「没就绪 + 原因 + 下一步」（sandboxReadinessError），一句话说完。
   */
  const lane = (): { provider: SandboxProvider } | { error: string } => {
    const provider = runningProvider();
    if (provider === null) return { error: sandboxNotRunningText() };
    const state = provider.status().state;
    if (state !== "running") return { error: sandboxReadinessError(state) };
    return { provider };
  };

  /** 读当前设置的后端；读不到按「没选」处理（与 readAllowNetwork 同一条纪律：一次读失败不炸车道） */
  const selectedBackend = async (): Promise<ComputerUseBackend | null> => {
    try {
      return await deps.backend();
    } catch (cause: unknown) {
      log(`读不到当前后端设置，按「没选」处理：${cause instanceof Error ? cause.message : String(cause)}`);
      return null;
    }
  };

  /**
   * 这一局该不该按会话路由到 microsandbox 的实例上；该 = 返回 farm（调用方直接 `providerForSession`）。
   *
   * **不看 default 键那台的状态**（PR3 验收失败的那一条）：每会话一台微 VM 之后，default
   * 只是设置页「启动 / 关闭」那一台，用户关了它、或从没点过启动，别的会话自己的实例仍可能在跑。
   * 所以「这个会话能不能用」由它自己那台决定，只看三种情况：
   *   1. 别的后端在跑（WSB / L2b / QEMU）→ 不是它（一份隔离，会话 id 不参与选择，旧行为）；
   *   2. 设置选的就是 microsandbox（feature 闸门在构造时已过）→ 是它，第一次工具调用按需
   *      `ensure` 这个会话的实例（用户不必先去设置页点一下启动）；
   *   3. 设置不是它、但 default 那台在跑（上一局留下的）→ 仍是它，沿用旧行为。
   * farm 为 null（注入的是非 farm 假件）时返回 null：microsandbox 退回「一份隔离」的旧语义。
   */
  const microsandboxSessionFarm = async (): Promise<MicrosandboxFarm | null> => {
    if (microsandbox === null || farm === null || !microsandboxOn()) return null;
    const running = runningProvider();
    if (running !== null) return running === microsandbox ? farm : null;
    return (await selectedBackend()) === "microsandbox" ? farm : null;
  };

  /**
   * 这个会话真正要下发到哪个 provider（PR3-1）。
   *
   * 其它后端：就是 `lane()` 那一只（一份隔离，会话 id 不参与选择）。
   * microsandbox：不走 `lane()`（那只问 default），按 `microsandboxSessionFarm()` 的判断给
   * 这个会话 `providerForSession`（内部 ensure 幂等，没实例就建，不是默认那台）。
   * 失败时回一句能转告用户的话（原因码 → 文案，码本身进日志）。
   */
  const sessionProvider = async (
    sessionId: string,
  ): Promise<{ provider: SandboxProvider } | { error: string }> => {
    const sessionFarm = await microsandboxSessionFarm();
    if (sessionFarm !== null) {
      try {
        const routed = await sessionFarm.providerForSession(sessionId);
        if (!routed.ok) {
          log(`会话 ${sessionId} 取实例失败：${routed.code}`);
          return { error: cuTexts().msbFarmFailure(routed.code, routed.facts) };
        }
        return { provider: routed.provider };
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : String(cause);
        log(`会话 ${sessionId} 取实例抛错：${message}`);
        return { error: message };
      }
    }
    const target = lane();
    if ("error" in target) return target;
    return { provider: target.provider };
  };

  /**
   * 按会话路由的门面（PR3）：“每条车道都先问这个会话该用哪台”，问完才下发。
   * 不缓存 provider：实例可能刚被停 / 重置 / 销毁，缓存一份就是一张会说旧话的表。
   */
  const forSession = (sessionId: string): ComputerUseSessionLane => ({
    capabilities: capabilitiesNow,
    screenshot: async (maxWidth?: number) => {
      const target = await sessionProvider(sessionId);
      if ("error" in target) return notRunning<ComputerUseScreenshotResult>(target.error);
      return target.provider.screenshot(maxWidth);
    },
    windowShot: async (options) => {
      const target = await sessionProvider(sessionId);
      if ("error" in target) return notRunning<ComputerUseWindowShotResult>(target.error);
      return target.provider.windowShot(options);
    },
    listWindows: async (timeoutMs?: number) => {
      const target = await sessionProvider(sessionId);
      if ("error" in target) return notRunning<ComputerUseWindowListResult>(target.error);
      return target.provider.listWindows(timeoutMs);
    },
    uiaList: async (options) => {
      const target = await sessionProvider(sessionId);
      if ("error" in target) return notRunning<ComputerUseUiaListResult>(target.error);
      return target.provider.uiaList(options);
    },
    uiaAct: async (options) => {
      const target = await sessionProvider(sessionId);
      if ("error" in target) return notRunning<ComputerUseUiaActResult>(target.error);
      return target.provider.uiaAct(options);
    },
    guestCommand: async (command, fields) => {
      const target = await sessionProvider(sessionId);
      if ("error" in target) return notRunning<GuestCommandReply>(target.error);
      return target.provider.guestCommand(command, fields);
    },
    guestCommandReply: async (command, fields) => {
      const target = await sessionProvider(sessionId);
      if ("error" in target) return notRunning<GuestCommandReply>(target.error);
      return target.provider.guestCommandReply(command, fields);
    },
    guestShot: async (command, fields) => {
      const target = await sessionProvider(sessionId);
      if ("error" in target) return notRunning<GuestShotReply>(target.error);
      return target.provider.guestShot(command, fields);
    },
  });

  /**
   * 桌面租约键（PR4-2）。
   *
   * 其它后端：跟着**正在跑的那只**（L2 = 全局独占；L2b = 每会话一个）。
   * microsandbox：即使 default 那台没跑，只要是它（或设置就选的它），就按会话切键——
   * 每台微 VM 有自己的一块桌面，两个会话各用自己那台时不该在同一把 `desktop:exclusive` 上排队。
   * 返回 Promise 是为了能现读一次设置（dispatcher 已经 await 它）。
   */
  const desktopKey = async (sessionId: string): Promise<string> => {
    const provider = runningProvider();
    if (provider !== null) return provider.desktopKey(sessionId);
    if (microsandbox !== null && microsandboxOn() && (await selectedBackend()) === "microsandbox") {
      return microsandbox.desktopKey(sessionId);
    }
    return COMPUTER_USE_DESKTOP_KEY;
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
      return controllerOf(backend).status();
    },
    start,
    stop,
    probe,
    runningBackend: running,
    microsandboxProbe: async (): Promise<MicrosandboxProbe> => {
      if (microsandbox === null) {
        return {
          ready: false,
          platform: process.platform,
          whp: "unknown",
          msb: { present: false, path: "", version: null, sha256: null, expectedVersion: null, expectedSha256: null },
          template: { present: false, healthy: false, manifestPath: "", snapshot: null, bridgeVersion: null, error: null },
          blockers: [{ code: "feature-disabled", facts: { env: "ORBITA_CU_MICROSANDBOX" } }],
        };
      }
      const provider = microsandbox as SandboxProvider & { probe?: () => Promise<MicrosandboxProbe> };
      if (provider.probe === undefined) {
        return {
          ready: false,
          platform: process.platform,
          whp: "unknown",
          msb: { present: false, path: "", version: null, sha256: null, expectedVersion: null, expectedSha256: null },
          template: { present: false, healthy: false, manifestPath: "", snapshot: null, bridgeVersion: null, error: null },
          blockers: [{ code: "feature-disabled", facts: { reason: "provider has no probe" } }],
        };
      }
      return provider.probe();
    },
    windowsVmProbe: async (): Promise<WindowsVmProbe> => {
      if (!windowsVmOn()) return disabledWindowsVmProbe();
      const probe = await windowsVmProbeNow();
      return probe ?? disabledWindowsVmProbe("not-wired");
    },
    windowsVmDestroy: async (vmName: string): Promise<WindowsVmOpResult> => {
      if (!windowsVmOn()) {
        return { ok: false, code: "feature-disabled", facts: { env: COMPUTER_USE_WINDOWS_VM_ENV } };
      }
      if (windowsVm !== null) {
        const withDestroy = windowsVm as SandboxProvider & {
          destroy?: (vmName: string) => Promise<WindowsVmOpResult>;
        };
        if (withDestroy.destroy !== undefined) return await withDestroy.destroy(vmName);
      }
      if (deps.windowsVmDestroy === undefined) {
        return { ok: false, code: "feature-disabled", facts: { reason: "not-wired" } };
      }
      return await deps.windowsVmDestroy(vmName);
    },
    instances: async (): Promise<SandboxInstanceListResult> => {
      if (farm === null) return emptyInstanceList();
      return await farm.listInstances();
    },
    instanceCreate: async (sessionId: string): Promise<SandboxInstanceOpResult> => {
      if (farm === null) return instanceFailure("feature-disabled");
      return await farm.ensure(sessionId);
    },
    instanceStop: async (instanceId: string): Promise<SandboxInstanceOpResult> => {
      if (farm === null) return instanceFailure("feature-disabled");
      return await farm.stopInstance(instanceId);
    },
    instanceReset: async (instanceId: string): Promise<SandboxInstanceOpResult> => {
      if (farm === null) return instanceFailure("feature-disabled");
      return await farm.resetInstance(instanceId);
    },
    instanceDestroy: async (instanceId: string): Promise<SandboxInstanceOpResult> => {
      if (farm === null) return instanceFailure("feature-disabled");
      return await farm.destroyInstance(instanceId);
    },
    instanceAdopt: async (msbName: string): Promise<SandboxInstanceOpResult> => {
      if (farm === null) return instanceFailure("feature-disabled");
      return await farm.adopt(msbName);
    },
    instanceViewer: async (instanceId: string): Promise<ComputerUseViewerResult> => {
      if (farm === null) return { ok: false, error: cuTexts().microsandboxRefusal };
      return await farm.viewer(instanceId);
    },
    openViewer: async (): Promise<ComputerUseViewerResult> => {
      const provider = runningProvider();
      if (provider === null) return { ok: false, error: cuTexts().viewerNotRunning };
      if (provider.openViewer === undefined) {
        return { ok: false, error: cuTexts().viewerNoBackend(provider.id) };
      }
      return provider.openViewer();
    },
    capabilities: capabilitiesNow,
    forSession,
    desktopKey,
    screenshot: async (maxWidth?: number): Promise<ComputerUseScreenshotResult> => {
      const target = lane();
      if ("error" in target) return notRunning<ComputerUseScreenshotResult>(target.error);
      return target.provider.screenshot(maxWidth);
    },
    windowShot: async (options): Promise<ComputerUseWindowShotResult> => {
      const target = lane();
      if ("error" in target) return notRunning<ComputerUseWindowShotResult>(target.error);
      return target.provider.windowShot(options);
    },
    listWindows: async (timeoutMs?: number): Promise<ComputerUseWindowListResult> => {
      const target = lane();
      if ("error" in target) return notRunning<ComputerUseWindowListResult>(target.error);
      return target.provider.listWindows(timeoutMs);
    },
    uiaList: async (options): Promise<ComputerUseUiaListResult> => {
      const target = lane();
      if ("error" in target) return notRunning<ComputerUseUiaListResult>(target.error);
      return target.provider.uiaList(options);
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
      if ("error" in target) return notRunning<ComputerUseUiaActResult>(target.error);
      return target.provider.uiaAct(options);
    },
    guestCommand: async (command, fields) => {
      const target = lane();
      if ("error" in target) return notRunning<GuestCommandReply>(target.error);
      return target.provider.guestCommand(command, fields);
    },
    guestCommandReply: async (command, fields) => {
      const target = lane();
      if ("error" in target) return notRunning<GuestCommandReply>(target.error);
      return target.provider.guestCommandReply(command, fields);
    },
    guestShot: async (command, fields) => {
      const target = lane();
      if ("error" in target) return notRunning<GuestShotReply>(target.error);
      return target.provider.guestShot(command, fields);
    },
    dispose: async (): Promise<void> => {
      // 全部都收：一只可能停在 error（资源还在），另一只可能是上一局残留
      for (const provider of providers) {
        await Promise.resolve(provider.dispose()).catch(() => undefined);
      }
    },
  };
}
