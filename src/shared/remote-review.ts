/**
 * 互联电脑上一个共享工作区的「审查改动」：主文件夹与附加文件夹的 git 状态、单个文件的改动。只读——
 * 助手那一侧只有 review-state / review-diff 两个读命令，界面上也没有暂存、丢弃、提交、还原。
 *
 * 比的是「这一刻的文件」对「最近一次提交」（git diff HEAD 加上未跟踪的文件），不分暂存与否：
 * 互联电脑上的回合由智能体跑，暂存区不是谁有意摆的。还没有提交的仓库对着空树比。
 *
 * 通道（四层契约的第一层）：
 * - list：工作区的每个文件夹一份状态（主文件夹在前）。不是仓库的附加文件夹由界面略去。
 * - diff：一个文件的改动，形状与本机审查面板的 ReviewDiff 相同（同一个 DiffBody 画）。
 */
import type { ReviewDiff, ReviewEntry } from "./review.ts";
import { isRemoteWorkspaceRef, type RemoteWorkspaceRef } from "./remote-sessions.ts";

/** 一个文件夹最多列出的文件数；更多的只报总数 */
export const REMOTE_REVIEW_MAX_FILES = 500;

/** 互联电脑上一次读状态（全部文件夹合计）的时限；与助手的 REVIEW_TIME_MAX_MS 同一个数 */
export const REMOTE_REVIEW_TIME_LIMIT_MS = 20_000;

export type RemoteReviewKind = "modified" | "added" | "deleted" | "renamed" | "untracked";

export interface RemoteReviewEntry extends ReviewEntry {
  /** 相对这个文件夹 */
  path: string;
  kind: RemoteReviewKind;
  /** 改名的原路径（相对这个文件夹）；原路径不在这个文件夹里时缺席，算新增 */
  from?: string;
}

export type RemoteReviewFolderState =
  | { kind: "ok"; entries: RemoteReviewEntry[]; total: number; truncated: boolean }
  | { kind: "not-repo" }
  | { kind: "no-git" }
  /** 在 REMOTE_REVIEW_TIME_LIMIT_MS 里没答完（仓库太大、盘太慢） */
  | { kind: "timeout" }
  /** 互联电脑上这个文件夹不在了 / 读不了 */
  | { kind: "missing" }
  /** unsafe = git 认为这个仓库不归运行它的账号（safe.directory）；old-git = 那边的 git 太旧 */
  | { kind: "error"; code: "unsafe" | "old-git" | "failed"; message: string };

export interface RemoteReviewFolder {
  /** 互联电脑上的绝对路径，取改动时原样带回 */
  dir: string;
  main: boolean;
  state: RemoteReviewFolderState;
}

export type RemoteReviewFailure =
  | "offline"
  /** 工作区（或这台互联电脑）已经不在名单里 */
  | "missing"
  /** 那边的助手不认识 review-state / review-diff */
  | "old-helper"
  | "unreadable";

export type RemoteReviewListResult =
  | { ok: true; folders: RemoteReviewFolder[]; fixture?: true }
  | { ok: false; failure: RemoteReviewFailure; detail: string };

export interface RemoteReviewDiffArgs extends RemoteWorkspaceRef {
  /** RemoteReviewFolder.dir */
  folder: string;
  path: string;
  from?: string;
}

export type RemoteReviewDiffResult = { ok: true; diff: ReviewDiff } | { ok: false; failure: RemoteReviewFailure; detail: string };

export const remoteReviewChannels = {
  list: "remote:review-list",
  diff: "remote:review-diff",
} as const;

const MAX_PATH = 4096;

function isRelativePath(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= MAX_PATH && !value.includes("\0") && !value.startsWith("/");
}

export function isRemoteReviewDiffArgs(value: unknown): value is RemoteReviewDiffArgs {
  if (!isRemoteWorkspaceRef(value)) return false;
  const folder: unknown = Reflect.get(value, "folder");
  const from: unknown = Reflect.get(value, "from");
  return (
    typeof folder === "string" &&
    folder.startsWith("/") &&
    folder.length <= MAX_PATH &&
    isRelativePath(Reflect.get(value, "path")) &&
    (from === undefined || isRelativePath(from))
  );
}
