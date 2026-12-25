import { LINE_ECHO_COUNT, lineWorks, rankLines, sameLine, type JoinLineTry, type LineBand, type LineCheckDone, type LineKind, type LineMeasured, type LineProgressBody } from "../../../../shared/remote-line.ts";
import type { Messages } from "../../messages-en.ts";
import { lineViewOf, type LineMessages } from "./line-view.ts";

type RowMessages = Messages["cloud"]["rows"];

export type MeasureEvent = Exclude<LineProgressBody, { type: "tried" }>;

export type JoinEvent = Extract<LineProgressBody, { type: "start" | "tried" | "end" }>;

export interface JoinRun {
  tries: { line: number; ssh: string; result: JoinLineTry | null }[];
  ended: boolean;
}

export const NO_JOIN: JoinRun = { tries: [], ended: false };

export function joinStep(run: JoinRun, event: JoinEvent): JoinRun {
  if (run.ended) return run;
  if (event.type === "end") return { ...run, ended: true };
  if (event.type === "start") {
    if (run.tries.some((each) => each.line === event.line)) return run;
    return { ...run, tries: [...run.tries, { line: event.line, ssh: event.ssh, result: null }] };
  }
  const at = run.tries.findIndex((each) => each.line === event.line);
  if (at < 0 || run.tries[at]?.result !== null) return run;
  return { ...run, tries: run.tries.map((each, index) => (index === at ? { ...each, result: event.result } : each)) };
}

export interface MeasureBlock {
  /** 跳过的线不来事件，线号不一定连着 */
  line: number;
  ssh: string;
  kind: LineKind;
  cells: (number | null | undefined)[];
  result: LineCheckDone | null;
}

export interface MeasureRun {
  blocks: MeasureBlock[];
  ended: boolean;
}

export const NO_MEASURE: MeasureRun = { blocks: [], ended: false };

function emptyCells(): undefined[] {
  return Array.from({ length: LINE_ECHO_COUNT }, () => undefined);
}

export function measureStep(run: MeasureRun, event: MeasureEvent): MeasureRun {
  if (run.ended) return run;
  if (event.type === "end") return { ...run, ended: true };
  if (event.type === "start") {
    const last = run.blocks.at(-1);
    if (last !== undefined && event.line <= last.line) return run;
    return { ...run, blocks: [...run.blocks, { line: event.line, ssh: event.ssh, kind: event.kind, cells: emptyCells(), result: null }] };
  }
  const at = run.blocks.findIndex((each) => each.line === event.line);
  const block = run.blocks[at];
  if (block === undefined || block.result !== null) return run;
  if (event.type === "echo" && !(event.n >= 1 && event.n <= LINE_ECHO_COUNT)) return run;
  const next: MeasureBlock =
    event.type === "echo"
      ? { ...block, cells: block.cells.map((cell, index) => (index === event.n - 1 ? event.ms : cell)) }
      : { ...block, result: event.result, cells: event.result.outcome === "measured" ? [...event.result.timesMs] : block.cells };
  return { ...run, blocks: run.blocks.map((each, index) => (index === at ? next : each)) };
}

export function eventsOfResults(results: readonly LineCheckDone[]): MeasureEvent[] {
  return [
    ...results.flatMap((result, line): MeasureEvent[] => [
      { type: "start", line, lines: results.length, ssh: result.ssh, kind: result.kind },
      { type: "done", line, result },
    ]),
    { type: "end", cancelled: results.some((result) => result.outcome === "cancelled") },
  ];
}

function kindWord(result: LineCheckDone, m: LineMessages): string {
  return lineKindWordOf(result.kind, result, m);
}

export function lineKindWordOf(kind: LineKind, result: LineCheckDone | null, m: LineMessages): string {
  if (kind !== "tailscale" || result === null || result.outcome !== "measured") return m.kind[kind];
  const path = result.tailscale?.path;
  return m.kind[path === "direct" ? "tailscale-direct" : path === "relayed" ? "tailscale-relayed" : "tailscale"];
}

function msWord(result: LineMeasured, m: LineMessages): string {
  return result.medianMs === null ? m.noneBack(LINE_ECHO_COUNT) : m.ms(Math.round(result.medianMs));
}

function lossWord(result: LineMeasured, m: LineMessages): string {
  return result.failed === 0 ? m.allThrough(LINE_ECHO_COUNT) : m.lost(result.failed);
}

export function adviceOf(results: readonly LineCheckDone[], chosen: string | null, rows: RowMessages, m: LineMessages): string | null {
  if (results.length === 0) return null;
  const working = rankLines(results).filter((line): line is LineMeasured & { rank: number } => line.outcome === "measured" && lineWorks(line));
  if (working.length === 0) return rows.advice.none;
  const best = working.find((line) => chosen !== null && line.ssh === chosen) ?? working[0];
  if (best === undefined) return rows.advice.none;
  const other = working.find((line) => line !== best);
  const view = lineViewOf(best, m);
  const remedy = view?.remedy ?? null;
  if (other === undefined || best.medianMs === null || other.medianMs === null || Math.round(other.medianMs - best.medianMs) < 1) {
    const one = rows.advice.one(kindWord(best, m), msWord(best, m), lossWord(best, m));
    return remedy === null ? one : rows.advice.withRemedy(one, remedy);
  }
  return rows.advice.best(kindWord(best, m), msWord(best, m), lossWord(best, m), kindWord(other, m), Math.round(other.medianMs - best.medianMs));
}

const BAND_ORDER: Record<LineBand, number> = { good: 0, ok: 1, slow: 2, unstable: 3 };

/** 同一档里差几毫秒不叫人换：换线的代价比这点快更大 */
export function panelAdviceOf(results: readonly LineCheckDone[], inUse: string | null, rows: RowMessages, m: LineMessages): string | null {
  if (results.length === 0) return null;
  const working = rankLines(results).filter((line): line is LineMeasured & { rank: number } => line.outcome === "measured" && lineWorks(line));
  const used = inUse === null ? undefined : results.find((result) => sameLine(result.ssh, inUse));
  if (used === undefined) return adviceOf(results, null, rows, m);
  if (used.outcome !== "measured" || !lineWorks(used)) {
    const best = working[0];
    if (best === undefined) return rows.advice.none;
    return rows.advice.broken(kindWord(used, m), kindWord(best, m), msWord(best, m), lossWord(best, m));
  }
  const better = working.find((line) => BAND_ORDER[line.verdict.band] < BAND_ORDER[used.verdict.band]);
  if (better === undefined) {
    const stay = rows.advice.stay(kindWord(used, m), msWord(used, m), lossWord(used, m));
    const remedy = lineViewOf(used, m)?.remedy ?? null;
    return remedy === null ? stay : rows.advice.withRemedy(stay, remedy);
  }
  return rows.advice.better(kindWord(better, m), msWord(better, m), lossWord(better, m), kindWord(used, m), msWord(used, m));
}

export type LineFact =
  | { kind: "measured"; result: LineMeasured }
  | { kind: "failed"; result: LineCheckDone }
  | { kind: "measuring"; n: number }
  | { kind: "waiting" }
  | { kind: "never" };

function factOfResult(result: LineCheckDone | null): LineFact {
  if (result === null || result.outcome === "cancelled") return { kind: "never" };
  return result.outcome === "measured" ? { kind: "measured", result } : { kind: "failed", result };
}

export function lineFactOf(address: string, last: LineCheckDone | null, run: MeasureRun | null): LineFact {
  const block = run?.blocks.find((each) => sameLine(each.ssh, address));
  if (block !== undefined && block.result === null && run !== null && !run.ended) return { kind: "measuring", n: block.cells.filter((cell) => cell !== undefined).length };
  if (block !== undefined && block.result !== null && block.result.outcome !== "cancelled") return factOfResult(block.result);
  if (run !== null && !run.ended) return { kind: "waiting" };
  return factOfResult(last);
}

export function lineFactText(fact: LineFact, m: LineMessages, words: Messages["cloud"]["lines"]): string {
  if (fact.kind === "measuring") return words.measuringOf(fact.n, LINE_ECHO_COUNT);
  if (fact.kind === "waiting") return words.waiting;
  if (fact.kind === "never") return m.never;
  if (fact.kind === "failed") return lineViewOf(fact.result, m)?.fact ?? m.failed.unknown;
  const { result } = fact;
  const ms = result.medianMs === null ? m.noneBack(LINE_ECHO_COUNT) : m.ms(Math.round(result.medianMs));
  return [ms, ...(result.failed === 0 ? [] : [m.lost(result.failed)]), m.tone[result.verdict.band]].join(m.separator);
}
