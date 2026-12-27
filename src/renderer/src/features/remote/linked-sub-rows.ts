/**
 * 互联电脑上 Orbita 那一轮交给命令行智能体的子会话（摘要里的 sub，shared/linked-sub.ts）：
 * 主对话区开着的那条互联电脑会话有子会话时，右栏子会话那一栏列的就是它们；按 id 打开同侧栏点开的那条。
 */
import type { LinkedSubAgentId, LinkedSubInfo } from "../../../../shared/linked-sub.ts";
import type { RemoteSessionSummary, RemoteSnapshot } from "../../../../shared/remote-sessions.ts";
import type { BuiltinProvider } from "@shared/agent-ipc";
import { agentModelLook } from "../settings/agent-model-names.ts";
import { remoteChatTarget, type RemoteChatTarget } from "./remote-chat.ts";

const AGENT_NAME: Readonly<Record<LinkedSubAgentId, string>> = { "claude-code": "Claude Code" };

export interface LinkedSubRow {
  id: string;
  title: string;
  sub: LinkedSubInfo;
  lastActiveAt: number;
  target: RemoteChatTarget;
}

/** 那条会话的子会话，按开的先后；不是互联电脑会话、快照没到：一条都没有 */
export function linkedSubsOf(snapshot: RemoteSnapshot | "loading" | null, parent: Pick<RemoteChatTarget, "host" | "dir" | "sessionId"> | null): LinkedSubRow[] {
  if (parent === null || snapshot === null || snapshot === "loading") return [];
  const workspace = snapshot.workspaces.find((each) => each.host === parent.host && each.dir === parent.dir);
  if (workspace === undefined) return [];
  return workspace.sessions
    .filter((session): session is RemoteSessionSummary & { sub: LinkedSubInfo } => session.sub?.parent === parent.sessionId)
    .map((session) => ({
      id: session.id,
      title: session.title,
      sub: session.sub,
      lastActiveAt: session.lastActiveAt,
      target: remoteChatTarget(workspace, snapshot.fixture === true, session),
    }));
}

/** 工具结果里的那张卡指的那条：在快照里按 id 找（找不到 = 还没同步到，或删了） */
export function linkedSubTargetOf(snapshot: RemoteSnapshot | "loading" | null, sessionId: string): RemoteChatTarget | null {
  if (snapshot === null || snapshot === "loading") return null;
  for (const workspace of snapshot.workspaces) {
    const session = workspace.sessions.find((each) => each.id === sessionId && each.sub !== undefined);
    if (session !== undefined) return remoteChatTarget(workspace, snapshot.fixture === true, session);
  }
  return null;
}

/**
 * 「Claude Code · Claude Opus 4.5」：哪个智能体、哪个型号（默认型号只写智能体）。型号名按 Orbita 认得的写（agentModelLook，同选模型卡），
 * 认不得的照那边报的
 */
export function linkedSubWho(sub: Pick<LinkedSubInfo, "agent" | "model">, catalog: readonly BuiltinProvider[], known: readonly string[]): string {
  const name = AGENT_NAME[sub.agent];
  if (sub.model === undefined || sub.model === "default") return name;
  return `${name} · ${agentModelLook(sub.agent, { id: sub.model, label: sub.model }, catalog, known).name}`;
}
