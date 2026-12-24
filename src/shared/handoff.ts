/**
 * 交给互联电脑（hand-off）的契约 —— IPC 四层的第 1 层。
 *
 * 产品口径（2026-12-21）：本机 Orbita 的智能体是路由，互联电脑上的 Claude Code 是它的延伸。智能体用
 * handoff_to_cloud 把一件活交给某台互联电脑的某个共享工作区：那边以「我」的名义新开一条会话、带着简报跑
 * （claude -p，脱离 ssh，合上电脑照跑）；本机主进程记下这条「还没交回的活」（落盘，不在 renderer），
 * 启动时、唤醒时、有活没交回时大约每分钟问一次；做完 / 失败 / 卡住要人回答时，按子会话回报的同一条路
 * 交回给发起它的会话（通道账本 + channel 事件，「不打岔」照旧）。
 *
 * 在界面上它就是一个子会话：出现在发起会话的子会话面板里，标明在哪台互联电脑上跑；打开看的是那条互联电脑会话。
 * 通道账本复用：`channels/<发起会话>/<交接 id>.jsonl`（交接 id 是 UUID，过会话 id 白名单），第一条是简报
 * （parent · task），交回是 child 侧的 done / question / failed，续上一轮是 parent 侧的 reply。
 */
import type { ChannelMessage } from "./channel.ts";

/** 一条发起会话同时没交回的交接最多几条（在跑 + 卡住等回答的都算） */
export const HANDOFF_MAX_OPEN = 3;

/**
 * 一条交接此刻的状态：
 * - running：互联电脑上这一轮还在跑（或刚发出去、还没查到结束）
 * - done：这一轮结束了，worker 说做完了（或没写状态行，按做完交回）
 * - blocked：worker 说卡住了、要用户回答一个问题（状态行 blocked）
 * - failed：这一轮失败了（Claude Code 登录失效、出错退出、没有结果就结束了）
 * - stopped：被停了（用户在面板里停的，或智能体用 stop_handoff 停的）
 */
export type HandoffState = "running" | "done" | "blocked" | "failed" | "stopped";

const HANDOFF_STATES: readonly HandoffState[] =["running", "done", "blocked", "failed", "stopped"];

/** 失败的分类（句子由 renderer 按语言拼）：auth = 互联电脑上 Claude Code 的登录失效；failed = 其余 */
export type HandoffFailureCode = "auth" | "failed";

/**
 * 面板里一条交接的样子（主进程现算）。连不上不是状态：状态仍是上次查到的那个（多半是 running），
 * `unreachableSince` 在场就说「连不上 · 上次查到是 …」。
 */
export interface HandoffView {
  /** 交接 id（UUID）：通道账本的 childId，面板里与本机子会话同一套行键 */
  id: string;
  /** 发起它的本机会话 */
  parentId: string;
  title: string;
  /** 互联电脑（快照里的 host 名） */
  host: string;
  /** 共享工作区的显示名与目录 */
  workspaceName: string;
  dir: string;
  /** 互联电脑上那条 Claude Code 会话的 id */
  sessionId: string;
  createdAt: number;
  state: HandoffState;
  /** state 是 failed 时：分类与原文（原文截断，给悬停与模型） */
  failure?: { code: HandoffFailureCode; detail: string };
  /** stopped 时谁停的 */
  stoppedBy?: "user" | "agent";
  /** worker 最后一条回答的第一行（done / blocked 才有）：面板第二行 */
  lastLine?: string;
  /** 最后一次真的问到了互联电脑的时刻；还没问到过是 null */
  checkedAt: number | null;
  /** 从这一刻起一直连不上（问到了就清掉）；null = 连得上 / 还没问过 */
  unreachableSince: number | null;
  /** 开发用合成数据（ORBITA_REMOTE_FIXTURE） */
  fixture?: true;
}

/**
 * 主进程 → renderer 的推送：
 * - changed：这个发起会话名下的交接变了，整份换（面板重画）
 * - unreachable-notice：某台互联电脑已经连不上超过 24 小时、上面还有没交回的活——只提醒用户一次，不开轮
 */
export type HandoffEvent =
  | { type: "changed"; parentId: string; handoffs: HandoffView[] }
  | { type: "unreachable-notice"; host: string; since: number; count: number };

/**
 * 启动时 renderer 来取的「已交回、发起会话还没收到」的回报（主进程推的那一刻 renderer 可能还没起来）。
 * 形状同 channel 的 message 事件，renderer 走同一条投递路（按消息 id 去重）。
 */
export interface HandoffPendingReport {
  parentId: string;
  childId: string;
  message: ChannelMessage;
  title: string;
}

/** 面板里「停下」：用户停的（stoppedBy user，智能体之后不能再续这一条，同本机子会话被用户终止） */
export interface HandoffStopArgs {
  parentId: string;
  handoffId: string;
}

export const handoffChannels = {
  list: "handoff:list",
  stop: "handoff:stop",
  pending: "handoff:pending",
  /** 主进程 → renderer：HandoffEvent */
  event: "handoff:event",
} as const;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isHandoffStopArgs(value: unknown): value is HandoffStopArgs {
  if (typeof value !== "object" || value === null) return false;
  const parentId: unknown = Reflect.get(value, "parentId");
  const handoffId: unknown = Reflect.get(value, "handoffId");
  return typeof parentId === "string" && parentId !== "" && parentId.length <= 128 && typeof handoffId === "string" && UUID_RE.test(handoffId);
}

/**
 * 交接工具（handoff_to_cloud / check_handoff / stop_handoff）结果 `details` 里的卡：只给 UI，不进模型上下文。
 * 画「交给互联电脑 · 标题 · 哪台」、点开在远程对话区里看那条会话。
 */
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

/** 交接工具 → 主进程的请求体（agent-ipc 的 handoffRequest 带它） */
export type HandoffAction =
  | {
      action: "start";
      /** 共享工作区：显示名或目录（模型从 read_others 的目录 / 用户的话里拿） */
      workspace: string;
      /** 有几台互联电脑上有同名工作区时用它挑 */
      host?: string;
      title: string;
      brief: string;
      model?: string;
      effort?: string;
    }
  | { action: "status"; handoffId: string }
  | { action: "stop"; handoffId: string };

/** handoffRequest 的回执：text 给模型；card 给 UI（找不到那条交接时没有） */
export type HandoffOutcome = { ok: true; text: string; card: HandoffCard | null } | { ok: false; error: string };

/** renderer 读工具结果 details 里的卡：逐字段校验，坏值 null（同 delegate 卡的纪律） */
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
