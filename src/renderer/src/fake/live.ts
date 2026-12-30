/**
 * 假后端的「活」的部分：把罐头回复编成一串带时刻的 agent 事件（形状照录像里真 agent 的事件），
 * 以及按时刻把事件推给订阅者的调度器。编排是纯函数（scenario.test.ts 测），调度器只管计时器。
 */
import type {
  AssistantTranscriptItem,
  JsonValue,
  ModelRef,
  ToolTranscriptItem,
  TranscriptItem,
  TranscriptProgress,
  Usage,
} from "@earendil-works/pi-protocol";
import type { AgentEvent } from "@shared/agent-ipc";
import type { ReplyMessage, TimedEvent } from "./scenario.ts";

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** 流式节拍：每帧多少字、隔多久（真模型约 40 tok/s，这里让「在流」看得见） */
const CHUNK_CHARS = 14;
const CHUNK_MS = 45;

function chunks(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += CHUNK_CHARS) out.push(text.slice(i, i + CHUNK_CHARS));
  return out;
}

export interface ReplyTimeline {
  /** at = 相对发送那一刻的毫秒 */
  events: TimedEvent[];
  /** 这一轮落盘的条目（用户那条 + 每条终态消息 / 工具结果），重读会话时接在 transcript 后面 */
  items: TranscriptItem[];
  /** 整轮多长（最后一条 phase idle 的时刻） */
  durationMs: number;
}

export interface ReplyInput {
  sessionId: string;
  text: string;
  model: ModelRef;
  /** 发送时刻（epoch 毫秒）：条目的 timestamp 从它起算 */
  now: number;
  messages: readonly ReplyMessage[];
  /** id 生成器（测试里给确定的） */
  newId: () => string;
}

/**
 * 一轮：用户回显 → phase turn → 每条消息（思考 / 正文 / 工具调用逐帧流出，工具开跑、落结果）→ phase idle。
 * 事件序列照录像里真 agent 的顺序：item_started（空内容）→ item_updated 加一个空块 → assistant_delta 若干
 * → item_updated（完整）→ item_finished；工具条目 item_started(running) → item_finished(complete)。
 */
export function replyTimeline(input: ReplyInput): ReplyTimeline {
  const { sessionId, model, now, newId } = input;
  const events: TimedEvent[] = [];
  const items: TranscriptItem[] = [];
  let at = 0;
  const progress = (p: TranscriptProgress): void => {
    events.push({ at, event: { type: "progress", sessionId, progress: p } });
  };
  const user: TranscriptItem = { id: newId(), role: "user", content: [{ type: "text", text: input.text }], timestamp: now };
  progress({ type: "item_started", item: user });
  items.push(user);
  at += 5;
  events.push({ at, event: { type: "phase", sessionId, phase: "turn" } });

  input.messages.forEach((message, index) => {
    const id = newId();
    const base = { id, role: "assistant" as const, model, timestamp: now + at };
    const content: AssistantTranscriptItem["content"] = [];
    progress({ type: "item_started", item: { ...base, content: [], usage: ZERO_USAGE, status: "streaming" } });
    at += message.pauseMs ?? 600;
    const stream = (kind: "text" | "thinking", text: string): void => {
      const contentIndex = content.length;
      content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
      progress({ type: "item_updated", item: { ...base, content: structuredClone(content), usage: ZERO_USAGE, status: "streaming" } });
      for (const piece of chunks(text)) {
        progress({ type: "assistant_delta", messageId: id, contentIndex, kind, delta: piece });
        at += CHUNK_MS;
      }
      content[contentIndex] = kind === "text" ? { type: "text", text } : { type: "thinking", thinking: text };
    };
    if (message.think !== undefined) stream("thinking", message.think);
    if (message.say !== undefined) stream("text", message.say);
    const tool = message.tool;
    const toolCallId = `call_fake_${index}_${id.slice(0, 8)}`;
    if (tool !== undefined) {
      content.push({ type: "toolCall", toolCallId, toolName: tool.name, input: tool.input });
      progress({ type: "assistant_delta", messageId: id, contentIndex: content.length - 1, kind: "toolCall", delta: JSON.stringify(tool.input) });
      at += 20;
    }
    const output = Math.max(1, Math.round((message.think?.length ?? 0) / 4 + (message.say?.length ?? 0) / 4));
    const usage: Usage = { ...ZERO_USAGE, input: 4200 + index * 300, output, totalTokens: 4200 + index * 300 + output };
    progress({ type: "item_updated", item: { ...base, content: structuredClone(content), usage, status: "streaming" } });
    const finished: AssistantTranscriptItem = {
      ...base,
      content: structuredClone(content),
      usage,
      status: "complete",
      stopReason: tool !== undefined ? "toolUse" : "stop",
    };
    progress({ type: "item_finished", item: finished });
    items.push(finished);
    events.push({ at, event: { type: "stats", sessionId, stats: statsFor(usage) } });
    if (tool !== undefined) {
      const toolBase = { id: newId(), role: "tool" as const, toolCallId, toolName: tool.name, input: tool.input, timestamp: now + at };
      progress({ type: "item_started", item: { ...toolBase, content: [], status: "running", isError: false } });
      at += tool.runMs ?? 500;
      const result: ToolTranscriptItem =
        tool.isError === true
          ? { ...toolBase, content: [{ type: "text", text: tool.output }], ...detailsOf(tool.details), status: "error", isError: true }
          : { ...toolBase, content: [{ type: "text", text: tool.output }], ...detailsOf(tool.details), status: "complete", isError: false };
      progress({ type: "item_finished", item: result });
      items.push(result);
      at += 10;
    }
  });
  at += 5;
  events.push({ at, event: { type: "phase", sessionId, phase: "idle" } });
  return { events, items, durationMs: at };
}

function detailsOf(details: JsonValue | undefined): { details?: JsonValue } {
  return details === undefined ? {} : { details };
}

function statsFor(usage: Usage): Extract<AgentEvent, { type: "stats" }>["stats"] {
  return {
    tokens: { input: usage.input, output: usage.output, cacheRead: 0, cacheWrite: 0, total: usage.totalTokens },
    cost: 0,
    contextUsage: { tokens: usage.totalTokens, contextWindow: 128_000, percent: (usage.totalTokens / 128_000) * 100 },
  };
}

/**
 * 按时刻推事件。每条会话一组计时器，停一轮（abort）只清那一组。
 */
export class LiveClock {
  private readonly timers = new Map<string, Set<ReturnType<typeof setTimeout>>>();
  private readonly emit: (event: AgentEvent) => void;

  constructor(emit: (event: AgentEvent) => void) {
    this.emit = emit;
  }

  /** at ≤ 0 的立即同步发（按原顺序），其余到点发；onDone 在最后一条发完后调 */
  play(key: string, events: readonly TimedEvent[], onDone?: () => void): void {
    const set = this.timers.get(key) ?? new Set();
    this.timers.set(key, set);
    let lastAt = 0;
    for (const { at, event } of events) {
      lastAt = Math.max(lastAt, at);
      if (at <= 0) {
        this.emit(event);
        continue;
      }
      const timer = setTimeout(() => {
        set.delete(timer);
        this.emit(event);
      }, at);
      set.add(timer);
    }
    if (onDone !== undefined) {
      const timer = setTimeout(() => {
        set.delete(timer);
        onDone();
      }, lastAt + 1);
      set.add(timer);
    }
  }

  stop(key: string): void {
    for (const timer of this.timers.get(key) ?? []) clearTimeout(timer);
    this.timers.delete(key);
  }

  busy(key: string): boolean {
    return (this.timers.get(key)?.size ?? 0) > 0;
  }
}
