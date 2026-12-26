/**
 * 共享工作区的附加文件夹在文件面板里怎么说：浏览时哪一层不能选、每一行写什么、添加 / 拿掉失败了说什么。
 * 能不能附加最终由互联电脑上的助手按 realpath 定（软链绕过来的这里看不出），这里只让明摆着不行的那一项先灰掉。
 */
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
  /** 有毛病时那一句；null = 好的 */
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

/** 附加文件夹的名单只给这一端的助手认识它的工作区看（attached 缺席 = 老助手）；镜像会话跑在主人自己的电脑上，不给 */
export function showsAttached(workspace: RemoteWorkspace | null, mirror: boolean): workspace is ShownWorkspace {
  return workspace !== null && !mirror && workspace.attached !== undefined;
}

/** 主对话区开着的那条远程会话所在的共享工作区（按 host + dir 找），要给它列附加文件夹时才回 */
export function shownWorkspaceOf(
  snapshot: RemoteSnapshot | null | "loading",
  target: { host: string; dir: string; mirror?: unknown } | null,
): ShownWorkspace | null {
  if (target === null || snapshot === null || snapshot === "loading") return null;
  const workspace = snapshot.workspaces.find((w) => w.host === target.host && w.dir === target.dir) ?? null;
  return showsAttached(workspace, target.mirror !== undefined) ? workspace : null;
}
