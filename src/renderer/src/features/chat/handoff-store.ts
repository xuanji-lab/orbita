/**
 * 交给互联电脑的交接在 renderer 这一侧的一份镜像：按发起会话存主进程推来的整份 HandoffView[]，
 * 面板（子会话列表）、右栏入口的计数、投递时找标题都读这一份。主进程是真值（shared/handoff.ts），
 * 这里只缓存与通知。
 */
import { useEffect, useSyncExternalStore } from "react";
import type { HandoffView } from "@shared/handoff";
import { api } from "../../api";

const byParent = new Map<string, readonly HandoffView[]>();
/** 交接 id → 标题：投递信封里写子的名字用（交接没有本机 SessionMeta） */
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
  /** 主进程推来的 changed 事件（App 订阅一次，转给这里） */
  changed: (parentId: string, list: readonly HandoffView[]): void => put(parentId, list),
  /** 启动时取回的回报带着标题：先记下，投递时用 */
  remember: (id: string, title: string): void => {
    titles.set(id, title);
  },
  titleOf: (id: string): string | undefined => titles.get(id),
};

/** 这个发起会话名下的交接（没有 = 空数组；parentId 为 null 也给空） */
export function useHandoffs(parentId: string | null): readonly HandoffView[] {
  useEffect(() => {
    if (parentId !== null) ensureLoaded(parentId);
  }, [parentId]);
  return useSyncExternalStore(subscribe, () => (parentId === null ? EMPTY : (byParent.get(parentId) ?? EMPTY)));
}
