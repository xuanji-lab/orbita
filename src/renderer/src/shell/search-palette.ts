import type { FileSearchHit } from "../../../shared/files.ts";
import { rootSessions, type SessionMeta } from "../../../shared/session.ts";
import type { Workspace } from "../../../shared/workspace.ts";
import type { Messages } from "../messages-en.ts";
import type { IconName } from "./Icon.tsx";
import { fileIcon, formatSize } from "../features/files/tree-view.ts";
import { sessionAgeLabel } from "./relative-time.ts";

export type SearchScope = "all" | "commands" | "sessions" | "workspaces" | "files";
export type SearchResultKind = Exclude<SearchScope, "all">;

export interface SearchCommand {
  id: string;
  label: string;
  keywords: string;
  icon: IconName;
  shortcut?: string;
  run: () => void;
}

export type SearchResult =
  | { id: string; kind: "commands"; title: string; subtitle?: string; trailing?: string; icon: IconName; command: SearchCommand }
  | { id: string; kind: "sessions"; title: string; subtitle?: string; trailing?: string; icon: IconName; session: SessionMeta }
  | { id: string; kind: "workspaces"; title: string; subtitle?: string; trailing?: string; icon: IconName; workspace: Workspace }
  | { id: string; kind: "files"; title: string; subtitle?: string; trailing?: string; icon: IconName; file: FileSearchHit };

export interface SearchGroup {
  kind: SearchResultKind;
  label: string;
  results: SearchResult[];
}

const GROUP_ORDER: readonly SearchResultKind[] = ["commands", "sessions", "workspaces", "files"];

function searchGroupLabel(kind: SearchResultKind, t: Messages): string {
  return t.search.groups[kind];
}

function normalizeSearchText(value: string): string {
  return value.trim().toLocaleLowerCase().replaceAll("\\", "/");
}

function includes(value: string, query: string): boolean {
  return normalizeSearchText(value).includes(query);
}

function sessionScore(meta: SessionMeta, workspace: Workspace | undefined, query: string): number {
  const title = normalizeSearchText(meta.title);
  if (title.startsWith(query)) return 0;
  if (title.includes(query)) return 1;
  if (meta.recentQueries.some((text) => includes(text, query))) return 2;
  if (workspace !== undefined && (includes(workspace.name, query) || includes(workspace.path, query))) return 3;
  return Number.POSITIVE_INFINITY;
}

export function buildStaticResults(params: {
  query: string;
  scope: SearchScope;
  commands: readonly SearchCommand[];
  sessions: readonly SessionMeta[];
  workspaces: readonly Workspace[];
  now: number;
  t: Messages;
}): SearchResult[] {
  const { query: rawQuery, scope, commands, sessions, workspaces, now, t } = params;
  const query = normalizeSearchText(rawQuery);
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace] as const));
  const out: SearchResult[] = [];

  if (scope === "all" || scope === "commands") {
    for (const command of commands) {
      if (query !== "" && !includes(`${command.label}\n${command.keywords}`, query)) continue;
      out.push({
        id: `command:${command.id}`,
        kind: "commands",
        title: command.label,
        icon: command.icon,
        ...(command.shortcut === undefined ? null : { trailing: command.shortcut }),
        command,
      });
    }
  }

  if (scope === "all" || scope === "sessions") {
    const matched = rootSessions(sessions)
      .map((meta) => {
        const workspace = meta.workspaceId === null ? undefined : byId.get(meta.workspaceId);
        const score = query === "" ? 0 : sessionScore(meta, workspace, query);
        const recent = meta.recentQueries[0] ?? "";
        const workspaceName = workspace?.name ?? t.search.noWorkspace;
        return {
          score,
          result: {
            id: `session:${meta.id}`,
            kind: "sessions" as const,
            title: meta.title.trim() === "" ? t.search.untitled : meta.title,
            subtitle: recent === "" ? workspaceName : `${workspaceName} · ${recent}`,
            trailing: sessionAgeLabel(meta.updatedAt, now, t),
            icon: "message-square" as const,
            session: meta,
          },
        };
      })
      .filter(({ score }) => Number.isFinite(score));
    matched.sort((a, b) => a.score - b.score || b.result.session.updatedAt - a.result.session.updatedAt);
    out.push(...matched.map(({ result }) => result));
  }

  if (scope === "all" || scope === "workspaces") {
    for (const workspace of workspaces) {
      if (query !== "" && !includes(workspace.name, query) && !includes(workspace.path, query)) continue;
      out.push({
        id: `workspace:${workspace.id}`,
        kind: "workspaces",
        title: workspace.name,
        subtitle: workspace.path,
        icon: "folder",
        workspace,
      });
    }
  }
  return out;
}

export function fileResults(hits: readonly FileSearchHit[]): SearchResult[] {
  return hits.map((file) => ({
    id: `file:${file.path}`,
    kind: "files",
    title: file.name,
    subtitle: file.relativePath,
    trailing: formatSize(file.size),
    icon: fileIcon(file.name, "file"),
    file,
  }));
}

export function groupResults(results: readonly SearchResult[], scope: SearchScope, t: Messages): SearchGroup[] {
  return GROUP_ORDER.filter((kind) => scope === "all" || scope === kind)
    .map((kind) => ({ kind, label: searchGroupLabel(kind, t), results: results.filter((result) => result.kind === kind) }))
    .filter((group) => group.results.length > 0);
}

/** 全部档每组先露三条；单类档先露 50 条。空查询的建议更克制：操作 4、会话 5、工作区 3。 */
export function groupCap(scope: SearchScope, kind: SearchResultKind, queryEmpty: boolean): number {
  if (scope !== "all") return 50;
  if (!queryEmpty) return 3;
  if (kind === "commands") return 4;
  if (kind === "sessions") return 5;
  if (kind === "workspaces") return 3;
  return 0;
}

/** 给 React 用的安全高亮：返回文本段，不把用户内容拼进 HTML。 */
export function highlightSegments(text: string, rawQuery: string): { text: string; hit: boolean }[] {
  const query = normalizeSearchText(rawQuery);
  if (query === "") return [{ text, hit: false }];
  // 查询仍 trim；原文不能 trim，否则归一化下标会相对原文左移，行首有空格时高亮错位。
  const normalized = text.toLocaleLowerCase().replaceAll("\\", "/");
  const out: { text: string; hit: boolean }[] = [];
  let from = 0;
  while (from < text.length) {
    const at = normalized.indexOf(query, from);
    if (at < 0) break;
    if (at > from) out.push({ text: text.slice(from, at), hit: false });
    out.push({ text: text.slice(at, at + query.length), hit: true });
    from = at + query.length;
  }
  if (from < text.length) out.push({ text: text.slice(from), hit: false });
  return out.length === 0 ? [{ text, hit: false }] : out;
}
