import { useCallback, useEffect, useRef, useState } from "react";
import { REMOTE_TREE_BATCH, type RemoteTreeRef } from "../../../../shared/remote-files.ts";
import type { RemoteSessionState } from "../../../../shared/remote-sessions.ts";
import { api } from "../../api";
import { remoteTurnEnded } from "./panel-claim.ts";
import {
  dropGone,
  folderKey,
  mergePage,
  nextBatch,
  REMOTE_TREE_POLL_MS,
  refreshLimit,
  refreshTargets,
  TREE_CACHE_WORKSPACES,
  type FolderState,
  type ListedPage,
} from "./remote-tree-view.ts";

interface TreeMemory {
  folders: Map<string, FolderState>;
  expanded: Set<string>;
  unsupported: boolean;
}

/**
 * 上一次看到的树：按「互联电脑 + 工作区目录」记在 renderer 内存里，重开面板 / 文件夹先画它，回话到了再换。
 * 只记最近 TREE_CACHE_WORKSPACES 个工作区；应用重开（或窗口重载）就没了。
 */
const memory = new Map<string, TreeMemory>();

function memoryFor(key: string): TreeMemory {
  const found = memory.get(key);
  if (found !== undefined) {
    memory.delete(key);
    memory.set(key, found);
    return found;
  }
  const made: TreeMemory = { folders: new Map(), expanded: new Set(), unsupported: false };
  memory.set(key, made);
  while (memory.size > TREE_CACHE_WORKSPACES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
  return made;
}

/** 同时在问的文件夹个数：一次刷新几十个展开着的文件夹，不一起压到一条线上 */
const PARALLEL = 4;

async function inPool<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (item !== undefined) await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, lane));
}

export interface RemoteTree {
  folder: (root: string, path: string) => FolderState | undefined;
  expanded: (root: string, path: string) => boolean;
  loading: (root: string, path: string) => boolean;
  toggle: (root: string, path: string) => void;
  more: (root: string, path: string) => void;
  refresh: () => void;
  refreshing: boolean;
  unsupported: boolean;
  /** 每次有文件夹换了内容就加一：开着的预览据此看自己要不要重取 */
  version: number;
}

/**
 * 一个工作区的树：根在 roots 里；面板挂着才问。刷新的三个时机：挂上时、手动、会话这一轮跑完；
 * 窗口在前台时每 REMOTE_TREE_POLL_MS 再看一次展开着的文件夹，窗口藏起来就停。
 */
export function useRemoteTree(ref: RemoteTreeRef, roots: readonly string[], sessionState: RemoteSessionState | null, enabled: boolean): RemoteTree {
  const key = `${ref.host}\u0000${ref.dir}`;
  const mem = memoryFor(key);
  const [version, setVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [, setLoadingTick] = useState(0);
  const loadingRef = useRef(new Set<string>());
  const aliveRef = useRef(true);
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const bump = (): void => setVersion((value) => value + 1);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const list = useCallback(
    async (root: string, path: string, offset: number, limit: number): Promise<void> => {
      const folder = folderKey(root, path);
      loadingRef.current.add(folder);
      setLoadingTick((value) => value + 1);
      let page: ListedPage;
      try {
        const result = await api.remoteFiles.list({ host: ref.host, dir: ref.dir, root, path, offset, limit });
        page = result.ok ? { ok: true, entries: result.entries, offset: result.offset, total: result.total, truncated: result.truncated } : { ok: false, failure: result.failure };
      } catch {
        page = { ok: false, failure: "offline" };
      }
      loadingRef.current.delete(folder);
      const state = memoryFor(key);
      state.unsupported = !page.ok && page.failure === "unsupported";
      state.folders.set(folder, mergePage(state.folders.get(folder), page));
      if (!page.ok && path !== root && (page.failure === "missing" || page.failure === "not-directory")) {
        state.expanded = dropGone(state.expanded, root, path);
        state.folders.delete(folder);
      }
      if (aliveRef.current) {
        setLoadingTick((value) => value + 1);
        bump();
      }
    },
    [key, ref.host, ref.dir],
  );

  const refresh = useCallback((): void => {
    const state = memoryFor(key);
    const targets = refreshTargets(rootsRef.current, state.expanded);
    setRefreshing(true);
    void inPool(targets, (target) => list(target.root, target.path, 0, refreshLimit(state.folders.get(folderKey(target.root, target.path))?.entries.length ?? 0))).finally(() => {
      if (aliveRef.current) setRefreshing(false);
    });
  }, [key, list]);

  const rootsKey = roots.join("\u0000");
  useEffect(() => {
    if (enabled) refresh();
  }, [enabled, rootsKey, refresh]);

  useEffect(() => {
    if (!enabled) return undefined;
    let timer: number | null = null;
    const arm = (): void => {
      if (timer !== null) window.clearInterval(timer);
      // 老助手不认识文件树的命令：只在挂上、手动刷新、一轮跑完时再问，不每隔一阵去碰
      const tick = (): void => {
        if (!memoryFor(key).unsupported) refresh();
      };
      timer = document.visibilityState === "visible" ? window.setInterval(tick, REMOTE_TREE_POLL_MS) : null;
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") refresh();
      arm();
    };
    arm();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [enabled, key, refresh]);

  const lastState = useRef(sessionState);
  useEffect(() => {
    const prev = lastState.current;
    lastState.current = sessionState;
    if (enabled && remoteTurnEnded(prev, sessionState)) refresh();
  }, [enabled, sessionState, refresh]);

  const toggle = (root: string, path: string): void => {
    const folder = folderKey(root, path);
    if (mem.expanded.has(folder)) {
      mem.expanded.delete(folder);
      bump();
      return;
    }
    mem.expanded.add(folder);
    bump();
    const known = mem.folders.get(folder);
    void list(root, path, 0, refreshLimit(known?.entries.length ?? REMOTE_TREE_BATCH));
  };

  const more = (root: string, path: string): void => {
    const known = mem.folders.get(folderKey(root, path));
    const batch = known === undefined ? null : nextBatch(known);
    if (batch !== null) void list(root, path, batch.offset, batch.limit);
  };

  return {
    folder: (root, path) => mem.folders.get(folderKey(root, path)),
    expanded: (root, path) => mem.expanded.has(folderKey(root, path)),
    loading: (root, path) => loadingRef.current.has(folderKey(root, path)),
    toggle,
    more,
    refresh,
    refreshing,
    unsupported: mem.unsupported,
    version,
  };
}
