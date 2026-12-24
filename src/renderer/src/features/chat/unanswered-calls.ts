/**
 * 只管没等到结果的工具调用的措辞，判定在 remote-chat.ts 的 remoteUnansweredCalls。
 * 本地会话不提供这个上下文，取默认值 by-you，措辞与没有它时一字不差。
 */
import { createContext, useContext } from "react";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";

export type UnansweredCalls = "by-you" | "ended" | "unseen";

export const UnansweredCallsContext = createContext<UnansweredCalls>("by-you");

export interface UnansweredWording {
  /** null = 不说怎么收场（照常写做了什么，但不写「工作了多久」） */
  head: string | null;
  step: string;
  count: (n: number) => string;
  icon: "circle-off" | "circle-dashed";
}

export function unansweredWording(mode: UnansweredCalls, t: Messages): UnansweredWording {
  if (mode === "by-you") return { head: t.chat.processInterrupted, step: t.chat.toolInterrupted, count: t.chat.interruptedCount, icon: "circle-off" };
  if (mode === "ended") return { head: t.chat.processEnded, step: t.chat.toolInterrupted, count: t.chat.interruptedCount, icon: "circle-off" };
  return { head: null, step: t.chat.toolUnseen, count: t.chat.unseenCount, icon: "circle-dashed" };
}

export function useUnansweredWording(): UnansweredWording {
  return unansweredWording(useContext(UnansweredCallsContext), useT());
}
