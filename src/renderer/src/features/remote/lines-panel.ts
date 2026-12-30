/**
 * 「线路」点开之后：一块终端把每条线量一遍，下面一行一条线路，至多一句换过线的话。
 * 选哪条只影响这台设备；加减线路只有管理员，改的是互联电脑上记着的那几条，同事们都跟着变。
 */
import { LINES_MAX, sameLine, type LineCheckDone, type LineView, type LineEditFailure, type LineEditResult, type LineKind, type LinesView, type LineSwitchBy, type LineSwitchedEvent } from "../../../../shared/remote-line.ts";
import { parseSshAddress, type CloudRelayTestResult } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import type { CloudViewer } from "./cloud-view.ts";
import { looksTailscale } from "./route-guide.ts";

/** 点开时每条线都在这段时间里量过就不重量，直接摆上次的结果 */
export const LINE_COMPARE_FRESH_MS = 10 * 60_000;

/** 还没读到线路、一条都没有时不量；有一条没量过、或最早量的那条超过 fresh，就量 */
export function compareDue(view: LinesView | null, now: number, fresh = LINE_COMPARE_FRESH_MS): boolean {
  if (view === null) return false;
  return view.lines.some((line) => line.last === null || now - line.last.measuredAt >= fresh);
}

/** 点开「线路」时量不量：人点了「再量一次」就量，不管多新；否则有一条没量过、或量过的旧了才量 */
export function measureOnOpen(view: LinesView, now: number, asked: boolean): boolean {
  return asked || compareDue(view, now);
}

/** 「再量一次」：成员与管理员都有；在量（每条一起量，或行头那条单量）时点不了 */
export function remeasureEnabled(comparing: boolean, checking: boolean): boolean {
  return !comparing && !checking;
}

/** 终端量的先后：加这台时走的那条在前，其余按互联电脑上记着的先后（新加的在最后）；列表同一个先后 */
export function orderedLinesOf(view: LinesView, home: string): LineView[] {
  const first = view.lines.filter((line) => sameLine(line.line.address, home));
  return [...first, ...view.lines.filter((line) => !sameLine(line.line.address, home))];
}

/** 上次量的结果按终端的先后；有一条没量过就是 null（这时要量） */
export function lastResultsOf(view: LinesView, home: string): LineCheckDone[] | null {
  const results = orderedLinesOf(view, home).map((line) => line.last);
  return results.every((result): result is LineCheckDone => result !== null) ? results : null;
}

/** 线路变了（删了一条）之后终端画什么：剩下的每条都量过就照上次的结果重画，有一条没量过就量 */
export type Redraw = { measure: true } | { measure: false; results: LineCheckDone[] };

export function redrawOf(view: LinesView, home: string): Redraw {
  const results = lastResultsOf(view, home);
  return results === null ? { measure: true } : { measure: false, results };
}

/** 行尾那一样：正在用的写一句，换走的那条是「换回去」，其余「走这条」 */
export type LineAction = "in-use" | "back" | "choose";

export interface LineRow {
  address: string;
  kind: LineKind;
  /** 上次量的中位数；没量过、没量成是 null */
  medianMs: number | null;
  /** 上次没量成，或量了一次都没回来 */
  broken: boolean;
  inUse: boolean;
  action: LineAction;
  /** ⋯ 里的「删掉」：管理员；互联电脑上记着的、记着的不止这一条、不是加这台时走的那条、也不是这台设备正在用的那条 */
  remove: boolean;
}

export interface LineRows {
  rows: LineRow[];
  /** 有一行有 ⋯，每行都留出那一列，行尾的字与按钮对齐 */
  menuColumn: boolean;
  /** 列表末尾的两个按钮：管理员，那边的助手认得几条线路，还没到上限；「加中转站」还要这台此刻连得上 */
  add: { address: boolean; relay: boolean };
}

/** 换过线、换之前那条还记着、此刻没在用：那条能「换回去」 */
export function backTargetOf(view: LinesView): string | null {
  const change = view.lastSwitch;
  if (change === null || change.by === "back" || view.previous === null) return null;
  return sameLine(view.previous, change.from) ? view.previous : null;
}

export function lineRowsOf(view: LinesView, viewer: CloudViewer, home: string, reachable: boolean): LineRows {
  const editable = viewer === "manager" && view.helper !== "route-only";
  const recorded = view.lines.filter((line) => line.recorded).length;
  const back = backTargetOf(view);
  const rows = orderedLinesOf(view, home).map((line): LineRow => {
    const action: LineAction = line.inUse ? "in-use" : back !== null && sameLine(line.line.address, back) ? "back" : "choose";
    return {
      address: line.line.address,
      kind: line.line.kind,
      medianMs: line.last !== null && line.last.outcome === "measured" ? line.last.medianMs : null,
      broken: line.last !== null && (line.last.outcome !== "measured" || line.last.medianMs === null),
      inUse: line.inUse,
      action,
      remove: editable && recorded > 1 && line.recorded && !line.inUse && !sameLine(line.line.address, home),
    };
  });
  const addable = editable && recorded < LINES_MAX;
  return { rows, menuColumn: rows.some((row) => row.remove), add: { address: addable, relay: addable && reachable } };
}

/** 末尾两个加的按钮：正在加（地址框、中转站那几步）或正在问删不删时不画 */
export function addButtonsOf(add: LineRows["add"], adding: boolean, asking: boolean): LineRows["add"] {
  return adding || asking ? { address: false, relay: false } : add;
}

/** 「走这条」「换回去」：在量、在换、在删的时候按不下 */
export function lineActionBlocked(busy: string | null, measuring: boolean): boolean {
  return busy !== null || measuring;
}

/** 开着时本机换了线：只认这台的 */
export function switchedViewOf(event: LineSwitchedEvent, computerId: string): LinesView | null {
  return event.computerId === computerId ? event.view : null;
}

export interface SwitchWords {
  switched: Record<Exclude<LineSwitchBy, "back">, (from: string, to: string) => string>;
}

/** 换回去之后（by = back）不再说；名字是种类加地址。只是一句话，「换回去」在换走的那一行上 */
export function switchLineOf(view: LinesView, nameOf: (address: string) => string, words: SwitchWords): string | null {
  const change = view.lastSwitch;
  if (change === null || change.by === "back") return null;
  return words.switched[change.by](nameOf(change.from), nameOf(change.to));
}

/** 一条线路叫什么：种类与地址；不在列表里的只写地址 */
export function lineNameOf(view: LinesView, address: string, kindWord: (kind: LineKind) => string): string {
  const found = view.lines.find((line) => sameLine(line.line.address, address));
  return found === undefined ? address : `${kindWord(found.line.kind)} ${address}`;
}

/** 管理员填的一个地址：像 Tailscale 的（.ts.net、100.64/10）当 Tailscale，其余当直接连；不合格是 null */
export function addKindOf(address: string): "direct" | "tailscale" | null {
  const trimmed = address.trim();
  if (!parseSshAddress(trimmed).ok) return null;
  return looksTailscale(trimmed) ? "tailscale" : "direct";
}

export type RelayTrial =
  | { outcome: "match"; address: string }
  | { outcome: Exclude<CloudRelayTestResult["outcome"], "match">; detail: string }
  | { outcome: "line"; failure: LineEditFailure };

const RELAY_FAILURES = ["password-on", "mismatch", "refused", "timeout", "not-found", "no-fingerprints"] as const;

/** 加中转站那一下的结果，按以前试连中转站的几种说法说；其余的按加线路的说法。加上的是互联电脑上记着的最后一条 */
export function relayTrialOf(result: LineEditResult): RelayTrial {
  if (result.ok) {
    const added = result.view.lines.filter((line) => line.recorded).at(-1);
    return { outcome: "match", address: added?.line.address ?? "" };
  }
  const failure = result.failure;
  for (const known of RELAY_FAILURES) if (failure === known) return { outcome: known, detail: result.detail };
  return { outcome: "line", failure };
}

/** 加 / 删一条线路没成时的那一句；读主机钥匙那几种同以前试连中转站的说法 */
/** unreadable：remote.json 读不出来的那一句（configUnreadableLine），config-damaged 用它 */
export function lineEditText(failure: LineEditFailure, computer: string, r: Messages["cloud"]["route"], words: Messages["cloud"]["lines"], unreadable: string): string {
  if (failure === "config-damaged") return unreadable;
  if (failure === "too-many") return words.failed["too-many"](LINES_MAX);
  if (failure === "password-on") return r.tryBlocked;
  if (failure === "mismatch" || failure === "no-fingerprints") return r.result[failure](computer);
  if (failure === "refused" || failure === "timeout") return r.result[failure];
  return words.failed[failure];
}
