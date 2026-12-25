/**
 * 互联电脑上一条会话的产出文件：列出来、取一份到这台电脑。只读——下载从不改互联电脑上的文件。
 *
 * 两种来历，同一个形状：
 * - 镜像会话（某人本机会话的只读副本）：主人上传副本时一起传上去的产出（布局见 shared/cloud-mirror.ts 的 files/）；
 *   「产出」与状态卡同一个口径（状态摘要 digestOutputs，含子会话的，不含看板）。
 * - 在互联电脑上跑的 Claude Code 会话：文件本来就在那里，按记录里它写过的文件（Write / Edit / MultiEdit / NotebookEdit 的路径）
 *   列出还在的、落在它那个共享工作区目录里的。
 *
 * 通道（四层契约的第一层）：
 * - list：一条会话的产出清单。
 * - download：先弹保存框（从下载目录起），选好了分块取、写进同目录的临时文件，完整且校验对了才改名成选的名字；
 *   取消 / 失败把临时文件删掉，选的那个位置不留半份。回执在下载结束时回（done / cancelled / failed），途中按
 *   pushChannels.progress 推进度。downloadId 由界面生成，取消与之后的「打开 / 在文件夹中显示」都按它找。
 * - open / reveal：只认这次运行里下载完成过的 downloadId，界面从不传路径；回 false = 不认识这个 downloadId（或打开失败）。
 * - cancel：取消在取的那一份（不认识的 downloadId 什么都不做）；download 随后回 cancelled。
 */
import { isRemoteSessionRef, isUuid, type RemoteSessionRef } from "./remote-sessions.ts";

/** 一份产出能取到这台电脑的上限（字节）；超过的只列名字与大小 */
export const REMOTE_OUTPUT_MAX_BYTES = 20 * 1024 * 1024;

/** 一次往返取的字节数（经 ssh 走 base64 文本，约 5.4 MiB 一次） */
export const REMOTE_OUTPUT_CHUNK_BYTES = 4 * 1024 * 1024;

/** 状态卡「产出」的文件类型，去掉看板（看板不是文件） */
export type RemoteOutputKind = "slides" | "pptx" | "doc" | "word" | "web" | "pdf" | "image" | "audio" | "video" | "file";

export interface RemoteOutput {
  /** 16 位小写十六进制，不透明：取文件时原样带回 */
  id: string;
  /** 文件名（不含目录） */
  name: string;
  kind: RemoteOutputKind;
  size: number;
  /** 本机钟（epoch ms）：文件最近一次改动 */
  changedAt: number;
  /** 子会话做的：它的标题；这条会话自己的 = null */
  by: string | null;
  /** false = 超过 REMOTE_OUTPUT_MAX_BYTES，只列名字与大小，取不了 */
  downloadable: boolean;
}

export type RemoteOutputsFailure =
  | "offline"
  /** 会话（或副本）不在了 */
  | "missing"
  | "unreadable";

export type RemoteOutputsResult =
  | { ok: true; outputs: RemoteOutput[]; fixture?: true }
  | { ok: false; failure: RemoteOutputsFailure; detail: string };

export interface RemoteOutputRef extends RemoteSessionRef {
  outputId: string;
}

export interface RemoteOutputDownloadArgs extends RemoteOutputRef {
  /** 界面生成的 UUID */
  downloadId: string;
}

export type RemoteOutputDownloadFailure =
  | "offline"
  /** 这份产出（或它所在的会话）已经不在了 */
  | "missing"
  | "too-large"
  /** 取的途中互联电脑上的文件变了：这一份不完整，不留 */
  | "changed"
  /** 这台电脑上写不进去（权限、磁盘满） */
  | "write"
  | "unreadable";

export type RemoteOutputDownloadResult =
  /** fileName = 存下的文件名（不含目录） */
  | { downloadId: string; state: "done"; fileName: string; size: number }
  /** dismissed = 保存框被关掉，什么都没开始 */
  | { downloadId: string; state: "cancelled"; dismissed: boolean }
  | { downloadId: string; state: "failed"; failure: RemoteOutputDownloadFailure; detail: string };

export interface RemoteOutputDownloadProgress {
  downloadId: string;
  received: number;
  total: number;
}

export interface RemoteOutputDownloadIdArgs {
  downloadId: string;
}

export const remoteOutputChannels = {
  list: "remote:outputs",
  download: "remote:output-download",
  cancel: "remote:output-cancel",
  open: "remote:output-open",
  reveal: "remote:output-reveal",
} as const;

export const remoteOutputPushChannels = {
  progress: "remote:output-progress",
} as const;

const OUTPUT_ID_RE = /^[0-9a-f]{16}$/;

export function isRemoteOutputId(value: unknown): value is string {
  return typeof value === "string" && OUTPUT_ID_RE.test(value);
}

export function isRemoteOutputRef(value: unknown): value is RemoteOutputRef {
  return isRemoteSessionRef(value) && isRemoteOutputId(Reflect.get(value, "outputId"));
}

export function isRemoteOutputDownloadArgs(value: unknown): value is RemoteOutputDownloadArgs {
  return isRemoteOutputRef(value) && isUuid(Reflect.get(value, "downloadId"));
}

export function isRemoteOutputDownloadIdArgs(value: unknown): value is RemoteOutputDownloadIdArgs {
  return typeof value === "object" && value !== null && isUuid(Reflect.get(value, "downloadId"));
}

/** 文件名后缀 → 类型（与状态卡同一张表的子集；没有的算 file） */
export function remoteOutputKindOf(name: string): RemoteOutputKind {
  const lower = name.toLowerCase();
  if (lower.endsWith(".slides.json")) return "slides";
  const dot = lower.lastIndexOf(".");
  const ext = dot < 0 ? "" : lower.slice(dot + 1);
  const table: Readonly<Record<string, RemoteOutputKind>> = {
    md: "doc",
    markdown: "doc",
    txt: "doc",
    docx: "word",
    doc: "word",
    pptx: "pptx",
    ppt: "pptx",
    html: "web",
    htm: "web",
    pdf: "pdf",
    png: "image",
    jpg: "image",
    jpeg: "image",
    gif: "image",
    webp: "image",
    svg: "image",
    mp3: "audio",
    wav: "audio",
    m4a: "audio",
    ogg: "audio",
    mp4: "video",
    mov: "video",
    webm: "video",
  };
  return table[ext] ?? "file";
}
