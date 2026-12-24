/**
 * ssh 执行器 —— 系统 `ssh` 子进程，参数数组、不经本机 shell。
 *
 * 参照（2026-12-05 读的实现，细节见各函数注释）：
 * - Orca `src/main/ssh/system-transport/system-ssh-args.ts`：BatchMode 非交互、ControlMaster=auto +
 *   ControlPath + ControlPersist 复用连接、`--` 隔开目标防选项注入、win32 不开 ControlMaster。
 * - Orca `ssh-control-socket.ts`：unix socket 路径上限 macOS 104 / Linux 108 字符，OpenSSH 自己还要
 *   加临时后缀，路径要短——所以 socket 目录用 tmpdir 下的短名，文件名是目标的哈希。
 * - Orca `ssh-connect-failure-next-step.ts`：失败分类匹配 stderr 文本，不依赖退出码
 *   （连接类失败 ssh 一律退 255，原因只在 stderr 里）。
 *
 * 远端命令是**一条字符串**（ssh 把多个参数拼起来交给远端 shell）：调用方用 quotePosix 把动态部分
 * 包好；本模块只保证本机侧不经过 shell。
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RemoteOfflineReason } from "../../shared/remote-sessions.ts";
import { parseSshAddress, sshLogin, type CloudUnreachable } from "../../shared/remote-setup.ts";

export interface SshExecRequest {
  /** ssh 地址（remote.json 的 ssh 字段，如 100.64.0.10、dev@host 或 dev@host:2201；spawn 前由 sshTargetArgs 拆端口） */
  target: string;
  /** 远端命令串（动态部分必须已用 quotePosix 包好） */
  command: string;
  /** 写给远端命令的 stdin（上传助手脚本、镜像推送的数据体）；不给就是空 */
  stdin?: string;
  /** 整条命令的超时；到点杀子进程 */
  timeoutMs: number;
  /**
   * ssh 等连上（TCP 连接 + 交换版本串）的秒数；不给是 8。只有人手点的连接（patientExecutor）给得更长，
   * 后台的同步、跟读、上传、交接、发话都不给
   */
  connectTimeoutS?: number;
}

export interface SshExecResult {
  /** 远端命令的退出码；没跑起来 / 被杀是 null。ssh 自身的连接失败是 255 */
  code: number | null;
  stdout: string;
  stderr: string;
  /** 被我们的超时杀掉（区别于远端命令自己超时） */
  timedOut: boolean;
  /** 本机 spawn 就失败（没有 ssh 二进制等）；与远端无关 */
  spawnError: string | null;
}

/** 执行器接口：测试里换成本机直接执行（结构类型，不绑死实现） */
export type SshExecutor = (request: SshExecRequest) => Promise<SshExecResult>;

/** POSIX 单引号 quoting：远端 shell 只还原成原字符串，任何元字符都失去意义 */
export function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 后台连接等连上的秒数（离线要发现得快） */
const CONNECT_TIMEOUT_S = 8;

/**
 * 地址 → ssh 命令行末尾的「端口 + -- + 目标」（2026-12-24）。地址带端口（dev@host:2201）时给 `-p 2201 -- dev@host`：
 * ssh 不认 `主机:端口` 这种写法，原样交过去它会去解析一个叫 host:2201 的主机。不带端口的原样 `-- 地址`，同以前。
 * 本机所有为一台互联电脑 spawn 的 ssh（一次性、流式、读主机指纹、ssh -G）都经过这里
 */
export function sshTargetArgs(target: string): string[] {
  const parsed = parseSshAddress(target);
  if (!parsed.ok || parsed.address.port === null) return ["--", target];
  return ["-p", String(parsed.address.port), "--", sshLogin(parsed.address)];
}

/** ssh 参数（纯函数，测试直接断言）。controlPath 为 null（win32）时不开连接复用 */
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
  // "--" 之后是目标：目标以 - 开头也不会被当选项；带端口的拆成 -p（见 sshTargetArgs）
  args.push(...sshTargetArgs(target));
  return args;
}

/**
 * 失败 → 契约里的离线原因。匹配 stderr 文本（Orca 同款口径）：连接类失败 ssh 退 255，
 * 退出码本身不带原因。timedOut 是我们自己的看门狗杀的，一定是 timeout。
 */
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
 * 设置页「测试连接」的细分原因码（契约 CloudUnreachable）。与侧栏快照的 offlineReasonOf 是两套码，
 * 各用各的、互不串：侧栏只分 timeout / refused / auth / unknown，设置页要告诉用户下一步做什么，
 * 所以把 auth 拆成 no-key（密钥没加到互联电脑）、host-key（第一次连、主机指纹没确认过）与 host-key-changed
 * （主机密钥变了），另加 not-found。
 * 同样按 stderr 文本分类（OpenSSH 的原话，连接类失败恒退 255）。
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
 * 人手点的连接（设置 › 互联：添加时的「连接」、「再试一次」、编辑里的「测试连接」、确认指纹之后接着连、读主机指纹）
 * 在慢而丢包的线路上不拿一次超时当结论（2026-12-24：有用户经中继组网连服务器，丢包七成、往返 0.3–0.9 秒，
 * 同一条 ssh 一分钟内先超时、后又连得上）：
 * - 等连上的时间从 8 秒放到 15 秒（TCP 重传与版本串交换都多几轮机会），每次的看门狗相应多给 7 秒；
 * - 这一次的结论是超时（连不到，或连到了没答完）就自动再试一次，只这一种：认证、主机密钥、钥变了、找不到、拒绝都不重试——
 *   再试也一样，还白让人多等；
 * - 一次人手点的动作里所有 ssh（探测是三四条）合起来不超过 45 秒：到点还没完的照超时报。
 * 后台的连接（侧栏同步、跟读、上传、交接、发话前探登录目录）不经过这里，照旧 8 秒、不重试——离线要发现得快。
 */
export const PATIENT_CONNECT_TIMEOUT_S = 15;
const PATIENT_EXTRA_MS = (PATIENT_CONNECT_TIMEOUT_S - CONNECT_TIMEOUT_S) * 1000;
export const PATIENT_BUDGET_MS = 45_000;
/** 剩下的时间不到这么多就不再试了：几秒钟连不上一条慢线路，只是让人多等 */
const MIN_RETRY_MS = 5_000;

/** 我们自己的看门狗到点杀掉时补在原话前面的一句（ssh 被杀时多半什么都没来得及说）：界面据此知道是「连到了、没答完」 */
export function stoppedWaiting(timeoutMs: number): string {
  return `Orbita stopped waiting after ${String(Math.round(timeoutMs / 1000))} s`;
}

/** 这一次是不是「连接超时」：ssh 自己没连成（255 / 被杀 / 没退出码）且原因读成 timeout；spawn 失败不算 */
export function isConnectTimeout(result: Pick<SshExecResult, "code" | "timedOut" | "stderr" | "spawnError">): boolean {
  if (result.spawnError !== null) return false;
  if (!result.timedOut && result.code !== 255 && result.code !== null) return false;
  return cloudUnreachableOf(result) === "timeout";
}

/**
 * 跑一次；结论是超时、剩下的时间还够就再跑一次（只一次）。attempt 拿到的是这一次的看门狗毫秒数：
 * 不超过 perTryMs，也不超过剩下的总时间
 */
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

/**
 * 给一次人手点的动作用的执行器（见上）：每条 ssh 多等一会儿连上、超时再试一次，整段共用一个 45 秒的期限。
 * 只给能放心重跑的命令用（探测：只读的 shell、test -f、按内容哈希命名的助手上传、只读的助手 probe）
 */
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
 * 控制 socket 的路径：tmpdir 下按 uid 一个短目录，文件名是目标的哈希（目标可能很长，
 * unix socket 路径有限长，见文件头）。哈希的是整个地址（含端口）：只差端口的两台各用各的连接。目录权限 0700——socket 能被别人用就等于 ssh 身份借出去了。
 */
export function controlSocketPath(target: string, baseDir: string): string {
  const hash = createHash("sha256").update(target).digest("hex").slice(0, 16);
  return join(baseDir, `cm-${hash}`);
}

export function defaultControlDir(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "win32") return null; // Windows 的 OpenSSH 不支持 ControlMaster（Orca 同样跳过）
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "nouid";
  return join(tmpdir(), `orbita-ssh-${uid}`);
}

/** stdout / stderr 的收集上限：list 的输出是几十条摘要，16MB 绰绰有余；超了杀掉（对端疯了） */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export function createSystemSshExecutor(options?: { controlDir?: string | null }): SshExecutor {
  const controlDir = options?.controlDir === undefined ? defaultControlDir() : options.controlDir;
  if (controlDir !== null) mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  return (request) =>
    new Promise<SshExecResult>((resolve) => {
      const controlPath = controlDir === null ? null : controlSocketPath(request.target, controlDir);
      const child = spawn("ssh", [...buildSshArgs(request.target, controlPath, request.connectTimeoutS), request.command], {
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
        // spawn 本身失败（ENOENT：没有 ssh）：close 不一定再来，直接收尾
        spawnError = error.message;
        finish(null);
      });
      child.on("close", (code) => finish(code));
      child.stdin.on("error", () => undefined); // 远端早退时 stdin 写不进去会 EPIPE，忽略（结果看退出码）
      child.stdin.end(request.stdin ?? "");
    });
}

// ---------------------------------------------------------------------------
// 流式变体：长驻的远端命令（助手 follow），stdout 逐行回调，能主动 kill
// ---------------------------------------------------------------------------

export interface SshStreamRequest {
  target: string;
  /** 远端命令串（动态部分必须已用 quotePosix 包好） */
  command: string;
  /** 连上就写进 stdin 的字节（助手的请求行）；写完不关——stdin 一直开着，远端靠它的 EOF 发现对端没了 */
  stdin?: string;
  /** stdout 的每一个完整行（不含换行符）；半行攒到换行再给 */
  onLine: (line: string) => void;
  /** 进程退出（自己退、被 kill、spawn 失败都走这里，恰好一次） */
  onExit: (exit: SshStreamExit) => void;
}

export interface SshStreamExit {
  code: number | null;
  signal: string | null;
  /** stderr 尾部（最多 64KB），给离线原因分类用 */
  stderr: string;
  spawnError: string | null;
  /** 是我们 kill 的 */
  killed: boolean;
}

export interface SshStream {
  /** 关掉：先关 stdin（远端 follow 读到 EOF 当场退出），再 SIGTERM，3 秒不走再 SIGKILL。重入幂等 */
  kill: () => void;
}

export type SshStreamer = (request: SshStreamRequest) => SshStream;

/**
 * 流式连接的 ssh 参数：在一次性参数上加 ServerAliveInterval=15 / CountMax=3——网络静默断了
 * （休眠、换网）ssh 自己约 45 秒内发现并退出，不靠墙钟超时（Orca system-ssh-sftp-args.ts 同款口径：
 * 「keepalives detect dead peers without imposing a wall-clock limit」）。
 */
export function buildSshStreamArgs(target: string, controlPath: string | null): string[] {
  return ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", ...buildSshArgs(target, controlPath)];
}

/** 单行上限：follow 一批最多约 512KB，单个超大行（带图的工具结果）转义后也远小于此；超了当对端疯了 */
const MAX_STREAM_LINE_BYTES = 128 * 1024 * 1024;
const STREAM_STDERR_TAIL = 64 * 1024;
const KILL_GRACE_MS = 3000;

/** 应用退出时还活着的流式子进程：一个不落地杀掉（主进程被正常退出也不留 ssh 子进程） */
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
 * 起一个长驻子进程并逐行回调 stdout（系统 ssh 与测试台共用这一份，测试走的就是生产的分行与 kill 逻辑）。
 *
 * stdin 一直开着、除了开头那一段请求（request.stdin）不再写：远端 follow 靠「stdin 读到 EOF」知道对端没了（ssh 没有 TTY 时远端收不到
 * SIGHUP）。本机这端不论怎么没的——我们 kill、Orbita 正常退出、主进程崩溃——管道写端都会关，
 * ssh 把 EOF 转给远端，远端 follow 当场退出。
 */
export function spawnLineStream(
  file: string,
  args: readonly string[],
  options: SpawnOptions,
  request: Pick<SshStreamRequest, "onLine" | "onExit" | "stdin">,
): SshStream {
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
    return { kill: () => undefined };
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
    // 子进程没了：两端管道一并关掉（测试台里 sh 被杀后孙进程还拿着 stdout，关掉它让孙进程写即 EPIPE）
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
  child.stdin?.on("error", () => undefined); // 远端早退时写端 EPIPE：结果看退出
  if (request.stdin !== undefined && request.stdin !== "") child.stdin?.write(request.stdin);
  child.on("error", (error) => {
    spawnError = error.message;
    finish(null, null);
  });
  // close 要等所有持有 stdio 的进程都退（测试台里 sh 被杀后孙进程还拿着 stdout）：exit 之后最多再等
  // 300ms 把管道里剩下的行读完，到点强收
  child.on("close", (code, signal) => finish(code, signal));
  child.on("exit", (code, signal) => {
    setTimeout(() => finish(code, signal), 300).unref();
  });
  return { kill };
}

export function createSystemSshStreamer(options?: { controlDir?: string | null }): SshStreamer {
  const controlDir = options?.controlDir === undefined ? defaultControlDir() : options.controlDir;
  if (controlDir !== null) mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  return (request) => {
    const controlPath = controlDir === null ? null : controlSocketPath(request.target, controlDir);
    return spawnLineStream("ssh", [...buildSshStreamArgs(request.target, controlPath), request.command], {}, request);
  };
}
