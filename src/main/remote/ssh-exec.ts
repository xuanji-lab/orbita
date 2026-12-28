/**
 * 系统 `ssh` 子进程，参数数组、不经本机 shell。远端命令是一条字符串（ssh 把多个参数拼起来交给远端 shell）：
 * 调用方用 quotePosix 把动态部分包好。
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RemoteOfflineReason } from "../../shared/remote-sessions.ts";
import { parseSshAddress, sshLogin, type CloudUnreachable } from "../../shared/remote-setup.ts";
import { INTERCONNECT_OFF_DETAIL, isSshProgram, sshAllowed } from "./interconnect-switch.ts";
import { ownSshKeyPath, sshIdentityArgs } from "./ssh-identity.ts";

export interface SshExecRequest {
  /** 如 100.64.0.10、dev@host 或 dev@host:2201；spawn 前由 sshTargetArgs 拆端口 */
  target: string;
  /** 动态部分必须已用 quotePosix 包好 */
  command: string;
  stdin?: string;
  timeoutMs: number;
  /** ssh 等连上（TCP 连接 + 交换版本串）的秒数；不给是 8 */
  connectTimeoutS?: number;
}

export interface SshExecResult {
  /** 没跑起来 / 被杀是 null。ssh 自身的连接失败是 255 */
  code: number | null;
  stdout: string;
  stderr: string;
  /** 被我们的超时杀掉（区别于远端命令自己超时） */
  timedOut: boolean;
  spawnError: string | null;
}

export type SshExecutor = (request: SshExecRequest) => Promise<SshExecResult>;

export function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 后台连接要快速发现离线 */
const CONNECT_TIMEOUT_S = 8;

/** ssh 不认 `主机:端口`，原样交过去它会去解析一个叫 host:2201 的主机，所以拆成 `-p 2201 -- dev@host` */
export function sshTargetArgs(target: string): string[] {
  const parsed = parseSshAddress(target);
  if (!parsed.ok || parsed.address.port === null) return ["--", target];
  return ["-p", String(parsed.address.port), "--", sshLogin(parsed.address)];
}

/** controlPath 为 null（win32）时不开连接复用 */
export function buildSshArgs(target: string, controlPath: string | null, connectTimeoutS: number = CONNECT_TIMEOUT_S): string[] {
  const args = [
    "-o",
    "BatchMode=yes", // 非交互：要密码 / 要确认主机密钥就直接失败，不挂住等输入
    "-o",
    `ConnectTimeout=${String(connectTimeoutS)}`,
    "-T", // 不要 TTY
  ];
  if (controlPath !== null) {
    args.push("-o", "ControlMaster=auto", "-o", `ControlPath=${controlPath}`, "-o", "ControlPersist=60");
  }
  // "--" 之后是目标：目标以 - 开头也不会被当选项
  args.push(...sshIdentityArgs(), ...sshTargetArgs(target));
  return args;
}

/** 按 stderr 文本分类：连接类失败 ssh 一律退 255，退出码本身不带原因 */
export function offlineReasonOf(result: Pick<SshExecResult, "timedOut" | "stderr" | "spawnError">): RemoteOfflineReason {
  if (result.timedOut) return "timeout";
  const text = `${result.spawnError ?? ""}\n${result.stderr}`.toLowerCase();
  if (/permission denied|authentication failed|too many authentication failures|no supported authentication methods|host key verification failed/.test(text)) {
    return "auth";
  }
  if (/connection refused/.test(text)) return "refused";
  if (/timed out|timeout/.test(text)) return "timeout";
  return "unknown";
}

/**
 * 设置页「测试连接」的原因码，与侧栏的 offlineReasonOf 是两套码、互不串：设置页要告诉用户下一步做什么，
 * 所以把 auth 拆成 no-key、host-key（主机指纹没确认过）与 host-key-changed，另加 not-found。
 */
export function cloudUnreachableOf(result: Pick<SshExecResult, "timedOut" | "stderr" | "spawnError">): CloudUnreachable {
  if (result.timedOut) return "timeout";
  const text = `${result.spawnError ?? ""}\n${result.stderr}`.toLowerCase();
  // 变了的先判：ssh 在「变了」时也会打 Host key verification failed，不能被当成第一次连
  if (/remote host identification has changed|host key for .{0,300} has changed|possible dns spoofing/.test(text)) return "host-key-changed";
  if (/host key verification failed|no .{0,20}host key is known/.test(text)) return "host-key";
  if (/could not resolve hostname|name or service not known|nodename nor servname|no address associated|temporary failure in name resolution/.test(text)) {
    return "not-found";
  }
  if (/permission denied|authentication failed|too many authentication failures|no supported authentication methods/.test(text)) return "no-key";
  if (/connection refused/.test(text)) return "refused";
  if (/timed out|timeout|no route to host|network is unreachable/.test(text)) return "timeout";
  return "unknown";
}

/**
 * 人手点的连接在慢而丢包的线路上不拿一次超时当结论：等连上 15 秒、看门狗相应多给 7 秒；结论是超时就再试一次，
 * 只这一种（认证、主机密钥、找不到、拒绝再试也一样）；一次动作里所有 ssh 合起来不超过 45 秒。
 * 后台连接不经过这里，照旧 8 秒、不重试——离线要发现得快。
 */
export const PATIENT_CONNECT_TIMEOUT_S = 15;
const PATIENT_EXTRA_MS = (PATIENT_CONNECT_TIMEOUT_S - CONNECT_TIMEOUT_S) * 1000;
export const PATIENT_BUDGET_MS = 45_000;
/** 剩下的时间不到这么多就不再试了 */
const MIN_RETRY_MS = 5_000;

/** ssh 被杀时多半什么都没来得及说：界面据此知道是「连到了、没答完」 */
export function stoppedWaiting(timeoutMs: number): string {
  return `Orbita stopped waiting after ${String(Math.round(timeoutMs / 1000))} s`;
}

export function isConnectTimeout(result: Pick<SshExecResult, "code" | "timedOut" | "stderr" | "spawnError">): boolean {
  if (result.spawnError !== null) return false;
  if (!result.timedOut && result.code !== 255 && result.code !== null) return false;
  return cloudUnreachableOf(result) === "timeout";
}

/** attempt 拿到的是这一次的看门狗毫秒数：不超过 perTryMs，也不超过剩下的总时间 */
export async function retryOnceOnTimeout<R>(
  attempt: (timeoutMs: number) => Promise<R>,
  options: { perTryMs: number; budgetMs: number; isTimeout: (result: R) => boolean; now?: () => number },
): Promise<R> {
  const now = options.now ?? (() => Date.now());
  const started = now();
  const first = await attempt(Math.min(options.perTryMs, options.budgetMs));
  if (!options.isTimeout(first)) return first;
  const left = options.budgetMs - (now() - started);
  if (left < MIN_RETRY_MS) return first;
  return attempt(Math.min(options.perTryMs, left));
}

/** 只给能放心重跑的命令用（只读探测、按内容哈希命名的助手上传） */
export function patientExecutor(exec: SshExecutor, now: () => number = () => Date.now()): SshExecutor {
  const deadline = now() + PATIENT_BUDGET_MS;
  return async (request) => {
    const left = deadline - now();
    if (left <= 0) return { code: null, stdout: "", stderr: stoppedWaiting(PATIENT_BUDGET_MS), timedOut: true, spawnError: null };
    let lastTimeoutMs = 0;
    const result = await retryOnceOnTimeout(
      (timeoutMs) => {
        lastTimeoutMs = timeoutMs;
        return exec({ ...request, connectTimeoutS: PATIENT_CONNECT_TIMEOUT_S, timeoutMs });
      },
      { perTryMs: request.timeoutMs + PATIENT_EXTRA_MS, budgetMs: left, isTimeout: isConnectTimeout, now },
    );
    if (!result.timedOut) return result;
    const said = result.stderr.trim();
    return { ...result, stderr: said === "" ? stoppedWaiting(lastTimeoutMs) : `${stoppedWaiting(lastTimeoutMs)}\n${said}` };
  };
}

/**
 * unix socket 路径上限 macOS 104 / Linux 108 字符、OpenSSH 还要加临时后缀，所以目录短、文件名是目标的哈希。
 * 哈希的是整个地址（含端口）：只差端口的两台各用各的连接。目录 0700——socket 能被别人用就等于 ssh 身份借出去了。
 * 用自己一把钥匙的实例连同那把钥匙一起哈希：同一账户下另一个实例开好的连接是另一个人的身份。
 */
export function controlSocketPath(target: string, baseDir: string, ownKey: string | null = ownSshKeyPath()): string {
  const hash = createHash("sha256")
    .update(ownKey === null ? target : `${target}\n${ownKey}`)
    .digest("hex")
    .slice(0, 16);
  return join(baseDir, `cm-${hash}`);
}

/** 带着别的主机密钥选项连的不与不带的共用一条连接：复用的连接上主机密钥是按建它时的选项核的 */
export function routedSocketKey(target: string, options: readonly string[] = []): string {
  return options.length === 0 ? target : [target, ...options].join("\n");
}

export function defaultControlDir(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "win32") return null; // Windows 的 OpenSSH 不支持 ControlMaster
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "nouid";
  return join(tmpdir(), `orbita-ssh-${uid}`);
}

/** 超了杀掉（对端疯了） */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** target 是 remote.json 的 ssh；换成本机此刻用的那条线路的地址与它的主机公钥选项 */
export type SshRoute = (target: string) => { target: string; options: readonly string[] };

const DIRECT: SshRoute = (target) => ({ target, options: [] });

export function createSystemSshExecutor(options?: { controlDir?: string | null; route?: SshRoute }): SshExecutor {
  const controlDir = options?.controlDir === undefined ? defaultControlDir() : options.controlDir;
  const route = options?.route ?? DIRECT;
  if (controlDir !== null) mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  return (request) =>
    new Promise<SshExecResult>((resolve) => {
      if (!sshAllowed()) {
        resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: INTERCONNECT_OFF_DETAIL });
        return;
      }
      const routed = route(request.target);
      const controlPath = controlDir === null ? null : controlSocketPath(routedSocketKey(routed.target, routed.options), controlDir);
      const child = spawn("ssh", [...routed.options, ...buildSshArgs(routed.target, controlPath, request.connectTimeoutS), request.command], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = 0;
      let stderr = 0;
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let timedOut = false;
      let spawnError: string | null = null;
      let settled = false;
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        resolve({
          code,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          timedOut,
          spawnError,
        });
      };
      const watchdog = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, request.timeoutMs);
      const cap = (chunks: Buffer[], used: number, chunk: Buffer): number => {
        if (used + chunk.length > MAX_OUTPUT_BYTES) {
          child.kill("SIGKILL");
          return used;
        }
        chunks.push(chunk);
        return used + chunk.length;
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdout = cap(outChunks, stdout, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = cap(errChunks, stderr, chunk);
      });
      child.on("error", (error) => {
        // close 不一定再来，直接收尾
        spawnError = error.message;
        finish(null);
      });
      child.on("close", (code) => finish(code));
      child.stdin.on("error", () => undefined); // 远端早退时 stdin 写不进去会 EPIPE
      child.stdin.end(request.stdin ?? "");
    });
}

export interface SshStreamRequest {
  target: string;
  /** 放在别的选项前面：ssh 对同一选项取先出现的值 */
  options?: readonly string[];
  /** 动态部分必须已用 quotePosix 包好 */
  command: string;
  /** 写完不关：远端靠 stdin 的 EOF 发现对端没了 */
  stdin?: string;
  /** 半行攒到换行再给，不含换行符 */
  onLine: (line: string) => void;
  /** 自己退、被 kill、spawn 失败都走这里，恰好一次 */
  onExit: (exit: SshStreamExit) => void;
}

export interface SshStreamExit {
  code: number | null;
  signal: string | null;
  /** 最多 64KB */
  stderr: string;
  spawnError: string | null;
  killed: boolean;
}

export interface SshStream {
  /** 先关 stdin（远端 follow 读到 EOF 当场退出），再 SIGTERM，3 秒不走再 SIGKILL。重入幂等 */
  kill: () => void;
}

export type SshStreamer = (request: SshStreamRequest) => SshStream;

/** 会话开着时还能往 stdin 里写（线路体检的来回）；退出之后写的丢掉 */
export interface SshDuplex extends SshStream {
  write: (data: string) => void;
}

export type SshDuplexer = (request: SshStreamRequest) => SshDuplex;

/** ServerAlive 让网络静默断了（休眠、换网）时 ssh 约 45 秒内自己退出，不靠墙钟超时 */
export function buildSshStreamArgs(target: string, controlPath: string | null): string[] {
  return ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", ...buildSshArgs(target, controlPath)];
}

/** 超了当对端疯了 */
const MAX_STREAM_LINE_BYTES = 128 * 1024 * 1024;
const STREAM_STDERR_TAIL = 64 * 1024;
const KILL_GRACE_MS = 3000;

/** 应用退出时一个不落地杀掉 */
const liveStreamChildren = new Set<ChildProcess>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const child of liveStreamChildren) {
      try {
        child.stdin?.destroy();
        child.kill("SIGTERM");
      } catch {
        // 退出路上尽力而为
      }
    }
  });
}

/**
 * stdin 一直开着（除了开头那段请求，只有调用方 write 的才写）：ssh 没有 TTY 时远端收不到 SIGHUP，远端 follow 靠 stdin 的 EOF 知道对端没了；
 * 本机这端不论怎么没的（kill、正常退出、主进程崩溃）管道写端都会关。
 */
export function spawnLineStream(
  file: string,
  args: readonly string[],
  options: SpawnOptions,
  request: Pick<SshStreamRequest, "onLine" | "onExit" | "stdin">,
): SshDuplex {
  if (isSshProgram(file) && !sshAllowed()) {
    queueMicrotask(() => request.onExit({ code: null, signal: null, stderr: "", spawnError: INTERCONNECT_OFF_DETAIL, killed: false }));
    return { kill: () => undefined, write: () => undefined };
  }
  installExitHook();
  let killed = false;
  let exited = false;
  let child: ChildProcess;
  try {
    child = spawn(file, [...args], { ...options, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (error) {
    queueMicrotask(() =>
      request.onExit({ code: null, signal: null, stderr: "", spawnError: error instanceof Error ? error.message : String(error), killed: false }),
    );
    return { kill: () => undefined, write: () => undefined };
  }
  liveStreamChildren.add(child);
  let pending = "";
  let stderr = "";
  let spawnError: string | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const decoder = new StringDecoder("utf8");
  const kill = (): void => {
    if (exited) return;
    killed = true;
    child.stdin?.destroy();
    child.kill("SIGTERM");
    if (killTimer === null) {
      killTimer = setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref();
    }
  };
  const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exited) return;
    exited = true;
    liveStreamChildren.delete(child);
    if (killTimer !== null) clearTimeout(killTimer);
    // 测试台里 sh 被杀后孙进程还拿着 stdout，关掉它让孙进程写即 EPIPE
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    request.onExit({ code, signal, stderr: stderr.slice(-STREAM_STDERR_TAIL), spawnError, killed });
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    if (exited) return;
    pending += decoder.write(chunk);
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/, "");
      pending = pending.slice(newline + 1);
      if (line.trim() !== "") {
        try {
          request.onLine(line);
        } catch (error) {
          console.warn("[remote] stream line handler threw:", error instanceof Error ? error.message : String(error));
        }
      }
      if (exited) return;
      newline = pending.indexOf("\n");
    }
    if (pending.length > MAX_STREAM_LINE_BYTES) kill();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-STREAM_STDERR_TAIL);
  });
  child.stdin?.on("error", () => undefined);
  if (request.stdin !== undefined && request.stdin !== "") child.stdin?.write(request.stdin);
  child.on("error", (error) => {
    spawnError = error.message;
    finish(null, null);
  });
  // close 要等所有持有 stdio 的进程都退：exit 之后最多再等 300ms 把剩下的行读完，到点强收
  child.on("close", (code, signal) => finish(code, signal));
  child.on("exit", (code, signal) => {
    setTimeout(() => finish(code, signal), 300).unref();
  });
  const write = (data: string): void => {
    if (exited || killed || child.stdin === null || !child.stdin.writable) return;
    child.stdin.write(data);
  };
  return { kill, write };
}

export function createSystemSshStreamer(options?: { controlDir?: string | null; route?: SshRoute }): SshStreamer {
  const controlDir = options?.controlDir === undefined ? defaultControlDir() : options.controlDir;
  const route = options?.route ?? DIRECT;
  if (controlDir !== null) mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  return (request) => {
    const routed = route(request.target);
    const controlPath = controlDir === null ? null : controlSocketPath(routedSocketKey(routed.target, routed.options), controlDir);
    return spawnLineStream("ssh", [...routed.options, ...buildSshStreamArgs(routed.target, controlPath), request.command], {}, request);
  };
}
