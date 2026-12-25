/**
 * 设置里「卡片墙」一类页签（模型服务、能力、记忆库、实验功能）共用工具条的纯部分：
 * 筛选菜单的选项怎么变成菜单行、记忆库的范围怎么变成筛选选项、实验功能按词筛。
 * 画在 WallToolbar.tsx；这里不碰 React，node --test 直接测。
 */
import type { MemoryScopeSummary } from "@shared/memory";
import type { IconName } from "../../shell/Icon";
import type { MenuItem } from "../../shell/Menu";
import { filterKey, type WsOption } from "../../shell/workspace-filter.ts";
import type { Workspace } from "@shared/workspace";

/** 筛选菜单里的一档：id 只在这一个菜单里唯一 */
export interface WallFilterOption {
  id: string;
  label: string;
  /** 这一档有几条；undefined = 不写数（如记忆库的类型） */
  count?: number;
  icon?: IconName;
  /** 第二行小字（如「工作区已不在」的说明）；没有就是一行 */
  note?: string;
}

/** 选项 → 菜单行：当前档打勾，条数写在右侧 */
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

/** 触发键上写哪一档：找不到当前档（选项还没读回来）就退回第一档 */
export function selectedOption(options: readonly WallFilterOption[], selected: string): WallFilterOption | null {
  return options.find((option) => option.id === selected) ?? options[0] ?? null;
}

/**
 * 记忆库的范围 → 筛选选项：第一档「全部」（条数是各层之和），其后每个作用域一档，次序照主进程给的
 * （所有工作区在前、工作区按名字、Home 殿后）。作用域没读回来时只有「全部」一档、不写数。
 */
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

/**
 * 能力页的工作区选择（原来页头下面那一排胶囊）→ 筛选选项：次序与条数照 buildOptions，
 * id 用 filterKey（选中时再按它找回 WsFilter）。
 */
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

/** 实验功能按词筛：名字或说明里含这个词（不分大小写）；空词全留 */
export function matchesQuery(query: string, ...texts: readonly string[]): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return texts.some((text) => text.toLowerCase().includes(needle));
}

/**
 * 实验功能工具条上「面板打开次数」那张菜单：标题一行、每个面板一行事实（次数写在右侧，多的在前、0 次也列）、
 * 一根分隔线、最后一句「从哪天起在这台电脑上数」。行的次序就是 rows 的次序（panelUsageRows 已排好）。
 */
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
