import { createContext } from "react";

export interface TerminalInput {
  text: string | ((shell: string) => string);
  /** 单调递增：同一条命令连点两次也重新贴一次 */
  token: number;
  run?: boolean;
}

export function inputTextOf(input: Pick<TerminalInput, "text">, shell: string): string {
  return typeof input.text === "function" ? input.text(shell) : input.text;
}

/** 回车单独送：bracketed paste 里的换行不会被 shell 当成执行 */
export function inputBytesOf(input: Pick<TerminalInput, "text" | "run">, shell: string): { paste: string; enter: boolean } {
  return { paste: inputTextOf(input, shell), enter: input.run === true };
}

/** 一直不出声的 shell 也不能让命令永远贴不进去 */
export const PASTE_FALLBACK_MS = 1500;

export interface PasteTimers {
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

export interface PasteGate {
  request: (input: TerminalInput) => void;
  /** 这个终端的 PTY 出过声（输出事件，或重放里已经有字） */
  output: () => void;
  dispose: () => void;
}

/**
 * 等 shell 出过第一声再贴：提示符出来之前贴进去，tty 回显一遍、shell 在提示符后又印一遍。
 * 不等 xterm 的渲染回调：窗口藏着时它一直不来。
 */
export function createPasteGate(
  send: (input: TerminalInput) => void,
  timers: PasteTimers = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
  fallbackMs = PASTE_FALLBACK_MS,
): PasteGate {
  let heard = false;
  let waiting: TerminalInput | null = null;
  let timer: unknown = null;
  const open = (): void => {
    heard = true;
    if (timer !== null) timers.clear(timer);
    timer = null;
    const input = waiting;
    waiting = null;
    if (input !== null) send(input);
  };
  return {
    request(input) {
      if (heard) {
        send(input);
        return;
      }
      waiting = input;
      if (timer === null) timer = timers.set(open, fallbackMs);
    },
    output() {
      if (!heard) open();
    },
    dispose() {
      if (timer !== null) timers.clear(timer);
      timer = null;
      waiting = null;
    },
  };
}

export type RunInTerminal = (text: (shell: string) => string) => void;

export const RunInTerminalContext = createContext<RunInTerminal | null>(null);
