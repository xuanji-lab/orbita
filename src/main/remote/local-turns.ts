/**
 * 这台电脑刚知道的回合起止（我发出去的这一句被接住了、我看着的那一轮结束了），盖在侧栏快照上：
 * 不等下一次同步，也不让一份比它旧的同步结果把那一行拨回去。
 *
 * 一份同步结果「比它新」= 那次同步是在这台电脑知道之后才开始的（本机钟）。比它新的结果说了算，记着的这条随即作废；
 * 只有一种例外：刚结束的那一轮，新结果还说在跑时再信本机一小会儿（互联电脑上回合锁晚一拍才放），过了这一会儿
 * 照新结果画——多半是我在另一台电脑上又发了一句。只盖我自己的会话：别人的行照旧只听同步的。
 */
import type { RemoteSessionState, RemoteSnapshot } from "../../shared/remote-sessions.ts";

export type LocalTurnState = Extract<RemoteSessionState, "running" | "waiting" | "failed">;

export interface LocalTurnRef {
  /** 互联电脑现在的名字（与快照里的一样） */
  host: string;
  dir: string;
  sessionId: string;
}

interface Known {
  state: LocalTurnState;
  turnId: string | null;
  knownAt: number;
}

/** 刚结束的那一轮：比它新的结果还说在跑时，再信本机这么久 */
export const ENDED_HOLD_MS = 30_000;
/** 快照里一直没有这一行（新开的还没被列出来、被删了）：记这么久就忘掉 */
export const UNLISTED_FORGET_MS = 10 * 60_000;

function keyOf(ref: LocalTurnRef): string {
  return `${ref.host}\u0000${ref.dir}\u0000${ref.sessionId}`;
}

export class LocalTurns {
  private readonly known = new Map<string, Known>();

  /** 回 false = 没有变化（同一轮的同一个结论又报了一遍，或一轮已经结束后迟到的「在跑」） */
  note(ref: LocalTurnRef, state: LocalTurnState, turnId: string | null, at: number): boolean {
    const key = keyOf(ref);
    const before = this.known.get(key);
    if (before !== undefined && before.state === state && before.turnId === turnId) return false;
    if (before !== undefined && state === "running" && before.state !== "running" && turnId !== null && before.turnId === turnId) return false;
    this.known.set(key, { state, turnId, knownAt: at });
    return true;
  }

  get size(): number {
    return this.known.size;
  }

  /**
   * takenAt = 这份快照那次同步开始的本机时刻；null = 不是新同步来的（本机刚知道一件事、把手上那份重盖一遍），
   * 只盖、不作废任何一条
   */
  apply(snapshot: RemoteSnapshot, takenAt: number | null, now: number): RemoteSnapshot {
    if (this.known.size === 0) return snapshot;
    const listed = new Set<string>();
    let touched = false;
    const workspaces = snapshot.workspaces.map((workspace) => {
      const me = workspace.me;
      let changed = false;
      const sessions = workspace.sessions.map((session) => {
        if (session.origin !== undefined) return session;
        const key = keyOf({ host: workspace.host, dir: workspace.dir, sessionId: session.id });
        const known = this.known.get(key);
        if (known === undefined) return session;
        listed.add(key);
        if (me === null || me === "" || session.author === null || session.author.id !== me) {
          this.known.delete(key);
          return session;
        }
        if (takenAt !== null && takenAt > known.knownAt && this.superseded(known, session.state, takenAt)) {
          this.known.delete(key);
          return session;
        }
        if (session.state === known.state) return session;
        changed = true;
        return { ...session, state: known.state };
      });
      if (!changed) return workspace;
      touched = true;
      return { ...workspace, sessions };
    });
    for (const [key, known] of this.known) {
      if (!listed.has(key) && now - known.knownAt > UNLISTED_FORGET_MS) this.known.delete(key);
    }
    return touched ? { ...snapshot, workspaces } : snapshot;
  }

  private superseded(known: Known, synced: RemoteSessionState, takenAt: number): boolean {
    if (known.state === "running") return true;
    return synced !== "running" || takenAt - known.knownAt > ENDED_HOLD_MS;
  }
}
