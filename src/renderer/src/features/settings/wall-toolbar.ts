import type { MemoryScopeSummary } from "@shared/memory";
import type { IconName } from "../../shell/Icon";
import type { MenuItem } from "../../shell/Menu";
import { filterKey, type WsOption } from "../../shell/workspace-filter.ts";
import type { Workspace } from "@shared/workspace";

/** id 只在这一个菜单里唯一 */
export interface WallFilterOption {
  id: string;
  label: string;
  count?: number;
  icon?: IconName;
  note?: string;
}

export function wallFilterItems(
  options: readonly WallFilterOption[],
  selected: string,
  onSelect: (id: string) => void,
): MenuItem[] {
  return options.map((option) => ({
    id: option.id,
    label: option.label,
    checked: option.id === selected,
    ...(option.icon === undefined ? {} : { icon: option.icon }),
    ...(option.count === undefined ? {} : { hint: String(option.count) }),
    ...(option.note === undefined ? {} : { subLabel: option.note }),
    onSelect: () => onSelect(option.id),
  }));
}

/** 选项还没读回来时当前档可能不在其中：退回第一档 */
export function selectedOption(options: readonly WallFilterOption[], selected: string): WallFilterOption | null {
  return options.find((option) => option.id === selected) ?? options[0] ?? null;
}

/** 作用域的次序照主进程给的，这里不重排 */
export function memoryScopeOptions(
  scopes: readonly MemoryScopeSummary[] | null,
  labels: { all: string; user: string; missingNote: (path: string) => string },
): WallFilterOption[] {
  const total = scopes?.reduce((sum, scope) => sum + scope.count, 0);
  return [
    { id: "all", label: labels.all, icon: "layers", ...(total === undefined ? {} : { count: total }) },
    ...(scopes ?? []).map(
      (scope): WallFilterOption => ({
        id: scope.token,
        label: scope.kind === "user" ? labels.user : scope.name,
        count: scope.count,
        icon: scope.kind === "user" ? "user" : scope.kind === "missing" ? "archive" : "folder",
        ...(scope.kind === "missing" ? { note: labels.missingNote(scope.path ?? scope.name) } : {}),
      }),
    ),
  ];
}

/** id 用 filterKey：选中时再按它找回 WsFilter */
export function workspaceFilterOptions(
  options: readonly WsOption[],
  workspaces: readonly Workspace[],
  labels: { all: string; tasks: string; global: string },
): WallFilterOption[] {
  return options.map(({ filter, count }): WallFilterOption => {
    if (filter.kind === "workspace") {
      const name = workspaces.find((workspace) => workspace.id === filter.id)?.name ?? filter.id;
      return { id: filterKey(filter), label: name, count, icon: "folder" };
    }
    if (filter.kind === "global") return { id: filterKey(filter), label: labels.global, count, icon: "globe" };
    if (filter.kind === "all") return { id: filterKey(filter), label: labels.all, count, icon: "layers" };
    return { id: filterKey(filter), label: labels.tasks, count };
  });
}

export function matchesQuery(query: string, ...texts: readonly string[]): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return texts.some((text) => text.toLowerCase().includes(needle));
}

/** 行的次序就是 rows 的次序（panelUsageRows 已排好） */
export function panelUsageItems<K extends string>(
  rows: readonly { key: K; count: number }[],
  labels: { title: string; nameOf: (key: K) => string; since: string },
): MenuItem[] {
  return [
    { id: "title", label: labels.title, header: true },
    ...rows.map((row): MenuItem => ({ id: row.key, label: labels.nameOf(row.key), hint: String(row.count), fact: true })),
    { id: "rule", label: "", rule: true },
    { id: "since", label: labels.since, fact: true },
  ];
}
