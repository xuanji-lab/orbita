/** 主进程是真值（shared/handoff.ts），这里只缓存与通知。 */
import { useEffect, useSyncExternalStore } from "react";
import type { HandoffView } from "@shared/handoff";
import { api } from "../../api";
import { storedAgentPicks } from "../remote/remote-engine-pick.ts";

const byParent = new Map<string, readonly HandoffView[]>();
/** 投递信封里写子的名字用：交接没有本机 SessionMeta */
const titles = new Map<string, string>();
const listeners = new Set<() => void>();
const asked = new Set<string>();
const EMPTY: readonly HandoffView[] = [];

function emit(): void {
  for (const listener of listeners) listener();
}

function put(parentId: string, list: readonly HandoffView[]): void {
  byParent.set(parentId, list);
  for (const view of list) titles.set(view.id, view.title);
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 第一次有人看这个发起会话时取一次，之后靠 changed 事件整份换 */
function ensureLoaded(parentId: string): void {
  if (asked.has(parentId)) return;
  asked.add(parentId);
  void api.handoff
    .list(parentId)
    .then((list) => {
      // 取回之前事件已经推来过一份：事件更新，不让旧回执盖掉
      if (!byParent.has(parentId)) put(parentId, list);
    })
    .catch(() => asked.delete(parentId));
}

export const handoffStore = {
  changed: (parentId: string, list: readonly HandoffView[]): void => put(parentId, list),
  remember: (id: string, title: string): void => {
    titles.set(id, title);
  },
  titleOf: (id: string): string | undefined => titles.get(id),
};

/** 链接会话输入框记着的服务整份报给主进程：起来时一次，改选后一次 */
export function reportEnginePicks(): void {
  void api.handoff.notePicks(storedAgentPicks()).catch(() => undefined);
}

export function useHandoffs(parentId: string | null): readonly HandoffView[] {
  useEffect(() => {
    if (parentId !== null) ensureLoaded(parentId);
  }, [parentId]);
  return useSyncExternalStore(subscribe, () => (parentId === null ? EMPTY : (byParent.get(parentId) ?? EMPTY)));
}
