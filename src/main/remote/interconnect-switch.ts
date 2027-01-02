/**
 * 互联此刻做不做事：总开关（设置 › 功能 的互联卡，能力页上的「互联」那一行是同一个键）开着，且配了要它做事的东西，缺一不可。
 * 侧栏轮询、团队同步、共享上传、交接看守、开轮的互联工具都经 interconnectActive；连互联电脑的 ssh 经 gateExecutor / gateStreamer，
 * 本进程里别的起 ssh 的路经 gateAllSsh，开关关着时一条都不发出去。配置、团队、名字、共享关联都留在盘上，开回来照旧。
 */
import { basename } from "node:path";
import type { SshExecutor, SshStreamer } from "./ssh-exec.ts";

export interface InterconnectSwitch {
  on(): boolean;
  /** 只在值变了时叫 */
  onChange(listener: (on: boolean) => void): () => void;
}

export interface InterconnectSwitchControl extends InterconnectSwitch {
  set(on: boolean): void;
}

export function interconnectActive(switchedOn: boolean, configured: boolean): boolean {
  return switchedOn && configured;
}

export function createInterconnectSwitch(initial: boolean): InterconnectSwitchControl {
  let value = initial;
  const listeners = new Set<(on: boolean) => void>();
  return {
    on: () => value,
    set: (next) => {
      if (next === value) return;
      value = next;
      for (const listener of [...listeners]) {
        try {
          listener(next);
        } catch (error) {
          console.warn(`[remote] 互联开关的监听出错：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** 开着就现在做；关着就等第一次打开时做一次 */
export function onceOn(gate: InterconnectSwitch, run: () => void): void {
  if (gate.on()) {
    run();
    return;
  }
  const unwatch = gate.onChange((on) => {
    if (!on) return;
    unwatch();
    run();
  });
}

export const ALWAYS_ON: InterconnectSwitch = { on: () => true, onChange: () => () => undefined };

export const INTERCONNECT_OFF_DETAIL = "Interconnect is turned off (Settings › Features)";

let processGate: InterconnectSwitch = ALWAYS_ON;

/**
 * 本进程里每一个起 ssh 的地方（local-run.ts 的两个 runner、ssh-exec.ts 的执行器与长连接）起进程前都问它：
 * 注入的执行器之外的路（主机密钥、邀请码、线路体检、ssh -G）和关之前就在飞、关之后才走到下一步的那些，一样挡住。
 */
export function gateAllSsh(gate: InterconnectSwitch): void {
  processGate = gate;
}

export function sshAllowed(): boolean {
  return processGate.on();
}

export function isSshProgram(file: string): boolean {
  return /^ssh(\.exe)?$/i.test(basename(file));
}

export function gateExecutor(gate: InterconnectSwitch, exec: SshExecutor): SshExecutor {
  return (request) =>
    gate.on() ? exec(request) : Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: INTERCONNECT_OFF_DETAIL });
}

export function gateStreamer(gate: InterconnectSwitch, streamer: SshStreamer): SshStreamer {
  return (request) => {
    if (gate.on()) return streamer(request);
    queueMicrotask(() => request.onExit({ code: null, signal: null, stderr: "", spawnError: INTERCONNECT_OFF_DETAIL, killed: false }));
    return { kill: () => undefined };
  };
}
