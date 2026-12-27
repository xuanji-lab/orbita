/**
 * 往互联电脑上放执行器的进度，按互联电脑记（这次运行里）：换会话、重开输入框还看得到同一行。
 * 放好了就不再显示；失败的那一行由发话的结果说，这里只留到下一次开始。
 */
import { useSyncExternalStore } from "react";
import type { RunnerInstallFailure, RunnerInstallState, RunnerInstallUpdate, RunnerSupply } from "../../../../shared/remote-agent.ts";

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
export function showsInstallLine(state: RunnerInstallState | null): state is Extract<RunnerInstallState, { phase: "preparing" | "local" | "uploading" | "verifying" }> {
  return state !== null && (state.phase === "preparing" || state.phase === "local" || state.phase === "uploading" || state.phase === "verifying");
}

/** 从源码跑的实例里，本机没备好执行器的那一句要点名 bun run build:runner */
export const RUNNER_BUILD_COMMAND = "bun run build:runner";

export function devBuildFailure(install: RunnerInstallFailure, supply: RunnerSupply | null): install is "build" | "build-timeout" {
  return supply?.kind === "builds" && (install === "build" || install === "build-timeout");
}

let supplyAsked: Promise<RunnerSupply> | null = null;
let supplyKnown: RunnerSupply | null = null;
const supplyListeners = new Set<() => void>();

/** 应用的执行器从哪来，整个运行里不变：问一次 */
export function useRunnerSupply(ask: () => Promise<RunnerSupply>): RunnerSupply | null {
  return useSyncExternalStore(
    (listener) => {
      supplyListeners.add(listener);
      supplyAsked ??= ask().then(
        (supply) => {
          supplyKnown = supply;
          for (const each of supplyListeners) each();
          return supply;
        },
        (error: unknown) => {
          supplyAsked = null;
          throw error;
        },
      );
      supplyAsked.catch(() => undefined);
      return () => supplyListeners.delete(listener);
    },
    () => supplyKnown,
  );
}

/** 订上了就一直订着：离开设置页时还在传的那一次，回来时照样看得到它走到了哪一步 */
export function watchRunnerInstall(listener: () => void, subscribe: (listener: (update: RunnerInstallUpdate) => void) => () => void): () => void {
  attached ??= subscribe(applyRunnerInstall);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRunnerInstall(host: string, subscribe: (listener: (update: RunnerInstallUpdate) => void) => () => void): RunnerInstallState | null {
  return useSyncExternalStore(
    (listener) => watchRunnerInstall(listener, subscribe),
    () => runnerInstallOf(host),
  );
}
