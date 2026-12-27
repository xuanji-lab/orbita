/**
 * 互联电脑上由 Orbita 自己的智能体跑的会话（发话人用自己的模型服务）的契约。
 *
 * 跑它的是「执行器」（runner）：本应用的回合引擎打成的单个可执行文件，按内容哈希命名放在那个账号的
 * `~/.orbita-shared/runner/` 下。每个应用只认自己带的那一份，所以新旧应用各用各的；新的那份传上去之后，
 * 没有回合在用、版本不高于它的旧份才删。
 *
 * 一条会话的引擎在开它时定下，之后不换：Claude Code 开的只接着用 Claude Code，用自己模型开的只接着用自己的模型。
 * 密钥随每一轮经 ssh 的标准输入交给那一轮的进程，只在它的内存里；助手从不把它写进文件、命令行或环境。
 */
import type { ProviderDto } from "./provider.ts";
import { isThinkingLevel, type ThinkingLevel } from "./thinking.ts";
import { parseRunnerSub, type RunnerSub } from "./linked-sub.ts";

/** 执行器的协议与构建版本。改了回合文件的布局或输入的形状就 +1 */
export const RUNNER_VERSION = 2;

export type RunnerOs = "linux" | "darwin";
export type RunnerArch = "x64" | "arm64";

export interface RunnerTarget {
  os: RunnerOs;
  arch: RunnerArch;
}

export const RUNNER_TARGETS: readonly RunnerTarget[] = [
  { os: "linux", arch: "x64" },
  { os: "linux", arch: "arm64" },
  { os: "darwin", arch: "arm64" },
  { os: "darwin", arch: "x64" },
];

/** `uname -s` / `uname -m` 的原话；Windows 与别的系统不支持（null） */
export function runnerTargetOfUname(system: string, machine: string): RunnerTarget | null {
  const os = system.trim().toLowerCase();
  const cpu = machine.trim().toLowerCase();
  const arch: RunnerArch | null =
    cpu === "x86_64" || cpu === "amd64" ? "x64" : cpu === "aarch64" || cpu === "arm64" ? "arm64" : null;
  if (arch === null) return null;
  if (os === "linux") return { os: "linux", arch };
  if (os === "darwin") return { os: "darwin", arch };
  return null;
}

export function runnerTargetKey(target: RunnerTarget): string {
  return `${target.os}-${target.arch}`;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const RUNNER_NAME_RE = /^orbita-runner-v([1-9][0-9]{0,5})-(linux|darwin)-(x64|arm64)-([0-9a-f]{16})$/;

/** 一份构建：sha256 是解压后可执行文件的，gzSha256 / gzBytes 是传输用的压缩包的 */
export interface RunnerBuild {
  version: number;
  target: RunnerTarget;
  sha256: string;
  bytes: number;
  gzSha256: string;
  gzBytes: number;
}

export function isRunnerBuild(value: unknown): value is RunnerBuild {
  if (typeof value !== "object" || value === null) return false;
  const target: unknown = Reflect.get(value, "target");
  const version: unknown = Reflect.get(value, "version");
  const counts = ["bytes", "gzBytes"].map((key) => Reflect.get(value, key));
  const shas = ["sha256", "gzSha256"].map((key) => Reflect.get(value, key));
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return false;
  if (typeof target !== "object" || target === null) return false;
  const os: unknown = Reflect.get(target, "os");
  const arch: unknown = Reflect.get(target, "arch");
  if ((os !== "linux" && os !== "darwin") || (arch !== "x64" && arch !== "arm64")) return false;
  return (
    counts.every((count) => typeof count === "number" && Number.isInteger(count) && count > 0) &&
    shas.every((sha) => typeof sha === "string" && SHA256_RE.test(sha))
  );
}

/** 互联电脑上的文件名：版本、平台与内容哈希都在名字里，同名即同内容 */
export function runnerFileName(build: Pick<RunnerBuild, "version" | "target" | "sha256">): string {
  return `orbita-runner-v${String(build.version)}-${build.target.os}-${build.target.arch}-${build.sha256.slice(0, 16)}`;
}

export interface ParsedRunnerName {
  version: number;
  target: RunnerTarget;
  shaPrefix: string;
}

export function parseRunnerFileName(name: string): ParsedRunnerName | null {
  const match = RUNNER_NAME_RE.exec(name);
  if (match === null) return null;
  const [, version, os, arch, shaPrefix] = match;
  if (version === undefined || os === undefined || arch === undefined || shaPrefix === undefined) return null;
  return { version: Number(version), target: { os: os as RunnerOs, arch: arch as RunnerArch }, shaPrefix };
}

/**
 * 装好我这一份之后删哪些：没有回合在用、版本不高于我的别的份。更新的应用传上来的更高版本留着——
 * 删了它，那个应用下一次发话又得重传。认不出的名字不碰。
 */
export function runnersToRemove(installed: readonly string[], mine: string, inUse: ReadonlySet<string>): string[] {
  const own = parseRunnerFileName(mine);
  if (own === null) return [];
  return installed.filter((name) => {
    if (name === mine || inUse.has(name)) return false;
    const parsed = parseRunnerFileName(name);
    return parsed !== null && parsed.version <= own.version;
  });
}

/** 一次传多少（压缩后的字节）。base64 之后约 5.6 MB 一次 ssh，远在助手 16 MiB 的上限以内 */
export const RUNNER_CHUNK_BYTES = 4 * 1024 * 1024;

/** 互联电脑上一条会话的引擎；摘要里缺 agent = Claude Code（老助手、老会话都是） */
export type RemoteEngineKind = "claude-code" | "orbita";

/**
 * 摘要里的 agent：只有名字与型号，从不带地址与密钥。名字是开它的人起的，队友看到的是同一份。
 * 新助手每一轮都改写成这一轮用的服务、型号与思考档；老助手只记第一轮的服务与型号，没有 thinkingLevel
 */
export interface RemoteAgentInfo {
  provider: { id: string; name: string; kind?: string };
  modelId: string;
  thinkingLevel?: ThinkingLevel;
}

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const MODEL_ID_RE = /^[^\s\x00-\x1f]{1,160}$/;

export function isAgentProviderId(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_ID_RE.test(value);
}

export function isAgentModelId(value: unknown): value is string {
  return typeof value === "string" && MODEL_ID_RE.test(value);
}

function cleanLabel(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/[\x00-\x1f]/g, " ").trim().slice(0, limit);
  return trimmed === "" ? null : trimmed;
}

/** 助手回的原样不可信：形状不对整个当没有（列表照常列，只是不标引擎） */
export function parseRemoteAgentInfo(raw: unknown): RemoteAgentInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const provider: unknown = Reflect.get(raw, "provider");
  const modelId: unknown = Reflect.get(raw, "modelId");
  if (typeof provider !== "object" || provider === null || !isAgentModelId(modelId)) return null;
  const id: unknown = Reflect.get(provider, "id");
  const name = cleanLabel(Reflect.get(provider, "name"), 80);
  const kind = cleanLabel(Reflect.get(provider, "kind"), 80);
  if (!isAgentProviderId(id) || name === null) return null;
  const thinkingLevel: unknown = Reflect.get(raw, "thinkingLevel");
  return { provider: { id, name, ...(kind === null ? {} : { kind }) }, modelId, ...(isThinkingLevel(thinkingLevel) ? { thinkingLevel } : {}) };
}

export function engineOf(summary: { agent?: RemoteAgentInfo } | null | undefined): RemoteEngineKind {
  return summary?.agent === undefined ? "claude-code" : "orbita";
}

/** 发话时选了我的模型（renderer → 主进程）；主进程按 id 装配密钥，renderer 从不经手 */
export interface RemoteAgentChoice {
  providerId: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

export function isRemoteAgentChoice(value: unknown): value is RemoteAgentChoice {
  if (typeof value !== "object" || value === null) return false;
  return (
    isAgentProviderId(Reflect.get(value, "providerId")) &&
    isAgentModelId(Reflect.get(value, "modelId")) &&
    isThinkingLevel(Reflect.get(value, "thinkingLevel"))
  );
}

/**
 * 一轮里模型能拿到的工具，全部不依赖桌面应用：文件（读、写、改）、shell、搜索，计划与目标的记录。
 * 浏览器、演示文稿与文档导出、终端面板、电脑使用、本机记忆、我这台设备上配的 MCP、子会话与交接都不给——
 * 它们要回本机主进程去答，那边没有主进程，模型调了只会挂住。
 */
export const LINKED_AGENT_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "update_plan", "update_goal"] as const;

/** 互联电脑上那个账号下认得的命令行智能体，按这个顺序讲 */
export const LINKED_AGENT_IDS = ["claude-code", "codex", "kimi", "antigravity"] as const;
export type LinkedAgentId = (typeof LINKED_AGENT_IDS)[number];

/** present / loggedIn 为 null = 应用不知道；path 缺席 = 不知道装在哪；loggedIn 只对 Claude Code 有 */
export interface LinkedAgentFact {
  id: LinkedAgentId;
  present: boolean | null;
  path?: string;
  loggedIn?: boolean | null;
}

export type LinkedPlaceOs = "linux" | "macos" | "windows" | "harmony" | "unknown";

/**
 * 在互联电脑上开一轮时，应用按那台电脑最近一次的探测告诉这一轮的智能体：它在哪台电脑、什么系统、以哪个账号，
 * 那个账号下有哪些命令行智能体。不为它另连一次
 */
export interface LinkedPlace {
  computer: string;
  os: LinkedPlaceOs;
  /** 地址里的登录名；地址没写是 null */
  account: string | null;
  home: string | null;
  agents: LinkedAgentFact[];
}

const LINKED_PLACE_OS: readonly LinkedPlaceOs[] = ["linux", "macos", "windows", "harmony", "unknown"];

function parseLinkedAgentFact(raw: unknown): LinkedAgentFact | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const present: unknown = Reflect.get(raw, "present");
  const path: unknown = Reflect.get(raw, "path");
  const loggedIn: unknown = Reflect.get(raw, "loggedIn");
  const known = LINKED_AGENT_IDS.find((each) => each === id);
  if (known === undefined || (present !== null && typeof present !== "boolean")) return null;
  return {
    id: known,
    present,
    ...(isAbsolutePosix(path) ? { path } : {}),
    ...(loggedIn === null || typeof loggedIn === "boolean" ? { loggedIn } : {}),
  };
}

/** 经助手转手、不可信：形状不对整个当没有（那一轮照样起，只是讲得少） */
export function parseLinkedPlace(raw: unknown): LinkedPlace | null {
  if (typeof raw !== "object" || raw === null) return null;
  const computer = cleanLabel(Reflect.get(raw, "computer"), 80);
  const os: unknown = Reflect.get(raw, "os");
  const account: unknown = Reflect.get(raw, "account");
  const home: unknown = Reflect.get(raw, "home");
  const agents: unknown = Reflect.get(raw, "agents");
  if (computer === null || !Array.isArray(agents)) return null;
  const facts: LinkedAgentFact[] = [];
  for (const entry of agents.slice(0, LINKED_AGENT_IDS.length * 2)) {
    const fact = parseLinkedAgentFact(entry);
    if (fact !== null && !facts.some((each) => each.id === fact.id)) facts.push(fact);
  }
  return {
    computer,
    os: LINKED_PLACE_OS.find((each) => each === os) ?? "unknown",
    account: cleanLabel(account, 80),
    home: isAbsolutePosix(home) ? home : null,
    agents: facts,
  };
}

/** 选模型菜单里一家服务商的样子（renderer 从 ProviderDto 摘出来的） */
export interface PickerProvider {
  id: string;
  scheme: "api_key" | "oauth" | "env" | "none";
  baseUrl: string;
  enabled: boolean;
  /** 配好了（有钥匙、声明了模型）：本机菜单的同一个口径 */
  usable: boolean;
}

/**
 * - claudeCode：出不出「Claude Code · 互联电脑」那一项；
 * - providerIds：出哪几家我的服务；
 * - withheld：因为在互联电脑上用不了而没列的（订阅登录 / 地址指着本机），有才说一句；
 * - lockedTo：这条会话已经定了引擎、而另一种本来能选，才说一句。
 */
export interface RemotePickerPlan {
  claudeCode: boolean;
  providerIds: string[];
  /** no-runner = 这个应用没带那台电脑的系统能用的执行器：我的服务一家都不列 */
  withheld: "subscription" | "local" | "both" | "no-runner" | null;
  lockedTo: RemoteEngineKind | null;
}

/** 本机菜单的同一个口径：开着、配好了钥匙（或不要钥匙）、声明了模型。选模型菜单与交接挑服务共用 */
export function pickerProviderOf(provider: ProviderDto): PickerProvider {
  return {
    id: provider.id,
    scheme: provider.auth.scheme,
    baseUrl: provider.endpoint.baseUrl,
    enabled: provider.disabled !== true,
    usable:
      provider.models.declared.length > 0 &&
      (provider.auth.scheme === "api_key"
        ? provider.auth.hasSecret
        : provider.auth.scheme === "oauth"
          ? provider.auth.loggedIn
          : provider.auth.scheme === "env"
            ? provider.auth.envKeys.length > 0
            : true),
  };
}

/** 地址的主机是本机回环：在互联电脑上它指的是互联电脑自己，不是我这台 */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || host === "::") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** 订阅登录与指着本机回环的服务在互联电脑上用不了，其余开着、配好了的都能 */
function splitPickerProviders(providers: readonly PickerProvider[]): { runnable: string[]; subscription: boolean; local: boolean } {
  let subscription = false;
  let local = false;
  const runnable: string[] = [];
  for (const provider of providers) {
    if (!provider.enabled || !provider.usable) continue;
    if (provider.scheme === "oauth") subscription = true;
    else if (isLoopbackUrl(provider.baseUrl)) local = true;
    else runnable.push(provider.id);
  }
  return { runnable, subscription, local };
}

/** 能在互联电脑上跑的那几家，按传进来的顺序（= 菜单的顺序） */
export function runnableProviderIds(providers: readonly PickerProvider[]): string[] {
  return splitPickerProviders(providers).runnable;
}

/** 这台设备上至少有一家服务能在互联电脑上跑：与选模型菜单同一个口径 */
export function ownModelRunsLinked(providers: readonly PickerProvider[]): boolean {
  return splitPickerProviders(providers).runnable.length > 0;
}

export function remotePickerPlan(input: {
  providers: readonly PickerProvider[];
  claudeCodeUsable: boolean;
  /** null = 新开的，两种都能选 */
  engine: RemoteEngineKind | null;
  /** false = 确知这个应用没有那台电脑能跑的执行器；缺席 = 有，或还不知道 */
  runner?: boolean;
}): RemotePickerPlan {
  const split = splitPickerProviders(input.providers);
  const { subscription, local } = split;
  const noRunner = input.runner === false && split.runnable.length > 0;
  const runnable = noRunner ? [] : split.runnable;
  const withheld = noRunner ? "no-runner" : subscription && local ? "both" : subscription ? "subscription" : local ? "local" : null;
  if (input.engine === "claude-code") {
    return { claudeCode: true, providerIds: [], withheld: null, lockedTo: runnable.length > 0 ? "claude-code" : null };
  }
  if (input.engine === "orbita") {
    return { claudeCode: false, providerIds: runnable, withheld, lockedTo: input.claudeCodeUsable ? "orbita" : null };
  }
  return { claudeCode: input.claudeCodeUsable, providerIds: runnable, withheld, lockedTo: null };
}

/** 把执行器放上互联电脑时的失败；句子由 renderer 按语言拼 */
export type RunnerInstallFailure =
  /** 互联电脑的系统或处理器不支持（Windows、32 位…） */
  | "unsupported-platform"
  /** 本机这边没有这台互联电脑要的那一份，开发时现做也没做成 */
  | "build"
  /** 开发时现做执行器超过了时限 */
  | "build-timeout"
  | "offline"
  | "upload"
  /** 传完核对 sha256 对不上：坏的那份已删，下次从头传 */
  | "checksum"
  /** 互联电脑上的助手太老，不认放执行器的命令 */
  | "old-helper";

export type RunnerInstallState =
  | { phase: "preparing" }
  /** 本机这边在备执行器：开发时现做（第一次要几分钟），打包后读随包带的那份 */
  | { phase: "local" }
  | { phase: "uploading"; sent: number; total: number }
  | { phase: "verifying" }
  | { phase: "ready" }
  | { phase: "failed"; failure: RunnerInstallFailure; detail: string };

/** 一行进度里的百分比：只有上传时有；不会在没传完时显示 100 */
export function installPercent(state: RunnerInstallState): number | null {
  if (state.phase !== "uploading" || state.total <= 0) return null;
  const ratio = Math.max(0, Math.min(state.sent, state.total)) / state.total;
  return state.sent >= state.total ? 100 : Math.min(99, Math.floor(ratio * 100));
}

export interface RunnerInstallUpdate {
  /** 互联电脑的名字（remote.json 里的 name），同 RemoteWorkspace.host */
  host: string;
  state: RunnerInstallState;
}

export function isRunnerInstallUpdate(value: unknown): value is RunnerInstallUpdate {
  if (typeof value !== "object" || value === null) return false;
  const host: unknown = Reflect.get(value, "host");
  const state: unknown = Reflect.get(value, "state");
  if (typeof host !== "string" || host === "" || typeof state !== "object" || state === null) return false;
  const phase: unknown = Reflect.get(state, "phase");
  return phase === "preparing" || phase === "local" || phase === "uploading" || phase === "verifying" || phase === "ready" || phase === "failed";
}

/** 主进程 → 所有主窗口：哪台互联电脑的执行器正放到哪一步 */
export const remoteRunnerChannels = {
  install: "remote:runner-install",
  /** 请求 / 响应：这个应用的执行器从哪来（RunnerSupply） */
  supply: "remote:runner-supply",
  /** 请求 / 响应：不等发话，现在就把执行器放上这台互联电脑；进度照样经 install 推 */
  prepare: "remote:runner-prepare",
} as const;

/** name = 互联电脑的名字（进度按它推）；还没加完的那台用加的时候起的名字 */
export interface RunnerPrepareArgs {
  ssh: string;
  name: string;
}

export function isRunnerPrepareArgs(value: unknown): value is RunnerPrepareArgs {
  if (typeof value !== "object" || value === null) return false;
  const ssh: unknown = Reflect.get(value, "ssh");
  const name: unknown = Reflect.get(value, "name");
  return typeof ssh === "string" && ssh.trim() !== "" && ssh.length <= 512 && typeof name === "string" && name.trim() !== "" && name.length <= 80;
}

export type RunnerPrepareResult = { ok: true } | { ok: false; failure: RunnerInstallFailure; detail: string };

/**
 * builds = 从源码跑的实例，要哪一份现做哪一份（或用仓库里 bun run build:runner 做好的）；
 * bundled = 打包的应用，只有随包带的这几份（runnerTargetKey）
 */
export type RunnerSupply = { kind: "builds" } | { kind: "bundled"; targets: string[] };

/** 这个应用能不能给这种系统的电脑放执行器；null = 说不准（系统不知道，或处理器要连上才知道） */
export function runnerCoversOs(supply: RunnerSupply, os: "linux" | "macos" | "windows" | "harmony" | "unknown"): boolean | null {
  if (supply.kind === "builds") return os === "windows" || os === "harmony" ? false : os === "unknown" ? null : true;
  if (os === "unknown") return supply.targets.length === 0 ? false : null;
  const prefix = os === "linux" ? "linux-" : os === "macos" ? "darwin-" : null;
  if (prefix === null) return false;
  return supply.targets.some((key) => key.startsWith(prefix));
}

/**
 * 助手交给执行器的一轮（经管道进它的 stdin，读完即关）。密钥在 provider.apiKey 里，只在这一处出现。
 * 路径都是互联电脑上的绝对路径，由助手按那边的家目录铸好；执行器只收数据。
 */
export interface RunnerTurnInput {
  sessionId: string;
  turnId: string;
  text: string;
  /** 工作区主文件夹（或其下的子目录），回合在这里跑 */
  cwd: string;
  /** 工作区的附加文件夹，有毛病的助手已经跳过 */
  attached: string[];
  workspaceName: string;
  provider: RunnerProvider;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  piSessionDir: string;
  /** 续会话时 pi 的本子；第一轮没有 */
  piSessionFile?: string;
  attachmentsDir: string;
  /** Orbita 的转录（orbita.session-jsonl），只追加 */
  logPath: string;
  /** 这一轮的流式事件（与 Claude Code 的 stream-json 同形），只追加 */
  eventsPath: string;
  /** 会话目录：工具不许写 */
  protectedPaths: string[];
  /** 应用按最近一次探测说的这台电脑；老助手不转交它，那一轮照样起，只是讲得少 */
  place?: LinkedPlace;
  /** 能把活交给哪些命令行智能体、经哪个助手（shared/linked-sub.ts）；老助手不转交，那一轮没有子会话这件工具 */
  sub?: RunnerSub;
}

/** ProviderSecrets 里执行器用得到的那些；headers 只在服务商自己配了时有 */
export interface RunnerProvider {
  id: string;
  api: string;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  models: { id: string; name?: string; contextWindow?: number; maxTokens?: number; vision?: boolean; thinkingLevels?: ThinkingLevel[] }[];
  catalogId?: string;
  catalogAuthoritative?: boolean;
}

const isAbsolutePosix = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("/") && !value.includes("\x00") && value.length <= 4096;

function parseRunnerProvider(raw: unknown): RunnerProvider | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const api: unknown = Reflect.get(raw, "api");
  const baseUrl: unknown = Reflect.get(raw, "baseUrl");
  const apiKey: unknown = Reflect.get(raw, "apiKey");
  const models: unknown = Reflect.get(raw, "models");
  if (!isAgentProviderId(id) || typeof api !== "string" || api === "" || typeof baseUrl !== "string" || typeof apiKey !== "string") return null;
  if (!Array.isArray(models)) return null;
  const parsedModels: RunnerProvider["models"] = [];
  for (const model of models) {
    if (typeof model !== "object" || model === null || !isAgentModelId(Reflect.get(model, "id"))) return null;
    parsedModels.push(model as RunnerProvider["models"][number]);
  }
  const headers: unknown = Reflect.get(raw, "headers");
  const catalogId: unknown = Reflect.get(raw, "catalogId");
  const authoritative: unknown = Reflect.get(raw, "catalogAuthoritative");
  const cleanHeaders: Record<string, string> = {};
  if (headers !== undefined) {
    if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return null;
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value !== "string") return null;
      cleanHeaders[key] = value;
    }
  }
  return {
    id,
    api,
    baseUrl,
    apiKey,
    ...(headers === undefined ? {} : { headers: cleanHeaders }),
    models: parsedModels,
    ...(typeof catalogId === "string" && catalogId !== "" ? { catalogId } : {}),
    ...(authoritative === true ? { catalogAuthoritative: true } : {}),
  };
}

/** 执行器读到的 stdin 不可信（文件被换、助手版本不对）：形状不对就整轮不起 */
export function parseRunnerTurnInput(raw: unknown): RunnerTurnInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const get = (key: string): unknown => Reflect.get(raw, key);
  const sessionId = get("sessionId");
  const turnId = get("turnId");
  const text = get("text");
  const thinkingLevel = get("thinkingLevel");
  const modelId = get("modelId");
  const attached = get("attached");
  const protectedPaths = get("protectedPaths");
  const workspaceName = get("workspaceName");
  const piSessionFile = get("piSessionFile");
  const place = parseLinkedPlace(get("place"));
  const sub = parseRunnerSub(get("sub"));
  if (typeof sessionId !== "string" || !UUID_RE.test(sessionId) || typeof turnId !== "string" || !/^[0-9a-f]{12}$/.test(turnId)) return null;
  if (typeof text !== "string" || text.trim() === "" || !isThinkingLevel(thinkingLevel) || !isAgentModelId(modelId)) return null;
  const paths = ["cwd", "piSessionDir", "attachmentsDir", "logPath", "eventsPath"].map(get);
  if (!paths.every(isAbsolutePosix)) return null;
  if (!Array.isArray(attached) || !attached.every(isAbsolutePosix)) return null;
  if (!Array.isArray(protectedPaths) || !protectedPaths.every(isAbsolutePosix)) return null;
  if (piSessionFile !== undefined && !isAbsolutePosix(piSessionFile)) return null;
  const provider = parseRunnerProvider(get("provider"));
  if (provider === null) return null;
  const [cwd, piSessionDir, attachmentsDir, logPath, eventsPath] = paths as string[];
  if (cwd === undefined || piSessionDir === undefined || attachmentsDir === undefined || logPath === undefined || eventsPath === undefined) return null;
  return {
    sessionId,
    turnId,
    text,
    cwd,
    attached: [...attached],
    workspaceName: typeof workspaceName === "string" ? workspaceName.slice(0, 80) : "",
    provider,
    modelId,
    thinkingLevel,
    piSessionDir,
    ...(piSessionFile === undefined ? {} : { piSessionFile }),
    attachmentsDir,
    logPath,
    eventsPath,
    protectedPaths: [...protectedPaths],
    ...(place === null ? {} : { place }),
    ...(sub === null ? {} : { sub }),
  };
}

/**
 * 转录文件的第一行：读者据此知道这是 Orbita 的记录（每行一条 SessionRecord，同共享副本的格式），
 * 不是 Claude Code 的会话文件。助手建会话时写下，之后只追加
 */
export const AGENT_LOG_HEADER = { orbita: "session-jsonl", version: 1 } as const;

export function isAgentLogHeader(line: string): boolean {
  if (!line.startsWith("{") || !line.includes('"orbita"')) return false;
  try {
    const parsed: unknown = JSON.parse(line);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      Reflect.get(parsed, "orbita") === AGENT_LOG_HEADER.orbita &&
      typeof Reflect.get(parsed, "version") === "number"
    );
  } catch {
    return false;
  }
}

/** 头一行的版本比本版高：照常列出，不解析内容（同共享副本的格式规矩） */
export function agentLogVersion(line: string): number | null {
  if (!isAgentLogHeader(line)) return null;
  const parsed: unknown = JSON.parse(line);
  const version: unknown = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "version") : null;
  return typeof version === "number" ? version : null;
}
