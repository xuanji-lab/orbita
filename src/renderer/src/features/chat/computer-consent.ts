/**
 * 电脑使用授权（2026-11-27）在对话流里的**纯派生层**。
 *
 * 两张 UI 都从这一层要答案，渲染组件只负责画：
 *   · 甲：确认行挂在「正在跑的那条电脑工具调用」下面；回答后同一位置退成记录行——
 *     记录行挂在**本会话第一处电脑工具调用**下面（授权就是那一刻发生的，跟着时间轴走）。
 *   · 乙：输入框上方的状态行只看会话的授权状态（allowed 才出现），它不读转录。
 *
 * 为什么记录行挂在“第一处调用”而不是另存一条转录记录：授权是会话元数据上的一条持久记录
 * （meta.computerUseConsent），对话流里没有第二条真相。第一处电脑工具调用是这条记录
 * **发生的时刻**，按它定位既不需要新记录类型，也不会在重开 / 刷新后丢掉位置。
 *
 * 纯函数、只吃转录与状态：node --test 直接加载（同 tool-results.ts 的纪律）。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { AgentEvent } from "@shared/agent-ipc";
import type { ComputerUseConsent, ComputerUseConsentSource } from "@shared/computer-use";

/** 电脑使用两组工具的名字前缀：`computer_*`（像素 / UIA）与 `sandbox_*`（沙箱内浏览器） */
const COMPUTER_TOOL_PREFIXES = ["computer_", "sandbox_"] as const;

export function isComputerUseToolName(toolName: string): boolean {
  return COMPUTER_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

interface ComputerUseCall {
  toolCallId: string;
  toolName: string;
}

/**
 * 转录里的电脑工具调用，按发生顺序。转录里的 tool 记录是**结果**（有 toolCallId），
 * 调用本体在 assistant 的 toolCall 块里——两者都要看，所以先收调用再对结果。
 */
export function computerUseCalls(transcript: readonly TranscriptItem[]): ComputerUseCall[] {
  const calls: ComputerUseCall[] = [];
  for (const record of transcript) {
    if (record.role !== "assistant") continue;
    for (const block of record.content) {
      if (block.type !== "toolCall") continue;
      if (!isComputerUseToolName(block.toolName)) continue;
      calls.push({ toolCallId: block.toolCallId, toolName: block.toolName });
    }
  }
  return calls;
}

/** 已落定的工具结果 id（status 不是 running 的都算落定） */
function settledResults(transcript: readonly TranscriptItem[]): Set<string> {
  const settled = new Set<string>();
  for (const record of transcript) {
    if (record.role !== "tool") continue;
    if (record.status === "running") continue;
    settled.add(record.toolCallId);
  }
  return settled;
}

/**
 * 本会话第一处电脑工具调用（授权记录行的挂点）。null = 还没有过电脑操作。
 * 只看已加载窗口：很早以前的调用翻出窗口之后不画那条记录——它已经不是「此刻的授权」，
 * 最新的授权状态由乙的状态行负责。
 */
export function firstComputerUseToolCallId(transcript: readonly TranscriptItem[]): string | null {
  return computerUseCalls(transcript)[0]?.toolCallId ?? null;
}

/**
 * 正在等授权的那条电脑工具调用（确认行的挂点）：最后一条**还没有结果**的电脑工具调用。
 *
 * 注意它**不是「running」**：被闸门挡住的调用恰恰没有结果（不是 running、也不是成功/失败），
 * 所以确认行的条件不能用「这一行在跑」来判——2026-11-27 真机验收就是这里没画出来
 * （七次提问全部超时，用户根本看不到确认行）。
 *
 * null = 转录里没有这样的调用——此时确认行回落到输入框上方的兜底位，不能让用户答不了。
 */
export function pendingComputerUseToolCallId(transcript: readonly TranscriptItem[]): string | null {
  const settled = settledResults(transcript);
  const calls = computerUseCalls(transcript).filter((call) => !settled.has(call.toolCallId));
  return calls.at(-1)?.toolCallId ?? null;
}

/**
 * 兜底位（输入框上方）该不该画。规则是**确定性的**：行内画了（它自己登记）就不画，
 * 没登记就画。不能用「ask 带不带 toolCallId」来推——行内是否真的渲染出来，
 * 这个话题只有行内自己知道（折叠、分组、不在窗口里都可能没画）。
 */
export function shouldShowConsentAskFallback(
  ask: { requestId: string } | null,
  drawnAskIds: ReadonlySet<string>,
): boolean {
  return ask !== null && !drawnAskIds.has(ask.requestId);
}

/**
 * 这一组工具行里是否包含正在等授权的那条。分组默认折叠（同名调用收进「用工具…」），
 * 而挂起授权的那一条必须强制展开——否则确认行就藏在折叠里，用户依旧答不了。
 */
export function groupHoldsPendingAsk(
  callIds: readonly string[],
  askToolCallId: string | null,
): boolean {
  return askToolCallId !== null && callIds.includes(askToolCallId);
}

/**
 * 记录行的**原因**从哪里来（2026-11-28 验收 P3-2）：实时事件 > 盘上 meta > `answered`。
 *
 * 为什么必须持久化：只写 denied 的话，刷新一次「没人回答」就退回「你拒绝了」——
 * 而刷新是最常见的路径。老会话文件没有这个键时按 `answered`（那时他大概率是亲手点的；
 * 编一个「超时」比不编更坏）。`unset` 没有原因可言，回 null。
 */
export function effectiveConsentSource(
  consent: ComputerUseConsent,
  live: ComputerUseConsentSource | null,
  persisted: ComputerUseConsentSource | null,
): ComputerUseConsentSource | null {
  if (consent === "unset") return null;
  if (live !== null) return live;
  return persisted ?? "answered";
}

/**
 * 记录行的形态：允许 / 用户拒绝 / 没人回答。
 *
 * 只有「本会话第一处电脑工具调用」那一行下面画，且授权状态不是 unset（撤销之后整行消失，
 * 下一次电脑操作会重新问）。
 *
 * `denied` 有两种来源（2026-11-28 验收 P3-1）：用户亲手点了「拒绝」（source = answered），
 * 与 120s 没人回答、或窗口全关没人可问（timeout / unavailable）——后者不能对用户说
 * 「你拒绝了」。**来源缺席**（重开后的会话：盘上只有 denied）按「已拒绝」画，不编原因。
 */
export type ConsentRecordKind = "allowed" | "denied" | "unanswered";

export function consentRecordKind(
  consent: ComputerUseConsent,
  source: ComputerUseConsentSource | null,
  toolCallId: string,
  triggerToolCallId: string | null,
): ConsentRecordKind | null {
  if (consent === "unset") return null;
  if (triggerToolCallId === null || toolCallId !== triggerToolCallId) return null;
  if (consent === "allowed") return "allowed";
  return source === "timeout" || source === "unavailable" ? "unanswered" : "denied";
}

/**
 * 乙的状态行：只有 allowed 才出现（未授权那一条由甲的确认行负责，不两处同时喊）。
 * denied 也不画——拒绝过了就是拒绝过了，撤销入口在甲那条记录行上，不必常驻打扰。
 */
export function showsConsentStatusLine(consent: ComputerUseConsent): boolean {
  return consent === "allowed";
}

/** 全局待答提示要的最小槽形状：只认挂起提问（不把整个 SessionEntry 拉进来） */
export interface PendingConsentAskEntry {
  readonly computerUseConsentAsk: Extract<AgentEvent, { type: "computerUseConsentAsk" }> | null;
}

/** 一条待答提问 + 它属于哪条会话 */
export interface PendingConsentAsk {
  sessionId: string;
  ask: Extract<AgentEvent, { type: "computerUseConsentAsk" }>;
}

/**
 * 所有会话里此刻挂着的电脑使用授权提问，按 askedAt 先进先出排好（同刻按 sessionId 定序）。
 *
 * 视图只画「正看着那条」的确认行，但提问本身按会话分槽存在——切到新任务不会清掉别的会话的
 * 待答项。全局提示从这里取全量清单，用户切过去逐条处理；结果仍按 requestId / sessionId 隔离。
 */
export function pendingConsentAsks(
  states: ReadonlyMap<string, PendingConsentAskEntry>,
): PendingConsentAsk[] {
  const pending: PendingConsentAsk[] = [];
  for (const [sessionId, entry] of states) {
    if (entry.computerUseConsentAsk === null) continue;
    pending.push({ sessionId, ask: entry.computerUseConsentAsk });
  }
  pending.sort((a, b) => a.ask.askedAt - b.ask.askedAt || a.sessionId.localeCompare(b.sessionId));
  return pending;
}
