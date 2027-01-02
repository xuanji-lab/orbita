/**
 * 读本地记录的那几处在 FIFO 前不等、打开过的句柄都关上：测试里用的 FIFO、时限与数句柄的注入。
 * 只给测试用（文件名里的 `.test-util`）
 */
import { execFileSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Readable, type ReadableOptions } from "node:stream";
import { missingTool } from "../shared/test-env.test-util.ts";

/** 建不了 FIFO 时的跳过原因（Node 没有 mkfifo，用同名命令建） */
export const NO_FIFO: string | false = process.platform === "win32" ? "Windows 的盘上没有 FIFO" : missingTool("mkfifo");

export function makeFifo(path: string): void {
  execFileSync("mkfifo", [path]);
}

const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof FsPromises;
const realOpen = fsp.open;

/** 卡在 FIFO 上的读要等到有人打开写的那一头：不等地打开一下放开它，测试进程才退得出来 */
export async function releaseFifo(path: string): Promise<void> {
  await realOpen(path, fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0)).then(
    (handle) => handle.close(),
    () => undefined,
  );
}

/** work 要在 ms 里落定；没落定就以「还在等」报错 */
export async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still waiting after ${String(ms)} ms`)), ms);
  });
  try {
    return await Promise.race([work, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 顶替 createReadStream 的假流：交给它的句柄（options.fd）在流收尾时关上——读完、出错、被销毁都算，
 * 跟真的 createReadStream 一样
 */
export function streamClosingFd(options: unknown, readable: ReadableOptions): Readable {
  const fd: unknown = typeof options === "object" && options !== null && "fd" in options ? options.fd : undefined;
  return new Readable({
    ...readable,
    destroy(error, callback) {
      if (typeof fd !== "object" || fd === null || !("close" in fd) || typeof fd.close !== "function") {
        callback(error);
        return;
      }
      (fd as FileHandle).close().then(
        () => callback(error),
        (cause: unknown) => callback(error ?? (cause instanceof Error ? cause : new Error(String(cause)))),
      );
    },
  });
}

/** openRegularFile 打开本地记录时该带的标志 */
export const READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);

export interface WatchedOpens {
  /** 打开 path 时给的标志，按次序 */
  readonly flags: unknown[];
  /** 打开过的句柄与它关没关 */
  readonly handles: { closed: boolean }[];
  /** 还开着的句柄数；等 ms 让流的收尾落定 */
  open(ms?: number): Promise<number>;
  restore(): void;
}

export interface OpenFaults {
  /** 句柄的 readFile 抛这个 */
  readFile?: () => Error;
  /** 句柄的第 n 次 read（从 1 数）抛这个；回 null 不抛 */
  read?: (n: number) => Error | null;
}

/** 经 node:fs/promises 的 open 打开 path 的每一次：记标志、数句柄关没关；可注入读错 */
export function watchOpens(path: string, faults: OpenFaults = {}): WatchedOpens {
  const flags: unknown[] = [];
  const handles: { closed: boolean }[] = [];
  fsp.open = (async (...args: Parameters<typeof realOpen>) => {
    if (String(args[0]) !== path) return realOpen(...args);
    flags.push(args[1]);
    const handle: FileHandle = await realOpen(...args);
    const tracked = { closed: false };
    handles.push(tracked);
    const close = handle.close.bind(handle);
    const read = handle.read.bind(handle) as (...rest: unknown[]) => ReturnType<FileHandle["read"]>;
    let reads = 0;
    Object.assign(handle, {
      close: async () => {
        tracked.closed = true;
        return close();
      },
      ...(faults.readFile === undefined
        ? {}
        : {
            readFile: async () => {
              throw faults.readFile?.();
            },
          }),
      ...(faults.read === undefined
        ? {}
        : {
            read: async (...rest: unknown[]) => {
              reads += 1;
              const error = faults.read?.(reads) ?? null;
              if (error !== null) throw error;
              return read(...rest);
            },
          }),
    });
    return handle;
  }) as typeof realOpen;
  syncBuiltinESMExports();
  return {
    flags,
    handles,
    async open(ms = 1000) {
      const until = Date.now() + ms;
      while (handles.some((handle) => !handle.closed) && Date.now() < until) await new Promise<void>((resolve) => setTimeout(resolve, 5));
      return handles.filter((handle) => !handle.closed).length;
    },
    restore() {
      fsp.open = realOpen;
      syncBuiltinESMExports();
    },
  };
}
