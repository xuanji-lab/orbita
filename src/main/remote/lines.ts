/**
 * 家地址（remote.json 的 ssh）照本机 ~/.ssh/known_hosts 核主机密钥；别的每条线路只认 line-pins.ts 里为这台记下的公钥。
 * 任何路径都不接受新的主机密钥。
 */
import { createHash } from "node:crypto";
import {
  LINES_MAX,
  bestLine,
  classifyLine,
  lineReportOf,
  rankLines,
  sameLine,
  type LineAddChoice,
  type LineChooseResult,
  type LineCheckDone,
  type LineEditFailure,
  type LineEditResult,
  type LineInvitationArgs,
  type LineInvitationResult,
  type LineSwitch,
  type LineSwitchBy,
  type LineSwitchedEvent,
  type LineView,
  type LinesView,
  type RankedLine,
} from "../../shared/remote-line.ts";
import type { CloudComputer, CloudLineReport, CloudRoute, CloudUnreachable } from "../../shared/remote-setup.ts";
import { mismatchDetail, type OfferedHostKey } from "./host-key.ts";
import { INTERCONNECT_OFF_DETAIL, sshAllowed } from "./interconnect-switch.ts";
import type { LineTestResult, MeasureTarget } from "./line-check.ts";
import { hostKeyFingerprint, hostKeyLine, type LinePins } from "./line-pins.ts";
import { guardedSink, LineCheckService, lineKey, lineTarget, type LineProgressSink } from "./line-service.ts";
import { emptyLineState, type LineState, type LineStore } from "./line-store.ts";

export interface LinesComputer {
  id: string;
  home: string;
  /** null = 还没读到过 */
  lines: CloudRoute[] | null;
  helper: LinesView["helper"];
}

/** 名册缓存里没有 lines（旧的缓存、那边的助手只认一条）时，第一条就是唯一的一条 */
export function linesComputerOf(computer: CloudComputer): LinesComputer {
  const roster = computer.roster;
  const first = roster?.route;
  const lines = roster?.lines ?? (first === undefined ? null : first === null ? [] : [first]);
  return { id: computer.id, home: computer.ssh, lines, helper: roster?.lines !== undefined ? "lines" : "unknown" };
}

export type LineEditOutcome = { ok: true; lines: CloudRoute[] } | { ok: false; failure: LineEditFailure; detail: string };

export interface LinesDeps {
  computers: () => Promise<LinesComputer[]>;
  checks: LineCheckService;
  test: (target: MeasureTarget) => Promise<LineTestResult>;
  /** 只经家地址（主机密钥照本机 known_hosts 核）读；读不到回空 */
  hostKeys: (computerId: string) => Promise<string[]>;
  /** 本机 known_hosts 为这个地址记着的每一把都在这几个指纹里（一把都没记着 = false） */
  homeMatches: (home: string, fingerprints: readonly string[]) => Promise<boolean>;
  /** 读出一个地址出示的主机密钥，不认证、不记 */
  offered: (target: string) => Promise<OfferedHostKey>;
  add: (computerId: string, choice: LineAddChoice) => Promise<LineEditOutcome>;
  remove: (computerId: string, address: string) => Promise<LineEditOutcome>;
  refresh: (computerId: string) => Promise<void>;
  store: LineStore;
  pins: LinePins;
  onSwitched: (event: LineSwitchedEvent) => void;
  /** 量完正在用的那条、换了线路之后调；不等它，它也不该抛 */
  onLineInUse?: (computerId: string, inUse: string, line: CloudLineReport) => void;
  now?: () => number;
  failoverCooldownMs?: number;
  /** 互联开着（默认看本进程的 ssh 总闸）：量完、读完回来时关了，这一轮什么都不记 */
  live?: () => boolean;
}

export const FAILOVER_COOLDOWN_MS = 60_000;

export const INVITATION_TTL_MS = 30 * 60_000;

/** 只有连不上才换；认证、主机密钥的问题换一条也一样，不换 */
const FAILOVER_REASONS: readonly CloudUnreachable[] = ["timeout", "refused", "not-found", "unknown"];

function guessLine(address: string): CloudRoute {
  return { kind: classifyLine(address, false) === "tailscale" ? "tailscale" : "direct", address };
}

function isDone(result: unknown): result is LineCheckDone {
  return typeof result === "object" && result !== null && Reflect.get(result, "outcome") !== "invalid";
}

export class LinesService {
  private readonly deps: LinesDeps;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  /** null = 还没从 remote-lines.json 排过：第一条 ssh 起来（开关已经开着）时才排，建出来不读盘 */
  private routes: Map<string, { target: string; options: readonly string[] }> | null = null;
  private readonly failovers = new Map<string, Promise<LineSwitch | null>>();
  private readonly lastFailover = new Map<string, number>();
  private readonly basis = new Map<string, RankedLine[]>();
  private readonly invitations = new Map<string, { at: number; lines: RankedLine[]; chosen: string | null }>();
  private readonly pinning = new Map<string, Promise<boolean>>();
  private readonly helpers = new Map<string, LinesView["helper"]>();

  constructor(deps: LinesDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.cooldownMs = deps.failoverCooldownMs ?? FAILOVER_COOLDOWN_MS;
  }

  /** ssh 执行器每次起进程前同步调 */
  route(target: string): { target: string; options: readonly string[] } {
    const routes = this.routes ?? this.rebuild(null);
    return routes.get(lineKey(target) ?? target) ?? { target, options: [] };
  }

  pinOptions(computerId: string): readonly string[] {
    return this.deps.pins.options(computerId);
  }

  /** 公钥文件以 remote-lines.json 为准重写：文件丢了、被改了都恢复 */
  async init(): Promise<void> {
    for (const [id, state] of this.deps.store.all()) {
      if (state.hostKeys.length === 0) continue;
      if (!this.live()) return;
      await this.deps.pins.write(id, state.hostKeys).catch(() => undefined);
    }
    await this.refreshRoutes();
  }

  async refreshRoutes(): Promise<void> {
    this.rebuild(await this.deps.computers());
  }

  private rebuild(computers: readonly LinesComputer[] | null): Map<string, { target: string; options: readonly string[] }> {
    const next = new Map<string, { target: string; options: readonly string[] }>();
    for (const [id, state] of this.deps.store.all()) {
      if (computers !== null && !computers.some((computer) => computer.id === id && computer.home === state.home)) continue;
      if (state.inUse === null || sameLine(state.inUse, state.home)) continue;
      const key = lineKey(state.home);
      if (key !== null) next.set(key, { target: state.inUse, options: this.deps.pins.options(id) });
    }
    this.routes = next;
    return next;
  }

  private live(): boolean {
    return (this.deps.live ?? sshAllowed)();
  }

  /** 换了线路、正在用哪条的通知都经这里：发的这一刻问开关，关着不发；它抛了也不拖累换线 */
  private signal(send: () => void): void {
    if (!this.live()) return;
    try {
      send();
    } catch {
      return;
    }
  }

  private async computer(computerId: string): Promise<LinesComputer | null> {
    return (await this.deps.computers()).find((computer) => computer.id === computerId) ?? null;
  }

  private stateOf(computer: LinesComputer): LineState {
    const state = this.deps.store.get(computer.id);
    return state !== null && state.home === computer.home ? state : emptyLineState(computer.home);
  }

  private viewOf(computer: LinesComputer): LinesView {
    const state = this.stateOf(computer);
    const inUse = state.inUse ?? computer.home;
    const entries = (computer.lines ?? []).map((line, index) => ({ line, first: index === 0, recorded: true }));
    for (const extra of [computer.home, inUse]) {
      if (!entries.some((entry) => sameLine(entry.line.address, extra))) entries.push({ line: guessLine(extra), first: false, recorded: false });
    }
    const pinned = state.hostKeys.length > 0;
    const lines: LineView[] = entries.map((entry) => {
      const refusal = state.refused.find((each) => sameLine(each.address, entry.line.address));
      const last = this.deps.checks.lastOf(entry.line.address);
      return {
        line: entry.line,
        first: entry.first,
        recorded: entry.recorded,
        inUse: sameLine(entry.line.address, inUse),
        hostKey: sameLine(entry.line.address, computer.home) ? "own" : pinned ? "pinned" : "unpinned",
        refused: refusal === undefined ? null : { at: refusal.at, detail: refusal.detail },
        last: isDone(last) ? last : null,
      };
    });
    return {
      computerId: computer.id,
      lines,
      inUse,
      previous: state.previous,
      lastSwitch: state.lastSwitch,
      basis: this.basis.get(computer.id) ?? null,
      helper: this.helpers.get(computer.id) ?? computer.helper,
    };
  }

  private targetOf(computer: LinesComputer, address: string): MeasureTarget | null {
    const relay = (computer.lines ?? []).some((line) => line.kind === "relay" && sameLine(line.address, address));
    if (sameLine(address, computer.home)) return lineTarget(address, relay);
    return lineTarget(address, relay, this.deps.pins.options(computer.id));
  }

  async list(computerId: string): Promise<LinesView | null> {
    const computer = await this.computer(computerId);
    return computer === null ? null : this.viewOf(computer);
  }

  async add(computerId: string, choice: LineAddChoice): Promise<LineEditResult> {
    return this.edit(computerId, () => this.deps.add(computerId, choice));
  }

  async remove(computerId: string, address: string): Promise<LineEditResult> {
    return this.edit(computerId, () => this.deps.remove(computerId, address));
  }

  private async edit(computerId: string, change: () => Promise<LineEditOutcome>): Promise<LineEditResult> {
    if ((await this.computer(computerId)) === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    const outcome = await change();
    if (!outcome.ok && outcome.failure === "unsupported") this.helpers.set(computerId, "route-only");
    if (!outcome.ok) return outcome;
    this.helpers.set(computerId, "lines");
    const computer = await this.computer(computerId);
    if (computer === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    void this.pinIfNeeded(computer);
    return { ok: true, view: this.viewOf({ ...computer, lines: outcome.lines, helper: "lines" }) };
  }

  async choose(computerId: string, address: string, by: LineSwitchBy = "person"): Promise<LineChooseResult> {
    const computer = await this.computer(computerId);
    if (computer === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    const entry = this.viewOf(computer).lines.find((line) => sameLine(line.line.address, address));
    if (entry === undefined) return { ok: false, failure: "no-line", detail: `${computerId} has no line at ${address}` };
    if (entry.inUse) {
      if (this.stateOf(computer).by !== by) {
        if (!this.live()) return { ok: false, failure: "unreachable", reason: "unknown", detail: INTERCONNECT_OFF_DETAIL };
        await this.deps.store.update(computerId, computer.home, (state) => ({ ...state, by }));
      }
      return { ok: true, view: this.viewOf(computer) };
    }
    if (!sameLine(entry.line.address, computer.home)) await this.ensurePins(computer);
    const target = this.targetOf(computer, entry.line.address);
    if (target === null) return { ok: false, failure: "no-line", detail: `not an ssh address: ${address}` };
    const tested = await this.deps.test(target);
    if (!tested.ok) {
      await this.noteRefusal(computer, entry.line.address, tested.reason, tested.detail);
      return { ok: false, failure: "unreachable", reason: tested.reason, detail: tested.detail };
    }
    if ((await this.switchTo(computer, entry.line.address, by, null)) === null) return { ok: false, failure: "unreachable", reason: "unknown", detail: INTERCONNECT_OFF_DETAIL };
    return { ok: true, view: this.viewOf(computer) };
  }

  async back(computerId: string): Promise<LineChooseResult> {
    const computer = await this.computer(computerId);
    if (computer === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    const previous = this.stateOf(computer).previous;
    if (previous === null) return { ok: false, failure: "no-previous", detail: "this computer has not switched lines" };
    return this.choose(computerId, previous, "back");
  }

  private async switchTo(computer: LinesComputer, to: string, by: LineSwitchBy, cause: LineSwitch["cause"]): Promise<LineSwitch | null> {
    if (!this.live()) return null;
    const before = this.stateOf(computer);
    const from = before.inUse ?? computer.home;
    const change: LineSwitch = { from, to, at: this.now(), by, cause };
    await this.deps.store.update(computer.id, computer.home, (state) => ({
      ...state,
      inUse: sameLine(to, computer.home) ? null : to,
      by,
      previous: from,
      lastSwitch: change,
      refused: state.refused.filter((each) => !sameLine(each.address, to)),
    }));
    if (by !== "best") this.basis.delete(computer.id);
    await this.refreshRoutes();
    const view = this.viewOf(computer);
    if (by === "best" || by === "failover") this.signal(() => this.deps.onSwitched({ computerId: computer.id, switch: change, view }));
    const entry = view.lines.find((line) => line.inUse);
    if (entry !== undefined) {
      const measured = entry.last === null ? null : lineReportOf(entry.last);
      this.tellInUse(computer.id, to, measured ?? { kind: entry.line.kind, medianMs: null, lost: null, at: change.at });
    }
    return change;
  }

  private tellInUse(computerId: string, inUse: string, line: CloudLineReport): void {
    this.signal(() => this.deps.onLineInUse?.(computerId, inUse, line));
  }

  private async noteRefusal(computer: LinesComputer, address: string, reason: CloudUnreachable, detail: string): Promise<void> {
    if (reason !== "host-key-changed" || sameLine(address, computer.home) || !this.live()) return;
    const at = this.now();
    await this.deps.store.update(computer.id, computer.home, (state) => ({
      ...state,
      refused: [...state.refused.filter((each) => !sameLine(each.address, address)), { address, at, detail: detail.slice(0, 300) }],
    }));
  }

  async observe(result: LineCheckDone): Promise<void> {
    const report = lineReportOf(result);
    if (report !== null) {
      for (const computer of await this.deps.computers()) {
        const inUse = this.stateOf(computer).inUse ?? computer.home;
        if (sameLine(inUse, result.ssh)) this.tellInUse(computer.id, inUse, report);
      }
    }
    if (result.outcome !== "unreachable" || result.reason !== "host-key-changed") return;
    for (const computer of await this.deps.computers()) {
      if ((computer.lines ?? []).some((line) => sameLine(line.address, result.ssh))) await this.noteRefusal(computer, result.ssh, result.reason, result.detail);
    }
  }

  failover(computerId: string, cause: { reason: CloudUnreachable; detail: string }): Promise<LineSwitch | null> {
    if (cause.reason === "host-key-changed") return this.followHome(computerId).then(() => null);
    if (!FAILOVER_REASONS.includes(cause.reason)) return Promise.resolve(null);
    const running = this.failovers.get(computerId);
    if (running !== undefined) return running;
    const last = this.lastFailover.get(computerId);
    if (last !== undefined && this.now() - last < this.cooldownMs) return Promise.resolve(null);
    this.lastFailover.set(computerId, this.now());
    const attempt = this.tryOthers(computerId, cause).finally(() => {
      this.failovers.delete(computerId);
      this.lastFailover.set(computerId, this.now());
    });
    this.failovers.set(computerId, attempt);
    return attempt;
  }

  private async tryOthers(computerId: string, cause: { reason: CloudUnreachable; detail: string }): Promise<LineSwitch | null> {
    const computer = await this.computer(computerId);
    if (computer === null) return null;
    await this.ensurePins(computer);
    const others = this.bestFirst(this.viewOf(computer).lines.filter((line) => !line.inUse));
    const attempts = await Promise.all(
      others.map(async (line) => {
        const target = this.targetOf(computer, line.line.address);
        const result: LineTestResult = target === null ? { ok: false, reason: "unknown", detail: "not an ssh address" } : await this.deps.test(target);
        return { line, result };
      }),
    );
    for (const { line, result } of attempts) {
      if (!result.ok) await this.noteRefusal(computer, line.line.address, result.reason, result.detail);
    }
    const working = attempts.find((attempt) => attempt.result.ok);
    if (working === undefined) return null;
    return this.switchTo(computer, working.line.line.address, "failover", { reason: cause.reason, detail: cause.detail.slice(0, 300) });
  }

  private bestFirst(lines: readonly LineView[]): LineView[] {
    const stand = lines.map((line): LineCheckDone => line.last ?? { ssh: line.line.address, kind: line.line.kind, measuredAt: 0, outcome: "cancelled" });
    const ranked = rankLines(stand);
    const rankOf = (line: LineView): number => ranked.find((each) => sameLine(each.ssh, line.line.address))?.rank ?? LINES_MAX + 1;
    const order = (line: LineView): number => (line.refused === null ? 0 : LINES_MAX + 1) + rankOf(line);
    return [...lines].sort((a, b) => order(a) - order(b));
  }

  /** sink 收到对比里每条线路的进度，不含收尾：收尾由调用方在换好线之后发 */
  async autoChoose(computerId: string, sink?: LineProgressSink): Promise<LineSwitch | null> {
    const computer = await this.computer(computerId);
    if (computer === null) return null;
    const state = this.stateOf(computer);
    if (state.by === "person" || state.by === "back") return null;
    const lines = sink === undefined ? undefined : (event: Parameters<LineProgressSink>[0]): void => {
      if (event.type !== "end") sink(event);
    };
    const compared = await this.deps.checks.compare({ computerId }, lines);
    if (compared.outcome !== "compared") return null;
    for (const line of compared.lines) await this.observe(line);
    this.basis.set(computerId, compared.lines);
    return this.adoptBest(computer, compared.lines);
  }

  private async adoptBest(computer: LinesComputer, ranked: RankedLine[]): Promise<LineSwitch | null> {
    const best = bestLine(ranked);
    const inUse = this.stateOf(computer).inUse ?? computer.home;
    if (best === null || sameLine(best.ssh, inUse)) return null;
    if (!sameLine(best.ssh, computer.home) && !(computer.lines ?? []).some((line) => sameLine(line.address, best.ssh))) return null;
    return this.switchTo(computer, best.ssh, "best", null);
  }

  /** sink：默认选最好那条时量线路的进度；换好线（或用了邀请时量的结果、或不用选）之后以 end 收尾 */
  async joined(computerId: string, sink?: LineProgressSink): Promise<LineSwitch | null> {
    const emit = guardedSink(sink);
    let cancelled = false;
    try {
      return await this.joinedChoose(computerId, emit, () => (cancelled = true));
    } finally {
      emit?.({ type: "end", cancelled });
    }
  }

  private async joinedChoose(computerId: string, sink: LineProgressSink | undefined, onCancelled: () => void): Promise<LineSwitch | null> {
    await this.deps.refresh(computerId).catch(() => undefined);
    const computer = await this.computer(computerId);
    if (computer === null || (computer.lines ?? []).length < 2) return null;
    await this.ensurePins(computer);
    const remembered = this.invitations.get(lineKey(computer.home) ?? computer.home);
    if (remembered !== undefined && this.now() - remembered.at < INVITATION_TTL_MS && remembered.chosen !== null) {
      this.invitations.delete(lineKey(computer.home) ?? computer.home);
      this.basis.set(computerId, remembered.lines);
      const chosen = remembered.chosen;
      if (sameLine(chosen, computer.home)) return null;
      const target = this.targetOf(computer, chosen);
      const tested = target === null ? null : await this.deps.test(target);
      if (tested !== null && tested.ok) return this.adoptBest(computer, remembered.lines);
    }
    const watched = sink === undefined ? undefined : (event: Parameters<LineProgressSink>[0]): void => {
      if (event.type === "done" && event.result.outcome === "cancelled") onCancelled();
      sink(event);
    };
    return this.autoChoose(computerId, watched);
  }

  onProbed(computerId: string, helperKnowsLines: boolean): void {
    this.helpers.set(computerId, helperKnowsLines ? "lines" : "route-only");
    void this.computer(computerId).then((computer) => (computer === null ? false : this.pinIfNeeded(computer)));
  }

  private pinIfNeeded(computer: LinesComputer): Promise<boolean> {
    if ((computer.lines ?? []).length < 2) return Promise.resolve(false);
    return this.ensurePins(computer);
  }

  private async followHome(computerId: string): Promise<void> {
    const computer = await this.computer(computerId);
    if (computer !== null && this.stateOf(computer).hostKeys.length > 0) await this.ensurePins(computer);
  }

  /**
   * 记下的公钥只从家地址读（deps.hostKeys），且本机 known_hosts 为家地址记的每一把都在其中。
   * 已记下的与 known_hosts 对不上（人在家地址上重新确认过新的主机密钥）时按同一条规矩重读、替换；别的线路上看到的钥从不改它
   */
  private ensurePins(computer: LinesComputer): Promise<boolean> {
    const running = this.pinning.get(computer.id);
    if (running !== undefined) return running;
    const attempt = (async (): Promise<boolean> => {
      const pinned = this.stateOf(computer).hostKeys;
      if (pinned.length > 0 && (await this.homeAgrees(computer.home, pinned))) return true;
      const keys = [...new Set((await this.deps.hostKeys(computer.id).catch((): string[] => [])).map(hostKeyLine).filter((key): key is string => key !== null))];
      if (keys.length === 0 || !(await this.homeAgrees(computer.home, keys))) return pinned.length > 0;
      if (!this.live()) return pinned.length > 0;
      await this.deps.pins.write(computer.id, keys);
      if (!this.live()) return pinned.length > 0;
      await this.deps.store.update(computer.id, computer.home, (current) => ({ ...current, hostKeys: keys, refused: pinned.length > 0 ? [] : current.refused }));
      return true;
    })().finally(() => this.pinning.delete(computer.id));
    this.pinning.set(computer.id, attempt);
    return attempt;
  }

  private homeAgrees(home: string, keys: readonly string[]): Promise<boolean> {
    return this.deps.homeMatches(home, keys.map(hostKeyFingerprint)).catch(() => false);
  }

  /**
   * 加这台时走的那条（joinedOver，不给是第一条）照本机 known_hosts 核；别的几条只在本机为它记着的钥都在邀请的指纹里、
   * 且那条出示的钥也在其中时才量。按邀请里的先后一条接一条量
   */
  async invitation(args: LineInvitationArgs, sink?: LineProgressSink): Promise<LineInvitationResult> {
    const emit = guardedSink(sink);
    let cancelled = false;
    try {
      const result = await this.measureInvitation(args, emit);
      cancelled = result.outcome === "compared" && result.lines.some((line) => line.outcome === "cancelled");
      return result;
    } finally {
      emit?.({ type: "end", cancelled });
    }
  }

  private async measureInvitation(args: LineInvitationArgs, sink: LineProgressSink | undefined): Promise<LineInvitationResult> {
    const joinedOver = args.joinedOver ?? args.lines[0]?.ssh;
    const homeKey = joinedOver === undefined ? null : lineKey(joinedOver);
    if (joinedOver === undefined || homeKey === null) return { outcome: "invalid", detail: "the invitation has no valid first line" };
    const alias = `invite-${createHash("sha256").update(homeKey).digest("hex").slice(0, 16)}`;
    const results: LineCheckDone[] = [];
    const seen = new Set<string>();
    let homeAgrees: boolean | null = null;
    const total = args.lines.length;
    for (const [index, line] of args.lines.entries()) {
      const key = lineKey(line.ssh);
      const target = lineTarget(line.ssh, line.kind === "relay");
      if (key === null || target === null || seen.has(key)) continue;
      seen.add(key);
      if (key === homeKey) {
        results.push(await this.deps.checks.measureReported(target, sink, index, total));
        continue;
      }
      homeAgrees ??= args.fingerprints.length > 0 && (await this.deps.homeMatches(joinedOver, args.fingerprints).catch(() => false));
      sink?.({ type: "start", line: index, lines: total, ssh: target.ssh, kind: target.kind });
      const result = await this.measureInvited(target, homeAgrees ? args.fingerprints : [], `${alias}-${String(index)}`, sink, index);
      sink?.({ type: "done", line: index, result });
      results.push(result);
    }
    const lines = rankLines(results);
    const chosen = bestLine(lines)?.ssh ?? null;
    this.invitations.set(homeKey, { at: this.now(), lines, chosen });
    return { outcome: "compared", lines, chosen };
  }

  private async measureInvited(target: MeasureTarget, fingerprints: readonly string[], alias: string, sink: LineProgressSink | undefined, line: number): Promise<LineCheckDone> {
    const base = { ssh: target.ssh, kind: target.kind, measuredAt: this.now() };
    if (fingerprints.length === 0) {
      return {
        ...base,
        outcome: "unreachable",
        reason: "host-key",
        detail: "this computer's host key is not recorded for the first line in the invitation (or the invitation lists none), so this line's host key cannot be checked",
      };
    }
    const offered = await this.deps.offered(target.ssh);
    if (!offered.ok) return { ...base, outcome: "unreachable", reason: offered.reason, detail: offered.detail };
    if (!fingerprints.includes(offered.fingerprint)) return { ...base, outcome: "unreachable", reason: "host-key-changed", detail: mismatchDetail(offered.fingerprint, fingerprints) };
    const onEcho = sink === undefined ? undefined : (echo: { n: number; ms: number | null }): void => sink({ type: "echo", line, n: echo.n, ms: echo.ms });
    if (!this.live()) return { ...base, outcome: "unreachable", reason: "unknown", detail: INTERCONNECT_OFF_DETAIL };
    return this.deps.pins.withTemporary(alias, offered.key, (options) => this.deps.checks.measure({ ...target, options }, onEcho));
  }

  async drop(computerId: string): Promise<void> {
    this.basis.delete(computerId);
    await this.deps.store.remove(computerId);
    await this.deps.pins.remove(computerId);
    await this.refreshRoutes();
  }
}
