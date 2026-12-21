/**
 * 在本机跑一个系统自带的程序（ssh -G、ssh-keygen 等），参数数组、不经 shell（2026-12-21）。
 * 调用方拿它的接口类型做依赖注入：测试换成假的或真的本机程序，不碰网络。
 */
import { spawn } from "node:child_process";

export interface LocalRunResult {
  /** 退出码；没跑起来 / 被杀是 null */
  code: number | null;
  stdout: string;
  stderr: string;
  /** 被超时杀掉 */
  timedOut: boolean;
  /** spawn 就失败（没有这个程序等） */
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
