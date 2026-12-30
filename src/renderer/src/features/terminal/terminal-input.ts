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

/**
 * Orbita 交给终端、或给人复制去终端里贴的字，每一行（不含换行）至多这么多字节。
 * shell 的行编辑器起来之前 tty 在规范模式，一行有硬上限：macOS 1024 字节、Linux 4096，超出的部分直接丢掉，
 * 单引号没合上就停在 quote> 那里。800 取在最小的 1024 之下，给同一行上 Orbita 管不着的字留出余量
 * （人已经敲了一半的、bracketed paste 前后的标记）。整段可以比它长：每一行都以换行收住，tty 收满了就让写的一方等着，不丢
 */
export const TERMINAL_LINE_MAX = 800;

const encoder = new TextEncoder();

export function longestLineBytes(text: string): number {
  return Math.max(0, ...text.split(/\r\n|\r|\n/).map((line) => encoder.encode(line).length));
}

export function fitsTerminalLines(text: string): boolean {
  return longestLineBytes(text) <= TERMINAL_LINE_MAX;
}

/** 回车单独送：bracketed paste 里的换行不会被 shell 当成执行。空的、有一行超长的不贴也不回车：贴进去也只到得了半截 */
export function inputBytesOf(input: Pick<TerminalInput, "text" | "run">, shell: string): { paste: string; enter: boolean } | null {
  const paste = inputTextOf(input, shell);
  if (paste === "" || !fitsTerminalLines(paste)) return null;
  return { paste, enter: input.run === true };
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
