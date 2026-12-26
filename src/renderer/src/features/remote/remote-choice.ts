/**
 * 按「互联电脑 + 共享工作区」记在这台电脑上（localStorage）：不上传，队友不受影响。
 * 选项是互联电脑上的 Claude Code 认的，不是 Orbita 的服务商列表：模型别名见 code.claude.com/docs/en/model-config，
 * 思考档是 --effort 收的档位（ultracode 不是档位，不列）。读回来的值按契约再验一遍，手改过的坏值当没选。
 */
import { isRemoteEffort, isRemoteModel, type RemoteEffort, type RemoteSessionRef } from "../../../../shared/remote-sessions.ts";
import { renamedEntries } from "./renamed-keys.ts";

export interface RemoteChoice {
  /** null = 互联电脑的默认 */
  model: string | null;
  effort: RemoteEffort | null;
}

export const DEFAULT_CHOICE: RemoteChoice = { model: null, effort: null };

/** 第一项「这台互联电脑的默认」不在这里 */
export const REMOTE_MODEL_ALIASES = ["opus", "sonnet", "haiku", "fable", "best", "opusplan", "opus[1m]", "sonnet[1m]"] as const;

export interface ChoiceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY = "orbita.remote-choice.v1";
const MAX_ENTRIES = 100;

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

export function remoteChoiceOf(host: string, dir: string, storage: ChoiceStorage | null = browserStorage()): RemoteChoice {
  const raw = readAll(storage)[entryKey(host, dir)];
  if (typeof raw !== "object" || raw === null) return DEFAULT_CHOICE;
  const model: unknown = Reflect.get(raw, "model");
  const effort: unknown = Reflect.get(raw, "effort");
  return { model: isRemoteModel(model) ? model : null, effort: isRemoteEffort(effort) ? effort : null };
}

export function setRemoteChoice(host: string, dir: string, choice: RemoteChoice, storage: ChoiceStorage | null = browserStorage()): void {
  if (storage === null) return;
  const all = readAll(storage);
  const key = entryKey(host, dir);
  // 重新插入 = 记为最近用过；都是默认就不占地方
  delete all[key];
  if (choice.model !== null || choice.effort !== null) all[key] = { ...(choice.model === null ? {} : { model: choice.model }), ...(choice.effort === null ? {} : { effort: choice.effort }) };
  const keys = Object.keys(all);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete all[stale];
  try {
    storage.setItem(KEY, JSON.stringify(all));
  } catch {
    // 满了 / 被禁：记不住就记不住
  }
}

/** 改名前的电脑名下记着的模型与思考档换到现在的名字下 */
export function renameChoiceHosts(renamed: Readonly<Record<string, string>>, storage: ChoiceStorage | null = browserStorage()): void {
  if (storage === null) return;
  const next = renamedEntries(readAll(storage), renamed);
  if (next === null) return;
  try {
    storage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 满了 / 被禁：记不住就记不住
  }
}

export function choiceArgs(choice: RemoteChoice): { model?: string; effort?: RemoteEffort } {
  return { ...(choice.model === null ? {} : { model: choice.model }), ...(choice.effort === null ? {} : { effort: choice.effort }) };
}

/** 这一轮失败时要说清楚可能是这个选择的问题 */
const sent = new Map<string, RemoteChoice>();
const sentKey = (ref: RemoteSessionRef, turnId: string): string => JSON.stringify([ref.host, ref.dir, ref.sessionId, turnId]);

export function noteSentChoice(ref: RemoteSessionRef, turnId: string, choice: RemoteChoice): void {
  if (choice.model === null && choice.effort === null) return;
  sent.set(sentKey(ref, turnId), choice);
}

export function sentChoiceOf(ref: RemoteSessionRef, turnId: string): RemoteChoice | null {
  return sent.get(sentKey(ref, turnId)) ?? null;
}
