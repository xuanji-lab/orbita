/**
 * 只认 file-turn 的 `changes[].path`。轮尾扫描收的 webArtifacts / mediaArtifacts 按 mtime 收，
 * 同一工作区里别的会话用 shell 写的文件也会落进那个窗口，拿它认领就是猜。
 *
 * 每次查询要问一遍工作区里所有会话，所以与 cited-pdfs.ts 同样增量读：记读到的字节与 inode，
 * 变长只读新增的整行，inode 变了或变短就从头读。工具结果那种几 MB 的大行在行首粗筛时就丢掉，不解码。
 */
import { stat } from "node:fs/promises";
import { isFileTurnRecord, isUndoRecord } from "../../shared/revert.ts";
import { isNotFound } from "../fs-errors.ts";
import { headStringField, scanJsonlLines } from "../jsonl-scan.ts";
import type { SessionRecord } from "../../shared/session.ts";
import { foldReverts, parseLogLine } from "../session/store.ts";

export interface WriteCredit {
  sessionId: string;
  at: number;
}

interface SessionEntry {
  offset: number;
  ino: number | bigint;
  records: SessionRecord[];
  credits: Map<string, number> | null;
}

const KEPT_ROLES: ReadonlySet<string> = new Set(["user", "channel-mark", "file-turn", "revert", "undo"]);

const REFRESH_BATCH = 16;

export class WriteRecordIndex {
  private readonly logPath: (id: string) => string;
  private readonly entries = new Map<string, SessionEntry>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(logPath: (id: string) => string) {
    this.logPath = logPath;
  }

  async credits(ids: readonly string[]): Promise<Map<string, WriteCredit>> {
    const merged = new Map<string, WriteCredit>();
    for (let start = 0; start < ids.length; start += REFRESH_BATCH) {
      const batch = ids.slice(start, start + REFRESH_BATCH);
      const results = await Promise.all(batch.map((id) => this.sessionCredits(id).catch(() => new Map<string, number>())));
      batch.forEach((id, index) => {
        for (const [path, at] of results[index] ?? []) {
          const current = merged.get(path);
          if (current === undefined || at > current.at) merged.set(path, { sessionId: id, at });
        }
      });
    }
    return merged;
  }

  private sessionCredits(id: string): Promise<Map<string, number>> {
    const run = (this.chains.get(id) ?? Promise.resolve()).then(() => this.refresh(id));
    this.chains.set(id, run.catch(() => undefined));
    return run;
  }

  private async refresh(id: string): Promise<Map<string, number>> {
    const path = this.logPath(id);
    let size: number;
    let ino: number | bigint;
    try {
      const stats = await stat(path);
      size = stats.size;
      ino = stats.ino;
    } catch (cause) {
      if (!isNotFound(cause)) throw cause;
      this.entries.delete(id);
      return new Map();
    }
    let entry = this.entries.get(id);
    if (entry !== undefined && (entry.ino !== ino || size < entry.offset)) entry = undefined;
    if (entry === undefined) entry = { offset: 0, ino, records: [], credits: null };
    if (size > entry.offset) {
      const records = entry.records;
      const before = records.length;
      entry.offset = await scanJsonlLines(path, keepLine, (line) => collect(line, records), undefined, {
        start: entry.offset,
        endExclusive: size,
        terminatedOnly: true,
      });
      if (records.length !== before) entry.credits = null;
    }
    if (entry.credits === null) entry.credits = creditsOf(entry.records);
    this.entries.set(id, entry);
    return entry.credits;
  }
}

function keepLine(head: string): boolean {
  const role = headStringField(head, "role");
  return role === undefined || KEPT_ROLES.has(role);
}

function collect(line: string, into: SessionRecord[]): void {
  const record = parseLogLine(line);
  if (record === undefined || !KEPT_ROLES.has(record.role)) return;
  // 回退的折叠只认 user 记录的 id，正文不必留在内存里
  into.push(record.role === "user" ? { ...record, content: [] } : record);
}

export function creditsOf(records: readonly SessionRecord[]): Map<string, number> {
  const undone = new Set<string>();
  for (const record of records) {
    if (isUndoRecord(record)) undone.add(record.turnId);
  }
  const credits = new Map<string, number>();
  for (const record of foldReverts(records)) {
    if (!isFileTurnRecord(record) || undone.has(record.id)) continue;
    for (const change of record.changes) {
      if (change.after.kind === "absent") continue;
      const current = credits.get(change.path);
      if (current === undefined || record.timestamp >= current) credits.set(change.path, record.timestamp);
    }
  }
  return credits;
}
