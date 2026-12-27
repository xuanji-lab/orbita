/**
 * 互联电脑上的执行器的本体：没有主进程，回合引擎（runtime.ts）的事件全落进文件——
 * 记录（与本机会话同一套终态帧的口径，recorder.ts）追加进转录，逐字增量与结局追加进这一轮的事件文件。
 * 两份都同步追加：进程在哪一刻被杀，已写下的都是完整的行，读者按字节偏移续读不重不漏。
 *
 * 事件文件与互联电脑上 Claude Code 的 stream-json 同形（stream_event 的 message_start / content_block_delta，
 * 最后一行 result），助手现成的跟随代码不必为它另写一套。正常结束时 result 同 Claude Code 一样是最后一条回答的正文：
 * 交接只读这一轮事件文件的尾巴来取 worker 的答复。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentCommand, AgentEvent } from "../shared/agent-ipc.ts";
import type { RunnerTurnInput } from "../shared/remote-agent.ts";
import type { SessionRecord } from "../shared/session.ts";
import { FEATURE_IDS } from "../shared/settings.ts";
import { createSessionRecorder } from "../main/session/recorder.ts";

/** 一条事件该往这一轮的事件文件里写什么（0..n 行，不含换行） */
export function streamLinesOf(event: AgentEvent): string[] {
  if (event.type !== "progress") return [];
  const progress = event.progress;
  if (progress.type === "item_started" && progress.item.role === "assistant") {
    return [JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: progress.item.id } } })];
  }
  if (progress.type === "assistant_delta" && (progress.kind === "text" || progress.kind === "thinking") && progress.delta !== "") {
    const delta = progress.kind === "text" ? { type: "text_delta", text: progress.delta } : { type: "thinking_delta", thinking: progress.delta };
    return [JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: progress.contentIndex, delta } })];
  }
  return [];
}

export function resultLine(failure: string | null, finalText = ""): string {
  return JSON.stringify({ type: "result", is_error: failure !== null, result: failure ?? finalText });
}

function assistantText(record: SessionRecord): string | null {
  if (record.role !== "assistant") return null;
  return record.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

/** 开轮命令：工具面由 linked 收成白名单，功能组全关（提示词里不讲用不了的东西） */
export function linkedSubmit(input: RunnerTurnInput): Extract<AgentCommand, { type: "submit" }> {
  return {
    type: "submit",
    sessionId: input.sessionId,
    text: input.text,
    cwd: input.cwd,
    workspaceId: input.workspaceName === "" ? null : `linked:${input.sessionId}`,
    ...(input.workspaceName === "" ? {} : { workspaceName: input.workspaceName }),
    provider: input.provider,
    modelId: input.modelId,
    thinkingLevel: input.thinkingLevel,
    piSessionDir: input.piSessionDir,
    attachmentsDir: input.attachmentsDir,
    protectedPaths: input.protectedPaths,
    skillsDirs: [],
    directories: { attached: input.attached, workbench: "" },
    mcpServers: {},
    ...(input.piSessionFile === undefined ? {} : { piSessionFile: input.piSessionFile }),
    compaction: { enabled: true, reservePercent: 20 },
    featuresOff: [...FEATURE_IDS],
    linked: true,
    ...(input.place === undefined ? {} : { linkedPlace: input.place }),
    ...(input.sub === undefined ? {} : { linkedSub: input.sub }),
  };
}

export interface LinkedSink {
  onEvent: (event: AgentEvent) => void;
  /** 回合结束（idle 之后）：写下结局行，交回失败原因（null = 正常结束或被停） */
  finish: (extraFailure?: string) => string | null;
}

/** 收尾时 idle 之后还可能到一条 failed（开轮就抛的错先发 idle 再发 failed），等这么久再写结局 */
export const LINKED_SETTLE_MS = 150;

export function createLinkedSink(input: Pick<RunnerTurnInput, "sessionId" | "logPath" | "eventsPath">): LinkedSink {
  mkdirSync(dirname(input.logPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(input.eventsPath), { recursive: true, mode: 0o700 });
  let finalText = "";
  const appendLog = (record: SessionRecord): void => {
    appendFileSync(input.logPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    const text = assistantText(record);
    if (text !== null && text.trim() !== "") finalText = text;
  };
  const appendEvent = (line: string): void => appendFileSync(input.eventsPath, `${line}\n`, { mode: 0o600 });
  const record = createSessionRecorder({
    record: async (_id, item) => appendLog(item),
    setAutoTitle: async () => undefined,
    setStats: async () => undefined,
    setModel: async () => undefined,
  });
  let failure: string | null = null;
  let finished = false;
  return {
    onEvent: (event) => {
      if (finished) return;
      if ("sessionId" in event && event.sessionId !== null && event.sessionId !== input.sessionId) return;
      if (event.type === "failed") {
        failure = event.message;
        return;
      }
      record(event);
      for (const line of streamLinesOf(event)) appendEvent(line);
    },
    finish: (extraFailure) => {
      if (finished) return failure;
      finished = true;
      if (extraFailure !== undefined && failure === null) failure = extraFailure;
      appendEvent(resultLine(failure, finalText));
      return failure;
    },
  };
}
