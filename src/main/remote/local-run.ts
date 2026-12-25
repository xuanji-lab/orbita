import { spawn } from "node:child_process";

export interface LocalRunResult {
  /** 退出码；没跑起来 / 被杀是 null */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
}

export type LocalRunner = (file: string, args: readonly string[], timeoutMs: number) => Promise<LocalRunResult>;

/** 输出上限：这里跑的程序只吐几 KB，超了当对端疯了 */
const MAX_OUTPUT = 1024 * 1024;

export const runLocal: LocalRunner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null, spawnError: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      resolve({ code, stdout, stderr, timedOut, spawnError });
    };
    // stdin 不接：ssh / ssh-keygen 要问什么都拿到 EOF，不会挂住等输入
    const child = spawn(file, [...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
    const watchdog = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(null, error.message));
    child.on("close", (code) => finish(code, null));
  });

export type LocalInputRunner = (file: string, args: readonly string[], input: string, timeoutMs: number) => Promise<LocalRunResult>;

/** 同 runLocal，只是把 input 写进 stdin 再关上 */
export const runLocalWithInput: LocalInputRunner = (file, args, input, timeoutMs) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null, spawnError: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      resolve({ code, stdout, stderr, timedOut, spawnError });
    };
    const child = spawn(file, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
    const watchdog = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(null, error.message));
    child.on("close", (code) => finish(code, null));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
