/**
 * 互联会话的输入框里选的是哪种引擎、哪一个模型：Claude Code（互联电脑上的），或 Orbita 用我自己的服务。
 * 新开的会话按「互联电脑 + 共享工作区」记在这台电脑上（localStorage），与 Claude Code 的模型 / 思考档那份分开记。
 * 已经开了的 Orbita 会话另按「电脑 + 工作区 + 会话」记：每发出一句记下那一句用的，在这条会话里换的也只记在这条下，
 * 不动工作区那一份（新会话照旧从工作区那一份起）。
 * 已经开了的会话引擎定死：Claude Code 的会话只能是 Claude Code；Orbita 的会话只能在我的服务之间换。
 */
import type { BuiltinProvider } from "@shared/agent-ipc";
import type { ProviderDto } from "@shared/provider";
import type { HandoffEnginePick } from "../../../../shared/handoff.ts";
import { defaultThinkingLevel, modelThinkingLevels } from "../../../../shared/model-defaults.ts";
import { isRemoteAgentChoice, pickerProviderOf, type PickerProvider, type RemoteAgentChoice, type RemoteAgentInfo, type RemotePickerPlan } from "../../../../shared/remote-agent.ts";
import type { ThinkingLevel } from "../../../../shared/thinking.ts";
import { declaredThinkingLevels, modelPreferenceById } from "../settings/providers-view-model.ts";
import type { ChoiceStorage } from "./remote-choice.ts";
import { renamedEntries } from "./renamed-keys.ts";

export type RemoteEnginePick = { kind: "claude-code" } | { kind: "orbita"; choice: RemoteAgentChoice };

const KEY = "orbita.remote-engine.v1";
const SESSION_KEY = "orbita.remote-session-engine.v1";
const MAX_ENTRIES = 100;
const MAX_SESSION_ENTRIES = 300;

function browserStorage(): ChoiceStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const entryKey = (host: string, dir: string): string => JSON.stringify([host, dir]);

function readAll(storage: ChoiceStorage | null, key = KEY): Record<string, unknown> {
  if (storage === null) return {};
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? "null");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

/** null = 没选过 */
export function storedEnginePick(host: string, dir: string, storage: ChoiceStorage | null = browserStorage()): RemoteEnginePick | null {
  const raw = readAll(storage)[entryKey(host, dir)];
  if (raw === "claude-code") return { kind: "claude-code" };
  return isRemoteAgentChoice(raw) ? { kind: "orbita", choice: raw } : null;
}

export function storeEnginePick(host: string, dir: string, pick: RemoteEnginePick, storage: ChoiceStorage | null = browserStorage()): void {
  if (storage === null) return;
  const all = readAll(storage);
  const key = entryKey(host, dir);
  delete all[key];
  all[key] = pick.kind === "claude-code" ? "claude-code" : pick.choice;
  const keys = Object.keys(all);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete all[stale];
  try {
    storage.setItem(KEY, JSON.stringify(all));
  } catch {
    // 记不住就记不住
  }
}

const sessionKey = (host: string, dir: string, sessionId: string): string => JSON.stringify([host, dir, sessionId]);

/** 这条已开的 Orbita 会话在这台电脑上记着的；null = 没记过（别的安装开的、或老版本时发的） */
export function sessionEnginePick(host: string, dir: string, sessionId: string, storage: ChoiceStorage | null = browserStorage()): RemoteEnginePick | null {
  const raw = readAll(storage, SESSION_KEY)[sessionKey(host, dir, sessionId)];
  return isRemoteAgentChoice(raw) ? { kind: "orbita", choice: raw } : null;
}

export function storeSessionEnginePick(host: string, dir: string, sessionId: string, choice: RemoteAgentChoice, storage: ChoiceStorage | null = browserStorage()): void {
  if (storage === null) return;
  const all = readAll(storage, SESSION_KEY);
  const key = sessionKey(host, dir, sessionId);
  delete all[key];
  all[key] = { providerId: choice.providerId, modelId: choice.modelId, thinkingLevel: choice.thinkingLevel };
  const keys = Object.keys(all);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_SESSION_ENTRIES))) delete all[stale];
  try {
    storage.setItem(SESSION_KEY, JSON.stringify(all));
  } catch {
    // 记不住就记不住
  }
}

/**
 * 在输入框的卡片里换了引擎、模型或档：第一句之前记在工作区下（下一条新会话从它起）；
 * 已开的会话只记在这条会话下
 */
export function rememberPick(target: { host: string; dir: string; sessionId: string; isNew: boolean }, next: RemoteEnginePick, storage: ChoiceStorage | null = browserStorage()): void {
  if (target.isNew) {
    storeEnginePick(target.host, target.dir, next, storage);
    return;
  }
  if (next.kind === "orbita") storeSessionEnginePick(target.host, target.dir, target.sessionId, next.choice, storage);
}

/** 用我的服务发出了一句（新开的第一句也算）：这条会话之后照它发，直到在这条会话里换 */
export function rememberSent(target: { host: string; dir: string; sessionId: string }, sent: RemoteEnginePick, storage: ChoiceStorage | null = browserStorage()): void {
  if (sent.kind === "orbita") storeSessionEnginePick(target.host, target.dir, target.sessionId, sent.choice, storage);
}

/** 改名前的电脑名下记着的引擎（工作区的与会话的两份）换到现在的名字下 */
export function renameEngineHosts(renamed: Readonly<Record<string, string>>, storage: ChoiceStorage | null = browserStorage()): void {
  if (storage === null) return;
  for (const key of [KEY, SESSION_KEY]) {
    const next = renamedEntries(readAll(storage, key), renamed);
    if (next === null) continue;
    try {
      storage.setItem(key, JSON.stringify(next));
    } catch {
      // 记不住就记不住
    }
  }
}

/** 我的服务的一个型号要用哪一档：想要的那档它给就用，不然是这个型号的默认档（没有想要的也是默认档） */
export type LevelFor = (providerId: string, modelId: string, wish: ThinkingLevel | null) => ThinkingLevel;

export function orbitaLevelFor(providers: readonly ProviderDto[], catalog: readonly BuiltinProvider[]): LevelFor {
  return (providerId, modelId, wish) => {
    const supported = modelThinkingLevels(modelId, catalog, null, modelPreferenceById(providers, providerId), declaredThinkingLevels(providers, providerId, modelId));
    return wish !== null && (supported === null || supported.includes(wish)) ? wish : defaultThinkingLevel(modelId, supported);
  };
}

/** 本机菜单的同一个口径：开着、配好了钥匙（或不要钥匙）、声明了模型 */
export function pickerProvidersOf(providers: readonly ProviderDto[]): PickerProvider[] {
  return providers.map(pickerProviderOf);
}

/** 记着的「我的服务」那些（记成 Claude Code 的不算）：报给主进程，交接挑服务时用 */
export function storedAgentPicks(storage: ChoiceStorage | null = browserStorage()): HandoffEnginePick[] {
  const out: HandoffEnginePick[] = [];
  for (const [key, raw] of Object.entries(readAll(storage))) {
    if (!isRemoteAgentChoice(raw)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const [host, dir]: unknown[] = parsed;
    if (typeof host === "string" && host !== "" && typeof dir === "string" && dir !== "") out.push({ host, dir, choice: raw });
  }
  return out;
}

function firstModel(providers: readonly ProviderDto[], ids: readonly string[], wish: ThinkingLevel | null, levelFor: LevelFor): RemoteAgentChoice | null {
  for (const id of ids) {
    const model = providers.find((provider) => provider.id === id)?.models.declared[0];
    if (model !== undefined) return { providerId: id, modelId: model.id, thinkingLevel: levelFor(id, model.id, wish) };
  }
  return null;
}

function offered(providers: readonly ProviderDto[], plan: RemotePickerPlan, choice: { providerId: string; modelId: string }): boolean {
  if (!plan.providerIds.includes(choice.providerId)) return false;
  return providers.find((provider) => provider.id === choice.providerId)?.models.declared.some((model) => model.id === choice.modelId) === true;
}

/**
 * 此刻生效的选择。null = 什么都发不了（这条是 Orbita 的会话而我的服务一个都用不了）。
 * - 已开的 Claude Code 会话：恒为 Claude Code；
 * - 已开的 Orbita 会话：这条会话记着的那个（还在菜单里的话），不然是会话自己上一轮用的那个，再不然是菜单里的第一个；
 *   档：记着的，不然上一轮用的（新助手才说得出），不然这个型号的默认档；
 * - 新开的：工作区记着的那个，不然 Claude Code（能用的话），不然菜单里的第一个。
 * 无论哪一支，型号不给的档都换成它的默认档：显示的与发出去的是同一档。
 */
export function effectiveEnginePick(input: {
  stored: RemoteEnginePick | null;
  plan: RemotePickerPlan;
  providers: readonly ProviderDto[];
  /** 已开会话的引擎；缺席 = 新开 */
  session: { agent: RemoteAgentInfo | null } | null;
  levelFor: LevelFor;
}): RemoteEnginePick | null {
  const { stored, plan, providers, session, levelFor } = input;
  if (session !== null && session.agent === null) return { kind: "claude-code" };
  if (stored?.kind === "orbita" && offered(providers, plan, stored.choice)) {
    const { providerId, modelId, thinkingLevel } = stored.choice;
    return { kind: "orbita", choice: { providerId, modelId, thinkingLevel: levelFor(providerId, modelId, thinkingLevel) } };
  }
  const wish = stored?.kind === "orbita" ? stored.choice.thinkingLevel : (session?.agent?.thinkingLevel ?? null);
  if (session !== null && session.agent !== null) {
    const own = { providerId: session.agent.provider.id, modelId: session.agent.modelId };
    if (offered(providers, plan, own)) return { kind: "orbita", choice: { ...own, thinkingLevel: levelFor(own.providerId, own.modelId, wish) } };
    const first = firstModel(providers, plan.providerIds, wish, levelFor);
    return first === null ? null : { kind: "orbita", choice: first };
  }
  if (plan.claudeCode) return { kind: "claude-code" };
  const first = firstModel(providers, plan.providerIds, wish, levelFor);
  return first === null ? null : { kind: "orbita", choice: first };
}
