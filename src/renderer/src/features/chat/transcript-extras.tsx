/**
 * 对话区给外面挂东西的口子：ChatView 只管摆，不懂挂进来的是什么。按格的键同 ChatView 里那一格（用户消息是记录 id，助手的文本块是 `记录 id:块下标`）。
 * 历史行是虚拟化的：要在一条消息里找字、滚过去，得先用 revealMessage 让它那一行挂载。
 */
import { createContext, useContext } from "react";
import type { TextQuote } from "@shared/quote";

export const MessageAnnexContext = createContext<((entryKey: string) => React.ReactNode) | null>(null);

export function MessageAnnex(props: { entryKey: string }) {
  const annex = useContext(MessageAnnexContext);
  return annex === null ? null : <>{annex(props.entryKey)}</>;
}

export interface SelectionAction {
  disabledWhy: string | null;
  run: (quote: TextQuote) => void;
}

export interface SelectionActions {
  comment?: SelectionAction;
  toConversation?: SelectionAction;
}

export const SelectionActionsContext = createContext<SelectionActions | null>(null);

const REVEAL_MESSAGE_EVENT = "orbita:reveal-message";

interface RevealMessageRequest {
  messageId: string;
  done: () => void;
}

/** 挂好后调 done；哪个对话区里都没有这条就什么也不做 */
export function revealMessage(messageId: string, done: () => void): void {
  window.dispatchEvent(new CustomEvent<RevealMessageRequest>(REVEAL_MESSAGE_EVENT, { detail: { messageId, done } }));
}

export function onRevealMessage(keys: () => Iterable<string>, reveal: (key: string, done: () => void) => void): () => void {
  const listener = (event: Event): void => {
    const { messageId, done } = (event as CustomEvent<RevealMessageRequest>).detail;
    for (const key of keys()) {
      if (key === messageId || key.startsWith(`${messageId}:`)) {
        reveal(key, done);
        return;
      }
    }
  };
  window.addEventListener(REVEAL_MESSAGE_EVENT, listener);
  return () => window.removeEventListener(REVEAL_MESSAGE_EVENT, listener);
}
