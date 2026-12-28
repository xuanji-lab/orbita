/**
 * 互联页把「此刻的状态」交给「问璇玑」：点按钮那一下才登记读取函数并读，不随每次渲染往上推。
 */
import { createContext } from "react";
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
