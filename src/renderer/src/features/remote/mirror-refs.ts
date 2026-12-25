/**
 * 副本（别人本机会话的只读副本）里一条任务引用点开去哪：被引用的会话随这条一起开给了同伴时，主人把它的只读副本
 * 传到同一条关联下（main/remote/mirror.ts），所以就在同一台、同一个目录、同一份关联里按会话 id 找；找不到就说为什么。
 */
import { createContext } from "react";
import type { RemoteSnapshot } from "../../../../shared/remote-sessions.ts";
import type { TaskRef } from "../../../../shared/task-ref.ts";
import { remoteChatTarget, type RemoteChatTarget } from "./remote-chat.ts";

export type MirrorRefOutcome =
  | { kind: "open"; target: RemoteChatTarget }
  /** name = 只给了名字（或老版本发的，没写 share）；elsewhere = 在另一台互联电脑上；gone = 说了开，但现在没有 */
  | { kind: "why"; reason: "name" | "elsewhere" | "gone" };

export interface MirrorCopy {
  host: string;
  dir: string;
  linkId: string;
}

export function mirrorRefOutcome(snapshot: RemoteSnapshot | "loading" | null, copy: MirrorCopy, task: TaskRef): MirrorRefOutcome {
  const workspace = snapshot === null || snapshot === "loading" ? undefined : snapshot.workspaces.find((w) => w.host === copy.host && w.dir === copy.dir);
  // 同一份关联里的：它自己也在共享着（同伴本来就能在列表里打开它），share 写的什么都开
  const session = workspace?.sessions.find((candidate) => candidate.id === task.id && candidate.origin?.linkId === copy.linkId);
  if (workspace !== undefined && session !== undefined && snapshot !== null && snapshot !== "loading") {
    return { kind: "open", target: remoteChatTarget(workspace, snapshot.fixture === true, session) };
  }
  if (task.share === "elsewhere") return { kind: "why", reason: "elsewhere" };
  if (task.share === "open") return { kind: "why", reason: "gone" };
  return { kind: "why", reason: "name" };
}

/** App 给：当下的快照与打开一条互联电脑会话的入口（副本里的引用胶囊用） */
export const RemoteRefsContext = createContext<{ snapshot: RemoteSnapshot | "loading" | null; open: (target: RemoteChatTarget) => void } | null>(null);

/** RemoteChat / RemoteReader 给：正开着的是哪份副本（不是副本的不给） */
export const MirrorCopyContext = createContext<MirrorCopy | null>(null);
