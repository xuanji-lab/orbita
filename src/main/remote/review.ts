/**
 * 互联电脑上共享工作区的「审查改动」（shared/remote-review.ts）：经助手的 review-state / review-diff 读，只读。
 * 工作区按侧栏快照找（主机按名字、工作区按主机 + 目录）；助手回的东西当不可信数据逐项校验。
 */
import {
  REMOTE_REVIEW_MAX_FILES,
  type RemoteReviewDiffArgs,
  type RemoteReviewDiffResult,
  type RemoteReviewEntry,
  type RemoteReviewFolder,
  type RemoteReviewFolderState,
  type RemoteReviewKind,
  type RemoteReviewListResult,
} from "../../shared/remote-review.ts";
import { reviewDiffError, reviewDiffOverflow, reviewDiffTooLarge, type ReviewDiff } from "../../shared/review.ts";
import type { RemoteSnapshot, RemoteWorkspaceRef } from "../../shared/remote-sessions.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";

/** 读的一侧：真的走 ssh，fixture 给合成数据，同一个形状 */
export interface RemoteReviewSource {
  list(ref: RemoteWorkspaceRef): Promise<RemoteReviewListResult>;
  diff(args: RemoteReviewDiffArgs): Promise<RemoteReviewDiffResult>;
}

export interface RemoteReviewDeps {
  exec?: SshExecutor;
  loadConfig: () => Promise<RemoteConfig | null>;
  getSnapshot: () => RemoteSnapshot | null;
}

/** 助手自己 20 秒收手，再留出 ssh 建连与回传的余量 */
const CALL_TIMEOUT_MS = 45_000;
const MAX_SYMLINK = 300;
const MAX_MESSAGE = 300;

/**
 * porcelain v2 的一行（type：1 普通、2 改名 / 复制、u 冲突、? 未跟踪；xy：暂存位 + 工作区位）→ 对最近一次提交而言它是什么。
 * null = 对提交而言什么都没变（加进暂存区之后又在工作区删掉了），不列。改名之后又在工作区删掉 = 原路径被删了。
 */
export function remoteReviewKindOf(type: string, xy: string, from: string | undefined): RemoteReviewKind | null {
  if (type === "?") return "untracked";
  const staged = xy.charAt(0);
  const worktree = xy.charAt(1);
  if (type === "2") {
    if (worktree === "D") return staged === "R" && from !== undefined ? "deleted" : null;
    return staged === "R" && from !== undefined ? "renamed" : "added";
  }
  if (type === "u") return "modified";
  if (staged === "A") return worktree === "D" ? null : "added";
  if (staged === "D" || worktree === "D") return "deleted";
  return "modified";
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFolderPath(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !value.includes("\0") && !value.startsWith("/") && value !== ".." && !value.startsWith("../") && !value.includes("/../");
}

function cleanText(value: unknown, limit: number): string {
  return typeof value === "string" ? Array.from(value).slice(0, limit).join("") : "";
}

function parseEntry(raw: unknown): RemoteReviewEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const type: unknown = Reflect.get(raw, "type");
  const xy: unknown = Reflect.get(raw, "xy");
  const path: unknown = Reflect.get(raw, "path");
  const from: unknown = Reflect.get(raw, "from");
  const added: unknown = Reflect.get(raw, "added");
  const removed: unknown = Reflect.get(raw, "removed");
  const binary: unknown = Reflect.get(raw, "binary");
  const symlink: unknown = Reflect.get(raw, "symlink");
  if (typeof type !== "string" || typeof xy !== "string" || xy.length !== 2 || !isFolderPath(path) || !isCount(added) || !isCount(removed)) return null;
  if (from !== undefined && !isFolderPath(from)) return null;
  const kind = remoteReviewKindOf(type, xy, from);
  if (kind === null) return null;
  return {
    path: type === "2" && kind === "deleted" && typeof from === "string" ? from : path,
    kind,
    ...(kind === "renamed" && typeof from === "string" ? { from } : {}),
    added: binary === true ? 0 : added,
    removed: binary === true ? 0 : removed,
    binary: binary === true,
    ...(Reflect.get(raw, "linesUnknown") === true ? { lineCountUnknown: true } : {}),
    ...(typeof symlink === "string" ? { symlink: cleanText(symlink, MAX_SYMLINK) } : {}),
  };
}

function parseState(raw: unknown): RemoteReviewFolderState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const kind: unknown = Reflect.get(raw, "kind");
  if (kind === "not-repo" || kind === "no-git" || kind === "timeout" || kind === "missing") return { kind };
  if (kind === "error") {
    const code: unknown = Reflect.get(raw, "code");
    return { kind: "error", code: code === "unsafe" || code === "old-git" ? code : "failed", message: cleanText(Reflect.get(raw, "message"), MAX_MESSAGE) };
  }
  if (kind !== "ok") return null;
  const files: unknown = Reflect.get(raw, "files");
  if (!Array.isArray(files)) return null;
  const seen = new Set<string>();
  const entries: RemoteReviewEntry[] = [];
  for (const file of files) {
    const entry = parseEntry(file);
    if (entry === null || seen.has(entry.path)) continue;
    seen.add(entry.path);
    if (entries.length < REMOTE_REVIEW_MAX_FILES) entries.push(entry);
  }
  const total: unknown = Reflect.get(raw, "total");
  const counted = isCount(total) ? Math.max(total, seen.size) : seen.size;
  return { kind: "ok", entries, total: counted, truncated: Reflect.get(raw, "truncated") === true || counted > entries.length };
}

/** review-state 的回执 → 文件夹列表；形状不对回 null。主文件夹只认第一项，其余一律当附加的 */
export function parseRemoteReviewState(data: unknown): RemoteReviewFolder[] | null {
  if (typeof data !== "object" || data === null) return null;
  const folders: unknown = Reflect.get(data, "folders");
  if (!Array.isArray(folders) || folders.length === 0) return null;
  const out: RemoteReviewFolder[] = [];
  for (const [index, raw] of folders.entries()) {
    if (typeof raw !== "object" || raw === null) return null;
    const dir: unknown = Reflect.get(raw, "dir");
    const state = parseState(Reflect.get(raw, "state"));
    if (typeof dir !== "string" || !dir.startsWith("/") || state === null) return null;
    out.push({ dir, main: index === 0, state });
  }
  return out;
}

/** review-diff 的回执 → 本机审查面板同一个 ReviewDiff；「太大」的判定与本机同一个函数 */
export function parseRemoteReviewDiff(data: unknown): ReviewDiff {
  if (typeof data !== "object" || data === null) return reviewDiffError("failed", "review-diff returned no object");
  const failed: unknown = Reflect.get(data, "failed");
  if (failed !== undefined) {
    const state = parseState(failed);
    return reviewDiffError("failed", state === null ? "unknown failure" : state.kind === "error" ? state.message : state.kind);
  }
  if (Reflect.get(data, "tooLarge") === true) return reviewDiffTooLarge("bytes", "the diff exceeds the inline limit on the linked computer");
  if (Reflect.get(data, "binary") === true) return { diff: null, binary: true, restored: false };
  const symlink: unknown = Reflect.get(data, "symlink");
  if (typeof symlink === "string") return { diff: null, binary: false, restored: false, symlink: cleanText(symlink, MAX_SYMLINK) };
  const diff: unknown = Reflect.get(data, "diff");
  if (typeof diff !== "string" || diff.trim() === "") return { diff: null, binary: false, restored: true };
  const overflow = reviewDiffOverflow(diff);
  if (overflow !== null) return reviewDiffTooLarge(overflow, "the diff exceeds the inline limits");
  return { diff: diff.trimEnd(), binary: false, restored: false };
}

type Resolved = { host: RemoteHostConfig; dir: string; folders: readonly string[] } | { failure: "offline" | "missing"; detail: string };

type CallFailure = { ok: false; failure: "offline" | "missing" | "old-helper" | "unreadable"; detail: string };

function callFailure(error: unknown): CallFailure {
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError && error.code === "unknown-command") return { ok: false, failure: "old-helper", detail: error.message };
  if (error instanceof HelperCallError && (error.code === "unknown-workspace" || error.code === "not-found")) return { ok: false, failure: "missing", detail: error.message };
  return { ok: false, failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
}

export class RemoteReviewService implements RemoteReviewSource {
  private readonly exec: SshExecutor;
  private readonly deps: RemoteReviewDeps;

  constructor(deps: RemoteReviewDeps) {
    this.deps = deps;
    this.exec = deps.exec ?? createSystemSshExecutor();
  }

  private async resolve(ref: RemoteWorkspaceRef): Promise<Resolved> {
    const config = await this.deps.loadConfig();
    const host = config?.hosts.find((candidate) => candidate.name === ref.host || candidate.id === ref.host);
    if (config === null || host === undefined) return { failure: "offline", detail: `no host named "${ref.host}" in remote.json` };
    const snapshot = this.deps.getSnapshot();
    if (snapshot === null) return { failure: "offline", detail: "no sidebar snapshot yet (never synced)" };
    const workspace = snapshot.workspaces.find((candidate) => candidate.host === ref.host && candidate.dir === ref.dir);
    if (workspace === undefined) return { failure: "missing", detail: `${ref.dir} is not a registered workspace on ${ref.host}` };
    return { host, dir: workspace.dir, folders: [workspace.dir, ...(workspace.attached ?? []).map((item) => item.dir)] };
  }

  private async call(host: RemoteHostConfig, cmd: string, args: Record<string, unknown>): Promise<unknown> {
    const helperPath = await ensureHelper(this.exec, host.ssh);
    return callHelper<unknown>(this.exec, host.ssh, helperPath, { cmd, args }, CALL_TIMEOUT_MS);
  }

  async list(ref: RemoteWorkspaceRef): Promise<RemoteReviewListResult> {
    const resolved = await this.resolve(ref);
    if ("failure" in resolved) return { ok: false, failure: resolved.failure, detail: resolved.detail };
    let data: unknown;
    try {
      data = await this.call(resolved.host, "review-state", { dir: resolved.dir });
    } catch (error) {
      return callFailure(error);
    }
    const folders = parseRemoteReviewState(data);
    if (folders === null) return { ok: false, failure: "unreadable", detail: "review-state returned an unexpected shape" };
    return { ok: true, folders };
  }

  async diff(args: RemoteReviewDiffArgs): Promise<RemoteReviewDiffResult> {
    const resolved = await this.resolve(args);
    if ("failure" in resolved) return { ok: false, failure: resolved.failure, detail: resolved.detail };
    // 快照里的附加文件夹名单可能比助手那边旧：这里先挡一道，助手按它自己的名单再挡一道
    if (!resolved.folders.includes(args.folder)) return { ok: true, diff: reviewDiffError("outside-workspace", `${args.folder} is not a folder of this workspace`) };
    let data: unknown;
    try {
      data = await this.call(resolved.host, "review-diff", {
        dir: resolved.dir,
        folder: args.folder,
        path: args.path,
        ...(args.from === undefined ? {} : { from: args.from }),
      });
    } catch (error) {
      if (error instanceof HelperCallError && (error.code === "forbidden" || error.code === "invalid")) {
        return { ok: true, diff: reviewDiffError(error.code === "forbidden" ? "outside-workspace" : "invalid-request", error.message) };
      }
      return callFailure(error);
    }
    return { ok: true, diff: parseRemoteReviewDiff(data) };
  }
}
