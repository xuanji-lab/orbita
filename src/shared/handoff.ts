/**
 * 交接复用通道账本：`channels/<发起会话>/<交接 id>.jsonl`（交接 id 是 UUID，过会话 id 白名单）。
 * 第一条是 parent 侧的简报（task），交回是 child 侧的 done / question / failed，续一轮是 parent 侧的 reply。
 */
import type { ChannelMessage } from "./channel.ts";
import { isRemoteAgentChoice, type RemoteAgentChoice } from "./remote-agent.ts";

/** 一条发起会话同时没交回的交接上限（在跑 + 卡住等回答的都算） */
export const HANDOFF_MAX_OPEN = 3;

/**
 * - done：worker 说做完了，或没写状态行
 * - blocked：worker 要用户回答一个问题
 * - stopped：用户在面板里停的，或智能体用 stop_handoff 停的
 */
export type HandoffState = "running" | "done" | "blocked" | "failed" | "stopped";

const HANDOFF_STATES: readonly HandoffState[] =["running", "done", "blocked", "failed", "stopped"];

/**
 * 句子由 renderer 按语言拼：auth = 互联电脑上 Claude Code 的登录失效；failed = 其余。
 * 以下三种只出在「发出去了、没确认起没起来」的那一笔上：
 * - not-started：互联电脑那边确知这一轮没起来（起不来的原因，或那边根本没收到）
 * - unconfirmed：一直说不准，到了上限不再等（那边可能其实跑了）
 * - gone：那台互联电脑已经从这台设备的设置里移走，再也问不到
 * 老版本读到不认识的码丢掉 failure、只剩 failed 这个状态
 */
export type HandoffFailureCode = "auth" | "failed" | "not-started" | "unconfirmed" | "gone";

export const HANDOFF_FAILURE_CODES: readonly HandoffFailureCode[] = ["auth", "failed", "not-started", "unconfirmed", "gone"];

/** 连不上不是状态：state 仍是上次查到的那个，`unreachableSince` 在场就是连不上 */
export interface HandoffView {
  /** UUID，即通道账本的 childId */
  id: string;
  parentId: string;
  title: string;
  /** 快照里的 host 名 */
  host: string;
  workspaceName: string;
  dir: string;
  sessionId: string;
  createdAt: number;
  state: HandoffState;
  /** 只在 failed 时有；detail 是截断过的原文 */
  failure?: { code: HandoffFailureCode; detail: string };
  stoppedBy?: "user" | "agent";
  /** worker 最后一条回答的第一行，只有 done / blocked 有 */
  lastLine?: string;
  /** 最后一次真的问到了互联电脑的时刻；还没问到过是 null */
  checkedAt: number | null;
  /** 从这一刻起一直连不上（问到了就清掉）；null = 连得上 / 还没问过 */
  unreachableSince: number | null;
  /** 用这个人自己的模型服务跑的（互联电脑上的这个账号用不了 Claude Code）；缺席 = Claude Code。只有名字与型号 */
  agent?: HandoffAgentLabel;
  /** 开发用合成数据（ORBITA_REMOTE_FIXTURE） */
  fixture?: true;
}

export interface HandoffAgentLabel {
  providerName: string;
  modelId: string;
}

/**
 * - changed：这个发起会话名下的交接整份换
 * - unreachable-notice：某台互联电脑连不上超过 24 小时、上面还有没交回的活——只提醒一次
 */
export type HandoffEvent =
  | { type: "changed"; parentId: string; handoffs: HandoffView[] }
  | { type: "unreachable-notice"; host: string; since: number; count: number };

/** 启动时 renderer 来取：主进程推的那一刻 renderer 可能还没起来。形状同 channel 的 message 事件，按消息 id 去重 */
export interface HandoffPendingReport {
  parentId: string;
  childId: string;
  message: ChannelMessage;
  title: string;
}

/** 用户停的：智能体之后不能再续这一条 */
export interface HandoffStopArgs {
  parentId: string;
  handoffId: string;
}

export const handoffChannels = {
  list: "handoff:list",
  stop: "handoff:stop",
  pending: "handoff:pending",
  event: "handoff:event",
  picks: "handoff:engine-picks",
  /** 请求 / 响应：发起会话还在这台设备上的那些交接开的互联电脑会话 id（侧栏不把它们列成行） */
  sessions: "handoff:sessions",
} as const;

/**
 * 链接会话的输入框记着的「这台互联电脑 + 这个共享工作区用我的哪家服务」（renderer 的 localStorage 是真值）：
 * renderer 起来时与每次改选后整份报给主进程，交接挑服务时按它。只有 id 与档位，没有密钥
 */
export interface HandoffEnginePick {
  host: string;
  dir: string;
  choice: RemoteAgentChoice;
}

export const HANDOFF_PICKS_MAX = 100;

export function isHandoffEnginePicks(value: unknown): value is HandoffEnginePick[] {
  if (!Array.isArray(value) || value.length > HANDOFF_PICKS_MAX) return false;
  return value.every((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return false;
    const host: unknown = Reflect.get(entry, "host");
    const dir: unknown = Reflect.get(entry, "dir");
    return (
      typeof host === "string" && host !== "" && host.length <= 256 &&
      typeof dir === "string" && dir !== "" && dir.length <= 4096 &&
      isRemoteAgentChoice(Reflect.get(entry, "choice"))
    );
  });
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isHandoffStopArgs(value: unknown): value is HandoffStopArgs {
  if (typeof value !== "object" || value === null) return false;
  const parentId: unknown = Reflect.get(value, "parentId");
  const handoffId: unknown = Reflect.get(value, "handoffId");
  return typeof parentId === "string" && parentId !== "" && parentId.length <= 128 && typeof handoffId === "string" && UUID_RE.test(handoffId);
}

/** 交接工具结果 `details` 里的卡：只给 UI，不进模型上下文 */
export interface HandoffCard {
  handoffId: string;
  title: string;
  host: string;
  dir: string;
  workspaceName: string;
  sessionId: string;
  state: HandoffState;
  fixture?: true;
}

export type HandoffAction =
  | {
      action: "start";
      /** 显示名或目录 */
      workspace: string;
      /** 有几台互联电脑上有同名工作区时用它挑 */
      host?: string;
      title: string;
      brief: string;
      model?: string;
      effort?: string;
      /** 用户点名了谁来跑（「用服务器上的 Claude Code」）；缺席 = 按顺序挑 */
      runner?: HandoffRunner;
    }
  | { action: "status"; handoffId: string }
  | { action: "stop"; handoffId: string };

export const HANDOFF_RUNNERS = ["claude-code", "own"] as const;
/** claude-code = 那台电脑上这个账号的 Claude Code；own = 用户自己的模型服务（Orbita 的执行器） */
export type HandoffRunner = (typeof HANDOFF_RUNNERS)[number];

export function isHandoffRunner(value: unknown): value is HandoffRunner {
  return HANDOFF_RUNNERS.some((runner) => runner === value);
}

/** text 给模型；card 给 UI（找不到那条交接时没有） */
export type HandoffOutcome = { ok: true; text: string; card: HandoffCard | null } | { ok: false; error: string };

export function handoffCardOf(details: unknown): HandoffCard | null {
  if (typeof details !== "object" || details === null) return null;
  const raw: unknown = Reflect.get(details, "handoff");
  if (typeof raw !== "object" || raw === null) return null;
  const pick = (key: string): string | null => {
    const value: unknown = Reflect.get(raw, key);
    return typeof value === "string" ? value : null;
  };
  const handoffId = pick("handoffId");
  const title = pick("title");
  const host = pick("host");
  const dir = pick("dir");
  const workspaceName = pick("workspaceName");
  const sessionId = pick("sessionId");
  const state = pick("state");
  if (handoffId === null || title === null || host === null || dir === null || workspaceName === null || sessionId === null) return null;
  if (state === null || !(HANDOFF_STATES as readonly string[]).includes(state)) return null;
  return {
    handoffId,
    title,
    host,
    dir,
    workspaceName,
    sessionId,
    state: state as HandoffState,
    ...(Reflect.get(raw, "fixture") === true ? { fixture: true as const } : {}),
  };
}
