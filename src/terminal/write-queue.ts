/**
 * 往一个 PTY 写字的唯一入口。**纯模块**：不 import node-pty，写走注入的 `write`，计时走注入的 clock。
 *
 * 长的一段（贴进来的折行命令）切成至多 WRITE_BLOCK_BYTES 字节的块，一块写进去以后，等这个终端的输出
 * 静下来 WRITE_QUIET_MS 再写下一块：macOS 的 tty 一次只收约 1 KB，余下的在 shell 读过之后才进去，
 * 系统自带的 bash 3.2 / sh 的行编辑器在回显完上一块之前又收到一块，就把缓冲重放一遍、命令跑不起来。
 * 一直没有输出（回显关了）或输出一直不停，至多等 WRITE_FALLBACK_MS 也写下一块，队列总会排空。
 * 队列空着时、至多一块的输入（敲键）当场同步写下去。排着的时候来的（再敲的字、回车、又一次粘贴）一律排在后面。
 */

export const WRITE_BLOCK_BYTES = 512;
export const WRITE_QUIET_MS = 5;
export const WRITE_FALLBACK_MS = 50;

export interface WriteClock {
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const REAL_CLOCK: WriteClock = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const encoder = new TextEncoder();

function bytesOf(text: string): number {
  return encoder.encode(text).length;
}

/** 一个转义序列（ESC [ … 终结字节，或 ESC 加一个字），或一个字（码点） */
function tokensOf(data: string): string[] {
  const tokens: string[] = [];
  const chars = [...data];
  let at = 0;
  while (at < chars.length) {
    const char = chars[at] ?? "";
    if (char === "\u001b" && chars[at + 1] === "[") {
      let end = at + 2;
      while (end < chars.length && !/[@-~]/.test(chars[end] ?? "")) end += 1;
      tokens.push(chars.slice(at, end + 1).join(""));
      at = end + 1;
    } else if (char === "\u001b" && at + 1 < chars.length) {
      tokens.push(char + (chars[at + 1] ?? ""));
      at += 2;
    } else {
      tokens.push(char);
      at += 1;
    }
  }
  return tokens;
}

/** 切成至多 WRITE_BLOCK_BYTES 字节的块：不切开一个字的 UTF-8，也不切开一个转义序列 */
export function writeBlocksOf(data: string): string[] {
  const blocks: string[] = [];
  let block = "";
  let size = 0;
  for (const token of tokensOf(data)) {
    const bytes = bytesOf(token);
    if (size > 0 && size + bytes > WRITE_BLOCK_BYTES) {
      blocks.push(block);
      block = "";
      size = 0;
    }
    block += token;
    size += bytes;
  }
  if (block !== "") blocks.push(block);
  return blocks;
}

export class WriteQueue {
  private readonly write: (data: string) => void;
  private readonly clock: WriteClock;
  private readonly blocks: string[] = [];
  private waiting = false;
  private dropped = false;
  private quiet: unknown = null;
  private fallback: unknown = null;

  constructor(write: (data: string) => void, clock: WriteClock = REAL_CLOCK) {
    this.write = write;
    this.clock = clock;
  }

  /** 没有排着的块、也不在等上一块的回显 */
  get idle(): boolean {
    return !this.waiting && this.blocks.length === 0;
  }

  input(data: string): void {
    if (this.dropped || data === "") return;
    if (this.idle && bytesOf(data) <= WRITE_BLOCK_BYTES) {
      this.send(data);
      return;
    }
    this.blocks.push(...writeBlocksOf(data));
    if (!this.waiting) this.next();
  }

  /** 这个终端出了输出 */
  output(): void {
    if (!this.waiting) return;
    if (this.quiet !== null) this.clock.clear(this.quiet);
    this.quiet = this.clock.set(() => this.next(), WRITE_QUIET_MS);
  }

  /** 终端被杀、退出、整个 runtime 停：排着的不再写 */
  drop(): void {
    this.dropped = true;
    this.blocks.length = 0;
    this.stopTimers();
    this.waiting = false;
  }

  private stopTimers(): void {
    if (this.quiet !== null) this.clock.clear(this.quiet);
    if (this.fallback !== null) this.clock.clear(this.fallback);
    this.quiet = null;
    this.fallback = null;
  }

  private next(): void {
    this.stopTimers();
    const block = this.blocks.shift();
    if (block === undefined || this.dropped) {
      this.waiting = false;
      return;
    }
    this.waiting = true;
    this.fallback = this.clock.set(() => this.next(), WRITE_FALLBACK_MS);
    this.send(block);
  }

  private send(data: string): void {
    try {
      this.write(data);
    } catch {
      this.drop();
    }
  }
}
