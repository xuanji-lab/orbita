/**
 * `fs:search` 的实做：在一个已过白名单的根里按相对路径找文件。
 * 不跟随 symlink（既有根白名单因此不会被跳出）；不读文件正文；每隔一批目录让出事件循环。
 */
import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { FileRoot, FileSearchHit, FileSearchRequest, FileSearchResponse } from "../../shared/files.ts";
import { whitelistedPath } from "./list.ts";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_SCANNED = 20_000;
const MAX_MATCHES = 1_000;
const YIELD_EVERY_DIRECTORIES = 40;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
]);

function rank(hit: FileSearchHit, query: string): number {
  const name = hit.name.toLocaleLowerCase();
  if (name.startsWith(query)) return 0;
  if (name.includes(query)) return 1;
  return 2;
}

export async function searchFiles(
  roots: readonly FileRoot[],
  req: FileSearchRequest,
  signal: AbortSignal,
): Promise<FileSearchResponse> {
  const query = req.query.trim().toLocaleLowerCase();
  if (query === "") return { hits: [], truncated: false };
  const root = await whitelistedPath(roots, {
    sessionId: req.sessionId,
    workspaceId: req.workspaceId,
    root: req.root,
    dir: req.root,
    ...(req.extraWorkspaceId === undefined ? null : { extraWorkspaceId: req.extraWorkspaceId }),
  });
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(req.limit ?? DEFAULT_LIMIT)));
  const hits: FileSearchHit[] = [];
  let scanned = 0;
  let directories = 0;
  let scanStopped = false;

  const walk = async (dir: string): Promise<void> => {
    if (signal.aborted || scanStopped) return;
    directories += 1;
    if (directories % YIELD_EVERY_DIRECTORIES === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // 根在白名单校验时已读过；树下某个目录在扫描中被删或不可读，只跳过那一支。
      return;
    }
    for (const entry of entries) {
      if (signal.aborted || scanStopped) return;
      if (entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) await walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      scanned += 1;
      if (scanned > MAX_SCANNED || hits.length >= MAX_MATCHES) {
        scanStopped = true;
        return;
      }
      const relativePath = relative(root, path).replaceAll("\\", "/");
      if (!relativePath.toLocaleLowerCase().includes(query)) continue;
      try {
        const facts = await stat(path);
        hits.push({ path, name: entry.name, relativePath, size: facts.size, modifiedAt: facts.mtimeMs });
      } catch {
        // 与 fs:list 同一口径：扫描和 stat 之间被删的条目只跳过，不废掉整次搜索。
      }
    }
  };

  await walk(root);
  if (signal.aborted) return { hits: [], truncated: false, cancelled: true };
  hits.sort((a, b) => rank(a, query) - rank(b, query) || a.relativePath.localeCompare(b.relativePath, undefined, { sensitivity: "base", numeric: true }));
  return { hits: hits.slice(0, limit), truncated: scanStopped || hits.length > limit };
}
