/**
 * 互联电脑上的命令行智能体（Claude Code、Codex、Kimi、Antigravity）：装了几份、哪份在用、谁登录的、版本、更新、它自己认的模型。
 * 一台互联电脑上团队只有一个账号，所以每个智能体在那里只有一份安装、一份登录，全队共用；多出来的那份是要收拾的。
 * 智能体的 id 同 LinkedAgentId。
 */
import { LINKED_AGENT_IDS, type LinkedAgentId } from "./remote-agent.ts";
import { REMOTE_EFFORTS, type RemoteEffort } from "./remote-sessions.ts";
import { isCloudComputerId, type CloudProbe, type CloudSignInFacts } from "./remote-setup.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

export interface CliAgentCopy {
  /** 互联电脑上的绝对路径 */
  path: string;
  /** 每个智能体至多一份为 true：第一份 */
  inUse: boolean;
}

export interface CliAgentSignedBy {
  /** 与这台电脑上「我」的 id 相同 = 我登录的 */
  personId: string;
  name: string;
  /** 互联电脑的钟，epoch ms */
  at: number;
}

export interface CliAgentView {
  id: LinkedAgentId;
  /** 在用的那份在前；空 = 没装（或没看过）。「装了两份」= copies.length > 1 */
  copies: CliAgentCopy[];
  /** null = 看不出 */
  signedIn: boolean | null;
  /** null = 不知道是谁（在 Orbita 外面登的、没有记录、登录看不见）；不在 = 那边的助手太旧，不回这一项 */
  by?: CliAgentSignedBy | null;
}

/** 登录文件比记录晚这么多以上：当作有人在 Orbita 外面又登了一次 */
export const SIGN_IN_GRACE_MS = 5 * 60_000;

/** undefined = 没有这一项（旧助手） */
export function signedByOf(facts: CloudSignInFacts | undefined): CliAgentSignedBy | null | undefined {
  if (facts === undefined) return undefined;
  const record = facts.record;
  if (facts.signedIn !== true || facts.fileAt === null || record === null) return null;
  if (facts.sameAccount === false) return null;
  if (facts.fileAt > record.at + SIGN_IN_GRACE_MS && facts.sameAccount !== true) return null;
  return { personId: record.personId, name: record.name, at: record.at };
}

/** 没有登录事实（旧助手）时 Claude Code 照登录目录说：明确过期 = false，看不出 = null */
export function claudeSignedInOf(probe: Reachable): boolean | null {
  if (!probe.python3) return null;
  const login = probe.loginDir;
  if (login === null) return probe.loginDirs.length > 0 ? false : null;
  return login.state === "usable" ? true : login.state === "expired" ? false : null;
}

function copiesOf(probe: Reachable, id: LinkedAgentId): CliAgentCopy[] {
  const listed = probe.agents?.copies?.[id];
  const paths =
    listed !== undefined
      ? listed
      : id === "claude-code"
        ? probe.claudePath !== null && probe.claudePath.startsWith("/")
          ? [probe.claudePath]
          : []
        : (() => {
            const path = probe.agents?.paths?.[id];
            return path === undefined ? [] : [path];
          })();
  return paths.map((path, index) => ({ path, inUse: index === 0 }));
}

/** 卡上「智能体」那一栏与选模型那张卡都从这里读，不另算 */
export function cliAgentsOf(probe: Reachable): CliAgentView[] {
  return LINKED_AGENT_IDS.map((id): CliAgentView => {
    const facts = probe.signIns?.[id];
    const signedIn = facts !== undefined ? facts.signedIn : id === "claude-code" ? claudeSignedInOf(probe) : null;
    const by = signedByOf(facts);
    return { id, copies: copiesOf(probe, id), signedIn, ...(by === undefined ? {} : { by }) };
  });
}

export function isLinkedAgentId(value: unknown): value is LinkedAgentId {
  return typeof value === "string" && (LINKED_AGENT_IDS as readonly string[]).includes(value);
}

// ---- 版本 ----

export interface AgentVersionsArgs {
  computerId: string;
}

export interface AgentVersion {
  agent: LinkedAgentId;
  path: string;
  /** `<path> --version` 读出的版本号；null = 问过、读不出（不从文件名猜） */
  version: string | null;
}

/**
 * 只有问过的那几份；还没问过的那份不在这里。refreshing = 正在那边问，问完经 push 再给一份整的。
 * 缓存在主进程内存里，按电脑与路径记；探测看到路径变了、或更新过，那一份就不算数了
 */
export interface AgentVersions {
  computerId: string;
  versions: AgentVersion[];
  refreshing: boolean;
}

// ---- 更新 ----

export type AgentUpdateState =
  | { state: "idle" }
  | { state: "running"; startedAt: number }
  /** from / to 为 null = 那一头的版本读不出 */
  | { state: "updated"; from: string | null; to: string | null }
  | { state: "current"; version: string | null }
  /** detail = 那边最后说的 400 个字符 */
  | { state: "failed"; detail: string };

/**
 * 不跑就拒的原因（句子由页面拼）：
 * - busy：这台电脑上有会话正在跑一轮（我的或同伴的）
 * - unreachable：连不上
 * - not-installed：这个账号下没有它
 * - manual：它没有写明的非交互更新命令（Kimi、Antigravity，或帮助里没有 update 的 Codex），或 Claude Code 的登录
 *   不是能用的（过期、没有、看不出：拿着不能用的登录起它清空过凭据）；页面给终端与安装那一行
 * - not-found：没有这台电脑
 */
export type AgentUpdateRefusal = "busy" | "unreachable" | "not-installed" | "manual" | "not-found";

export interface AgentUpdateArgs {
  computerId: string;
  agent: LinkedAgentId;
}

/** ok = 开始了，或这一台这一个已经在更新（回那一次的状态，不另起一次） */
export type AgentUpdateResult = { ok: true; state: AgentUpdateState } | { ok: false; reason: AgentUpdateRefusal; detail: string };

/** 每台电脑每个智能体一份；跑完的状态一直留着，直到页面经 agent-update-seen 说看过了，才回 idle */
export interface AgentUpdateEntry {
  computerId: string;
  agent: LinkedAgentId;
  state: AgentUpdateState;
}

// ---- 模型 ----

export interface AgentModel {
  /** 交给 `--model` 的；isDefault 的那一项不传 `--model` */
  id: string;
  name: string;
  /** 它收的思考档（`--effort`），浅到深；空 = 不收 */
  levels: RemoteEffort[];
  /** 「默认」：不传 `--model`，用那边自己的默认。至多一项 */
  isDefault: boolean;
  /** 只在「默认」那一项上：智能体说它眼下指的是哪个型号（id 或别名）；没说就缺席 */
  resolves?: string;
}

export interface AgentModelsArgs {
  computerId: string;
  agent: LinkedAgentId;
}

/** agent = 那台电脑上的智能体自己报的；fallback = 问不到（旧的 Claude Code、旧助手、出错、超时）或这一种还不问 */
export interface AgentModels {
  source: "agent" | "fallback";
  models: AgentModel[];
}

/**
 * 有缓存就回缓存（内存 + 应用数据目录里的一个小文件，下次启动也有），没有就先回备用表。
 * refreshing = 正在那边问；问来的表与回给你的不一样时经 push 再给一份
 */
export interface AgentModelsResult extends AgentModels {
  computerId: string;
  agent: LinkedAgentId;
  refreshing: boolean;
}

const ALL_LEVELS: RemoteEffort[] = [...REMOTE_EFFORTS];

/** Claude Code 问不到自己的模型表时（也是旧助手那台的表） */
export const FALLBACK_CLAUDE_MODELS: readonly AgentModel[] = [
  { id: "default", name: "Default", levels: ALL_LEVELS, isDefault: true },
  { id: "fable", name: "Fable", levels: ALL_LEVELS, isDefault: false },
  { id: "opus", name: "Opus", levels: ALL_LEVELS, isDefault: false },
  { id: "sonnet", name: "Sonnet", levels: ALL_LEVELS, isDefault: false },
  { id: "haiku", name: "Haiku", levels: [], isDefault: false },
];

export function fallbackModelsOf(agent: LinkedAgentId): AgentModels {
  return { source: "fallback", models: agent === "claude-code" ? FALLBACK_CLAUDE_MODELS.map((model) => ({ ...model, levels: [...model.levels] })) : [] };
}

// ---- 登录从 Orbita 开始 ----

/**
 * 应用为一个智能体开终端（装完打开它、或只为登录）的同时说一声：「我在给 agent 开始登录」。
 * 之后登录文件变了，那边的助手就把这次登录记在我名下。尽力而为：说不上（连不上、旧助手、我还没起名）不挡终端
 */
export interface AgentSignInStartArgs {
  computerId: string;
  agent: LinkedAgentId;
}

export type AgentSignInStartResult = { ok: true } | { ok: false; reason: "not-found" | "no-name" | "unreachable" | "unavailable"; detail: string };

function isComputerAgentArgs(value: unknown): value is { computerId: string; agent: LinkedAgentId } {
  if (typeof value !== "object" || value === null) return false;
  return isCloudComputerId(Reflect.get(value, "computerId")) && isLinkedAgentId(Reflect.get(value, "agent"));
}

export function isAgentVersionsArgs(value: unknown): value is AgentVersionsArgs {
  return typeof value === "object" && value !== null && isCloudComputerId(Reflect.get(value, "computerId"));
}

export const isAgentUpdateArgs: (value: unknown) => value is AgentUpdateArgs = isComputerAgentArgs;
export const isAgentModelsArgs: (value: unknown) => value is AgentModelsArgs = isComputerAgentArgs;
export const isAgentSignInStartArgs: (value: unknown) => value is AgentSignInStartArgs = isComputerAgentArgs;

export const remoteCliAgentChannels = {
  /** AgentVersionsArgs → AgentVersions */
  versions: "remote-agents:agent-versions",
  /** AgentUpdateArgs → AgentUpdateResult；120 秒为限 */
  update: "remote-agents:agent-update",
  /** AgentUpdateArgs → void：跑完的状态看过了，回 idle（在跑的不动） */
  updateSeen: "remote-agents:agent-update-seen",
  /** () → AgentUpdateEntry[]：不是 idle 的那些 */
  updateStates: "remote-agents:agent-update-states",
  /** AgentModelsArgs → AgentModelsResult */
  models: "remote-agents:agent-models",
  /** AgentSignInStartArgs → AgentSignInStartResult */
  signInStart: "remote-agents:sign-in-start",
} as const;

/** 主进程 → 所有主窗口 */
export const remoteCliAgentPushChannels = {
  /** 载荷 AgentVersions：问完了 */
  versions: "remote-agents:versions-changed",
  /** 载荷 AgentUpdateEntry：每次状态变（含看过之后回 idle） */
  update: "remote-agents:update-changed",
  /** 载荷 AgentModelsResult：新问来的表换掉了之前回的那份 */
  models: "remote-agents:models-changed",
} as const;
