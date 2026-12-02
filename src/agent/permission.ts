/**
 * 工具调用闸门 —— 每个工具调用执行之前过一遍（新内核的 `beforeTool` 钩子，kernel-turn.ts）。
 *
 * 2026-11-16 用户定「只留放行」：没有权限档、没有审批卡。这里只剩两件与档位无关的事：
 * 抬命令超时、拦受保护路径（会话记录、pi 会话库与新内核的库目录 durable/）。两件都不问人。
 */
import { gatedCommandTimeout, isComputerUseTool } from "../shared/permission.ts";
import { judgeComputerUseBudget } from "../shared/computer-guard.ts";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { toolTargetPath } from "./tool-paths.ts";

/**
 * **本会话实际启用的内建工具集**：`durable-tools.ts` 按这份顺序建内建工具（builtinTools），决定本会话
 * **内建工具的清单与顺序**。
 *
 * 2026-11-16 起只剩四件：grep / find / ls 三个搜索工具用户定「不要」——搜索走 bash（随包的 rg / fd 挂在
 * 内核进程 PATH 最前面，见 main/agent/search-bins.ts）。以前补它们进来，一是 pi 的 grep 走 ripgrep、尊重
 * .gitignore（`grep -rn X .` 会递归进 node_modules），二是让 pi 系统提示里「Use bash for file operations
 * like ls, rg, find」那句的触发条件不成立；现在系统提示的规则段直接点名用 rg / fd。
 *
 * 顺序只影响提示词里工具清单的先后，保持按名字排列。
 */
export const ENABLED_BUILTIN_TOOLS = ["bash", "edit", "read", "write"] as const;

/**
 * 讲给模型听的受保护数据说明（系统提示的 `orbita-permission` 段）。
 * 档位删了，只剩「哪些东西任何工具都改不了」；不虚构现内核没有的保护面。
 */
export function describeProtectedData(): string {
  return [
    "<orbita-permission>",
    "Immutable: task session files (transcripts and their metadata) can never be written by any tool. " +
      "Do not attempt it, including via shell commands — describe the change to the user instead; " +
      "only the user can modify session data.",
    "</orbita-permission>",
  ].join("\n");
}

/** 工具调用事件里闸门用得上的部分（kernel-turn.ts 的 beforeTool 拼出来的） */
export interface ToolCallLike {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

/** pi 的 tool_call 处理结果 */
export interface ToolCallGateResult {
  block?: boolean;
  reason?: string;
}

/** 拦截面：按路径改文件的（write/edit/edit_bib 的 input.path）与跑命令的（bash/powershell 的 input.command）。 */
const PATH_MUTATING_TOOLS = new Set(["write", "edit", "edit_bib"]);
const COMMAND_TOOLS = new Set(["bash", "powershell"]);

/**
 * 模型自填的命令超时**下限**（秒）：低于它的 `timeout` 抬到它，不填就不动。
 *
 * pi 的 bash 工具**没有系统超时**（`MAX_TIMEOUT_SECONDS` 是 2147483.647 秒，约 24 天），
 * 唯一的秒表就是 schema 里那个可选 `timeout` 参数——**由模型自己填**。它会填一个保守的
 * 小值（2026-10-01 统计全部会话：60s ×128、30s ×27、10s ×12；2026-10-04 复查，填过的共
 * 1,812 次），于是慢命令被自己的秒表拦腰砍掉：全仓 grep、依赖安装、构建、测试在 Windows 上
 * 本来就慢。**代价不是「命令失败」，是白等一分钟再重试**——进程重开、环境重热、从头再跑。
 * 系统提示词里那句「不要传 timeout」拦不住，所以这里兜底。
 *
 * **填了只升不降**：填得比下限大（900s）是模型自己的判断，尊重它。非法值
 * （≤ 0 / 非有限数）不在这里修——pi 自己会报「Invalid timeout」，我们不替它做第二套校验。
 *
 * **不填补默认上限**（2026-10-30 起，`COMMAND_TIMEOUT_DEFAULT_SECONDS` = 1 小时）：以前
 * 不填就不设超时，命令自己卡死时整轮永远挂着；到点 pi 杀整棵进程树、把输出交回模型。
 * 整条规则在 shared 的 `gatedCommandTimeout`，这里只管「哪些工具」与「原地改」。
 *
 * 常量本体在 shared/permission.ts（闸门与 renderer 的「上限」显示同源：闸门改的是
 * clone、不回写入参，显示若不套同一条规则，模型填 60 时界面说「上限 1:00」、
 * 实际跑在 10 分钟上）。提示词那段话也引它：同一个数有两处真源的话，改了常量提示词还说着旧数。
 */

/** 原地抬 `event.input.timeout`（pi 的约定，与下面的改写入参同一套）。闸门内部用，行为经 `createToolCallGate` 测。 */
function raiseCommandTimeout(toolName: string, input: Record<string, unknown>): void {
  if (!COMMAND_TOOLS.has(toolName)) return;
  const raw = input["timeout"];
  const gated = gatedCommandTimeout(raw);
  // 值没变不写：非法值原样留给 pi 报错，NaN 也不被「重写成自己」
  if (!Object.is(gated, raw)) input["timeout"] = gated;
}

/**
 * 路径折叠：Windows 文件系统大小写不敏感，比较前小写化、反斜杠转正斜杠、
 * 收拢连续斜杠（JSON.stringify 会把 `\` 转义成 `\\`，不收拢就对不上）。
 * posix 保持原样——文件系统大小写敏感，不折。
 */
function foldPath(value: string): string {
  if (process.platform !== "win32") return value;
  return value.replaceAll("\\", "/").replace(/\/{2,}/g, "/").toLowerCase();
}

/**
 * 会话文件不可变（2026-09-18 立规）：protectedPaths（sessions/ 与 pi-sessions/）
 * 对工具面**只读**——任何工具都写不了。
 *
 * 拦截力度如实说：write / edit 是**路径精确拦**（resolve 后判前缀）；bash /
 * powershell 是**命令字面量拦**（受保护路径出现在命令串里就拒）——拦得住常规
 * 引用，拦不住刻意混淆（变量间接、编码变换）。对「防误伤、防顺手」足够；
 * 对蓄意对抗不是防线，那是 OS 级沙箱的活。MCP server 是用户显式安装的
 * 可信组件，不在本闸管辖内。读不受限——「只能读」正是这里要保的状态。
 *
 * 命中返回讲给模型听的拒绝理由（改道指引），没命中返回 null。
 */
export function protectedPathRefusal(
  toolName: string,
  input: Record<string, unknown>,
  protectedPaths: readonly string[],
  cwd: string,
): string | null {
  if (protectedPaths.length === 0) return null;

  if (PATH_MUTATING_TOOLS.has(toolName)) {
    const target = input["path"];
    if (typeof target !== "string" || target === "") return null;
    // 与新内核的 write / edit 落盘前同一套规整（`~`、file:// URL、Windows 上的 /c/… 写法，tool-paths.ts），
    // 闸门判的就是工具真正要写的那个路径
    const resolved = foldPath(resolve(toolTargetPath(target, cwd)));
    for (const dir of protectedPaths) {
      const base = foldPath(resolve(dir));
      const rel = relative(base, resolved);
      if (!rel.startsWith("..") && !isAbsolute(rel)) {
        return refusalMessage(dir, "path");
      }
    }
    return null;
  }

  if (COMMAND_TOOLS.has(toolName)) {
    const command = input["command"];
    if (typeof command !== "string" || command === "") return null;
    const haystack = foldPath(command);
    for (const dir of protectedPaths) {
      const needle = foldPath(dir);
      // 命中必须落在路径边界上：`.../sessions` 后面跟分隔符/引号/空白/结尾才算，
      // `.../sessions-extra` 这种相邻前缀是另一个目录，不拦
      let index = haystack.indexOf(needle);
      while (index !== -1) {
        const next = haystack[index + needle.length];
        if (next === undefined || !/[a-z0-9_-]/i.test(next)) return refusalMessage(dir, "command");
        index = haystack.indexOf(needle, index + 1);
      }
    }
    return null;
  }

  return null;
}

/**
 * 拒绝理由分两种讲法。命令串拦是字面量拦，分不出读写——`ls` 一个会话目录也会撞上。
 * 只说「不能写」模型会以为自己在写，原地重试或卡住（实测）；所以命令这一支要
 * 直说「命令里不能出现这个目录，读请换 read 工具或 read_task」（grep / find / ls 三个工具 2026-11-16 删了），
 * 让它第一次撞墙就知道往哪绕。保护强度不变。
 */
function refusalMessage(dir: string, via: "path" | "command"): string {
  const lead =
    via === "command"
      ? `Session records are immutable: "${dir}" is protected, and shell commands may not reference it ` +
        "at all — even read-only ones, because the check cannot tell reading from writing. "
      : `Session records are immutable: "${dir}" is protected — no tool may write there. `;
  return (
    lead +
    "To read it, use the read tool (not the shell), or read_task for a task's transcript. " +
    "To change it, describe the change to the user instead; only the user can modify session data."
  );
}

/**
 * 电脑使用预算在闸门里的外部事实（开轮装配时注入；测试直接给假值）。
 * **闸门不认识运行中的轮**——硬限要中断本轮，那是开轮那一层（kernel-turn.ts）的事，所以只能回调。
 * 2026-11-16「只留放行」后这里只剩预算：授权 / 逐次确认 / 记住一类都随审批体系删了。
 */
export interface ComputerUseBudgetHooks {
  /** 硬限（第 91 次 / 满 20 分钟）：中断本轮 */
  abort: (message: string) => void;
  /** 时钟。缺省 Date.now；测试注入固定值，让 20 分钟边界可测（不 sleep 20 分钟） */
  now?: () => number;
}

/**
 * 体验包（只在 trial/*-pack 分支上，不进 main）：正式版的数据目录对体验版的工具面只读。
 *
 * 体验版用的是正式版数据的一份副本（`orbita-trial`），旧会话的历史里写着正式版的路径（工作台、技能），
 * 模型照着写就会写进正式版。主进程在体验版里设两个环境变量，agent / kernel 进程继承：
 * `ORBITA_TRIAL_STABLE_DIR`（正式版数据目录）与 `ORBITA_TRIAL_DATA_DIR`（体验版自己的）。
 *
 * - write / edit：正式版目录里**哪儿都写不进**（含 skills/）。
 * - bash / powershell：命令里提到正式版目录就拒，**除了** skills/、skill-links/、board-templates/——技能正文与
 *   用户的派活提示词里写死了 `…/orbita/skills/<技能>/scripts/…` 去跑脚本，这些只会被读和执行，拦了会让人以为
 *   「体验版里技能坏了」。会话记录、durable、工作台、记忆、通道、设置与密钥一律拦。
 * - 比对不分大小写（APFS 默认不分），`~/`、`$HOME/`、`${HOME}/` 与 `\ ` 转义的空格先展开再比。
 * 力度与上面的 protectedPathRefusal 一样：防误伤、防顺手，不防刻意混淆。
 */
export interface TrialGuard {
  stableDir: string;
  trialDir: string;
  home: string;
}

const TRIAL_BASH_ALLOWED = new Set(["skills", "skill-links", "board-templates"]);

export function trialGuardFromEnv(env: Readonly<Record<string, string | undefined>>, home: string): TrialGuard | null {
  const stableDir = env["ORBITA_TRIAL_STABLE_DIR"];
  const trialDir = env["ORBITA_TRIAL_DATA_DIR"];
  if (stableDir === undefined || stableDir === "" || trialDir === undefined || trialDir === "") return null;
  return { stableDir: resolve(stableDir), trialDir: resolve(trialDir), home };
}

function trialRefusalMessage(guard: TrialGuard, rest: string): string {
  const same = rest === "" ? guard.trialDir : `${guard.trialDir}/${rest}`;
  return (
    `This is the Orbita trial build (体验版). The stable app's data directory "${guard.stableDir}" is read-only here: ` +
    "no tool may write to it, and shell commands may not reference it (only its skills/, skill-links/ and board-templates/ " +
    `folders are allowed in commands). This trial keeps its own copy of the same files under "${guard.trialDir}" — ` +
    `the same path here is "${same}". Use that path instead. To only look at the stable copy, use the read tool.`
  );
}

export function trialStableRefusal(toolName: string, input: Record<string, unknown>, cwd: string, guard: TrialGuard): string | null {
  const stable = guard.stableDir.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (PATH_MUTATING_TOOLS.has(toolName)) {
    const target = input["path"];
    if (typeof target !== "string" || target === "") return null;
    const resolved = resolve(toolTargetPath(target, cwd, { home: guard.home }));
    const rel = relative(stable, resolved.replace(/[A-Z]/g, (c) => c.toLowerCase()));
    if (rel.startsWith("..") || isAbsolute(rel)) return null;
    return trialRefusalMessage(guard, resolved.slice(guard.stableDir.length + 1));
  }
  if (COMMAND_TOOLS.has(toolName)) {
    const command = input["command"];
    if (typeof command !== "string" || command === "") return null;
    const home = guard.home.replace(/\/+$/, "");
    const normalized = command
      .replaceAll("\\ ", " ")
      .replace(/(^|[\s"'=:(])(~|\$HOME|\$\{HOME\})(?=\/)/g, (_m, lead: string) => `${lead}${home}`);
    // 只把 ASCII 字母折成小写：长度不变，下标能回到 normalized 里取原样大小写的路径
    const haystack = normalized.replace(/[A-Z]/g, (c) => c.toLowerCase());
    let index = haystack.indexOf(stable);
    while (index !== -1) {
      const after = index + stable.length;
      const next = haystack[after];
      if (next === undefined || !/[a-z0-9_-]/.test(next)) {
        const tail = next === "/" ? (/^[^\s"'`;|&)]*/.exec(normalized.slice(after + 1))?.[0] ?? "") : "";
        if (!TRIAL_BASH_ALLOWED.has(tail.split("/")[0]?.toLowerCase() ?? "")) return trialRefusalMessage(guard, tail);
      }
      index = haystack.indexOf(stable, index + 1);
    }
    return null;
  }
  return null;
}

/**
 * 生成工具调用闸门。纯逻辑，可被测试穷尽。
 *
 * protectedPaths 缺席（旧测试、或主进程没给）= 不做禁区检查。
 * 抬超时**原地改 `event.input`**（kernel-turn.ts 给的是入参的拷贝，改了就回传新参数），跑在受保护路径判定之前。
 * computer 缺席 = 电脑使用工具组没注册（实验开关关着）：不做预算计数。
 * 一轮一份 gate（开轮装配），所以计数天然是**按轮重置**的
 * （预算口径见 shared/computer-guard.ts：读写件都计入，截图也吃上下文）。
 */
export function createToolCallGate(
  protectedPaths: readonly string[] = [],
  cwd: string = process.cwd(),
  computer?: ComputerUseBudgetHooks,
  trial: TrialGuard | null = trialGuardFromEnv(process.env, homedir()),
) {
  /** 本轮已尝试的电脑使用次数（软限挡下的重试也计数：那正是硬限要接住的情况） */
  let computerCalls = 0;
  /** 本轮第一次 computer_* 的时刻；null = 还没开始（20 分钟从这一步起算，不是从开轮） */
  let computerStartedAt: number | null = null;
  const clock = computer?.now ?? (() => Date.now());
  return (event: ToolCallLike): ToolCallGateResult => {
    raiseCommandTimeout(event.toolName, event.input);
    const trialRefusal = trial === null ? null : trialStableRefusal(event.toolName, event.input, cwd, trial);
    if (trialRefusal !== null) return { block: true, reason: trialRefusal };
    const refusal = protectedPathRefusal(event.toolName, event.input, protectedPaths, cwd);
    if (refusal !== null) return { block: true, reason: refusal };
    if (computer !== undefined && isComputerUseTool(event.toolName)) {
      const now = clock();
      const verdict = judgeComputerUseBudget({ count: computerCalls, startedAt: computerStartedAt, now });
      // 每一次尝试都计数（含被软限挡下的重试）：第 91 次要能中断本轮
      computerCalls += 1;
      if (computerStartedAt === null) computerStartedAt = now;
      if (verdict.level === "hard") computer.abort(verdict.message);
      if (verdict.level !== "ok") return { block: true, reason: verdict.message };
    }
    return {};
  };
}
