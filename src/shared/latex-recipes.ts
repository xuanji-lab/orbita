/**
 * LaTeX 编译配方（预设）——**编译条 chip 菜单里那 9 条**的唯一真源。
 *
 * 为什么在 shared：renderer 要画菜单（id / label / 分组 / 推荐标记 / 能不能清理），
 * 主进程要照它展开成真正的命令（见 main/latex/resolve.ts 的 buildSteps），
 * 两处必须读同一张表——否则「菜单写着 xelatex、实际跑的是 pdflatex」这类错位
 * 没有任何地方会报错。
 *
 * 一条配方 = `{id, label, group, steps[]}`：
 * - `steps` 是**顺序执行的工具链**（相邻工具之间由我们串起来，见 run.ts）；
 *   每一步是「工具 + 参数」，不是一整条 shell 字符串（Windows 上也没有 shell）。
 * - 参数里的占位符由 resolve.ts 的 expandRecipe 展开：
 *   `%DOC%`（主文件名去扩展名）/ `%DOCFILE%`（主文件名）/ `%JOB%`（jobname，缺省同 %DOC%）/
 *   `%DIR%`（工作目录）/ `%OUTDIR%`（产物目录绝对路径）/ `%OUTREL%`（产物目录相对工作目录）。
 *
 * **为什么要有 `%OUTREL%`**：makeindex / bibtex 走 kpathsea，`openout_any=p` 拒绝写
 * 绝对输出路径（真机实测 `Not writing to C:\…\main.ind`）；写成相对路径就没事。
 * - `tool: "%ENGINE%"` 的只有「单次编译」：它跑的引擎由这次解析出的引擎决定
 *   （xelatex / pdflatex / lualatex），因此三个引擎共用一条预设、一个 id。
 *
 * 边界：这里不判「本机装没装」（probe 的事），也不写 `.orbita/latex.json`
 * （project.ts 的事）。`cleanable` 只说这条链是不是 latexmk 系——`-c` 是 latexmk
 * 的功能，手写 / 单次链没有它。
 */
import type { LatexEngine, LatexUnsafeArgRule, LatexUnsafeArgument } from "./latex.ts";

/** 菜单分组（顺序 = 菜单里出现的顺序，见 LATEX_RECIPE_GROUPS） */
export type LatexRecipeGroup = "recommended" | "index" | "glossary" | "manual" | "debug" | "special";

/** 菜单分组的固定顺序（界面按它排版，不在组件里另写一份） */
export const LATEX_RECIPE_GROUPS: readonly LatexRecipeGroup[] = [
  "recommended",
  "index",
  "glossary",
  "manual",
  "debug",
  "special",
];

export interface LatexRecipeStep {
  /** 可执行文件名（PATH 上的名字）；`%ENGINE%` 由解析时的引擎替换 */
  tool: string;
  /** 展开占位符之前的参数表（可执行文件本身不展开） */
  args: string[];
}

export interface LatexRecipePreset {
  /** 写进 `.orbita/latex.json` 的 `recipeId`；**一旦发布就不能改**（旧配置指着它） */
  id: string;
  /** 菜单 / chip 上的命令链写法（技术词，不放中文：latexmk / xelatex 是工具名） */
  label: string;
  group: LatexRecipeGroup;
  /**
   * 这条配方自己决定的引擎；null = 跟随项目（只有「单次编译」用 %ENGINE%）。
   * 选配方就选了引擎：推荐组的三条名字里已经写着 xelatex / pdflatex / lualatex。
   */
  engine: LatexEngine | null;
  steps: LatexRecipeStep[];
  /** 推荐标记（菜单里带「推荐」小字）：新项目缺省的那几条 */
  recommended?: boolean;
  /** latexmk -c 能不能清（只有 latexmk 系；手写 / 单次链清不了） */
  cleanable: boolean;
}

/** latexmk 的公共参数：与默认链一致（非交互、file:line 错误、SyncTeX、产物目录） */
const LATEXMK_COMMON = ["-interaction=nonstopmode", "-file-line-error", "-synctex=1", "-outdir=%OUTDIR%", "%DOCFILE%"];

/**
 * 单次引擎的公共参数。**`-output-directory` 不是 latexmk 的 `-outdir`**：latexmk
 * 认自己的短写，TeX 引擎只认 `-output-directory`——写成 -outdir 时引擎会当它不存在，
 * 把 PDF 悄悄写回主文件旁边（真机实测：single-pass 的产物落在项目根而不是 build/）。
 */
const ENGINE_COMMON = [
  "-interaction=nonstopmode",
  "-file-line-error",
  "-synctex=1",
  "-output-directory=%OUTDIR%",
  "%DOCFILE%",
];

const latexmk = (flag: string, ...extra: string[]): LatexRecipeStep => ({
  tool: "latexmk",
  args: [flag, ...extra, ...LATEXMK_COMMON],
});

const engineRun = (tool: string): LatexRecipeStep => ({ tool, args: [...ENGINE_COMMON] });

/**
 * 9 条预设。id 是落盘契约：`latexmk-xelatex` / `latexmk-pdflatex` / `latexmk-lualatex` /
 * `latexmk-makeindex` / `latexmk-glossaries` / `manual-xelatex-biber` /
 * `manual-pdflatex-bibtex` / `single-pass` / `latexmk-shell-escape`。
 */
export const LATEX_RECIPE_PRESETS: readonly LatexRecipePreset[] = [
  {
    id: "latexmk-xelatex",
    label: "latexmk · xelatex",
    group: "recommended",
    engine: "xelatex",
    steps: [latexmk("-xelatex")],
    recommended: true,
    cleanable: true,
  },
  {
    id: "latexmk-pdflatex",
    label: "latexmk · pdflatex",
    group: "recommended",
    engine: "pdf",
    steps: [latexmk("-pdf")],
    recommended: true,
    cleanable: true,
  },
  {
    id: "latexmk-lualatex",
    label: "latexmk · lualatex",
    group: "recommended",
    engine: "lualatex",
    steps: [latexmk("-lualatex")],
    recommended: true,
    cleanable: true,
  },
  {
    id: "latexmk-makeindex",
    label: "latexmk · xelatex → makeindex → latexmk",
    group: "index",
    engine: "xelatex",
    // 收尾那一趟必须有：makeindex 写入的 .ind 要再排一次才会进 PDF
    steps: [
      latexmk("-xelatex"),
      // 相对路径（cwd = 主文件目录）：kpathsea 的 openout_any=p 会拒绝写绝对输出路径
      { tool: "makeindex", args: ["-o", "%OUTREL%/%JOB%.ind", "%OUTREL%/%JOB%.idx"] },
      latexmk("-xelatex"),
    ],
    cleanable: true,
  },
  {
    id: "latexmk-glossaries",
    label: "latexmk · xelatex → makeglossaries → latexmk",
    group: "glossary",
    engine: "xelatex",
    steps: [
      latexmk("-xelatex"),
      { tool: "makeglossaries", args: ["-d", "%OUTREL%", "%JOB%"] },
      latexmk("-xelatex"),
    ],
    cleanable: true,
  },
  {
    id: "manual-xelatex-biber",
    label: "xelatex → biber → xelatex ×2",
    group: "manual",
    engine: "xelatex",
    // ×2：biber 写完 .bbl 后要两趟才把交叉引用与页码收敛（通行做法，不是凑数）
    steps: [
      engineRun("xelatex"),
      { tool: "biber", args: ["--output-directory=%OUTREL%", "%JOB%"] },
      engineRun("xelatex"),
      engineRun("xelatex"),
    ],
    cleanable: false,
  },
  {
    id: "manual-pdflatex-bibtex",
    label: "pdflatex → bibtex → pdflatex ×2",
    group: "manual",
    engine: "pdf",
    steps: [
      engineRun("pdflatex"),
      { tool: "bibtex", args: ["%OUTREL%/%JOB%"] },
      engineRun("pdflatex"),
      engineRun("pdflatex"),
    ],
    cleanable: false,
  },
  {
    id: "single-pass",
    label: "xelatex / pdflatex / lualatex ×1",
    group: "debug",
    engine: null,
    // 工具按这次解析出的引擎替换（%ENGINE%）；不改 .orbita/latex.json
    steps: [{ tool: "%ENGINE%", args: [...ENGINE_COMMON] }],
    cleanable: false,
  },
  {
    id: "latexmk-shell-escape",
    label: "latexmk · xelatex (--shell-escape)",
    group: "special",
    engine: "xelatex",
    // minted / pygments 这类要在编译时起外部程序的包必须带这一旗标
    steps: [latexmk("-xelatex", "-shell-escape")],
    cleanable: true,
  },
];

/** 按 id 取预设；未知 id 回 null（旧配置里删掉的 id 不该让编译变成另一条链） */
export function latexRecipePreset(id: string | undefined | null): LatexRecipePreset | null {
  if (id === undefined || id === null || id === "") return null;
  return LATEX_RECIPE_PRESETS.find((preset) => preset.id === id) ?? null;
}

/** `%ENGINE%` 的工具名：契约里的 "pdf" 是 pdflatex 车道，可执行文件叫 pdflatex。
 * 与 latex-workbench.ts 的 engineLabel 同义，但那一份在 renderer，主进程不能读。
 */
export function latexEngineTool(engine: LatexEngine): string {
  return engine === "pdf" ? "pdflatex" : engine;
}

/**
 * 额外编译参数（项目配置的 args / magic options）的高危旗标。**命中即拒绝**，
 * 判定先于白名单：它们要么能直接执行命令（Perl 求值 / shell escape / 读 rc 文件），
 * 要么能改写动作的作用域（产物目录 / jobname / cwd / pretex）。
 *
 * 顺序即判定顺序（第一条命中就报它）；匹配的是「旗标本身或它的 `=值` 形式」，
 * 所以 `-emu…` 这种同前缀的其它旗标不会被误杀。
 */
const UNSAFE_ARG_RULES: readonly { rule: LatexUnsafeArgRule; pattern: RegExp }[] = [
  // latexmk -e "<Perl>"：等于直接执行任意 Perl
  { rule: "perl-eval", pattern: /^--?e(val)?(=|$)/i },
  // TeX 的 \write18 / -shell-escape：编译期间执行任意外部命令
  { rule: "shell-escape", pattern: /^--?shell-escape(=|$)/i },
  // 产物目录只能来自 .orbita/latex.json 的 outDir（已限制为项目内的相对路径）
  { rule: "output-dir", pattern: /^--?(outdir|output-directory)(=|$)/i },
  { rule: "aux-dir", pattern: /^--?(auxdir|aux-directory)(=|$)/i },
  // jobname 有自己校验过的字段；夹在 args 里能把它拼成路径
  { rule: "job-name", pattern: /^--?jobname(=|$)/i },
  // 改工作目录 / 预排 TeX 代码：两者都让「编这个目录」这条授权失真
  { rule: "change-dir", pattern: /^--?cd(=|$)/i },
  { rule: "pretex", pattern: /^--?(usepretex|pretex)(=|$)/i },
  // latexmk -r/-R <rcfile>：rc 文件里的 Perl 会被执行
  { rule: "runtime-file", pattern: /^--?[rR](=|$)/ },
];

/**
 * 安全旗标白名单。**白名单而不是黑名单**：认不出的旗标一律拒绝——新增一个能执行
 * 命令的旗标时，我们不可能提前知道它的名字，黑名单只能事后补。
 *
 * 这里只收「不改动作作用域、不起外部程序」的排版旗标（-interaction / -synctex 之类
 * 都是引擎自己的输出行为）。产物目录 / jobname / 引擎选择另由配置字段负责。
 */
const SAFE_ARG_PATTERNS: readonly RegExp[] = [
  /^-interaction=(batchmode|nonstopmode)$/i,
  /^-file-line-error$/i,
  /^-no-file-line-error$/i,
  /^-halt-on-error$/i,
  /^-no-halt-on-error$/i,
  /^-no-shell-escape$/i,
  /^-synctex=(0|1|-1)$/i,
  /^-no-synctex$/i,
  // latexmk 的静默输出：不影响产物，只为少刷屏幕
  /^-quiet$/i,
  // 引擎选择：与菜单里的配方 id 同义，不会执行额外东西（重复时后者生效）
  /^-(pdf|xelatex|lualatex)$/i,
];

/**
 * 检查一批额外参数；返回被拒绝的项（空数组 = 全部放行）。
 *
 * 调用点：resolve.ts 在拼 argv 时对 `rootConfig.args` 与 `magic.options` 各调一次，
 * 结论进 `LatexPlan.unsafeArgs`；run.ts 在 spawn 之前据此拒绝。**预设自己的 steps
 * 不走这里**——那 9 条是代码里的常量，不是仓库里可以改写的配置。
 */
export function checkLatexExtraArgs(
  args: readonly string[],
  source: LatexUnsafeArgument["source"],
): LatexUnsafeArgument[] {
  const rejected: LatexUnsafeArgument[] = [];
  for (const arg of args) {
    const token = arg.trim();
    if (token === "") continue;
    const unsafe = UNSAFE_ARG_RULES.find((entry) => entry.pattern.test(token));
    if (unsafe !== undefined) {
      rejected.push({ source, token, rule: unsafe.rule });
      continue;
    }
    if (!SAFE_ARG_PATTERNS.some((pattern) => pattern.test(token))) {
      rejected.push({ source, token, rule: "not-allowed" });
    }
  }
  return rejected;
}
