/**
 * 互联电脑上的 claude -p 起来要几秒才把用户那一行写进会话文件；在那之前，刚发出去的那句由这里画在对话最后，直到记录里有了它。
 * 状态按会话记在模块里：离开再回来还在，App 关了就没了。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteRecord, RemoteSessionRef, RemoteTurn } from "@shared/remote-sessions";
import { withRefFiles } from "../../../../shared/task-ref.ts";
import type { RemoteChatData } from "./remote-chat.ts";

export interface RemoteEcho {
  turnId: string;
  text: string;
  sentAt: number;
  /** 发出去那一刻已经有的用户消息：之后多出来、内容对得上的那条就是它 */
  knownUserIds: readonly string[];
  /** 读结果里的 turn 是它 */
  seenRunning: boolean;
  /**
   * 停这一轮的请求有了回音时手上那份读结果；没停过是 null。
   * 比它新的确认过的读结果里没有回合也没有这一行，就是没送达，不等宽限
   */
  stopAnsweredOn: RemoteChatData | null;
}

/** undelivered = 这一轮结束了，记录里始终没有它 */
export type RemoteEchoPhase = "pending" | "delivered" | "undelivered";

/** 正常情况下下一次读就看得到它在跑；宽限只兜「起来就秒退、两次读之间就结束了」那种 */
export const ECHO_GRACE_MS = 20_000;

const userIdsOf = (records: readonly RemoteRecord[]): string[] => records.flatMap((record) => (record.role === "user" ? [record.id] : []));

const NO_FILES: ReadonlyMap<string, string> = new Map();

/** 记录里的引用标签多了主进程写上的 file，发出去的那句没有 */
const normalize = (text: string): string => withRefFiles(text, NO_FILES).replace(/\s+/g, " ").trim();

function userTextOf(record: RemoteRecord): string {
  if (record.role !== "user") return "";
  return record.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ");
}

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
 * 内容对不上时，在跑的正是这一轮、且那条用户消息晚于 startedAt（同一台机器的钟）也认：这一轮在跑时只有它自己那一行会落进来。
 * 发话时手上的记录可能落后于互联电脑，那些早就在的用户消息都早于这一轮开始，不能拿来顶它。startedAt 不知道（0）就只按内容认。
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
  // 回音时手上那份还不算：可能是发话前就在路上的那次读
  if (echo.stopAnsweredOn !== null) return data === echo.stopAnsweredOn ? "pending" : "undelivered";
  // 从没看到过它在跑：过了宽限才算
  return echo.seenRunning || now - echo.sentAt >= ECHO_GRACE_MS ? "undelivered" : "pending";
}

/** 停的不是这一轮就回原对象 */
export function echoStopAnswered(echo: RemoteEcho, turnId: string, data: RemoteChatData): RemoteEcho {
  if (echo.turnId !== turnId || echo.stopAnsweredOn !== null) return echo;
  return { ...echo, stopAnsweredOn: data };
}

/** 没变化回原对象 */
export function observeEcho(echo: RemoteEcho, data: RemoteChatData): RemoteEcho {
  if (echo.seenRunning || !confirmed(data) || data.turn?.turnId !== echo.turnId) return echo;
  return { ...echo, seenRunning: true };
}

/** 互联电脑还没说时用发话回的回合 id，停止键马上能用；看到过它在跑、或停过它之后不再顶替 */
export function turnWithEcho(data: RemoteChatData, echo: RemoteEcho | null, phase: RemoteEchoPhase | null): RemoteTurn | null {
  // 回音之前读到的那份说它在跑也不再算，下一次读会说真话
  if (echo !== null && echo.stopAnsweredOn !== null) {
    return data === echo.stopAnsweredOn && data.turn?.turnId === echo.turnId ? null : data.turn;
  }
  if (data.turn !== null || echo === null || phase !== "pending" || echo.seenRunning) return data.turn;
  // by 不填：这是我自己的会话、我刚发的，界面不在自己的会话里写名字
  return { turnId: echo.turnId, by: null, startedAt: echo.sentAt };
}

/** id 固定，空档里重画不换行；delivered 就不加：同一个位置换成真记录，只有一份 */
export function itemsWithEcho(items: readonly TranscriptItem[], echo: RemoteEcho | null, phase: RemoteEchoPhase | null): readonly TranscriptItem[] {
  if (echo === null || phase === null || phase === "delivered") return items;
  return [...items, { id: `remote-echo:${echo.turnId}`, role: "user", content: [{ type: "text", text: echo.text }], timestamp: echo.sentAt }];
}

const echoes = new Map<string, RemoteEcho>();

const keyOf = (ref: RemoteSessionRef): string => JSON.stringify([ref.host, ref.dir, ref.sessionId, ref.mirror?.linkId ?? null]);

export function echoOf(ref: RemoteSessionRef): RemoteEcho | null {
  return echoes.get(keyOf(ref)) ?? null;
}

/** 发出去还没在记录里出现的那句，跟着电脑的新名字 */
export function renameEchoHosts(renamed: Readonly<Record<string, string>>): void {
  for (const [key, echo] of [...echoes]) {
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts) || typeof parts[0] !== "string" || !Object.hasOwn(renamed, parts[0])) continue;
    echoes.delete(key);
    const moved = JSON.stringify([renamed[parts[0]], ...parts.slice(1)]);
    if (!echoes.has(moved)) echoes.set(moved, echo);
  }
}

export function setEchoOf(ref: RemoteSessionRef, echo: RemoteEcho | null): void {
  if (echo === null) echoes.delete(keyOf(ref));
  else echoes.set(keyOf(ref), echo);
}
