/**
 * 我在互联电脑上的会话「跑完、还没看」：与本地会话的未读同一个意思，记在这台电脑上（localStorage，跨重启）。
 * 一条记的是我最后一次看着它时它的 lastActiveAt（互联电脑的钟，与快照里的同一把尺子，不和本机钟比）。
 * 跑完或出错收尾、而且那之后又动过（或这台电脑上从没打开过）才算没看。
 *
 * 离开一条已经跑完的会话后，下一份快照里它的 lastActiveAt 常常还会往后挪一点（最后一笔写盘比回合结束晚一拍、
 * 同步晚一拍）：离开后 LEAVE_GRACE_MS 之内、仍是跑完的样子，照样算看过。离开时还在跑的，跑完就是没看。
 *
 * 纯函数部分可被 node --test 直接加载（import 时不碰 localStorage）。
 */
import type { RemoteSessionSummary, RemoteSnapshot } from "@shared/remote-sessions";

export const REMOTE_SEEN_KEY = "orbita.remote.seen";
export const REMOTE_SEEN_LIMIT = 500;
export const LEAVE_GRACE_MS = 30_000;

/** 键 → 看过时的 lastActiveAt；顺序 = 最近写的在后 */
export type SeenBook = ReadonlyMap<string, number>;

/** 不用互联电脑的名字：改了名照样认得（工作区 id 在一台互联电脑上唯一） */
export function seenKeyOf(workspace: { id: string }, session: Pick<RemoteSessionSummary, "id" | "origin">): string {
  return `${workspace.id}/${session.origin === undefined ? "" : `${session.origin.linkId}/`}${session.id}`;
}

export function isFinished(session: Pick<RemoteSessionSummary, "state">): boolean {
  return session.state === "waiting" || session.state === "failed";
}

/** active = 主区此刻就开着它 */
export function remoteUnread(session: Pick<RemoteSessionSummary, "state" | "lastActiveAt">, seenAt: number | undefined, active: boolean): boolean {
  if (active || !isFinished(session)) return false;
  return seenAt === undefined || session.lastActiveAt > seenAt;
}

export function parseSeenBook(raw: string | null): Map<string, number> {
  const book = new Map<string, number>();
  if (raw === null) return book;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return book;
  }
  if (typeof parsed !== "object" || parsed === null || Reflect.get(parsed, "v") !== 1) return book;
  const seen: unknown = Reflect.get(parsed, "seen");
  if (!Array.isArray(seen)) return book;
  for (const entry of seen) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [key, at]: unknown[] = entry;
    if (typeof key === "string" && key !== "" && key.length <= 300 && typeof at === "number" && Number.isFinite(at)) book.set(key, at);
  }
  while (book.size > REMOTE_SEEN_LIMIT) {
    const oldest = book.keys().next().value;
    if (oldest === undefined) break;
    book.delete(oldest);
  }
  return book;
}

export function serializeSeenBook(book: SeenBook): string {
  return JSON.stringify({ v: 1, seen: [...book.entries()] });
}

/** 没变回 null */
export function withSeen(book: SeenBook, marks: readonly { key: string; at: number }[]): Map<string, number> | null {
  let next: Map<string, number> | null = null;
  for (const { key, at } of marks) {
    const before = (next ?? book).get(key);
    if (before !== undefined && before >= at) continue;
    next ??= new Map(book);
    next.delete(key);
    next.set(key, at);
  }
  if (next === null) return null;
  while (next.size > REMOTE_SEEN_LIMIT) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

/** 刚离开、离开时已经跑完的：键 → 本机钟的截止时刻 */
export type LeftBook = ReadonlyMap<string, number>;

/**
 * 这一份快照里该记成看过的：主区开着的那条（不管在不在跑），以及刚离开、离开时已经跑完、此刻仍是跑完的。
 * active = 主区开着的那条会话 id（只认不是副本的那条）
 */
export function seenMarks(snapshot: RemoteSnapshot, active: string | null, left: LeftBook, now: number): { key: string; at: number }[] {
  const marks: { key: string; at: number }[] = [];
  for (const workspace of snapshot.workspaces) {
    for (const session of workspace.sessions) {
      if (session.origin !== undefined) continue;
      const key = seenKeyOf(workspace, session);
      const until = left.get(key);
      if (session.id === active || (until !== undefined && now < until && isFinished(session))) marks.push({ key, at: session.lastActiveAt });
    }
  }
  return marks;
}

/** 主区开着的那条在快照里的样子；没开远程会话、或快照里没有它是 null */
export function activeEntry(snapshot: RemoteSnapshot, active: string | null): { key: string; finished: boolean } | null {
  if (active === null) return null;
  for (const workspace of snapshot.workspaces) {
    const session = workspace.sessions.find((candidate) => candidate.id === active && candidate.origin === undefined);
    if (session !== undefined) return { key: seenKeyOf(workspace, session), finished: isFinished(session) };
  }
  return null;
}
