/**
 * 没等到结果的工具调用怎么说（2026-12-20）。interruptedToolCallIds 判出「结果永远不会来」的调用（不在跑的轮里、
 * 没有结果帧），对话区把它们画成静止的一行；这里只管**措辞**——同一种静止，说法看这份记录是谁的、是不是互联电脑刚确认过的：
 *
 * - by-you：本地会话（默认），与互联电脑刚确认过、确实没在跑的我自己的会话——「被你打断」「已中断 · 未执行」，同以前。
 * - ended：互联电脑确认过、没在跑的别人的会话——同样是中断了，但不是你打断的：「已中断」，不带主语。
 * - unseen：还没被互联电脑确认的内容（本机缓存那一推、正在检查、连不上）或分不清还在不在跑的副本——那几步只是
 *   「上次看到时还没有结果」：不说中断、不说谁，组头不写「工作了多久」，内容多旧由对话区底部那一句交代。
 *
 * 判定（哪种）在 remote-chat.ts 的 remoteUnansweredCalls；RemoteChat 用 UnansweredCallsContext 提供。本地会话不提供，
 * 取默认值 by-you，与以前一字不差。interruptedToolCallIds 本身不动。
 */
import { createContext, useContext } from "react";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";

export type UnansweredCalls = "by-you" | "ended" | "unseen";

export const UnansweredCallsContext = createContext<UnansweredCalls>("by-you");

export interface UnansweredWording {
  /** 过程组头那一句；null = 不说怎么收场（照常写做了什么，但不写「工作了多久」） */
  head: string | null;
  /** 那一步的状态词 */
  step: string;
  /** 工具组收起时的「N 个…」 */
  count: (n: number) => string;
  /** 那一步的图标：中断了的是划掉的圈，没看到结果的是虚线圈 */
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
