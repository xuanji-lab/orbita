/**
 * 互联电脑上的文件夹浏览：菜单里一层层进、回上一级，「就用这个文件夹」选当前这一层。
 * 新建共享工作区（侧栏）与给共享工作区附加文件夹（文件面板）用的是同一份。
 */
import type { CloudComputer, CloudListDirsResult } from "@shared/remote-setup";
import type { MenuItem } from "../../shell/Menu";
import type { Messages } from "../../messages-en.ts";

export interface CloudFolderView {
  computer: CloudComputer;
  /** null = 家目录（还没读回来） */
  path: string | null;
  /** null = 正在读 */
  listing: CloudListDirsResult | null;
}

export function parentDir(path: string): string {
  return path.lastIndexOf("/") <= 0 ? "/" : path.slice(0, path.lastIndexOf("/"));
}

export function childDir(here: string, name: string): string {
  return `${here === "/" ? "" : here}/${name}`;
}

export interface CloudFolderMenuOptions {
  open: (path: string) => void;
  choose: (here: string) => void;
  /** 当前这一层能不能选：null = 能；字符串 = 不能，写在那一项的右边 */
  chooseBlock?: (here: string) => string | null;
  /**
   * 已经登记成共享工作区的文件夹：新建时灰掉、不能进（不能登记第二遍）；
   * 附加时照样能进、能选（另一个工作区的主文件夹可以附加），只在右边注一句
   */
  registered: "blocked" | "noted";
  /** 菜单顶上「回去选互联电脑」那一项（不止一台时） */
  back?: MenuItem;
}

export function cloudFolderItems(view: CloudFolderView, t: Messages, options: CloudFolderMenuOptions): MenuItem[] {
  const { computer, path, listing } = view;
  const items: MenuItem[] = [{ id: "where", label: `${computer.name} · ${path ?? "~"}`, header: true }, ...(options.back === undefined ? [] : [options.back])];
  if (listing === null) {
    items.push({ id: "loading", label: t.cloud.loadingDirs, icon: "loader-circle", fact: true });
    return items;
  }
  if (!listing.ok) {
    items.push({ id: "failed", label: t.cloud.dirsFailed[listing.failure](computer.name), icon: "triangle-alert", fact: true, danger: true });
    if (path !== null && path !== "/") items.push({ id: "up", label: t.cloud.up, icon: "arrow-up", keepOpen: true, onSelect: () => options.open(parentDir(path)) });
    return items;
  }
  const here = listing.path;
  const blocked = options.chooseBlock?.(here) ?? null;
  items.push(
    {
      id: "choose",
      label: t.cloud.chooseHere,
      icon: "check",
      ...(blocked === null ? { hint: here.slice(here.lastIndexOf("/") + 1) || "/", onSelect: () => options.choose(here) } : { hint: blocked, disabled: true }),
    },
    ...(here !== "/" ? [{ id: "up", label: t.cloud.up, icon: "arrow-up" as const, keepOpen: true, onSelect: () => options.open(parentDir(here)) }] : []),
    { id: "rule", label: "", rule: true },
    ...(listing.dirs.length === 0 ? [{ id: "none", label: t.cloud.noSubdirs, fact: true }] : []),
    ...listing.dirs.map((dir): MenuItem => {
      const path = childDir(here, dir.name);
      if (dir.registered && options.registered === "blocked") return { id: `dir:${dir.name}`, label: dir.name, icon: "folder", disabled: true, hint: t.cloud.registered };
      // 子文件夹本身选不了的（附加时：工作区自己的、已经附加的）先在右边说，进去之前就知道
      const note = options.chooseBlock?.(path) ?? (dir.registered ? t.cloud.registered : null);
      return { id: `dir:${dir.name}`, label: dir.name, icon: "folder", keepOpen: true, ...(note === null ? {} : { hint: note }), onSelect: () => options.open(path) };
    }),
    ...(listing.truncated ? [{ id: "truncated", label: t.cloud.dirsTruncated(listing.dirs.length), fact: true }] : []),
  );
  return items;
}
