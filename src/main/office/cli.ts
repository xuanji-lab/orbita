/**
 * OfficeCLI 的定位与调用层 —— **纯模块**（不 import electron，可被 `node --test` 直接加载）。
 *
 * 定位顺序（先到先得，每一条都过 `--version` 验活，验不过就当下一条）：
 *   1. 设置里的显式路径（`settings.officeCliPath`）——装在非常规位置的人用；
 *   2. 环境变量 `ORBITA_OFFICECLI`（兼容分发 PR 的 `ORBIT_OFFICECLI_PATH`）——
 *      验收 / 排障时换一份二进制，不改设置；
 *   3. 打包资源 **`resources/bin/officecli/officecli[.exe]`**（随包分发，独立子目录——
 *      `resources/bin` 本身会被挂进 agent 的 PATH 给 rg/fd 用，officecli 放根目录就等于
 *      「挂了 PATH」，模型能直接 `officecli open/install` 绕过我们的约束）；
 *      旧构建的 `resources/bin/officecli[.exe]` 作为回退；
 *   4. 开发态 **`build/bin/<platform>-<arch>/officecli/officecli[.exe]`**，旧布局回退；
 *   5. 常见安装目录（用户自己装的）。
 *
 * **不挂进 agent 的 PATH**（与 rg / fd 相反）：一旦挂上去，模型可以在 bash 里随手
 * `officecli open`（起 resident）、`officecli install`（自更新），绕过我们「只用 batch /
 * 15 秒超时 / 禁 resident」的约束。只经我们自己的工具用绝对路径调。
 *
 * 调用纪律：`spawn(bin, argv)` 不过 shell（参数里的路径 / 属性值不会被当成命令）；
 * 超时**杀整个进程树**（Windows 用 `taskkill /T /F`，POSIX 用进程组），否则 officecli
 * 拉起的子进程会漏在后台。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  OFFICE_BATCH_TIMEOUT_MS,
  OFFICE_HTML_MAX_BYTES,
  OFFICE_PROBE_TIMEOUT_MS,
  OFFICE_READ_TIMEOUT_MS,
  OFFICE_RENDER_TIMEOUT_MS,
  type OfficeBinSource,
  type OfficeProbeAttempt,
  type OfficeRenderFailure,
  type OfficeUnavailableReason,
} from "../../shared/office.ts";

/** 一个候选：路径 + 来源（错误信息里要说清「试过哪儿」） */
export interface OfficeCandidate {
  path: string;
  source: OfficeBinSource;
}

/** 一次命令的结果（超时 / 超限都走这里，`timedOut` / `overflow` 各自说明发生了什么） */
export interface OfficeRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
  /**
   * 超限被杀：哪条流越过了上限、上限是多少（null = 没超限）。
   * 超限的那条流**不保留内容**——半截输出既不能解析，也不该进 IPC。
   */
  overflow: { stream: "stdout" | "stderr"; limitBytes: number } | null;
  /** 读到的 stdout 原始字节数（超限时用它说清「实际超过多少」） */
  stdoutBytes: number;
}

/** stderr 只用来报错，64 KB 已经很宽（实测失败信息都在几百字节内） */
export const OFFICE_STDERR_MAX_BYTES = 64 * 1024;

/**
 * 子进程的环境：**必须加 `OFFICECLI_NO_AUTO_RESIDENT=1`**。
 *
 * 实测（1.0.158，Windows）：`view html` 与 `batch` 跑完都会留下一个
 * `officecli-win-x64.exe __resident-serve__ "<file>"` 常驻进程，它持有文件句柄——
 * 后果是「回退」的 rename 撞 EPERM、文件删不掉、进程越积越多。这正是红线里
 * 「禁 resident」要防的东西，而上游为此留了一个开关（help 里没写，二进制里有）。
 * 关掉之后 view / batch 跑完即退，不留进程、不占句柄。
 *
 * 另外必须加 `OFFICECLI_SKIP_UPDATE=1` 与 `OFFICECLI_NO_AUTO_INSTALL=1`（macOS 1.0.158 实测）：
 * 二进制默认 `autoUpdate: true`，首次运行就在后台把自己换成最新版（本机 1.0.158 → 1.0.163，
 * sha256 随之变掉），并在 `~/.officecli/` 写配置与状态目录。后果是 fetch 脚本钉死的版本与 sha256
 * 校验形同虚设（跑起来的不是审过的那份），还会往应用数据目录之外写文件。两个开关都是二进制里的
 * 环境变量（help 里没写）；设上之后不检查更新、不自动安装，不写 `~/.officecli`。
 *
 * 注意：**不把 officecli 挂进 PATH**（与 rg / fd 相反），所以这里只给环境，
 * 不让模型在 bash 里直接调它。
 */
export function officeChildEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    OFFICECLI_NO_AUTO_RESIDENT: "1",
    OFFICECLI_SKIP_UPDATE: "1",
    OFFICECLI_NO_AUTO_INSTALL: "1",
  };
}

/** 注入点：测试用它换掉真的 spawn（生产用 runOfficeCli） */
export type OfficeRunner = (
  bin: string,
  args: readonly string[],
  options: { timeoutMs?: number; maxBytes?: number; stderrMaxBytes?: number; stdin?: string },
) => Promise<OfficeRunResult>;

/** 可执行文件名（Windows 带 .exe） */
export function officeCliFileName(platform: string): string {
  return platform === "win32" ? "officecli.exe" : "officecli";
}

/**
 * 常见安装目录（用户自己装的兜底）。**只列几个确定的**，不做 PATH 探测：
 * GUI 应用的 PATH 往往不含用户 shell 里的目录，扫出来的是错的东西还很难解释。
 */
export function commonOfficeCliDirs(input: {
  platform: string;
  home?: string;
  env?: Record<string, string | undefined>;
}): string[] {
  const env = input.env ?? {};
  const home = input.home ?? homedir();
  const exe = officeCliFileName(input.platform);
  if (input.platform === "win32") {
    const localAppData = env["LOCALAPPDATA"] ?? join(home, "AppData", "Local");
    const programFiles = env["ProgramFiles"] ?? "C:\\Program Files";
    return [
      join(localAppData, "Programs", "officecli", exe),
      join(localAppData, "OfficeCLI", exe),
      join(programFiles, "OfficeCLI", exe),
    ];
  }
  if (input.platform === "darwin") {
    return [
      "/opt/homebrew/bin/officecli",
      "/usr/local/bin/officecli",
      join(home, ".local", "bin", "officecli"),
      join(home, "bin", "officecli"),
    ];
  }
  return [
    "/usr/local/bin/officecli",
    "/usr/bin/officecli",
    join(home, ".local", "bin", "officecli"),
    join(home, "bin", "officecli"),
  ];
}

/** 按定位顺序列出候选（重复路径只留第一个来源；空串当作没设） */
export function officeCliCandidates(input: {
  settingsPath?: string | undefined;
  env?: string | undefined;
  packaged: boolean;
  resourcesPath: string;
  appPath: string;
  platform: string;
  arch: string;
  home?: string;
  envVars?: Record<string, string | undefined>;
}): OfficeCandidate[] {
  const exe = officeCliFileName(input.platform);
  const seen = new Set<string>();
  const out: OfficeCandidate[] = [];
  const push = (path: string, source: OfficeBinSource): void => {
    const trimmed = path.trim();
    if (trimmed === "" || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push({ path: trimmed, source });
  };
  if (typeof input.settingsPath === "string") push(input.settingsPath, "settings");
  if (typeof input.env === "string") push(input.env, "env");
  if (input.packaged) {
    // 新布局优先：独立子目录（不随 resources/bin 挂 PATH）；旧布局回退（已装的旧版本）
    push(join(input.resourcesPath, "bin", "officecli", exe), "packaged");
    push(join(input.resourcesPath, "bin", exe), "packaged");
  }
  const devRoot = join(input.appPath, "build", "bin", `${input.platform}-${input.arch}`);
  push(join(devRoot, "officecli", exe), "dev");
  push(join(devRoot, exe), "dev");
  for (const path of commonOfficeCliDirs({ platform: input.platform, home: input.home, env: input.envVars })) {
    push(path, "common");
  }
  return out;
}

/** `--version` 的输出里取版本号（"1.0.158" / "officecli 1.0.158" 都认）；认不出返回 null */
export function parseOfficeVersion(stdout: string): string | null {
  const match = /\b(\d+\.\d+\.\d+)\b/.exec(stdout);
  return match === null ? null : (match[1] as string);
}

/**
 * 跑一条 officecli 命令。超时分档（见 shared/office.ts 的四个常量：验活 15 s，
 * 读 / 渲染 / 批写各 60 s——实测同类命令能在 0.3–24 s 之间跳，15 s 会误杀正常调用），
 * 到点按进程树杀；stdout / stderr 各封顶（stdout 默认 32 MB，stderr 64 KB），
 * 按**原始字节**累计，超了就杀并按结构化 `overflow` 报（一个把内存吃干的输出不该进 IPC）。
 *
 * 中文必须用流式解码：pipe 的 chunk 边界是任意的（一个 3 字节的汉字可能被切在
 * 两个 chunk 里），`chunk.toString("utf8")` 会把它解成 U+FFFD，攒起来的正文就成了乱码。
 * `StringDecoder` 会留住不完整的尾字节，`end()` 在收尾时把残渣 flush 出来。
 */
export function runOfficeCli(
  bin: string,
  args: readonly string[],
  options: { timeoutMs?: number; maxBytes?: number; stderrMaxBytes?: number; stdin?: string } = {},
): Promise<OfficeRunResult> {
  const timeoutMs = options.timeoutMs ?? OFFICE_READ_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
  const stderrMaxBytes = options.stderrMaxBytes ?? OFFICE_STDERR_MAX_BYTES;
  return new Promise<OfficeRunResult>((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let overflow: OfficeRunResult["overflow"] = null;
    let stdoutDropped = false;
    let stderrDropped = false;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    /** 杀了还不退时的兜底计时器：close 事件没来也要兑现 promise，工具不能永远挂着 */
    let force: ReturnType<typeof setTimeout> | null = null;
    // POSIX 下独立进程组：杀的时候连带子进程；Windows 走 taskkill /T
    const child = spawn(bin, [...args], {
      windowsHide: true,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: officeChildEnv(),
    });
    const killTree = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, shell: false });
        killer.on("error", () => undefined);
      } else {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // 进程已经没了
          }
        }
      }
    };
    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (force !== null) clearTimeout(force);
      // flush 解码器里剩下的半截 UTF-8 序列（超限清空的那条流不再补）
      if (!stdoutDropped) stdout += stdoutDecoder.end();
      if (!stderrDropped) stderr += stderrDecoder.end();
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - started, timedOut, overflow, stdoutBytes });
    };
    /** 超时 / 输出超限：先杀树，2 秒还没 close 就自己收尾（taskkill 也可能失败） */
    const abort = (): void => {
      killTree();
      if (force === null) force = setTimeout(() => settle(null), 2_000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (overflow !== null) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) {
        overflow = { stream: "stdout", limitBytes: maxBytes };
        stdout = "";
        stdoutDropped = true;
        abort();
        return;
      }
      stdout += stdoutDecoder.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (overflow !== null) return;
      stderrBytes += chunk.length;
      if (stderrBytes > stderrMaxBytes) {
        overflow = { stream: "stderr", limitBytes: stderrMaxBytes };
        stderr = "";
        stderrDropped = true;
        abort();
        return;
      }
      stderr += stderrDecoder.write(chunk);
    });
    child.on("error", (cause: Error) => {
      stderr = `${stderr}${cause.message}`;
      settle(null);
    });
    child.on("close", (code) => settle(code ?? null));
    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin, "utf8");
    } else {
      child.stdin?.end();
    }
  });
}

/**
 * 逐条验活，返回第一个 `--version` 跑得通的候选。
 * 全部失败时回**结构化原因**（试过哪些路径、各自为什么不行），不抛异常——「没装」是
 * 正常状态。句子由 renderer 按界面语言拼（英文界面曾在底部提示条里露出整句中文）。
 */
export async function resolveOfficeCli(
  candidates: readonly OfficeCandidate[],
  run: OfficeRunner,
): Promise<{ ok: true; candidate: OfficeCandidate; version: string } | { ok: false; failure: OfficeUnavailableReason }> {
  const attempts: OfficeProbeAttempt[] = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) {
      attempts.push({ path: candidate.path, why: "missing" });
      continue;
    }
    const result = await run(candidate.path, ["--version"], { timeoutMs: OFFICE_PROBE_TIMEOUT_MS });
    const version = parseOfficeVersion(result.stdout);
    if (result.code === 0 && version !== null) return { ok: true, candidate, version };
    attempts.push(result.timedOut ? { path: candidate.path, why: "timeout" } : { path: candidate.path, why: "exit", exit: result.code });
  }
  return {
    ok: false,
    failure: attempts.length === 0 ? { code: "no-candidates" } : { code: "all-failed", attempts },
  };
}

/**
 * `view <file> html` → HTML 字符串。**只认 html 模式**（screenshot / pdf 都不走这里：
 * 前者要外部浏览器，后者是给人看的成品）。失败回原因码 + 事实（数字 / 引擎原话），
 * 句子在 renderer 拼，交给面板降级。
 *
 * **不加 `--json`**：实测 html 模式直接把文档写到 stdout，而 `--json` 会把整份 HTML
 * 再转义一遍（体积翻倍、还要多解一层）。
 */
export async function renderOfficeHtml(
  bin: string,
  file: string,
  run: OfficeRunner,
): Promise<{ ok: true; html: string; elapsedMs: number } | { ok: false; failure: OfficeRenderFailure }> {
  // 读的时候就把上限交给 runner：8 MB 之后的字节不必再收进内存
  const result = await run(bin, ["view", file, "html"], {
    timeoutMs: OFFICE_RENDER_TIMEOUT_MS,
    maxBytes: OFFICE_HTML_MAX_BYTES,
  });
  const limitMegabytes = Math.round(OFFICE_HTML_MAX_BYTES / 1024 / 1024);
  if (result.overflow !== null && result.overflow.stream === "stdout") {
    return {
      ok: false,
      failure: {
        code: "html-too-large",
        megabytes: Math.max(limitMegabytes + 1, Math.ceil(result.stdoutBytes / 1024 / 1024)),
        limitMegabytes,
      },
    };
  }
  if (result.timedOut) {
    return { ok: false, failure: { code: "render-timeout", seconds: Math.round(OFFICE_RENDER_TIMEOUT_MS / 1000) } };
  }
  if (result.overflow !== null) {
    // stderr 超限（引擎刷了几十 KB 的错误日志）：不是 HTML 太大，按渲染中止报
    return {
      ok: false,
      failure: {
        code: "render-stderr-too-large",
        limitKilobytes: Math.round(result.overflow.limitBytes / 1024),
      },
    };
  }
  const html = result.stdout;
  if (result.code !== 0) {
    return {
      ok: false,
      failure: {
        code: "render-failed",
        exit: result.code,
        output: (result.stderr || result.stdout).trim().slice(0, 300),
      },
    };
  }
  if (!/^\s*<(!doctype|html)/i.test(html)) {
    return { ok: false, failure: { code: "render-no-html", preview: html.slice(0, 120) } };
  }
  return { ok: true, html, elapsedMs: result.elapsedMs };
}

/**
 * `get <file> <path> --depth <n>` → 纯文本（agent 的 read_office 用）。
 * 失败文本只给模型看，写英文：它不是产品文案，不走 messages（与 office/agent.ts 同）。
 */
export async function getOfficeText(
  bin: string,
  file: string,
  path: string,
  depth: number,
  run: OfficeRunner,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const result = await run(bin, ["get", file, path, "--depth", String(depth)], { timeoutMs: OFFICE_READ_TIMEOUT_MS });
  if (result.overflow !== null) {
    return { ok: false, error: `OfficeCLI output exceeded ${result.overflow.limitBytes} bytes on ${result.overflow.stream} and was killed` };
  }
  if (result.timedOut) return { ok: false, error: `OfficeCLI read timed out after ${Math.round(OFFICE_READ_TIMEOUT_MS / 1000)} seconds` };
  if (result.code !== 0) {
    return { ok: false, error: `OfficeCLI read failed (exit ${String(result.code)}): ${(result.stderr || result.stdout).trim().slice(0, 300)}` };
  }
  return { ok: true, text: result.stdout };
}

/**
 * `batch <file> --json --commands <json>`（standalone = 一次 open/save）。
 * `bestEffort` 只给「读旧值」那条用：读不改盘，一项读失败不该把整批回滚掉；
 * 真正的写批次用默认 atomic。
 */
export async function runOfficeBatch(
  bin: string,
  file: string,
  items: readonly unknown[],
  run: OfficeRunner,
  options: { bestEffort?: boolean } = {},
): Promise<OfficeRunResult & { argv: string[] }> {
  const argv = [
    "batch",
    file,
    "--json",
    // 命令走 stdin 而不是 argv：Windows 的 argv 长度上限（32K）+ 中文属性值转义都更安全
    "--input",
    "-",
    ...(options.bestEffort === true ? ["--best-effort"] : []),
  ];
  const result = await run(bin, argv, {
    timeoutMs: OFFICE_BATCH_TIMEOUT_MS,
    stdin: JSON.stringify(items),
  });
  return { ...result, argv };
}

