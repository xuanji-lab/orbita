/**
 * 量线路、试线路的一次 run：自己起 id，只收这一次的事件。invoke 失败也当这一次收尾了（调用方补一个 end）。
 */
import type { LineProgressBody } from "@shared/remote-line";
import { api } from "../../api";

let serial = 0;

export function newRunId(kind: string): string {
  serial += 1;
  return `${kind}-${Date.now().toString(36)}-${serial.toString(36)}`;
}

export function followRun(kind: string, onEvent: (event: LineProgressBody) => void): { run: string; stop: () => void } {
  const run = newRunId(kind);
  const stop = api.remoteSetup.onLineProgress((event) => {
    if (event.run === run) onEvent(event);
  });
  return { run, stop };
}
