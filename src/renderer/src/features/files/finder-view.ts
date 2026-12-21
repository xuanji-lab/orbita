import type { FileEntry, FileRoot } from "@shared/files";
import { pathWithin, samePath } from "../../../../shared/path.ts";
import { filterEntries } from "./tree-view.ts";

/** 列视图只记目录链；文件选中仍由 FilesPanel 的 activePath / 标签负责。 */
export interface FinderLocation {
  rootPath: string | null;
  /** 第一项恒为 rootPath；之后每一项都是上一级里选中的目录。 */
  path: readonly string[];
}

export interface FinderHistory {
  current: FinderLocation;
  past: readonly FinderLocation[];
  future: readonly FinderLocation[];
}

export const EMPTY_FINDER_LOCATION: FinderLocation = { rootPath: null, path: [] };
export const EMPTY_FINDER_HISTORY: FinderHistory = {
  current: EMPTY_FINDER_LOCATION,
  past: [],
  future: [],
};

export function sameFinderLocation(a: FinderLocation, b: FinderLocation): boolean {
  return a.rootPath === b.rootPath && a.path.length === b.path.length && a.path.every((part, index) => part === b.path[index]);
}

export function initialFinderLocation(roots: readonly FileRoot[]): FinderLocation {
  const root = roots.find((candidate) => candidate.exists) ?? roots[0];
  return root === undefined ? EMPTY_FINDER_LOCATION : { rootPath: root.path, path: [root.path] };
}

/** 在 roots 列点一个根：目录链回到它自己。 */
export function enterFinderRoot(root: FileRoot): FinderLocation {
  return { rootPath: root.path, path: [root.path] };
}

/**
 * 点某一列里的目录：columnIndex 含最左 roots 列，所以根内容列是 1。
 * 先截掉原来的后续选择，再接新目录；换一支不会把旧支的列继续挂在右边。
 */
export function enterFinderDirectory(
  location: FinderLocation,
  columnIndex: number,
  directory: string,
): FinderLocation {
  if (location.rootPath === null || columnIndex < 1 || columnIndex > location.path.length) return location;
  return { rootPath: location.rootPath, path: [...location.path.slice(0, columnIndex), directory] };
}

/** 点路径分段：index 0 是根。 */
export function finderLocationAtDepth(location: FinderLocation, index: number): FinderLocation {
  if (location.rootPath === null || index < 0 || index >= location.path.length) return location;
  return { rootPath: location.rootPath, path: location.path.slice(0, index + 1) };
}

export function visitFinderLocation(history: FinderHistory, next: FinderLocation): FinderHistory {
  if (sameFinderLocation(history.current, next)) return history;
  return { current: next, past: [...history.past, history.current], future: [] };
}

export function finderBack(history: FinderHistory): FinderHistory {
  const previous = history.past[history.past.length - 1];
  if (previous === undefined) return history;
  return {
    current: previous,
    past: history.past.slice(0, -1),
    future: [history.current, ...history.future],
  };
}

export function finderForward(history: FinderHistory): FinderHistory {
  const next = history.future[0];
  if (next === undefined) return history;
  return {
    current: next,
    past: [...history.past, history.current],
    future: history.future.slice(1),
  };
}

/**
 * 外部打开文件（引用跳转、左栏、已有标签）时，把列视图定位到它的父目录。
 * 段分隔同时接受 / 与 \\；拼回仍沿用文件树的 `${dir}/${name}`，不另造 IPC 路径口径。
 */
export function finderLocationForFile(
  roots: readonly FileRoot[],
  filePath: string,
): FinderLocation | null {
  const root = roots.find((candidate) => candidate.exists && pathWithin(candidate.path, filePath));
  if (root === undefined || samePath(root.path, filePath)) return null;
  const relative = filePath.slice(root.path.length).replace(/^[\\/]+/, "");
  const segments = relative.split(/[\\/]+/).filter(Boolean).slice(0, -1);
  const path = [root.path];
  let dir = root.path;
  for (const segment of segments) {
    dir = `${dir}/${segment}`;
    path.push(dir);
  }
  return { rootPath: root.path, path };
}

/**
 * 列视图顶部计数的分子：只数当前目录链实际渲染的条目，各列独立筛选。
 * 与列表的 countVisibleEntries 故意分开：列视图不会因为父列没命中就藏起当前列。
 * 未加载目录与链外缓存都不计；根列、附件等虚拟行也不在 fs:list 的计数口径里。
 */
export function countFinderVisibleEntries(
  location: FinderLocation,
  dirs: ReadonlyMap<string, readonly FileEntry[]>,
  query: string,
): number {
  if (location.rootPath === null) return 0;
  let total = 0;
  for (const dir of location.path) {
    const entries = dirs.get(dir);
    if (entries !== undefined) total += filterEntries(entries, query).length;
  }
  return total;
}

/** 刷新后选中的目录被删 / 挪走时退到最近的已加载祖先；未加载的祖先不误剪。 */
export function pruneFinderLocation(
  location: FinderLocation,
  roots: readonly FileRoot[],
  dirs: ReadonlyMap<string, readonly FileEntry[]>,
): FinderLocation {
  const root = roots.find((candidate) => candidate.path === location.rootPath);
  if (root === undefined) return initialFinderLocation(roots);
  if (!root.exists) return { rootPath: root.path, path: [root.path] };
  for (let index = 1; index < location.path.length; index += 1) {
    const parent = location.path[index - 1];
    const selected = location.path[index];
    if (parent === undefined || selected === undefined) continue;
    const entries = dirs.get(parent);
    if (entries === undefined) continue;
    const exists = entries.some(
      (entry) => entry.kind === "directory" && samePath(`${parent}/${entry.name}`, selected),
    );
    if (!exists) return { rootPath: root.path, path: location.path.slice(0, index) };
  }
  return location;
}
