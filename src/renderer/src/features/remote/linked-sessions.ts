/**
 * 一份模块级的当前列表：App 收到新快照就换掉它，输入框画胶囊、发送时展开、气泡里的胶囊都读它——
 * 发送在 useChatSession 里，拿不到 App 手里的快照。
 */
import type { RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import { cloudRefOf, isMyRemoteSession } from "../../../../shared/remote-sessions.ts";
import type { LinkedSessionRef } from "@shared/task-ref";
import type { Messages } from "../../messages-en.ts";
import { remoteChatTarget, remoteOpenPlace, type RemoteChatTarget } from "./remote-chat.ts";

/** 会话行拖出去时带的、快照里查的都是它 */
export function linkedRefOf(workspace: RemoteWorkspace, session: RemoteSessionSummary): LinkedSessionRef {
  const mine = isMyRemoteSession(workspace, session);
  return { ref: cloudRefOf(workspace, session), title: session.title, owner: mine ? null : (session.author?.name ?? null), mine };
}

export function linkedSessionsOf(snapshot: RemoteSnapshot | "loading" | null): LinkedSessionRef[] {
  if (snapshot === null || snapshot === "loading") return [];
  return snapshot.workspaces.flatMap((workspace) => workspace.sessions.map((session) => linkedRefOf(workspace, session)));
}

/** 快照里已经没有了是 null */
export function linkedTargetOf(snapshot: RemoteSnapshot | "loading" | null, ref: string): RemoteChatTarget | null {
  if (snapshot === null || snapshot === "loading") return null;
  for (const workspace of snapshot.workspaces) {
    const session = workspace.sessions.find((candidate) => cloudRefOf(workspace, candidate) === ref);
    if (session !== undefined) return remoteChatTarget(workspace, snapshot.fixture === true, session);
  }
  return null;
}

/** 与侧栏那一行拖出去的同一份；没有 cloud: 引用是 null */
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

export function linkedChipName(linked: LinkedSessionRef, t: Messages): string {
  const title = linked.title === "" ? t.remoteChat.newTitle : linked.title;
  if (linked.mine) return title;
  return t.composer.linkedChipName(linked.owner ?? t.remote.unsigned, title);
}

type Listener = () => void;

let current: readonly LinkedSessionRef[] = [];
const listeners = new Set<Listener>();

/** get 在两次 set 之间必须返回同一个数组（useSyncExternalStore） */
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
