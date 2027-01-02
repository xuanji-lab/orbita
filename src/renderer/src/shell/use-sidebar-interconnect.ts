/**
 * 侧栏「分开看」记着的一边、团队卡片的开合：记在这台电脑上（localStorage），重启后还在。
 * 规则在 sidebar-interconnect.ts，这里只有读写与订阅。
 */
import { useSyncExternalStore } from "react";
import { parseSide, parseTeamFolds, setTeamFolded, SIDEBAR_SIDE_KEY, TEAM_FOLDS_KEY, type SidebarSide } from "./sidebar-interconnect.ts";

function storedItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storeItem(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 存不下只是重启后回到默认
  }
}

function store<T>(key: string, parse: (raw: string | null) => T, serialize: (value: T) => string) {
  let value: T | undefined;
  const listeners = new Set<() => void>();
  const read = (): T => {
    if (value === undefined) value = parse(storedItem(key));
    return value;
  };
  const write = (next: T): void => {
    value = next;
    storeItem(key, serialize(next));
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { read, write, subscribe };
}

const sideStore = store<SidebarSide | null>(SIDEBAR_SIDE_KEY, parseSide, (side) => side ?? "");
const foldStore = store<string[]>(TEAM_FOLDS_KEY, parseTeamFolds, (folds) => JSON.stringify(folds));

export function useSidebarSide(): [SidebarSide | null, (side: SidebarSide) => void] {
  return [useSyncExternalStore(sideStore.subscribe, sideStore.read), sideStore.write];
}

export function useTeamFolded(cardKey: string): [boolean, (folded: boolean) => void] {
  const folds = useSyncExternalStore(foldStore.subscribe, foldStore.read);
  return [folds.includes(cardKey), (folded) => foldStore.write(setTeamFolded(foldStore.read(), cardKey, folded))];
}
