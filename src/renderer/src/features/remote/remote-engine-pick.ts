/**
 * 互联会话的输入框里选的是哪种引擎、哪一个模型：Claude Code（互联电脑上的），或 Orbita 用我自己的服务。
 * 按「互联电脑 + 共享工作区」记在这台电脑上（localStorage），与 Claude Code 的模型 / 思考档那份分开记。
 * 已经开了的会话引擎定死：Claude Code 的会话只能是 Claude Code；Orbita 的会话只能在我的服务之间换。
 */
import type { ProviderDto } from "@shared/provider";
import type { HandoffEnginePick } from "../../../../shared/handoff.ts";
import { isRemoteAgentChoice, pickerProviderOf, type PickerProvider, type RemoteAgentChoice, type RemoteAgentInfo, type RemotePickerPlan } from "../../../../shared/remote-agent.ts";
import type { ThinkingLevel } from "../../../../shared/thinking.ts";
import type { ChoiceStorage } from "./remote-choice.ts";
import { renamedEntries } from "./renamed-keys.ts";

export type RemoteEnginePick = { kind: "claude-code" } | { kind: "orbita"; choice: RemoteAgentChoice };

const KEY = "orbita.remote-engine.v1";
const MAX_ENTRIES = 100;
const DEFAULT_THINKING: ThinkingLevel = "medium";

function browserStorage(): ChoiceStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const entryKey = (host: string, dir: string): string => JSON.stringify([host, dir]);

function readAll(storage: ChoiceStorage | null): Record<string, unknown> {
  if (storage === null) return {};
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "null");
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

/** 改名前的电脑名下记着的引擎换到现在的名字下 */
export function renameEngineHosts(renamed: Readonly<Record<string, string>>, storage: ChoiceStorage | null = browserStorage()): void {
  if (storage === null) return;
  const next = renamedEntries(readAll(storage), renamed);
  if (next === null) return;
  try {
    storage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 记不住就记不住
  }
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

function firstModel(providers: readonly ProviderDto[], ids: readonly string[], thinking: ThinkingLevel): RemoteAgentChoice | null {
  for (const id of ids) {
    const model = providers.find((provider) => provider.id === id)?.models.declared[0];
    if (model !== undefined) return { providerId: id, modelId: model.id, thinkingLevel: thinking };
  }
  return null;
}

function offered(providers: readonly ProviderDto[], plan: RemotePickerPlan, choice: RemoteAgentChoice): boolean {
  if (!plan.providerIds.includes(choice.providerId)) return false;
  return providers.find((provider) => provider.id === choice.providerId)?.models.declared.some((model) => model.id === choice.modelId) === true;
}

/**
 * 此刻生效的选择。null = 什么都发不了（这条是 Orbita 的会话而我的服务一个都用不了）。
 * - 已开的 Claude Code 会话：恒为 Claude Code；
 * - 已开的 Orbita 会话：记着的那个（还在菜单里的话），不然是会话自己用的那个，再不然是菜单里的第一个；
 * - 新开的：记着的那个，不然 Claude Code（能用的话），不然菜单里的第一个。
 */
export function effectiveEnginePick(input: {
  stored: RemoteEnginePick | null;
  plan: RemotePickerPlan;
  providers: readonly ProviderDto[];
  /** 已开会话的引擎；缺席 = 新开 */
  session: { agent: RemoteAgentInfo | null } | null;
}): RemoteEnginePick | null {
  const { stored, plan, providers, session } = input;
  if (session !== null && session.agent === null) return { kind: "claude-code" };
  if (stored?.kind === "orbita" && offered(providers, plan, stored.choice)) return stored;
  const thinking = stored?.kind === "orbita" ? stored.choice.thinkingLevel : DEFAULT_THINKING;
  if (session !== null && session.agent !== null) {
    const own = { providerId: session.agent.provider.id, modelId: session.agent.modelId, thinkingLevel: thinking };
    if (offered(providers, plan, own)) return { kind: "orbita", choice: own };
    const first = firstModel(providers, plan.providerIds, thinking);
    return first === null ? null : { kind: "orbita", choice: first };
  }
  if (plan.claudeCode) return { kind: "claude-code" };
  const first = firstModel(providers, plan.providerIds, thinking);
  return first === null ? null : { kind: "orbita", choice: first };
}
