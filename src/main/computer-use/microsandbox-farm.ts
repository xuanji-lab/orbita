/**
 * 每会话实例的调度层（PR2-2/3/4/5）：sessionId → 一台从模板克隆的 microsandbox 微 VM。
 *
 * 分工：
 *   - `sandbox-registry.ts` 回答「我们以为有哪些实例」（单文件 JSON 原子写）；
 *   - 本文件回答「实际有哪些」（`msb list`）以及两者对不上时怎么办；
 *   - 每台实例一个 `MicrosandboxSandboxProvider`（PR1 的 provider），它自己管克隆、启动、
 *     桥、Viewer；本文件只按**实例名**调它，绝不按进程名杀。
 *
 * 四个硬约束（PR2 的冻结断言）：
 *   1. 同一 sessionId 幂等——已经有实例就复用，不重复克隆（并发 ensure 也只有一个创建）；
 *      不同会话的「准入判定 + creating 占位」在同一把全局锁里，硬上限不会被并发突破；
 *      预分配的名字/端口先落盘再创建，崩在中间时下一次启动按名字对账，不会多出一台。
 *   2. 不同会话的名字、宿主端口、磁盘互相独立（msb 每台一个 root disk，桥端口各自 hostfwd）。
 *   3. stop 保留磁盘；reset = 销毁旧实例并从模板重建；destroy = 停 + 删，且**确认 msb 里没有**。
 *   4. 资源准入（台数 + 宿主内存）不足时回原因码 + 事实，不静默争抢。
 *
 * 孤儿（PR2-5）：`msb list` 里有、Registry 里没有的实例，作为 `orphan:<msbName>` 行进列表；
 * 用户 adopt 之后才写进 Registry。**不自动删用户的实例**——哪怕名字不像我们起的。
 *
 * 与门面的关系：本类实现 `SandboxProvider`，但手上是**多台**实例——`start()` / `status()` 那套
 * 旧接口只操作默认键（`default`）那一台；工具按会话路由走 `providerForSession(sessionId)`
 * （PR3），它内部 `ensure` 幂等，返回**这个会话自己那台**实例的 provider。设置页通过 IPC
 * 管理所有会话的实例。
 */
import net from "node:net";
import { join } from "node:path";
import {
  COMPUTER_USE_DESKTOP_KEY,
  sessionDesktopKey,
  type MicrosandboxProbe,
  type ComputerUseBackend,
  type ComputerUseGuestCommand,
  type ComputerUseScreenshotResult,
  type ComputerUseStartResult,
  type ComputerUseStopResult,
  type ComputerUseUiaActResult,
  type ComputerUseUiaAction,
  type ComputerUseUiaListResult,
  type ComputerUseViewerResult,
  type ComputerUseWindowListResult,
  type ComputerUseWindowShotResult,
  type SandboxAdmission,
  type SandboxInstanceErrorCode,
  type SandboxInstanceListResult,
  type SandboxInstanceOpResult,
  type SandboxInstanceState,
  type SandboxInstanceRow,
  type SandboxStatus,
} from "../../shared/computer-use.ts";
import { microsandboxPaths, type MicrosandboxPaths, type MsbRunner } from "./microsandbox-msb.ts";
import {
  MICROSANDBOX_CAPABILITIES,
  MICROSANDBOX_GUEST_BRIDGE_PORT,
  MICROSANDBOX_GUEST_VIEWER_PORT,
  MicrosandboxSandboxProvider,
  type MicrosandboxInstanceRef,
} from "./microsandbox.ts";
import { createMsbRunner } from "./microsandbox-msb.ts";
import { probeMicrosandbox } from "./microsandbox-probe.ts";
import { readTemplateManifest } from "./microsandbox-template.ts";
import {
  createMicrosandboxDiagnostics,
  type MicrosandboxDiagnosticAction,
  type MicrosandboxDiagnosticResult,
  type MicrosandboxDiagnostics,
} from "./microsandbox-diagnostics.ts";
import { sandboxAdmission, type HostMemory } from "./sandbox-admission.ts";
import { SandboxInstanceRegistry, type SandboxRegistryRecord } from "./sandbox-registry.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";
import { sandboxNotRunningText, type SandboxCapabilities, type SandboxProvider } from "./provider.ts";
import { cuTexts } from "./ui-language.ts";

/** 设置页「启动 / 关闭」那双按钮操作的键。与真正的会话 id 分开，免得撞上。 */
export const MICROSANDBOX_DEFAULT_SESSION_KEY = "default";

/** 孤儿行的 instanceId 前缀（`orphan:<msbName>`）：不在 Registry 里，动作按名字落 */
const ORPHAN_PREFIX = "orphan:";

/** 全局准入锁的键：准入判定 + 占位写盘必须互斥（PR2-4 并发路径） */
const ADMISSION_LOCK = "admission";

/** `msb list --format json` 的一行（只取我们认得的字段，其余忽略） */
export interface MsbListEntry {
  name: string;
  /** 原样保留（"Running" / "Stopped" / …）；大小写不保证 */
  status: string;
}

/** `msb inspect <name> --format json` 里我们要的两件事：状态与宿主端口。 */
export interface MsbInspection {
  status: string | null;
  bridgePort: number | null;
  viewerPort: number | null;
}

export interface FarmRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** 一台实例的 provider（PR1 provider 结构上满足它；单测可以给假件） */
export interface FarmProvider {
  start(): Promise<ComputerUseStartResult>;
  stop(): Promise<ComputerUseStopResult>;
  destroy(): Promise<ComputerUseStopResult>;
  status(): SandboxStatus;
  openViewer(): Promise<ComputerUseViewerResult>;
  /**
   * PR3：同一件 provider 的**车道面**（截图 / 像素 / UIA / guest 命令）。生产工厂给的就是
   * PR1 的 `MicrosandboxSandboxProvider`（结构上自带）；单测的假件可以显式给一个，
   * 这样按会话路由这件事不必起真 VM 也能测。没有它 = 这个假件只能管生命周期。
   */
  sandbox?: SandboxProvider;
  adoptInstance?(ref: MicrosandboxInstanceRef, options: { running: boolean }): void;
  subscribeStatus?(listener: (status: SandboxStatus) => void): void;
  dispose(): void | Promise<void>;
}

export type FarmProviderFactory = (input: {
  instanceId: string;
  ref: MicrosandboxInstanceRef;
  onStatus: (status: SandboxStatus) => void;
}) => FarmProvider;

/** `providerForSession` 的结果：成功给这个会话那台的 provider，失败给原因码 + 事实 */
export type FarmSessionProvider =
  | { ok: true; provider: SandboxProvider; instanceId: string }
  | { ok: false; code: SandboxInstanceErrorCode; facts: Record<string, string> };

export interface MicrosandboxFarmDeps {
  paths?: MicrosandboxPaths;
  runner?: MsbRunner;
  registry?: SandboxInstanceRegistry;
  /** Registry 文件（不传 registry 时用它；缺省 `<root>/instances.json`） */
  registryFile?: string;
  providerFor?: FarmProviderFactory;
  memory?: () => HostMemory;
  maxInstances?: () => number;
  now?: () => Date;
  log?: (message: string) => void;
  /** 宿主空闲端口（缺省 listen 0） */
  pickPort?: () => Promise<number>;
  /** 实例名（缺省 `orbita-<16 hex>`） */
  instanceName?: () => string;
  /** 生命周期诊断日志（缺省写 `<root>/diagnostics.jsonl`；单测注入假件） */
  diagnostics?: MicrosandboxDiagnostics;
  /** 每台实例的状态迁移（设置页广播用） */
  onStatus?: (row: SandboxInstanceRow) => void;
  /** 详细探测（缺省走真探测；单测注入） */
  probe?: () => Promise<MicrosandboxProbe>;
}

interface InstanceEntry {
  record: SandboxRegistryRecord;
  provider: FarmProvider;
  /** 生产工厂造的是 PR1 provider（就绪时可当 SandboxProvider 用转发车道命令）；假件没有 */
  sandbox: SandboxProvider | null;
}

/** 解析 `msb list --format json`。形状不认识就报错——**不当成「一台都没有」去删记录**。 */
export function parseMsbList(output: string): { ok: true; entries: MsbListEntry[] } | { ok: false; detail: string } {
  const text = output.trim();
  if (text === "") return { ok: true, entries: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause: unknown) {
    return { ok: false, detail: cause instanceof Error ? cause.message : String(cause) };
  }
  if (!Array.isArray(parsed)) return { ok: false, detail: "list is not an array" };
  const entries: MsbListEntry[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = record["name"];
    const status = record["status"];
    if (typeof name !== "string" || name.trim() === "") continue;
    entries.push({ name, status: typeof status === "string" ? status : "Unknown" });
  }
  return { ok: true, entries };
}

/** 从 `msb inspect --format json` 里取状态与两个宿主端口（guest 端口是我们自己的常量）。 */
export function parseMsbInspection(
  output: string,
): { ok: true; inspection: MsbInspection } | { ok: false; detail: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (cause: unknown) {
    return { ok: false, detail: cause instanceof Error ? cause.message : String(cause) };
  }
  if (parsed === null || typeof parsed !== "object") return { ok: false, detail: "inspect is not an object" };
  const root = parsed as Record<string, unknown>;
  const status = typeof root["status"] === "string" ? root["status"] : null;
  const bridgePort = findHostPort(root, MICROSANDBOX_GUEST_BRIDGE_PORT);
  const viewerPort = findHostPort(root, MICROSANDBOX_GUEST_VIEWER_PORT);
  return { ok: true, inspection: { status, bridgePort, viewerPort } };
}

/**
 * 在 inspect 的 JSON 树里找 `guest_port === guestPort` 的 `host_port`。
 * 不锁定「ports 挂在哪个对象下面」（active_config / 顶层 / 版本差异都见过），只按形状找；
 * 多个命中取第一个正值。找不到 = null。
 */
function findHostPort(value: unknown, guestPort: number): number | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findHostPort(item, guestPort);
      if (found !== null) return found;
    }
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record["guest_port"] === guestPort) {
    const hostPort = record["host_port"];
    if (typeof hostPort === "number" && Number.isInteger(hostPort) && hostPort > 0) return hostPort;
  }
  for (const item of Object.values(record)) {
    const found = findHostPort(item, guestPort);
    if (found !== null) return found;
  }
  return null;
}

export class MicrosandboxFarm implements SandboxProvider {
  readonly id: ComputerUseBackend = "microsandbox";
  readonly capabilities: SandboxCapabilities = MICROSANDBOX_CAPABILITIES;

  readonly #deps: MicrosandboxFarmDeps;
  readonly #paths: MicrosandboxPaths;
  readonly #runner: MsbRunner;
  readonly #registry: SandboxInstanceRegistry;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  readonly #diagnostics: MicrosandboxDiagnostics;
  readonly #entries = new Map<string, InstanceEntry>();
  /** 每会话一把锁：并发 ensure 同一会话只创建一台 */
  readonly #locks = new Map<string, Promise<void>>();
  /** 最近一次 `msb list` 里、Registry 没有的实例名（孤儿行） */
  #orphans: string[] = [];
  /**
   * 最近一次 `msb list` 里**此刻真在跑**的名字（受管与孤儿都算）：主状态要反映任意运行实例。
   * 崩溃重启后受管记录被对账标 orphan、本进程没有内存态，只能靠这个集合知道它还在占内存。
   */
  #runningNames = new Set<string>();
  #reconciledAt: number | null = null;
  #started = false;
  /**
   * 这一次启动还没做过「首次对账」。
   *
   * 首次对账要回答一个进程内部才能回答的问题：Registry 里那些 `creating/starting/stopping`
   * 记录，是本进程刚写下、还在等的占位（内存里有 entry），还是上一个进程崩在中间留下的幽灵
   * （内存里没有 entry，msb 里也没有那台）？后者永远等不到人推进它——不收敛的话状态徽标
   * 永远「启动中…」、行上按钮全灰、还占着一格准入名额（2026-12-13 首期验收 F1）。首次对账
   * 把它们标 missing；之后的运行期对账仍按「in-flight 占位」跳过（那才是真的在等）。
   */
  #firstReconcile = true;
  /** 最近一次推给设置页的聚合状态（只在真变了时推，见 #notifyAggregate） */
  #lastPushed: string | null = null;

  constructor(deps: MicrosandboxFarmDeps = {}) {
    this.#deps = deps;
    this.#paths = deps.paths ?? microsandboxPaths();
    this.#runner = deps.runner ?? createMsbRunner({ msbPath: this.#paths.msb, home: this.#paths.home });
    this.#now = deps.now ?? (() => new Date());
    this.#log = deps.log ?? ((message: string) => console.log(`[msb-farm] ${message}`));
    this.#diagnostics =
      deps.diagnostics ??
      createMicrosandboxDiagnostics({
        file: join(this.#paths.root, "diagnostics.jsonl"),
        ...(deps.now === undefined ? {} : { now: deps.now }),
        log: this.#log,
      });
    this.#registry =
      deps.registry ??
      new SandboxInstanceRegistry({
        file: deps.registryFile ?? join(this.#paths.root, "instances.json"),
        ...(deps.now === undefined ? {} : { now: deps.now }),
        log: this.#log,
      });
  }

  get registry(): SandboxInstanceRegistry {
    return this.#registry;
  }

  /** 能力探测（与 PR1 同一份实现；farm 只是把它转给门面/设置页） */
  async probe(): Promise<MicrosandboxProbe> {
    if (this.#deps.probe !== undefined) return await this.#deps.probe();
    return await probeMicrosandbox({ paths: this.#paths, runner: this.#runner });
  }

  /** 读盘 + 对账一次。幂等；应用启动时调一次，列表/ensure 之前必须有它。 */
  async init(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    const report = await this.#registry.load();
    if (report.corrupt !== null) {
      this.#log(`Registry 损坏，已备份到 ${report.corrupt.backupPath}；本轮从空表开始`);
    }
    await this.reconcile({ first: true });
  }

  // ── 读 ──────────────────────────────────────────────────────

  async listInstances(): Promise<SandboxInstanceListResult> {
    await this.init();
    // 每次读列表都对照一次 msb：孤儿是「现在」的事实，不能只在启动那一刻算一次。
    // 代价是一条 `msb list`（毫秒级）；不这么做，界面上「刷新」也看不到新出现的孤儿。
    await this.reconcile();
    return {
      instances: this.#rows(),
      admission: this.#admission(),
      reconciledAt: this.#reconciledAt,
    };
  }

  /** 默认键那台实例的 provider（门面用它转发工具命令）；没有 = null */
  defaultProvider(): FarmProvider | null {
    const record = this.#registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY);
    if (record === null) return null;
    return this.#entries.get(record.instanceId)?.provider ?? null;
  }

  /**
   * 按会话取实例的车道 provider（PR3 的工具路由）。
   *
   * 顺序：已经在跑就直接给；否则 `ensure(sessionId)`（幂等：已有记录则复用 / 在 msb 里
   * 找回来，没有才创建）再取。为什么先看「在跑」：`ensure` 对一个已经在跑的实例也会 patch
   * 一次 lastActive（一次原子写盘），而 sandbox_* 的每个 DOM 动作都会走这里——每下点一次
   * 页面写一次盘是白花。
   *
   * 返回 null 的情况只有「假件没有车道面」（单测），生产不会出现：真工厂造的都是
   * `MicrosandboxSandboxProvider`。
   */
  async providerForSession(sessionId: string): Promise<FarmSessionProvider> {
    const key = sessionId.trim();
    if (key === "" || key.length > 200) return sessionFailure("session-invalid", { sessionId });
    await this.init();
    const existing = this.#registry.findBySession(key);
    if (existing !== null) {
      const entry = this.#entries.get(existing.instanceId);
      if (entry?.sandbox != null && entry.provider.status().state === "running") {
        return { ok: true, provider: entry.sandbox, instanceId: existing.instanceId };
      }
    }
    const result = await this.ensure(key);
    if (!result.ok) return { ok: false, code: result.code, facts: result.facts };
    const record = this.#registry.get(result.row.instanceId);
    const sandbox = record === null ? null : (this.#entries.get(record.instanceId)?.sandbox ?? null);
    if (record === null || sandbox === null) return sessionFailure("not-found", { instanceId: result.row.instanceId });
    return { ok: true, provider: sandbox, instanceId: record.instanceId };
  }

  // ── SandboxProvider：门面只操作默认键那一台 ───────────────────

  async start(): Promise<ComputerUseStartResult> {
    const result = await this.ensure(MICROSANDBOX_DEFAULT_SESSION_KEY);
    if (!result.ok) return { ok: false, error: cuTexts().msbFarmFailure(result.code, result.facts) };
    return { ok: true };
  }

  async stop(): Promise<ComputerUseStopResult> {
    await this.init();
    // 先把「msb 里现在有哪些」对一遍：崩溃重启后没有内存态，只能靠这一步认出仍在跑的
    // 受管实例（对账会把它标 orphan，下面按记录逐台 stop 就能 attach 上）。
    await this.reconcile();
    /**
     * PR4-1：设置页的「关闭」是**整组**的关闭——用户点它时要的是「microsandbox 不要再占资源」，
     * 而不是只停设置页那台 default。逐台调用 `stopInstance`（幂等，保留磁盘与 Registry 记录）；
     * 一台失败不拦后面的，最后如实报第一个失败。
     *
     * 崩溃重启后 `#entries` 为空、记录被对账标 orphan 时同样停得掉：`stopInstance` 会先按
     * `msb list` attach 上那台（不重建、不克隆）再 stop。
     *
     * 孤儿（`msb list` 里有、Registry 里没有）**不停**：那是「还没确认属于我们」的实例，
     * PR2 的纪律是不替用户动它；它要停可以在实例列表里单独点（停/销毁都按名字落）。
     */
    let firstFailure: { code: SandboxInstanceErrorCode; facts: Record<string, string> } | null = null;
    for (const record of this.#registry.list()) {
      if (record.state === "missing") continue;
      const result = await this.stopInstance(record.instanceId);
      if (!result.ok && result.code !== "not-found" && firstFailure === null) {
        firstFailure = { code: result.code, facts: result.facts };
      }
    }
    // 「实例已经不在」对 stop 而言目标状态已满足：不把一条 not-found 甩给设置页的关闭按钮。
    if (firstFailure !== null) return { ok: false, error: cuTexts().msbFarmFailure(firstFailure.code, firstFailure.facts) };
    return { ok: true };
  }

  /** 门面没有「销毁默认实例」的按钮（销毁在设置页的实例列表里），这里保留语义。 */
  async destroy(): Promise<ComputerUseStopResult> {
    const record = this.#registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY);
    if (record === null) return { ok: true };
    const result = await this.destroyInstance(record.instanceId);
    if (!result.ok && result.code !== "not-found") {
      return { ok: false, error: cuTexts().msbFarmFailure(result.code, result.facts) };
    }
    return { ok: true };
  }

  /**
   * 主状态 = **任意一台**实例的状态（PR4-1）。
   *
   * 以前只看 default 那台：别的会话自己的微 VM 在跑，设置页却显示「未启动」，用户点「关闭」
   * 也会以为已经全停了。现在按 running > starting > stopping > error 取一条最「响」的事实；
   * 都没有才是 off。内存态优先（带真实 startedAt / bridgeVersion），没有内存态时用对账记录
   * （应用重启后仍在跑的实例，Registry 里标 orphan）。
   */
  status(): SandboxStatus {
    const live = [...this.#entries.values()].map((entry) => entry.provider.status());
    for (const state of ["running", "starting", "stopping", "error"] as const) {
      const hit = live.find((status) => status.state === state);
      if (hit !== undefined) return hit;
    }
    // 没有内存态可问的那几行（应用重启后留下的记录 / 孤儿）：行状态是上一次对账的结论。
    // 有内存态的行不能用行状态——记录可能还停在 running，provider 已经 off。
    const rows = this.#rows().filter((row) => !this.#entries.has(row.instanceId));
    // 受管的 orphan（崩溃重启后对账的结论）与未受管的孤儿都看 `msb list` 的 Running 事实。
    const runningRow = rows.find(
      (row) => row.state === "running" || (row.state === "orphan" && this.#runningNames.has(row.msbName)),
    );
    if (runningRow !== undefined) {
      const startedAt = Date.parse(runningRow.lastActive);
      return {
        state: "running",
        startedAt: Number.isFinite(startedAt) ? startedAt : this.#now().getTime(),
        bridgeVersion: "",
        backend: "microsandbox",
      };
    }
    const startingRow = rows.find((row) => row.state === "starting");
    if (startingRow !== undefined) {
      const startedAt = Date.parse(startingRow.lastActive);
      return {
        state: "starting",
        startedAt: Number.isFinite(startedAt) ? startedAt : this.#now().getTime(),
        backend: "microsandbox",
      };
    }
    const stoppingRow = rows.find((row) => row.state === "stopping");
    if (stoppingRow !== undefined) return { state: "stopping" };
    const errorRow = rows.find((row) => row.state === "error");
    if (errorRow !== undefined) {
      return { state: "error", message: errorRow.error ?? "", backend: "microsandbox" };
    }
    return { state: "off" };
  }

  desktopKey(sessionId: string): string {
    // PR3：工具按会话路由到各自那台实例，所以桌面粒度是**每会话一个**（见
    // MICROSANDBOX_CAPABILITIES.desktopScope）。不再用全局独占键——那会让两个各用自己
    // 微 VM 的会话在一把锁上互相排队。
    return this.capabilities.desktopScope === "shared" ? COMPUTER_USE_DESKTOP_KEY : sessionDesktopKey(sessionId);
  }

  /**
   * 设置页那颗「打开 Viewer」：default 那台在跑就用它；default 缺席或没在跑时回退到
   * **一台在跑的受管实例**（PR4-1）——用户手上往往只有别的会话那台在跑，此时按钮不该回
   * 「没有在运行」。
   *
   * 崩溃重启后回退的那台在 Registry 里是 orphan、本进程没有内存态：先 `ensure(sessionId)`
   * 把它 attach 回来（现查的 msb 确认它在跑，走 adopt 分支，不重建、不重跑桌面），再开 Viewer。
   * msb 里有、Registry 里没有的孤儿**不冒名打开**：它不属于任何会话，用户先 adopt 才能看。
   */
  async openViewer(): Promise<ComputerUseViewerResult> {
    await this.init();
    const preferred = this.#registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY);
    if (preferred !== null) {
      const entry = this.#entries.get(preferred.instanceId);
      if (entry !== undefined && entry.provider.status().state === "running") {
        return await entry.provider.openViewer();
      }
    }
    const live = this.#firstRunningInstanceId();
    if (live !== null) return await this.viewer(live);
    // 没有内存态可问：现查一次 msb，只回退到**此刻真在跑**的受管记录。
    // 不用上次对账的缓存——那可能是旧的（VM 已被外部停掉），会在一个点击里白白重建一台。
    const unattached = this.#registry.list().filter((record) => !this.#entries.has(record.instanceId));
    if (unattached.length === 0) return { ok: false, error: cuTexts().msbViewerNotRunning };
    const list = await this.#msbList();
    if (list === null) return { ok: false, error: cuTexts().msbViewerNotRunning };
    const runningNames = new Set(
      list.filter((item) => item.status.toLowerCase() === "running").map((item) => item.name),
    );
    const orphan = unattached.find(
      (record) => (record.state === "running" || record.state === "orphan") && runningNames.has(record.msbName),
    );
    if (orphan === undefined) return { ok: false, error: cuTexts().msbViewerNotRunning };
    const attached = await this.ensure(orphan.sessionId);
    if (!attached.ok) return { ok: false, error: cuTexts().msbFarmFailure(attached.code, attached.facts) };
    return await this.viewer(orphan.instanceId);
  }

  /**
   * 设置页那颗「看一眼」（PR4-1 的 screenshot 版）——**它看的是「现在有哪块桌面」，
   * 不是「default 那台」。
   *
   * 原来只取 default 那台的 provider，于是只有 manual 实例（或其它会话那台）在跑时点它
   * 会回「隔离桌面没有在运行」，明明有一块桌面就在眼前（2026-12-15 打包版验收）。回退规则
   * 与 openViewer 同一口径，但**不现查 msb**（截图是毫秒级交互，不该为一次看一眼多起一条命令）：
   *   1. default 那台在跑 → 就是它（用户点启动时建的那台）；
   *   2. 否则取一台**此刻 running** 的受管实例；多台时按 (createdAt, instanceId) 稳定排序取第一台，
   *      不依赖 Map / Registry 的迭代顺序——同一状态两次点击要看到同一块桌面；
   *   3. 一台都不在跑 → 回原来的「隔离桌面没有在运行」。
   * default 有 provider 但已停时不能直接交给它：它自己会回一句“没在运行”，而别的桌面还在。
   */
  async screenshot(maxWidth?: number): Promise<ComputerUseScreenshotResult> {
    const provider = this.#screenshotTarget();
    if (provider === null) return { ok: false, error: sandboxNotRunningText() };
    return await provider.screenshot(maxWidth);
  }

  async windowShot(_options: { hwnd?: number; title?: string; maxWidth?: number }): Promise<ComputerUseWindowShotResult> {
    return { ok: false, error: cuTexts().msbRefuseWindowShot };
  }

  async listWindows(timeoutMs?: number): Promise<ComputerUseWindowListResult> {
    const provider = this.#defaultSandboxProvider();
    if (provider === null) return { ok: false, error: sandboxNotRunningText() };
    return await provider.listWindows(timeoutMs);
  }

  async uiaList(_options: {
    hwnd?: number;
    title?: string;
    maxItems?: number;
    since?: number;
  }): Promise<ComputerUseUiaListResult> {
    return { ok: false, error: cuTexts().msbRefuseUia };
  }

  async uiaAct(_options: {
    hwnd?: number;
    title?: string;
    ref?: string;
    name?: string;
    perform: ComputerUseUiaAction;
    value?: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaActResult> {
    return { ok: false, error: cuTexts().msbRefuseUia };
  }

  async guestCommand(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestCommandReply> {
    const provider = this.#defaultSandboxProvider();
    if (provider === null) return { ok: false, error: sandboxNotRunningText() };
    return await provider.guestCommand(command, fields);
  }

  async guestCommandReply(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<GuestCommandReply> {
    const provider = this.#defaultSandboxProvider();
    if (provider === null) return { ok: false, error: sandboxNotRunningText() };
    return await provider.guestCommandReply(command, fields);
  }

  async guestShot(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestShotReply> {
    const provider = this.#defaultSandboxProvider();
    if (provider === null) return { ok: false, error: sandboxNotRunningText() };
    return await provider.guestShot(command, fields);
  }

  // ── 分配 / 生命周期 ────────────────────────────────────────

  /** sessionId → 一台可用的实例（幂等）。 */
  async ensure(sessionId: string): Promise<SandboxInstanceOpResult> {
    const key = sessionId.trim();
    if (key === "" || key.length > 200) return failure("session-invalid", { sessionId });
    await this.init();
    const result = await this.#withLock(`session:${key}`, async () => await this.#ensureLocked(key));
    return result;
  }

  async stopInstance(instanceId: string): Promise<SandboxInstanceOpResult> {
    const startedAt = this.#now().getTime();
    await this.init();
    const orphan = this.#orphanName(instanceId);
    if (orphan !== null) {
      const reply = await this.#runner.run(["stop", "--force", orphan], { timeoutMs: 90_000 });
      if (!reply.ok) {
        this.#diagnose("stop", "failed", {
          instanceId,
          msbName: orphan,
          durationMs: this.#elapsed(startedAt),
          code: "stop-failed",
        });
        return failure("stop-failed", { msbName: orphan, reason: tail(reply) });
      }
      this.#diagnose("stop", "ok", { instanceId, msbName: orphan, durationMs: this.#elapsed(startedAt) });
      return { ok: true, row: this.#orphanRow(orphan) };
    }
    const record = this.#registry.get(instanceId);
    if (record === null) return failure("not-found", { instanceId });
    const entry = await this.#entryFor(record);
    if (entry === null) {
      await this.#patchRecord(instanceId, { state: "missing" });
      return failure("not-found", { instanceId, msbName: record.msbName });
    }
    const stopped = await entry.provider.stop();
    if (!stopped.ok) {
      await this.#patchRecord(instanceId, { state: "error" });
      this.#diagnose("stop", "failed", {
        instanceId,
        sessionId: record.sessionId,
        msbName: record.msbName,
        durationMs: this.#elapsed(startedAt),
        code: "stop-failed",
      });
      return failure("stop-failed", { instanceId, reason: stopped.error });
    }
    await this.#patchRecord(instanceId, { state: "stopped", touch: true });
    this.#diagnose("stop", "ok", {
      instanceId,
      sessionId: record.sessionId,
      msbName: record.msbName,
      durationMs: this.#elapsed(startedAt),
    });
    const row = this.#rowOf(instanceId);
    if (row === null) return failure("not-found", { instanceId });
    return { ok: true, row };
  }

  /** 重置：销毁旧实例（含磁盘）→ 同一 sessionId/instanceId、新端口从模板重建。 */
  async resetInstance(instanceId: string): Promise<SandboxInstanceOpResult> {
    const startedAt = this.#now().getTime();
    await this.init();
    const record = this.#registry.get(instanceId);
    if (record === null) return failure("not-found", { instanceId });
    const trace = { instanceId, sessionId: record.sessionId, msbName: record.msbName };
    const entry = this.#entries.get(instanceId) ?? null;
    if (entry !== null) {
      // 旧实例连同内存态一起销毁（provider 自己按实例名停/删，并关掉 Viewer 代理）。
      const destroyed = await entry.provider.destroy();
      this.#entries.delete(instanceId);
      if (!destroyed.ok) {
        this.#diagnose("reset", "failed", { ...trace, durationMs: this.#elapsed(startedAt), code: "reset-failed" });
        return failure("reset-failed", { instanceId, stage: "destroy", reason: destroyed.error });
      }
    }
    // 兜底再按名字删一次（重启后没有内存态、或上一轮 destroy 半途失败）：remove 是幂等的。
    const removed = await this.#removeInstance(record.msbName);
    if (!removed.ok) {
      this.#diagnose("reset", "failed", { ...trace, durationMs: this.#elapsed(startedAt), code: "reset-failed" });
      return failure("reset-failed", { instanceId, stage: "remove", reason: removed.detail });
    }
    const ports = await this.#allocatePorts();
    if (ports === null) {
      this.#diagnose("reset", "failed", { ...trace, durationMs: this.#elapsed(startedAt), code: "reset-failed" });
      return failure("reset-failed", { stage: "ports", reason: "no-free-port" });
    }
    await this.#patchRecord(instanceId, { ...ports, state: "creating", touch: true });
    const result = await this.#startRecord(instanceId, "reset-failed");
    this.#diagnose("reset", result.ok ? "ok" : "failed", {
      ...trace,
      durationMs: this.#elapsed(startedAt),
      ...(result.ok ? {} : { code: result.code }),
    });
    return result;
  }

  async destroyInstance(instanceId: string): Promise<SandboxInstanceOpResult> {
    const startedAt = this.#now().getTime();
    await this.init();
    const orphan = this.#orphanName(instanceId);
    if (orphan !== null) {
      const row = this.#orphanRow(orphan);
      const removed = await this.#removeInstance(orphan);
      if (!removed.ok) {
        this.#diagnose("destroy", "failed", {
          instanceId,
          msbName: orphan,
          durationMs: this.#elapsed(startedAt),
          code: "destroy-failed",
        });
        return failure("destroy-failed", { msbName: orphan, reason: removed.detail });
      }
      this.#orphans = this.#orphans.filter((name) => name !== orphan);
      this.#runningNames.delete(orphan);
      this.#diagnose("destroy", "ok", { instanceId, msbName: orphan, durationMs: this.#elapsed(startedAt) });
      return { ok: true, row };
    }
    const record = this.#registry.get(instanceId);
    if (record === null) return failure("not-found", { instanceId });
    const trace = { instanceId, sessionId: record.sessionId, msbName: record.msbName };
    const row = this.#rowOf(instanceId) ?? this.#rowFromRecord(record);
    const entry = this.#entries.get(instanceId) ?? null;
    if (entry !== null) {
      const destroyed = await entry.provider.destroy();
      this.#entries.delete(instanceId);
      if (!destroyed.ok) {
        this.#diagnose("destroy", "failed", { ...trace, durationMs: this.#elapsed(startedAt), code: "destroy-failed" });
        return failure("destroy-failed", { instanceId, reason: destroyed.error });
      }
    }
    // 没有内存态（重启后 / 上一轮失败）也要按名字删一次：remove 是幂等的，名字不在就跳过。
    const removed = await this.#removeInstance(record.msbName);
    if (!removed.ok) {
      this.#diagnose("destroy", "failed", { ...trace, durationMs: this.#elapsed(startedAt), code: "destroy-failed" });
      return failure("destroy-failed", { instanceId, reason: removed.detail });
    }
    await this.#registry.remove(instanceId);
    this.#diagnose("destroy", "ok", { ...trace, durationMs: this.#elapsed(startedAt) });
    return { ok: true, row: { ...row, state: "missing" } };
  }

  async adopt(msbName: string): Promise<SandboxInstanceOpResult> {
    const startedAt = this.#now().getTime();
    await this.init();
    const name = msbName.trim();
    if (name === "") return failure("adopt-failed", { reason: "empty-name" });
    const managed = this.#registry.findByMsbName(name);
    if (managed !== null) {
      // 重启后的受管 orphan 行在 UI 上给的就是「接管」：记录已经在 Registry 里，
      // 不能再回 already-managed 把用户堵死——对已管理的 name 幂等接管（不新建记录、不重复克隆）。
      const result = await this.#withLock(`instance:${managed.instanceId}`, async () => await this.#adoptManaged(managed));
      this.#diagnose("adopt", result.ok ? "ok" : "failed", {
        instanceId: managed.instanceId,
        sessionId: managed.sessionId,
        msbName: name,
        durationMs: this.#elapsed(startedAt),
        ...(result.ok ? {} : { code: result.code }),
      });
      return result;
    }
    const inspection = await this.#inspect(name);
    if (inspection === null) {
      this.#diagnose("adopt", "failed", { msbName: name, durationMs: this.#elapsed(startedAt), code: "adopt-failed" });
      return failure("adopt-failed", { msbName: name, reason: "inspect-failed" });
    }
    const ports =
      inspection.bridgePort !== null && inspection.viewerPort !== null
        ? { hostPort: inspection.bridgePort, viewerPort: inspection.viewerPort }
        : await this.#allocatePorts();
    if (ports === null) {
      this.#diagnose("adopt", "failed", { msbName: name, durationMs: this.#elapsed(startedAt), code: "adopt-failed" });
      return failure("adopt-failed", { msbName: name, reason: "no-free-port" });
    }
    const now = this.#now().toISOString();
    const record: SandboxRegistryRecord = {
      instanceId: this.#newInstanceId(),
      sessionId: `adopted:${name}`,
      msbName: name,
      hostPort: ports.hostPort,
      viewerPort: ports.viewerPort,
      state: "stopped",
      createdAt: now,
      lastActive: now,
      templateId: this.#templateId(),
    };
    await this.#registry.upsert(record);
    this.#orphans = this.#orphans.filter((item) => item !== name);
    this.#runningNames.delete(name);
    // 接管：如果它还在跑，start() 先试着重连（不重跑 start-desktop）。
    const result = await this.#startRecord(record.instanceId, "adopt-failed", {
      running: (inspection.status ?? "").toLowerCase() === "running",
    });
    this.#diagnose("adopt", result.ok ? "ok" : "failed", {
      instanceId: record.instanceId,
      sessionId: record.sessionId,
      msbName: name,
      durationMs: this.#elapsed(startedAt),
      ...(result.ok ? {} : { code: result.code }),
    });
    return result;
  }

  async viewer(instanceId: string): Promise<ComputerUseViewerResult> {
    await this.init();
    const record = this.#registry.get(instanceId);
    if (record === null) return { ok: false, error: cuTexts().msbViewerNotRunning };
    const entry = this.#entries.get(instanceId) ?? null;
    if (entry === null || entry.provider.status().state !== "running") {
      return { ok: false, error: cuTexts().msbViewerNotRunning };
    }
    return await entry.provider.openViewer();
  }

  /**
   * 与 `msb list` 对账（PR2-5）。启动时调一次；列表/操作后也可以再调。
   *
   * 只改**记录的状态**，不删任何东西：有内存态时尊重 provider 的状态机；没有内存态
   * （应用重启）时，msb 里在跑的标 orphan（等 adopt 或下一次 ensure 自动接管），
   * 不在的标 missing。msb 自己的调用失败时什么都不改——不拿「读不到」当「没有」。
   *
   * `first` = 这是本进程的首次对账（`init()`）：此时「没有内存态 + msb 里也没有」的
   * `creating/starting/stopping` 记录一定是上一个进程崩在中间留下的幽灵，标 missing；
   * 运行期对账（`first` 为假）才把它们当 in-flight 占位跳过。
   */
  async reconcile(options: { first?: boolean } = {}): Promise<void> {
    await this.init();
    const list = await this.#msbList();
    if (list === null) {
      this.#log("`msb list` 失败：本轮不对账（不把读不到当成没有）");
      return;
    }
    const first = options.first === true && this.#firstReconcile;
    const live = new Map(list.map((item) => [item.name, item]));
    let changed = false;
    for (const record of this.#registry.list()) {
      if (this.#entries.has(record.instanceId)) continue;
      const info = live.get(record.msbName);
      if (info === undefined) {
        // 状态未落地的记录分两种，必须靠「本进程有没有 entry」区分：
        //   - 运行期对账：本进程刚写下、provider 还没登记完的占位（有一小段 await），跳过；
        //   - 首次对账：上一个进程崩在中间留下的幽灵，永远等不到人推进，收敛成 missing。
        const pending = record.state === "creating" || record.state === "starting" || record.state === "stopping";
        if (pending && !first) continue;
        if (record.state !== "missing") {
          await this.#patchRecord(record.instanceId, { state: "missing" });
          changed = true;
          if (pending) {
            this.#log(`${record.msbName} 停在 ${record.state} 且 msb 里没有它：这是上一个进程留下的记录，标 missing`);
          }
        }
        continue;
      }
      const next: SandboxInstanceState =
        info.status.toLowerCase() === "running" ? "orphan" : "stopped";
      if (record.state !== next) {
        await this.#patchRecord(record.instanceId, { state: next });
        changed = true;
      }
    }
    const managed = new Set(this.#registry.list().map((record) => record.msbName));
    const nextOrphans = list.map((item) => item.name).filter((name) => !managed.has(name));
    // 新出现的孤儿记一条诊断（每次 reconcile 都记会把日志冲满；只在集合变化时记）。
    const previous = new Set(this.#orphans);
    for (const name of nextOrphans) {
      if (previous.has(name)) continue;
      this.#diagnose("orphan", "observed", { instanceId: `${ORPHAN_PREFIX}${name}`, msbName: name });
    }
    this.#orphans = nextOrphans;
    // 「现在是否在跑」也逐轮刷新（受管 + 孤儿）：崩溃重启后受管记录被标 orphan，
    // 主状态必须据此报 running，否则一台仍占内存的实例会被显示成「未启动」（PR4-1）。
    this.#runningNames = new Set(
      list.filter((item) => item.status.toLowerCase() === "running").map((item) => item.name),
    );
    this.#reconciledAt = this.#now().getTime();
    // 首次对账跑完：之后的对账一律按「运行期」口径（in-flight 占位不能判死）。
    if (this.#firstReconcile) this.#firstReconcile = false;
    // 对账改的是记录、不是 provider 的状态机，所以这条路径上原来一条推送也没有：
    // 应用重启后主徽标要等下一次 5s 轮询才翻成「运行中」（首期验收 F4）。这里补一次
    // ——无论是「记录被改了」还是「在跑的名字变了」，聚合状态都可能变。
    if (changed || first) this.#notifyAggregate();
  }

  /** 应用退出：停掉本进程起过的实例（保留磁盘），不删任何记录。 */
  async dispose(): Promise<void> {
    for (const entry of this.#entries.values()) {
      await Promise.resolve(entry.provider.dispose()).catch(() => undefined);
    }
    // 退出前把诊断队列排空：否则最后一条 create/error 可能还在内存里。
    await this.#diagnostics.flush();
  }

  // ── internals ───────────────────────────────────────────────

  #defaultSandboxProvider(): SandboxProvider | null {
    const record = this.#registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY);
    if (record === null) return null;
    return this.#entries.get(record.instanceId)?.sandbox ?? null;
  }

  /**
   * 「看一眼」要拍哪一台：default 在跑就它，否则一台在跑的受管实例（稳定排序）。
   * 排序键用记录里的 createdAt + instanceId：两者都由 Registry 落盘，跨进程重启后也不变；
   * 不用 Map 的插入顺序（那只是本进程 attach 的先后，换个入口就变）。
   */
  #screenshotTarget(): SandboxProvider | null {
    const running = (entry: InstanceEntry): boolean =>
      entry.sandbox !== null && entry.provider.status().state === "running";
    const preferred = this.#registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY);
    if (preferred !== null) {
      const entry = this.#entries.get(preferred.instanceId);
      if (entry !== undefined && running(entry)) return entry.sandbox;
    }
    const candidates = [...this.#entries.values()].filter(running);
    candidates.sort((left, right) => {
      const byCreated = left.record.createdAt.localeCompare(right.record.createdAt);
      return byCreated !== 0 ? byCreated : left.record.instanceId.localeCompare(right.record.instanceId);
    });
    return candidates[0]?.sandbox ?? null;
  }

  /** 本进程已 attach、且状态为 running 的第一台实例（Viewer 的回退目标） */
  #firstRunningInstanceId(): string | null {
    for (const [instanceId, entry] of this.#entries) {
      if (entry.provider.status().state === "running") return instanceId;
    }
    return null;
  }

  /** 记一条生命周期诊断（字段白名单在 microsandbox-diagnostics.ts；这里只传事实） */
  #diagnose(
    action: MicrosandboxDiagnosticAction,
    result: MicrosandboxDiagnosticResult,
    fields: { instanceId?: string; sessionId?: string; msbName?: string; durationMs?: number; code?: string },
  ): void {
    const event: Parameters<MicrosandboxDiagnostics["record"]>[0] = {
      timestamp: this.#now().toISOString(),
      action,
      result,
      ...fields,
    };
    this.#diagnostics.record(event);
  }

  #elapsed(since: number): number {
    return Math.max(0, this.#now().getTime() - since);
  }

  async #ensureLocked(sessionId: string): Promise<SandboxInstanceOpResult> {
    const startedAt = this.#now().getTime();
    const existing = this.#registry.findBySession(sessionId);
    if (existing !== null) {
      const result = await this.#reuseOrRebuild(existing);
      this.#diagnose("start", result.ok ? "ok" : "failed", {
        instanceId: existing.instanceId,
        sessionId,
        msbName: existing.msbName,
        durationMs: this.#elapsed(startedAt),
        ...(result.ok ? {} : { code: result.code }),
      });
      return result;
    }

    /**
     * 新会话：准入判定、端口分配、写 creating 占位放进**一把全局锁**（PR2-4）。
     * 只锁这一段（毫秒级）：克隆 / 启动在锁外，别让一台实例的慢启动卡住别人的准入。
     * 占位本身计入上限（`#admission` 只看 state !== missing），所以并发的第二台会看到它，
     * 回 instance-limit 而不是又建一台。
     */
    const reserved = await this.#withLock(ADMISSION_LOCK, async () => {
      // 同一会话的锁已在外面拿着；再看一次是防别的入口刚给它建了记录。
      const raced = this.#registry.findBySession(sessionId);
      if (raced !== null) return { kind: "existing" as const, record: raced };
      const admission = this.#admission();
      if (!admission.ok) return { kind: "refused" as const, admission };
      const ports = await this.#allocatePorts();
      if (ports === null) return { kind: "no-port" as const };
      const now = this.#now().toISOString();
      const record: SandboxRegistryRecord = {
        instanceId: this.#newInstanceId(),
        sessionId,
        msbName: await this.#allocateName(),
        hostPort: ports.hostPort,
        viewerPort: ports.viewerPort,
        state: "creating",
        createdAt: now,
        lastActive: now,
        templateId: this.#templateId(),
      };
      // 先落盘再创建：崩在创建中间时，下一次启动至少有名字/端口可对账。
      await this.#registry.upsert(record);
      return { kind: "created" as const, record };
    });

    if (reserved.kind === "refused") {
      this.#diagnose("create", "failed", {
        sessionId,
        durationMs: this.#elapsed(startedAt),
        code: reserved.admission.code,
      });
      return failure(reserved.admission.code, admissionFacts(reserved.admission));
    }
    if (reserved.kind === "no-port") {
      this.#diagnose("create", "failed", { sessionId, durationMs: this.#elapsed(startedAt), code: "start-failed" });
      return failure("start-failed", { reason: "no-free-port" });
    }
    if (reserved.kind === "existing") return await this.#reuseOrRebuild(reserved.record);

    const result = await this.#startRecord(reserved.record.instanceId, "start-failed");
    this.#diagnose("create", result.ok ? "ok" : "failed", {
      instanceId: reserved.record.instanceId,
      sessionId,
      msbName: reserved.record.msbName,
      durationMs: this.#elapsed(startedAt),
      ...(result.ok ? {} : { code: result.code }),
    });
    if (!result.ok) {
      // 新分配的占位启动失败就释放，别让它一直占着上限（PR2-4「失败后释放」）。
      // 既有会话不走这里：它的失败留 error，下一次 ensure 复用同一条记录重试。
      this.#entries.delete(reserved.record.instanceId);
      await this.#registry.remove(reserved.record.instanceId);
    }
    return result;
  }

  /** 已有会话：有 provider 就启动它；msb 里没了就按原 identity 重建（记录不增）。 */
  async #reuseOrRebuild(existing: SandboxRegistryRecord): Promise<SandboxInstanceOpResult> {
    const entry = await this.#entryFor(existing);
    if (entry !== null) return await this.#startEntry(entry, "start-failed");
    const ports = await this.#allocatePorts();
    if (ports === null) return failure("start-failed", { reason: "no-free-port" });
    await this.#patchRecord(existing.instanceId, { ...ports, state: "creating", touch: true });
    return await this.#startRecord(existing.instanceId, "start-failed");
  }

  /**
   * 已管理的 msb name 上点「接管」（PR2-5 / F2）：幂等接管——记录已经在 Registry 里，
   * 这里只 attach provider + start：不新建记录、不重复克隆，名字 / 端口 / instanceId 不变。
   * 重启后的受管 orphan 行（跑着）走这里恢复成 running；msb 里已经没有它时报 missing。
   */
  async #adoptManaged(record: SandboxRegistryRecord): Promise<SandboxInstanceOpResult> {
    const entry = await this.#entryFor(record);
    if (entry === null) {
      await this.#patchRecord(record.instanceId, { state: "missing" });
      return failure("adopt-failed", { msbName: record.msbName, reason: "instance-missing" });
    }
    this.#orphans = this.#orphans.filter((item) => item !== record.msbName);
    this.#runningNames.delete(record.msbName);
    return await this.#startEntry(entry, "adopt-failed");
  }

  async #startRecord(
    instanceId: string,
    failureCode: SandboxInstanceErrorCode,
    adopt?: { running: boolean },
  ): Promise<SandboxInstanceOpResult> {
    const record = this.#registry.get(instanceId);
    if (record === null) return failure("not-found", { instanceId });
    const provider = this.#providerFactory()({
      instanceId,
      ref: this.#refOf(record),
      onStatus: (status) => this.#onProviderStatus(instanceId, status),
    });
    if (adopt !== undefined) provider.adoptInstance?.(this.#refOf(record), { running: adopt.running });
    const entry: InstanceEntry = {
      record,
      provider,
      sandbox: provider.sandbox ?? (provider instanceof MicrosandboxSandboxProvider ? provider : null),
    };
    this.#entries.set(instanceId, entry);
    return await this.#startEntry(entry, failureCode);
  }

  async #startEntry(entry: InstanceEntry, failureCode: SandboxInstanceErrorCode): Promise<SandboxInstanceOpResult> {
    const instanceId = entry.record.instanceId;
    if (entry.provider.status().state === "running") {
      await this.#patchRecord(instanceId, { state: "running", touch: true });
      const row = this.#rowOf(instanceId);
      if (row === null) return failure("not-found", { instanceId });
      return { ok: true, row };
    }
    await this.#patchRecord(instanceId, { state: "starting", touch: true });
    const startAt = this.#now().getTime();
    const started = await entry.provider.start();
    if (!started.ok) {
      await this.#patchRecord(instanceId, { state: "error" });
      this.#diagnose("error", "failed", {
        instanceId,
        sessionId: entry.record.sessionId,
        msbName: entry.record.msbName,
        durationMs: this.#elapsed(startAt),
        code: failureCode,
      });
      const row = this.#rowOf(instanceId);
      if (row !== null) this.#deps.onStatus?.(row);
      return failure(failureCode, { instanceId, reason: started.error });
    }
    await this.#patchRecord(instanceId, { state: "running", touch: true });
    const row = this.#rowOf(instanceId);
    if (row === null) return failure("not-found", { instanceId });
    return { ok: true, row };
  }

  /** 拿一台记录对应的 provider：已有就复用；msb 里没有就返回 null（调用方决定重建） */
  async #entryFor(record: SandboxRegistryRecord): Promise<InstanceEntry | null> {
    const existing = this.#entries.get(record.instanceId);
    if (existing !== undefined) {
      existing.record = record;
      return existing;
    }
    const list = await this.#msbList();
    const info = list?.find((item) => item.name === record.msbName) ?? null;
    if (info === null) return null;
    const provider = this.#providerFactory()({
      instanceId: record.instanceId,
      ref: this.#refOf(record),
      onStatus: (status) => this.#onProviderStatus(record.instanceId, status),
    });
    provider.adoptInstance?.(this.#refOf(record), { running: info.status.toLowerCase() === "running" });
    const entry: InstanceEntry = {
      record,
      provider,
      sandbox: provider.sandbox ?? (provider instanceof MicrosandboxSandboxProvider ? provider : null),
    };
    this.#entries.set(record.instanceId, entry);
    return entry;
  }

  async #removeInstance(msbName: string): Promise<{ ok: true } | { ok: false; detail: string }> {
    const removed = await this.#runner.run(["remove", "--force", msbName], { timeoutMs: 90_000 });
    if (!removed.ok) {
      const detail = tail(removed);
      // 「本来就没有」不是失败：销毁/重置的目标状态已经满足。
      if (/not found|no such|unknown sandbox/i.test(detail)) return { ok: true };
      return { ok: false, detail };
    }
    // 删完再确认一次：`remove --force` 回 0 而实例还在的版本差异不能当成功。
    const list = await this.#msbList();
    if (list !== null && list.some((item) => item.name === msbName)) {
      return { ok: false, detail: `still listed after remove: ${msbName}` };
    }
    return { ok: true };
  }

  async #msbList(): Promise<MsbListEntry[] | null> {
    const reply = await this.#runner.run(["list", "--format", "json"], { timeoutMs: 20_000 });
    if (!reply.ok) return null;
    const parsed = parseMsbList(reply.stdout);
    if (!parsed.ok) {
      this.#log(`msb list 输出不认识：${parsed.detail}`);
      return null;
    }
    return parsed.entries;
  }

  async #inspect(name: string): Promise<MsbInspection | null> {
    const reply = await this.#runner.run(["inspect", name, "--format", "json"], { timeoutMs: 20_000 });
    if (!reply.ok) return null;
    const parsed = parseMsbInspection(reply.stdout);
    if (!parsed.ok) {
      this.#log(`msb inspect 输出不认识：${parsed.detail}`);
      return null;
    }
    return parsed.inspection;
  }

  #providerFactory(): FarmProviderFactory {
    if (this.#deps.providerFor !== undefined) return this.#deps.providerFor;
    return ({ ref, onStatus }) =>
      new MicrosandboxSandboxProvider({
        paths: this.#paths,
        runner: this.#runner,
        instance: ref,
        instanceName: () => ref.name,
        pickPort: async () => ref.bridgePort,
        onStatus,
      });
  }

  #onProviderStatus(instanceId: string, status: SandboxStatus): void {
    const mapped: SandboxInstanceState | null =
      status.state === "starting"
        ? "starting"
        : status.state === "running"
          ? "running"
          : status.state === "stopping"
            ? "stopping"
            : status.state === "error"
              ? "error"
              : null;
    if (mapped !== null) {
      // 推送路径不阻塞状态机；落盘失败只记日志（内存态仍正确）。
      void this.#patchRecord(instanceId, { state: mapped, touch: mapped === "running" }).catch(() => undefined);
    }
    if (mapped === "error") {
      // 不是由某次 start/stop 触发、而是 provider 自己掉进 error（桥崩 / 内核退）：单独记一条。
      const record = this.#registry.get(instanceId);
      this.#diagnose("error", "failed", {
        instanceId,
        ...(record === null ? {} : { sessionId: record.sessionId, msbName: record.msbName }),
        code: "provider-error",
      });
    }
    const row = this.#rowOf(instanceId);
    if (row !== null) {
      this.#lastPushed = aggregateKey(this.status());
      this.#deps.onStatus?.(row);
    }
  }

  /**
   * 聚合状态变了才推一次。**对账路径原来一条推送也没有**：它改的是 Registry 记录而不是
   * provider 的状态机，所以应用重启后的主徽标要等下一次 5s 轮询才翻成「运行中」（首期
   * 验收 F4）。这里补一次：无论是「记录被改了」还是「在跑的名字变了」，设置页都能立刻
   * 反映。`onStatus` 只要一行做形状，消费方（runtime）收到后自己读 `status()`。
   */
  #notifyAggregate(): void {
    const key = aggregateKey(this.status());
    if (key === this.#lastPushed) return;
    const rows = this.#rows();
    const row = rows[0];
    if (row === undefined) return;
    this.#lastPushed = key;
    this.#deps.onStatus?.(row);
  }

  #rows(): SandboxInstanceRow[] {
    const rows = this.#registry.list().map((record) => this.#rowFromRecord(record));
    for (const name of this.#orphans) rows.push(this.#orphanRow(name));
    return rows;
  }

  #rowOf(instanceId: string): SandboxInstanceRow | null {
    const record = this.#registry.get(instanceId);
    if (record === null) return null;
    return this.#rowFromRecord(record);
  }

  #rowFromRecord(record: SandboxRegistryRecord): SandboxInstanceRow {
    const entry = this.#entries.get(record.instanceId);
    const live = entry === undefined ? null : entry.provider.status();
    let state: SandboxInstanceState = record.state;
    if (live !== null) {
      if (live.state === "running") state = "running";
      else if (live.state === "starting") state = "starting";
      else if (live.state === "stopping") state = "stopping";
      else if (live.state === "error") state = "error";
    }
    return {
      instanceId: record.instanceId,
      sessionId: record.sessionId,
      msbName: record.msbName,
      hostPort: record.hostPort,
      viewerPort: record.viewerPort,
      state,
      createdAt: record.createdAt,
      lastActive: record.lastActive,
      templateId: record.templateId,
      error: live !== null && live.state === "error" ? live.message : null,
    };
  }

  #orphanRow(name: string): SandboxInstanceRow {
    const now = this.#now().toISOString();
    return {
      instanceId: `${ORPHAN_PREFIX}${name}`,
      sessionId: "",
      msbName: name,
      hostPort: 0,
      viewerPort: 0,
      state: "orphan",
      createdAt: now,
      lastActive: now,
      templateId: "",
      error: null,
    };
  }

  #orphanName(instanceId: string): string | null {
    return instanceId.startsWith(ORPHAN_PREFIX) ? instanceId.slice(ORPHAN_PREFIX.length) : null;
  }

  #admission(): SandboxAdmission {
    const records = this.#registry.list().filter((record) => record.state !== "missing");
    return sandboxAdmission({
      instances: records.length,
      ...(this.#deps.maxInstances === undefined ? {} : { maxInstances: this.#deps.maxInstances() }),
      ...(this.#deps.memory === undefined ? {} : { memory: this.#deps.memory() }),
    });
  }

  async #patchRecord(
    instanceId: string,
    patch: Partial<Omit<SandboxRegistryRecord, "instanceId">> & { touch?: boolean },
  ): Promise<void> {
    const updated = await this.#registry.patch(instanceId, patch);
    const entry = this.#entries.get(instanceId);
    if (entry !== undefined && updated !== null) entry.record = updated;
  }

  #refOf(record: SandboxRegistryRecord): MicrosandboxInstanceRef {
    return { name: record.msbName, bridgePort: record.hostPort, viewerPort: record.viewerPort };
  }

  #newInstanceId(): string {
    return `msb-${randomHex(12)}`;
  }

  async #allocateName(): Promise<string> {
    const taken = new Set([...this.#registry.list().map((record) => record.msbName), ...this.#orphans]);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const name = (this.#deps.instanceName ?? defaultInstanceName)();
      if (!taken.has(name)) return name;
    }
    return `${defaultInstanceName()}-${randomHex(4)}`;
  }

  async #allocatePorts(): Promise<{ hostPort: number; viewerPort: number } | null> {
    const pick = this.#deps.pickPort ?? listenForPort;
    const taken = new Set<number>();
    const hostPort = await skipTaken(pick, taken);
    if (hostPort === null) return null;
    let viewerPort = await skipTaken(pick, taken);
    while (viewerPort === hostPort) viewerPort = await skipTaken(pick, taken);
    if (viewerPort === null) return null;
    return { hostPort, viewerPort };
  }

  #templateId(): string {
    const read = readTemplateManifest(this.#paths.templateManifest);
    return read.ok ? read.manifest.template : "unknown";
  }

  /** 同名会话的并发请求串行化（异常不毒化后续） */
  async #withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const gate: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(key, gate);
    try {
      return await run;
    } finally {
      if (this.#locks.get(key) === gate) this.#locks.delete(key);
    }
  }
}

function defaultInstanceName(): string {
  return `orbita-${randomHex(8)}`;
}

function randomHex(bytes: number): string {
  const values = new Uint8Array(bytes);
  crypto.getRandomValues(values);
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
}

function failure(code: SandboxInstanceErrorCode, facts: Record<string, string>): SandboxInstanceOpResult {
  return { ok: false, code, facts };
}

/** 聚合状态的比较键（只拿会改徽标的字段：状态 + 起始时刻） */
function aggregateKey(status: SandboxStatus): string {
  return status.state === "running" || status.state === "starting"
    ? `${status.state}|${status.startedAt}`
    : status.state;
}

/** 会话路由失败（shape 与实例操作失败一致，但只用于 providerForSession） */
function sessionFailure(code: SandboxInstanceErrorCode, facts: Record<string, string>): FarmSessionProvider {
  return { ok: false, code, facts };
}

function admissionFacts(admission: Extract<SandboxAdmission, { ok: false }>): Record<string, string> {
  return {
    instances: String(admission.facts.instances),
    maxInstances: String(admission.facts.maxInstances),
    availableBytes: String(admission.facts.availableBytes),
    reserveBytes: String(admission.facts.reserveBytes),
    instanceBytes: String(admission.facts.instanceBytes),
  };
}

function tail(reply: FarmRunResult): string {
  return (reply.stderr || reply.stdout).trim().slice(-600);
}

async function skipTaken(pick: () => Promise<number>, taken: Set<number>): Promise<number | null> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await pick();
    if (!taken.has(port)) {
      taken.add(port);
      return port;
    }
  }
  return null;
}

/** 缺省端口选择：listen(0) 拿一个空闲端口（与 PR1 同一做法） */
function listenForPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}
