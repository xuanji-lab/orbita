/**
 * 互联电脑上的会话当「胶囊」用（shared/task-ref.ts 的 `[会话 …]`）：快照 → 胶囊查得到的那几条，
 * 以及点开胶囊时按 ref 找回打开目标。和 React 无关，配了测试（linked-sessions.test.ts）。
 *
 * 一份模块级的当前列表：App 收到新快照就换掉它，输入框画胶囊、发送时展开、气泡里的胶囊都读它——
 * 发送在 useChatSession 里，拿不到 App 手里的快照。
 */
import type { RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import { cloudRefOf, isMyRemoteSession } from "../../../../shared/remote-sessions.ts";
import type { LinkedSessionRef } from "@shared/task-ref";
import type { Messages } from "../../messages-en.ts";
import { remoteChatTarget, remoteOpenPlace, type RemoteChatTarget } from "./remote-chat.ts";

/** 一条会话的胶囊事实：会话行拖出去时带的、快照里查的都是它 */
export function linkedRefOf(workspace: RemoteWorkspace, session: RemoteSessionSummary): LinkedSessionRef {
  const mine = isMyRemoteSession(workspace, session);
  return { ref: cloudRefOf(workspace, session), title: session.title, owner: mine ? null : (session.author?.name ?? null), mine };
}

/** 快照里每一条会话的胶囊事实；没快照（还在读 / 没开这个功能）是空的 */
export function linkedSessionsOf(snapshot: RemoteSnapshot | "loading" | null): LinkedSessionRef[] {
  if (snapshot === null || snapshot === "loading") return [];
  return snapshot.workspaces.flatMap((workspace) => workspace.sessions.map((session) => linkedRefOf(workspace, session)));
}

/** 胶囊的 ref → 打开它要的目标（与侧栏点开那一行同一套）；快照里已经没有了是 null */
export function linkedTargetOf(snapshot: RemoteSnapshot | "loading" | null, ref: string): RemoteChatTarget | null {
  if (snapshot === null || snapshot === "loading") return null;
  for (const workspace of snapshot.workspaces) {
    const session = workspace.sessions.find((candidate) => cloudRefOf(workspace, candidate) === ref);
    if (session !== undefined) return remoteChatTarget(workspace, snapshot.fixture === true, session);
  }
  return null;
}

/**
 * 打开着的那条（顶栏、右栏胶囊的标题拖出去）→ 胶囊事实，与侧栏那一行拖出去的同一份；没有 cloud: 引用是 null
 */
export function linkedRefOfTarget(target: RemoteChatTarget): LinkedSessionRef | null {
  if (target.cloudRef === undefined) return null;
  const mine = remoteOpenPlace(target) === "main";
  const owner = mine ? null : target.mirror !== undefined ? target.mirror.owner : target.notMine?.kind === "person" ? target.notMine.name : null;
  return { ref: target.cloudRef, title: target.title, owner, mine };
}

/** read_others 的卡、交接拼出来的目标不带 cloud: 引用：按快照里同一台、同一个目录、同一份副本的那条补上 */
export function withCloudRef(snapshot: RemoteSnapshot | "loading" | null, target: RemoteChatTarget): RemoteChatTarget {
  if (target.cloudRef !== undefined || target.isNew || snapshot === null || snapshot === "loading") return target;
  const workspace = snapshot.workspaces.find((candidate) => candidate.host === target.host && candidate.dir === target.dir);
  const session = workspace?.sessions.find((candidate) => candidate.id === target.sessionId && candidate.origin?.linkId === target.mirror?.linkId);
  return workspace === undefined || session === undefined ? target : { ...target, cloudRef: cloudRefOf(workspace, session) };
}

/** 胶囊上写的名字：我的只写标题；队友的写「谁的 · 标题」（没署名写「未署名」） */
export function linkedChipName(linked: LinkedSessionRef, t: Messages): string {
  const title = linked.title === "" ? t.remoteChat.newTitle : linked.title;
  if (linked.mine) return title;
  return t.composer.linkedChipName(linked.owner ?? t.remote.unsigned, title);
}

type Listener = () => void;

let current: readonly LinkedSessionRef[] = [];
const listeners = new Set<Listener>();

/** 当前快照里的胶囊事实（useSyncExternalStore 的 subscribe / get；get 在两次 set 之间返回同一个数组） */
export const linkedSessionStore = {
  get: (): readonly LinkedSessionRef[] => current,
  set(next: readonly LinkedSessionRef[]): void {
    if (sameList(current, next)) return;
    current = next;
    for (const listener of listeners) listener();
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

function sameList(a: readonly LinkedSessionRef[], b: readonly LinkedSessionRef[]): boolean {
  return a.length === b.length && a.every((entry, index) => {
    const other = b[index];
    return other !== undefined && other.ref === entry.ref && other.title === entry.title && other.owner === entry.owner && other.mine === entry.mine;
  });
}
