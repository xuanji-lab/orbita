/**
 * 对话区给外面挂东西的两个口子（ChatView 只管摆，不懂挂进来的是什么）：
 * - 消息下面的附注（MessageAnnex）：按格的键要一段节点，键同 ChatView 里那一格（用户消息是记录 id，助手的文本块是 `记录 id:块下标`）。
 *   互联电脑会话里的意见挂在这里。
 * - 划选浮条上多出来的动作（SelectionActions）：缺席的不出；disabledWhy 不为 null 时按钮停用，浮条里写一句为什么。
 * - 把一条消息挂上页面（revealMessage）：历史行虚拟化之后，要在一条消息里找字、滚过去，得先让它那一行挂载。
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

/** 让含这条消息（记录 id）的历史行挂载并滚到视口里，挂好后调 done；哪个对话区里都没有这条就什么也不做 */
export function revealMessage(messageId: string, done: () => void): void {
  window.dispatchEvent(new CustomEvent<RevealMessageRequest>(REVEAL_MESSAGE_EVENT, { detail: { messageId, done } }));
}

/** 对话区那一侧：按记录 id 找到它的历史行（用户消息的键就是 id，助手文本块的键是 `id:块下标`），交给 reveal */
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
