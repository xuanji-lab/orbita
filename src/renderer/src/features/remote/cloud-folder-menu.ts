/** 新建共享工作区（侧栏）与附加文件夹（文件面板）共用这一份浏览，两处才像同一个东西。 */
import type { CloudComputer, CloudListDirsPurpose, CloudListDirsResult } from "@shared/remote-setup";
import type { MenuItem } from "../../shell/Menu";
import type { Messages } from "../../messages-en.ts";

export interface CloudFolderView {
  computer: CloudComputer;
  /** null = 家目录（还没读回来） */
  path: string | null;
  /** null = 正在读 */
  listing: CloudListDirsResult | null;
  /** 选工作区文件夹的顶（连上的账号的家目录）：到了这里不给「上一级」。null = 还不知道；附加文件夹不用它 */
  home?: string | null;
}

/** 新助手每次都回 home；老助手不回，就以从家目录（path 为 null）读回来的那一次为准 */
export function nextHome(previous: string | null, path: string | null, listing: CloudListDirsResult): string | null {
  if (!listing.ok) return previous;
  return listing.home ?? (path === null ? listing.path : previous);
}

export function parentDir(path: string): string {
  return path.lastIndexOf("/") <= 0 ? "/" : path.slice(0, path.lastIndexOf("/"));
}

export function childDir(here: string, name: string): string {
  return `${here === "/" ? "" : here}/${name}`;
}

export interface CloudFolderMenuOptions {
  /** null = 回到家目录 */
  open: (path: string | null) => void;
  choose: (here: string) => void;
  /** 当前这一层能不能选：null = 能；字符串 = 不能，写在那一项的右边 */
  chooseBlock?: (here: string) => string | null;
  /** 新建不能登记第二遍所以 blocked；另一个工作区的主文件夹可以附加所以 noted */
  registered: "blocked" | "noted";
  /** workspace = 选工作区的文件夹，顶是家目录；attach = 附加文件夹，能一直往上到 / */
  purpose: CloudListDirsPurpose;
  back?: MenuItem;
  /** 给了 = 有「新建文件夹」一行：在这一层里新建 */
  newFolder?: (here: string) => void;
}

export function cloudFolderItems(view: CloudFolderView, t: Messages, options: CloudFolderMenuOptions): MenuItem[] {
  const { computer, path, listing } = view;
  const items: MenuItem[] = [{ id: "where", label: `${computer.name} · ${path ?? "~"}`, header: true }, ...(options.back === undefined ? [] : [options.back])];
  if (listing === null) {
    items.push({ id: "loading", label: t.cloud.loadingDirs, icon: "loader-circle", fact: true });
    return items;
  }
  const top = options.purpose === "workspace" ? ((listing.ok ? listing.home : undefined) ?? view.home ?? null) : null;
  if (!listing.ok) {
    items.push({ id: "failed", label: t.cloud.dirsFailed[listing.failure](computer.name), icon: "triangle-alert", fact: true, danger: true });
    if (listing.failure === "outside-home") items.push({ id: "home", label: t.cloud.toHome, icon: "undo-2", keepOpen: true, onSelect: () => options.open(null) });
    else if (path !== null && path !== "/" && path !== top) items.push({ id: "up", label: t.cloud.up, icon: "arrow-up", keepOpen: true, onSelect: () => options.open(parentDir(path)) });
    return items;
  }
  const here = listing.path;
  const newFolder = options.newFolder;
  const blocked = options.chooseBlock?.(here) ?? null;
  items.push(
    {
      id: "choose",
      label: t.cloud.chooseHere,
      icon: "check",
      ...(blocked === null ? { hint: here.slice(here.lastIndexOf("/") + 1) || "/", onSelect: () => options.choose(here) } : { hint: blocked, disabled: true }),
    },
    ...(here !== "/" && here !== top ? [{ id: "up", label: t.cloud.up, icon: "arrow-up" as const, keepOpen: true, onSelect: () => options.open(parentDir(here)) }] : []),
    ...(newFolder === undefined ? [] : [{ id: "new-folder", label: t.cloud.newFolder, icon: "folder-plus" as const, onSelect: () => newFolder(here) }]),
    { id: "rule", label: "", rule: true },
    ...(listing.dirs.length === 0 ? [{ id: "none", label: t.cloud.noSubdirs, fact: true }] : []),
    ...listing.dirs.map((dir): MenuItem => {
      const path = childDir(here, dir.name);
      if (dir.registered && options.registered === "blocked") return { id: `dir:${dir.name}`, label: dir.name, icon: "folder", disabled: true, hint: t.cloud.registered };
      const note = options.chooseBlock?.(path) ?? (dir.registered ? t.cloud.registered : null);
      return { id: `dir:${dir.name}`, label: dir.name, icon: "folder", keepOpen: true, ...(note === null ? {} : { hint: note }), onSelect: () => options.open(path) };
    }),
    ...(listing.truncated ? [{ id: "truncated", label: t.cloud.dirsTruncated(listing.dirs.length), fact: true }] : []),
  );
  return items;
}
