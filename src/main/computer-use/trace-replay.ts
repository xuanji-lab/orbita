/**
 * 审计回放（P0-6）：把 PR6 落盘的 audit.jsonl 变成回放面板要的形状。
 *
 * 分工：`audit.ts` 只负责读原始记录（坏行跳过、按 seq 排序），这一层负责**给界面看**：
 *   · 清单：每个 trace 的步数、起止时间、失败数、截图数；
 *   · 单条 trace：逐步的 action / ok / failureKind / nextRung / evidence / 错误一句话，
 *     以及截图 data URL（文件不在就标 shotMissing，不让整段回放报错）。
 *
 * 两条硬规矩：
 *   1. **截图读取要过边界**：audit 里记的是绝对路径，但界面给回来的 traceId 是外部输入；
 *      这里只按 `traceId` 去固定目录找 `<seq>.jpg|png`，不接受任意路径，再用 realpath 判一次；
 *   2. **不带原始输入**：审计里本来就只有长度 / 哈希（expectation.ts），这里再截一次
 *      intent / error，避免坏数据把整段原文带上界面。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ComputerUseTraceListResult,
  type ComputerUseTraceReadResult,
  type ComputerUseTraceStep,
  type ComputerUseTraceSummary,
} from "../../shared/computer-use-ops.ts";
import { realpathInside } from "../path-boundary.ts";
import {
  computerUseAuditFile,
  computerUseShotDir,
  listComputerUseTraces,
  readComputerUseTrace,
  type ComputerUseAuditRecord,
} from "./audit.ts";

const MAX_INTENT_CHARS = 300;

export interface TraceReplayDeps {
  /** 会话工作台根；读不到返回 null */
  workbenchPath: (sessionId: string) => string | null | undefined;
  /** 读一张截图的字节（默认 readFile；测试注入） */
  readShot?: (path: string) => Promise<Buffer>;
}

/** 清单：按最后一次动作倒序（最近的一轮在最上面） */
export async function listTraceSummaries(deps: TraceReplayDeps, sessionId: string): Promise<ComputerUseTraceListResult> {
  const root = deps.workbenchPath(sessionId);
  if (typeof root !== "string" || root === "") return { ok: false, code: "no-session" };
  const file = computerUseAuditFile(root);
  const ids = await listComputerUseTraces(file);
  if (ids.length === 0) return { ok: true, traces: [] };
  const summaries: ComputerUseTraceSummary[] = [];
  for (const traceId of ids) {
    const records = await readComputerUseTrace(file, traceId);
    if (records.length === 0) continue;
    summaries.push(summarize(traceId, records));
  }
  summaries.sort((left, right) => right.lastAt - left.lastAt);
  return { ok: true, traces: summaries };
}

function summarize(traceId: string, records: readonly ComputerUseAuditRecord[]): ComputerUseTraceSummary {
  let failures = 0;
  let shots = 0;
  let startedAt = Number.POSITIVE_INFINITY;
  let lastAt = 0;
  for (const record of records) {
    if (record.at < startedAt) startedAt = record.at;
    if (record.at > lastAt) lastAt = record.at;
    if (!record.ok) failures += 1;
    if (record.shot !== undefined) shots += 1;
  }
  return {
    traceId,
    steps: records.length,
    startedAt: Number.isFinite(startedAt) ? startedAt : 0,
    lastAt,
    failures,
    shots,
  };
}

/** 单条 trace 的步骤（含截图 data URL） */
export async function readTraceSteps(
  deps: TraceReplayDeps,
  sessionId: string,
  traceId: string,
): Promise<ComputerUseTraceReadResult> {
  if (typeof traceId !== "string" || traceId === "" || traceId.includes("..") || /[\\/]/.test(traceId)) {
    return { ok: false, code: "not-found" };
  }
  const root = deps.workbenchPath(sessionId);
  if (typeof root !== "string" || root === "") return { ok: false, code: "no-session" };
  const records = await readComputerUseTrace(computerUseAuditFile(root), traceId);
  if (records.length === 0) return { ok: false, code: "not-found" };
  const readShot = deps.readShot ?? readFile;
  const shotDir = computerUseShotDir(root, traceId);
  const steps: ComputerUseTraceStep[] = [];
  for (const record of records) {
    const step = baseStep(record);
    if (record.shot !== undefined) {
      step.shot = {
        width: record.shot.width,
        height: record.shot.height,
        nativeWidth: record.shot.nativeWidth,
        nativeHeight: record.shot.nativeHeight,
        ...(record.shot.mime === undefined ? {} : { mime: record.shot.mime }),
      };
      const loaded = await loadShot(readShot, shotDir, record, step);
      step.shotDataUrl = loaded.dataUrl;
      step.shotMissing = loaded.missing;
    }
    steps.push(step);
  }
  return { ok: true, traceId, steps };
}

function baseStep(record: ComputerUseAuditRecord): ComputerUseTraceStep {
  return {
    seq: record.seq,
    at: record.at,
    action: record.action,
    intent: truncate(record.intent ?? null),
    ok: record.ok === true,
    failureKind: typeof record.failureKind === "string" ? record.failureKind : null,
    nextRung: typeof record.nextRung === "string" ? record.nextRung : null,
    evidence:
      record.evidence !== undefined && typeof record.evidence.kind === "string"
        ? { kind: record.evidence.kind, detail: String(record.evidence.detail ?? "") }
        : null,
    error: truncate(record.error ?? null),
    durationMs: Number.isFinite(record.durationMs) ? record.durationMs : 0,
    shotDataUrl: null,
    shotMissing: false,
    shot: null,
  };
}

async function loadShot(
  readShot: (path: string) => Promise<Buffer>,
  shotDir: string,
  record: ComputerUseAuditRecord,
  step: ComputerUseTraceStep,
): Promise<{ dataUrl: string | null; missing: boolean }> {
  const mime = record.shot?.mime === "image/png" ? "image/png" : "image/jpeg";
  const extension = mime === "image/png" ? "png" : "jpg";
  // 只按固定目录 + seq 拼文件名：审计里的绝对路径不直接拿来读，外部输入无从注入
  const candidate = join(shotDir, `${record.seq}.${extension}`);
  const real = await realpathInside(candidate, [shotDir]);
  if (real === null) return { dataUrl: null, missing: true };
  try {
    const bytes = await readShot(real);
    return { dataUrl: `data:${mime};base64,${bytes.toString("base64")}`, missing: false };
  } catch {
    return { dataUrl: null, missing: true };
  }
}

function truncate(value: string | null): string | null {
  if (value === null || value === "") return null;
  return value.length > MAX_INTENT_CHARS ? `${value.slice(0, MAX_INTENT_CHARS)}…` : value;
}

/** 诊断包用的审计摘要（只计数，不带原文） */
export async function auditSummary(
  deps: TraceReplayDeps,
  sessionId: string,
): Promise<{ traces: number; steps: number; failures: number; actions: Record<string, number> }> {
  const listed = await listTraceSummaries(deps, sessionId);
  if (!listed.ok) return { traces: 0, steps: 0, failures: 0, actions: {} };
  let steps = 0;
  let failures = 0;
  for (const trace of listed.traces) {
    steps += trace.steps;
    failures += trace.failures;
  }
  const actions: Record<string, number> = {};
  const root = deps.workbenchPath(sessionId);
  if (typeof root === "string" && root !== "") {
    for (const trace of listed.traces) {
      const records = await readComputerUseTrace(computerUseAuditFile(root), trace.traceId);
      for (const record of records) actions[record.action] = (actions[record.action] ?? 0) + 1;
    }
  }
  return { traces: listed.traces.length, steps, failures, actions };
}
