/**
 * 互联电脑上的文件树：哪一行能做什么、哪些文件夹要重读、预览要不要重取，都在这里判；组件只照着画。
 */
import {
  REMOTE_FILE_DOWNLOAD_MAX_BYTES,
  REMOTE_FILE_PREVIEW_MAX_BYTES,
  REMOTE_TREE_BATCH,
  REMOTE_TREE_LIST_MAX,
  type RemoteFileFacts,
  type RemoteFileFailure,
  type RemoteTreeEntry,
  type RemoteTreeFailure,
} from "../../../../shared/remote-files.ts";
import type { Messages } from "../../messages-en.ts";

/** 面板开着、窗口在前台时，多久再看一次展开着的文件夹 */
export const REMOTE_TREE_POLL_MS = 20_000;

/** 一次刷新最多重读几个文件夹（根 + 展开着且看得见的）：再多的等用户收起一些 */
export const REMOTE_TREE_REFRESH_MAX = 40;

/** 下载进度条在下载开始多久之后才出现：小文件一闪而过，不占一行 */
export const DOWNLOAD_STRIP_DELAY_MS = 400;

/** 预览缓存里同时记几个工作区的树（renderer 内存里，应用重开就没了） */
export const TREE_CACHE_WORKSPACES = 8;

/** 打开了也看不了的：压缩包、模型权重与数组、可执行文件、数据库——先不取，直接说下载 */
const NO_PREVIEW =
  /\.(?:zip|tar|gz|tgz|bz2|xz|zst|7z|rar|npz|npy|pt|pth|ckpt|safetensors|bin|parquet|h5|hdf5|pkl|pickle|onnx|so|o|a|dylib|exe|dll|iso|dmg|whl|jar|class|db|sqlite)$/i;

export type PreviewPlan = "preview" | "too-large" | "no-preview";

export function previewPlan(name: string, size: number): PreviewPlan {
  if (size > REMOTE_FILE_PREVIEW_MAX_BYTES) return "too-large";
  if (NO_PREVIEW.test(name)) return "no-preview";
  return "preview";
}

export type BlockReason = "name" | "link" | "special";

export type RowUse = { kind: "folder" } | { kind: "file" } | { kind: "blocked"; reason: BlockReason };

/** 名字读不出来的（非 UTF-8）连文件夹也进不去：拿着替换过的名字回去，互联电脑上找不到它 */
export function rowUse(entry: Pick<RemoteTreeEntry, "kind" | "nameOk">): RowUse {
  if (!entry.nameOk) return { kind: "blocked", reason: "name" };
  if (entry.kind === "symlink") return { kind: "blocked", reason: "link" };
  if (entry.kind === "other") return { kind: "blocked", reason: "special" };
  if (entry.kind === "directory") return { kind: "folder" };
  return { kind: "file" };
}

export function downloadable(entry: Pick<RemoteTreeEntry, "kind" | "nameOk" | "size">): boolean {
  return rowUse(entry).kind === "file" && entry.size !== undefined && entry.size <= REMOTE_FILE_DOWNLOAD_MAX_BYTES;
}

/** 换行与别的控制字符画成 U+FFFD：一行只占一行，名字里有什么怪字符也看得出来 */
export function displayName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, "�");
}

export function childPath(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

/** 面包屑：根的显示名 + 根下面的每一段 */
export function crumbsOf(rootLabel: string, root: string, path: string): string[] {
  if (path === root) return [rootLabel];
  const rest = path.startsWith(root === "/" ? "/" : `${root}/`) ? path.slice(root === "/" ? 1 : root.length + 1) : path;
  return [rootLabel, ...rest.split("/").filter((part) => part !== "").map(displayName)];
}

export function folderKey(root: string, path: string): string {
  return `${root}\u0000${path}`;
}

export interface FolderState {
  entries: RemoteTreeEntry[];
  total: number;
  /** 互联电脑那头数到上限就停了：total 只是数到的那么多 */
  truncated: boolean;
  /** 上一次读失败（之前读到的 entries 留着照画） */
  failure: RemoteTreeFailure | null;
}

export type ListedPage = { ok: true; entries: RemoteTreeEntry[]; offset: number; total: number; truncated: boolean } | { ok: false; failure: RemoteTreeFailure };

/** 新的一页并进旧的：offset 0 是整份重读（替换），之后的是接在后面的下一批 */
export function mergePage(prev: FolderState | undefined, page: ListedPage): FolderState {
  if (!page.ok) return { entries: prev?.entries ?? [], total: prev?.total ?? 0, truncated: prev?.truncated ?? false, failure: page.failure };
  if (page.offset === 0 || prev === undefined) return { entries: page.entries, total: page.total, truncated: page.truncated, failure: null };
  const seen = new Set(prev.entries.map((entry) => entry.name));
  const next = page.entries.filter((entry) => !seen.has(entry.name));
  return { entries: [...prev.entries, ...next], total: page.total, truncated: page.truncated, failure: null };
}

/** 下一批从哪、要几个；null = 没有了（全列完了，或到了界面列出的上限） */
export function nextBatch(state: FolderState): { offset: number; limit: number } | null {
  const offset = state.entries.length;
  if (offset >= state.total || offset >= REMOTE_TREE_LIST_MAX) return null;
  return { offset, limit: Math.min(REMOTE_TREE_BATCH, REMOTE_TREE_LIST_MAX - offset, state.total - offset) };
}

/** 到了界面列出的上限、或互联电脑那头数不完：最后一行要说一句 */
export type ListCap = { kind: "capped"; shown: number; total: number } | { kind: "scan"; shown: number } | null;

export function listCap(state: FolderState): ListCap {
  if (nextBatch(state) !== null) return null;
  if (state.truncated) return { kind: "scan", shown: state.entries.length };
  if (state.entries.length < state.total) return { kind: "capped", shown: state.entries.length, total: state.total };
  return null;
}

/** 重读一个文件夹时要几个：之前点「再显示」加载了多少就重读多少（不让列表缩回第一批） */
export function refreshLimit(loaded: number): number {
  return Math.min(REMOTE_TREE_LIST_MAX, Math.max(REMOTE_TREE_BATCH, loaded));
}

/**
 * 刷新时重读哪些：每个根，加上展开着、而且一路上的父文件夹也都展开着的（看得见的）文件夹；
 * 最多 REMOTE_TREE_REFRESH_MAX 个，根先，其余按路径。
 */
export function refreshTargets(roots: readonly string[], expanded: ReadonlySet<string>): Array<{ root: string; path: string }> {
  const out: Array<{ root: string; path: string }> = roots.map((root) => ({ root, path: root }));
  const open = [...expanded]
    .map((key) => {
      const cut = key.indexOf("\u0000");
      return { root: key.slice(0, cut), path: key.slice(cut + 1) };
    })
    .filter((item) => roots.includes(item.root) && item.path !== item.root && visible(item.root, item.path, expanded))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return [...out, ...open].slice(0, REMOTE_TREE_REFRESH_MAX);
}

function visible(root: string, path: string, expanded: ReadonlySet<string>): boolean {
  if (!path.startsWith(root === "/" ? "/" : `${root}/`)) return false;
  let parent = path.slice(0, path.lastIndexOf("/")) || "/";
  while (parent !== root && parent.length > root.length) {
    if (!expanded.has(folderKey(root, parent))) return false;
    parent = parent.slice(0, parent.lastIndexOf("/")) || "/";
  }
  return true;
}

/** 重读回来的文件夹已经不在 / 不是文件夹了：它和它下面的展开记录一起去掉，下次不再问 */
export function dropGone(expanded: ReadonlySet<string>, root: string, path: string): Set<string> {
  const prefix = folderKey(root, path);
  return new Set([...expanded].filter((key) => key !== prefix && !key.startsWith(`${prefix}/`)));
}

/** 开着的预览要不要重取：列表里它的大小或修改时刻变了才取 */
export function needsReread(open: RemoteFileFacts, entry: Pick<RemoteTreeEntry, "size" | "modifiedAt"> | undefined): boolean {
  if (entry === undefined) return false;
  return entry.size !== open.size || entry.modifiedAt !== open.modifiedAt;
}

/** 会话这一轮刚跑完（running → 别的） */
export function turnEnded(prev: string | null, next: string | null): boolean {
  return prev === "running" && next !== "running";
}

export function folderFailureText(failure: RemoteTreeFailure, computer: string, t: Messages): string {
  return t.remoteFiles.folder[failure](computer);
}

export function fileFailureText(failure: RemoteFileFailure, computer: string, t: Messages): string {
  return t.remoteFiles.file[failure](computer);
}

export function blockText(reason: BlockReason, t: Messages): string {
  return t.remoteFiles.blocked[reason];
}

/** 记录里的一个路径落在哪个根里（最长的那个）；不在任何根里 = null（不给打开） */
export function rootOfPath(path: string, roots: readonly string[]): string | null {
  if (!path.startsWith("/") || path.split("/").includes("..")) return null;
  let best: string | null = null;
  for (const root of roots) {
    const inside = path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
    if (inside && (best === null || root.length > best.length)) best = root;
  }
  return best;
}
