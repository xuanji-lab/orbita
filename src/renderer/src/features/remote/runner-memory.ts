/**
 * 在一台互联电脑上，每个跑的人（Orbita、Claude Code……）最后用的模型与档：按「电脑 + 跑的人」记在这台电脑上（localStorage）。
 * 选模型卡片里点一个跑的人时，从这里带回它上次的模型与档。读回来的值按契约再验一遍，坏值当没记过。
 */
import { isRemoteAgentChoice } from "../../../../shared/remote-agent.ts";
import { isRemoteEffort, isRemoteModel } from "../../../../shared/remote-sessions.ts";
import type { RunnerId, RunnerMemory } from "../settings/picker-card-model.ts";
import type { ChoiceStorage } from "./remote-choice.ts";
import { renamedEntries } from "./renamed-keys.ts";

const KEY = "orbita.runner-memory.v1";
const MAX_ENTRIES = 100;

function browserStorage(): ChoiceStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const entryKey = (host: string, runner: RunnerId): string => JSON.stringify([host, runner]);

function readAll(storage: ChoiceStorage | null): Record<string, unknown> {
  if (storage === null) return {};
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "null");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

function parse(raw: unknown, runner: RunnerId): RunnerMemory | null {
  if (typeof raw !== "object" || raw === null) return null;
  if (runner === "orbita") return isRemoteAgentChoice(raw) ? { kind: "orbita", choice: raw } : null;
  const model: unknown = Reflect.get(raw, "model");
  const effort: unknown = Reflect.get(raw, "effort");
  return { kind: "agent", model: isRemoteModel(model) ? model : null, effort: isRemoteEffort(effort) ? effort : null };
}

export function runnerMemoryOf(host: string, runner: RunnerId, storage: ChoiceStorage | null = browserStorage()): RunnerMemory | null {
  return parse(readAll(storage)[entryKey(host, runner)], runner);
}

export function setRunnerMemory(host: string, runner: RunnerId, memory: RunnerMemory, storage: ChoiceStorage | null = browserStorage()): void {
  if (storage === null) return;
  const all = readAll(storage);
  const key = entryKey(host, runner);
  delete all[key];
  all[key] = memory.kind === "orbita" ? memory.choice : { model: memory.model, effort: memory.effort };
  const keys = Object.keys(all);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete all[stale];
  try {
    storage.setItem(KEY, JSON.stringify(all));
  } catch {
    // 记不住就记不住
  }
}

/** 改名前的电脑名下记着的换到现在的名字下 */
export function renameRunnerMemoryHosts(renamed: Readonly<Record<string, string>>, storage: ChoiceStorage | null = browserStorage()): void {
  if (storage === null) return;
  const next = renamedEntries(readAll(storage), renamed);
  if (next === null) return;
  try {
    storage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 记不住就记不住
  }
}
