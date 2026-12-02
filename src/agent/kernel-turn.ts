/**
 * 新内核（pi-durable）跑一轮：把旧内核 openTurn 装配的同一套东西——工具、工具闸门、系统提示——接到 durable 上。
 * 不 import electron，`node --test` 直接测（Harness 用 MemoryStorage、模型用 faux）。
 *
 * 装配方式：每条会话一个 durable 扩展 `orbita-session-<会话 id>`，**每轮按这一轮的开轮命令重建并装上**
 * （registry.install 同名即原地替换），会话的 agent 只选这一个扩展。与旧内核「每轮开一个 AgentSession、
 * 装配全部重来」同一个节奏：MCP 重载、挂新目录，下一轮生效。
 *
 * - 工具：内建七件（pi 同一个工厂）+ turn-tools.ts 的同一份清单，经 durable-tools.ts 薄适配；顺序按
 *   旧内核同一套规则：激活顺序（loadoutOrder）定基础提示里的工具小节，发给模型的数组顺序用 pi-ai 同两个函数回放
 *   （offeredOrder）；「此前看到的」取会话自己的 pi.system，刚迁来的会话取迁移时从旧本子带来的那份。
 * - 闸门：`beforeTool` 调 createToolCallGate（permission.ts：抬超时、受保护路径）与 createPlanGate。拒绝语经 `afterTool` 还原成旧内核那样的一段原文，
 *   不让 durable 包成 `<harness>[error] Tool call blocked: …</harness>`（参数校验失败、工具不存在同理，见 unwrapHarnessError）。
 * - 系统提示：pi 基础提示（kernel-prompt.ts）→ adaptSystemPrompt → orbitaSystemSegments，每段一个不加标签的
 *   section；durable 把它们按 `\n\n` 拼起来，与 joinSystemPrompt 逐字节相同。
 * - 逐请求注入：`beforeRequest` 跑 kernel-wire.ts（图片预算、目标账、记忆附件、用户情境，与旧内核同一串函数）。
 */
import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Api, Message, Model, Tool } from "@earendil-works/pi-ai";
import { getCurrentTools, toToolDeclaration } from "@earendil-works/pi-ai/utils/transcript";
import {
  defineExtension,
  GenerationTask,
  hook,
  section,
  ToolTask,
  type Conversation,
  type ContextView,
  type EntryRecord,
  type Extension,
  type HookApi,
  type JsonObject,
  type Registry,
  type Submission,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { AgentEvent, ContextRulesInventory } from "../shared/agent-ipc.ts";
import { buildRulesInventory } from "../shared/context-inventory.ts";
import type { KernelTurnCommand } from "../shared/kernel.ts";
import { composePromptText } from "../shared/prompt-attachments.ts";
import { builtinTools, legacyBashText, toDurableTool, type BashOutputTotals, type DurableToolScope } from "./durable-tools.ts";
import { liftMessages, messageSignature, TurnWire } from "./kernel-wire.ts";
import { LEGACY_KINDS } from "./legacy-migrate.ts";
import { loadoutOrder, loadPiResources, offeredOrder } from "./kernel-prompt.ts";
import type { McpHub } from "./mcp.ts";
import { recallMemories } from "./memory-inject.ts";
import { createToolCallGate, type ToolCallLike } from "./permission.ts";
import { createPlanGate, type PlanToolOptions } from "./plan-tools.ts";
import { forModel, preparePromptImages } from "./prompt-images.ts";
import { adaptSystemPrompt } from "./prompt-narration.ts";
import type { RequestBroker } from "./request-broker.ts";
import { orbitaSystemSegments } from "./system-prompt.ts";
import { createTurnTools, isChildSession, turnToolFlags } from "./turn-tools.ts";

/** 每条会话的扩展名：会话 id 已过白名单（字母数字 _ -） */
export function sessionExtensionName(sessionId: string): string {
  return `orbita-session-${sessionId}`;
}

/** 一轮要的进程级依赖（kernel-runtime.ts 持有，跨会话共用） */
export interface KernelTurnRuntime {
  broker: RequestBroker;
  mcpHub: McpHub;
  send: (event: AgentEvent) => void;
  resolveShellPath: () => string | undefined;
  /** 给 bash 命令打孤儿善后的标签（kernel-children.ts）；缺席 = 不打 */
  tagCommand?: (command: string) => string;
  /** 应用正在正常退出（这时被停下的调用如实告诉模型「退出时停掉的、没跑完」）；缺席 = 不在退出 */
  quitting?: () => boolean;
}

/** 一轮要的会话级对象 */
export interface KernelTurnTarget {
  registry: Registry;
  conversation: Conversation;
  /** 这一轮的模型（服务商已注册进模型目录） */
  model: Model<Api>;
  /** 这条会话发给服务商的 sessionId（durable 的 ProviderDoc；旧会话迁来时沿用本子头 id） */
  providerSessionId: string;
}

/**
 * 叶子路径上的条目，换成 pi SessionEntry 的形状（`{ type: "message", message }` / `{ type: "compaction" }`）——
 * update_plan / update_goal 找上一份、压缩后挂目标账读的都是这个形状（plan-tools / goal-tools / goal-compaction），
 * 工具轮的调用顺序（findRound）也从它找。增量拉：只拉上次之后的新条目。
 *
 * **只留消费方读的字段**（slimEntry）：以前整条留着，几百 MB 的大会话（图片 base64、长工具结果）每轮全量读进来、
 * 挂在扩展的闭包上直到下一轮——kernel 进程的常驻内存高水位主要是它（第三步验收的 805 MB）。
 * 一条会话一份（KernelSessions 跨轮留着，按会话号认；回退 fork 出来的新会话号重新拉）。
 */
const BRANCH_PAGE = 100;

export class DurableBranch {
  private readonly items: unknown[] = [];
  private lastId = 0;
  /** 这份拉的是哪条 durable 会话（换了就作废） */
  readonly conversationId: number;
  /** 整页整页拉（第一次拉一条大会话）时每页之后收一次垃圾：几百 MB 的原文逐页解析成垃圾，不让它们堆起来 */
  private readonly collect: (() => void) | undefined;

  constructor(conversationId = 0, collect?: () => void) {
    this.conversationId = conversationId;
    this.collect = collect;
  }

  get entries(): readonly unknown[] {
    return this.items;
  }

  async refresh(reader: Pick<HookApi, "entries">, context: Context): Promise<void> {
    let cursor: Parameters<HookApi["entries"]>[2];
    let sinceCollect = 0;
    for (;;) {
      const page = await reader.entries(
        { minEntryId: (this.lastId + 1) as EntryRecord["id"], order: "ascending" },
        BRANCH_PAGE,
        cursor,
        context,
      );
      for (const entry of page.items) {
        this.lastId = Math.max(this.lastId, entry.id);
        const piEntry = asPiEntry(entry);
        if (piEntry !== null) this.items.push(piEntry);
        // 一次拉了很多条（第一次拉一条大会话）：每 BRANCH_PAGE 条收一次垃圾（页的大小由存储定，不按页数算）
        if (++sinceCollect >= BRANCH_PAGE) {
          sinceCollect = 0;
          this.collect?.();
        }
      }
      if (page.next === undefined) return;
      cursor = page.next;
    }
  }
}

function asPiEntry(entry: EntryRecord): unknown {
  if (entry.kind === "pi.compaction") return { type: "compaction", id: String(entry.id) };
  if (entry.kind !== "pi.user" && entry.kind !== "pi.assistant" && entry.kind !== "pi.tool-result") return null;
  const message = entry.model?.[0];
  if (message === undefined) return null;
  return { type: "message", id: String(entry.id), message: slimMessage(message) };
}

/**
 * 消费方读的字段（previousPlanFrom / previousGoalFrom / findRound / ledgerEventsFromEntries / attachGoalLedger）：
 * user 的文字块与时间戳；assistant 的工具调用块（名字、id、参数）；toolResult 的 toolCallId / toolName / isError。
 * 图片、思考、回答正文、工具结果正文都不留。
 */
function slimMessage(message: Message): Record<string, unknown> {
  const base = { role: message.role, timestamp: message.timestamp };
  if (message.role === "user") {
    const content = typeof message.content === "string" ? message.content : message.content.filter((block) => block.type === "text");
    return { ...base, content };
  }
  if (message.role === "assistant") return { ...base, content: message.content.filter((block) => block.type === "toolCall") };
  if (message.role === "toolResult") return { ...base, toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError, content: [] };
  return base;
}

/**
 * 把 durable 自己写的错误结果还原成旧内核（pi-agent-core）的样子：一段原文的错误结果，不带
 * `<harness>[error] …</harness>` 诊断包装。四种：
 * - blocked：闸门的拒绝语（去掉 durable 加的 "Tool call blocked: " 前缀；pi 用 createErrorToolResult(reason)）；
 * - invalid_arguments：参数校验失败（两边都是 pi-ai validateToolArguments 的同一段文字）；
 * - tool_unavailable：模型调了没提供的工具（pi 写 "Tool <name> not found"）。
 * - aborted：被停止——pi-agent-core 对被停调用的通用说法 "Operation aborted"。
 * 被崩溃截断（interrupted / restart_limit）的不改：那是 durable 独有的恢复语义，旧内核没有对位。
 */
const BLOCKED_PREFIX = "Tool call blocked: ";

/** pi-agent-core 的 createErrorToolResult：一段原文 + 空的 details（界面的工具卡与旧内核同形：details 是 {}） */
function piError(text: string): ToolExecutionResult {
  return { output: [{ type: "text", text }], isError: true, details: {} };
}
/**
 * 被应用退出 / 崩溃打断的工具调用，给模型的结果如实说清它可能处在什么状态（旧内核没有这两种：它退出时不停命令、
 * 重启后不续跑，旧内核路径一个字不改）。两种都以固定的方括号开头，视图层据此认出「崩溃后补的结果」（INTERRUPTED_BY_CRASH）。
 * - 崩溃 / 强杀：kernel 下次打开库时才把在跑的调用结掉——命令可能没跑、跑了一半，也可能（孤儿进程）自己跑完了；
 * - 正常退出：退出时把命令停掉了——它确实没跑完，但停之前可能已经做了一部分。
 * 停下之前已经拿到的输出照样带上。
 */
export const INTERRUPTED_BY_CRASH =
  "[Interrupted by an app crash] This tool call was still running when the app quit unexpectedly (crash or force quit). It may not have run, may have run partially, or may have finished on its own. Check the actual state before doing it again.";
const STOPPED_BY_QUIT =
  "[Stopped when the app quit] This tool call was stopped because the app was quitting; it did not finish, though it may have done part of its work. Check the actual state before doing it again.";

/** durable 结掉一次调用时的诊断码：被停（aborted）、重启打断（interrupted）、重启时还没开始（abandoned） */
const CUT_OFF = new Set(["aborted", "interrupted", "abandoned"]);

export function interruptedResult(kind: "crash" | "quit", result: ToolExecutionResult): ToolExecutionResult | undefined {
  if (!(result.diagnostics ?? []).some((diagnostic) => CUT_OFF.has(diagnostic.code ?? ""))) return undefined;
  const output = (result.output ?? []).flatMap((block) => (block.type === "text" && block.text !== "" ? [block.text] : [])).join("\n");
  const note = kind === "crash" ? INTERRUPTED_BY_CRASH : STOPPED_BY_QUIT;
  return piError(output === "" ? note : `${note}\n\nOutput before it was cut off:\n${output}`);
}

export function unwrapHarnessError(call: { name: string }, result: ToolExecutionResult, bashTotals?: BashOutputTotals): ToolExecutionResult | undefined {
  for (const diagnostic of result.diagnostics ?? []) {
    if (diagnostic.code === "blocked") {
      const reason = diagnostic.message.startsWith(BLOCKED_PREFIX) ? diagnostic.message.slice(BLOCKED_PREFIX.length) : diagnostic.message;
      return piError(reason);
    }
    if (diagnostic.code === "invalid_arguments") return piError(diagnostic.message);
    if (diagnostic.code === "tool_unavailable") return piError(`Tool ${call.name} not found`);
    // 被停止（用户点停止、立即发送抢跑）：durable 在工具自己报错之前就结了这次调用。旧内核的 bash 这时报「已经打出的输出 + 空一行 +
    // Command aborted」（pi 0.84.3 core/tools/bash.js 的 appendStatus），durable 把停下之前的输出留在 result.output 里，照旧拼出来；
    // 别的工具用 pi-agent-core 对被停调用的通用说法 "Operation aborted"。输出超长时同样截尾、接截断提示（legacyBashText）
    if (diagnostic.code === "aborted") {
      if (call.name !== "bash") return piError("Operation aborted");
      const output = (result.output ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      return piError(legacyBashText(output, bashTotals, fullOutputPathOf(result), "Command aborted", ""));
    }
  }
  return undefined;
}

/** 内建四件（新内核自带的实现）：结果文字要还原成旧内核的样子 */
const LEGACY_RESULT_TOOLS = new Set(["bash", "edit", "read", "write"]);

/**
 * 内建四件的结果还原成旧内核（pi-coding-agent 0.84.3）的写法——模型与界面看到的都是这一份（durable 存的就是 afterTool 改过的）。
 * 新内核自带的 bash / read / edit / write 把退出码、超时、截断、续读提示、读图说明写成诊断（durable 渲染成结尾的
 * `<harness>[error|warn|info] …</harness>` 块）；旧内核是正文后面空一行接一句：
 * - error 级原样（「Command exited with code 3」），info / warn 级包一层方括号（「[2 more lines in file. Use offset=3 to continue.]」）；
 * - 读图：说明在图前面一段文字「Read image file [image/png]」，缩放说明是旧版的「[Image: original WxH, displayed at WxH. …]」；
 * - read 的文件不存在：旧版先 access 再读，报的是「ENOENT: …, access '…'」；
 * - write 成功：旧版带「字节数」「Successfully wrote N bytes to …」（旧版数的其实是字符串长度 content.length，照旧）；
 *   bash 整段照旧版拼（legacyBashResult：截断提示「[Showing lines A-B of N. Full output: …]」、没有输出是「(no output)」）。
 * 措辞对不上的（edit 的错误码）照新内核的原文、去掉标签，见报告「预期不同」。
 */
export function legacyBuiltinResult(
  call: { name: string; arguments: unknown },
  result: ToolExecutionResult,
  bashTotals?: BashOutputTotals,
): ToolExecutionResult | undefined {
  if (!LEGACY_RESULT_TOOLS.has(call.name)) return undefined;
  if (call.name === "bash") return legacyBashResult(result, bashTotals);
  const diagnostics = result.diagnostics ?? [];
  const output = result.output ?? [];
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const texts = output.flatMap((block) => (block.type === "text" ? [block.text] : []));
  const images = output.filter((block) => block.type === "image");
  if (diagnostics.length === 0) {
    if (call.name === "write" && result.isError !== true && typeof args["content"] === "string" && texts.length === 1) {
      const match = /^Successfully wrote to ([\s\S]*)$/.exec(texts[0] ?? "");
      if (match !== null) return { ...result, output: [{ type: "text", text: `Successfully wrote ${args["content"].length} bytes to ${match[1]}` }] };
    }
    if (call.name === "bash" && result.isError !== true && output.length === 0) return { ...result, output: [{ type: "text", text: "(no output)" }] };
    return undefined;
  }
  const notes: string[] = [];
  let imageNote: string | undefined;
  for (const diagnostic of diagnostics) {
    let message = diagnostic.message;
    if (call.name === "read" && diagnostic.code === "image") {
      const head = /^Read image file \[([^\]]+)\]\.\s*([\s\S]*)$/.exec(message);
      if (head !== null) {
        const hints = (head[2] ?? "").replace(
          /Resized from (\d+)x(\d+) to (\d+)x(\d+)\. Multiply coordinates by ([\d.]+) to map them to the original\./,
          "[Image: original $1x$2, displayed at $3x$4. Multiply coordinates by $5 to map to original image.]",
        ).trim();
        imageNote = hints === "" ? `Read image file [${head[1]}]` : `Read image file [${head[1]}]\n${hints}`;
        continue;
      }
    }
    if (call.name === "read" && diagnostic.severity === "error") message = message.replace(/^(ENOENT: no such file or directory), open '/, "$1, access '");
    notes.push(diagnostic.severity === "error" ? message : `[${message}]`);
  }
  const body = texts.join("\n");
  const tail = notes.join("\n");
  const text = tail === "" ? body : body === "" ? tail : `${body}\n\n${tail}`;
  const blocks: ToolExecutionResult["output"] = [
    ...(imageNote === undefined ? [] : [{ type: "text" as const, text: imageNote }]),
    ...(text === "" && imageNote !== undefined ? [] : [{ type: "text" as const, text }]),
    ...images,
  ];
  const { diagnostics: _dropped, ...rest } = result;
  return { ...rest, output: blocks };
}

/** bash 的完整输出文件（durable 的 full_output 诊断「Full output: 路径」） */
function fullOutputPathOf(result: ToolExecutionResult): string | undefined {
  const diagnostic = (result.diagnostics ?? []).find((item) => item.code === "full_output");
  return diagnostic === undefined ? undefined : diagnostic.message.replace(/^Full output: /, "");
}

/**
 * bash 的结果照旧内核拼（legacyBashText）：退出码 / 超时 / 出错是状态行，完整输出文件进截断提示；
 * 别的诊断（不该有，有就照通用写法）接在最后。durable 的截断诊断不会到这里（它在 afterTool 之后才加，且只在输出没被改时加）。
 */
function legacyBashResult(result: ToolExecutionResult, totals: BashOutputTotals | undefined): ToolExecutionResult {
  const diagnostics = result.diagnostics ?? [];
  const window = (result.output ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  const exit = diagnostics.find((item) => item.code === "exit_code");
  const failure = diagnostics.find((item) => item.severity === "error" && item.code !== "exit_code");
  const others = diagnostics.filter((item) => item !== exit && item !== failure && item.code !== "full_output");
  const status = failure?.message ?? exit?.message;
  let text = legacyBashText(window, totals, fullOutputPathOf(result), status, failure === undefined ? "(no output)" : "");
  if (others.length > 0) text += `\n${others.map((item) => (item.severity === "error" ? item.message : `[${item.message}]`)).join("\n")}`;
  const { diagnostics: _dropped, ...rest } = result;
  return { ...rest, output: [{ type: "text", text }] };
}

/**
 * 计划闸门的「按调用顺序」包装。旧内核里 pi 在执行前**按调用顺序**逐个过 tool_call 钩子：一批里 update_plan 决定停，
 * 排在它后面的调用被拦、排在它前面的不受影响，下一批（同一轮里模型若还调工具）照样被拦。durable 把一批的工具任务
 * 一起建、并发跑，beforeTool 的先后不保证。所以不靠钩子的先后：每次判定都把这一批里排在本调用之前的调用按顺序
 * 重放一遍**同一个** createPlanGate（它对 update_plan 只改 stopping、不拦；对别的只读 stopping），起点是上一批全部
 * 重放完的状态。重放是确定的：同一批的调用、同一份叶子路径，算出来的 stopping 与旧内核按序判的一致。
 */
export class PlanRoundGate {
  private readonly gate: (event: ToolCallLike) => { block: true; reason: string } | null;
  private readonly state: { stopping: boolean };
  private roundKey: string | undefined;
  private roundStart = false;
  private roundCalls: ToolCallLike[] = [];

  constructor(gate: (event: ToolCallLike) => { block: true; reason: string } | null, state: { stopping: boolean }) {
    this.gate = gate;
    this.state = state;
  }

  check(event: ToolCallLike, branch: readonly unknown[]): { block: true; reason: string } | null {
    const round = findRound(branch, event.toolCallId);
    if (round === null) return this.gate(event);
    if (round.key !== this.roundKey) {
      // 新的一批开始：上一批已全部结束，把它按顺序完整重放一遍得到它结束时的状态，作为这一批的起点
      if (this.roundKey !== undefined) {
        this.state.stopping = this.roundStart;
        for (const call of this.roundCalls) this.gate(call);
      }
      this.roundKey = round.key;
      this.roundStart = this.state.stopping;
      this.roundCalls = round.calls;
    }
    this.state.stopping = this.roundStart;
    for (const call of round.calls) {
      if (call.toolCallId === event.toolCallId) break;
      this.gate(call);
    }
    return this.gate(event);
  }
}

/** 叶子路径里含这个调用的那条 assistant 消息：它的 id 与全部调用（按调用顺序） */
function findRound(branch: readonly unknown[], callId: string): { key: string; calls: ToolCallLike[] } | null {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index] as { id?: unknown; message?: { role?: unknown; content?: unknown } };
    if (entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
    const calls = (entry.message.content as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }[])
      .filter((block) => block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string")
      .map((block) => ({
        toolCallId: block.id as string,
        toolName: block.name as string,
        input: (typeof block.arguments === "object" && block.arguments !== null ? block.arguments : {}) as Record<string, unknown>,
      }));
    if (calls.some((call) => call.toolCallId === callId)) return { key: String(entry.id ?? index), calls };
  }
  return null;
}

/** 一个等着被放行的承诺（ToolRounds 用） */
type Gate = { promise: Promise<void>; open: () => void };
function gate(): Gate {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/**
 * 一批工具调用的「准备」与「执行」节奏，复刻 pi-agent-core 的 executeToolCalls：
 * - **准备按调用顺序**：pi 逐个跑 tool_execution_start → 参数校验 → tool_call 钩子（闸门、快照跟踪的 before），
 *   前一个判完下一个才开始——快照的 before 读的是这一批谁都还没动手时的盘。
 * - **并行批：全部准备完才一起执行**（executeToolCallsParallel 先 prepare 完整个循环，再 Promise.all 执行）；
 *   顺序批（有 executionMode: sequential 的工具）：准备一个执行一个。
 * durable 把一批的工具任务一起建、并发跑，这些先后它不保证，所以在 beforeTool 与工具的 execute 里各等一下。
 * 「准备完」的信号：beforeTool 判完（放行或拒绝），或调用根本没走到 beforeTool（工具不存在、参数不对——
 * durable 直接写错误结果，视图看到结果条目时报 settled），所以不会有谁永远等不到。
 */
export class ToolRounds {
  private readonly prepared = new Map<string, Gate>();
  private readonly rounds = new Map<string, { calls: string[]; sequential: boolean }>();

  private gateOf(callId: string): Gate {
    let found = this.prepared.get(callId);
    if (found === undefined) {
      found = gate();
      this.prepared.set(callId, found);
    }
    return found;
  }

  /** 记下一批（从叶子路径找到的回答里的全部调用，按调用顺序）；sequential = 这一批按顺序跑 */
  noteRound(calls: readonly string[], sequential: boolean): void {
    for (const callId of calls) this.rounds.set(callId, { calls: [...calls], sequential });
  }

  /** beforeTool 开头：等这一批里排在前面的调用都准备完 */
  async beforePrepare(callId: string, context: Context): Promise<void> {
    const round = this.rounds.get(callId);
    if (round === undefined) return;
    const earlier = round.calls.slice(0, round.calls.indexOf(callId));
    await awaitWithContext(Promise.all(earlier.map((id) => this.gateOf(id).promise)), context);
  }

  /** 准备完（beforeTool 判完 / 调用没走到 beforeTool 就有了结果） */
  settled(callId: string): void {
    this.gateOf(callId).open();
  }

  /** 工具 execute 开头：并行批等整批都准备完 */
  async beforeExecute(callId: string, signal: AbortSignal | undefined): Promise<void> {
    const round = this.rounds.get(callId);
    if (round === undefined || round.sequential) return;
    const all = Promise.all(round.calls.map((id) => this.gateOf(id).promise));
    if (signal === undefined) return all.then(() => undefined);
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      void all.then(() => resolve());
    });
  }
}

/**
 * 一轮里外面要插手的几处（kernel-session.ts 给；测试缺省）：
 * - toolStart / toolUpdate：给视图适配层报工具开始（闸门之前）与流式输出；
 * - toolAllowed：闸门放行之后（文件快照跟踪记「改之前」，旧内核 tracker.noteAllowed 的同一个时点）；
 * - rounds：一批工具的准备 / 执行节奏（见 ToolRounds）。
 */
export interface TurnObserver {
  toolStart?: (callId: string, name: string, args: unknown) => void;
  toolUpdate?: (callId: string, name: string, partialResult: unknown) => void;
  toolAllowed?: (callId: string, name: string, input: unknown) => Promise<void>;
  rounds?: ToolRounds;
  /** 跨轮留着的这条会话的瘦条目（缺席 = 这一轮自己从头拉一份） */
  branch?: DurableBranch;
  /** 停下这一轮（与用户点「停止」同一条链）：电脑使用每轮预算的硬限用它（旧内核的 abortCycle） */
  abortTurn?: () => void;
}

/** 这一轮装进 durable 的东西（测试直接看它） */
export interface AssembledTurn {
  extension: Extension;
  /** 发给模型的工具名，按发出顺序 */
  toolNames: string[];
  /** 激活顺序（pi 基础提示里工具小节的顺序） */
  activeNames: string[];
  /** 发给模型的系统提示全文（各段按 `\n\n` 拼接后） */
  systemPrompt: string;
  /** 上下文面板「规则与说明」的清单（旧内核 before_agent_start 现场组装、每轮推一次的同一份） */
  inventory: ContextRulesInventory;
}

/**
 * 按开轮命令装配这一轮（不提交、不跑模型）。`previousTools` 是模型此前看到的工具清单（durable 回放出来的）。
 */
export async function assembleTurn(
  command: KernelTurnCommand,
  runtime: KernelTurnRuntime,
  target: KernelTurnTarget,
  previousTools: readonly Tool[],
  wire: TurnWire,
  memoryTurn: number,
  observer: TurnObserver = {},
): Promise<AssembledTurn> {
  const flags = turnToolFlags(command);
  const rounds = observer.rounds ?? new ToolRounds();
  const branch = observer.branch ?? new DurableBranch(target.conversation.id);
  const planOptions: PlanToolOptions = {
    planFirst: command.planFirst === true,
    branch: () => branch.entries,
    state: { stopping: false },
  };
  const planGate = new PlanRoundGate(createPlanGate(planOptions), planOptions.state);
  // 工具闸门一轮一份：电脑使用的每轮预算计数跨这一轮的全部调用（口径见 shared/computer-guard.ts），硬限（第 91 次 /
  // 满 20 分钟）停下这一轮，与「停止」同一条链，**不关沙箱**。预算只在电脑使用工具组真的注册时挂上
  // 硬限这一次调用要先以「被拒 + 硬限说明」落定（旧内核：闸门先 abortCycle 再返回 block，pi 把 block 的理由写成这次调用的结果，
  // 模型下一次读到的是那句说明），再停轮——当场停轮的话 durable 把这次调用结成「被停止」，硬限说明就丢了。
  // 所以闸门只记下「要停」，这次调用的结果落定之后（afterTool）再停
  let hardLimitHit = false;
  const stopAfter = new Set<string>();
  const gate = createToolCallGate(
    command.protectedPaths,
    command.cwd,
    flags.computerUse.tools
      ? {
          abort: (reason: string) => {
            hardLimitHit = true;
            console.warn(`[computer-use] 预算硬限中断 ${command.sessionId}: ${reason}`);
          },
        }
      : undefined,
  );
  // MCP：与旧内核同一个 hub 语义（按工作区分片、ensure 幂等、连不上不拦开轮）
  const mcpScope = command.workspaceId ?? "";
  await runtime.mcpHub.ensure(mcpScope, command.mcpServers, command.workspaceId === null ? "" : command.cwd);
  runtime.send({ type: "mcp", servers: runtime.mcpHub.describe() });
  const mcpTools = runtime.mcpHub.toolsFor(mcpScope);

  const resources = await loadPiResources({ cwd: command.cwd, skillsDirs: command.skillsDirs, resolveShellPath: runtime.resolveShellPath });
  const definitions = [
    ...createTurnTools({
      command,
      flags,
      broker: runtime.broker,
      mcpTools,
      planOptions,
      branch: () => branch.entries,
      attachedImages: () => wire.attachedImages(),
      memoryTurn: () => memoryTurn,
      replyLang: () => wire.replyLang(),
    }),
  ];
  // bash 每次调用的整段输出总量（工具包装层记，afterTool 拼截断提示时读走）
  const bashOutput = new Map<string, BashOutputTotals>();
  const scope: DurableToolScope = {
    cwd: command.cwd,
    autoResizeImages: resources.builtinOptions.autoResizeImages,
    model: () => target.model,
    thinkingLevel: () => command.thinkingLevel,
    providerSessionId: () => target.providerSessionId,
    beforeExecute: (callId: string, signal: AbortSignal | undefined) => rounds.beforeExecute(callId, signal),
    ...(observer.toolUpdate === undefined ? {} : { onUpdate: observer.toolUpdate }),
    bashOutput,
  };
  // 内建四件是新内核自带的实现（外面包一层 Orbita 的环境、路径折算与 PDF 指路）；其余是 Orbita 自己的工具，薄翻译一层
  const registrations = [
    ...builtinTools(command.cwd, { ...resources.builtinOptions, ...(runtime.tagCommand === undefined ? {} : { tagCommand: runtime.tagCommand }) }, scope),
    ...definitions.map((definition) => toDurableTool(definition, scope)),
  ];
  const byName = new Map(registrations.map((tool) => [tool.name, tool]));
  const activeNames = loadoutOrder(
    previousTools.map((tool) => tool.name),
    registrations.map((tool) => tool.name),
  );
  const active = activeNames.flatMap((name) => {
    const tool = byName.get(name);
    return tool === undefined ? [] : [tool];
  });
  const toolNames = offeredOrder(previousTools, active.map((tool) => toToolDeclaration(tool)));
  const byTool = new Map(active.map((tool) => [tool.name, tool]));
  const tools = toolNames.flatMap((name) => {
    const tool = byTool.get(name);
    return tool === undefined ? [] : [tool];
  });

  const piBase = resources.basePrompt(activeNames, definitions);
  const segments = orbitaSystemSegments({
    piBase: adaptSystemPrompt(piBase),
    role: flags.role,
    workspace: command.workspaceId === null ? null : { name: command.workspaceName },
    cwd: command.cwd,
    directories: command.directories,
    gitAttribution: command.gitAttribution ?? true,
    attributionLanguage: command.attributionLanguage,
    intentGuideline: command.intent !== undefined,
    memoryToolsGuideline: flags.memoryTools,
    longTaskAutomationGuideline: flags.automationTools,
    subAgentsGuideline: flags.subAgentTools,
    // 替哪个子智能体干活（指名派活的子会话）：主进程每轮现读档案带来；它的职能进系统提示
    ...("subAgent" in command && command.subAgent !== undefined ? { subAgent: command.subAgent } : {}),
    // 工具没注册就不讲它们（出网、预算两段吃这同一个判定）
    computerUse: flags.computerUse.tools ? command.computerUse : undefined,
  });
  // 空段（Git 标识关了）不渲染：与 joinSystemPrompt 滤掉空串同效
  const sections = segments.map((segment) => section(segment.name, () => (segment.text === "" ? undefined : segment.text), { tag: false }));

  const extension = defineExtension({
    name: sessionExtensionName(command.sessionId),
    tools,
    sections,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          await branch.refresh(api, context);
          const round = findRound(branch.entries, call.id);
          if (round !== null) {
            rounds.noteRound(
              round.calls.map((each) => each.toolCallId),
              round.calls.some((each) => byTool.get(each.toolName)?.executionMode === "sequential"),
            );
          }
          // 按调用顺序准备（pi 的节奏）：前面的调用判完才轮到这一个；判完（放行 / 拒绝 / 抛错）都要放下一个
          await rounds.beforePrepare(call.id, context);
          try {
            observer.toolStart?.(call.id, call.name, call.arguments);
            // 闸门原地改入参（超时下限）：给它一份拷贝，改了就回传新参数
            const input = JSON.parse(JSON.stringify(call.arguments)) as Record<string, unknown>;
            const event: ToolCallLike = { toolCallId: call.id, toolName: call.name, input };
            const held = planGate.check(event, branch.entries);
            if (held !== null) return held.block === true ? { block: held.reason ?? "" } : undefined;
            hardLimitHit = false;
            const verdict = gate(event);
            if (hardLimitHit) stopAfter.add(call.id);
            if (verdict.block === true) return { block: verdict.reason ?? "Tool execution was blocked" };
            // 放行之后记「改之前」（拒掉的调用不执行，记了是假账）——与旧内核 noteAllowed 同一个时点、同一份入参
            await observer.toolAllowed?.(call.id, call.name, input);
            return JSON.stringify(input) === JSON.stringify(call.arguments) ? undefined : { arguments: input as JsonObject };
          } finally {
            rounds.settled(call.id);
          }
        },
        afterTool: (call, result) => {
          const totals = bashOutput.get(call.id);
          bashOutput.delete(call.id);
          const replaced =
            (runtime.quitting?.() === true ? interruptedResult("quit", result) : undefined) ??
            unwrapHarnessError(call, result, totals) ??
            legacyBuiltinResult(call, result, totals);
          return replaced;
        },
      }),
      hook(GenerationTask, {
        // 电脑使用硬限：这一批工具全部落定（硬限那次已经以说明落定）之后才停这一轮（与「停止」同一条链）
        afterTools: () => {
          if (stopAfter.size === 0) return;
          stopAfter.clear();
          observer.abortTurn?.();
        },
        beforeRequest: async (request, api, context) => {
          await branch.refresh(api, context);
          return { messages: await wire.transform(request.messages, () => branch.entries, context) };
        },
      }),
    ],
  });
  // 规则清单：与旧内核同一个 buildRulesInventory、同一组原料（pi 基底单独计，不进 segments）
  const inventory = buildRulesInventory({
    agentsFiles: resources.agentsFiles,
    skills: resources.skills,
    basePrompt: piBase,
    segments: segments.filter((segment) => segment.name !== "pi-base").map((segment) => ({ id: segment.name, text: segment.text })),
    agentDir: resources.agentDir,
  });
  return { extension, toolNames, activeNames, systemPrompt: segments.map((segment) => segment.text).filter((text) => text !== "").join("\n\n"), inventory };
}

/**
 * 模型此前看到的工具声明：会话上下文里 pi.system 条目回放出来的；这条会话在新内核里还没发过请求（刚迁来）时，
 * 用迁移时从旧本子 system 记录回放出的那份。
 */
/**
 * 开轮要从上下文里取的两样（取完就放手——大会话的上下文带着全部原图，留着过整轮等于多一份常驻）：
 * 本轮轮号（按用户消息计，1 起；与旧内核 echoAndPrompt 同口径：模型上下文里的 user 消息，不数压缩摘要与扩展消息）、
 * 上下文里的系统消息（回放模型此前看到的工具清单）。
 */
export interface ContextDigest {
  memoryTurn: number;
  systemMessages: Message[];
}

export function digestContext(view: Pick<ContextView, "entries" | "contributions" | "messages">): ContextDigest {
  // 进上下文的扩展消息（撤销 / 挪工作区的告知、迁来的 pi custom 消息）在 durable 里是 user 角色，旧内核不把它们算进轮号：
  // 按条目种类认出来、还原成 custom，再数 user
  const customs = new Set<string>();
  view.entries.forEach((entry, index) => {
    if (entry.kind !== LEGACY_KINDS.custom) return;
    for (const message of view.contributions[index] ?? []) customs.add(messageSignature(message));
  });
  const { messages } = view;
  return {
    memoryTurn: liftMessages(messages, customs).filter((message) => (message as { role?: unknown }).role === "user").length + 1,
    systemMessages: messages.filter((message) => message.role === "system"),
  };
}

export function previousTools(messages: readonly Message[], wire: Pick<TurnWire, "legacyTools">): Tool[] {
  const own = getCurrentTools([...messages]);
  return own.length > 0 ? own : [...wire.legacyTools];
}

/**
 * 一轮里提交之前 / 之后外面要做的事（kernel-session.ts 给；测试缺省）：
 * - observer：见 TurnObserver；
 * - echo：这一句要提交了（附图已缩放）——kernel-session 在这里回显、跑意图闸门；返回 null = 这一轮不提交
 *   （停止 / 闸门取消），返回字符串 = 实际发给模型的正文（意图注入块 + 原话）；
 * - admitted：这一句已被 durable 收下（发 phase turn 用，旧内核的 agent_start）。
 */
export interface TurnHooks {
  /** 开轮前已经从上下文里取好的三样（见 ContextDigest）；缺席 = runTurn 自己读一次 */
  digest?: ContextDigest;
  observer?: TurnObserver;
  echo?: (images: Awaited<ReturnType<typeof preparePromptImages>>, promptText: string) => Promise<string | null>;
  admitted?: () => void;
  /** 这一轮的规则清单（上下文面板）装配好了 */
  inventory?: (inventory: ContextRulesInventory) => void;
}

export type TurnOutcome = { status: "done" | "unanswered" | "skipped"; reason?: string };

/**
 * 跑一轮：装配 → 装扩展 → 配会话的 agent → 提交这一句 → 等会话空闲。
 * 模型、思考档、cwd 每轮都随命令写进会话的 agent（与旧内核「每轮显式给，不退全局配置」同一条纪律）。
 *
 * **等到会话空闲，而不是只等这一句的结局**：父会话的插话（steer）在这一轮回答之后才放进来时，durable 用它再开一个 run；
 * 旧内核里 pi 的 agent-loop 在同一次 prompt() 里接着处理它——对界面都是「这一轮还没完」，phase idle 要等它们都结束。
 */
export async function runTurn(
  command: KernelTurnCommand,
  runtime: KernelTurnRuntime,
  target: KernelTurnTarget,
  compaction: NonNullable<Parameters<Conversation["configure"]>[0]["compaction"]>,
  hooks: TurnHooks = {},
): Promise<TurnOutcome> {
  const context = BACKGROUND_CONTEXT;
  const wire = await TurnWire.open(target.conversation, command.attachmentsDir, context);
  // 开轮时 kernel-session 读上下文推用量时顺手取好了（hooks.digest）；没给（测试）就自己读一次。只取三样就放手
  let digest: ContextDigest;
  if (hooks.digest !== undefined) digest = hooks.digest;
  else digest = digestContext(await target.conversation.context(context));
  const { memoryTurn } = digest;
  const offered = previousTools(digest.systemMessages, wire);
  const assembled = await assembleTurn(command, runtime, target, offered, wire, memoryTurn, hooks.observer);
  target.registry.install(assembled.extension);
  try {
    return await runInstalled(command, runtime, target, compaction, hooks, assembled, wire, memoryTurn);
  } finally {
    // 这一轮的扩展（工具、钩子、它们闭包里的这一轮的对象）这一轮结束就卸掉，不挂到下一轮才被换掉：
    // 会话闲着时 kernel 进程不该还拉着上一轮的东西（registry 是库级的，换轮时同名替换）
    target.registry.uninstall(assembled.extension);
  }
}

async function runInstalled(
  command: KernelTurnCommand,
  runtime: KernelTurnRuntime,
  target: KernelTurnTarget,
  compaction: NonNullable<Parameters<Conversation["configure"]>[0]["compaction"]>,
  hooks: TurnHooks,
  assembled: AssembledTurn,
  wire: TurnWire,
  memoryTurn: number,
): Promise<TurnOutcome> {
  const context = BACKGROUND_CONTEXT;
  const turnCommand = command;
  hooks.inventory?.(assembled.inventory);
  await target.conversation.configure(
    {
      model: { provider: target.model.provider, modelId: target.model.id },
      thinkingLevel: turnCommand.thinkingLevel,
      cwd: turnCommand.cwd,
      compaction,
      extensions: [assembled.extension],
    },
    context,
  );
  let submission: Submission;
  {
    // 用户这一句：正文（粘贴块、文件引用拼进去，与旧内核同一个 composePromptText）+ 附图（同一个缩放）
    const images = await preparePromptImages(command.images);
    await wire.notePromptImages(images, command.attachmentsDir, context);
    // 轮前记忆召回（与旧内核同一个函数）：召回块不拼进原话，首个请求时由 beforeRequest 挂到这一句上
    wire.memory.pending =
      command.sessionMemory === true
        ? await recallMemories(
            runtime.broker,
            command.sessionId,
            command.text,
            memoryTurn,
            { workspaceId: command.workspaceId, cwd: command.cwd },
            !isChildSession(command),
          )
        : null;
    // 附图张数（第 4 个参数有默认值 0，漏传不报错）：有图时正文后跟一行顺序说明，模型据此把「[图 N]」对上第 N 张（b28d54e93）
    const promptText = composePromptText(command.text, command.pasted ?? [], command.files ?? [], images.length);
    const text = hooks.echo === undefined ? promptText : await hooks.echo(images, promptText);
    if (text === null) return { status: "skipped" };
    submission = await target.conversation.submit({ type: "input", content: [{ type: "text", text }, ...forModel(images)] }, context);
  }
  hooks.admitted?.();
  const settled = await submission.wait(context);
  await target.conversation.waitForIdle(context);
  return settled.status === "done" ? { status: "done" } : { status: "unanswered", ...("reason" in settled ? { reason: String(settled.reason) } : {}) };
}
