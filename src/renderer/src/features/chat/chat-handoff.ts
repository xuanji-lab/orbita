import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { SessionMeta } from "@shared/session";
import type { Messages } from "../../messages-en.ts";
import { expandTaskTokens, taskRefToken } from "../../../../shared/task-ref.ts";
import { branchAnchorIds, indexToolResults } from "./tool-results.ts";

/**
 * 转交挂在哪条回答后面：与回答下面那一行（复制 / 分支）同一个锚点，
 * 「已转交 · 打开」才画得到同一处。工具结果与回答下面那一行同一份索引：调用还没落定的那条回答不当锚点。
 * 还在回答（turnActive）或一条回答都没有 → null，此时不能转交。
 */
export function handoffAnchorOf(transcript: readonly TranscriptItem[], turnActive: boolean): string | null {
  return [...branchAnchorIds(transcript, indexToolResults(transcript), turnActive)].at(-1) ?? null;
}

/**
 * 侧栏聊天行菜单里「转交给智能体」为什么点不了；null = 能点。
 * 开着的那条看得到记录，按锚点说；没开着的只知道它是不是正在回答——有没有回答要打开才知道，
 * 那种情况放行，打开后小表的确认键在找到回答之前自己是灰的。
 */
export function chatHandoffBlock(chat: { open: boolean; anchor: string | null; replying: boolean }, t: Messages): string | null {
  if (chat.replying) return t.chat.handoffWaitReply;
  if (chat.open && chat.anchor === null) return t.chat.handoffNeedsReply;
  return null;
}

/** 转交出来的那条任务的第一句：聊天的引用，加上用户补的一句；没补就用 fallback */
export function handoffPrompt(chat: { id: string; title: string }, extra: string, fallback: string): string {
  const sentence = extra.trim() === "" ? fallback : extra.trim();
  return expandTaskTokens(`${taskRefToken(chat.id)} ${sentence}`, [chat]);
}

/** 这条聊天转交出去的任务，按挂在哪条回答后面分组，组内按转交先后 */
export function handoffMarksOf(sessions: readonly SessionMeta[], chatId: string): ReadonlyMap<string, readonly SessionMeta[]> {
  const marks = new Map<string, SessionMeta[]>();
  for (const meta of [...sessions].sort((a, b) => a.createdAt - b.createdAt)) {
    if (meta.fromChat?.chatId !== chatId) continue;
    const list = marks.get(meta.fromChat.afterItemId) ?? [];
    list.push(meta);
    marks.set(meta.fromChat.afterItemId, list);
  }
  return marks;
}
