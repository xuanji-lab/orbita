/** 能不能附加最终由互联电脑上的助手按 realpath 定（软链绕过来的这里看不出），这里只让明摆着不行的那一项先灰掉。 */
import type { RemoteAttachedDir, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import type { CloudAttachDirFailure } from "@shared/remote-setup";
import type { Messages } from "../../messages-en.ts";

export type AttachChoice = "ok" | "main" | "inside-main" | "attached";

function trimmed(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function attachChoiceOf(here: string, workspace: Pick<RemoteWorkspace, "dir" | "attached">): AttachChoice {
  const path = trimmed(here);
  const main = trimmed(workspace.dir);
  if (path === main) return "main";
  if (path.startsWith(main === "/" ? "/" : `${main}/`)) return "inside-main";
  if ((workspace.attached ?? []).some((entry) => trimmed(entry.dir) === path)) return "attached";
  return "ok";
}

/** null = 能选 */
export function attachBlockText(choice: AttachChoice, t: Messages): string | null {
  if (choice === "main") return t.remoteFolders.chooseMain;
  if (choice === "inside-main") return t.remoteFolders.chooseInsideMain;
  if (choice === "attached") return t.remoteFolders.chooseAttached;
  return null;
}

export function folderName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || "/";
}

export interface AttachedRowView {
  name: string;
  path: string;
  who: string;
  problem: string | null;
}

export function attachedRowView(entry: RemoteAttachedDir, me: string | null, t: Messages): AttachedRowView {
  const who =
    entry.addedBy === null
      ? t.remoteFolders.addedByUnknown
      : me !== null && entry.addedBy.id === me
        ? t.remoteFolders.addedByMe
        : t.remoteFolders.addedBy(entry.addedBy.name);
  return {
    name: folderName(entry.dir),
    path: entry.dir,
    who,
    problem: entry.problem === undefined ? null : t.remoteFolders.skipped(t.remoteFolders.problem[entry.problem]),
  };
}

export function attachFailureText(failure: CloudAttachDirFailure, computer: string, t: Messages): string {
  return t.remoteFolders.failed[failure](computer);
}

export type ShownWorkspace = RemoteWorkspace & { attached: RemoteAttachedDir[] };

/** 在互联电脑上跑的会话所在的共享工作区（镜像会话没有：它跑在主人自己的电脑上）；attached 缺席照样给，那是老助手 */
export function cloudWorkspaceOf(
  snapshot: RemoteSnapshot | null | "loading",
  target: { host: string; dir: string; mirror?: unknown } | null,
): RemoteWorkspace | null {
  if (target === null || target.mirror !== undefined || snapshot === null || snapshot === "loading") return null;
  return snapshot.workspaces.find((w) => w.host === target.host && w.dir === target.dir) ?? null;
}
