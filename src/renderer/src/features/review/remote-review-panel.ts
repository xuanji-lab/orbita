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
 * 主对话区是互联电脑上的会话时永远看它（副本的文件在主人那台电脑上，照旧说明）。
 * 队友的会话只活在右栏的标签里：从那条标签直接点到审查改动，才借它的工作区（claim），见 nextReviewClaim。
 */
export function reviewPanelTargetOf(main: RemoteChatTarget | null, claim: RemoteChatTarget | null): ReviewPanelTarget {
  if (main !== null) return main.mirror === undefined ? { kind: "remote", target: remoteOf(main) } : { kind: "mirror", chat: main };
  if (claim !== null && claim.mirror === undefined) return { kind: "remote", target: remoteOf(claim) };
  return { kind: "local" };
}

export interface ReviewClaimState {
  panel: string | null;
  main: string;
  claim: RemoteChatTarget | null;
}

export const NO_REVIEW_CLAIM: ReviewClaimState = { panel: null, main: "", claim: null };

/**
 * 队友的标签借走审查改动，只在「右栏前面是那条标签 → 直接点审查改动」这一步发生，且只持续到审查改动不再是显示的面板
 * （换别的面板、收起右栏）或主对话区换了会话；之后审查改动回到主对话区的。否则本机面板（含摘抄、记忆）会一直够不着。
 * 什么都没变时原样返回同一个对象，调用方据此决定要不要 setState。
 */
export function nextReviewClaim(state: ReviewClaimState, panel: string | null, main: string, front: RemoteChatTarget | null): ReviewClaimState {
  if (state.panel === panel && state.main === main) return state;
  if (state.main !== main) return { panel, main, claim: null };
  if (panel !== "review") return { panel, main, claim: null };
  if (state.panel === "drawer" && front !== null && front.mirror === undefined) return { panel, main, claim: front };
  return { panel, main, claim: null };
}

export function releaseReviewClaim(state: ReviewClaimState): ReviewClaimState {
  return state.claim === null ? state : { ...state, claim: null };
}

export function showsBackToLocal(main: RemoteChatTarget | null, mainSessionId: string | null, claim: RemoteChatTarget | null): boolean {
  return main === null && mainSessionId !== null && claim !== null && claim.mirror === undefined;
}

export function remoteTurnEnded(previous: RemoteSessionState | null, next: RemoteSessionState | null): boolean {
  return (previous === "running" || previous === "waiting") && (next === "idle" || next === "failed");
}

export type RemoteReviewControl = "refresh" | "expand" | "copy-path";

export const REMOTE_REVIEW_CONTROLS: readonly RemoteReviewControl[] = ["refresh", "expand", "copy-path"];

export interface RemoteReviewSection {
  dir: string;
  main: boolean;
  label: string | null;
  state: RemoteReviewFolderState;
}

function folderName(dir: string): string {
  const parts = dir.split("/").filter((part) => part !== "");
  return parts.at(-1) ?? dir;
}

/** 没有 git 的附加文件夹也略去：主文件夹那节已经说了这一句 */
export function remoteReviewSections(folders: readonly RemoteReviewFolder[]): RemoteReviewSection[] {
  const main = folders.find((folder) => folder.main) ?? null;
  const attached = folders.filter((folder) => !folder.main && folder.state.kind !== "not-repo" && folder.state.kind !== "missing" && folder.state.kind !== "no-git");
  const kept = [...(main === null ? [] : [main]), ...attached];
  const labelled = kept.length > 1;
  return kept.map((folder) => ({ dir: folder.dir, main: folder.main, label: labelled ? folderName(folder.dir) : null, state: folder.state }));
}

export type RemoteReviewView =
  | { kind: "loading" }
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

/** 「太大」没有本机面板那两个外部打开的出口：互联电脑上的文件在本机打不开 */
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

export function remoteRowKey(folder: string, path: string): string {
  return `${folder}\n${path}`;
}

export function remoteAbsolutePath(folder: string, path: string): string {
  return `${folder.replace(/\/+$/, "")}/${path}`;
}

/** 只记成功的：失败的那句留到下次先说，会把已经好了的情况说成坏的 */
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

export function remoteFetchDecision(hidden: boolean): "ask" | "owe" {
  return hidden ? "owe" : "ask";
}
