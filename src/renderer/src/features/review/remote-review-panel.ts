/**
 * 互联电脑上的「审查改动」的纯逻辑：面板看谁、分哪几节、每种情况说哪一句、行上有哪些控件、什么时候重拉。
 * RemoteReviewPanel.tsx 只照这里的结论画。
 */
import { REMOTE_REVIEW_TIME_LIMIT_MS, type RemoteReviewFailure, type RemoteReviewFolder, type RemoteReviewFolderState, type RemoteReviewKind, type RemoteReviewListResult } from "../../../../shared/remote-review.ts";
import type { RemoteSessionState } from "../../../../shared/remote-sessions.ts";
import type { ReviewDiff } from "../../../../shared/review.ts";
import type { Messages } from "../../messages-en.ts";
import type { RemoteChatTarget } from "../remote/remote-chat.ts";
import type { ReviewDiffNotice } from "./review-panel.ts";

export interface RemoteReviewTarget {
  host: string;
  dir: string;
  workspaceName: string;
  sessionId: string;
}

export type ReviewPanelTarget = { kind: "local" } | { kind: "mirror"; chat: RemoteChatTarget } | { kind: "remote"; target: RemoteReviewTarget };

function remoteOf(chat: RemoteChatTarget): RemoteReviewTarget {
  return { host: chat.host, dir: chat.dir, workspaceName: chat.workspaceName, sessionId: chat.sessionId };
}

/**
 * 面板看哪里。主对话区是互联电脑上的会话：看它的工作区（副本的文件在主人那台电脑上，照旧说明）。
 * 队友的会话开在右栏的标签里、不进主对话区：主对话区不是互联电脑上的会话、而右栏刚才在前面的是队友的那条时，
 * 看它的工作区；主对话区换了会话，App 把 reading 清掉。
 */
export function reviewPanelTargetOf(main: RemoteChatTarget | null, reading: RemoteChatTarget | null): ReviewPanelTarget {
  if (main !== null) return main.mirror === undefined ? { kind: "remote", target: remoteOf(main) } : { kind: "mirror", chat: main };
  if (reading !== null && reading.mirror === undefined) return { kind: "remote", target: remoteOf(reading) };
  return { kind: "local" };
}

/** 一个回合跑完了（跑着 / 等着 → 停下 / 失败）：该重拉 */
export function remoteTurnEnded(previous: RemoteSessionState | null, next: RemoteSessionState | null): boolean {
  return (previous === "running" || previous === "waiting") && (next === "idle" || next === "failed");
}

/** 面板里能用的控件。这里没有任何会写的：暂存、丢弃、提交、还原都不存在，自己的会话与队友的一样 */
export type RemoteReviewControl = "refresh" | "expand" | "copy-path";

export const REMOTE_REVIEW_CONTROLS: readonly RemoteReviewControl[] = ["refresh", "expand", "copy-path"];

export interface RemoteReviewSection {
  dir: string;
  main: boolean;
  /** 只有一节时不标名字；多节时是文件夹名 */
  label: string | null;
  state: RemoteReviewFolderState;
}

function folderName(dir: string): string {
  const parts = dir.split("/").filter((part) => part !== "");
  return parts.at(-1) ?? dir;
}

/**
 * 分节：主文件夹总在第一节（它的状态决定整块说什么）；附加文件夹只有自己是仓库时才成一节——
 * 不是仓库的、不在了的、没有 git 的（主文件夹那节已经说了）一律略去，不报错。
 */
export function remoteReviewSections(folders: readonly RemoteReviewFolder[]): RemoteReviewSection[] {
  const main = folders.find((folder) => folder.main) ?? null;
  const attached = folders.filter((folder) => !folder.main && folder.state.kind !== "not-repo" && folder.state.kind !== "missing" && folder.state.kind !== "no-git");
  const kept = [...(main === null ? [] : [main]), ...attached];
  const labelled = kept.length > 1;
  return kept.map((folder) => ({ dir: folder.dir, main: folder.main, label: labelled ? folderName(folder.dir) : null, state: folder.state }));
}

export type RemoteReviewView =
  | { kind: "loading" }
  /** 整块一句话（连不上、助手旧、主文件夹不是仓库且没有可列的附加仓库……） */
  | { kind: "sentence"; text: string; tone: "muted" | "danger"; detail?: string }
  | { kind: "empty"; hint: string }
  | { kind: "list"; sections: RemoteReviewSection[]; stale: string | null };

export function remoteFailureText(failure: RemoteReviewFailure, host: string, t: Messages): string {
  switch (failure) {
    case "offline":
      return t.remoteReview.offline(host);
    case "old-helper":
      return t.remoteReview.oldHelper(host);
    case "missing":
      return t.remoteReview.missing(host);
    case "unreadable":
      return t.remoteReview.unreadable(host);
  }
}

/** 一个文件夹列不出来时的那一句；ok 回 null */
export function remoteFolderSentence(state: RemoteReviewFolderState, host: string, workspace: string, t: Messages): string | null {
  switch (state.kind) {
    case "ok":
      return null;
    case "not-repo":
      return t.remoteReview.notRepo(workspace);
    case "no-git":
      return t.remoteReview.noGit(host);
    case "timeout":
      return t.remoteReview.timeout(host, REMOTE_REVIEW_TIME_LIMIT_MS / 1000);
    case "missing":
      return t.remoteReview.missing(host);
    case "error":
      return state.code === "unsafe" ? t.remoteReview.unsafe(host) : state.code === "old-git" ? t.remoteReview.oldGit(host) : t.remoteReview.failed;
  }
}

/**
 * 这一刻画什么。result 是最新的回执（null = 还没回过）；cached 是上次看到的（重开面板先画它）。
 * 连不上而手里有上次的：照画上次的，顶上说一句连不上。
 */
export function remoteReviewView(
  result: RemoteReviewListResult | null,
  cached: RemoteReviewListResult | null,
  target: RemoteReviewTarget,
  t: Messages,
): RemoteReviewView {
  const shown = result ?? cached;
  if (shown === null) return { kind: "loading" };
  if (!shown.ok) {
    if (shown.failure === "offline" && cached !== null && cached.ok) return listView(cached, target, t, t.remoteReview.offlineStale(target.host));
    return { kind: "sentence", text: remoteFailureText(shown.failure, target.host, t), tone: shown.failure === "unreadable" ? "danger" : "muted", detail: shown.detail };
  }
  return listView(shown, target, t, null);
}

function listView(result: Extract<RemoteReviewListResult, { ok: true }>, target: RemoteReviewTarget, t: Messages, stale: string | null): RemoteReviewView {
  const sections = remoteReviewSections(result.folders);
  const main = sections.find((section) => section.main) ?? null;
  const others = sections.filter((section) => !section.main);
  if (main === null) return { kind: "sentence", text: t.remoteReview.unreadable(target.host), tone: "danger" };
  if (main.state.kind !== "ok" && others.every((section) => section.state.kind !== "ok")) {
    const text = remoteFolderSentence(main.state, target.host, target.workspaceName, t) ?? t.remoteReview.failed;
    return { kind: "sentence", text, tone: main.state.kind === "error" ? "danger" : "muted", ...(main.state.kind === "error" && main.state.message !== "" ? { detail: main.state.message } : {}) };
  }
  const count = sections.reduce((sum, section) => sum + (section.state.kind === "ok" ? section.state.entries.length : 0), 0);
  const blocked = sections.some((section) => section.state.kind !== "ok");
  if (count === 0 && !blocked && stale === null) return { kind: "empty", hint: t.remoteReview.noChangesHint(target.host) };
  return { kind: "list", sections, stale };
}

/** 行尾的状态字母（与 git 的写法一致）；完整说法在悬停与读屏里 */
export function remoteKindLetter(kind: RemoteReviewKind): "M" | "A" | "D" | "R" | "U" {
  switch (kind) {
    case "modified":
      return "M";
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "U";
  }
}

/** 正文区不是 diff 时说哪一句；null = 交给 DiffBody。「太大」只说一句，没有本机面板那两个外部打开的出口 */
export function remoteDiffNotice(diff: ReviewDiff, t: Messages): Extract<ReviewDiffNotice, { kind: "notice" }> | null {
  if (diff.error !== undefined) return { kind: "notice", text: t.review.diffError(diff.error.reason), tone: "danger" };
  if (diff.tooLarge !== undefined) return { kind: "notice", text: t.review.tooLarge(diff.tooLarge.exceeded), tone: "muted" };
  if (diff.symlink !== undefined) return { kind: "notice", text: t.review.symlinkTarget(diff.symlink), tone: "muted" };
  if (diff.binary) return { kind: "notice", text: t.remoteReview.binary, tone: "muted" };
  if (diff.diff === null) return { kind: "notice", text: t.remoteReview.unchanged, tone: "muted" };
  return null;
}

export function remoteFailureNotice(failure: RemoteReviewFailure, host: string, t: Messages): Extract<ReviewDiffNotice, { kind: "notice" }> {
  return { kind: "notice", text: remoteFailureText(failure, host, t), tone: failure === "unreadable" ? "danger" : "muted" };
}

/** 一行在列表与展开记录里的身份：同名文件可能在两节里各有一份 */
export function remoteRowKey(folder: string, path: string): string {
  return `${folder}\n${path}`;
}

/** 互联电脑上的绝对路径（悬停、复制路径用） */
export function remoteAbsolutePath(folder: string, path: string): string {
  return `${folder.replace(/\/+$/, "")}/${path}`;
}

/**
 * 上次看到的：按「主机 + 工作区」记在这次运行的内存里。面板关了再开、换到同一工作区的另一条会话，先画这一份，
 * 回执到了再换。只记成功的（失败的那句不值得留到下次先说）
 */
export class RemoteReviewMemory {
  private readonly lists = new Map<string, Extract<RemoteReviewListResult, { ok: true }>>();

  private key(target: Pick<RemoteReviewTarget, "host" | "dir">): string {
    return `${target.host}\n${target.dir}`;
  }

  get(target: Pick<RemoteReviewTarget, "host" | "dir">): Extract<RemoteReviewListResult, { ok: true }> | null {
    return this.lists.get(this.key(target)) ?? null;
  }

  remember(target: Pick<RemoteReviewTarget, "host" | "dir">, result: RemoteReviewListResult): void {
    if (result.ok) this.lists.set(this.key(target), result);
  }
}

/**
 * 什么时候真的去问。面板关着时组件根本不在；窗口藏着（document.hidden）时只记一笔欠着，露出来再问一次。
 * 回：ask = 现在问；owe = 欠着。
 */
export function remoteFetchDecision(hidden: boolean): "ask" | "owe" {
  return hidden ? "owe" : "ask";
}
