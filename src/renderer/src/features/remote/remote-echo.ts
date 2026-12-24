/**
 * 远程会话里刚发出去的那句（2026-12-21）。互联电脑上的 claude -p 起来要几秒，起来之后才把用户那一行写进会话文件；
 * 在那之前互联电脑的记录里没有它。以前发出去就清了输入框、等重看把它带回来，中间那几秒这句话哪儿都没有
 * （用户：「发完消息先消失，过一会儿回复来了才出现」）。
 *
 * 现在：发话成功的那一刻起，这句作为我的消息画在对话最后（在正在写的回复之前），直到互联电脑的记录里有了它——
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
  /** 互联电脑确认过这一轮在跑（读结果里的 turn 是它） */
  seenRunning: boolean;
  /**
   * 停这一轮的请求已经有了回音（停了 / 本来就没在跑）时手上那份读结果；没停过是 null。
   * 从这一刻起不再用发话回的回合 id 顶替运行态；比它新的、互联电脑确认过的读结果里没有回合也没有这一行，就是没送达，不等宽限
   */
  stopAnsweredOn: RemoteChatData | null;
}

/** pending = 还等着它落进互联电脑的记录；delivered = 记录里有了；undelivered = 这一轮结束了，记录里始终没有它 */
export type RemoteEchoPhase = "pending" | "delivered" | "undelivered";

/**
 * 一直没看到这一轮在跑、互联电脑也说没有回合在跑：等多久才认定它没送到。发话成功时回合已经起来了（助手看到了起来的标记才回），
 * 正常情况下下一次读就看得到它；这段宽限只兜「起来就秒退、两次读之间就结束了」那种
 */
export const ECHO_GRACE_MS = 20_000;

const userIdsOf = (records: readonly RemoteRecord[]): string[] => records.flatMap((record) => (record.role === "user" ? [record.id] : []));

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

function userTextOf(record: RemoteRecord): string {
  if (record.role !== "user") return "";
  return record.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ");
}

/** 互联电脑这次回过话：不是读取中、不是本机缓存、没有读失败 */
function confirmed(data: RemoteChatData): boolean {
  return !data.loading && data.failure === null && data.cachedAt === null;
}

export function startEcho(
  data: RemoteChatData,
  sent: { turnId: string; text: string },
  now: number,
): RemoteEcho {
  return { ...sent, sentAt: now, knownUserIds: userIdsOf(data.records), seenRunning: false, stopAnsweredOn: null };
}

/**
 * 认它落进记录的两条规则：
 * 1. 发话那一刻不认识的用户消息里，有一条内容（空白归一后）和它一样。
 * 2. 内容对不上，但在跑的正是这一轮，且那条用户消息的时间晚于互联电脑记的这一轮开始时刻（startedAt，同一台机器的钟）——
 *    这一轮在跑时只有它自己那一行会落进来；而发话时手上的记录可能落后于互联电脑（显示着缓存、或上次读之后
 *    别的设备又说过话），那些早就在的用户消息时间都早于这一轮开始，不能拿来顶它。startedAt 不知道（0）就只认规则 1。
 */
export function echoPhase(echo: RemoteEcho, data: RemoteChatData, now: number): RemoteEchoPhase {
  const known = new Set(echo.knownUserIds);
  const fresh = data.records.filter((record) => record.role === "user" && !known.has(record.id));
  const text = normalize(echo.text);
  if (fresh.some((record) => normalize(userTextOf(record)) === text)) return "delivered";
  const turn = data.turn;
  if (turn !== null && turn.turnId === echo.turnId && turn.startedAt > 0 && fresh.some((record) => record.timestamp > turn.startedAt)) return "delivered";
  if (!confirmed(data)) return "pending";
  if (data.turnFailure?.turnId === echo.turnId) return "undelivered";
  if (data.turn !== null) return data.turn.turnId === echo.turnId ? "pending" : "undelivered";
  // 停过它：停的回音之后又读到一次没有回合、没有这一行，就是没送达；回音时手上那份还不算（可能是发话前就在路上的那次读）
  if (echo.stopAnsweredOn !== null) return data === echo.stopAnsweredOn ? "pending" : "undelivered";
  // 没有回合在跑：看到过它在跑 = 它结束了；从没看到过 = 过了宽限才算
  return echo.seenRunning || now - echo.sentAt >= ECHO_GRACE_MS ? "undelivered" : "pending";
}

/** 停这一轮的请求有了回音（停了，或互联电脑说它本来就没在跑）：记下当时手上那份读结果。停的不是这一轮就回原对象 */
export function echoStopAnswered(echo: RemoteEcho, turnId: string, data: RemoteChatData): RemoteEcho {
  if (echo.turnId !== turnId || echo.stopAnsweredOn !== null) return echo;
  return { ...echo, stopAnsweredOn: data };
}

/** 记下「互联电脑确认过这一轮在跑」；没变化回原对象 */
export function observeEcho(echo: RemoteEcho, data: RemoteChatData): RemoteEcho {
  if (echo.seenRunning || !confirmed(data) || data.turn?.turnId !== echo.turnId) return echo;
  return { ...echo, seenRunning: true };
}

/**
 * 运行态用哪一轮：互联电脑说的为准；它还没说（发话刚成功、下一次读还没回来）就用发话回的回合 id——
 * 停止键马上能用，停的也正是这一轮。看到过它在跑之后、或停过它之后不再顶替（它结束了就是结束了）
 */
export function turnWithEcho(data: RemoteChatData, echo: RemoteEcho | null, phase: RemoteEchoPhase | null): RemoteTurn | null {
  // 停过它：运行态马上收起；回音之前读到的那份说它在跑也不再算（下一次读会说真话）
  if (echo !== null && echo.stopAnsweredOn !== null) {
    return data === echo.stopAnsweredOn && data.turn?.turnId === echo.turnId ? null : data.turn;
  }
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
