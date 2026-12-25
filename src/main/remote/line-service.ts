/**
 * 体检的调度：同一个地址正在量时再问拿到的是正在量的那一次；一台电脑的几条线路一条接一条量、排好序给；能停。
 * 结果只记在这个进程的内存里（界面重开时能读到上一次），不落盘、不发出去。
 */
import {
  canonicalHost,
  classifyLine,
  isLineCheckArgs,
  isLineCompareArgs,
  rankLines,
  type LineCheckArgs,
  type LineCheckDone,
  type LineCheckResult,
  type LineCompareArgs,
  type LineCompareResult,
  type LineLast,
} from "../../shared/remote-line.ts";
import { parseSshAddress, type CloudRoute } from "../../shared/remote-setup.ts";
import type { MeasureTarget } from "./line-check.ts";

export interface LineComputer {
  /** 本机记着、平时连的地址 */
  ssh: string;
  /** 本机记着的这台的线路（名册缓存里的那份）；没记过是 null */
  route: CloudRoute | null;
}

export interface LineServiceDeps {
  computer: (computerId: string) => Promise<LineComputer | null>;
  measure: (target: MeasureTarget, signal: AbortSignal) => Promise<LineCheckDone>;
}

/** 同一个地址的口径：账号原样、主机按 canonicalHost、不写端口算 22 */
export function lineKey(ssh: string): string | null {
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return null;
  return `${parsed.address.user ?? ""}@${canonicalHost(parsed.address.host)}:${String(parsed.address.port ?? 22)}`;
}

export function lineTarget(ssh: string, recordedRelay: boolean): MeasureTarget | null {
  const parsed = parseSshAddress(ssh);
  const kind = classifyLine(ssh, recordedRelay);
  if (!parsed.ok || kind === null) return null;
  return { ssh, host: parsed.address.host, kind };
}

/** 本机记着的地址在前；记下的线路换了个地址的再加一条。同一个地址只量一次 */
export function linesOfComputer(computer: LineComputer): MeasureTarget[] {
  const route = computer.route;
  const plainKey = lineKey(computer.ssh);
  const routeKey = route === null ? null : lineKey(route.address);
  const lines: MeasureTarget[] = [];
  const plain = lineTarget(computer.ssh, route !== null && route.kind === "relay" && routeKey === plainKey);
  if (plain !== null) lines.push(plain);
  if (route !== null && routeKey !== null && routeKey !== plainKey) {
    const other = lineTarget(route.address, route.kind === "relay");
    if (other !== null) lines.push(other);
  }
  return lines;
}

interface Running<T> {
  promise: Promise<T>;
  controller: AbortController;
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

  private run(target: MeasureTarget): Promise<LineCheckDone> {
    const key = lineKey(target.ssh) ?? target.ssh;
    const running = this.checks.get(key);
    if (running !== undefined) return running.promise;
    const controller = new AbortController();
    const entry: Running<LineCheckDone> = {
      controller,
      promise: this.deps.measure(target, controller.signal).then(
        (result) => {
          if (this.checks.get(key) === entry) this.checks.delete(key);
          this.lastChecks.set(key, result);
          return result;
        },
        (error: unknown) => {
          if (this.checks.get(key) === entry) this.checks.delete(key);
          throw error;
        },
      ),
    };
    this.checks.set(key, entry);
    return entry.promise;
  }

  async check(args: LineCheckArgs): Promise<LineCheckResult> {
    const target = await this.resolve(args);
    if ("invalid" in target) return { outcome: "invalid", detail: target.invalid };
    return this.run(target);
  }

  compare(args: LineCompareArgs): Promise<LineCompareResult> {
    const running = this.compares.get(args.computerId);
    if (running !== undefined) return running.promise;
    const controller = new AbortController();
    const entry: Running<LineCompareResult> = {
      controller,
      promise: this.compareLines(args.computerId, controller.signal).finally(() => {
        if (this.compares.get(args.computerId) === entry) this.compares.delete(args.computerId);
      }),
    };
    this.compares.set(args.computerId, entry);
    return entry.promise;
  }

  private async compareLines(computerId: string, signal: AbortSignal): Promise<LineCompareResult> {
    const computer = await this.deps.computer(computerId);
    if (computer === null) return { outcome: "invalid", detail: `no linked computer with id ${computerId}` };
    const lines = linesOfComputer(computer);
    if (lines.length === 0) return { outcome: "invalid", detail: `no valid address recorded for ${computerId}` };
    const results: LineCheckDone[] = [];
    for (const target of lines) {
      if (signal.aborted) {
        results.push({ ssh: target.ssh, kind: target.kind, measuredAt: Date.now(), outcome: "cancelled" });
        continue;
      }
      const key = lineKey(target.ssh) ?? target.ssh;
      const promise = this.run(target);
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

/** ipcMain.handle 的身子：入参一律当不可信，不合格当场抛（同别的 remote 通道） */
export function lineCheckHandlers(service: LineCheckService): {
  check: (raw: unknown) => Promise<LineCheckResult>;
  compare: (raw: unknown) => Promise<LineCompareResult>;
  cancel: (raw: unknown) => Promise<boolean>;
  last: (raw: unknown) => Promise<LineLast>;
} {
  const checkArgs = (raw: unknown): LineCheckArgs => {
    if (!isLineCheckArgs(raw)) throw new Error("invalid line-check args");
    return "computerId" in raw ? { computerId: raw.computerId } : { ssh: raw.ssh, ...(raw.relay === undefined ? {} : { relay: raw.relay }) };
  };
  return {
    check: async (raw) => service.check(checkArgs(raw)),
    compare: async (raw) => {
      if (!isLineCompareArgs(raw)) throw new Error("invalid line-compare args");
      return service.compare({ computerId: raw.computerId });
    },
    cancel: async (raw) => service.cancel(checkArgs(raw)),
    last: async (raw) => service.last(checkArgs(raw)),
  };
}
