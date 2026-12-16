/**
 * microsandbox（msb）的宿主侧边界：路径、只读探测、命令运行器。
 *
 * **不 import electron**：`node --test` 直接跑。应用数据目录由调用方传入（index.ts 用 app.getPath），
 * 单测可以用临时目录。所有命令都显式带 `MSB_HOME`，**不写系统 PATH、不装服务、不提权**。
 *
 * 红线：这个文件里没有任何「按进程名杀」的路径；停实例只走 `msb stop <name>` /
 * `msb remove --force <name>`，由 msb 自己按实例名收进程。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 模板 manifest 的落点（相对 MSB_HOME）。构建脚本与运行时读同一份。 */
export const MICROSANDBOX_TEMPLATE_NAME = "orbita-linux-desktop";
export const MICROSANDBOX_TEMPLATE_MANIFEST = path.join("templates", MICROSANDBOX_TEMPLATE_NAME, "manifest.json");

/** Phase 0 实测可用的 msb 版本；模板 manifest 会记录实际版本，不盲信这个常量 */
export const MICROSANDBOX_KNOWN_VERSION = "0.8.5";

export interface MicrosandboxPaths {
  /** 应用数据目录下的 microsandbox 根（二进制与 MSB_HOME 都在它下面） */
  root: string;
  /** 运行时状态目录（msb 的 sandboxes/snapshots/cache） */
  home: string;
  /** 用户放置 msb.exe + libkrunfw.dll 的目录 */
  binDir: string;
  msb: string;
  libkrunfw: string;
  templatesDir: string;
  templateManifest: string;
}

/**
 * 路径解析。默认（Windows）：`%APPDATA%\orbita\microsandbox`。
 * 两个环境变量只给诊断/冒烟用：
 *   ORBITA_MSB_PATH     直接指定 msb.exe（Phase 0 的只读二进制就在工作台里）
 *   ORBITA_MSB_HOME     指定运行时状态目录
 * 产品路径**不**依赖环境变量：用户在设置页按提示放进 bin 目录即可。
 *
 * **ORBITA_MSB_HOME 是整套隔离，不只是 msb 的 home**：`root`（Registry `instances.json`、
 * `diagnostics.jsonl` 的落点）与模板目录一起跟到那个目录。只改 `home` 的话，验收 / 冒烟会话
 * 仍然会把实例记录与诊断写进产品的 `%APPDATA%\orbita\microsandbox`——两个进程各写一份
 * 对账结论，界面上就会出现「我没建过这台」的行（2026-12-13 验收：产品目录被别的会话写脏）。
 * `bin` 仍留在产品根下：环境变量只换状态目录，不替用户搬二进制。
 */
export function microsandboxPaths(
  overrides: { appDataDir?: string; env?: NodeJS.ProcessEnv } = {},
): MicrosandboxPaths {
  const env = overrides.env ?? process.env;
  const appData = overrides.appDataDir ?? env.APPDATA ?? path.join(env.USERPROFILE ?? "", "AppData", "Roaming");
  const productRoot = path.join(appData, "orbita", "microsandbox");
  const isolatedHome = nonEmpty(env.ORBITA_MSB_HOME);
  const home = isolatedHome ?? path.join(productRoot, "msb-home");
  const root = isolatedHome ?? productRoot;
  const binDir = path.join(productRoot, "bin");
  const isolatedMsb = nonEmpty(env.ORBITA_MSB_PATH);
  const msb = isolatedMsb ?? path.join(binDir, "msb.exe");
  const templateManifest = path.join(home, MICROSANDBOX_TEMPLATE_MANIFEST);
  return {
    root,
    home,
    binDir,
    msb,
    libkrunfw: path.join(path.dirname(msb), "libkrunfw.dll"),
    templatesDir: path.join(home, "templates"),
    templateManifest,
  };
}

/** 环境变量里的空串 / 全空白按「没设」处理（PowerShell 里 `$env:X=""` 是常见写法） */
function nonEmpty(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export interface MsbResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  /** 超时被杀时为 true（并且 ok=false） */
  timedOut: boolean;
  ms: number;
}

export interface MsbRunOptions {
  timeoutMs?: number;
  /** 覆盖 MSB_HOME（缺省用 paths.home；探测时可能先没有目录） */
  home?: string;
  /** 给 `msb exec` 之类的命令喂 stdin（只用于确定性脚本；不喂密码） */
  input?: string | Buffer;
}

/** 可注入的运行器：单测不 spawn 真 msb，生产用真实现 */
export interface MsbRunner {
  run(args: readonly string[], options?: MsbRunOptions): Promise<MsbResult>;
}

export interface DefaultMsbRunnerOptions {
  msbPath: string;
  home: string;
  /** 单条命令的缺省上限；模板构建这种长命令由调用方显式传更大的值 */
  timeoutMs?: number;
}

/**
 * 真运行器。`spawn` 而不是 `exec`：参数不过 shell，实例名 / 路径里的空格与引号不会被二次解释。
 * stdout/stderr 各留 1 MB（msb 的模板构建输出可能很长；截断后仍保留尾部，失败时能看到原因）。
 */
export function createMsbRunner(options: DefaultMsbRunnerOptions): MsbRunner {
  const limit = 1024 * 1024;
  return {
    run(args, runOptions = {}) {
      const timeoutMs = runOptions.timeoutMs ?? options.timeoutMs ?? 60_000;
      const startedAt = Date.now();
      return new Promise<MsbResult>((resolve) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        let child;
        try {
          child = spawn(options.msbPath, [...args], {
            windowsHide: true,
            env: {
              ...process.env,
              MSB_HOME: runOptions.home ?? options.home,
            },
          });
        } catch (cause: unknown) {
          resolve({
            ok: false,
            code: null,
            stdout: "",
            stderr: cause instanceof Error ? cause.message : String(cause),
            timedOut: false,
            ms: Date.now() - startedAt,
          });
          return;
        }
        const append = (kind: "stdout" | "stderr", chunk: Buffer): void => {
          const text = chunk.toString("utf8");
          if (kind === "stdout") stdout = (stdout + text).slice(-limit);
          else stderr = (stderr + text).slice(-limit);
        };
        child.stdout?.on("data", (chunk: Buffer) => append("stdout", chunk));
        child.stderr?.on("data", (chunk: Buffer) => append("stderr", chunk));
        child.on("error", (cause: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            ok: false,
            code: null,
            stdout,
            stderr: `${stderr}${cause.message}`,
            timedOut: false,
            ms: Date.now() - startedAt,
          });
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            ok: code === 0,
            code,
            stdout,
            stderr,
            timedOut: false,
            ms: Date.now() - startedAt,
          });
        });
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill();
          resolve({
            ok: false,
            code: null,
            stdout,
            stderr: `${stderr}\n[orbita] msb command timed out after ${timeoutMs} ms`,
            timedOut: true,
            ms: Date.now() - startedAt,
          });
        }, timeoutMs);
        if (runOptions.input !== undefined) child.stdin?.end(runOptions.input);
      });
    },
  };
}

/** 一个文件存在且是普通文件 */
export function filePresent(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** 流式 SHA-256（大文件不整块读进内存）。读不到返回 null。 */
export function sha256File(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    let hash;
    try {
      hash = createHash("sha256");
    } catch {
      resolve(null);
      return;
    }
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", () => resolve(null));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** 从 `msb --version` 的输出里取版本号（`msb 0.8.5` / `Microsandbox CLI v0.8.5` 都认） */
export function parseMsbVersion(output: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(output);
  return match === null ? null : (match[1] ?? null);
}

/** WHP 探测的注入点（单测不跑 PowerShell，也不读真注册表 / 真 System32） */
export interface WhpProbeDeps {
  platform?: NodeJS.Platform;
  systemRoot?: string;
  /** 文件存在判定（`WinHvPlatform.dll`） */
  present?: (file: string) => boolean;
  /** msb 运行器：`msb doctor` 是本机最快的权威答案（实测 64ms，见下） */
  runner?: MsbRunner;
  /** PowerShell 回退的超时（缺省 25s） */
  powershellTimeoutMs?: number;
  /**
   * 允许走 PowerShell 回退（缺省 true）。探测层在 msb 根本不存在时传 false：那条命令
   * 本机 10–29s，而它给出的结论对「先把 msb 放进来」没有任何帮助。
   */
  powershell?: boolean;
  /** PowerShell 回退（单测注入） */
  runPowerShell?: (script: string, timeoutMs: number) => Promise<string | null>;
}

/**
 * WHP 三态。只读、不提权。
 *
 * 探测顺序（2026-12-13 验收：原来只用 `Get-CimInstance Win32_OptionalFeature` 且 8s 超时，
 * 本机 WMI 实测 6.5–29s，于是每次都被判 `whp-unknown`，microsandbox 一台都起不来）：
 *   1. `WinHvPlatform.dll` 不在 → `disabled`（系统没有这个组件，问什么都一样）；
 *   2. `msb doctor`：msb 自己就是用 WHP 的那一方，它的结论比我们隔着 WMI 猜更权威，
 *      而且实测 64ms。输出里 `✓ Hypervisor` = enabled、`✗ Hypervisor` = disabled；
 *   3. 回退 PowerShell 读 `HypervisorPlatform` 的 InstallState（1 = Enabled、2 = Disabled）。
 *      超时放到 25s：本机负载下这条命令 10–29s 是常态，8s 只会制造假的 `unknown`。
 * 仍读不出来才回 `unknown`——上层把事实报给用户，**不猜测**成 enabled。
 */
export async function probeWhp(deps: WhpProbeDeps = {}): Promise<"enabled" | "disabled" | "unknown"> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return "unknown";
  const systemRoot = deps.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
  const present = deps.present ?? filePresent;
  if (!present(path.join(systemRoot, "System32", "WinHvPlatform.dll"))) return "disabled";

  if (deps.runner !== undefined) {
    const doctor = await deps.runner.run(["doctor"], { timeoutMs: 15_000 });
    if (doctor.ok) {
      const verdict = parseDoctorHypervisor(`${doctor.stdout}\n${doctor.stderr}`);
      if (verdict !== null) return verdict;
    }
  }

  if (deps.powershell === false) return "unknown";

  const runPowerShell = deps.runPowerShell ?? defaultRunPowerShell;
  const output = await runPowerShell(
    "(Get-CimInstance -ClassName Win32_OptionalFeature -Filter \"Name='HypervisorPlatform'\" | " +
      "Select-Object -ExpandProperty InstallState) 2>$null",
    deps.powershellTimeoutMs ?? 25_000,
  );
  if (output === null) return "unknown";
  const value = output.trim();
  if (value === "1") return "enabled";
  if (value === "2") return "disabled";
  return "unknown";
}

/**
 * `msb doctor` 里 Hypervisor 那一行 → 三态。
 *
 * 真实输出：`  ✓ Hypervisor          Windows Hypervisor Platform`；没启用时同一行是 `✗`
 * （msb 还会在下面给几条修补建议）。认不出（没有这一行 / 只有说明文字）回 null，交给回退路径。
 */
export function parseDoctorHypervisor(output: string): "enabled" | "disabled" | null {
  for (const line of output.split(/\r?\n/)) {
    if (!/\bHypervisor\b/i.test(line)) continue;
    if (/^\s*[✓√✔]/.test(line)) return "enabled";
    if (/^\s*[✗✘×]/.test(line)) return "disabled";
  }
  return null;
}

function defaultRunPowerShell(script: string, timeoutMs: number): Promise<string | null> {
  return runPowerShell(script, timeoutMs);
}

function runPowerShell(script: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const child = spawn(
      process.env.SystemRoot
        ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        : "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true },
    );
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-64 * 1024);
    });
    child.on("error", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(null);
      }
    });
    child.on("close", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(output);
      }
    });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill();
      resolve(null);
    }, timeoutMs);
  });
}

/**
 * `msb snapshot list --format json` 里有没有**恰好叫这个名字**的组。
 *
 * 不能用子串了：组名互为前缀时（`foo` 与 `foobar`）子串会把后者当成前者，
 * 于是模板已被删掉也报「快照组在」。先按 JSON 解析，只比字符串值；形状不锁定
 * （msb 各版本把组名放在数组元素或 name 字段里，两者都认）。非 JSON 输出就按分隔符
 * 切词、去引号后整词比较。
 */
export function snapshotListed(output: string, group: string): boolean {
  if (group === "") return false;
  const parsed = tryParseJson(output.trim());
  if (parsed !== undefined) return containsExactName(parsed, group);
  return output
    .split(/[\s,[\]{}:"]+/)
    .some((token) => token === group);
}

function tryParseJson(text: string): unknown {
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** 结构里任意一个**字符串值或对象的键**恰好等于组名（不做子串） */
function containsExactName(value: unknown, name: string): boolean {
  if (typeof value === "string") return value === name;
  if (Array.isArray(value)) return value.some((item) => containsExactName(item, name));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(
      ([key, item]) => key === name || containsExactName(item, name),
    );
  }
  return false;
}
