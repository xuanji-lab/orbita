/**
 * renderer 这一侧的量线路：同一个目标还在量时再要拿到的是同一次；一处显示（LineSlot）正在量时再按不起第二次，
 * 换了目标或离开之后，迟到的结果不写回去。量本身在主进程里，有 30 秒的总闸。
 */
import type { LineCheckArgs, LineCheckResult } from "../../../../shared/remote-line.ts";

export function lineRunKey(args: LineCheckArgs): string {
  return "computerId" in args ? `id:${args.computerId}` : `ssh:${args.ssh}`;
}

export class LineRuns {
  private readonly check: (args: LineCheckArgs) => Promise<LineCheckResult>;
  private readonly runs = new Map<string, Promise<LineCheckResult>>();

  constructor(check: (args: LineCheckArgs) => Promise<LineCheckResult>) {
    this.check = check;
  }

  running(args: LineCheckArgs): Promise<LineCheckResult> | undefined {
    return this.runs.get(lineRunKey(args));
  }

  start(args: LineCheckArgs): Promise<LineCheckResult> {
    const key = lineRunKey(args);
    const found = this.runs.get(key);
    if (found !== undefined) return found;
    const promise = this.check(args);
    this.runs.set(key, promise);
    const clear = (): void => {
      if (this.runs.get(key) === promise) this.runs.delete(key);
    };
    promise.then(clear, clear);
    return promise;
  }
}

export interface LineSlotState {
  result: LineCheckResult | null;
  measuring: boolean;
}

/** 一处显示的状态：reset 之后（换了目标、离开了）上一回的结果不再写回来 */
export class LineSlot {
  private readonly runs: LineRuns;
  private readonly onChange: (state: LineSlotState) => void;
  private generation = 0;
  private busy = false;
  private result: LineCheckResult | null = null;

  constructor(runs: LineRuns, onChange: (state: LineSlotState) => void) {
    this.runs = runs;
    this.onChange = onChange;
  }

  get measuring(): boolean {
    return this.busy;
  }

  reset(): void {
    this.generation += 1;
    this.busy = false;
    this.result = null;
    this.onChange({ result: null, measuring: false });
  }

  /** 上一次的结果（卡上先读的那一份）；正在量时不盖掉 */
  recall(last: Promise<LineCheckResult | null>): void {
    const mine = this.generation;
    last.then(
      (result) => {
        if (this.generation !== mine || this.busy) return;
        this.result = result;
        this.onChange({ result, measuring: false });
      },
      () => undefined,
    );
  }

  follow(promise: Promise<LineCheckResult>): void {
    this.generation += 1;
    const mine = this.generation;
    this.busy = true;
    this.onChange({ result: this.result, measuring: true });
    promise
      .then(
        (next) => next,
        (cause: unknown): LineCheckResult => ({ outcome: "invalid", detail: cause instanceof Error ? cause.message : String(cause) }),
      )
      .then((next) => {
        if (this.generation !== mine) return;
        this.busy = false;
        this.result = next;
        this.onChange({ result: next, measuring: false });
      });
  }

  /** false = 正在量，这一下没起新的 */
  measure(args: LineCheckArgs): boolean {
    if (this.busy) return false;
    this.follow(this.runs.start(args));
    return true;
  }
}

/** 添加时那一次自己量：每个地址一次；目标没了就从头算 */
export function autoLineStart(started: string | null, ssh: string | null, due: boolean): { start: boolean; started: string | null } {
  if (ssh === null) return { start: false, started: null };
  if (!due || started === ssh) return { start: false, started };
  return { start: true, started: ssh };
}
