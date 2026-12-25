/**
 * 「线路」那一行收起时的那一句：读这次运行里上一次量的结果（点开之后的量在 LinesPanel 里）。
 * 离开页面不停正在量的那一次：主进程那边有 30 秒的总闸，量完的结果留在主进程内存里，回来接着读得到。
 */
import { useEffect, useRef, useState } from "react";
import type { LineCheckArgs } from "@shared/remote-line";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { LineRuns, LineSlot, lineRunKey, type LineSlotState } from "./line-runs.ts";
import { lineStateOf, type LineState } from "./line-view.ts";
import { adviceOf, eventsOfResults, measureStep, NO_MEASURE, type MeasureEvent, type MeasureRun } from "./terminal.ts";

const runs = new LineRuns((args) => api.remoteSetup.lineCheck(args));

export interface LineCheck {
  state: LineState;
  /** 终端里打的：正在量时只有 start，量完是整条 */
  run: MeasureRun | null;
  advice: string | null;
  measure: () => void;
}

export function useLineCheck(args: LineCheckArgs): LineCheck {
  const t = useT();
  const [slotState, setSlotState] = useState<LineSlotState>({ result: null, measuring: false });
  const slotRef = useRef<LineSlot | null>(null);
  slotRef.current ??= new LineSlot(runs, setSlotState);
  const slot = slotRef.current;
  const argsRef = useRef(args);
  argsRef.current = args;
  const key = lineRunKey(args);
  useEffect(() => {
    slot.reset();
    const current = argsRef.current;
    const inflight = runs.running(current);
    if (inflight !== undefined) slot.follow(inflight);
    else slot.recall(api.remoteSetup.lineCheckLast(current).then((last) => last.check));
    return () => slot.reset();
  }, [key, slot]);
  const shown = lineStateOf(slotState.result, t.cloud.line);
  const result = slotState.result;
  const done = result === null || result.outcome === "invalid" ? null : result;
  let run: MeasureRun | null = null;
  if (slotState.measuring) {
    const ssh = "ssh" in args ? args.ssh : (done?.ssh ?? null);
    const start: MeasureEvent[] = ssh === null ? [] : [{ type: "start", line: 0, lines: 1, ssh, kind: done?.kind ?? "direct" }];
    run = start.reduce(measureStep, NO_MEASURE);
  } else if (done !== null) run = eventsOfResults([done]).reduce(measureStep, NO_MEASURE);
  return {
    state: slotState.measuring ? { kind: "measuring", previous: shown.kind === "done" ? shown.view : null } : shown,
    run,
    advice: done === null || slotState.measuring ? null : adviceOf([done], null, t.cloud.rows, t.cloud.line),
    measure: () => slot.measure(argsRef.current),
  };
}
