/**
 * 体检的调度：同一个地址正在量时再问拿到的是正在量的那一次；一台电脑的几条线路一条接一条量、排好序给；能停。
 * 结果只记在这个进程的内存里（界面重开时能读到上一次），不落盘、不发出去。
 */
import {
  classifyLine,
  lineAddressKey,
  isLineCheckArgs,
  isLineCompareArgs,
  rankLines,
  type LineCheckArgs,
  type LineCheckDone,
  type LineCheckResult,
  type LineCompareArgs,
  type LineCompareResult,
  type LineLast,
  type LineProgressBody,
  type LineProgressEvent,
} from "../../shared/remote-line.ts";
import { parseSshAddress, type CloudRoute } from "../../shared/remote-setup.ts";
import type { LineEcho, MeasureTarget } from "./line-check.ts";

export interface LineComputer {
  ssh: string;
  /** null = 没记过 */
  route: CloudRoute | null;
  /** 不在 = 没读到过，或那边的助手只认一条 */
  lines?: readonly CloudRoute[];
  pinned?: () => readonly string[];
}

export interface LineServiceDeps {
  computer: (computerId: string) => Promise<LineComputer | null>;
  measure: (target: MeasureTarget, signal: AbortSignal, onEcho: (echo: LineEcho) => void) => Promise<LineCheckDone>;
}

/** 收进度的一方；抛了也不影响量 */
export type LineProgressSink = (event: LineProgressBody) => void;

function safely(sink: LineProgressSink | undefined, event: LineProgressBody): void {
  try {
    sink?.(event);
  } catch {
    return;
  }
}

export function guardedSink(sink: LineProgressSink | undefined): LineProgressSink | undefined {
  return sink === undefined ? undefined : (event) => safely(sink, event);
}

/**
 * 一次正在进行的量 / 比：已经发生的事件都记着，后来的人先补齐再接着收，所以合并进同一次的两个调用方各收一整份；
 * 结束之后不再记
 */
class Progress {
  private readonly log: LineProgressBody[] = [];
  private readonly sinks = new Set<LineProgressSink>();
  private closed = false;

  join(sink: LineProgressSink | undefined): void {
    if (sink === undefined || this.closed) return;
    for (const event of this.log) safely(sink, event);
    this.sinks.add(sink);
  }

  emit(event: LineProgressBody): void {
    if (this.closed) return;
    this.log.push(event);
    for (const sink of this.sinks) safely(sink, event);
  }

  close(): void {
    this.closed = true;
    this.sinks.clear();
  }
}

export const lineKey = lineAddressKey;

export function lineTarget(ssh: string, recordedRelay: boolean, options?: readonly string[]): MeasureTarget | null {
  const parsed = parseSshAddress(ssh);
  const kind = classifyLine(ssh, recordedRelay);
  if (!parsed.ok || kind === null) return null;
  return { ssh, host: parsed.address.host, kind, ...(options === undefined ? {} : { options }) };
}

/** 家地址之外的都带核这台公钥的选项：从不按地址各认各的主机密钥 */
export function linesOfComputer(computer: LineComputer): MeasureTarget[] {
  const recorded = computer.lines ?? (computer.route === null ? [] : [computer.route]);
  const plainKey = lineKey(computer.ssh);
  const sameAsPlain = recorded.find((line) => lineKey(line.address) === plainKey);
  const lines: MeasureTarget[] = [];
  const plain = lineTarget(computer.ssh, sameAsPlain?.kind === "relay");
  if (plain !== null) lines.push(plain);
  const seen = new Set<string | null>([plainKey]);
  for (const line of recorded) {
    const key = lineKey(line.address);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    const other = lineTarget(line.address, line.kind === "relay", computer.pinned?.());
    if (other !== null) lines.push(other);
  }
  return lines;
}

interface Running<T> {
  promise: Promise<T>;
  controller: AbortController;
  progress: Progress;
}

/** 只转来回：开始、结束由发起的那一层说（它知道这一条在第几条） */
function echoesTo(sink: LineProgressSink | undefined, line: number): ((echo: LineEcho) => void) | undefined {
  return sink === undefined ? undefined : (echo) => safely(sink, { type: "echo", line, n: echo.n, ms: echo.ms });
}

export class LineCheckService {
  private readonly deps: LineServiceDeps;
  private readonly checks = new Map<string, Running<LineCheckDone>>();
  private readonly compares = new Map<string, Running<LineCompareResult>>();
  private readonly lastChecks = new Map<string, LineCheckResult>();
  private readonly lastCompares = new Map<string, LineCompareResult>();

  constructor(deps: LineServiceDeps) {
    this.deps = deps;
  }

  private async resolve(args: LineCheckArgs): Promise<MeasureTarget | { invalid: string }> {
    if ("ssh" in args) return lineTarget(args.ssh, args.relay === true) ?? { invalid: `not an ssh address: ${args.ssh}` };
    const computer = await this.deps.computer(args.computerId);
    if (computer === null) return { invalid: `no linked computer with id ${args.computerId}` };
    return linesOfComputer(computer)[0] ?? { invalid: `the address of ${args.computerId} is not valid` };
  }

  lastOf(ssh: string): LineCheckResult | null {
    return this.lastChecks.get(lineKey(ssh) ?? ssh) ?? null;
  }

  lastCompareOf(computerId: string): LineCompareResult | null {
    return this.lastCompares.get(computerId) ?? null;
  }

  /**
   * 同一个地址正在量时拿到的是正在量的那一次；onEcho 先补上已经回来的几次。
   * 开始与结束的事件由调用方发（它知道这一条在第几条）
   */
  measure(target: MeasureTarget, onEcho?: (echo: LineEcho) => void): Promise<LineCheckDone> {
    return this.run(target, onEcho);
  }

  /** line = 它在调用方那几条里的位置 */
  async measureReported(target: MeasureTarget, sink: LineProgressSink | undefined, line: number, lines: number): Promise<LineCheckDone> {
    safely(sink, { type: "start", line, lines, ssh: target.ssh, kind: target.kind });
    const result = await this.run(target, echoesTo(sink, line));
    safely(sink, { type: "done", line, result });
    return result;
  }

  private run(target: MeasureTarget, onEcho?: (echo: LineEcho) => void): Promise<LineCheckDone> {
    const key = lineKey(target.ssh) ?? target.ssh;
    const listen = onEcho === undefined ? undefined : (event: LineProgressBody): void => {
      if (event.type === "echo") onEcho({ n: event.n, ms: event.ms });
    };
    const running = this.checks.get(key);
    if (running !== undefined) {
      running.progress.join(listen);
      return running.promise;
    }
    const controller = new AbortController();
    const progress = new Progress();
    progress.join(listen);
    const entry: Running<LineCheckDone> = {
      controller,
      progress,
      promise: this.deps.measure(target, controller.signal, (echo) => progress.emit({ type: "echo", line: 0, n: echo.n, ms: echo.ms })).then(
        (result) => {
          if (this.checks.get(key) === entry) this.checks.delete(key);
          progress.close();
          this.lastChecks.set(key, result);
          return result;
        },
        (error: unknown) => {
          if (this.checks.get(key) === entry) this.checks.delete(key);
          progress.close();
          throw error;
        },
      ),
    };
    this.checks.set(key, entry);
    return entry.promise;
  }

  async check(args: LineCheckArgs, sink?: LineProgressSink): Promise<LineCheckResult> {
    let cancelled = false;
    try {
      const target = await this.resolve(args);
      if ("invalid" in target) return { outcome: "invalid", detail: target.invalid };
      const result = await this.measureReported(target, sink, 0, 1);
      cancelled = result.outcome === "cancelled";
      return result;
    } finally {
      safely(sink, { type: "end", cancelled });
    }
  }

  compare(args: LineCompareArgs, sink?: LineProgressSink): Promise<LineCompareResult> {
    const running = this.compares.get(args.computerId);
    if (running !== undefined) {
      running.progress.join(sink);
      return running.promise;
    }
    const controller = new AbortController();
    const progress = new Progress();
    progress.join(sink);
    const { signal } = controller;
    const entry: Running<LineCompareResult> = {
      controller,
      progress,
      promise: this.compareLines(args.computerId, signal, (event) => progress.emit(event))
        .then(
          (result) => {
            progress.emit({ type: "end", cancelled: result.outcome === "compared" && signal.aborted });
            return result;
          },
          (error: unknown) => {
            progress.emit({ type: "end", cancelled: signal.aborted });
            throw error;
          },
        )
        .finally(() => {
          if (this.compares.get(args.computerId) === entry) this.compares.delete(args.computerId);
          progress.close();
        }),
    };
    this.compares.set(args.computerId, entry);
    return entry.promise;
  }

  private async compareLines(computerId: string, signal: AbortSignal, emit: LineProgressSink): Promise<LineCompareResult> {
    const computer = await this.deps.computer(computerId);
    if (computer === null) {
      return { outcome: "invalid", detail: `no linked computer with id ${computerId}` };
    }
    const lines = linesOfComputer(computer);
    if (lines.length === 0) {
      return { outcome: "invalid", detail: `no valid address recorded for ${computerId}` };
    }
    const results: LineCheckDone[] = [];
    for (const [index, target] of lines.entries()) {
      if (signal.aborted) {
        const result: LineCheckDone = { ssh: target.ssh, kind: target.kind, measuredAt: Date.now(), outcome: "cancelled" };
        emit({ type: "start", line: index, lines: lines.length, ssh: target.ssh, kind: target.kind });
        emit({ type: "done", line: index, result });
        results.push(result);
        continue;
      }
      const key = lineKey(target.ssh) ?? target.ssh;
      const promise = this.measureReported(target, emit, index, lines.length);
      const stop = (): void => this.checks.get(key)?.controller.abort();
      signal.addEventListener("abort", stop, { once: true });
      try {
        results.push(await promise);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    }
    const result: LineCompareResult = { outcome: "compared", computerId, lines: rankLines(results) };
    this.lastCompares.set(computerId, result);
    return result;
  }

  /** 按 id：这台的对比与它平时那个地址上的体检一起停 */
  async cancel(args: LineCheckArgs): Promise<boolean> {
    let stopped = false;
    if ("computerId" in args) {
      const compare = this.compares.get(args.computerId);
      if (compare !== undefined && !compare.controller.signal.aborted) {
        compare.controller.abort();
        stopped = true;
      }
    }
    const target = await this.resolve(args);
    if (!("invalid" in target)) {
      const check = this.checks.get(lineKey(target.ssh) ?? target.ssh);
      if (check !== undefined && !check.controller.signal.aborted) {
        check.controller.abort();
        stopped = true;
      }
    }
    return stopped;
  }

  async last(args: LineCheckArgs): Promise<LineLast> {
    const compare = "computerId" in args ? (this.lastCompares.get(args.computerId) ?? null) : null;
    const target = await this.resolve(args);
    const check = "invalid" in target ? null : (this.lastChecks.get(lineKey(target.ssh) ?? target.ssh) ?? null);
    return { check, compare };
  }
}

/** 没给 run 的调用不发事件；给了的每个事件都带上它 */
export function progressSinkOf(run: string | undefined, send: ((event: LineProgressEvent) => void) | undefined): LineProgressSink | undefined {
  if (run === undefined || send === undefined) return undefined;
  return (event) => send({ ...event, run });
}

/** ipcMain.handle 的身子：入参一律当不可信，不合格当场抛（同别的 remote 通道）。send 只发给发起的那个窗口 */
export function lineCheckHandlers(service: LineCheckService): {
  check: (raw: unknown, send?: (event: LineProgressEvent) => void) => Promise<LineCheckResult>;
  compare: (raw: unknown, send?: (event: LineProgressEvent) => void) => Promise<LineCompareResult>;
  cancel: (raw: unknown) => Promise<boolean>;
  last: (raw: unknown) => Promise<LineLast>;
} {
  const validated = (raw: unknown): LineCheckArgs => {
    if (!isLineCheckArgs(raw)) throw new Error("invalid line-check args");
    return raw;
  };
  const checkArgs = (raw: unknown): LineCheckArgs => {
    const args = validated(raw);
    return "computerId" in args ? { computerId: args.computerId } : { ssh: args.ssh, ...(args.relay === undefined ? {} : { relay: args.relay }) };
  };
  return {
    check: async (raw, send) => service.check(checkArgs(raw), progressSinkOf(validated(raw).run, send)),
    compare: async (raw, send) => {
      if (!isLineCompareArgs(raw)) throw new Error("invalid line-compare args");
      return service.compare({ computerId: raw.computerId }, progressSinkOf(raw.run, send));
    },
    cancel: async (raw) => service.cancel(checkArgs(raw)),
    last: async (raw) => service.last(checkArgs(raw)),
  };
}
