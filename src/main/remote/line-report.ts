import type { CloudLineReport } from "../../shared/remote-setup.ts";
import { lineKey } from "./line-service.ts";

export type LineReportOutcome = "sent" | "unsupported" | "failed" | "no-name";

export const LINE_REPORT_INTERVAL_MS = 5 * 60_000;

export interface LineReporterDeps {
  send: (computerId: string, line: CloudLineReport) => Promise<LineReportOutcome>;
  now?: () => number;
  intervalMs?: number;
}

/**
 * 一台电脑至多每 intervalMs 报一次，正在用的线路换了才提前；正在报时来的、失败的都丢掉，不排队。
 * 那边的助手不认这条命令：这次运行里不再报
 */
export class LineReporter {
  private readonly deps: LineReporterDeps;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly last = new Map<string, { at: number; inUse: string }>();
  private readonly busy = new Set<string>();
  private readonly unsupported = new Set<string>();

  constructor(deps: LineReporterDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.intervalMs = deps.intervalMs ?? LINE_REPORT_INTERVAL_MS;
  }

  report(computerId: string, inUse: string, line: CloudLineReport): Promise<void> {
    if (this.unsupported.has(computerId) || this.busy.has(computerId)) return Promise.resolve();
    const key = lineKey(inUse) ?? inUse;
    const before = this.last.get(computerId);
    if (before !== undefined && before.inUse === key && this.now() - before.at < this.intervalMs) return Promise.resolve();
    this.last.set(computerId, { at: this.now(), inUse: key });
    this.busy.add(computerId);
    return this.deps
      .send(computerId, line)
      .then((outcome) => {
        if (outcome === "unsupported") this.unsupported.add(computerId);
      })
      .catch(() => undefined)
      .finally(() => this.busy.delete(computerId));
  }
}
