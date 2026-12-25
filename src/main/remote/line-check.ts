/**
 * 一条线路量一次：一条 ssh 会话（与侧栏 follow 同一套参数、同一个连接复用），远端起一个只会原样回话的 python3 小程序，
 * 本机一行一行发、等同一行回来、记毫秒。不用 ICMP ping：常被拦，而且量的不是 ssh 走的那条路。
 *
 * 远端命令不经助手：老版本的助手不认新命令，而助手本身要 fcntl、上传要 POSIX shell，Windows 上跑不了；
 * 程序按十六进制放在一对双引号里，引号里没有 $、反引号、反斜杠、% 与 & | < > ^，
 * sh、cmd.exe、PowerShell 读到的是同一串。命令行上只有这段固定的程序，没有人写的字。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  LINE_CHECK_BUDGET_MS,
  LINE_ECHO_COUNT,
  LINE_ECHO_TIMEOUT_MS,
  LINE_READY_TIMEOUT_MS,
  lineVerdict,
  summarizeEchoes,
  type LineCheckDone,
  type LineKind,
  type TailscalePath,
} from "../../shared/remote-line.ts";
import type { CloudUnreachable } from "../../shared/remote-setup.ts";
import type { LocalRunner } from "./local-run.ts";
import {
  buildSshArgs,
  buildSshStreamArgs,
  cloudUnreachableOf,
  controlSocketPath,
  routedSocketKey,
  defaultControlDir,
  spawnLineStream,
  stoppedWaiting,
  type SshDuplex,
  type SshDuplexer,
} from "./ssh-exec.ts";

export const ECHO_READY = "orbita-echo-ready";

/** 自己也有上限：本机没了（stdin EOF）当场退，否则最多 60 秒、40 行 */
const ECHO_PROGRAM = [
  "import sys, time",
  "end = time.time() + 60",
  "out = sys.stdout",
  `out.write("${ECHO_READY}\\n")`,
  "out.flush()",
  "count = 0",
  "while count < 40 and time.time() < end:",
  "    line = sys.stdin.readline()",
  "    if not line:",
  "        break",
  "    out.write(line)",
  "    out.flush()",
  "    count += 1",
  "",
].join("\n");

export const ECHO_COMMAND = `python3 -u -c "exec(bytes.fromhex('${Buffer.from(ECHO_PROGRAM, "utf8").toString("hex")}').decode())"`;

/**
 * 同 createSystemSshStreamer，只多一条 StrictHostKeyChecking=yes：用户自己的 ssh 配置里写了 accept-new 也不会因为体检记下新的主机密钥。
 * 复用着已有的连接时这一条不起作用——那条连接的主机密钥早就核过了
 */
export function lineCheckSshArgs(target: string, controlPath: string | null, command: string, options: readonly string[] = []): string[] {
  return ["-o", "StrictHostKeyChecking=yes", ...options, ...buildSshStreamArgs(target, controlPath), command];
}

export function createLineCheckDuplexer(options?: { controlDir?: string | null }): SshDuplexer {
  const controlDir = options?.controlDir === undefined ? defaultControlDir() : options.controlDir;
  if (controlDir !== null) mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  return (request) => {
    const controlPath = controlDir === null ? null : controlSocketPath(routedSocketKey(request.target, request.options), controlDir);
    return spawnLineStream("ssh", lineCheckSshArgs(request.target, controlPath, request.command, request.options), {}, request);
  };
}

export interface MeasureDeps {
  duplex: SshDuplexer;
  /** 只在 kind 为 tailscale 时调；会话准备好之后就开始读（那时 Tailscale 才有正在走的路径），与来回同时进行 */
  tailscale: (host: string) => Promise<TailscalePath>;
  /** 单调时钟，毫秒 */
  elapsed?: () => number;
  /** 本机钟，记 measuredAt */
  clock?: () => number;
  readyTimeoutMs?: number;
  echoTimeoutMs?: number;
  budgetMs?: number;
}

export interface MeasureTarget {
  ssh: string;
  host: string;
  kind: LineKind;
  options?: readonly string[];
}

/** n 从 1 起；ms 是 null = 这一次丢了（含会话断了、到了总时限没来得及发的） */
export type LineEcho = { n: number; ms: number | null };

export function measureLine(target: MeasureTarget, deps: MeasureDeps, signal?: AbortSignal, onEcho?: (echo: LineEcho) => void): Promise<LineCheckDone> {
  const elapsed = deps.elapsed ?? (() => performance.now());
  const clock = deps.clock ?? (() => Date.now());
  const readyTimeoutMs = deps.readyTimeoutMs ?? LINE_READY_TIMEOUT_MS;
  const echoTimeoutMs = deps.echoTimeoutMs ?? LINE_ECHO_TIMEOUT_MS;
  const budgetMs = deps.budgetMs ?? LINE_CHECK_BUDGET_MS;
  const base = { ssh: target.ssh, kind: target.kind, measuredAt: clock() };
  if (signal?.aborted === true) return Promise.resolve({ ...base, outcome: "cancelled" });

  return new Promise<LineCheckDone>((resolve) => {
    const started = elapsed();
    const nonce = randomBytes(6).toString("hex");
    const times: (number | null)[] = [];
    let phase: "connecting" | "echoing" | "done" = "connecting";
    let readyMs = 0;
    let sent = 0;
    let expected: string | null = null;
    let sentAt = 0;
    let echoTimer: ReturnType<typeof setTimeout> | null = null;
    let tailscale: Promise<TailscalePath> | null = null;
    let session: SshDuplex | null = null;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    let budgetTimer: ReturnType<typeof setTimeout> | null = null;

    const isDone = (): boolean => phase === "done";
    const record = (ms: number | null): void => {
      times.push(ms);
      try {
        onEcho?.({ n: times.length, ms });
      } catch {
        return;
      }
    };
    const clearTimers = (): void => {
      if (readyTimer !== null) clearTimeout(readyTimer);
      if (budgetTimer !== null) clearTimeout(budgetTimer);
      if (echoTimer !== null) clearTimeout(echoTimer);
      echoTimer = null;
      signal?.removeEventListener("abort", onAbort);
    };
    const settle = (result: LineCheckDone): void => {
      if (phase === "done") return;
      phase = "done";
      clearTimers();
      session?.kill();
      resolve(result);
    };
    const finishMeasured = (end: "complete" | "dropped" | "budget"): void => {
      if (phase === "done") return;
      phase = "done";
      clearTimers();
      session?.kill();
      while (times.length < LINE_ECHO_COUNT) record(null);
      const summary = summarizeEchoes(times);
      const left = Math.max(0, budgetMs - (elapsed() - started));
      const path: Promise<TailscalePath | null> =
        tailscale === null
          ? Promise.resolve(null)
          : Promise.race([
              tailscale,
              new Promise<TailscalePath>((done) => setTimeout(() => done({ path: "unknown" }), left).unref()),
            ]);
      void path.then((found) => {
        const tailscalePath = target.kind === "tailscale" ? (found ?? { path: "unknown" }) : null;
        resolve({
          ...base,
          outcome: "measured",
          readyMs,
          sent,
          failed: summary.failed,
          timesMs: [...times],
          medianMs: summary.medianMs,
          slowestMs: summary.slowestMs,
          end,
          tailscale: tailscalePath,
          verdict: lineVerdict({ kind: target.kind, sent, failed: summary.failed, medianMs: summary.medianMs, slowestMs: summary.slowestMs, tailscale: tailscalePath }),
        });
      });
    };
    const next = (): void => {
      if (phase !== "echoing") return;
      if (times.length >= LINE_ECHO_COUNT) {
        finishMeasured("complete");
        return;
      }
      expected = `orbita-echo ${String(times.length)} ${nonce}`;
      sentAt = elapsed();
      sent += 1;
      session?.write(`${expected}\n`);
      echoTimer = setTimeout(() => {
        echoTimer = null;
        expected = null;
        record(null);
        next();
      }, echoTimeoutMs);
    };
    const onLine = (line: string): void => {
      if (phase === "connecting") {
        if (line.trim() !== ECHO_READY) return;
        phase = "echoing";
        readyMs = Math.round(elapsed() - started);
        if (readyTimer !== null) clearTimeout(readyTimer);
        if (target.kind === "tailscale") {
          tailscale = Promise.resolve(target.host)
            .then((host) => deps.tailscale(host))
            .catch((): TailscalePath => ({ path: "unknown" }));
        }
        next();
        return;
      }
      if (phase !== "echoing" || expected === null || line.trim() !== expected) return;
      if (echoTimer !== null) clearTimeout(echoTimer);
      echoTimer = null;
      expected = null;
      record(Math.round(elapsed() - sentAt));
      next();
    };
    const onAbort = (): void => {
      if (phase === "done") return;
      settle({ ...base, outcome: "cancelled" });
    };
    session = deps.duplex({
      target: target.ssh,
      ...(target.options === undefined ? {} : { options: target.options }),
      command: ECHO_COMMAND,
      onLine: (line) => onLine(line),
      onExit: (exit) => {
        if (phase === "echoing") {
          finishMeasured("dropped");
          return;
        }
        if (phase !== "connecting") return;
        const transport = exit.spawnError !== null || exit.code === 255 || exit.code === null;
        const detail = (exit.spawnError ?? exit.stderr).trim().slice(0, 300);
        if (transport) {
          settle({ ...base, outcome: "unreachable", reason: cloudUnreachableOf({ timedOut: false, stderr: exit.stderr, spawnError: exit.spawnError }), detail: detail || `exit ${String(exit.code)}` });
        } else {
          settle({ ...base, outcome: "no-echo", detail: detail || `exit ${String(exit.code)}` });
        }
      },
    });
    if (isDone()) {
      session.kill();
      return;
    }
    readyTimer = setTimeout(() => {
      if (phase !== "connecting") return;
      settle({ ...base, outcome: "unreachable", reason: "timeout", detail: stoppedWaiting(readyTimeoutMs) });
    }, readyTimeoutMs);
    budgetTimer = setTimeout(() => {
      if (phase === "connecting") settle({ ...base, outcome: "unreachable", reason: "timeout", detail: stoppedWaiting(budgetMs) });
      else finishMeasured("budget");
    }, budgetMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type LineTestResult = { ok: true } | { ok: false; reason: CloudUnreachable; detail: string };

export const LINE_TEST_TIMEOUT_MS = 15_000;

/** 不复用已有的连接：那条连接的主机密钥不是在这条线路上核的 */
export function lineTestArgs(target: MeasureTarget): string[] {
  return ["-o", "StrictHostKeyChecking=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none", ...(target.options ?? []), ...buildSshArgs(target.ssh, null), "true"];
}

/** 255 是 ssh 自己的失败；别的退出码来自远端，说明登录进去了 */
export async function testLine(run: LocalRunner, target: MeasureTarget, timeoutMs: number = LINE_TEST_TIMEOUT_MS): Promise<LineTestResult> {
  const result = await run("ssh", lineTestArgs(target), timeoutMs);
  if (result.spawnError === null && !result.timedOut && result.code !== null && result.code !== 255) return { ok: true };
  const detail = (result.spawnError ?? result.stderr).trim().slice(0, 300) || (result.timedOut ? stoppedWaiting(timeoutMs) : `exit ${String(result.code)}`);
  return { ok: false, reason: cloudUnreachableOf(result), detail };
}
