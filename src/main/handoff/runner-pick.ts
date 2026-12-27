/**
 * 交接由谁来跑：
 * 1. 用户点名了（runner）：就是它，跑不了就拒并说为什么；
 * 2. 点了模型：先找用户自己能带去那台电脑的服务里对得上的型号，有就用它；
 * 3. 没有：那台电脑上提供这个模型的命令行智能体（今天只有 Claude Code，这个账号用得了时），带 --model；
 * 4. 没点模型：用户自己的服务、发起会话正用的型号（pickOwnModel，记着的选择在其中），不行再 Claude Code；
 * 5. 都不行：拒，说缺什么；团队别的电脑上有能用的 Claude Code 就点名。
 */
import type { HandoffRunner } from "../../shared/handoff.ts";
import type { ProviderDto } from "../../shared/provider.ts";
import { pickerProviderOf, runnableProviderIds, type RemoteAgentChoice } from "../../shared/remote-agent.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { clampThinkingLevel, type ThinkingLevel } from "../../shared/thinking.ts";

/**
 * 这个账号在那台互联电脑上的 Claude Code：usable（登录看不出来也算，同选模型菜单）；missing = 没装或登录过期；
 * no-python3 = 那边连 Orbita 的助手都跑不了，哪种引擎都起不来
 */
export type LinkedClaudeCode = "usable" | "missing" | "no-python3";

/** 新开的链接会话的默认档（同 renderer 的 effectiveEnginePick） */
const DEFAULT_THINKING: ThinkingLevel = "medium";

export interface OwnModelPick {
  choice: RemoteAgentChoice;
  providerName: string;
}

/**
 * Claude Code 用不了时用我的哪家服务：发起会话自己正用的那家（能带去互联电脑的话）→ 输入框给这台电脑这个工作区记着的那家 →
 * 菜单里第一家能跑的的第一个型号。思考档夹进那个型号的支持集
 */
export function pickOwnModel(input: {
  providers: readonly ProviderDto[];
  parent: Pick<SessionMeta, "providerId" | "modelId" | "thinkingLevel">;
  remembered: RemoteAgentChoice | null;
}): OwnModelPick | null {
  const runnable = new Set(runnableProviderIds(input.providers.map(pickerProviderOf)));
  const candidate = (providerId: string, modelId: string | undefined, thinking: ThinkingLevel): OwnModelPick | null => {
    if (!runnable.has(providerId)) return null;
    const provider = input.providers.find((each) => each.id === providerId);
    const model = modelId === undefined ? provider?.models.declared[0] : provider?.models.declared.find((each) => each.id === modelId);
    if (provider === undefined || model === undefined) return null;
    return { choice: { providerId, modelId: model.id, thinkingLevel: clampThinkingLevel(thinking, model.thinkingLevels) }, providerName: provider.displayName };
  };
  const own = candidate(input.parent.providerId, input.parent.modelId, input.parent.thinkingLevel);
  if (own !== null) return own;
  const remembered = input.remembered;
  if (remembered !== null) {
    const picked = candidate(remembered.providerId, remembered.modelId, remembered.thinkingLevel);
    if (picked !== null) return picked;
  }
  for (const provider of input.providers) {
    const first = candidate(provider.id, undefined, DEFAULT_THINKING);
    if (first !== null) return first;
  }
  return null;
}

export const MODEL_ALIASES = ["opus", "sonnet", "haiku", "fable"] as const;

export interface RunnerPickInput {
  host: string;
  runner?: HandoffRunner;
  model?: string;
  /** null = 不知道（连不上、没配）：当它用得了，发话时那边会说清楚 */
  claudeCode: LinkedClaudeCode | null;
  /** null = 这个应用不带用户自己的服务去交接 */
  providers: readonly ProviderDto[] | null;
  parent: Pick<SessionMeta, "providerId" | "modelId" | "thinkingLevel">;
  remembered: RemoteAgentChoice | null;
  /** 团队别的电脑里 Claude Code 能用的那几台的名字（只在拒的时候用得上） */
  elsewhere: readonly string[];
}

export type RunnerPick =
  | { ok: true; runner: "claude-code"; model?: string; reason: "named" | "model" | "fallback" }
  | { ok: true; runner: "own"; agent: OwnModelPick; reason: "named" | "model" | "session" }
  | { ok: false; error: string };

const quoted = (text: string): string => JSON.stringify(text);

function versionOf(id: string): number[] {
  return (id.match(/\d+/g) ?? []).map(Number);
}

function newerFirst(a: string, b: string): number {
  const left = versionOf(a);
  const right = versionOf(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (right[index] ?? -1) - (left[index] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 只在能带去那台电脑的服务里找（菜单的顺序）：先是 id 一字不差（不分大小写）；
 * 再是别名 opus / sonnet / haiku / fable，对上 id 里含这个词的型号，按 id 里的版本数字取最新的，一样新就按菜单里的先后
 */
export function matchOwnModel(
  providers: readonly ProviderDto[],
  wanted: string,
  thinking: SessionMeta["thinkingLevel"],
): OwnModelPick | null {
  const runnable = runnableProviderIds(providers.map(pickerProviderOf));
  const listed = runnable.flatMap((id) => {
    const provider = providers.find((each) => each.id === id);
    return provider === undefined ? [] : provider.models.declared.map((model) => ({ provider, model }));
  });
  const key = wanted.trim().toLowerCase();
  const exact = listed.find((entry) => entry.model.id.toLowerCase() === key);
  const alias = MODEL_ALIASES.find((word) => word === key);
  const hit =
    exact ??
    (alias === undefined
      ? undefined
      : listed
          .filter((entry) => entry.model.id.toLowerCase().includes(alias))
          .map((entry, index) => ({ entry, index }))
          .sort((a, b) => newerFirst(a.entry.model.id, b.entry.model.id) || a.index - b.index)[0]?.entry);
  if (hit === undefined) return null;
  return {
    choice: { providerId: hit.provider.id, modelId: hit.model.id, thinkingLevel: clampThinkingLevel(thinking, hit.model.thinkingLevels) },
    providerName: hit.provider.displayName,
  };
}

function elsewhereSentence(input: RunnerPickInput): string {
  const others = input.elsewhere.filter((name) => name !== input.host);
  if (others.length === 0) return "";
  return ` Claude Code is usable for the team account on ${others.map(quoted).join(", ")}; if the user agrees, hand it to a shared workspace there instead (read_task / read_others list them).`;
}

const OWN_RULE = "one that is turned on, signs in with an API key rather than a subscription, and does not point at this computer";

function ownModelsThere(providers: readonly ProviderDto[]): string {
  const runnable = runnableProviderIds(providers.map(pickerProviderOf));
  const ids = runnable.flatMap((id) => providers.find((each) => each.id === id)?.models.declared.map((model) => model.id) ?? []);
  return ids.length === 0 ? "" : ` Their models that can run there: ${ids.slice(0, 12).map(quoted).join(", ")}.`;
}

export function pickHandoffRunner(input: RunnerPickInput): RunnerPick {
  const host = quoted(input.host);
  if (input.claudeCode === "no-python3") {
    return {
      ok: false,
      error: `Nothing was started: the linked computer ${host} has no python3, so neither Claude Code nor the user's own model service can run there — tell the user.${elsewhereSentence(input)}`,
    };
  }
  const claudeCode = input.claudeCode === null || input.claudeCode === "usable";
  const providers = input.providers ?? [];
  const model = input.model?.trim() === "" ? undefined : input.model?.trim();
  const matched = model === undefined ? null : matchOwnModel(providers, model, input.parent.thinkingLevel);
  const session = (): OwnModelPick | null => pickOwnModel({ providers, parent: input.parent, remembered: input.remembered });

  if (input.runner === "claude-code") {
    if (claudeCode) return { ok: true, runner: "claude-code", ...(model === undefined ? {} : { model }), reason: "named" };
    return {
      ok: false,
      error: `Nothing was started: the user asked for Claude Code, but it can't be used for this account on ${host} (not installed, or its login expired) — tell the user.${elsewhereSentence(input)}`,
    };
  }
  if (input.runner === "own") {
    if (model !== undefined) {
      if (matched !== null) return { ok: true, runner: "own", agent: matched, reason: "named" };
      return {
        ok: false,
        error:
          `Nothing was started: the user asked for their own model service, but none of their services that can run on ${host} has a model matching ${quoted(model)} ` +
          `(an exact model id, or opus / sonnet / haiku / fable).${ownModelsThere(providers)}`,
      };
    }
    const own = session();
    if (own !== null) return { ok: true, runner: "own", agent: own, reason: "named" };
    return { ok: false, error: `Nothing was started: the user asked for their own model service, but none of their model services can run on ${host} (${OWN_RULE}) — tell the user.` };
  }
  if (model !== undefined) {
    if (matched !== null) return { ok: true, runner: "own", agent: matched, reason: "model" };
    if (claudeCode) return { ok: true, runner: "claude-code", model, reason: "model" };
    return {
      ok: false,
      error:
        `Nothing was started: none of the user's model services that can run on ${host} has a model matching ${quoted(model)}, ` +
        `and Claude Code can't be used for this account there — tell the user.${ownModelsThere(providers)}${elsewhereSentence(input)}`,
    };
  }
  const own = session();
  if (own !== null) return { ok: true, runner: "own", agent: own, reason: "session" };
  if (claudeCode) return { ok: true, runner: "claude-code", reason: "fallback" };
  return {
    ok: false,
    error:
      `Nothing was started: none of the user's model services can run on ${host} (${OWN_RULE}), and Claude Code can't be used for this account there ` +
      `— tell the user to set up one of the two.${elsewhereSentence(input)}`,
  };
}
