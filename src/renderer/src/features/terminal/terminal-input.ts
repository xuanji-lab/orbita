import { createContext } from "react";

export interface TerminalInput {
  text: string | ((shell: string) => string);
  /** 单调递增：同一条命令连点两次也重新贴一次 */
  token: number;
  run?: boolean;
}

export type ShellKind = "posix" | "powershell" | "cmd";

export function shellKindOf(shell: string, platform: string): ShellKind {
  const name = shell.trim().toLowerCase().replace(/\.exe$/, "");
  if (name === "pwsh" || name === "powershell") return "powershell";
  if (name === "cmd") return "cmd";
  if (name === "") return platform === "win32" ? "powershell" : "posix";
  return "posix";
}

export function inputTextOf(input: Pick<TerminalInput, "text">, shell: string): string {
  return typeof input.text === "function" ? input.text(shell) : input.text;
}

/**
 * Orbita 交给终端、或给人复制去终端里贴的字，每一行（不含换行）至多这么多字节。
 * shell 的行编辑器起来之前 tty 在规范模式，一行有硬上限：macOS 1024 字节、Linux 4096，超出的部分直接丢掉，
 * 单引号没合上就停在 quote> 那里。800 取在最小的 1024 之下，给同一行上 Orbita 管不着的字留出余量
 * （人已经敲了一半的、bracketed paste 前后的标记）。
 * POSIX shell 上交给终端的整段就是一行、至多这么多字节：shell 还没在读（刚开、前台有活）时 tty 一次只收约 1 KB，
 * 多出来的由写的一方攒着、shell 一读就整段灌进去，macOS 自带的 bash 3.2 / sh 的行编辑器会把它改写。
 * 放不进一行的参数先写进文件（见 withStagedArguments），这一行从文件里读。给人复制去别处贴的还是整条、可以折成几行
 */
export const TERMINAL_LINE_MAX = 800;

const encoder = new TextEncoder();

export function longestLineBytes(text: string): number {
  return Math.max(0, ...text.split(/\r\n|\r|\n/).map((line) => encoder.encode(line).length));
}

export function fitsTerminalLines(text: string): boolean {
  return longestLineBytes(text) <= TERMINAL_LINE_MAX;
}

/**
 * 回车单独送：bracketed paste 里的换行不会被 shell 当成执行。空的、有一行超长的不贴也不回车：贴进去也只到得了半截；
 * POSIX shell 上不止一行的也不贴
 */
export function inputBytesOf(input: Pick<TerminalInput, "text" | "run">, shell: string, platform: string): { paste: string; enter: boolean } | null {
  const paste = inputTextOf(input, shell);
  if (paste === "" || !fitsTerminalLines(paste)) return null;
  if (shellKindOf(shell, platform) === "posix" && /[\r\n]/.test(paste)) return null;
  return { paste, enter: input.run === true };
}

/** 放不进一行的参数 → 写着它的文件的路径；null = 没写成 */
export type StagedPathOf = (text: string) => string | null;

let staging: StagedPathOf | null = null;

/** 正在交给终端（不是画按钮、不是复制）时拼命令的人从这里拿路径；不在交给终端时是 null */
export function stagedPathOf(): StagedPathOf | null {
  return staging;
}

export function withStagedArguments<T>(pathOf: StagedPathOf, build: () => T): T {
  const outer = staging;
  staging = pathOf;
  try {
    return build();
  } finally {
    staging = outer;
  }
}

/**
 * 交给终端的那一刻：先照常拼一遍、记下放不进一行的参数，逐个交给 stage 写进文件，再用拿回的路径拼最后那一行。
 * 有一个写不成，就不出命令
 */
export async function stagedInputBytesOf(
  input: Pick<TerminalInput, "text" | "run">,
  shell: string,
  platform: string,
  stage: (text: string) => Promise<string | null>,
): Promise<{ paste: string; enter: boolean } | null> {
  const wanted = new Set<string>();
  withStagedArguments(
    (text) => {
      wanted.add(text);
      return "/";
    },
    () => inputTextOf(input, shell),
  );
  const paths = new Map<string, string>();
  for (const text of wanted) {
    const path = await stage(text);
    if (path === null) return null;
    paths.set(text, path);
  }
  return withStagedArguments((text) => paths.get(text) ?? null, () => inputBytesOf(input, shell, platform));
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
