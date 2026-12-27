/**
 * 每台互联电脑上此刻有几条会话正在跑一轮：侧栏「N 条在跑」读的同一份会话快照。
 * 别人本机会话的只读副本跑在主人那台电脑上，不算这台的；连不上时那是旧名单，不算。
 * 设置页拿不到 App 手里的快照，所以和 linkedSessionStore 一样放一份模块级的。
 */
import type { RemoteSnapshot } from "@shared/remote-sessions";

export type RunningTurns = ReadonlyMap<string, number>;

export function runningTurnsOf(snapshot: RemoteSnapshot | "loading" | null): RunningTurns {
  const counts = new Map<string, number>();
  if (snapshot === null || snapshot === "loading") return counts;
  for (const workspace of snapshot.workspaces) {
    if (workspace.connection.status === "offline") continue;
    const running = workspace.sessions.filter((session) => session.state === "running" && session.origin === undefined).length;
    if (running > 0) counts.set(workspace.host, (counts.get(workspace.host) ?? 0) + running);
  }
  return counts;
}

type Listener = () => void;

let current: RunningTurns = new Map();
const listeners = new Set<Listener>();

function same(a: RunningTurns, b: RunningTurns): boolean {
  return a.size === b.size && [...a].every(([host, n]) => b.get(host) === n);
}

/** get 在两次 set 之间返回同一个对象（useSyncExternalStore） */
export const runningTurnsStore = {
  get: (): RunningTurns => current,
  set(next: RunningTurns): void {
    if (same(current, next)) return;
    current = next;
    for (const listener of listeners) listener();
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
