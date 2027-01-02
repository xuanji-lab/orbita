/**
 * 互联电脑上由 Orbita 跑的一轮，把一段活交给同一台电脑上、团队账号登录着的命令行智能体：一条子会话。
 *
 * 子会话是那台电脑上一条真的会话（今天是 Claude Code 的），在发起会话的工作区文件夹里跑，署发起会话主人的名、
 * 记作「智能体开的」；它不是谁侧栏里的一行，只从发起会话右栏的子会话那一栏打开。
 *
 * 一路三段：应用开那一轮时按最近一次探测说清这台电脑上每种智能体能不能接活（LinkedSubAgent）→ 助手把它连同
 * 自己的路径交给执行器（RunnerSub）→ 执行器的工具经助手起、查、停子会话。老助手不转交，执行器就没有这件工具。
 */

/** 能接子会话的命令行智能体；下一种只加一项数据（与它的起法） */
export const LINKED_SUB_AGENTS = ["claude-code"] as const;
export type LinkedSubAgentId = (typeof LINKED_SUB_AGENTS)[number];

export const LINKED_SUB_TOOL = "linked_subsession";

/** 一条发起会话同时在跑的子会话上限：团队共用一份订阅。超出的那一个当场拒，不排队 */
export const LINKED_SUB_MAX_RUNNING = 10;

/**
 * usable = 装了、登录能用（或看不出、照样能起：同选模型菜单的口径 claudeCodeUsableOf）；
 * not-signed-in = 装了、登录明确不能用；unknown = 应用这会儿不知道（没探到这台、没有 python3）
 */
export type LinkedSubAgentState = "usable" | "not-installed" | "not-signed-in" | "unknown";

export interface LinkedSubModel {
  /** 交给智能体的 `--model`；isDefault 的那一项不传 */
  id: string;
  /** 它收的思考档（Claude Code 的 `--effort`），浅到深；空 = 不收 */
  levels: string[];
  isDefault: boolean;
}

export interface LinkedSubAgent {
  id: LinkedSubAgentId;
  state: LinkedSubAgentState;
  /** 应用里配的可执行文件；缺席 = 助手自己找（同起 Claude Code 的回合） */
  path?: string;
  /** 登录目录（CLAUDE_CONFIG_DIR）；缺席 = 默认的那个 */
  configDir?: string;
  models: LinkedSubModel[];
}

/** 子会话此刻的样子：在跑、做完、失败、被停 */
export type LinkedSubState = "running" | "done" | "failed" | "stopped";

export const LINKED_SUB_STATES: readonly LinkedSubState[] = ["running", "done", "failed", "stopped"];

/**
 * 这条会话之前开的子会话里，结果还没交回它的：还在跑的（每一轮都说），和上一轮之后才结束的（说一次，带它最后的回答）。
 * 由助手按账算出，开轮时讲进系统提示
 */
export interface LinkedSubEarlier {
  sessionId: string;
  agent: LinkedSubAgentId;
  model?: string;
  title: string;
  state: LinkedSubState;
  /** 结束了的那一轮最后的回答 / 失败的原因，截断过 */
  text?: string;
}

/** 助手交给执行器的（RunnerTurnInput.sub）；python 与 helper 是助手自己，执行器经它起、查、停子会话 */
export interface RunnerSub {
  python: string;
  helper: string;
  agents: LinkedSubAgent[];
  earlier: LinkedSubEarlier[];
  /** 助手读不出这条会话的子会话名单（subs.json 在却打不开）：earlier 是空的，但不等于一条都没有。老助手不回 */
  earlierUnreadable?: true;
}

/** 列表摘要里子会话的那一笔（RemoteSessionSummary.sub）：发起会话右栏那一栏的一行就从它画 */
export interface LinkedSubInfo {
  /** 发起它的那条会话（互联电脑上 Orbita 跑的） */
  parent: string;
  agent: LinkedSubAgentId;
  /** 缺席 = 那边的默认模型 */
  model?: string;
  effort?: string;
  state: LinkedSubState;
  /** 结束了的最后一轮：回答的第一行，或失败的原因，截断过 */
  lastLine?: string;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** 同助手起 Claude Code 时认的型号形状（MODEL_RE） */
const SUB_MODEL_RE = /^[a-z0-9][a-z0-9.\-[\]]{0,63}$/;
const SUB_LEVEL_RE = /^[a-z]{1,16}$/;

const isAbsolute = (value: unknown): value is string => typeof value === "string" && value.startsWith("/") && !value.includes("\x00") && value.length <= 4096;

function cleanText(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\x00/g, "").trim().slice(0, limit);
  return trimmed === "" ? null : trimmed;
}

export function isLinkedSubAgentId(value: unknown): value is LinkedSubAgentId {
  return LINKED_SUB_AGENTS.some((id) => id === value);
}

export function isLinkedSubModelId(value: unknown): value is string {
  return typeof value === "string" && SUB_MODEL_RE.test(value);
}

function parseModel(raw: unknown): LinkedSubModel | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const levels: unknown = Reflect.get(raw, "levels");
  if (!isLinkedSubModelId(id) || !Array.isArray(levels)) return null;
  return {
    id,
    levels: levels.filter((level): level is string => typeof level === "string" && SUB_LEVEL_RE.test(level)).slice(0, 16),
    isDefault: Reflect.get(raw, "isDefault") === true,
  };
}

export function parseLinkedSubAgent(raw: unknown): LinkedSubAgent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const state: unknown = Reflect.get(raw, "state");
  const path: unknown = Reflect.get(raw, "path");
  const configDir: unknown = Reflect.get(raw, "configDir");
  const models: unknown = Reflect.get(raw, "models");
  if (!isLinkedSubAgentId(id)) return null;
  if (state !== "usable" && state !== "not-installed" && state !== "not-signed-in" && state !== "unknown") return null;
  const parsed = Array.isArray(models) ? models.slice(0, 64).map(parseModel).filter((model): model is LinkedSubModel => model !== null) : [];
  return {
    id,
    state,
    ...(isAbsolute(path) ? { path } : {}),
    ...(isAbsolute(configDir) ? { configDir } : {}),
    models: parsed,
  };
}

function parseEarlier(raw: unknown): LinkedSubEarlier | null {
  if (typeof raw !== "object" || raw === null) return null;
  const sessionId: unknown = Reflect.get(raw, "sessionId");
  const agent: unknown = Reflect.get(raw, "agent");
  const model: unknown = Reflect.get(raw, "model");
  const state: unknown = Reflect.get(raw, "state");
  if (typeof sessionId !== "string" || !UUID_RE.test(sessionId) || !isLinkedSubAgentId(agent)) return null;
  if (!LINKED_SUB_STATES.some((each) => each === state)) return null;
  const text = cleanText(Reflect.get(raw, "text"), 4000);
  return {
    sessionId,
    agent,
    ...(isLinkedSubModelId(model) ? { model } : {}),
    title: cleanText(Reflect.get(raw, "title"), 120) ?? "",
    state: state as LinkedSubState,
    ...(text === null ? {} : { text }),
  };
}

/** 经助手转手、不可信：形状不对整个当没有（那一轮照样起，只是没有子会话这件工具） */
export function parseRunnerSub(raw: unknown): RunnerSub | null {
  if (typeof raw !== "object" || raw === null) return null;
  const python: unknown = Reflect.get(raw, "python");
  const helper: unknown = Reflect.get(raw, "helper");
  const agents: unknown = Reflect.get(raw, "agents");
  const earlier: unknown = Reflect.get(raw, "earlier");
  if (!isAbsolute(python) || !isAbsolute(helper) || !Array.isArray(agents)) return null;
  const parsedAgents: LinkedSubAgent[] = [];
  for (const entry of agents.slice(0, LINKED_SUB_AGENTS.length * 2)) {
    const agent = parseLinkedSubAgent(entry);
    if (agent !== null && !parsedAgents.some((each) => each.id === agent.id)) parsedAgents.push(agent);
  }
  const parsedEarlier = Array.isArray(earlier) ? earlier.slice(0, 20).map(parseEarlier).filter((each): each is LinkedSubEarlier => each !== null) : [];
  return { python, helper, agents: parsedAgents, earlier: parsedEarlier, ...(Reflect.get(raw, "earlierUnreadable") === true ? { earlierUnreadable: true as const } : {}) };
}

/**
 * 执行器有没有这件工具：助手转交了（新助手、新应用），且至少一种智能体在这台电脑上装着（或说不准）。
 * 一种都没装就不给：提示词照旧说「没装」，去设置里装
 */
export function linkedSubToolOn(sub: RunnerSub | null | undefined): sub is RunnerSub {
  return sub !== null && sub !== undefined && sub.agents.some((agent) => agent.state !== "not-installed");
}

/** 助手回的列表里子会话那一笔：形状不对就当它不是子会话（老助手不回） */
export function parseLinkedSubInfo(raw: unknown): LinkedSubInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const parent: unknown = Reflect.get(raw, "parent");
  const agent: unknown = Reflect.get(raw, "agent");
  const model: unknown = Reflect.get(raw, "model");
  const effort: unknown = Reflect.get(raw, "effort");
  const state: unknown = Reflect.get(raw, "state");
  if (typeof parent !== "string" || !UUID_RE.test(parent) || !isLinkedSubAgentId(agent)) return null;
  if (!LINKED_SUB_STATES.some((each) => each === state)) return null;
  const lastLine = cleanText(Reflect.get(raw, "lastLine"), 300);
  return {
    parent,
    agent,
    ...(isLinkedSubModelId(model) ? { model } : {}),
    ...(typeof effort === "string" && SUB_LEVEL_RE.test(effort) ? { effort } : {}),
    state: state as LinkedSubState,
    ...(lastLine === null ? {} : { lastLine }),
  };
}

/** 工具结果 `details` 里的那张卡：只给界面（打开那条子会话），不进模型上下文 */
export interface LinkedSubCard {
  sessionId: string;
  agent: LinkedSubAgentId;
  model?: string;
  state: LinkedSubState;
}

export function linkedSubCardOf(details: unknown): LinkedSubCard | null {
  if (typeof details !== "object" || details === null) return null;
  const raw: unknown = Reflect.get(details, "linkedSub");
  if (typeof raw !== "object" || raw === null) return null;
  const sessionId: unknown = Reflect.get(raw, "sessionId");
  const agent: unknown = Reflect.get(raw, "agent");
  const model: unknown = Reflect.get(raw, "model");
  const state: unknown = Reflect.get(raw, "state");
  if (typeof sessionId !== "string" || !UUID_RE.test(sessionId) || !isLinkedSubAgentId(agent)) return null;
  if (!LINKED_SUB_STATES.some((each) => each === state)) return null;
  return { sessionId, agent, ...(isLinkedSubModelId(model) ? { model } : {}), state: state as LinkedSubState };
}
