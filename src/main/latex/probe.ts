/**
 * latexmk 探测 —— 本机装没装、装在哪、能编哪几种引擎。
 *
 * 探测顺序（先便宜后昂贵，先用户配置后猜测）：
 *
 *   1. **显式路径**（设置里的 latexmk 路径；PR1 还没有这个设置键，接口先留好——
 *      probe(explicit) 已经有真实调用点：agent/设置页将来传入的那个值）
 *   2. **PATH**（TeX Live / MiKTeX 安装器通常已经加好）
 *   3. **常见根**：Windows 各盘的 `texlive\<年>\bin\windows` 与
 *      `%LOCALAPPDATA%\Programs\MiKTeX`；macOS 的 `/Library/TeX/texbin`、
 *      `/usr/local/texlive/<年>(basic)/bin/universal-darwin`、`/opt/homebrew/bin`；
 *      Linux 的 `/usr/local/texlive/<年>/bin/x86_64-linux`。
 *
 * 验活只有一个判据：`latexmk --version` 退出码 0（3 秒超时）。PATH 上有一个同名的
 * 坏文件、或者一个需要交互的壳脚本，都会在这里被挡掉——否则它会等到编译超时才暴露。
 *
 * 结果按进程缓存（一次编译会探测两次：开编前与界面探活）。安装 / 换发行版之后
 * 由 `refresh()` 显式作废——没有 stdout 监听、没有 watch，别让一个后台 stat 循环
 * 跟着应用跑一整天。
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { posix, win32 } from "node:path";
import { LATEX_ENGINES, type LatexEngine, type LatexProbeResult } from "../../shared/latex.ts";

/** `latexmk --version` 的等待上限。TeX Live 的 Perl 启动在本机实测 0.2–0.8 秒 */
const VERSION_TIMEOUT_MS = 3000;

export interface LatexProbeDeps {
  platform: NodeJS.Platform;
  /** PATH 等环境变量（大小写按平台处理：Windows 上常见的是 `Path`） */
  env: Record<string, string | undefined>;
  /**
   * 路径算法。**随 deps.platform 注入而不是用进程的 node:path**：探测做的全是
   * 平台相关路径（`texlive\2024\bin\windows` vs `/usr/local/texlive/...`），
   * 测试要能在任何宿主上跑 macOS / Linux 的发现逻辑（Windows 上的 dirname 会把
   * posix 路径当反斜杠路径处理）。生产默认按 process.platform 选一份。
   */
  path: LatexPathApi;
  /** 文件存在性；测试可注入 */
  exists(path: string): boolean;
  /** 列目录（失败回空）；测试可注入 */
  list(dir: string): string[];
  /** 跑 `<command> --version`：退出码 0 回 stdout，否则 null。测试注入假货，不真起 latexmk */
  version(command: string): Promise<string | null>;
  /**
   * 读软链的目标（原样，可能是相对路径）；不是软链 / 读不了回 null。
   * 可选：缺席 = 不沿软链找（测试默认不造软链）。
   */
  readlink?(path: string): string | null;
}

export interface LatexPathApi {
  join(...parts: string[]): string;
  dirname(path: string): string;
  resolve(...parts: string[]): string;
  /** PATH 分隔符 */
  delimiter: string;
}

/** 探测结果缓存 + 显式作废 */
export interface LatexProbe {
  /** explicit = 设置里指定的路径；PATH/常见根的结果按进程缓存复用（按 explicit 分键） */
  probe(explicit?: string): Promise<LatexProbeResult>;
  refresh(): void;
}

export function createLatexProbe(deps: LatexProbeDeps = realDeps()): LatexProbe {
  /** key = 显式路径（"" = 没配），一次显式验证与「没配」的结论不能互相覆盖 */
  const cache = new Map<string, LatexProbeResult>();
  return {
    async probe(explicit?: string): Promise<LatexProbeResult> {
      const key = explicit?.trim() ?? "";
      // 没配显式路径时缓存是常态；配了也缓存同一份结果：`--version` 要起一次 Perl
      // （0.2–0.8 秒），每轮轮询都现验会让编译条发顿。用户改设置 / 点「重新检测」
      // 走 refresh；“设置里那条路径坏了就回退到 PATH”也在 probeOnce 里，不是每次重试。
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      const result = await probeOnce(deps, explicit);
      cache.set(key, result);
      return result;
    },
    refresh(): void {
      cache.clear();
    },
  };
}

async function probeOnce(deps: LatexProbeDeps, explicit: string | undefined): Promise<LatexProbeResult> {
  // 找过的目录按同一个顺序记下来：未装时引导卡要说「找过这些地方」，不能只给一句没找到
  const dirs = [...pathDirs(deps), ...commonRoots(deps)];
  if (explicit !== undefined && explicit.trim() !== "") {
    const candidate = explicit.trim();
    const version = deps.exists(candidate) ? await deps.version(candidate) : null;
    if (version !== null) return found(deps, candidate, version, "setting", [deps.path.dirname(candidate), ...dirs]);
    console.warn(`[latex] 设置里的 latexmk 路径不可用：${candidate}，改从 PATH 与常见安装位置找`);
  }

  for (const dir of pathDirs(deps)) {
    const candidate = firstExisting(deps, dir, executableNames(deps.platform, "latexmk"));
    if (candidate === null) continue;
    const version = await deps.version(candidate);
    if (version !== null) return found(deps, candidate, version, "path", dirs);
  }

  for (const dir of commonRoots(deps)) {
    const candidate = firstExisting(deps, dir, executableNames(deps.platform, "latexmk"));
    if (candidate === null) continue;
    const version = await deps.version(candidate);
    if (version !== null) return found(deps, candidate, version, "common", dirs);
  }

  return {
    ok: false,
    latexmk: null,
    version: null,
    engines: [],
    source: null,
    searched: dirs,
    binDirs: [],
    message:
      "latexmk was not found. Install TeX Live (Windows: https://tug.org/texlive/, macOS: MacTeX) " +
      "or MiKTeX, then retry.",
  };
}

function found(
  deps: LatexProbeDeps,
  latexmk: string,
  output: string,
  source: LatexProbeResult["source"],
  searched: string[],
): LatexProbeResult {
  // TeX 的 bin 目录：latexmk 自己那一个永远算（它就是 LaTeX 的入口），再加 PATH 上
  // 真能找到引擎的目录（MiKTeX / TeX Live 分开装时引擎不一定跟 latexmk 同目录）。
  const binDirs = engineDirs(deps, latexmk);
  return {
    ok: true,
    latexmk,
    version: versionLine(output),
    // 可用引擎 = 上面这些目录里真有那个可执行文件。不逐个跑 --version：三个引擎
    // 各起一次 Perl 是白等，而缺引擎时 latexmk 自己会报 "Rule 'xelatex' not found"，
    // 那条错比探测时的猜测更准确。
    engines: enginesIn(deps, binDirs),
    source,
    searched,
    binDirs,
    message: "",
  };
}

/** 版本行：latexmk 的 stdout 前面可能带终端代码页提示（Windows CP936），找含 Version 的那行 */
function versionLine(output: string): string | null {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  const withVersion = lines.find((line) => /version/i.test(line));
  return withVersion ?? lines[0] ?? null;
}

/** 一个引擎的可执行文件名（跟平台走） */
function executableNames(platform: NodeJS.Platform, base: string): string[] {
  return platform === "win32"
    ? [`${base}.exe`, `${base}.bat`, `${base}.cmd`, base]
    : [base];
}

function firstExisting(deps: LatexProbeDeps, dir: string, names: readonly string[]): string | null {
  for (const name of names) {
    const path = deps.path.join(dir, name);
    if (deps.exists(path)) return path;
  }
  return null;
}

/** PATH 各段。Windows 上变量名大小写不定（`Path` / `PATH` / `path`），按原名找 */
function pathDirs(deps: LatexProbeDeps): string[] {
  return pathDirsOf(deps.env, deps.platform);
}

/**
 * 一份环境的 PATH 各段（探测与 synctex 的环境自检共用这一份切法）。
 * Windows 上变量名大小写不定（`Path` / `PATH` / `path`），按原名找；分隔符跟平台走。
 */
export function pathDirsOf(env: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
  const key =
    platform === "win32"
      ? Object.keys(env).find((name) => name.toUpperCase() === "PATH")
      : "PATH";
  const value = key === undefined ? undefined : env[key];
  if (value === undefined || value === "") return [];
  return value
    .split(platform === "win32" ? ";" : ":")
    .map((part) => part.trim().replace(/^"(.*)"$/, "$1"))
    .filter((part) => part !== "");
}

/**
 * 常见安装根里「含 latexmk 的 bin 目录」。
 * 先列出这些根本身（它们就是 bin 目录），再展开 texlive 的年份子目录。
 */
function commonRoots(deps: LatexProbeDeps): string[] {
  if (deps.platform === "win32") return windowsRoots(deps);
  if (deps.platform === "darwin") return macRoots(deps);
  return linuxRoots(deps);
}

function windowsRoots(deps: LatexProbeDeps): string[] {
  const roots: string[] = [];
  // TeX Live：各盘的 texlive\<年>\bin\windows。A/B 是软驱位，从 C 起
  for (const drive of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
    const texlive = `${drive}:\\texlive`;
    for (const year of yearDirs(deps, texlive)) {
      roots.push(deps.path.join(texlive, year, "bin", "windows"));
    }
  }
  // MiKTeX：安装器默认落在 LOCALAPPDATA（用户级）或 Program Files（系统级）
  const local = deps.env["LOCALAPPDATA"];
  if (local !== undefined && local !== "") {
    roots.push(deps.path.join(local, "Programs", "MiKTeX", "miktex", "bin", "x64"));
    roots.push(deps.path.join(local, "Programs", "MiKTeX"));
  }
  for (const key of ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]) {
    const base = deps.env[key];
    if (base !== undefined && base !== "") roots.push(deps.path.join(base, "MiKTeX", "miktex", "bin", "x64"));
  }
  return roots;
}

function macRoots(deps: LatexProbeDeps): string[] {
  const roots = ["/Library/TeX/texbin", "/opt/homebrew/bin", "/usr/local/bin"];
  // 完整安装是 texlive/2024/…，BasicTeX 是 texlive/2024basic/…（yearDirs 两种都认）
  const texlive = "/usr/local/texlive";
  for (const year of yearDirs(deps, texlive)) {
    roots.push(deps.path.join(texlive, year, "bin", "universal-darwin"));
  }
  return roots;
}

function linuxRoots(deps: LatexProbeDeps): string[] {
  const roots = ["/usr/bin", "/usr/local/bin"];
  const texlive = "/usr/local/texlive";
  for (const year of yearDirs(deps, texlive)) {
    roots.push(deps.path.join(texlive, year, "bin", "x86_64-linux"));
  }
  return roots;
}

/** texlive 根下的年份目录（"2024" / "2023basic"），按名字倒序让新年份优先 */
function yearDirs(deps: LatexProbeDeps, texlive: string): string[] {
  if (!deps.exists(texlive)) return [];
  return deps
    .list(texlive)
    .filter((name) => /^\d{4}(?:basic)?$/.test(name))
    .sort()
    .reverse();
}

/** 引擎可执行文件名（pdf 引擎叫 pdflatex，其余同名） */
function engineBinary(engine: LatexEngine): string {
  return engine === "pdf" ? "pdflatex" : engine;
}

/**
 * TeX 的 bin 目录（去重、保序）：`dirname(latexmk)` 在前，然后是 PATH 上真能找到
 * 至少一个引擎的目录。子进程 PATH 用这个顺序前置（见 run.ts 的 latexPathEnv）。
 */
function engineDirs(deps: LatexProbeDeps, latexmk: string): string[] {
  const candidates = [deps.path.dirname(latexmk), ...linkDirs(deps, latexmk), ...pathDirs(deps)];
  const dirs = [...new Set(candidates)];
  return dirs.filter(
    (dir) =>
      dir === deps.path.dirname(latexmk) ||
      // kpsewhich 是每套 TeX 的 bin 目录都有的；引擎可能只装了一部分
      firstExisting(deps, dir, executableNames(deps.platform, "kpsewhich")) !== null ||
      LATEX_ENGINES.some(
        (engine) => firstExisting(deps, dir, executableNames(deps.platform, engineBinary(engine))) !== null,
      ),
  );
}

/** 软链最多跟几跳：真实安装里是 1–2 跳（/usr/local/bin → TinyTeX/bin → scripts/latexmk.pl），8 跳是防环 */
const MAX_LINK_HOPS = 8;

/**
 * latexmk 软链途经的目录（不含它自己所在的那一层）。
 *
 * 为什么要沿软链走：TinyTeX 只在 `/usr/local/bin` 放**一部分**软链（安装时有的那些；之后
 * `tlmgr install` 装的 makeindex / biber / synctex 不会补软链）。探测在 `/usr/local/bin`
 * 找到 latexmk 时，`dirname(latexmk)` 里就缺这些工具；真正完整的目录是软链指向的
 * `~/Library/TinyTeX/bin/universal-darwin`。途经的每一层都返回，是否算「TeX 的 bin 目录」
 * 由 engineDirs 按「里面有没有 kpsewhich 或引擎」过滤（最后一跳 `texmf-dist/scripts/latexmk` 会被滤掉）。
 */
function linkDirs(deps: LatexProbeDeps, start: string): string[] {
  if (deps.readlink === undefined) return [];
  const dirs: string[] = [];
  let current = start;
  for (let hop = 0; hop < MAX_LINK_HOPS; hop += 1) {
    const target = deps.readlink(current);
    if (target === null) break;
    current = deps.path.resolve(deps.path.dirname(current), target);
    dirs.push(deps.path.dirname(current));
  }
  return dirs;
}

/** 这些目录里能用的引擎 */
function enginesIn(deps: LatexProbeDeps, dirs: readonly string[]): LatexEngine[] {
  return LATEX_ENGINES.filter((engine) =>
    dirs.some((dir) => firstExisting(deps, dir, executableNames(deps.platform, engineBinary(engine))) !== null),
  );
}

function realDeps(): LatexProbeDeps {
  return {
    platform: process.platform,
    env: process.env,
    path: process.platform === "win32" ? win32 : posix,
    exists: (path) => existsSync(path),
    list: (dir) => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
    version: (command) => runVersion(command),
    readlink: (path) => {
      try {
        return readlinkSync(path);
      } catch {
        // 不是软链（EINVAL）/ 不存在：都按「到头了」处理
        return null;
      }
    },
  };
}

/**
 * `latexmk --version`。**不带 shell**：参数表是固定的，起一个 shell 只是多一层。
 * Windows 上 `.bat` / `.cmd` 需要 shell 才能执行——TeX Live 与 MiKTeX 给的都是
 * `.exe`，所以这里不做特殊处理；真遇到 `.cmd` 的发行版，探测会回 not-installed，
 * 用户仍可以用设置里的显式路径 + 自备包装脚本绕过。
 */
function runVersion(command: string): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      ["--version"],
      { timeout: VERSION_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          resolvePromise(null);
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}
