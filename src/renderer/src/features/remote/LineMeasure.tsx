/**
 * 「线路」那一行：先读这次运行里上一次量的结果写成一句；点开就重量正在用的那条，在终端里打出来。
 * 离开页面不停正在量的那一次：主进程那边有 30 秒的总闸，量完的结果留在主进程内存里，回来接着读得到。
 */
import { useEffect, useRef, useState } from "react";
import type { LineCheckArgs } from "@shared/remote-line";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { LineRuns, LineSlot, lineRunKey, type LineSlotState } from "./line-runs.ts";
import { lineStateOf, type LineState } from "./line-view.ts";
import { adviceOf, eventsOfResults, measureStep, measureTerminal, NO_MEASURE, type MeasureEvent, type MeasureRun } from "./terminal.ts";
import { Terminal } from "./Terminal.tsx";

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

/** 点开「线路」就重量一遍；量的时候光标在，量完打出十个数与建议 */
export function LineTerminal(props: { check: LineCheck; ssh: string }) {
  const m = useT().cloud.line;
  const { check } = props;
  const measured = useRef(false);
  useEffect(() => {
    if (measured.current) return;
    measured.current = true;
    check.measure();
  }, [check]);
  const run = check.run !== null && check.run.blocks.length > 0 ? check.run : measureStep(NO_MEASURE, { type: "start", line: 0, lines: 1, ssh: props.ssh, kind: "direct" });
  return <Terminal lines={measureTerminal(run, check.advice, m)} working={check.state.kind === "measuring"} />;
}
