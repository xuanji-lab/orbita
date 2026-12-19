/**
 * Office 的能力面（主进程持有）—— 渲染、读取、批改、改动清单与回退。
 *
 * **为什么批改在主进程**：备份要落在会话工作台（`workbench/office-backups/`），改动清单
 * 要跨多次工具调用聚合，两条都是「会话级、进程级只有一份」的状态；agent 进程每轮都是新的，
 * 放在那里第二遍就会丢。同理 OfficeCLI 的定位与验活也只做一次（`OfficeCliResolver` 缓存）。
 *
 * **写盘纪律**：
 *   0. **写前检查**：`edit_office` 改 .xlsx 时先过 xlsx worker 里的 `xlsx/guard.ts`
 *      （保护表 / 共享公式 / 危险公式），**在创建备份之前**拒绝；主进程只发 guard 消息，
 *      不自己解包；人的网格保存由 `edit.ts` 在解包时做同一套判定。
 *   1. 一次编辑先备份（**这批改动的第一次**编辑时做，之后追加到同一份清单里）；
 *      这一批一次都没改成（atomic 回滚 / 超时 / 批次被拒）就删掉刚做的空备份**并注销
 *      这一批**——下一次编辑重新备份（否则失败之后成功的改动会落进一个 backup:null
 *      的批次里，回退按钮永远是灰的）；
 *   2. 改前的旧值用一条独立的 `--best-effort` 读批次取（读不改盘，空格子的 get 失败
 *      不该把整批回滚）；
 *   3. 真正的写批次用 officecli 默认的 atomic（任何一项失败整批不落盘）；
 *   4. 同一份文件的编辑排队（一次只跑一批）——用户可能在两个窗口里同时点；
 *   5. 落盘后广播 `office:changed`，面板重新渲染 + 网格重读。
 */
import { copyFile, mkdir, readFile, readdir, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { writeJsonAtomic } from "../atomic-write.ts";
import { writeBytesAtomic } from "../atomic-write.ts";
import {
  buildOfficeBatch,
  officeChangesFromBatch,
  OFFICE_BATCH_TIMEOUT_MS,
  officeFormatOf,
  parseOfficeBatchReport,
  xlsxCellOf,
  xlsxColumnIndex,
  xlsxColumnLabel,
  xlsxRangeOf,
  type OfficeAgentOutcome,
  type OfficeBatchResultItem,
  type OfficeBinSource,
  type OfficeChanges,
  type OfficeChange,
  type OfficeOp,
  type OfficeRenderResult,
  type OfficeRevertResult,
  type OfficeStatus,
  type OfficeUnavailableReason,
} from "../../shared/office.ts";
import { fillMissingFormulaCaches, formulaCellKey, isNumericValue } from "./xlsx-cache.ts";
import type { XlsxWriteResult } from "../../shared/xlsx.ts";
import {
  guardXlsxInWorker,
} from "../xlsx/service.ts";
import type { XlsxGuardFormula, XlsxGuardInput, XlsxGuardRefusal, XlsxGuardRegion } from "../xlsx/guard.ts";
import {
  getOfficeText,
  renderOfficeHtml,
  resolveOfficeCli,
  runOfficeBatch,
  runOfficeCli,
  type OfficeCandidate,
  type OfficeRunResult,
  type OfficeRunner,
} from "./cli.ts";

/** 一份文件这一批改动的账（备份 + 累积的清单） */
interface ChangeBatch {
  /** 这批改动开始前的备份；null = 备份失败 / 会话没有工作台（清单照记，但不能回退） */
  backup: string | null;
  items: OfficeChange[];
  startedAt: number;
}

/**
 * 备份旁边的清单（`<backup>.json`）：`{ file, startedAt, items }`。
 * 进程内存记着同一份；落盘是为了**重启应用后「回退这批改动」还在**——备份本来就在盘上，
 * 清单只活在内存里的话，重启后那一堆备份就是没人认领的孤儿。adopt() 按 file 认领。
 */
interface ChangeBatchFile {
  file: string;
  startedAt: number;
  items: OfficeChange[];
}

export interface OfficeServiceDeps {
  /** 设置里的显式路径（每次现读：设置改了下一次渲染就生效） */
  configuredPath: () => Promise<string | undefined>;
  /** 按显式路径 / 环境 / 安装位置现算候选（顺序见 cli.ts） */
  candidatesFor: (configuredPath: string | undefined) => readonly OfficeCandidate[];
  /** 会话工作台的备份目录；返回 null = 这个会话没有可用的工作台（不备份、不可回退） */
  backupDir: (sessionId: string) => Promise<string | null>;
  /** 改动落盘后通知界面（主进程广播 office:changed） */
  notify?: (file: string) => void;
  /**
   * 写前检查（保护表 / 共享公式 / 危险公式）。默认走 xlsx worker——主进程只发消息，
   * 不在主进程里解一份 50 MB 的工作簿；测试注入进程内实现，不依赖打包产物。
   */
  guard?: (file: string, input: XlsxGuardInput) => Promise<XlsxGuardRefusal | null>;
  /** 测试注入：换掉真 spawn / 时间 */
  run?: OfficeRunner;
  now?: () => number;
}

/**
 * 可用性缓存：一次进程内只验活一次（`--version` 是冷启动级别的开销）。
 * 设置里的显式路径变了立刻作废；失败带 10 秒 TTL（用户刚装好不必重启应用）。
 */
interface ProbeResult {
  bin: string;
  version: string;
  source: OfficeBinSource;
}

/**
 * OfficeCLI 的锁失败文案（Windows 上通常是 Excel / 同步盘占着文件）。只用于识别，不往
 * 界面或工具结果里透原始 errno。
 */
const LOCK_HINT =
  /(EBUSY|EPERM|EACCES|file_locked|file locked|resource busy|being used by another process|sharing violation|cannot access the file|access to the path .* is denied|另一个程序|正由另一进程使用)/i;

/** A1 写法 → 1-based 行列（`xlsxRangeOf` 回的是这种写法）；不是单元格回 null */
function cellCoordOf(ref: string): { row: number; col: number } | null {
  const match = /^([A-Z]+)([0-9]+)$/.exec(ref);
  if (match === null) return null;
  return { row: Number(match[2]), col: xlsxColumnIndex(match[1] as string) + 1 };
}

/**
 * `/Sheet1/$D$3:$E$4` 这种绝对引用路径：把最后一段的 `$` 去掉再交给 shared/office.ts
 * 的路径解析（它只认 `D3` / `D3:E4`）。`$` 只可能出现在单元格段里（表名可以含 `$`）。
 * 现版 OfficeCLI（1.0.158）不认 `$` 路径（`Element not found: $B$2`），所以今天它写不进去；
 * 这里仍然按去掉 `$` 后的坐标判，是为了不把「将来版本认 `$`」变成一条绕过。
 */
function cellPathOf(path: string): string {
  const segments = path.split("/");
  const last = segments.pop() ?? "";
  segments.push(last.replace(/\$/g, ""));
  return segments.join("/");
}

/**
 * Excel 工作表名不允许这些字符（也限 31 字）：路径第一段不像表名时（例如 pptx 的
 * `/slide[1]`），不当作 xlsx 的写入目标——交给 OfficeCLI 报它自己的错。
 */
const isXlsxSheetName = (name: string): boolean =>
  name.length > 0 && name.length <= 31 && !/[:\\/?*\[\]]/.test(name);

/** `add` 一个 xlsx 单元格：路径是父表，目标在 `props.ref`（OfficeCLI 的 `add cell`） */
const isCellAdd = (op: OfficeOp): boolean =>
  op.op === "add" && (op.type ?? "").trim().toLowerCase() === "cell";

/** `add cell` 的目标引用（`B2` / `$B$2` / `B2:C3`）；缺了就不是合法目标 */
function addCellPathOf(sheet: string, op: OfficeOp): string | null {
  const ref = typeof op.props?.["ref"] === "string" ? op.props["ref"].trim() : "";
  if (ref === "") return null;
  const path = cellPathOf(`/${sheet}/${ref}`);
  return xlsxRangeOf(path) === null ? null : path;
}

/** 一次 `edit_office` 会碰到的工作表 / 区间 / 公式（guard.ts 的输入） */
interface XlsxGuardPlan {
  sheets: string[];
  regions: XlsxGuardRegion[];
  formulas: XlsxGuardFormula[];
}

/**
 * 把 ops 翻译成写前检查的坐标系。保护表按**路径第一段**判（整表 / 表格对象路径也算）；
 * 共享公式按单格 / 区间判；**公式看 `props.arrayformula` 与 `props.formula`**（OfficeCLI
 * 里两者都会写 `<f>`，同时给时 arrayformula 胜出）；`props.value` / `props.text` 里的
 * 字符串经 `prepareXlsxCellOps` 强制为文本（OfficeCLI 的 `type=string`），不按公式执行。
 * 进这里之前 props 键已由 `normalizeXlsxCellProps` 压成小写（OfficeCLI 不区分大小写）。
 */
function xlsxGuardPlanOf(ops: readonly OfficeOp[]): XlsxGuardPlan {
  const sheets = new Set<string>();
  const regions: XlsxGuardRegion[] = [];
  const formulas: XlsxGuardFormula[] = [];
  for (const op of ops) {
    const sheet = op.path.split("/").filter((segment) => segment !== "")[0];
    if (sheet === undefined || !isXlsxSheetName(sheet)) continue;
    sheets.add(sheet);

    const range = xlsxRangeOf(cellPathOf(op.path));
    const from = range === null ? null : cellCoordOf(range.from);
    const to = range === null ? null : cellCoordOf(range.to);
    if (range !== null && from !== null && to !== null) {
      regions.push({
        sheet: range.sheet,
        fromRow: Math.min(from.row, to.row),
        fromCol: Math.min(from.col, to.col),
        toRow: Math.max(from.row, to.row),
        toCol: Math.max(from.col, to.col),
      });
    }
    if (op.op !== "set" || from === null || range === null) continue;
    const props = op.props;
    const arrayFormula = typeof props?.["arrayformula"] === "string" ? props["arrayformula"].trim() : "";
    const formula = typeof props?.["formula"] === "string" ? props["formula"].trim() : "";
    // OfficeCLI 同时拿到 formula 与 arrayformula 时 arrayformula 胜出（真机实测）
    const active = arrayFormula !== "" ? arrayFormula : formula;
    if (active !== "") formulas.push({ sheet: range.sheet, row: from.row, col: from.col, formula: active });
  }
  return { sheets: [...sheets], regions, formulas };
}

/** 这次 op 会不会写 xlsx 单元格（set 单格/区间，或 add cell） */
function isXlsxCellOp(op: OfficeOp): boolean {
  if (isCellAdd(op)) return true;
  if (op.op !== "set") return false;
  const path = cellPathOf(op.path);
  return xlsxCellOf(path) !== null || xlsxRangeOf(path) !== null;
}

/**
 * xlsx 单元格 ops 的 props 键归一成小写。OfficeCLI **不区分 props 名大小写**（真机实测
 * `{Text:"=1+1"}` / `{FORMULA:"=WEBSERVICE(...)"}` 都生效），而 prepare / guard 只认小写，
 * 不归一就是一条绕过。同一个键出现多种大小写（`{ value: 1, VALUE: 2 }`）时**拒绝整批**：
 * 谁赢应该由我们说了算，不能留给 OfficeCLI 的键序。
 * 只作用于 xlsx 单元格 ops（单格/区间 set、add cell）；pptx / docx 路径原样不动。
 */
function normalizeXlsxCellProps(
  ops: readonly OfficeOp[],
): { ok: true; ops: OfficeOp[] } | { ok: false; error: string } {
  const out: OfficeOp[] = [];
  for (const [index, op] of ops.entries()) {
    if (!isXlsxCellOp(op) || op.props === undefined) {
      out.push(op);
      continue;
    }
    const props: Record<string, string | number | boolean> = {};
    const seen = new Map<string, string>();
    for (const [key, entry] of Object.entries(op.props)) {
      const lower = key.trim().toLowerCase();
      const previous = seen.get(lower);
      if (previous !== undefined) {
        return {
          ok: false,
          error:
            `ops[${index}].props has duplicate keys "${previous}" and "${key}" that differ only by case; ` +
            "OfficeCLI treats prop names case-insensitively, so which one wins is ambiguous — nothing was written.",
        };
      }
      seen.set(lower, key);
      props[lower] = entry;
    }
    out.push({ ...op, props });
  }
  return { ok: true, ops: out };
}

/**
 * `add cell` 在真机上就是「建 / 覆盖这一格」（2026-12-19 验过：对已存在的格也是覆盖），
 * 但它的 `value` 会把 `+1` 写成 `1`（`set` 不会，见下）。所以统一成 `set`：目标由
 * `props.ref` 定（去掉 `$`——OfficeCLI 的 set 路径只认 `B2`），`ref` 不进 set 的 props。
 * 其它类型的 add（shape / slide / row …）原样返回。
 */
function asCellSetOp(op: OfficeOp): OfficeOp {
  if (!isCellAdd(op)) return op;
  const sheet = op.path.split("/").filter((segment) => segment !== "")[0] ?? "";
  const path = isXlsxSheetName(sheet) ? addCellPathOf(sheet, op) : null;
  if (path === null) return op;
  const props: Record<string, string | number | boolean> = {};
  for (const [key, entry] of Object.entries(op.props ?? {})) {
    if (key !== "ref") props[key] = entry;
  }
  return { op: "set", path, ...(Object.keys(props).length === 0 ? {} : { props }) };
}

/**
 * xlsx 单元格写入的写前整形（`applyEdits` 的 .xlsx 分支）：
 *   1. `add cell` → `set`（见 asCellSetOp）；
 *   2. 字符串值一律 `type=string`：OfficeCLI 的 `value` 默认把 `=` 开头当公式、`+1`/`-1`
 *      当数字（真机验过：`value="=1+1"` 落成 `<f>1+1</f>`）；更阴的是 `type=number|boolean`
 *      **不**阻止 `value="=..."` 变公式（同样验过），所以无条件覆盖 type。这是 P0-3 的实做；
 *   3. `props.text` 是 OfficeCLI xlsx 单元格的另一个值通道（工具描述里列了它），行为与
 *      `value` 一样会把 `=` 当公式、`+1` 当数字，而且**与 value 同时给时 text 胜出**。
 *      所以这里把 text 也规范进来：无公式时 text 覆盖 value，统一改写成
 *      `{ value: String(text), type: "string" }` 并删掉 text。
 *   4. `formula` / `arrayformula` 是公式通道（OfficeCLI 写普通/数组公式；真机实测两者
 *      同时给时 **arrayformula 胜出**）。只要有公式：删掉 value / text（否则 text 可能
 *      赢过公式），并在两者并存时删掉被压过的 formula，只留胜出者——guard 与清单看到
 *      的公式必须就是真落盘的那个。
 *   5. 调用前 `normalizeXlsxCellProps` 已把 xlsx 单元格 props 的键压成小写（OfficeCLI
 *      大小写不敏感）。
 */
function prepareXlsxCellOps(ops: readonly OfficeOp[]): OfficeOp[] {
  return ops.map((raw) => {
    const op = asCellSetOp(raw);
    if (op.op !== "set") return op;
    const path = cellPathOf(op.path);
    if (xlsxCellOf(path) === null && xlsxRangeOf(path) === null) return op;
    const props = op.props;
    if (props === undefined) return op;
    const formula = typeof props["formula"] === "string" ? props["formula"].trim() : "";
    const arrayFormula = typeof props["arrayformula"] === "string" ? props["arrayformula"].trim() : "";

    // 公式赢：value / text 都删掉；formula 与 arrayformula 并存时 arrayformula 胜出
    // （真机实测），把被压过的 formula 也删掉，只留真正落盘的那一个。
    if (formula !== "" || arrayFormula !== "") {
      const keepArray = arrayFormula !== "";
      const cleaned: Record<string, string | number | boolean> = {};
      for (const [key, entry] of Object.entries(props)) {
        if (key === "value" || key === "text") continue;
        if (key === "formula" && keepArray) continue;
        if (key === "arrayformula" && !keepArray) continue;
        cleaned[key] = entry;
      }
      return { ...op, props: cleaned };
    }

    // text 覆盖 value；统一成 value（字符串一律 type=string）
    if ("text" in props) {
      const text = props["text"];
      const cleaned: Record<string, string | number | boolean> = {};
      for (const [key, entry] of Object.entries(props)) {
        if (key !== "text" && key !== "value") cleaned[key] = entry;
      }
      cleaned["value"] = text === undefined || text === null ? "" : String(text);
      cleaned["type"] = "string";
      return { ...op, props: cleaned };
    }

    if (typeof props["value"] !== "string") return op;
    return { ...op, props: { ...props, type: "string" } };
  });
}

/** 写前检查的拒绝 → agent 的稳定错误码 + 英文事实（句子在工具层 / 模型那里） */
function guardOutcome(refusal: XlsxGuardRefusal): OfficeAgentOutcome {
  if (refusal.kind === "protected-sheet") {
    return {
      ok: false,
      code: "protected-sheet",
      error:
        `Sheet "${refusal.sheet}" is protected (sheetProtection). Every write into it is refused; ` +
        "nothing was written. Ask the user to unprotect it in Excel first.",
    };
  }
  if (refusal.kind === "shared-formula") {
    const cell = `${xlsxColumnLabel(refusal.col - 1)}${refusal.row}`;
    return {
      ok: false,
      code: "shared-formula",
      error:
        `${refusal.sheet}!${cell} is the ${refusal.role === "master" ? "head" : "member"} of a shared formula group; a single-cell edit ` +
        "would break the group. Nothing was written; change the whole group in Excel instead.",
    };
  }
  if (refusal.kind === "unsafe-formula") {
    const cell = `${xlsxColumnLabel(refusal.col - 1)}${refusal.row}`;
    return {
      ok: false,
      code: "unsafe-formula",
      error:
        `The formula at ${refusal.sheet}!${cell} uses ${refusal.rule} (network / external execution), ` +
        "which is blocked. Nothing was written.",
    };
  }
  if (refusal.kind === "file-locked") {
    // 独占锁在读阶段就挡住（还没到备份 / OfficeCLI），同样给稳定 code
    return {
      ok: false,
      code: "file-locked",
      error:
        "The file is open in another program (Excel, a sync client), so it could not be inspected or written. " +
        "Nothing was written; close the file and retry.",
    };
  }
  return {
    ok: false,
    error: `Cannot inspect this workbook before editing (${refusal.reason}): ${refusal.detail}. Nothing was written.`,
  };
}

export class OfficeService {
  private readonly deps: OfficeServiceDeps;
  private readonly batches = new Map<string, ChangeBatch>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private probe: ProbeResult | null = null;
  private miss: { failure: OfficeUnavailableReason; at: number } | null = null;
  private probedFor = "";

  constructor(deps: OfficeServiceDeps) {
    this.deps = deps;
  }

  /** 设置改了 / 用户点「重新检测」：丢掉验活缓存 */
  invalidate(): void {
    this.probe = null;
    this.miss = null;
  }

  /** 当前二进制（已验活）；不可用时 failure 说明试过哪儿 */
  private async current(): Promise<({ ok: true } & ProbeResult) | { ok: false; failure: OfficeUnavailableReason }> {
    const configured = (await this.deps.configuredPath())?.trim() ?? "";
    if (this.probedFor !== configured) {
      this.probe = null;
      this.miss = null;
      this.probedFor = configured;
    }
    if (this.probe !== null) return { ok: true, ...this.probe };
    const now = this.now();
    if (this.miss !== null && now - this.miss.at < 10_000) return { ok: false, failure: this.miss.failure };
    const resolved = await resolveOfficeCli(
      this.deps.candidatesFor(configured === "" ? undefined : configured),
      this.runner,
    );
    if (!resolved.ok) {
      this.miss = { failure: resolved.failure, at: now };
      return { ok: false, failure: resolved.failure };
    }
    this.probe = { bin: resolved.candidate.path, version: resolved.version, source: resolved.candidate.source };
    this.miss = null;
    return { ok: true, ...this.probe };
  }

  async status(): Promise<OfficeStatus> {
    const current = await this.current();
    if (!current.ok) {
      return { available: false, version: null, source: null, bin: null, failure: current.failure };
    }
    return { available: true, version: current.version, source: current.source, bin: current.bin, failure: null };
  }

  /**
   * 渲染一份 .xlsx / .pptx（调用方已过文件面板的白名单）。OfficeCLI 不可用 / 超时 /
   * 输出不像 HTML 都回 `unavailable` + 结构化原因——面板据此退回网格 / 大纲，
   * 句子由 renderer 按界面语言拼。
   */
  async render(file: string): Promise<OfficeRenderResult> {
    const current = await this.current();
    if (!current.ok) return { kind: "unavailable", failure: { code: "not-installed", reason: current.failure } };
    const rendered = await renderOfficeHtml(current.bin, file, this.runner);
    if (!rendered.ok) return { kind: "unavailable", failure: rendered.failure };
    return { kind: "html", html: rendered.html, version: current.version, elapsedMs: rendered.elapsedMs };
  }

  /** 读一个 DOM 子树给 agent（路径语法与预览里的 data-path 同源） */
  async read(file: string, path: string, depth: number): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const current = await this.current();
    if (!current.ok) return { ok: false, error: this.missingHint(current.failure) };
    const result = await getOfficeText(current.bin, file, path, depth, this.runner);
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, text: result.text };
  }

  /** 改动清单（没有改动时 items 为空；重启后从备份旁的清单认领） */
  async changesOf(sessionId: string, file: string): Promise<OfficeChanges> {
    const batch = await this.adopt(sessionId, file);
    return {
      file,
      items: batch?.items ?? [],
      backup: batch?.backup ?? null,
      startedAt: batch?.startedAt ?? null,
    };
  }

  /**
   * 进程里没有这一批时，从会话工作台的备份目录认领：备份旁的 `<backup>.json`
   * 按 `file` 对上就是它。多个（同一文件改了几轮又回退过）取 startedAt 最新的。
   */
  private async adopt(sessionId: string, file: string): Promise<ChangeBatch | null> {
    const key = this.key(sessionId, file);
    const existing = this.batches.get(key);
    if (existing !== undefined) return existing;
    const dir = await this.deps.backupDir(sessionId).catch(() => null);
    if (dir === null) return null;
    const names = await readdir(dir).catch(() => [] as string[]);
    let best: (ChangeBatch & { key: string }) | null = null;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const backup = join(dir, name.slice(0, -".json".length));
      if (!existsSync(backup)) continue;
      let meta: ChangeBatchFile;
      try {
        meta = JSON.parse(await readFile(join(dir, name), "utf8")) as ChangeBatchFile;
      } catch {
        continue;
      }
      if (meta.file !== file || !Array.isArray(meta.items)) continue;
      if (best === null || meta.startedAt > best.startedAt) {
        best = { backup, items: meta.items, startedAt: meta.startedAt, key };
      }
    }
    if (best === null) return null;
    this.batches.set(key, best);
    return best;
  }

  /** 清单变化就落盘（best-effort：写不了不影响编辑本身） */
  private async persist(batch: ChangeBatch, file: string): Promise<void> {
    if (batch.backup === null) return;
    try {
      const payload: ChangeBatchFile = { file, startedAt: batch.startedAt, items: batch.items };
      await writeJsonAtomic(`${batch.backup}.json`, payload);
    } catch {
      // 清单落不了盘：这一轮照常用，重启后认领不到而已
    }
  }

  /** agent 的一次批改（`edit_office`） */
  edit(sessionId: string, file: string, ops: readonly OfficeOp[]): Promise<OfficeAgentOutcome> {
    return this.queue(this.key(sessionId, file), () => this.applyEdits(sessionId, file, ops));
  }

  /**
   * 人在网格里的一次保存（`fs:write-xlsx`）。**备份 → 写盘 → 记账** 都在同一份文件的
   * 队列里：跟 agent 的 `edit_office` 互斥，而且备份一定代表「这次改动之前」的文件
   * （回退能回得去）。写盘没成就把刚做的空备份删掉，清单也不记——没写成的改动不该
   * 出现在清单里。
   *
   * `changes` 是面板算好的清单条目（含作者与「旧 → 新」文本，见 shared/office.ts）。
   */
  saveGridEdits(
    sessionId: string,
    file: string,
    apply: () => Promise<XlsxWriteResult>,
    changes: readonly OfficeChange[],
  ): Promise<XlsxWriteResult> {
    return this.queue(this.key(sessionId, file), async () => {
      const batch = await this.ensureBackup(sessionId, file, this.now());
      const result = await apply();
      if (result.kind !== "ok") {
        await this.discardEmptyBatch(sessionId, file, batch);
        return result;
      }
      await this.record(sessionId, file, batch, changes);
      this.notify(file, changes.length);
      return result;
    });
  }

  /** 回退这一批（用备份还原整份文件） */
  revert(sessionId: string, file: string): Promise<OfficeRevertResult> {
    return this.queue(this.key(sessionId, file), () => this.revertBatch(sessionId, file));
  }

  private get runner(): OfficeRunner {
    return this.deps.run ?? runOfficeCli;
  }

  private get now(): () => number {
    return this.deps.now ?? Date.now;
  }

  /** 写前检查的默认实现：发一条 guard 消息给 xlsx worker */
  private get guard(): (file: string, input: XlsxGuardInput) => Promise<XlsxGuardRefusal | null> {
    return this.deps.guard ?? guardXlsxInWorker;
  }

  private key(sessionId: string, file: string): string {
    return `${sessionId}\u0000${file}`;
  }

  /** OfficeCLI 不可用时给 agent 的英文提示（工具结果，不是产品文案） */
  private missingHint(failure: OfficeUnavailableReason): string {
    const tried =
      failure.code === "no-candidates"
        ? "no candidate paths"
        : failure.attempts
            .map((attempt) =>
              attempt.why === "missing"
                ? `${attempt.path} (missing)`
                : attempt.why === "timeout"
                  ? `${attempt.path} (--version timed out)`
                  : `${attempt.path} (--version failed: exit ${String(attempt.exit)})`,
            )
            .join("; ");
    return (
      `OfficeCLI is not available. Tried: ${tried}. Office rendering / editing needs the bundled OfficeCLI (or a path in ` +
      "settings.officeCliPath / the ORBITA_OFFICECLI environment variable). Tell the user Office editing is unavailable " +
      "instead of editing the file with other tools."
    );
  }

  /** 同一个文件一次只跑一批；不同的文件互不阻塞 */
  private queue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.queues.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /**
   * 写批次成功后补公式缓存值（B9）。OfficeCLI 重算时只写 `<f>` 不写 `<v>`，而网格用缓存值
   * 当显示值——被改的行与汇总行会整格变空。只扫「有公式没缓存」的格，问一次 officecli
   * 要计算值（get 会求值）再写回；没有缺缓存的格就什么都不做（不 spawn、不写盘）。
   * 失败只记一行日志，不影响这次编辑（网格对缺缓存有 `—` 占位兜底）。
   */
  private async fillFormulaCaches(bin: string, file: string): Promise<void> {
    if (officeFormatOf(file) !== "xlsx") return;
    try {
      await fillMissingFormulaCaches(file, async (cells) => {
        const items = cells.map(({ sheet, cell }) => ({ command: "get", path: `/${sheet}/${cell}` }));
        const run = await runOfficeBatch(bin, file, items, this.runner, { bestEffort: true });
        const report = parseOfficeBatchReport(run.stdout);
        const values = new Map<string, string>();
        cells.forEach(({ sheet, cell }, index) => {
          const result = report.results.find((entry) => entry.index === index);
          const text = result?.success === true ? (result.text ?? "").trim() : "";
          if (text !== "" && isNumericValue(text)) values.set(formulaCellKey(sheet, cell), text);
        });
        return values;
      });
    } catch (cause) {
      console.error(`[office] formula cache fill failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  private async applyEdits(sessionId: string, file: string, requestOps: readonly OfficeOp[]): Promise<OfficeAgentOutcome> {
    const current = await this.current();
    if (!current.ok) return { ok: false, error: this.missingHint(current.failure) };
    if (officeFormatOf(file) === null) {
      return { ok: false, error: `Not an Office file I can edit (only .xlsx / .pptx): ${file}` };
    }
    const isXlsx = officeFormatOf(file) === "xlsx";
    // props 键先压成小写（OfficeCLI 不区分大小写）；同键多大小写重复就拒整批
    let normalizedRequestOps: readonly OfficeOp[] = requestOps;
    if (isXlsx) {
      const normalized = normalizeXlsxCellProps(requestOps);
      if (!normalized.ok) return { ok: false, error: normalized.error };
      normalizedRequestOps = normalized.ops;
      // `add cell` 的落点必须在 props.ref 里说得清：没有 ref 时 OfficeCLI 会自己找个位置
      // 落盘（实测落在第一行的空格），保护表 / 共享公式 / 字面量都无从检查。
      for (const op of normalizedRequestOps) {
        if (!isCellAdd(op)) continue;
        const sheet = op.path.split("/").filter((segment) => segment !== "")[0] ?? "";
        if (isXlsxSheetName(sheet) && addCellPathOf(sheet, op) === null) {
          return {
            ok: false,
            error:
              "add cell on a .xlsx needs props.ref (e.g. {op:\"add\", path:\"/Sheet1\", type:\"cell\", " +
              "props:{ref:\"B2\", value:...}}) so the target cell is known; nothing was written.",
          };
        }
      }
    }
    // P0-3：xlsx 的字符串值强制按字面量写（见 prepareXlsxCellOps）
    const ops = isXlsx ? prepareXlsxCellOps(normalizedRequestOps) : [...requestOps];
    const { reads, items } = buildOfficeBatch(ops);
    if (items.length === 0) return { ok: false, error: "No valid operations: each op needs op=set|add|remove and a /-rooted path." };

    // 保护表 / 共享公式 / 危险公式：**在创建备份之前**拒绝（edit_office 的写盘不经过 edit.ts）
    if (isXlsx) {
      const refusal = await this.guard(file, xlsxGuardPlanOf(ops));
      if (refusal !== null) return guardOutcome(refusal);
    }

    const startedAt = this.now();
    const batch = await this.ensureBackup(sessionId, file, startedAt);

    // 1) 读旧值（best-effort：读不改盘，空格子的 get 失败不是错误）
    let readResults: OfficeBatchResultItem[] = [];
    if (reads.length > 0) {
      const readRun = await runOfficeBatch(current.bin, file, reads, this.runner, { bestEffort: true });
      const readReport = parseOfficeBatchReport(readRun.stdout);
      if (readReport.parsed) readResults = readReport.results;
    }

    // 2) 写（默认 atomic）
    const writeRun = await runOfficeBatch(current.bin, file, items, this.runner);
    if (writeRun.timedOut) {
      await this.discardEmptyBatch(sessionId, file, batch);
      return {
        ok: false,
        error:
          `OfficeCLI timed out after ${Math.round(OFFICE_BATCH_TIMEOUT_MS / 1000)}s and was killed (nothing was written; ` +
          `${batch.backup === null ? "nothing to revert" : `a backup of the earlier edits in this batch is still at ${batch.backup}`}).`,
      };
    }
    const report = parseOfficeBatchReport(writeRun.stdout);
    if (!report.parsed) {
      // 老版本 / 输出被截断：按退出码判断，逐项结果按「全成功」记（旧值仍是 null）
      if (writeRun.code !== 0) {
        await this.discardEmptyBatch(sessionId, file, batch);
        if (this.isLocked(writeRun)) return this.lockedOutcome();
        return { ok: false, error: this.describeFailure(writeRun) };
      }
      const synthetic = {
        success: true,
        parsed: false,
        failed: 0,
        results: ops.map((_op, index) => ({
          index,
          success: true,
          text: null,
          addedPath: null,
          error: null,
        })),
      };
      const { items: changes, failures } = officeChangesFromBatch(ops, synthetic, readResults, startedAt);
      await this.fillFormulaCaches(current.bin, file);
      await this.record(sessionId, file, batch, changes);
      this.notify(file, changes.length);
      return {
        ok: true,
        kind: "edit",
        file,
        version: current.version,
        elapsedMs: writeRun.elapsedMs,
        items: changes,
        failures,
        canRevert: batch.backup !== null,
      };
    }
    if (!report.success) {
      await this.discardEmptyBatch(sessionId, file, batch);
      if (this.isLocked(writeRun) || report.results.some((item) => !item.success && LOCK_HINT.test(item.error ?? ""))) {
        return this.lockedOutcome();
      }
      return { ok: false, error: this.describeReportFailure(report) };
    }
    const { items: changes, failures } = officeChangesFromBatch(ops, report, readResults, startedAt);
    await this.fillFormulaCaches(current.bin, file);
    await this.record(sessionId, file, batch, changes);
    this.notify(file, changes.length);
    return {
      ok: true,
      kind: "edit",
      file,
      version: current.version,
      elapsedMs: writeRun.elapsedMs,
      items: changes,
      failures,
      canRevert: batch.backup !== null,
    };
  }

  private describeFailure(run: OfficeRunResult): string {
    const detail = (run.stderr.trim() !== "" ? run.stderr : run.stdout).trim().slice(0, 400);
    return `OfficeCLI batch failed (exit ${String(run.code)}). Nothing was written (atomic batch). ${detail}`;
  }

  /** OfficeCLI 的失败是不是「文件被别的程序占着」（EBUSY / EPERM / 共享冲突原文） */
  private isLocked(run: OfficeRunResult): boolean {
    return LOCK_HINT.test(`${run.stderr}\n${run.stdout}`);
  }

  /** 锁失败：稳定的 code + 人话，不带 errno 原文 */
  private lockedOutcome(): OfficeAgentOutcome {
    return {
      ok: false,
      code: "file-locked",
      error:
        "The file is open in another program (Excel, a sync client), so OfficeCLI could not replace it. " +
        "Nothing was written; close the file and retry.",
    };
  }

  private describeReportFailure(report: ReturnType<typeof parseOfficeBatchReport>): string {
    const failed = report.results.filter((item) => !item.success).slice(0, 5);
    const lines = failed.map((item) => `#${item.index + 1}: ${item.error ?? "unknown error"}`);
    return `OfficeCLI rejected the batch, so nothing was written (atomic). ${lines.join("; ")}`;
  }

  /** 这一批的第一次编辑：备份原文件（同批后续编辑不再覆盖备份） */
  private async ensureBackup(sessionId: string, file: string, startedAt: number): Promise<ChangeBatch> {
    const key = this.key(sessionId, file);
    const existing = this.batches.get(key);
    if (existing !== undefined) return existing;
    const batch: ChangeBatch = { backup: null, items: [], startedAt };
    try {
      const dir = await this.deps.backupDir(sessionId);
      if (dir !== null) {
        await mkdir(dir, { recursive: true });
        const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
        const backup = join(dir, `${stamp}-${basename(file)}`);
        await copyFile(file, backup);
        batch.backup = backup;
      }
    } catch {
      // 备份失败不改盘也不拦编辑：清单照记，canRevert 如实为 false
    }
    this.batches.set(key, batch);
    return batch;
  }

  /**
   * 一次都没改成（atomic 回滚 / 超时 / 批次被拒）：这次新做的备份没人需要，删掉别留孤儿；
   * **并把这一批从 `batches` 里注销**。空批次 + 没有备份已经不再是一批——留着它，下一次
   * 编辑会原样拿回它（backup: null），改动照记、回退却永远不可用。
   */
  private async discardEmptyBatch(sessionId: string, file: string, batch: ChangeBatch): Promise<void> {
    if (batch.items.length > 0) return;
    const key = this.key(sessionId, file);
    if (this.batches.get(key) === batch) this.batches.delete(key);
    if (batch.backup === null) return;
    await unlink(batch.backup).catch(() => undefined);
    batch.backup = null;
  }

  private async record(sessionId: string, file: string, batch: ChangeBatch, changes: readonly OfficeChange[]): Promise<void> {
    if (changes.length === 0) return;
    const key = this.key(sessionId, file);
    batch.items.push(...changes);
    this.batches.set(key, batch);
    await this.persist(batch, file);
  }

  private notify(file: string, changes: number): void {
    if (changes === 0) return;
    this.deps.notify?.(file);
  }

  private async revertBatch(sessionId: string, file: string): Promise<OfficeRevertResult> {
    const key = this.key(sessionId, file);
    const batch = this.batches.get(key);
    if (batch === undefined) return { ok: false, failure: { code: "no-edits" }, restored: 0 };
    if (batch.backup === null) {
      return { ok: false, failure: { code: "no-backup" }, restored: 0 };
    }
    try {
      const bytes = await readFile(batch.backup);
      await writeBytesAtomic(file, bytes);
    } catch (cause) {
      // 文件被 Excel / PowerPoint / 预览进程占着时 Windows 回 EPERM（rename 失败）：
      // 说清是人话，别把 errno 直接甩给用户
      const code = typeof cause === "object" && cause !== null && "code" in cause ? String((cause as { code?: unknown }).code) : "";
      if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
        return { ok: false, failure: { code: "file-locked" }, restored: 0 };
      }
      return { ok: false, failure: { code: "io", detail: cause instanceof Error ? cause.message : String(cause) }, restored: 0 };
    }
    const restored = batch.items.length;
    this.batches.delete(key);
    // 回退成功 = 这一批结束：备份与清单一起删掉（留着就是下一轮编辑认领到旧备份）
    if (batch.backup !== null) {
      await unlink(`${batch.backup}.json`).catch(() => undefined);
      await unlink(batch.backup).catch(() => undefined);
    }
    this.deps.notify?.(file);
    return { ok: true, restored };
  }
}
