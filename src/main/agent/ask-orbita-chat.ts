/**
 * 「问璇玑」开的那段聊天：只有它带 linked_*。标记来自开轮载荷里应用自己填的 askOrbita，只在建 meta 的那一轮认；
 * 之后每一轮只看 meta，载荷改不了一段已有聊天是不是它，消息里写了什么也不算。
 */
import type { SessionMeta } from "../../shared/session.ts";

interface FirstTurn {
  kind?: "chat";
  askOrbita?: true;
}

/** 建 meta 时落不落标记：只有聊天、且载荷带着 */
export function askOrbitaMark(input: FirstTurn): { askOrbita: true } | Record<string, never> {
  return input.kind === "chat" && input.askOrbita === true ? { askOrbita: true } : {};
}

/** 这一轮是不是「问璇玑」的聊天：meta 还没建看载荷，建了只看 meta */
export function isAskOrbitaChat(meta: Pick<SessionMeta, "kind" | "askOrbita"> | null, input: FirstTurn): boolean {
  if (meta === null) return askOrbitaMark(input).askOrbita === true;
  return meta.kind === "chat" && meta.askOrbita === true;
}
