/**
 * 互联电脑上的会话里，每条回答上方那一行「哪个模型答的」：一条回答 = 一条用户消息之后、下一条用户消息之前的全部
 * 记录（中间的工具步骤都算这一条），这一行挂在视图里这条回答的第一行上。模型取这条回答里第一条写明了模型的记录；
 * 一条都没写明（Claude Code 记录里没有 message.model，转出来是 unknown）就不挂，不猜。
 * 还在逐字长的那一条不算：它的模型是借上一条的
 */
import type { TranscriptRecord } from "@shared/session";
import type { TurnViewEntry } from "./tool-results.ts";

export interface ReplyModel {
  id: string;
  provider: string;
}

/** 视图里一段的开头（还没见到用户消息）用这个键 */
const LEAD = "";

function knownModel(record: TranscriptRecord, isPartial: (id: string) => boolean): ReplyModel | null {
  if (record.role !== "assistant" || isPartial(record.id)) return null;
  const { id, provider } = record.model;
  return id === "" || id === "unknown" ? null : { id, provider };
}

/** 视图行的 key → 这一行上方要画的模型（只有每条回答的第一行有） */
export function replyModelMarks(
  view: readonly TurnViewEntry[],
  records: readonly TranscriptRecord[],
  isPartial: (id: string) => boolean,
): Map<string, ReplyModel> {
  const byReply = new Map<string, ReplyModel>();
  let reply = LEAD;
  for (const record of records) {
    if (record.role === "user") {
      reply = record.id;
      continue;
    }
    const model = byReply.has(reply) ? null : knownModel(record, isPartial);
    if (model !== null) byReply.set(reply, model);
  }
  const marks = new Map<string, ReplyModel>();
  let current = LEAD;
  let started = false;
  for (const entry of view) {
    if (entry.kind === "user") {
      current = entry.item.id;
      started = false;
      continue;
    }
    if (started) continue;
    started = true;
    const model = byReply.get(current);
    if (model !== undefined) marks.set(entry.key, model);
  }
  return marks;
}
