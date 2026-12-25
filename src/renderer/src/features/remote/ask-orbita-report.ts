/**
 * 互联三页把「此刻的状态」交给「问璇玑」：页面只登记一个读取函数，点按钮那一下才读，不随每次渲染往上推。
 * 同一时刻只有一页在登记：从列表进加电脑 / 线路页时列表先退出（active = false），回来再登记。
 */
import { createContext, useContext, useEffect, useRef } from "react";
import type { AskPageState } from "./ask-orbita.ts";

type Snapshot = () => AskPageState;

export interface AskReporter {
  set: (read: Snapshot) => void;
  clear: (read: Snapshot) => void;
}

export const AskOrbitaContext = createContext<AskReporter | null>(null);

/** 按钮那一行要的：能不能问、问、去添加服务商 */
export interface AskOrbitaActions {
  enabled: boolean;
  ask: () => void;
  addProvider: () => void;
}

export const AskOrbitaActionsContext = createContext<AskOrbitaActions | null>(null);

export function createAskReporter(): AskReporter & { read: () => AskPageState | null } {
  let current: Snapshot | null = null;
  return {
    set: (read) => {
      current = read;
    },
    clear: (read) => {
      if (current === read) current = null;
    },
    read: () => (current === null ? null : current()),
  };
}

export function useAskReport(snapshot: Snapshot, active = true): void {
  const reporter = useContext(AskOrbitaContext);
  const latest = useRef(snapshot);
  latest.current = snapshot;
  useEffect(() => {
    if (reporter === null || !active) return;
    const read: Snapshot = () => latest.current();
    reporter.set(read);
    return () => reporter.clear(read);
  }, [reporter, active]);
}
