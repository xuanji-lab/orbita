/**
 * 远程会话里刚发出去的那句（2026-12-21）。云电脑上的 claude -p 起来要几秒，起来之后才把用户那一行写进会话文件；
 * 在那之前云电脑的记录里没有它。以前发出去就清了输入框、等重看把它带回来，中间那几秒这句话哪儿都没有
 * （用户：「发完消息先消失，过一会儿回复来了才出现」）。
 *
 * 现在：发话成功的那一刻起，这句作为我的消息画在对话最后（在正在写的回复之前），直到云电脑的记录里有了它——
 * 同一个位置换成真记录，只有一份。运行态（回应中、停止键）用发话回的回合 id 立刻出来，不等下一次读。
 * 这一轮结束了（或失败了）而记录里始终没有它：这句不丢，画着、下面一句说明，可以放回输入框。
 *
 * 状态放在模块里（按会话记）：在空档里去看别的会话再回来，这句还在；App 关了就没了。和 React 无关的判断在这里，配了测试。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteRecord, RemoteSessionRef, RemoteTurn } from "@shared/remote-sessions";
import type { RemoteChatData } from "./remote-chat.ts";

export interface RemoteEcho {
  /** 发话回的回合 id */
  turnId: string;
  text: string;
  sentAt: number;
  /** 发出去那一刻已经有的用户消息：之后多出来、内容对得上的那条就是它 */
  knownUserIds: readonly string[];
  /** 云电脑确认过这一轮在跑（读结果里的 turn 是它） */
  seenRunning: boolean;
}

/** pending = 还等着它落进云电脑的记录；delivered = 记录里有了；undelivered = 这一轮结束了，记录里始终没有它 */
export type RemoteEchoPhase = "pending" | "delivered" | "undelivered";

/**
 * 一直没看到这一轮在跑、云电脑也说没有回合在跑：等多久才认定它没送到。发话成功时回合已经起来了（助手看到了起来的标记才回），
 * 正常情况下下一次读就看得到它；这段宽限只兜「起来就秒退、两次读之间就结束了」那种
 */
export const ECHO_GRACE_MS = 20_000;

const userIdsOf = (records: readonly RemoteRecord[]): string[] => records.flatMap((record) => (record.role === "user" ? [record.id] : []));

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

function userTextOf(record: RemoteRecord): string {
  if (record.role !== "user") return "";
  return record.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ");
}

/** 云电脑这次回过话：不是读取中、不是本机缓存、没有读失败 */
function confirmed(data: RemoteChatData): boolean {
  return !data.loading && data.failure === null && data.cachedAt === null;
}

export function startEcho(
  data: RemoteChatData,
  sent: { turnId: string; text: string },
  now: number,
): RemoteEcho {
  return { ...sent, sentAt: now, knownUserIds: userIdsOf(data.records), seenRunning: false };
}

export function echoPhase(echo: RemoteEcho, data: RemoteChatData, now: number): RemoteEchoPhase {
  const known = new Set(echo.knownUserIds);
  const fresh = data.records.filter((record) => record.role === "user" && !known.has(record.id));
  const text = normalize(echo.text);
  // 记录里多出来一条内容对得上的；或多出来一条、而在跑的正是这一轮（我的会话里我的回合在跑时，只有它会落进来）
  if (fresh.some((record) => normalize(userTextOf(record)) === text)) return "delivered";
  if (fresh.length > 0 && data.turn?.turnId === echo.turnId) return "delivered";
  if (!confirmed(data)) return "pending";
  if (data.turnFailure?.turnId === echo.turnId) return "undelivered";
  if (data.turn !== null) return data.turn.turnId === echo.turnId ? "pending" : "undelivered";
  // 没有回合在跑：看到过它在跑 = 它结束了；从没看到过 = 过了宽限才算
  return echo.seenRunning || now - echo.sentAt >= ECHO_GRACE_MS ? "undelivered" : "pending";
}

/** 记下「云电脑确认过这一轮在跑」；没变化回原对象 */
export function observeEcho(echo: RemoteEcho, data: RemoteChatData): RemoteEcho {
  if (echo.seenRunning || !confirmed(data) || data.turn?.turnId !== echo.turnId) return echo;
  return { ...echo, seenRunning: true };
}

/**
 * 运行态用哪一轮：云电脑说的为准；它还没说（发话刚成功、下一次读还没回来）就用发话回的回合 id——
 * 停止键马上能用，停的也正是这一轮。看到过它在跑之后不再顶替（它结束了就是结束了）
 */
export function turnWithEcho(data: RemoteChatData, echo: RemoteEcho | null, phase: RemoteEchoPhase | null): RemoteTurn | null {
  if (data.turn !== null || echo === null || phase !== "pending" || echo.seenRunning) return data.turn;
  // by 不填：这是我自己的会话、我刚发的，界面不在自己的会话里写名字
  return { turnId: echo.turnId, by: null, startedAt: echo.sentAt };
}

/**
 * 对话里画的往来消息加上那句：排在记录最后（正在写的回复由调用方接在它后面），我的消息、id 固定（空档里重画不换行）。
 * 记录里已经有它（delivered）就不加——同一个位置换成真记录，只有一份
 */
export function itemsWithEcho(items: readonly TranscriptItem[], echo: RemoteEcho | null, phase: RemoteEchoPhase | null): readonly TranscriptItem[] {
  if (echo === null || phase === null || phase === "delivered") return items;
  return [...items, { id: `remote-echo:${echo.turnId}`, role: "user", content: [{ type: "text", text: echo.text }], timestamp: echo.sentAt }];
}

const echoes = new Map<string, RemoteEcho>();

const keyOf = (ref: RemoteSessionRef): string => JSON.stringify([ref.host, ref.dir, ref.sessionId, ref.mirror?.linkId ?? null]);

/** 这条会话眼下挂着的那句（离开再回来也在） */
export function echoOf(ref: RemoteSessionRef): RemoteEcho | null {
  return echoes.get(keyOf(ref)) ?? null;
}

export function setEchoOf(ref: RemoteSessionRef, echo: RemoteEcho | null): void {
  if (echo === null) echoes.delete(keyOf(ref));
  else echoes.set(keyOf(ref), echo);
}
