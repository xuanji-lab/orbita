/**
 * 体检结果到屏上那一行：一句事实、前面一个点（好 / 能用 / 慢；没量成是灰的），慢或不稳时多一句原因与办法。
 * 原因与办法只照 lineVerdict 给的 cause / suggestions 说，这里不另判。
 */
import { LINE_ECHO_COUNT, type LineCheckResult, type LineKind, type LineMeasured, type TailscalePath } from "../../../../shared/remote-line.ts";
import type { Messages } from "../../messages-en.ts";

export type LineMessages = Messages["cloud"]["line"];

export type LineTone = "good" | "ok" | "slow" | "failed";

export interface LineView {
  tone: LineTone;
  fact: string;
  remedy: string | null;
  /** 只有量成了的才有十次；丢了的是 null */
  times: (number | null)[] | null;
  /** 慢、不稳、没量成：句尾给「再量一次」 */
  worth: boolean;
  /** 地址不合格那种没有 */
  measuredAt: number | null;
}

/** never：这次运行里没量过（停下了的也算没量） */
export type LineState = { kind: "never" } | { kind: "measuring"; previous: LineView | null } | { kind: "done"; view: LineView };

type LineKindLabel = "direct" | "tailscale-direct" | "tailscale-relayed" | "tailscale" | "relay";

function lineKindLabel(kind: LineKind, tailscale: TailscalePath | null): LineKindLabel {
  if (kind !== "tailscale") return kind;
  if (tailscale?.path === "direct") return "tailscale-direct";
  if (tailscale?.path === "relayed") return "tailscale-relayed";
  return "tailscale";
}

function toneOf(result: LineMeasured): LineTone {
  const band = result.verdict.band;
  if (band === "good") return "good";
  if (band === "ok") return "ok";
  return "slow";
}

function remedyOf(result: LineMeasured, m: LineMessages): string | null {
  const { verdict } = result;
  if (verdict.band !== "slow" && verdict.band !== "unstable") return null;
  if (verdict.cause === "tailscale-relayed") return m.remedy.relayed;
  if (!verdict.suggestions.includes("use-relay")) return null;
  if (verdict.band === "slow") return m.remedy.slow;
  return verdict.severe ? m.remedy.severe : m.remedy.unstable;
}

function measuredFact(result: LineMeasured, m: LineMessages): string {
  const kind = m.kind[lineKindLabel(result.kind, result.tailscale)];
  if (result.medianMs === null) return [kind, m.noneBack(LINE_ECHO_COUNT)].join(m.separator);
  const loss = result.failed === 0 ? m.allThrough(LINE_ECHO_COUNT) : m.lost(result.failed);
  return [kind, m.ms(Math.round(result.medianMs)), loss].join(m.separator);
}

/** cancelled 回 null：停下了不算一个结果 */
export function lineViewOf(result: LineCheckResult, m: LineMessages): LineView | null {
  if (result.outcome === "cancelled") return null;
  if (result.outcome === "measured") {
    const tone = toneOf(result);
    return { tone, fact: measuredFact(result, m), remedy: remedyOf(result, m), times: [...result.timesMs], worth: tone === "slow", measuredAt: result.measuredAt };
  }
  const measuredAt = result.outcome === "invalid" ? null : result.measuredAt;
  const fact = result.outcome === "unreachable" ? m.failed[result.reason] : result.outcome === "no-echo" ? m.failed["no-echo"] : m.failed.unknown;
  return { tone: "failed", fact, remedy: null, times: null, worth: true, measuredAt };
}

export function lineStateOf(result: LineCheckResult | null, m: LineMessages): LineState {
  const view = result === null ? null : lineViewOf(result, m);
  return view === null ? { kind: "never" } : { kind: "done", view };
}

/** 「线路」那一行：点、一句结论、多久前量的；从没量过只有「还没量」，不画点 */
export interface LineRowShown {
  tone: LineTone | null;
  text: string;
}

export function lineRowOf(state: LineState, ago: string | null, m: LineMessages): LineRowShown {
  if (state.kind === "measuring") return { tone: state.previous?.tone ?? null, text: m.measuring };
  if (state.kind === "never") return { tone: null, text: m.never };
  const { view } = state;
  return { tone: view.tone, text: ago === null || view.measuredAt === null ? view.fact : [view.fact, ago].join(m.separator) };
}

/** 行头那一句：「线路」里正在重量时说在量；量了正在用的那条、比上次单量的新，就按它说 */
export function summaryStateOf(state: LineState, measured: LineCheckResult | null, comparing: boolean, m: LineMessages): LineState {
  const settled = settledStateOf(state, measured, m);
  if (!comparing || settled.kind === "measuring") return settled;
  return { kind: "measuring", previous: settled.kind === "done" ? settled.view : null };
}

function settledStateOf(state: LineState, measured: LineCheckResult | null, m: LineMessages): LineState {
  if (measured === null || measured.outcome === "invalid" || state.kind === "measuring") return state;
  const before = state.kind === "done" ? state.view.measuredAt : null;
  if (before !== null && before >= measured.measuredAt) return state;
  return lineStateOf(measured, m);
}
