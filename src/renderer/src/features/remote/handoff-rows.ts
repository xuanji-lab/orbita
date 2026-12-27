/**
 * 交接开的会话（摘要里 byAgent）是发起会话的子会话，不在侧栏列成行、不进任何计数：
 * 队友的一律不列；我的只在发起会话还在这台设备上时不列，从它右栏的子会话面板打开。
 * 发起会话不在这台设备上（我的另一台电脑，或发起会话删了）时我的照常列成一行，活不丢。
 */
import { isMyRemoteSession, type RemoteSessionSummary, type RemoteSnapshot, type RemoteWorkspace } from "../../../../shared/remote-sessions.ts";

export function isHandoffRow(workspace: Pick<RemoteWorkspace, "me">, session: RemoteSessionSummary, startedHere: ReadonlySet<string>): boolean {
  if (session.byAgent !== true) return false;
  return !isMyRemoteSession(workspace, session) || startedHere.has(session.id);
}

/** 没有要拿掉的就原样回（同一个对象），侧栏不必重画 */
export function withoutHandoffRows<T extends RemoteSnapshot | null | "loading">(snapshot: T, startedHere: ReadonlySet<string>): T {
  if (snapshot === null || snapshot === "loading") return snapshot;
  const remote: RemoteSnapshot = snapshot;
  if (!remote.workspaces.some((workspace) => workspace.sessions.some((session) => isHandoffRow(workspace, session, startedHere)))) return snapshot;
  const workspaces = remote.workspaces.map((workspace) =>
    workspace.sessions.some((session) => isHandoffRow(workspace, session, startedHere))
      ? { ...workspace, sessions: workspace.sessions.filter((session) => !isHandoffRow(workspace, session, startedHere)) }
      : workspace,
  );
  return { ...remote, workspaces } as T;
}
