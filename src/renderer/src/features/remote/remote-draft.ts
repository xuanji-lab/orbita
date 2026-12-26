/**
 * 本地会话的草稿只在内存里；这里落盘，因为 RemoteChat 以会话为 key、每换一条就整个重挂，且要求退出重开还在。
 * 还没发第一句的新会话不记：它不在任何列表里，离开之后回不去，记下来只会留一条永远读不到的。
 */
import type { RemoteChatTarget } from "./remote-chat.ts";
import { renamedEntries } from "./renamed-keys.ts";

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY = "orbita.remote-draft.v1";
const MAX_ENTRIES = 100;

type DraftTarget = Pick<RemoteChatTarget, "host" | "dir" | "sessionId" | "isNew">;

function browserStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const entryKey = (target: DraftTarget): string => JSON.stringify([target.host, target.dir, target.sessionId]);

function readAll(storage: DraftStorage | null): Record<string, unknown> {
  if (storage === null) return {};
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "null");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

export function remoteDraftOf(target: DraftTarget, storage: DraftStorage | null = browserStorage()): string {
  if (target.isNew) return "";
  const raw = readAll(storage)[entryKey(target)];
  return typeof raw === "string" ? raw : "";
}

export function initialRemoteDraft(target: DraftTarget & Pick<RemoteChatTarget, "initialDraft">, storage: DraftStorage | null = browserStorage()): string {
  return target.initialDraft ?? remoteDraftOf(target, storage);
}

export function setRemoteDraft(target: DraftTarget, text: string, storage: DraftStorage | null = browserStorage()): void {
  if (storage === null || target.isNew) return;
  const all = readAll(storage);
  const key = entryKey(target);
  const had = key in all;
  if (text.trim() === "") {
    if (!had) return;
    delete all[key];
  } else {
    if (all[key] === text) return;
    // 重新插入 = 记为最近写过：超出上限时丢最久没碰的
    delete all[key];
    all[key] = text;
    const keys = Object.keys(all);
    for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete all[stale];
  }
  try {
    storage.setItem(KEY, JSON.stringify(all));
  } catch {
    // 满了 / 被禁：记不住就记不住
  }
}

/** 改名前的电脑名下记着的草稿换到现在的名字下 */
export function renameDraftHosts(renamed: Readonly<Record<string, string>>, storage: DraftStorage | null = browserStorage()): void {
  if (storage === null) return;
  const next = renamedEntries(readAll(storage), renamed);
  if (next === null) return;
  try {
    storage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 写不进去：旧名字下的草稿留在原处
  }
}
