/**
 * Office「指哪打哪」——xlsx / pptx 的应用内渲染、点击标注与 agent 批改的契约。
 * IPC 四层契约的第 1 层（与实做同一次提交）。
 *
 * **渲染只用 `view <file> html`**：实测输出是自包含 HTML（内联样式与 data URI 图片），
 * 不需要任何外部浏览器；截图走 Electron 自己的 `capturePage`，不用 `view screenshot`
 * （它要求机器上装着 Chrome / Edge，且没有配置项）。位图链路见主进程 office/ipc.ts。
 *
 * **改只用 `batch`**：`set` / `add` / `remove` 拼成一条 JSON 数组，一次 open/save。
 * 默认是 atomic 的——任何一项失败整批回滚，所以「改了一半」不会落盘。禁 `open` /
 * resident / `refresh`（见 docs 调研：resident 有 CPU 100% 与 TMPDIR 长路径两条已知问题，
 * 我们不需要它；batch 单独跑就是一次 open/save 循环）。
 *
 * **标注路径就是 officecli 的 DOM path**（`view html` 的 `[data-path]` 与 `get` 的输出同源）：
 *   xlsx  `/Sheet1/B2`、区间 `/Sheet1/B2:D5`
 *   pptx  `/slide[3]/table[@id=3]`、`/slide[1]/shape[@id=100000]`
 * 用户在预览里点一下，路径就进输入框（见 shared/quote.ts 的 office 字段），模型据此调
 * `edit_office`，不需要自己数格子。
 */
import type { FileListRequest } from "./files.ts";
import type { XlsxCellEdit } from "./xlsx.ts";

export type OfficeFormat = "xlsx" | "pptx";

/**
 * OfficeCLI 的超时（每次调用都杀整棵进程树）。
 *
 * **为什么不是统一的 15 秒**：验收实测同一台机器上单个 `officecli get` 0.62–23.8 s
 * （`get / --depth 2` 23.2 s）、`view html` 9–13 s——.NET 单文件冷启动 + Defender 扫描
 * 让同一条命令能在 0.3 s 与 24 s 之间跳。15 秒会把正常调用误杀成「读取超时」，用户
 * 看到的是能力坏了。分档之后的数字都留了一个数量级的余量，同时仍是**硬上限**：
 * 到点 killTree，工具拿到一句可读的超时文案，进程不会挂在后台。
 *
 * - 验活：只跑 `--version`（正常 <1 s），15 秒足够；
 * - 读 / 渲染 / 批写：60 秒（实测最慢 23.8 s，留两倍半余量）。
 */
export const OFFICE_PROBE_TIMEOUT_MS = 15_000;
export const OFFICE_READ_TIMEOUT_MS = 60_000;
export const OFFICE_RENDER_TIMEOUT_MS = 60_000;
export const OFFICE_BATCH_TIMEOUT_MS = 60_000;

/** 一次渲染最多收多少 HTML（超过就不塞进 iframe，退回网格 / 大纲——几 MB 的 srcdoc 会把面板卡死） */
export const OFFICE_HTML_MAX_BYTES = 8 * 1024 * 1024;

/** 一次 batch 最多几项操作：模型一口气改几十格时，拆成几次比一条巨大的 argv 安全 */
export const OFFICE_MAX_OPS = 40;

/**
 * 备份保留策略 A（用户 2026-12-17 选定）：每会话最多 20 个**可回退**批次（已提交 +
 * 正在开批的预留）、总体积 512MB。超限只删最旧的已提交批次；`uncertain` / `preparing`
 * 绝不自动删——它们可能代表「文件已经改了、但这份备份还是唯一的回退路径」。额度被它们
 * 占满时新编辑不备份，但照常写入（`canRevert` 为 false）。
 */
export const OFFICE_MAX_COMMITTED_BATCHES = 20;
export const OFFICE_BACKUP_TOTAL_BYTES = 512 * 1024 * 1024;

/** 一页 / 一格路径的最大长度（长的多半是模型拼坏了） */
export const OFFICE_MAX_PATH_CHARS = 500;

/** 二进制从哪儿找到的（设置页与工具错误里如实说来源） */
export type OfficeBinSource = "settings" | "env" | "packaged" | "dev" | "common";

/** 探测时试过的一个候选路径，以及它为什么没用上（文案由 renderer 按语言拼） */
export interface OfficeProbeAttempt {
  path: string;
  why: "missing" | "timeout" | "exit";
  /** why === "exit" 时的退出码（进程被信号杀掉时 null） */
  exit?: number | null;
}

/**
 * OfficeCLI 不可用的原因。
 *
 * **主进程只回事实，不回整句**：这句人话会渲染在英文界面里，而主进程不知道用户选的
 * 是哪一种语言（同 latex-settings-rows.ts 的教训：主进程写的句子总会在另一种语言下露馅）。
 * renderer 用 `officeText.ts` 把 code / path / 数字拼成句子。
 */
export type OfficeUnavailableReason =
  | { code: "no-candidates" }
  | { code: "all-failed"; attempts: OfficeProbeAttempt[] };

/** OfficeCLI 的可用性快照；`available:false` 时 `failure` 是为什么不可用 */
export interface OfficeStatus {
  available: boolean;
  version: string | null;
  source: OfficeBinSource | null;
  /** 找到的可执行文件绝对路径 */
  bin: string | null;
  failure: OfficeUnavailableReason | null;
}

/**
 * 渲染请求：白名单字段与 fs:read 相同（root/dir 由主进程再核一遍），`dir` 就是文件路径。
 * 只认 .xlsx / .pptx——其余格式不进这条通道。
 */
export type OfficeRenderRequest = FileListRequest;

/**
 * 渲染失败的原因。同上：只回事实（格式、数字、引擎原话），句子在 renderer 按语言拼。
 */
export type OfficeRenderFailure =
  | { code: "unsupported-format" }
  | { code: "html-too-large"; megabytes: number; limitMegabytes: number }
  | { code: "render-timeout"; seconds: number }
  | { code: "render-failed"; exit: number | null; output: string }
  | { code: "render-no-html"; preview: string }
  | { code: "not-installed"; reason: OfficeUnavailableReason };

/**
 * 渲染结果。`unavailable` 不是异常：OfficeCLI 没装 / 跑不动是**正常降级**，
 * 面板据此退回网格 / 大纲并显示一行说明（不弹错误条）。
 */
export type OfficeRenderResult =
  | { kind: "html"; html: string; version: string; elapsedMs: number }
  | { kind: "unavailable"; failure: OfficeRenderFailure };

/** 一次改动：给 UI 的清单条目（path 是 officecli 的 DOM path） */
export interface OfficeChange {
  /** 稳定 id（一次编辑里 index + timestamp），React key 用 */
  id: string;
  command: "set" | "add" | "remove";
  path: string;
  /** 改前的值（空格子的 get 会失败 → null）；add 恒为 null */
  before: string | null;
  /** 改后的值（remove 恒为 null；add 是新建元素的中文描述） */
  after: string | null;
  /**
   * 谁改的：人的网格编辑（`fs:write-xlsx`）或 agent 的 `edit_office`。两者进**同一份
   * 清单**（同一份文件的这一批改动，回退也是同一批），作者只影响面板上的标签。
   * 省略 = 早于这个字段的旧清单（按 agent 显示）。
   */
  author?: "user" | "agent";
}

export interface OfficeChangeFailure {
  path: string;
  error: string;
}

/**
 * 一批备份在盘上的状态（`manifest.json` 的 state）。旧清单没有这个字段，按 committed 处理。
 *   preparing：清单已写、备份字节可能还没就位（崩在复制之前/之中）
 *   prepared：备份已原子落盘、文件尚未改（编辑中断留下的可恢复批次）
 *   committed：编辑成功、清单已记上 items
 *   uncertain：写批次超时或结果不确定，备份与清单都保留，等用户回退或放弃
 */
export type OfficeBatchState = "preparing" | "prepared" | "committed" | "uncertain";

/** 一份文件当前的改动清单（一轮内多笔编辑聚合成一份） */
export interface OfficeChanges {
  /** 没有改动时 file 为请求里的路径、items 为空 */
  file: string;
  items: OfficeChange[];
  /** 这批改动开始前的备份（在主进程的 userData 里；回退用它还原） */
  backup: string | null;
  startedAt: number | null;
  /** 批次状态；没有批次时 null。items 为空但 backup 非空 = 可恢复的中断批次 */
  state: OfficeBatchState | null;
}

/** `edit_office` 的一次操作。add 的 path 是**父路径**（往哪加），set/remove 是目标路径 */
export interface OfficeOp {
  op: "set" | "add" | "remove";
  path: string;
  /** add 必填：officecli 的元素类型（shape / textbox / table / slide …） */
  type?: string;
  /** set / add 的属性（officecli 的 prop 名与值；value / text / bold / x / y …） */
  props?: Record<string, string | number | boolean>;
}

/** agent → 主进程的请求（`officeRequest` 事件） */
export type OfficeAgentRequest =
  | {
      kind: "read";
      /** 绝对路径（主进程按会话根再核一遍） */
      file: string;
      /** DOM path，默认 / */
      path?: string;
      /** get 的层级（默认 2：够看清一页 / 一张表的成员） */
      depth?: number;
    }
  | { kind: "edit"; file: string; ops: OfficeOp[] };

/** 主进程 → agent 的回执 */
export type OfficeAgentOutcome =
  | { ok: true; kind: "read"; text: string }
  | {
      ok: true;
      kind: "edit";
      file: string;
      version: string;
      elapsedMs: number;
      items: OfficeChange[];
      failures: OfficeChangeFailure[];
      /** 这批改动之前的备份是否存在（可回退） */
      canRevert: boolean;
      /** `canRevert:false` 时为什么没备份（工具层按事实告诉模型，不一律怪工作台） */
      noBackupReason?: OfficeNoBackupReason;
    }
  | { ok: false; error: string };

/**
 * 这一批没有备份的原因。三种事实分开说：
 *   no-workbench：会话工作台不可用（没有备份根目录）
 *   quota：配额腾不出空间（uncertain / preparing 占着额度，已提交批次删无可删）
 *   backup-failed：复制备份或写清单失败（文件被占用 / 磁盘写满）
 */
export type OfficeNoBackupReason = "no-workbench" | "quota" | "backup-failed";

/** 回退失败的原因（文案由 renderer 按语言拼；`io` 是系统原话，照原样给） */
export type OfficeRevertFailure =
  | { code: "no-session" }
  | { code: "no-edits" }
  | { code: "no-backup" }
  | { code: "file-locked" }
  /** 备份缺失 / 大小或 sha256 对不上：拒绝回退，原文件一个字节不动 */
  | { code: "backup-damaged" }
  | { code: "io"; detail: string };

/** 回退的回执（renderer 的「回退整批」按钮） */
export interface OfficeRevertResult {
  ok: boolean;
  /** 失败原因（ok:false 时） */
  failure?: OfficeRevertFailure;
  /** 还原回文件里的改动条数 */
  restored: number;
}

/** 放弃备份（只允许 prepared / preparing / uncertain；已提交的批次必须走回退） */
export type OfficeDiscardFailure =
  | { code: "no-session" }
  | { code: "no-edits" }
  | { code: "not-discardable" }
  | { code: "io"; detail: string };

export interface OfficeDiscardResult {
  ok: boolean;
  /** 失败原因（ok:false 时） */
  failure?: OfficeDiscardFailure;
}

/**
 * 文件路径的**比较键**：`\` 与 `/` 视为同一分隔符、折叠重复分隔符、去掉末尾斜杠；
 * Windows 风格路径（盘符 / UNC）整串小写化（Windows 文件系统不区分大小写）。
 *
 * 为什么需要它：主进程手里的路径来自 `realpath`（`C:\...\Home\a.xlsx`），渲染层手里的
 * 是「根 + "/" + 文件名」（`C:\...\Home/a.xlsx`）——直接用 `===` 比，两个都合法却永远不等，
 * `office:changed` 就永远命中不了（2026-11-14 验收 B1）。
 *
 * **不许引入 node:path**（shared 是 renderer 也加载的一层）：分隔符与大小写规则在这里
 * 自己实现，纯函数、单测钉住。
 */
export function officeFileKey(path: string): string {
  let value = path.trim().replace(/\\/g, "/");
  // UNC（`//server/share`）开头的两个斜杠是语义的一部分，折叠时留着
  value = value.startsWith("//")
    ? `//${value.slice(2).replace(/\/{2,}/g, "/")}`
    : value.replace(/\/{2,}/g, "/");
  if (value.length > 1 && value.endsWith("/")) value = value.replace(/\/+$/, "");
  const windowsStyle = /^[A-Za-z]:\//.test(value) || value.startsWith("//");
  return windowsStyle ? value.toLowerCase() : value;
}

/** 两个文件路径是不是同一份（分隔符 / 大小写 / 末尾斜杠不敏感；见 officeFileKey） */
export function sameOfficePath(a: string, b: string): boolean {
  return officeFileKey(a) === officeFileKey(b);
}

/** xlsx 区间里有多少格（`/Sheet1/A1:C5` → 15；单格 → 1；不是单元格 / 区间 → null） */
export function xlsxRangeCellCount(path: string): number | null {
  const range = xlsxRangeOf(path);
  if (range === null) return null;
  const split = (cell: string): { col: number; row: number } | null => {
    const match = /^([A-Z]+)([0-9]+)$/.exec(cell);
    if (match === null) return null;
    return { col: xlsxColumnIndex(match[1] as string), row: Number(match[2]) };
  };
  const from = split(range.from);
  const to = split(range.to);
  if (from === null || to === null) return null;
  const cols = Math.abs(to.col - from.col) + 1;
  const rows = Math.abs(to.row - from.row) + 1;
  return cols * rows;
}

/** 把文件改成可执行的绝对路径；认不出格式返回 null */
export function officeFormatOf(path: string): OfficeFormat | null {
  if (/\.xlsx$/i.test(path)) return "xlsx";
  if (/\.pptx$/i.test(path)) return "pptx";
  return null;
}

/**
 * 规范化一个 data-path：必须是 `/` 开头的绝对 DOM path，不许含空白 / 换行 / 引号
 * （会把 batch 的 JSON 拼坏）；超过上限的当作模型拼坏了。返回 null = 不认。
 */
export function normalizeOfficePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > OFFICE_MAX_PATH_CHARS) return null;
  if (!trimmed.startsWith("/")) return null;
  if (/[\s"'`<>]/.test(trimmed)) return null;
  if (trimmed.includes("..")) return null;
  return trimmed;
}

/** xlsx 单元格路径拆成「表名 + 单元地址」（`/Sheet1/B2` → Sheet1 / B2）；不是单元格返回 null */
export function xlsxCellOf(path: string): { sheet: string; cell: string } | null {
  const match = /^\/([^/]+)\/([A-Za-z]{1,3}[0-9]{1,7})$/.exec(path);
  if (match === null) return null;
  return { sheet: match[1] as string, cell: (match[2] as string).toUpperCase() };
}

/** 列字母 → 0 起的列号（A=0, Z=25, AA=26） */
export function xlsxColumnIndex(letters: string): number {
  let index = 0;
  for (const char of letters.toUpperCase()) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

/** 列号 → 列字母（0=A）；非法值回空串（调用方按「不是单元格」处理） */
export function xlsxColumnLabel(index: number): string {
  if (!Number.isInteger(index) || index < 0) return "";
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** `/Sheet1/B2:D5` 拆成两端；`/Sheet1/B2` 当作单元点 */
export function xlsxRangeOf(path: string): { sheet: string; from: string; to: string } | null {
  const match = /^\/([^/]+)\/([A-Za-z]{1,3}[0-9]{1,7})(?::([A-Za-z]{1,3}[0-9]{1,7}))?$/.exec(path);
  if (match === null) return null;
  const from = (match[2] as string).toUpperCase();
  return { sheet: match[1] as string, from, to: (match[3] ?? match[2] as string).toUpperCase() };
}

/**
 * 两次点单元格 → 一个区间路径。同一张表才成立（跨表没有可表达的形式），
 * 顺序按左上 / 右下归一（反向拖动与反向 shift 点选同一结果）。
 */
export function xlsxRangePath(anchor: string, target: string): string | null {
  const a = xlsxCellOf(anchor);
  const b = xlsxCellOf(target);
  if (a === null || b === null || a.sheet !== b.sheet) return null;
  if (a.cell === b.cell) return anchor;
  const split = (cell: string): { col: number; row: number } => {
    const match = /^([A-Z]+)([0-9]+)$/.exec(cell) as RegExpExecArray;
    return { col: xlsxColumnIndex(match[1] as string), row: Number(match[2]) };
  };
  const first = split(a.cell);
  const second = split(b.cell);
  const left = Math.min(first.col, second.col);
  const right = Math.max(first.col, second.col);
  const top = Math.min(first.row, second.row);
  const bottom = Math.max(first.row, second.row);
  return `/${a.sheet}/${xlsxColumnLabel(left)}${top}:${xlsxColumnLabel(right)}${bottom}`;
}

/**
 * 路径 → 给人看的标注（chip 上、输入框引用里都用它）：
 *   xlsx  `/Sheet1/B2:D5` → `Sheet1!B2:D5`
 *   pptx  `/slide[3]/table[@id=3]` → 原样（DOM path 就是模型的坐标系）
 */
export function officeDisplayPath(format: OfficeFormat, path: string): string {
  if (format !== "xlsx") return path;
  const range = xlsxRangeOf(path);
  if (range === null) return path;
  return range.from === range.to ? `${range.sheet}!${range.from}` : `${range.sheet}!${range.from}:${range.to}`;
}

/** batch 请求里的一项（形状与 officecli batch 的 JSON 数组一致） */
export interface OfficeBatchItem {
  command: "get" | "set" | "add" | "remove";
  path?: string;
  parent?: string;
  type?: string;
  props?: Record<string, string>;
}

/** props 一律转成字符串：officecli 的 --prop 值就是文本，数字 / 布尔交给它自己解析 */
export function officePropsOf(props: Record<string, string | number | boolean> | undefined): Record<string, string> | undefined {
  if (props === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(props)) {
    if (key === "" || key.includes(" ")) continue;
    out[key] = typeof value === "boolean" ? (value ? "true" : "false") : String(value);
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * 一次编辑 → 「先读后写」两条 batch 请求。
 *
 * - `reads`：`set` / `remove` 在改之前取一份旧值（`add` 没有旧值）。
 *   单独一条 batch、`--best-effort`：空格子的 get 会失败，但读不改盘，
 *   不能让它把整批回滚掉。
 * - `items`：真正的写，默认 atomic（任何一项失败整批不落盘）。
 *
 * 读与写分开的第二个理由：reads 里的失败是**信息**（这格本来就没有内容），
 * 不是错误——合在一条 atomic batch 里，一个空格子就能让整次编辑失败。
 */
export function buildOfficeBatch(ops: readonly OfficeOp[]): { reads: OfficeBatchItem[]; items: OfficeBatchItem[] } {
  const reads: OfficeBatchItem[] = [];
  const items: OfficeBatchItem[] = [];
  for (const op of ops) {
    const path = normalizeOfficePath(op.path);
    if (path === null) continue;
    if (op.op === "set") {
      reads.push({ command: "get", path });
      const props = officePropsOf(op.props);
      items.push({ command: "set", path, ...(props === undefined ? {} : { props }) });
    } else if (op.op === "remove") {
      reads.push({ command: "get", path });
      items.push({ command: "remove", path });
    } else {
      const props = officePropsOf(op.props);
      const type = (op.type ?? "").trim();
      items.push({
        command: "add",
        parent: path,
        ...(type === "" ? {} : { type }),
        ...(props === undefined ? {} : { props }),
      });
    }
  }
  return { reads, items };
}

/** batch --json 的一条结果（只取这里用得上的字段） */
export interface OfficeBatchResultItem {
  index: number;
  success: boolean;
  /** get 的正文（第一个匹配节点的 text / 标题） */
  text: string | null;
  /** add 成功时新建元素的路径 */
  addedPath: string | null;
  error: string | null;
}

export interface OfficeBatchReport {
  success: boolean;
  results: OfficeBatchResultItem[];
  failed: number;
  /** 解析不了 JSON（老版本 / 被截断）时为 null，原文进 detail */
  parsed: boolean;
}

/** 从 get 的 output 里取一句可读的值（cell.text / 元素标题 / 第一行预览） */
function readTextOf(output: unknown): string | null {
  if (typeof output === "string") return output.trim() === "" ? null : output.trim();
  if (typeof output !== "object" || output === null) return null;
  const record = output as { results?: unknown; text?: unknown; title?: unknown; preview?: unknown };
  if (Array.isArray(record.results) && record.results.length > 0) {
    const first = record.results[0];
    if (typeof first === "object" && first !== null) {
      const item = first as { text?: unknown; title?: unknown; preview?: unknown };
      for (const value of [item.text, item.title, item.preview]) {
        if (typeof value === "string" && value.trim() !== "") return value.trim();
      }
      return null;
    }
  }
  if (typeof record.text === "string" && record.text.trim() !== "") return record.text.trim();
  if (typeof record.title === "string" && record.title.trim() !== "") return record.title.trim();
  return null;
}

/**
 * 解析 `batch --json` 的输出。老版本 / 被截断时 `parsed:false`——调用方退成
 * 「按退出码判断」，不把一次成功的编辑报成失败。
 */
export function parseOfficeBatchReport(stdout: string): OfficeBatchReport {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { success: false, results: [], failed: 0, parsed: false };
  }
  const data = typeof raw === "object" && raw !== null ? (raw as { success?: unknown; data?: unknown }).data : null;
  const resultsRaw =
    typeof data === "object" && data !== null ? (data as { results?: unknown }).results : undefined;
  if (!Array.isArray(resultsRaw)) return { success: false, results: [], failed: 0, parsed: false };
  const results: OfficeBatchResultItem[] = [];
  for (const entry of resultsRaw) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as { index?: unknown; success?: unknown; output?: unknown; error?: unknown };
    const index = typeof item.index === "number" ? item.index : results.length;
    const outputText = readTextOf(item.output);
    const addedMatch = outputText === null ? null : /^Added .* at (\/\S*)$/.exec(outputText);
    results.push({
      index,
      success: item.success === true,
      text: addedMatch === null ? outputText : null,
      addedPath: addedMatch === null ? null : (addedMatch[1] as string),
      error: typeof item.error === "string" ? item.error : null,
    });
  }
  const failed = results.filter((item) => !item.success).length;
  return { success: failed === 0, results, failed, parsed: true };
}

/**
 * 人的网格编辑（`fs:write-xlsx` 的一批）→ 改动清单条目。写回是全有全无的，所以条目
 * 就是请求里的那批改动。`path` 用 officecli 同一套写法（`/Sheet1/B2`）——面板上两种
 * 来源的条目因此长得一模一样，点过去的定位逻辑也还是那一份。
 */
export function officeChangesFromCellEdits(edits: readonly XlsxCellEdit[], stamp: number): OfficeChange[] {
  const items: OfficeChange[] = [];
  const seen = new Set<string>();
  edits.forEach((edit, index) => {
    const key = `${edit.sheet}\u0000${edit.row}\u0000${edit.col}`;
    if (seen.has(key)) return;
    seen.add(key);
    const path = `/${edit.sheet}/${xlsxColumnLabel(edit.col - 1)}${edit.row}`;
    const formula = typeof edit.formula === "string" ? edit.formula.trim().replace(/^=/, "") : "";
    const after =
      formula !== ""
        ? `=${formula}`
        : edit.value === null || edit.value === undefined
          ? null
          : String(edit.value);
    items.push({
      id: `grid:${stamp}:${index}`,
      command: "set",
      path,
      before: edit.before ?? null,
      after,
      author: "user",
    });
  });
  return items;
}

/**
 * batch 结果 + 编辑前的读数 → 改动清单。`reads` 与 `ops` 里的 set/remove 一一对应
 * （buildOfficeBatch 保序），所以按 op 自己的读写位置取旧值。
 */
export function officeChangesFromBatch(
  ops: readonly OfficeOp[],
  report: OfficeBatchReport,
  reads: readonly OfficeBatchResultItem[],
  stamp: number,
): { items: OfficeChange[]; failures: OfficeChangeFailure[] } {
  const items: OfficeChange[] = [];
  const failures: OfficeChangeFailure[] = [];
  let readIndex = 0;
  ops.forEach((op, index) => {
    const path = normalizeOfficePath(op.path) ?? op.path;
    const result = report.results.find((entry) => entry.index === index) ?? null;
    const before =
      op.op === "add" ? null : (reads[readIndex]?.text ?? null);
    if (op.op !== "add") readIndex += 1;
    if (result === null || !result.success) {
      failures.push({ path, error: result?.error ?? "officecli did not report this item" });
      return;
    }
    if (op.op === "set") {
      const props = officePropsOf(op.props) ?? {};
      const after =
        props["value"] ?? props["text"] ?? (Object.keys(props).length > 0 ? Object.entries(props).map(([k, v]) => `${k}=${v}`).join(", ") : "");
      items.push({ id: `${stamp}:${index}`, command: "set", path, before, after, author: "agent" });
      return;
    }
    if (op.op === "remove") {
      items.push({ id: `${stamp}:${index}`, command: "remove", path, before, after: null, author: "agent" });
      return;
    }
    const added = result.addedPath ?? path;
    items.push({
      id: `${stamp}:${index}`,
      command: "add",
      path: added,
      before: null,
      after: officePropsOf(op.props)?.["text"] ?? officePropsOf(op.props)?.["value"] ?? (op.type ?? ""),
      author: "agent",
    });
  });
  return { items, failures };
}
