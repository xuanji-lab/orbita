/**
 * 往互联电脑上放执行器的进度，按互联电脑记（这次运行里）：换会话、重开输入框还看得到同一行。
 * 放好了就不再显示；失败的那一行由发话的结果说，这里只留到下一次开始。
 */
import { useSyncExternalStore } from "react";
import type { RunnerInstallState, RunnerInstallUpdate } from "../../../../shared/remote-agent.ts";

const states = new Map<string, RunnerInstallState>();
const listeners = new Set<() => void>();
let attached: (() => void) | null = null;

export function applyRunnerInstall(update: RunnerInstallUpdate): void {
  states.set(update.host, update.state);
  for (const listener of listeners) listener();
}

export function runnerInstallOf(host: string): RunnerInstallState | null {
  return states.get(host) ?? null;
}

/** 输入框上方那一行该不该出：只有在放的时候 */
export function showsInstallLine(state: RunnerInstallState | null): state is Extract<RunnerInstallState, { phase: "preparing" | "uploading" | "verifying" }> {
  return state !== null && (state.phase === "preparing" || state.phase === "uploading" || state.phase === "verifying");
}

export function useRunnerInstall(host: string, subscribe: (listener: (update: RunnerInstallUpdate) => void) => () => void): RunnerInstallState | null {
  return useSyncExternalStore(
    (listener) => {
      if (attached === null) attached = subscribe(applyRunnerInstall);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && attached !== null) {
          attached();
          attached = null;
        }
      };
    },
    () => runnerInstallOf(host),
  );
}
