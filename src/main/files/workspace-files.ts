/**
 * 根清单是边界：只有主进程按工作区算出的根，renderer 传不进路径。每个目录 realpath 后还要在根内——
 * 下探只认 Dirent 是目录的，但目录在 readdir 与下探之间被换成链接时只有这一步拦得住。
 * 符号链接不列也不跟：要列的文件以 lstat 为准。
 *
 * 撞到上限就如实回报（limits），面板据此明说「列表可能缺了一些」。工作台排在根清单最前，
 * agent 新产出的东西最常在那里，撞上限时缺的是大文件夹的尾巴。
 */
import { lstat, readdir, realpath } from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import { join, sep } from "node:path";
import {
  OUTPUT_SCAN_SKIP_DIRS,
  WORKSPACE_FILES_PAGE,
  type WorkspaceFile,
  type WorkspaceFilesLimits,
  type WorkspaceFilesRequest,
  type WorkspaceFilesResponse,
} from "../../shared/files.ts";
import { isInside } from "../path-boundary.ts";
import type { SessionStore } from "../session/store.ts";
import type { WorkspaceStore } from "../workspace/store.ts";
import { workspaceScopeRoots, type WorkspaceScopeRoot } from "./roots.ts";
import type { WriteCredit, WriteRecordIndex } from "./write-records.ts";

export const WORKSPACE_FILES_MAX_ENTRIES = 100_000;
export const WORKSPACE_FILES_MAX_DEPTH = 12;
export const WORKSPACE_FILES_TIME_BUDGET_MS = 3000;
export const WORKSPACE_FILES_LIMIT_MAX = 5000;
const LSTAT_BATCH = 64;

export interface WalkOptions {
  maxEntries: number;
  maxDepth: number;
  timeBudgetMs: number;
  now: () => number;
}

const DEFAULT_WALK: WalkOptions = {
  maxEntries: WORKSPACE_FILES_MAX_ENTRIES,
  maxDepth: WORKSPACE_FILES_MAX_DEPTH,
  timeBudgetMs: WORKSPACE_FILES_TIME_BUDGET_MS,
  now: () => performance.now(),
};

export async function workspaceFiles(
  workspaces: WorkspaceStore,
  sessions: SessionStore,
  index: WriteRecordIndex,
  req: WorkspaceFilesRequest,
): Promise<WorkspaceFilesResponse> {
  const roots = await workspaceScopeRoots(workspaces, sessions, req.workspaceId);
  if (roots === null) throw new Error(`Unknown workspace: ${req.workspaceId}`);
  const ids = roots.flatMap((root) => (root.kind === "workbench" ? [root.sessionId] : []));
  const credits = await index.credits(ids);
  return listWorkspaceFiles(roots, credits, clampLimit(req.limit));
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return WORKSPACE_FILES_PAGE;
  return Math.min(Math.max(1, limit), WORKSPACE_FILES_LIMIT_MAX);
}

interface Found {
  root: WorkspaceScopeRoot;
  dir: string;
  name: string;
  realPath: string;
  size: number;
  modifiedAt: number;
}

/**
 * credits 的键是 agent 写入时用的绝对路径，可能是根的原写法，也可能是 realpath，所以两种拼法都查。
 */
export async function listWorkspaceFiles(
  roots: readonly WorkspaceScopeRoot[],
  credits: ReadonlyMap<string, WriteCredit>,
  limit: number,
  options: WalkOptions = DEFAULT_WALK,
): Promise<WorkspaceFilesResponse> {
  const limits: WorkspaceFilesLimits = { entries: false, depth: false, time: false };
  const deadline = options.now() + options.timeBudgetMs;
  const visitedDirs = new Set<string>();
  const found: Found[] = [];
  let entries = 0;
  const titles = new Map<string, string>();
  for (const root of roots) if (root.kind === "workbench") titles.set(root.sessionId, root.title);

  walk: for (const root of roots) {
    let rootReal: string;
    try {
      rootReal = await realpath(root.path);
    } catch {
      continue;
    }
    const queue: { rel: string; depth: number }[] = [{ rel: "", depth: 0 }];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      if (options.now() > deadline) {
        limits.time = true;
        break walk;
      }
      const item = queue[cursor];
      if (item === undefined) continue;
      let dirReal: string;
      try {
        dirReal = await realpath(join(rootReal, item.rel));
      } catch {
        continue;
      }
      if (!isInside(rootReal, dirReal) || visitedDirs.has(dirReal)) continue;
      visitedDirs.add(dirReal);
      let dirents: Dirent[];
      try {
        dirents = await readdir(dirReal, { withFileTypes: true });
      } catch {
        continue;
      }
      const files: string[] = [];
      for (const dirent of dirents) {
        entries += 1;
        if (entries > options.maxEntries) {
          limits.entries = true;
          await collectFiles(root, dirReal, item.rel, files, found);
          break walk;
        }
        if (dirent.isDirectory()) {
          if (OUTPUT_SCAN_SKIP_DIRS.has(dirent.name)) continue;
          if (item.depth + 1 > options.maxDepth) {
            limits.depth = true;
            continue;
          }
          queue.push({ rel: item.rel === "" ? dirent.name : join(item.rel, dirent.name), depth: item.depth + 1 });
        } else {
          files.push(dirent.name);
        }
      }
      await collectFiles(root, dirReal, item.rel, files, found);
    }
  }

  found.sort((a, b) => b.modifiedAt - a.modifiedAt || a.realPath.localeCompare(b.realPath));
  return {
    files: found.slice(0, limit).map((file) => toWorkspaceFile(file, credits, titles)),
    total: found.length,
    limits,
    maxEntries: options.maxEntries,
    maxDepth: options.maxDepth,
    timeBudgetMs: options.timeBudgetMs,
  };
}

async function collectFiles(
  root: WorkspaceScopeRoot,
  dirReal: string,
  rel: string,
  names: readonly string[],
  into: Found[],
): Promise<void> {
  for (let start = 0; start < names.length; start += LSTAT_BATCH) {
    const batch = names.slice(start, start + LSTAT_BATCH);
    const stats = await Promise.all(batch.map((name) => lstat(join(dirReal, name)).catch((): Stats | null => null)));
    batch.forEach((name, index) => {
      const info = stats[index];
      if (info === undefined || info === null || !info.isFile()) return;
      into.push({ root, dir: rel, name, realPath: join(dirReal, name), size: info.size, modifiedAt: info.mtimeMs });
    });
  }
}

function toWorkspaceFile(
  file: Found,
  credits: ReadonlyMap<string, WriteCredit>,
  titles: ReadonlyMap<string, string>,
): WorkspaceFile {
  const root = file.root;
  const path = join(root.path, file.dir, file.name);
  const place = { kind: root.kind, label: root.label, dir: file.dir.split(sep).join("/") };
  if (root.kind === "workbench") {
    return {
      root: root.path,
      path,
      name: file.name,
      place,
      size: file.size,
      modifiedAt: file.modifiedAt,
      source: { sessionId: root.sessionId, title: root.title, by: "workbench" },
    };
  }
  const credit = credits.get(path) ?? credits.get(file.realPath);
  return {
    root: root.path,
    path,
    name: file.name,
    place,
    size: file.size,
    modifiedAt: file.modifiedAt,
    source: credit === undefined ? null : { sessionId: credit.sessionId, title: titles.get(credit.sessionId) ?? "", by: "record" },
  };
}

