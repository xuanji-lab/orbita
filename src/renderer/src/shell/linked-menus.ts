/**
 * 侧栏「互联」里我的一条互联会话的「⋮」。这里只拼菜单项（纯函数，可测），状态在 Sidebar。
 * 改名、删除只给我开的会话、且那边的助手认得这两个命令；镜像（我本机会话的只读副本）跟着本机那条走，只能复制 id。
 */
import { isMyRemoteSession, type RemoteSessionSummary, type RemoteWorkspace } from "../../../shared/remote-sessions.ts";
import type { Messages } from "../messages-en.ts";
import type { MenuItem } from "./Menu";
import { copySessionIdItem } from "./session-id-copy.ts";

export type LinkedSessionMenuStep = "main" | "delete";

/** 能改名、能删：我开的、不是镜像、那边的助手认得 */
export function linkedSessionEditable(workspace: Pick<RemoteWorkspace, "me" | "sessionEdits">, session: Pick<RemoteSessionSummary, "author" | "origin">): boolean {
  return workspace.sessionEdits === true && session.origin === undefined && isMyRemoteSession(workspace, session);
}

export interface LinkedSessionMenuInput {
  workspace: Pick<RemoteWorkspace, "me" | "sessionEdits">;
  session: Pick<RemoteSessionSummary, "id" | "author" | "origin" | "state">;
  t: Messages;
  step: LinkedSessionMenuStep;
  idCopied: boolean;
  onCopyId: (id: string) => void;
  onRename: () => void;
  onStep: (step: LinkedSessionMenuStep) => void;
  onDelete: () => void;
}

/** 字眼、图标、先后与本地任务的菜单一样；删除同本地两段式：先说后果再动手，正有一轮在跑时第二步只说为什么不能删 */
export function linkedSessionMenuItems(input: LinkedSessionMenuInput): MenuItem[] {
  const { t, session } = input;
  const editable = linkedSessionEditable(input.workspace, session);
  if (input.step === "delete" && editable) {
    const cancel: MenuItem = { id: "cancel", label: t.common.cancel, icon: "x", keepOpen: true, onSelect: () => input.onStep("main") };
    if (session.state === "running") return [{ id: "running", label: t.linkedEdit.deleteRunning, fact: true }, cancel];
    return [
      { id: "fact", label: t.linkedEdit.deleteFact, fact: true },
      cancel,
      { id: "confirm", label: t.sidebar.deletePermanently, icon: "trash-2", danger: true, onSelect: input.onDelete },
    ];
  }
  return [
    ...(editable ? [{ id: "rename", label: t.common.rename, icon: "pencil-line" as const, onSelect: input.onRename }] : []),
    copySessionIdItem(session.id, input.idCopied, t, input.onCopyId),
    ...(editable
      ? [{ id: "delete", label: t.sidebar.deleteTask, icon: "trash-2" as const, danger: true, keepOpen: true, onSelect: () => input.onStep("delete") }]
      : []),
  ];
}

