/** 离开页面不停正在量的那一次：主进程那边有 30 秒的总闸，量完的结果留在主进程内存里，回来接着读得到 */
import { useEffect, useRef, useState } from "react";
import type { LineCheckArgs, LineCheckDone } from "@shared/remote-line";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { LineRuns, LineSlot, lineRunKey, type LineSlotState } from "./line-runs.ts";
import { lineStateOf, type LineState } from "./line-view.ts";

const runs = new LineRuns((args) => api.remoteSetup.lineCheck(args));

export interface LineCheck {
  state: LineState;
  done: LineCheckDone | null;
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
  const done = result === null || result.outcome === "invalid" || slotState.measuring ? null : result;
  return {
    state: slotState.measuring ? { kind: "measuring", previous: shown.kind === "done" ? shown.view : null } : shown,
    done,
    measure: () => slot.measure(argsRef.current),
  };
}
