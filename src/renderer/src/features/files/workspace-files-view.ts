import type { WorkspaceFile, WorkspaceFilePlace, WorkspaceFileSource, WorkspaceFilesResponse } from "@shared/files";
import type { Messages } from "../../messages-en.ts";

export type FilesScope = "session" | "workspace";

export function scopeAvailable(workspaceId: string | null): workspaceId is string {
  return workspaceId !== null;
}

export function effectiveScope(scope: FilesScope, workspaceId: string | null): FilesScope {
  return scopeAvailable(workspaceId) ? scope : "session";
}

/** 「工作台」这个词不给人看；是哪条会话的文件夹由出处那一格说 */
export function placeText(place: WorkspaceFilePlace, t: Messages): string {
  const base = place.kind === "workbench" ? t.files.scope.sessionFolder : place.label;
  return place.dir === "" ? base : `${base} / ${place.dir}`;
}

export function sourceTitle(source: WorkspaceFileSource, t: Messages): string {
  return source.title.trim() === "" ? t.files.scope.untitled : source.title.trim();
}

export function sourceTip(source: WorkspaceFileSource, t: Messages): string {
  const why = source.by === "workbench" ? t.files.scope.byWorkbench : t.files.scope.byRecord;
  return `${t.files.scope.openSource(sourceTitle(source, t))} · ${why}`;
}

export function limitText(res: WorkspaceFilesResponse, t: Messages): string | null {
  const reasons: string[] = [];
  if (res.limits.entries) reasons.push(t.files.scope.limitEntries(res.maxEntries));
  if (res.limits.depth) reasons.push(t.files.scope.limitDepth(res.maxDepth));
  if (res.limits.time) reasons.push(t.files.scope.limitTime(Math.round(res.timeBudgetMs / 1000)));
  return reasons.length === 0 ? null : t.files.scope.limitSentence(reasons.join(t.files.scope.limitJoin));
}

/** 与树的过滤同一口径 */
export function filterWorkspaceFiles(files: readonly WorkspaceFile[], query: string): WorkspaceFile[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...files];
  return files.filter((file) => file.name.toLowerCase().includes(q));
}

export function remainingCount(res: WorkspaceFilesResponse): number {
  return Math.max(0, res.total - res.files.length);
}
