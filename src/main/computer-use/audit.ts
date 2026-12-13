/**
 * computer use 的**持久审计**与截图归档（P0-5 / P0-6）。
 *
 * 为什么不是又一份「会话 JSONL 里的 details」：details 是转录的一部分，回答的是「模型调了
 * 什么」；本 PR 要回答的是**一次任务能不能按 traceId 完整回放**——动作顺序、回执、期望
 * 核对、失败分类、证据、截图引用。所以它写在自己的文件里：
 *
 *   <session workbench>/computer-use/audit.jsonl
 *   <session workbench>/computer-use/screenshots/<traceId>/<seq>.jpg
 *
 * 三条硬规矩：
 *   1. **原文不落盘**：`text` / `value` / `equals` 只留长度与 SHA-256（脱敏在
 *      `expectation.ts`，这一层只写传进来的摘要）；`shot.data` 只写文件、绝不进 JSONL；
 *   2. **按文件串行**：同一会话的多条动作可能并发（sandbox_* 不吃桌面租约），追加写要
 *      排队，否则两行会交错成一条坏行；
 *   3. **坏行可跳过**：读取器遇到解析不了的行跳过并继续——半行 JSON 不该让整篇回放报废。
 *
 * 写入失败（工作台被删、磁盘满）**不影响回执**：审计是观测，不是动作的前置条件。
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeBytesAtomic } from "../atomic-write.ts";

/** audit.jsonl 的一行。**字段顺序即阅读顺序**：先追谁在什么时候做了什么，再看结果与证据 */
export interface ComputerUseAuditRecord {
  traceId: string;
  sessionId: string;
  /** 本 trace 内的序号（从 1 开始，按 dispatch 到达顺序） */
  seq: number;
  at: number;
  action: string;
  /** 模型的意图（截到 300 字） */
  intent?: string;
  /** 脱敏后的入参（text → textChars；value/equals → 长度 + SHA-256） */
  args: Record<string, unknown>;
  /** 期望的安全摘要（kind / selector / 长度 + 哈希） */
  expect?: Record<string, unknown>;
  ok: boolean;
  delivery?: string;
  /** 期望核对结果：true / false；缺席 = 没给期望或这条车道做不到 */
  expectMatched?: boolean;
  failureKind?: string;
  nextRung?: string;
  evidence?: { kind: string; detail: string };
  /** 核对详情（不含 value 原文） */
  verification?: { kind: string; matched: boolean | null; detail: string; nextRung?: string };
  /** 失败时给模型的那句话（与回执同源） */
  error?: string;
  durationMs: number;
  /** 归档后的截图（绝对路径 + 几何）；`shot.data` 永远不进这里 */
  shot?: {
    path: string;
    width: number;
    height: number;
    nativeWidth: number;
    nativeHeight: number;
    mime?: string;
  };
  /** 这一条触发了（或已被）safe stop */
  safeStop?: boolean;
}

export interface ComputerUseAuditAppend {
  append(record: ComputerUseAuditRecord): Promise<void>;
  /** 截图写盘；返回绝对路径（失败返回 null，回执不受影响） */
  archiveShot(
    sessionId: string,
    traceId: string,
    seq: number,
    dataBase64: string,
    mime: string | undefined,
  ): Promise<string | null>;
  /** 测试用：等所有排队写落定 */
  flush(): Promise<void>;
}

export interface ComputerUseAuditOptions {
  /** 会话工作台根（sessions.workbenchPath）；拿不到返回 null */
  workbenchPath: (sessionId: string) => string | null | undefined;
  now?: () => number;
}

/** 审计文件路径（导出给读取器 / 回放脚本用） */
export function computerUseAuditFile(workbenchPath: string): string {
  return join(workbenchPath, "computer-use", "audit.jsonl");
}

/** 截图目录 */
export function computerUseShotDir(workbenchPath: string, traceId: string): string {
  return join(workbenchPath, "computer-use", "screenshots", traceId);
}

/** 截图扩展名按 MIME 走（WSB 是 jpeg；L3 Linux 桌面是 png），不把 PNG 字节写进 .jpg */
function shotExtension(mime: string | undefined): string {
  return mime === "image/png" ? "png" : "jpg";
}

export function createComputerUseAuditWriter(options: ComputerUseAuditOptions): ComputerUseAuditAppend {
  /** 每个工作台根一条串行链：追加写 / 建目录 / 写截图都排在同一条链上 */
  const chains = new Map<string, Promise<void>>();

  const enqueue = (root: string, task: () => Promise<void>): Promise<void> => {
    const previous = chains.get(root) ?? Promise.resolve();
    // 前一条失败不能毒化整条链：下一条照常执行
    const next = previous.then(task, task);
    chains.set(
      root,
      next.catch(() => undefined),
    );
    return next;
  };

  const rootOf = (sessionId: string): string | null => {
    try {
      const root = options.workbenchPath(sessionId);
      return typeof root === "string" && root !== "" ? root : null;
    } catch {
      return null;
    }
  };

  return {
    async append(record) {
      const root = rootOf(record.sessionId);
      if (root === null) return;
      const file = computerUseAuditFile(root);
      const line = JSON.stringify(record) + "\n";
      await enqueue(root, async () => {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, line, "utf8");
      }).catch((cause: unknown) => {
        console.warn(
          `[computer-use] 审计写入失败（不影响回执）：${cause instanceof Error ? cause.message : String(cause)}`,
        );
      });
    },
    async archiveShot(sessionId, traceId, seq, dataBase64, mime) {
      const root = rootOf(sessionId);
      if (root === null) return null;
      const extension = shotExtension(mime);
      const target = join(computerUseShotDir(root, traceId), `${seq}.${extension}`);
      try {
        await enqueue(root, async () => {
          await mkdir(dirname(target), { recursive: true });
          await writeBytesAtomic(target, Buffer.from(dataBase64, "base64"));
        });
        return target;
      } catch (cause: unknown) {
        console.warn(
          `[computer-use] 截图归档失败（不影响回执）：${cause instanceof Error ? cause.message : String(cause)}`,
        );
        return null;
      }
    },
    async flush() {
      await Promise.all([...chains.values()]);
    },
  };
}

/**
 * 回放读取器（P0-6 与 PR7 回放面板的入口）：按 traceId 取完整步骤，按 seq 排序。
 *
 * 坏行跳过（半行 / 非 JSON / 缺 traceId），不抛错——一份审计里有一行坏数据，不等于
 * 整次任务无法复盘。文件不存在时返回空数组（调用方据此报「没有这段 trace」）。
 */
export async function readComputerUseTrace(
  file: string,
  traceId: string,
): Promise<ComputerUseAuditRecord[]> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return [];
  }
  const records: ComputerUseAuditRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as Partial<ComputerUseAuditRecord>;
    if (record.traceId !== traceId) continue;
    if (typeof record.seq !== "number" || !Number.isFinite(record.seq)) continue;
    if (typeof record.action !== "string") continue;
    records.push(record as ComputerUseAuditRecord);
  }
  records.sort((left, right) => left.seq - right.seq);
  return records;
}

/** 审计里出现过的 traceId（按首次出现顺序去重；测试与回放清单用） */
export async function listComputerUseTraces(file: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return [];
  }
  const seen: string[] = [];
  const known = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null) continue;
      const traceId = (parsed as { traceId?: unknown }).traceId;
      if (typeof traceId === "string" && traceId !== "" && !known.has(traceId)) {
        known.add(traceId);
        seen.push(traceId);
      }
    } catch {
      continue;
    }
  }
  return seen;
}
