/**
 * 输入框底栏那张卡（谁来跑、哪个模型、想多深）的视图模型：哪几栏、跑的人一栏列谁、点一个跑的人带回什么、
 * 想要的思考档怎么跟着模型走、触发键上写什么、搜到的行点了选中什么、晚到的模型清单怎么并进来。
 * 纯模块：不 import React，可被 node --test 直接加载。
 */
import { THINKING_LEVELS, type ThinkingLevel } from "../../../../shared/thinking.ts";
import { isRemoteEffort, REMOTE_EFFORTS, type RemoteEffort } from "../../../../shared/remote-sessions.ts";
import type { RemoteAgentChoice } from "../../../../shared/remote-agent.ts";

export type AgentRunnerId = "claude-code" | "codex" | "kimi" | "antigravity";
export type RunnerId = "orbita" | AgentRunnerId;

export const PICKER_SIZES = {
  pane: 470,
  runnerColumn: 140,
  divider: 9,
  chrome: 10,
  rows: 6,
  minRows: 3,
  rowGap: 2,
} as const;

/** 跑的人一栏最多列几个（Orbita 加四家命令行智能体） */
export const MAX_RUNNERS = 5;

export interface CardColumns {
  runners: boolean;
  rail: boolean;
}

/** 跑的人一栏：只在第一句之前的互联会话里、且不止一个可列；服务商栏只在 Orbita 跑时（本机恒是） */
export function cardColumns(input: { linkedUnsent: boolean; runner: RunnerId; entries: number }): CardColumns {
  return { runners: input.linkedUnsent && input.entries > 1, rail: input.runner === "orbita" };
}

export function cardWidth(columns: CardColumns): number {
  const base = PICKER_SIZES.pane + PICKER_SIZES.chrome;
  return columns.runners ? base + PICKER_SIZES.runnerColumn + PICKER_SIZES.divider : base;
}

/** 列着但用不了：没登录 / 登录过期、那边跑不了、我的服务在那台上一个都用不了 */
export type RunnerBlock = "signed-out" | "unavailable" | "no-service";

export interface RunnerEntry {
  id: RunnerId;
  block: RunnerBlock | null;
}

/** Orbita 在最前，其后是装在团队账号下、Orbita 能替它跑一轮的命令行智能体；确知没装的不列 */
export function runnerEntries(input: { orbita: RunnerBlock | null; agents: readonly { id: AgentRunnerId; installed: boolean | null; block: RunnerBlock | null }[] }): RunnerEntry[] {
  const agents = input.agents.filter((agent) => agent.installed !== false).map((agent): RunnerEntry => ({ id: agent.id, block: agent.block }));
  const orbita: RunnerEntry = { id: "orbita", block: input.orbita };
  return [orbita, ...agents].slice(0, MAX_RUNNERS);
}

/** 命令行智能体的一个模型；id null = 跟着它自己的设置（默认）。levels 空 = 不分思考强度；「默认」那一档不在里面 */
export interface AgentModel {
  id: string | null;
  label: string;
  levels: readonly RemoteEffort[];
}

/** 还没拿到那台电脑上的清单时用的：默认、Fable、Opus、Sonnet、Haiku（Haiku 不分档） */
export const AGENT_FALLBACK_MODELS: readonly AgentModel[] = [
  { id: null, label: "", levels: REMOTE_EFFORTS },
  { id: "fable", label: "Fable", levels: REMOTE_EFFORTS },
  { id: "opus", label: "Opus", levels: REMOTE_EFFORTS },
  { id: "sonnet", label: "Sonnet", levels: REMOTE_EFFORTS },
  { id: "haiku", label: "Haiku", levels: [] },
];

/** 不再列出的旧别名：存着它的会话照旧用它、照旧发出去，选中时列成一行 */
export const LEGACY_AGENT_MODELS: readonly string[] = ["best", "opusplan", "opus[1m]", "sonnet[1m]"];

/**
 * 卡片里列哪些命令行智能体的模型：清单里的，加上这条会话存着、清单里已经没有的那一个（选中时才列）。
 * 存着的不在清单里：作为最后一行，档位同「默认」那一行
 */
export function agentRows(models: readonly AgentModel[], chosen: string | null): AgentModel[] {
  if (chosen === null || models.some((model) => model.id === chosen)) return [...models];
  const fallback = models.find((model) => model.id === null)?.levels ?? REMOTE_EFFORTS;
  return [...models, { id: chosen, label: chosen, levels: fallback }];
}

/** 晚到的清单：按 id 对上，已有的行不动位置，新的接在后面；开着的时候什么都不删、不重排 */
export function mergeLateList(shown: readonly AgentModel[], incoming: readonly AgentModel[]): AgentModel[] {
  const byId = new Map(incoming.map((model) => [model.id, model]));
  const kept = shown.map((model) => byId.get(model.id) ?? model);
  const seen = new Set(shown.map((model) => model.id));
  return [...kept, ...incoming.filter((model) => !seen.has(model.id))];
}

/** 下次打开时选中的模型已不在新清单里（也不是存着的旧别名）：回到默认，并说一次 */
export function agentChoiceAtOpening(chosen: string | null, models: readonly AgentModel[]): { model: string | null; gone: boolean } {
  if (chosen === null || models.some((model) => model.id === chosen) || LEGACY_AGENT_MODELS.includes(chosen)) return { model: chosen, gone: false };
  return { model: null, gone: true };
}

/** 在一台电脑上用某个跑的人时最后选的模型与档 */
export type RunnerMemory = { kind: "orbita"; choice: RemoteAgentChoice } | { kind: "agent"; model: string | null; effort: RemoteEffort | null };

export interface OrbitaOffer {
  offered: (providerId: string, modelId: string) => boolean;
  /** 新开一条本机会话会用的那个（能在那台上跑的话），不然是第一个能跑的 */
  newSession: { providerId: string; modelId: string } | null;
  first: { providerId: string; modelId: string } | null;
  levelFor: (providerId: string, modelId: string, wish: ThinkingLevel | null) => ThinkingLevel;
}

export type RunnerChoice =
  | { kind: "orbita"; choice: RemoteAgentChoice | null; gone: boolean }
  | { kind: "agent"; model: string | null; effort: RemoteEffort | null; gone: boolean };

/**
 * 点一个跑的人时连带选中的模型与档（按电脑 + 跑的人记的）。
 * 命令行智能体没记过：默认；记着的模型没了：默认，并说一次。
 * Orbita 没记过：新会话会用的那个，再不然第一个能跑的；记着的没了：同样，并说一次
 */
export function choiceOnRunner(runner: RunnerId, memory: RunnerMemory | null, input: { agentModels: readonly AgentModel[]; orbita: OrbitaOffer }): RunnerChoice {
  if (runner !== "orbita") {
    if (memory === null || memory.kind !== "agent") return { kind: "agent", model: null, effort: null, gone: false };
    const opening = agentChoiceAtOpening(memory.model, input.agentModels);
    const levels = agentLevelsOf(opening.model, input.agentModels);
    return { kind: "agent", model: opening.model, effort: memory.effort !== null && levels.includes(memory.effort) ? memory.effort : null, gone: opening.gone };
  }
  const { orbita } = input;
  const remembered = memory?.kind === "orbita" ? memory.choice : null;
  if (remembered !== null && orbita.offered(remembered.providerId, remembered.modelId)) {
    return { kind: "orbita", choice: { ...remembered, thinkingLevel: orbita.levelFor(remembered.providerId, remembered.modelId, remembered.thinkingLevel) }, gone: false };
  }
  const base = orbita.newSession !== null && orbita.offered(orbita.newSession.providerId, orbita.newSession.modelId) ? orbita.newSession : orbita.first;
  const gone = remembered !== null;
  if (base === null) return { kind: "orbita", choice: null, gone };
  return { kind: "orbita", choice: { ...base, thinkingLevel: orbita.levelFor(base.providerId, base.modelId, remembered?.thinkingLevel ?? null) }, gone };
}

export function agentLevelsOf(model: string | null, models: readonly AgentModel[]): readonly RemoteEffort[] {
  return agentRows(models, model).find((each) => each.id === model)?.levels ?? [];
}

/** 档条上的一格：命令行智能体多一格「默认」（不传档） */
export const DEFAULT_LEVEL = "default";
export type LevelId = ThinkingLevel | RemoteEffort | typeof DEFAULT_LEVEL;

/** 命令行智能体一个模型的档条：分档的前面加「默认」；不分档的空 */
export function agentLevelIds(levels: readonly RemoteEffort[]): LevelId[] {
  return levels.length === 0 ? [] : [DEFAULT_LEVEL, ...levels];
}

/** 我的服务一个模型的档条：不知道支持哪些就全列；只能关的算不分档 */
export function orbitaLevelIds(supported: readonly ThinkingLevel[] | null): ThinkingLevel[] {
  const levels = supported ?? THINKING_LEVELS;
  return levels.every((level) => level === "off") ? [] : [...levels];
}

/** 档条长什么样：不分档 / 只有一档时一句话，不画分段 */
export type StripShape = { kind: "none" } | { kind: "one"; level: LevelId } | { kind: "segments"; levels: readonly LevelId[] };

export function stripShape(levels: readonly LevelId[]): StripShape {
  if (levels.length === 0) return { kind: "none" };
  const only = levels[0];
  if (levels.length === 1 && only !== undefined) return { kind: "one", level: only };
  return { kind: "segments", levels };
}

/** 标签加分段比档条宽（八个长英文词）：丢标签，不丢分段 */
export function stripShowsLabel(input: { width: number; label: number; segments: number }): boolean {
  return input.label + input.segments <= input.width;
}

/**
 * 想要的档（人点过的那一档）：模型不给这一档时档条显示实际用的那一档，换回给这一档的模型时它回来。
 * 外面改了档（换会话、别处改了），想要的就换成外面的
 */
export interface LevelWish {
  wish: LevelId;
  shown: LevelId;
}

export function wishAfter(previous: LevelWish | null, actual: LevelId): LevelWish {
  if (previous !== null && previous.shown === actual) return previous;
  return { wish: actual, shown: actual };
}

/** 选一个模型时它实际用的档：想要的那档它给就用，不然按 fallback（本机今天的规则：退这个型号的默认档） */
export function levelForModel(wish: LevelId, levels: readonly LevelId[], fallback: () => LevelId): LevelId {
  return levels.includes(wish) ? wish : fallback();
}

/** 想要的档落到命令行智能体上：它不分档就不传；分档但没有这一档就是默认 */
export function agentEffortFor(wish: LevelId, levels: readonly RemoteEffort[]): RemoteEffort | null {
  if (levels.length === 0) return null;
  return isRemoteEffort(wish) && levels.includes(wish) ? wish : null;
}

/** 触发键上的几段：只有模型名会被截；「默认」两个字从不出现 */
export interface TriggerParts {
  runner: string | null;
  model: string | null;
  level: string | null;
}

export function triggerParts(input: { agentName: string | null; modelName: string | null; levelName: string | null }): TriggerParts {
  return { runner: input.agentName, model: input.modelName, level: input.levelName };
}

export function triggerText(parts: TriggerParts, showLevel: boolean): string {
  return [parts.runner, parts.model, showLevel ? parts.level : null].filter((part): part is string => part !== null).join(" · ");
}

/** 名字至少还能露几个字，不然档先让位 */
export const TRIGGER_NAME_FLOOR = 8;

/**
 * 底栏窄到放不下档：模型名要被截到不足八个字之前，档先走；跑的人的名字一直在。
 * 走了之后只在底栏变宽时再试着放回来（不来回跳）
 */
export interface TriggerFit {
  hidden: boolean;
  at: number;
}

export function triggerFit(previous: TriggerFit, measure: { bar: number; truncated: boolean; name: number; floor: number; hasModel: boolean; overflow: boolean }): TriggerFit {
  if (previous.hidden) return measure.bar > previous.at ? { hidden: false, at: 0 } : previous;
  const squeezed = measure.hasModel ? measure.truncated && measure.name < measure.floor : measure.overflow;
  return squeezed ? { hidden: true, at: measure.bar } : previous;
}

/** 搜到的一行是谁的：命令行智能体的写它的名字，我的写「Orbita · 服务商」 */
export function searchOwner(runner: RunnerId, input: { agentName: string; provider: string | null }): string {
  return runner === "orbita" ? `Orbita · ${input.provider ?? ""}` : input.agentName;
}

/** 搜到的行点了：跑的人与模型一起选 */
export type SearchPick = { runner: "orbita"; providerId: string; modelId: string } | { runner: AgentRunnerId; model: string | null };

export function searchPickRunner(pick: SearchPick): RunnerId {
  return pick.runner;
}

/** 跑的人那一行（列表下面）左边那一句：至多一句。跟当前跑的人有关的先说 */
export type RunnerNote = { kind: "gone" } | { kind: "withheld" } | { kind: "closed"; models: number } | { kind: "locked" };

export function runnerNote(input: { runner: RunnerId; gone: boolean; withheld: boolean; closed: number | null; locked: boolean }): RunnerNote | null {
  if (input.gone) return { kind: "gone" };
  if (input.runner !== "orbita") return null;
  if (input.withheld) return { kind: "withheld" };
  if (input.closed !== null) return { kind: "closed", models: input.closed };
  if (input.locked) return { kind: "locked" };
  return null;
}

/** 窗口矮到装不下定高时：只有清单变短，至少三行 */
export function listHeight(rows: number, rowHeight: number, gap: number): number {
  return rows <= 0 ? 0 : rows * rowHeight + (rows - 1) * gap;
}
