/**
 * `fs:search` 的实做：在一个已过白名单的根里按相对路径找文件。
 * 不跟随 symlink（既有根白名单因此不会被跳出）；不读文件正文；按广度优先扫，避免深层重目录先吃光预算。
 */
import { readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join, relative } from "node:path";
import type { FileRoot, FileSearchHit, FileSearchRequest, FileSearchResponse } from "../../shared/files.ts";
import { whitelistedPath } from "./list.ts";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_SCANNED = 20_000;
const MAX_DIRECTORIES = 5_000;
const MAX_MATCHES = 1_000;
const YIELD_EVERY_DIRECTORIES = 40;
const DIRECTORY_BATCH = 64;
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
  ".parcel-cache",
  ".nuxt",
  ".output",
  ".venv",
  "venv",
  "target",
  "__pycache__",
  "site-packages",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".gradle",
  "pods",
  "deriveddata",
  "vendor",
]);

interface Candidate {
  diskPath: string;
  name: string;
  relativePath: string;
  rank: number;
}

function rank(hit: Pick<Candidate, "name">, query: string): number {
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
  const requestedLimit = req.limit ?? DEFAULT_LIMIT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(requestedLimit)))
    : DEFAULT_LIMIT;
  const candidates: Candidate[] = [];
  let scanned = 0;
  let directories = 0;
  let scanStopped = false;
  let matchStopped = false;
  const halted = (): boolean => scanStopped || matchStopped;

  // 按层分批、同批目录之间逐条轮转：浅层优先，且排在前面的重目录不能先吃完全部文件预算。
  // 分批是为了不把几千个目录的 readdir 结果同时留在内存里；目录与文件预算都如实上报截断。
  let level = [root];
  while (level.length > 0 && !signal.aborted && !halted()) {
    const next: string[] = [];
    for (let start = 0; start < level.length && !signal.aborted && !halted(); start += DIRECTORY_BATCH) {
      const readers: { dir: string; relativeDir: string; entries: Dirent<string>[] }[] = [];
      for (const dir of level.slice(start, start + DIRECTORY_BATCH)) {
        if (signal.aborted || halted()) break;
        if (directories >= MAX_DIRECTORIES) {
          scanStopped = true;
          break;
        }
        directories += 1;
        if (directories % YIELD_EVERY_DIRECTORIES === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        try {
          readers.push({
            dir,
            // 相对目录每目录只算一次；不再为每个文件各做一次 join + relative + normalize。
            relativeDir: relative(root, dir).replaceAll("\\", "/"),
            entries: await readdir(dir, { withFileTypes: true }),
          });
        } catch {
          // 根在白名单校验时已读过；树下某个目录在扫描中被删或不可读，只跳过那一支。
        }
      }
      const maxEntries = readers.reduce((max, reader) => Math.max(max, reader.entries.length), 0);
      for (let index = 0; index < maxEntries && !signal.aborted && !halted(); index += 1) {
        for (const { dir, relativeDir, entries } of readers) {
          const entry = entries[index];
          if (entry === undefined) continue;
          if (signal.aborted || halted()) break;
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            if (SKIPPED_DIRECTORIES.has(entry.name.toLocaleLowerCase())) continue;
            if (directories + next.length >= MAX_DIRECTORIES) {
              scanStopped = true;
              break;
            }
            next.push(join(dir, entry.name));
            continue;
          }
          if (!entry.isFile()) continue;
          scanned += 1;
          if (scanned > MAX_SCANNED) {
            scanStopped = true;
            break;
          }
          // 命中到上限也要停，但这不是「工作区太大」；truncated 会建议用户缩小关键词。
          if (candidates.length >= MAX_MATCHES) {
            matchStopped = true;
            break;
          }
          const relativePath = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
          if (!relativePath.toLocaleLowerCase().includes(query)) continue;
          candidates.push({ diskPath: join(dir, entry.name), name: entry.name, relativePath, rank: rank(entry, query) });
        }
      }
    }
    level = next;
  }

  if (signal.aborted) return { hits: [], truncated: false, cancelled: true };
  const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
  candidates.sort((a, b) => a.rank - b.rank || collator.compare(a.relativePath, b.relativePath));
  const hits: FileSearchHit[] = [];
  // stat 只给最终要回的 ≤limit 条做；宽泛查询不再为另外几百条白读元数据。
  for (const candidate of candidates.slice(0, limit)) {
    if (signal.aborted) return { hits: [], truncated: false, cancelled: true };
    try {
      const facts = await stat(candidate.diskPath);
      hits.push({
        // 面板全链路使用「请求根」前缀；realpath 只用于扫描与白名单，不回给 renderer 换一套路径。
        path: join(req.root, candidate.relativePath),
        name: candidate.name,
        relativePath: candidate.relativePath,
        size: facts.size,
      });
    } catch {
      // 与 fs:list 同一口径：扫描和 stat 之间被删的条目只跳过，不废掉整次搜索。
    }
  }
  return {
    hits,
    truncated: scanStopped || matchStopped || candidates.length > limit,
    ...(scanStopped ? { scanStopped: true } : null),
  };
}
