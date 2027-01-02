/**
 * 互联电脑上 Orbita 那一轮的「交给命令行智能体」：经同一台电脑上的助手起一条子会话（今天是 Claude Code 的），
 * 等它这一轮结束，把它最后的回答当工具结果交回。起、查、停都经助手（SubStarter），测试换成假的。
 *
 * 并行调用各起各的；一条发起会话同时至多三条在跑，第四条由助手当场拒（团队共用一份订阅）。
 * 发起这一轮被停：工具收到中止，先停它在等的那条子会话再交回；助手那边停发起会话时也会顺手停它名下在跑的。
 */
import { spawn } from "node:child_process";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { oneLineName, oneRow } from "../shared/name-chars.ts";
import {
  LINKED_SUB_MAX_RUNNING,
  LINKED_SUB_TOOL,
  isLinkedSubAgentId,
  linkedSubCardOf,
  type LinkedSubAgent,
  type LinkedSubAgentId,
  type LinkedSubCard,
  type LinkedSubState,
  type RunnerSub,
} from "../shared/linked-sub.ts";

const AGENT_NAME: Readonly<Record<LinkedSubAgentId, string>> = { "claude-code": "Claude Code" };

export interface SubStartRequest {
  agent: LinkedSubAgent;
  task: string;
  /** 缺席 = 那边的默认 */
  model?: string;
  effort?: string;
  /** 接着之前那条子会话；缺席 = 新开一条 */
  continueId?: string;
}

export type SubStartOutcome = { ok: true; sessionId: string; turnId: string } | { ok: false; reason: string };

export type SubTurnState = { done: false } | { done: true; state: Exclude<LinkedSubState, "running">; text: string };

/** 助手答了、而且答的是错（不是没答上）：再问也是一样，等待到此为止 */
export class SubStateRefused extends Error {}

/** 经助手起、查、停；真的那份见 helperSubStarter。state 抛 SubStateRefused = 这一条再也查不到，别的错当一时没答上 */
export interface SubStarter {
  start: (request: SubStartRequest) => Promise<SubStartOutcome>;
  state: (sessionId: string, turnId: string) => Promise<SubTurnState>;
  stop: (sessionId: string, turnId: string) => Promise<void>;
}

const POLL_MS = 2_000;

function textArg(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** 为什么这一种接不了活：一句给模型、照着转告用户的话 */
export function refusalOf(agent: LinkedSubAgent): string | null {
  const name = AGENT_NAME[agent.id];
  const where = "Tell the user and point them to Settings › Interconnect (设置 › 互联), this computer's card; do not install it or sign in yourself.";
  if (agent.state === "usable") return null;
  if (agent.state === "not-installed") return `${name} is not installed for this account on this computer, so nothing was started. ${where}`;
  if (agent.state === "not-signed-in") return `${name}'s sign-in on this computer is not usable (expired or missing), so nothing was started. ${where}`;
  return `Orbita does not know whether ${name} is installed and signed in on this computer, so nothing was started. ${where}`;
}

/** 入参 → 一次起的请求；不对就抛（模型看到的是一句怎么改） */
export function subRequestOf(sub: RunnerSub, params: unknown): SubStartRequest {
  const args = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
  const task = textArg(args, "task");
  if (task === undefined) throw new Error('"task" is required and must be a non-empty string.');
  const agentId = textArg(args, "agent") ?? sub.agents[0]?.id;
  if (!isLinkedSubAgentId(agentId)) throw new Error(`"agent" must be one of: ${sub.agents.map((agent) => agent.id).join(", ")}.`);
  const agent = sub.agents.find((each) => each.id === agentId);
  if (agent === undefined) throw new Error(`${AGENT_NAME[agentId]} is not offered on this computer.`);
  const refusal = refusalOf(agent);
  if (refusal !== null) throw new Error(refusal);
  const modelArg = textArg(args, "model");
  const model = modelArg === undefined ? (agent.models.find((each) => each.isDefault) ?? null) : (agent.models.find((each) => each.id === modelArg) ?? null);
  if (modelArg !== undefined && model === null) {
    throw new Error(`${AGENT_NAME[agent.id]} here offers these models: ${agent.models.map((each) => each.id).join(", ")}. "${modelArg}" is not one of them; nothing was started.`);
  }
  const effort = textArg(args, "thinking");
  if (effort !== undefined) {
    const levels = model?.levels ?? [];
    if (!levels.includes(effort)) {
      throw new Error(levels.length === 0 ? "This model takes no thinking level; leave \"thinking\" out." : `"thinking" must be one of: ${levels.join(", ")}.`);
    }
  }
  const continueId = textArg(args, "continue");
  return {
    agent,
    task,
    ...(model === null || model.isDefault ? {} : { model: model.id }),
    ...(effort === undefined ? {} : { effort }),
    ...(continueId === undefined ? {} : { continueId }),
  };
}

/** 失败与被停的子会话，工具结果标成出错（模型与界面都按失败读） */
export function linkedSubResultIsError(details: unknown): boolean {
  const card = linkedSubCardOf(details);
  return card !== null && card.state !== "done";
}

/** 失败与被停时那边的原话（.err、is_error 的回答）只占一行、截到这么多字；做完了的回答原样多行 */
const SUB_TEXT_MAX = 4000;

function resultText(card: LinkedSubCard, text: string): string {
  const who = `${AGENT_NAME[card.agent]}${card.model === undefined ? "" : `, ${oneLineName(card.model)}`}`;
  const id = `Sub-session ${card.sessionId} (${who})`;
  if (card.state === "done") return `${id} finished. Its final answer:\n\n${text === "" ? "(empty)" : text}`;
  if (card.state === "stopped") return `${id} was stopped before it finished.${text === "" ? "" : ` ${oneRow(text, SUB_TEXT_MAX)}`}`;
  return `${id} failed: ${text === "" ? "it ended without an answer" : oneRow(text, SUB_TEXT_MAX)}`;
}

const sleep = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

export function createLinkedSubTools(input: { sub: RunnerSub; starter: SubStarter; pollMs?: number }): ToolDefinition[] {
  const { sub, starter } = input;
  const pollMs = input.pollMs ?? POLL_MS;
  const offered = sub.agents
    .filter((agent) => agent.state !== "not-installed")
    .map((agent) => {
      const models = agent.models.map((model) => (model.isDefault ? `${oneLineName(model.id)} (its default)` : oneLineName(model.id))).join(", ");
      return `${AGENT_NAME[agent.id]} (agent "${agent.id}"${models === "" ? "" : `; models: ${models}`})`;
    })
    .join("; ");
  return [
    {
      name: LINKED_SUB_TOOL,
      label: LINKED_SUB_TOOL,
      description:
        `Give a piece of work to a command-line agent installed and signed in for this team account on this computer, as a sub-session: ${offered}. ` +
        "Use it when the user wants work done by that agent or by a model only it offers; never run the agent's command yourself. " +
        "It runs in this workspace's folder, without permission prompts, signed as the user and marked as started by an agent; the user sees it in this session's sub-session column. " +
        "This call returns when the sub-session's turn ends, with its final answer (or why it failed or was stopped). " +
        "The sub-session cannot see this conversation, so the task must be self-contained. " +
        `At most ${String(LINKED_SUB_MAX_RUNNING)} sub-sessions of this session run at once; a further one is refused. ` +
        'To give an earlier sub-session more work with its context, pass its id as "continue".',
      promptSnippet: "Give a self-contained piece of work to a command-line agent on this computer (e.g. Claude Code) as a sub-session",
      parameters: {
        type: "object",
        properties: {
          task: { type: "string", description: "Self-contained task: what the user wants and why, inputs, where the output goes, how to tell it is done. Under 60 KB." },
          agent: { type: "string", enum: sub.agents.filter((agent) => agent.state !== "not-installed").map((agent) => agent.id), description: "Which agent. Default: the first listed." },
          model: { type: "string", description: "Optional. One of the models that agent offers here; omit for its default." },
          thinking: { type: "string", description: "Optional thinking level that model takes (e.g. low, medium, high). Omit for its default." },
          continue: { type: "string", description: "Optional. The id of a sub-session you started before, to continue it instead of starting a new one." },
        },
        required: ["task"],
      } as never,
      async execute(_toolCallId, params, signal) {
        const request = subRequestOf(sub, params);
        const started = await starter.start(request);
        if (!started.ok) throw new Error(started.reason);
        const card = (state: LinkedSubState): LinkedSubCard => ({
          sessionId: started.sessionId,
          agent: request.agent.id,
          ...(request.model === undefined ? {} : { model: request.model }),
          state,
        });
        const finish = (state: Exclude<LinkedSubState, "running">, text: string) => {
          const final = card(state);
          return { content: [{ type: "text" as const, text: resultText(final, text) }], details: { linkedSub: final } };
        };
        for (;;) {
          if (signal?.aborted === true) {
            await starter.stop(started.sessionId, started.turnId).catch(() => undefined);
            return finish("stopped", "The user stopped this session's turn, so the sub-session was stopped too.");
          }
          let turn: SubTurnState;
          try {
            turn = await starter.state(started.sessionId, started.turnId);
          } catch (error) {
            if (error instanceof SubStateRefused) {
              return finish(
                "failed",
                `Orbita can no longer follow it (${oneLineName(error.message)}). It may still be running; the user can see it in this session's sub-session column. Do not wait for it.`,
              );
            }
            turn = { done: false };
          }
          if (turn.done) return finish(turn.state, turn.text);
          await sleep(pollMs, signal);
        }
      },
    },
  ];
}

interface HelperReply {
  ok: boolean;
  data?: unknown;
  error?: { code?: unknown; message?: unknown };
}

/** 跑一次助手：请求只走 stdin（同应用经 ssh 调它），回一行 JSON */
function callLocalHelper(sub: Pick<RunnerSub, "python" | "helper">, cmd: string, args: Record<string, unknown>): Promise<HelperReply> {
  return new Promise((resolve, reject) => {
    const child = spawn(sub.python, [sub.helper, "--stdin"], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      const last = out.split("\n").filter((line) => line.trim() !== "").at(-1) ?? "";
      try {
        const parsed: unknown = JSON.parse(last);
        if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
        resolve(parsed as HelperReply);
      } catch {
        reject(new Error(`the helper on this computer did not answer (${cmd})`));
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n`);
  });
}

function failureText(reply: HelperReply): string {
  const message = reply.error?.message;
  return typeof message === "string" && message !== "" ? oneLineName(message) : "the helper refused";
}

/** 真的那份：同一台电脑上的助手（助手把自己的路径交给了执行器） */
export function helperSubStarter(sub: RunnerSub, parentId: string): SubStarter {
  return {
    start: async (request) => {
      const reply = await callLocalHelper(sub, "sub-start", {
        parentId,
        agent: request.agent.id,
        task: request.task,
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.effort === undefined ? {} : { effort: request.effort }),
        ...(request.continueId === undefined ? {} : { continue: request.continueId }),
        ...(request.agent.path === undefined ? {} : { claudePath: request.agent.path }),
        ...(request.agent.configDir === undefined ? {} : { claudeConfigDir: request.agent.configDir }),
      });
      if (!reply.ok) return { ok: false, reason: failureText(reply) };
      const data = reply.data;
      const sessionId = typeof data === "object" && data !== null ? Reflect.get(data, "sessionId") : null;
      const turnId = typeof data === "object" && data !== null ? Reflect.get(data, "turnId") : null;
      if (typeof sessionId !== "string" || typeof turnId !== "string") return { ok: false, reason: "the helper started nothing" };
      return { ok: true, sessionId, turnId };
    },
    state: async (sessionId, turnId) => {
      const reply = await callLocalHelper(sub, "sub-state", { parentId, sessionId, turnId });
      if (!reply.ok) {
        // internal = 助手自己出了没想到的错（多半一时的），照旧再问
        if (reply.error?.code === "internal") throw new Error(failureText(reply));
        throw new SubStateRefused(failureText(reply));
      }
      const data = reply.data;
      if (typeof data !== "object" || data === null || Reflect.get(data, "done") !== true) return { done: false };
      const state: unknown = Reflect.get(data, "state");
      const text: unknown = Reflect.get(data, "text");
      return {
        done: true,
        state: state === "done" || state === "stopped" ? state : "failed",
        text: typeof text === "string" ? text : "",
      };
    },
    stop: async (sessionId, turnId) => {
      await callLocalHelper(sub, "sub-stop", { parentId, sessionId, turnId });
    },
  };
}
