/**
 * 互联电脑上共享工作区的文件（读的一侧）：文件面板的树、预览、下载。只读：这里的每条通道都不改互联电脑上的任何文件。
 *
 * 根 = 工作区的主文件夹 + 它的附加文件夹（互联电脑名单里登记的原样路径）。助手按 realpath 判，根之外的一律不给，
 * 经软链跑出去的也不给；只读普通文件。路径只走 JSON，从不进 shell。
 *
 * 通道（四层契约的第一层）：
 * - list：列一个文件夹的一批（名字、类型、大小、时刻一次带回，不按文件问）。一个文件夹一次调用。
 * - preview：把一份文件取到这台电脑的预览缓存里（只读副本），回它在本机的路径，面板拿它走本地同一套预览。
 *   known = 树上最近一次列出的大小与时刻：与缓存里那份一致就不问互联电脑。
 *   file 也可以是一条会话写过的文件（shared/remote-outputs.ts 的 id），对话里的文件卡走这条。
 * - download：先弹保存框，分块取进同目录的临时文件，取完核对没变过才改名成选的名字；取消 / 失败删掉临时文件。
 *   途中按 pushChannels.progress 推进度。downloadId 由界面生成，取消与「在文件夹中显示」都按它找。
 */
import { isRemoteSessionRef, isUuid, type RemoteSessionRef } from "./remote-sessions.ts";

/** 树上「再显示」一次多要这么多 */
export const REMOTE_TREE_BATCH = 200;
/** 一次调用最多列这么多（刷新时把已经展开的批次一次要回来） */
export const REMOTE_TREE_LIST_MAX = 2000;
/** 助手读一个文件夹最多读这么多个名字；再多的不列，界面说一句 */
export const REMOTE_TREE_SCAN_MAX = 50_000;
/** 能预览的最大一份（字节）：要整份取到这台电脑上，约 5 次往返 */
export const REMOTE_FILE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
/** 能下载的最大一份（字节） */
export const REMOTE_FILE_DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;
/** 一次往返取的字节数（经 ssh 走 base64 文本） */
export const REMOTE_FILE_CHUNK_BYTES = 4 * 1024 * 1024;

export interface RemoteTreeRef {
  host: string;
  /** 工作区主文件夹（互联电脑名单里的原样路径） */
  dir: string;
}

export interface RemoteTreePlace extends RemoteTreeRef {
  /** 主文件夹或某个附加文件夹（名单里的原样路径） */
  root: string;
  /** 绝对路径，字面上在 root 里 */
  path: string;
}

export interface RemoteTreeListArgs extends RemoteTreePlace {
  offset: number;
  limit: number;
}

export type RemoteTreeEntryKind = "file" | "directory" | "symlink" | "other";

export interface RemoteTreeEntry {
  /** 原样的名字：拼下一层路径用（显示时控制字符另换） */
  name: string;
  /** symlink = 指到根外、坏了、或指到既不是文件也不是文件夹的东西；other = 套接字、设备、管道 */
  kind: RemoteTreeEntryKind;
  /** 文件才有 */
  size?: number;
  /** 本机钟（epoch ms） */
  modifiedAt: number;
  /** false = 名字不是合法 UTF-8：照列（坏字节换成替换符），打不开 */
  nameOk: boolean;
  /** true = 软链，指到根里的文件 / 文件夹（kind 是它指到的那种） */
  link?: true;
}

export type RemoteTreeFailure =
  | "offline"
  /** 互联电脑上的助手不认识这些命令（老版本） */
  | "unsupported"
  /** 文件夹（或工作区）不在了 */
  | "missing"
  /** 互联电脑上的账号没有权限读 */
  | "denied"
  /** 在根之外（含经软链跑出去的） */
  | "outside"
  | "not-directory"
  | "unreadable";

export type RemoteTreeListResult =
  | { ok: true; entries: RemoteTreeEntry[]; offset: number; total: number; truncated: boolean; fixture?: true }
  | { ok: false; failure: RemoteTreeFailure; detail: string };

export type RemoteFileSource =
  | ({ kind: "tree" } & RemoteTreePlace)
  | { kind: "output"; ref: RemoteSessionRef; outputId: string };

export interface RemoteFileFacts {
  size: number;
  modifiedAt: number;
}

export interface RemoteFilePreviewArgs {
  file: RemoteFileSource;
  known: RemoteFileFacts | null;
}

export type RemoteFileFailure =
  | RemoteTreeFailure
  | "not-file"
  | "too-large"
  /** 取的途中互联电脑上的文件变了 */
  | "changed"
  /** 这台电脑上写不进去（缓存目录 / 选的位置） */
  | "write";

export type RemoteFilePreviewResult =
  /**
   * local = 本机预览缓存里的只读副本，root = 缓存目录（面板拿这两样当本地预览的 root / dir）；
   * fetched = 这次真的从互联电脑取了（false = 缓存里那份还是新的）
   */
  | { ok: true; root: string; local: string; size: number; modifiedAt: number; fetched: boolean }
  | { ok: false; failure: RemoteFileFailure; detail: string };

export interface RemoteTreeDownloadArgs {
  place: RemoteTreePlace;
  downloadId: string;
}

export type RemoteFileDownloadResult =
  | { downloadId: string; state: "done"; fileName: string; size: number }
  | { downloadId: string; state: "cancelled"; dismissed: boolean }
  | { downloadId: string; state: "failed"; failure: RemoteFileFailure; detail: string };

export interface RemoteFileDownloadProgress {
  downloadId: string;
  received: number;
  total: number;
}

export interface RemoteFileDownloadIdArgs {
  downloadId: string;
}

export const remoteFileChannels = {
  list: "remote:tree-list",
  preview: "remote:file-preview",
  download: "remote:tree-download",
  cancel: "remote:tree-download-cancel",
  reveal: "remote:tree-download-reveal",
} as const;

export const remoteFilePushChannels = {
  progress: "remote:tree-download-progress",
} as const;

/**
 * 这个人能不能在这里改文件（上传、删、改名都问它）：互联电脑上自己的会话（或正要开的新会话）可以；
 * 队友的会话、副本（主人本机的只读拷贝）、还没在这台互联电脑上起名的，都不行。
 */
export function mayChangeRemoteFiles(viewer: { me: string | null; mirror: boolean; teammate: boolean }): boolean {
  return viewer.me !== null && !viewer.mirror && !viewer.teammate;
}

function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value !== "" && value.length <= max && !value.includes("\u0000");
}

function isAbsolute(value: unknown): value is string {
  return isText(value, 4096) && value.startsWith("/");
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isRemoteTreePlace(value: unknown): value is RemoteTreePlace {
  if (typeof value !== "object" || value === null) return false;
  return (
    isText(Reflect.get(value, "host"), 200) &&
    isAbsolute(Reflect.get(value, "dir")) &&
    isAbsolute(Reflect.get(value, "root")) &&
    isAbsolute(Reflect.get(value, "path"))
  );
}

export function isRemoteTreeListArgs(value: unknown): value is RemoteTreeListArgs {
  if (!isRemoteTreePlace(value)) return false;
  const offset: unknown = Reflect.get(value, "offset");
  const limit: unknown = Reflect.get(value, "limit");
  return isCount(offset) && isCount(limit) && limit >= 1 && limit <= REMOTE_TREE_LIST_MAX;
}

function isFileSource(value: unknown): value is RemoteFileSource {
  if (typeof value !== "object" || value === null) return false;
  const kind: unknown = Reflect.get(value, "kind");
  if (kind === "tree") return isRemoteTreePlace(value);
  if (kind !== "output") return false;
  const outputId: unknown = Reflect.get(value, "outputId");
  return isRemoteSessionRef(Reflect.get(value, "ref")) && typeof outputId === "string" && /^[0-9a-f]{16}$/.test(outputId);
}

export function isRemoteFilePreviewArgs(value: unknown): value is RemoteFilePreviewArgs {
  if (typeof value !== "object" || value === null) return false;
  const known: unknown = Reflect.get(value, "known");
  const knownOk = known === null || (typeof known === "object" && isCount(Reflect.get(known, "size")) && isCount(Reflect.get(known, "modifiedAt")));
  return isFileSource(Reflect.get(value, "file")) && knownOk;
}

export function isRemoteTreeDownloadArgs(value: unknown): value is RemoteTreeDownloadArgs {
  return typeof value === "object" && value !== null && isRemoteTreePlace(Reflect.get(value, "place")) && isUuid(Reflect.get(value, "downloadId"));
}

export function isRemoteFileDownloadIdArgs(value: unknown): value is RemoteFileDownloadIdArgs {
  return typeof value === "object" && value !== null && isUuid(Reflect.get(value, "downloadId"));
}
