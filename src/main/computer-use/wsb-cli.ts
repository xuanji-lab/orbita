/**
 * Windows Sandbox CLI 适配层（PR3 可靠性与恢复）。
 *
 * Windows 11 24H2 起 WSB 带了一套命令行（`wsb.exe`），能 list / StopSandbox / ConnectToSandbox /
 * ShareFolder / Execute（版本 0.8.114.0 的文档写法，内部仍叫 stop/connect/share/exec）；
 * 旧版本没有。**不能假设它在**：探测不到就退回现有的 `.wsb` + PID 路径，行为与改之前一致。
 *
 * 三条纪律（与这个仓的进程纪律同源）：
 *   1. **只按 CLI 返回的 id 操作**，绝不按镜像名 / 进程名杀——`StopSandbox --id <id>` 的 id 来自
 *      `wsb list`，与「用户自己的另一只沙箱」区分得开；
 *   2. 任何失败都转成**可诊断的错误**（命令、退出码、stderr 首行、超时），不吞成「没有响应」；
 *   3. 探测失败是**正常态**（旧系统 / 没装），不是异常——`available:false` + 原因，调用方回退。
 *
 * 本文件不 import electron；命令执行是注入的（测试给假 run，不真起 wsb.exe）。
 */
import { execFile } from "node:child_process";

export type WsbCliCommand = "list" | "stop" | "connect" | "share" | "exec";

export interface WsbCommandResult {
  stdout: string;
  stderr: string;
  /** null = 进程被信号终止 / 超时 */
  exitCode: number | null;
  /** 超时（命令被我们打断）：与「非零退出」分开说，下一步不一样 */
  timedOut: boolean;
  /** 启动失败（ENOENT 等）的原因；有它时 stdout/stderr 通常为空 */
  spawnError?: string;
}

export type WsbCliRun = (args: string[], timeoutMs: number) => Promise<WsbCommandResult>;

/** 一个沙箱实例（CLI 视角）。只有 id 是必需的，名字/状态有就带上（日志用） */
export interface WsbInstance {
  id: string;
  name?: string;
  state?: string;
}

export interface WsbCliProbe {
  available: boolean;
  /** `--help` / `--version` 里能读到的版本描述（读不到 = ""） */
  version: string;
  commands: WsbCliCommand[];
  /** available=false 时给人看的原因 */
  reason: string | null;
}

const ALL_COMMANDS: readonly WsbCliCommand[] = ["list", "stop", "connect", "share", "exec"];

/**
 * 控制器只用这一个面（结构类型）：单测注入假件不必构造整个 class（class 有私有字段，
 * 不是结构可替换的）。生产传 `WsbCli` 本身。
 */
export interface WsbCliPort {
  probe(): Promise<WsbCliProbe>;
  supports(command: WsbCliCommand): boolean;
  list(): Promise<WsbInstance[]>;
  stop(id: string): Promise<void>;
  connect(id: string): Promise<void>;
  share(
    id: string,
    hostPath: string,
    options?: { sandboxPath?: string; allowWrite?: boolean },
  ): Promise<void>;
  exec(
    id: string,
    command: string,
    runAs: WsbRunAs,
    options?: { workingDirectory?: string },
  ): Promise<{ stdout: string; stderr: string }>;
}

/** `Execute -r/--run-as` 的两个合法值（按 24H2 的真实 CLI 文档） */
export type WsbRunAs = "ExistingLogin" | "System";

/** CLI 失败：消息已经是可以直接展示 / 记日志的一句人话（不含令牌类内容） */
export class WsbCliError extends Error {
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;

  constructor(command: string, message: string, options: { exitCode?: number | null; timedOut?: boolean } = {}) {
    super(message);
    this.name = "WsbCliError";
    this.command = command;
    this.exitCode = options.exitCode ?? null;
    this.timedOut = options.timedOut ?? false;
  }
}

/**
 * help 里的真实子命令写法（本机 wsb.exe 0.8.114.0 核对）→ 内部的稳定能力名。
 * 内部名不动（控制器只认 stop/list），但调用 argv 必须用文档写法：
 * `StopSandbox --id <id>` / `ConnectToSandbox --id <id>` / `ShareFolder ...` / `Execute ...`。
 * 旧版只有小写 stop / connect / share / exec 的写法也一并认（能力探测才是回退的闸门）。
 */
const HELP_ALIASES: Readonly<Record<WsbCliCommand, readonly string[]>> = {
  list: ["list"],
  stop: ["stopsandbox", "stop"],
  connect: ["connecttosandbox", "connect"],
  share: ["sharefolder", "share"],
  exec: ["execute", "exec"],
};

/** 从 help / version 文本里认能力。命令名按**整词**匹配（`list` 不能命中 `listen`） */
export function parseWsbHelp(text: string): { version: string; commands: WsbCliCommand[] } {
  const lower = text.toLowerCase();
  const commands = ALL_COMMANDS.filter((command) =>
    HELP_ALIASES[command].some((alias) =>
      new RegExp(`(^|[^a-z0-9_-])${alias}([^a-z0-9_-]|$)`, "i").test(lower),
    ),
  );
  // 版本：优先 "version x.y[.z]"，其次第一个独立版本号（真实输出是 `wsb 0.8.114.0`）
  const explicit = /version\s+([0-9]+(?:\.[0-9]+)+)/i.exec(text);
  const bare = /\b([0-9]+\.[0-9]+(?:\.[0-9]+)+)\b/.exec(text);
  return { version: explicit?.[1] ?? bare?.[1] ?? "", commands };
}

/** `wsb list` 输出里的实例 id 形状（24H2 实测：每行一个裸 UUID） */
const SANDBOX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `wsb list` 的输出解析。真实形态是**每行一个裸 UUID**；JSON 形态保留给未来版本。
 * 只接受 UUID 形状的 token：别的行（表头 / 说明 / 错误文本）一律跳过——
 * 宁可让调用方回退到 PID 路径，也不能把一个说明行当成 id 去 StopSandbox。
 */
export function parseWsbList(text: string): WsbInstance[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const rows = Array.isArray(parsed) ? parsed : [];
      const instances: WsbInstance[] = [];
      for (const row of rows) {
        if (typeof row === "string" && row.trim() !== "") {
          instances.push({ id: row.trim() });
          continue;
        }
        if (typeof row !== "object" || row === null) continue;
        const record = row as Record<string, unknown>;
        const id = record["id"] ?? record["Id"] ?? record["name"] ?? record["Name"];
        if (typeof id !== "string" || id.trim() === "") continue;
        const name = record["name"] ?? record["Name"];
        const state = record["state"] ?? record["State"];
        instances.push({
          id: id.trim(),
          ...(typeof name === "string" && name !== "" ? { name } : {}),
          ...(typeof state === "string" && state !== "" ? { state } : {}),
        });
      }
      return instances;
    } catch {
      // 不是合法 JSON：退回逐行解析（有的版本打表）
    }
  }
  const instances: WsbInstance[] = [];
  for (const line of text.split(/\r?\n/)) {
    const clean = line.trim();
    if (clean === "") continue;
    const token = clean.split(/\s+/)[0];
    if (token === undefined || !SANDBOX_ID.test(token)) continue;
    instances.push({ id: token, ...(clean === token ? {} : { name: clean }) });
  }
  return instances;
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== "");
  return line ?? "";
}

const DEFAULT_TIMEOUT_MS = 8_000;

/**
 * CLI 适配器。一个实例缓存探测结果（`wsb.exe` 在不在、支持哪些命令在一次应用生命周期里
 * 不会变），命令本身每次都真跑。
 */
export class WsbCli implements WsbCliPort {
  private readonly run: WsbCliRun;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private probeCache: WsbCliProbe | null = null;

  constructor(options: { run: WsbCliRun; platform?: NodeJS.Platform; timeoutMs?: number }) {
    this.run = options.run;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get capabilities(): readonly WsbCliCommand[] {
    return this.probeCache?.commands ?? [];
  }

  supports(command: WsbCliCommand): boolean {
    return this.probeCache !== null && this.probeCache.available && this.probeCache.commands.includes(command);
  }

  /** 探测：非 Windows / 起不来 / 认不出命令 = available:false（附原因），永不抛 */
  async probe(): Promise<WsbCliProbe> {
    if (this.probeCache !== null) return this.probeCache;
    if (this.platform !== "win32") {
      this.probeCache = {
        available: false,
        version: "",
        commands: [],
        reason: "Windows Sandbox CLI 只在 Windows 上存在",
      };
      return this.probeCache;
    }
    const help = await this.run(["--help"], this.timeoutMs).catch(
      (cause: unknown): WsbCommandResult => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        spawnError: cause instanceof Error ? cause.message : String(cause),
      }),
    );
    const text = `${help.stdout}\n${help.stderr}`;
    const parsed = parseWsbHelp(text);
    const available = help.spawnError === undefined && parsed.commands.length > 0;
    this.probeCache = {
      available,
      version: parsed.version,
      commands: available ? parsed.commands : [],
      reason: available
        ? null
        : help.spawnError !== undefined
          ? `无法启动 wsb.exe：${help.spawnError}`
          : help.timedOut
            ? `wsb.exe --help 超时（${this.timeoutMs}ms）`
            : `wsb.exe --help 退出码 ${help.exitCode ?? "未知"}，且输出里没有可识别的命令`,
    };
    return this.probeCache;
  }

  async list(): Promise<WsbInstance[]> {
    const result = await this.call("list", ["list"]);
    return parseWsbList(result.stdout);
  }

  /** 只按 CLI 返回的 id 停；id 为空直接拒（不能变成「停掉默认那只」） */
  async stop(id: string): Promise<void> {
    if (id.trim() === "") throw new WsbCliError("stop", "wsb StopSandbox 需要一个非空的沙箱 id");
    await this.call("stop", ["StopSandbox", "--id", id]);
  }

  async connect(id: string): Promise<void> {
    if (id.trim() === "") throw new WsbCliError("connect", "wsb ConnectToSandbox 需要一个非空的沙箱 id");
    await this.call("connect", ["ConnectToSandbox", "--id", id]);
  }

  /**
   * 把宿主目录共享进**指定**沙箱。id 必须给——真实 CLI 的 ShareFolder 没有「默认那只」。
   * `sandboxPath` 只在显式给了时才传（按文档是可选项）；`allowWrite` 默认不传 = 只读。
   */
  async share(
    id: string,
    hostPath: string,
    options: { sandboxPath?: string; allowWrite?: boolean } = {},
  ): Promise<void> {
    if (id.trim() === "") throw new WsbCliError("share", "wsb ShareFolder 需要一个非空的沙箱 id");
    if (hostPath.trim() === "") throw new WsbCliError("share", "wsb ShareFolder 需要一个非空的宿主路径");
    const args = ["ShareFolder", "--id", id, "--host-path", hostPath];
    if (options.sandboxPath !== undefined && options.sandboxPath !== "") {
      args.push("--sandbox-path", options.sandboxPath);
    }
    if (options.allowWrite === true) args.push("--allow-write");
    await this.call("share", args);
  }

  /**
   * 在指定沙箱里执行一条命令（字符串，按 CLI 原样传）。`runAs` 是文档要求的必填项
   * （ExistingLogin / System），必须由调用方明确选，不隐式默认为 System。
   */
  async exec(
    id: string,
    command: string,
    runAs: WsbRunAs,
    options: { workingDirectory?: string } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    if (id.trim() === "") throw new WsbCliError("exec", "wsb Execute 需要一个非空的沙箱 id");
    if (command.trim() === "") throw new WsbCliError("exec", "wsb Execute 需要一条非空的命令");
    if (runAs !== "ExistingLogin" && runAs !== "System") {
      throw new WsbCliError("exec", `wsb Execute 的 run-as 只认 ExistingLogin / System，实得 ${String(runAs)}`);
    }
    const args = ["Execute", "--id", id, "--command", command, "--run-as", runAs];
    if (options.workingDirectory !== undefined && options.workingDirectory !== "") {
      args.push("--working-directory", options.workingDirectory);
    }
    const result = await this.call("exec", args);
    return { stdout: result.stdout, stderr: result.stderr };
  }

  /** 跑一条命令并把失败翻译成可诊断错误（超时 / 非零退出 / 起不来三种分开说） */
  private async call(command: WsbCliCommand, args: string[]): Promise<WsbCommandResult> {
    const result = await this.run(args, this.timeoutMs).catch(
      (cause: unknown): WsbCommandResult => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        spawnError: cause instanceof Error ? cause.message : String(cause),
      }),
    );
    const shown = `wsb ${args.join(" ")}`;
    if (result.spawnError !== undefined) {
      throw new WsbCliError(command, `Windows Sandbox CLI 无法执行（${shown}）：${result.spawnError}`);
    }
    if (result.timedOut) {
      throw new WsbCliError(command, `Windows Sandbox CLI 超时（${shown}，${this.timeoutMs}ms）`, {
        timedOut: true,
      });
    }
    if (result.exitCode !== 0) {
      const detail = firstLine(result.stderr) || firstLine(result.stdout) || "（没有输出）";
      throw new WsbCliError(command, `Windows Sandbox CLI 失败（${shown}）：退出码 ${result.exitCode ?? "未知"}；${detail}`, {
        exitCode: result.exitCode,
      });
    }
    return result;
  }
}

/**
 * 生产用的执行器：execFile + windowsHide，超时按 killed 标记区分。**不做 shell 拼接**，
 * 参数原样进 argv（路径里有空格 / 引号也不会变形）。
 */
export function createWsbCliRunner(
  exePath = "wsb.exe",
): WsbCliRun {
  return (args: string[], timeoutMs: number) =>
    new Promise<WsbCommandResult>((resolve) => {
      let timedOut = false;
      const child = execFile(
        exePath,
        args,
        { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ stdout, stderr, exitCode: 0, timedOut: false });
            return;
          }
          const err = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
          if (err.code === "ENOENT") {
            resolve({ stdout, stderr, exitCode: null, timedOut: false, spawnError: "找不到 wsb.exe" });
            return;
          }
          timedOut = timedOut || err.killed === true;
          resolve({
            stdout,
            stderr,
            exitCode: typeof err.code === "number" ? err.code : null,
            timedOut,
          });
        },
      );
      child.on("error", (cause: Error) => {
        resolve({ stdout: "", stderr: "", exitCode: null, timedOut: false, spawnError: cause.message });
      });
    });
}
