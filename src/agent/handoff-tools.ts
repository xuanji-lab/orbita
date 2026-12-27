import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RequestBroker } from "./request-broker.ts";
import type { HandoffAction, HandoffCard, HandoffOutcome, HandoffRunner } from "../shared/handoff.ts";
import { LINKED_AGENT_TOOLS } from "../shared/remote-agent.ts";

/**
 * 续同一条互联电脑会话不另立工具：交回的消息以子会话信封的形状到达，reply_subsession 带交接 id 即可。
 * 不经用户确认，交出去即起：产品没有审批卡。
 */

/**
 * 起一条要先同步快照（ssh list）再 start（助手 45 秒），查一条要读回合输出尾巴，都比 broker 默认的 30 秒长。
 * ssh 自己的超时兜底，这里只是别让 broker 先报「主进程没回执」
 */
const HANDOFF_TIMEOUT_MS = 150_000;

function requireText(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`"${field}" is required and must be a non-empty string.`);
  return value;
}

function optionalText(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

async function ask(broker: RequestBroker, sessionId: string, action: HandoffAction): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
  const result = await broker.request<HandoffOutcome>({ type: "handoffRequest", sessionId, ...action }, HANDOFF_TIMEOUT_MS);
  if (!result.ok) throw new Error(result.error);
  const card: HandoffCard | null = result.card;
  return { content: [{ type: "text", text: result.text }], details: card === null ? {} : { handoff: card } };
}

export function createHandoffTools(broker: RequestBroker, sessionId: string): ToolDefinition[] {
  return [
    {
      name: "handoff_to_cloud",
      label: "handoff_to_cloud",
      description:
        "Hand a self-contained task to a linked computer: a new session starts in one of the team's shared workspaces there with your brief, " +
        "signed as the user and marked as started by their agent (teammates can read it). " +
        "Who runs it: the one the user named (runner); else, when a model is named, the user's own model service that has it, otherwise Claude Code on that computer with that model. " +
        "With no model named, the user's own model service on this session's model first, else Claude Code on that computer. " +
        `A worker on the user's own model service has only ${LINKED_AGENT_TOOLS.join(", ")} — no web search or fetch, browser, MCP servers, memory, sub-sessions or hand-offs. ` +
        "The result says which one ran it and on which model; if nothing can run it there, the refusal says what is missing and names another linked computer whose Claude Code works. " +
        "Never ask the worker to install a command-line agent that linked_computers already lists for that computer. " +
        "It runs unattended on the linked computer and keeps going when this app quits " +
        "or the user's computer sleeps — use it for long jobs (training runs, big test suites, data processing) that should not depend on this computer staying awake, " +
        "or that need the linked computer's files, GPUs or environment. Do not use it for small things you can do here. " +
        "The worker cannot see this conversation and cannot ask questions mid-run, so the brief must be self-contained: what the user actually wants and why " +
        "(quote their words), the goal, constraints, where inputs are, where to put the output on the linked computer, and how to tell it is done. " +
        "After calling this, end your turn unless you have unrelated work — do not poll. Its result (done / a question / failed) arrives later as a " +
        '<channel from="child"> block from the hand-off id; if it asks a question the user\'s own words do not answer, ask the user, then answer with reply_subsession ' +
        "(hand-off id), which continues the same cloud session. At most 3 unfinished hand-offs per session. Write the title and brief in the user's language.",
      promptSnippet: "Hand a long-running, self-contained task to a linked computer; it keeps running when this computer sleeps",
      parameters: {
        type: "object",
        properties: {
          workspace: {
            type: "string",
            description: "The shared workspace on the linked computer: its name (as read_task or read_others lists it) or its directory.",
          },
          host: {
            type: "string",
            description: "Optional. Which linked computer, when the same workspace name exists on several.",
          },
          title: { type: "string", description: "Short title for the hand-off; shown to the user and teammates." },
          brief: {
            type: "string",
            description:
              "Self-contained task for the worker (it cannot see this conversation): what the user wants and why, the goal, constraints, inputs, where the output goes, done criteria. Under 60 KB.",
          },
          model: {
            type: "string",
            description:
              "Optional model for the worker: a full model id, or an alias (opus, sonnet, haiku, fable). Matched first against the user's own model services that can run there, " +
              "otherwise passed to Claude Code there. Omit it when the user named no model.",
          },
          runner: {
            type: "string",
            enum: ["claude-code", "own"],
            description:
              'Optional. Set it only when the user named who must run it: "claude-code" for the Claude Code on that computer (e.g. "use the Claude Code on the server"), ' +
              '"own" for the user\'s own model service. If that one cannot run there, nothing starts and the result says why.',
          },
          effort: {
            type: "string",
            enum: ["low", "medium", "high", "xhigh", "max"],
            description: "Optional Claude Code thinking effort for the worker. Omit to use the linked computer's default. Ignored when it runs on the user's own model service.",
          },
        },
        required: ["workspace", "title", "brief"],
      } as never,
      async execute(_toolCallId, params) {
        const args = (params ?? {}) as Record<string, unknown>;
        const host = optionalText(args, "host");
        const model = optionalText(args, "model");
        const effort = optionalText(args, "effort");
        const runner = optionalText(args, "runner");
        return ask(broker, sessionId, {
          action: "start",
          workspace: requireText(args, "workspace"),
          title: requireText(args, "title"),
          brief: requireText(args, "brief"),
          ...(host === undefined ? {} : { host }),
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          ...(runner === undefined ? {} : { runner: runner as HandoffRunner }),
        });
      },
    },
    {
      name: "check_handoff",
      label: "check_handoff",
      description:
        "Check a hand-off you started with handoff_to_cloud: asks the linked computer now and returns its state (running / finished / blocked / failed / stopped, " +
        "or can't be reached and when it was last checked) and the worker's last message, quoted as data. Results also arrive on their own — use this only when the user asks.",
      parameters: {
        type: "object",
        properties: { handoffId: { type: "string", description: "The hand-off id (from handoff_to_cloud or its channel block)." } },
        required: ["handoffId"],
      } as never,
      async execute(_toolCallId, params) {
        const args = (params ?? {}) as Record<string, unknown>;
        return ask(broker, sessionId, { action: "status", handoffId: requireText(args, "handoffId") });
      },
    },
    {
      name: "stop_handoff",
      label: "stop_handoff",
      description:
        "Stop a hand-off you started: stops its running turn on the linked computer (the cloud session and what it did so far stay there) and frees its slot. " +
        "Only when the user wants it stopped or it is clearly no longer needed.",
      parameters: {
        type: "object",
        properties: { handoffId: { type: "string", description: "The hand-off id." } },
        required: ["handoffId"],
      } as never,
      async execute(_toolCallId, params) {
        const args = (params ?? {}) as Record<string, unknown>;
        return ask(broker, sessionId, { action: "stop", handoffId: requireText(args, "handoffId") });
      },
    },
  ];
}

export const HANDOFF_TOOL_NAMES = ["handoff_to_cloud", "check_handoff", "stop_handoff"] as const;
