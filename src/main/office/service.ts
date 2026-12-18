/**
 * Office 的能力面（主进程持有）—— 渲染、读取、批改、改动清单与回退。
 *
 * **为什么批改在主进程**：备份要落在 userData 的 `office-backups/<sessionId>/`，改动清单
 * 要跨多次工具调用聚合，两条都是「会话级、进程级只有一份」的状态；agent 进程每轮都是新的，
 * 放在那里第二遍就会丢。同理 OfficeCLI 的定位与验活也只做一次（`OfficeCliResolver` 缓存）。
 *
 * **写盘纪律**（备份事务在 `ledger.ts`，这里只管顺序）：
 *   1. 一次编辑先开一批（`ledger.open`：`.staging-*` + `copying` 事务 → 完整复制并算
 *      size/sha256 → sidecar → `reclaiming` 事务 → 回收旧批 → 提升为正式批次 →
 *      `prepared` 清单）；这一批一次都没改成、且
 *      **确认文件与备份逐字节相同**，才删掉这一批并从内存注销
 *      ——下一次编辑重新备份（否则失败之后成功的改动会落进一个 backup:null 的批次里）；
 *      重启后内存里没有这一批时，先认领盘上的有效批次续用（不另开一批），见 `ensureBatch`；
 *   2. 超时 / 状态不确定：备份与清单都保留，state 记 `uncertain`。只有确认文件未变
 *      或用户显式「放弃备份」才删除（P0-2）；
 *   3. 改前的旧值用一条独立的 `--best-effort` 读批次取（读不改盘）；
 *   4. 真正的写批次用 officecli 默认的 atomic（任何一项失败整批不落盘）；
 *   5. 同一份文件的编辑排队（一次只跑一批）；
 *   6. 落盘后广播 `office:changed`，面板重新渲染 + 网格重读。
 *
 * **重启**：进程里的清单没了就从账本认领（`revert` 自己也会先认领，不依赖面板先读过）。
 * 认领只读清单 / stat，不读备份字节；200 份清单的目标是 100ms 以内。
 */
import { writeBytesAtomic } from "../atomic-write.ts";
import {
  buildOfficeBatch,
  officeChangesFromBatch,
  OFFICE_BATCH_TIMEOUT_MS,
  officeFormatOf,
  parseOfficeBatchReport,
  type OfficeAgentOutcome,
  type OfficeBatchResultItem,
  type OfficeBatchState,
  type OfficeBinSource,
  type OfficeChanges,
  type OfficeChange,
  type OfficeDiscardResult,
  type OfficeNoBackupReason,
  type OfficeOp,
  type OfficeRenderResult,
  type OfficeRevertResult,
  type OfficeStatus,
  type OfficeUnavailableReason,
} from "../../shared/office.ts";
import { fillMissingFormulaCaches, formulaCellKey, isNumericValue } from "./xlsx-cache.ts";
import type { XlsxWriteResult } from "../../shared/xlsx.ts";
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
import { OfficeBackupLedger, type OfficeBackupBatch } from "./ledger.ts";

/** 一份文件这一批改动的账（盘上的批次 + 内存里累积的清单） */
interface ChangeBatch {
  /** 盘上的批次；null = 这次编辑没有备份（工作台不可用 / 配额腾不出空间），只活在内存里 */
  entry: OfficeBackupBatch | null;
  items: OfficeChange[];
  startedAt: number;
  /** 没有备份时按 committed 处理（清单能显示，但回退不可用） */
  state: OfficeBatchState;
  /** 没有备份的原因（有备份时为 null）；工具层据此告诉模型到底怎么了 */
  noBackup: OfficeNoBackupReason | null;
}

function fromEntry(entry: OfficeBackupBatch): ChangeBatch {
  return { entry, items: [...entry.items], startedAt: entry.startedAt, state: entry.state, noBackup: null };
}

/** 改动清单里这个批次有没有可回退的备份 */
function backupOf(batch: ChangeBatch | null): string | null {
  if (batch === null || batch.entry === null) return null;
  return batch.entry.hasBackup ? batch.entry.backup : null;
}

/** 回执里「能不能回退 / 为什么不能」两个字段始终成对出现 */
function editBackupFacts(batch: ChangeBatch): { canRevert: boolean; noBackupReason?: OfficeNoBackupReason } {
  if (backupOf(batch) !== null) return { canRevert: true };
  return { canRevert: false, noBackupReason: batch.noBackup ?? "backup-failed" };
}

export interface OfficeServiceDeps {
  /** 设置里的显式路径（每次现读：设置改了下一次渲染就生效） */
  configuredPath: () => Promise<string | undefined>;
  /** 按显式路径 / 环境 / 安装位置现算候选（顺序见 cli.ts） */
  candidatesFor: (configuredPath: string | undefined) => readonly OfficeCandidate[];
  /** 会话的备份目录；返回 null = 这个会话没有可用的工作台（不备份、不可回退） */
  backupDir: (sessionId: string) => Promise<string | null>;
  /** 改动落盘后通知界面（主进程广播 office:changed） */
  notify?: (file: string) => void;
  /** 测试注入：换掉真 spawn / 时间 / 保留额度 / 备份复制 */
  run?: OfficeRunner;
  now?: () => number;
  retention?: { maxBatches?: number; maxBytes?: number };
  /** 测试注入：备份复制（默认 `copyFile`）；用来模拟磁盘满 / 文件被占用 */
  copy?: (source: string, target: string) => Promise<void>;
  /** 测试注入：删掉一批（默认 `rm -r` / `unlink`）；用来模拟旧批次删不掉（EPERM / EBUSY） */
  remove?: (batch: OfficeBackupBatch) => Promise<void>;
  /** 测试注入：暂存目录提升为正式批次（默认 `rename`）；用来模拟提升失败 */
  promote?: (source: string, target: string) => Promise<void>;
  /** 测试注入：进程崩溃点（`open` 在该点停止且不清理），用来验证重启恢复 */
  crashAt?: "copying" | "reclaiming" | "promoted";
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

export class OfficeService {
  private readonly deps: OfficeServiceDeps;
  private readonly ledger: OfficeBackupLedger;
  private readonly batches = new Map<string, ChangeBatch>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private probe: ProbeResult | null = null;
  private miss: { failure: OfficeUnavailableReason; at: number } | null = null;
  private probedFor = "";

  constructor(deps: OfficeServiceDeps) {
    this.deps = deps;
    this.ledger = new OfficeBackupLedger({
      root: deps.backupDir,
      ...(deps.retention?.maxBatches === undefined ? {} : { maxBatches: deps.retention.maxBatches }),
      ...(deps.retention?.maxBytes === undefined ? {} : { maxBytes: deps.retention.maxBytes }),
      ...(deps.copy === undefined ? {} : { copy: deps.copy }),
      ...(deps.remove === undefined ? {} : { remove: deps.remove }),
      ...(deps.promote === undefined ? {} : { promote: deps.promote }),
      ...(deps.crashAt === undefined ? {} : { crashAt: deps.crashAt }),
    });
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

  /**
   * 改动清单（没有改动时 items 为空；重启后从账本认领）。
   * `items` 为空但 `backup` 非空 = 编辑中断留下的可恢复批次（P0-6），面板照样显示。
   * 崩在准备阶段的空壳（没有备份也没有 items）也露出来（state = preparing）：它只能在
   * 面板里被显式放弃，否则那半个目录会永久留盘。
   */
  async changesOf(sessionId: string, file: string): Promise<OfficeChanges> {
    const batch = await this.adopt(sessionId, file, { includeShell: true });
    return {
      file,
      items: batch?.items ?? [],
      backup: backupOf(batch),
      startedAt: batch?.startedAt ?? null,
      state: batch?.state ?? null,
    };
  }

  /** 进程里没有这一批时从账本认领最新有效批次（只读清单 / stat，不读备份字节） */
  private async adopt(
    sessionId: string,
    file: string,
    options: { includeShell?: boolean } = {},
  ): Promise<ChangeBatch | null> {
    const key = this.key(sessionId, file);
    const existing = this.batches.get(key);
    if (existing !== undefined) return existing;
    const entry = await this.ledger.adopt(sessionId, file, options);
    if (entry === null) return null;
    const batch = fromEntry(entry);
    // 空壳不能进内存：下一次编辑会把内存里的批次当成「当前批次」，把改动记进一份
    // 不存在的备份里。它只作为「可放弃」的一条记录露给面板（P0-6）。
    if (options.includeShell === true && entry.state === "preparing" && !entry.hasBackup && entry.items.length === 0) {
      return batch;
    }
    this.batches.set(key, batch);
    return batch;
  }

  /** 配额清理删掉的盘上批次：内存里的同一份也要注销，否则面板会对着不存在的备份点回退 */
  private forget(entry: OfficeBackupBatch): void {
    for (const [key, batch] of this.batches) {
      if (batch.entry !== null && batch.entry.manifestPath === entry.manifestPath) this.batches.delete(key);
    }
  }

  /** agent 的一次批改（`edit_office`） */
  edit(sessionId: string, file: string, ops: readonly OfficeOp[]): Promise<OfficeAgentOutcome> {
    return this.queue(this.key(sessionId, file), () => this.applyEdits(sessionId, file, ops));
  }

  /**
   * 人在网格里的一次保存（`fs:write-xlsx`）。**备份 → 写盘 → 记账** 都在同一份文件的
   * 队列里：跟 agent 的 `edit_office` 互斥，而且备份一定代表「这次改动之前」的文件
   * （回退能回得去）。写盘没成就按 P0-2 收尾：确认文件未变才删这一批，否则留成 uncertain。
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
      const batch = await this.ensureBatch(sessionId, file, this.now());
      const result = await apply();
      if (result.kind !== "ok") {
        await this.settleFailedWrite(sessionId, file, batch);
        return result;
      }
      await this.record(sessionId, file, batch, changes);
      this.notify(file, changes.length);
      return result;
    });
  }

  /** 回退这一批（用备份还原整份文件；先校验备份大小与 sha256） */
  revert(sessionId: string, file: string): Promise<OfficeRevertResult> {
    return this.queue(this.key(sessionId, file), () => this.revertBatch(sessionId, file));
  }

  /**
   * 用户显式「放弃备份」：只删 prepared / uncertain / preparing（含崩在准备阶段的空壳）。
   * 已提交的批次必须走回退——放弃它等于把「还能回去」的那条路静默拆掉。
   */
  discard(sessionId: string, file: string): Promise<OfficeDiscardResult> {
    return this.queue(this.key(sessionId, file), () => this.discardBatch(sessionId, file));
  }

  private get runner(): OfficeRunner {
    return this.deps.run ?? runOfficeCli;
  }

  private get now(): () => number {
    return this.deps.now ?? Date.now;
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

  private async applyEdits(sessionId: string, file: string, ops: readonly OfficeOp[]): Promise<OfficeAgentOutcome> {
    const current = await this.current();
    if (!current.ok) return { ok: false, error: this.missingHint(current.failure) };
    if (officeFormatOf(file) === null) {
      return { ok: false, error: `Not an Office file I can edit (only .xlsx / .pptx): ${file}` };
    }
    const { reads, items } = buildOfficeBatch(ops);
    if (items.length === 0) return { ok: false, error: "No valid operations: each op needs op=set|add|remove and a /-rooted path." };

    const startedAt = this.now();
    const batch = await this.ensureBatch(sessionId, file, startedAt);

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
      await this.settleInterrupted(sessionId, file, batch);
      return {
        ok: false,
        error:
          `OfficeCLI timed out after ${Math.round(OFFICE_BATCH_TIMEOUT_MS / 1000)}s and was killed. ` +
          (batch.entry === null
            ? "No backup was kept for this attempt, so there is nothing to revert."
            : `A backup of this batch is kept; revert or discard it from the file panel.`),
      };
    }
    const report = parseOfficeBatchReport(writeRun.stdout);
    if (!report.parsed) {
      // 老版本 / 输出被截断：按退出码判断，逐项结果按「全成功」记（旧值仍是 null）
      if (writeRun.code !== 0) {
        await this.settleFailedWrite(sessionId, file, batch);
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
        ...editBackupFacts(batch),
      };
    }
    if (!report.success) {
      await this.settleFailedWrite(sessionId, file, batch);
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
      ...editBackupFacts(batch),
    };
  }

  private describeFailure(run: OfficeRunResult): string {
    const detail = (run.stderr.trim() !== "" ? run.stderr : run.stdout).trim().slice(0, 400);
    return `OfficeCLI batch failed (exit ${String(run.code)}). Nothing was written (atomic batch). ${detail}`;
  }

  private describeReportFailure(report: ReturnType<typeof parseOfficeBatchReport>): string {
    const failed = report.results.filter((item) => !item.success).slice(0, 5);
    const lines = failed.map((item) => `#${item.index + 1}: ${item.error ?? "unknown error"}`);
    return `OfficeCLI rejected the batch, so nothing was written (atomic). ${lines.join("; ")}`;
  }

  /**
   * 这一批还没有账时先看盘上：有有效批次就**续用**（追加 items、备份仍是这一批开始前
   * 那份），没有再开新批。
   *
   * 重启后内存是空的，不认领就另开一批——旧批（prepared / uncertain / committed）还占着
   * 配额，却既不在 `changesOf` 里也不在 `discard` 里，用户看不见也删不掉（P0-6）。
   * 认领只看「有备份的批次」：崩在准备阶段的空壳（`preparing` 且没有备份）照旧排除——
   * 续用会把改动记进一份不存在的备份里。
   *
   * 开批走账本的 `open`（扫描 → 选回收 → 备份 → 删旧批，整段在会话临界区）：配额腾不出 / 没有
   * 工作台 / 备份复制失败时回一个没有备份的内存批次，编辑继续（`canRevert` 为 false，
   * `noBackup` 记下到底为什么）。
   */
  private async ensureBatch(sessionId: string, file: string, startedAt: number): Promise<ChangeBatch> {
    const key = this.key(sessionId, file);
    const existing = this.batches.get(key);
    if (existing !== undefined) return existing;

    const adopted = await this.adopt(sessionId, file);
    if (adopted !== null) return adopted;

    const opened = await this.ledger.open({ sessionId, file, startedAt, source: file }).catch(() => null);
    if (opened === null || !opened.ok) {
      let noBackup: OfficeNoBackupReason = "backup-failed";
      if (opened !== null && !opened.ok) {
        noBackup = opened.reason === "no-dir" ? "no-workbench" : opened.reason === "no-room" ? "quota" : "backup-failed";
      }
      const batch: ChangeBatch = { entry: null, items: [], startedAt, state: "committed", noBackup };
      this.batches.set(key, batch);
      return batch;
    }
    // 配额回收删掉的旧批次：内存里的同一份也要注销
    for (const entry of opened.removed) this.forget(entry);
    const batch = fromEntry(opened.batch);
    this.batches.set(key, batch);
    return batch;
  }

  /**
   * 超时：不知道 officecli 有没有在超时前落盘。先把文件与备份逐字节比一遍——相同就是
   * 确认没改过，可以删；不同（或读不出来）就留成 uncertain，等用户回退或显式放弃。
   */
  private async settleInterrupted(sessionId: string, file: string, batch: ChangeBatch): Promise<void> {
    const key = this.key(sessionId, file);
    const entry = batch.entry;
    if (entry === null) {
      if (this.batches.get(key) === batch) this.batches.delete(key);
      return;
    }
    const unchanged = await this.ledger.fileMatchesBackup(entry, file).catch(() => false);
    if (unchanged) {
      await this.ledger.remove(entry).catch(() => undefined);
      batch.entry = null;
      batch.state = "committed";
      if (this.batches.get(key) === batch) this.batches.delete(key);
      return;
    }
    batch.state = "uncertain";
    const next = await this.ledger.markState(entry, "uncertain").catch(() => null);
    if (next !== null) batch.entry = next;
    this.batches.set(key, batch);
  }

  /**
   * 一次写批次被明确拒绝（exit ≠ 0 / 逐项失败，atomic 保证没写盘）。这一批还没有任何
   * 成功改动时：文件与备份完全相同才删（确认未变）；否则留成 uncertain。已有成功改动的
   * 批次保持原状——账与备份仍代表「这一批开始之前」，回退照常。
   */
  private async settleFailedWrite(sessionId: string, file: string, batch: ChangeBatch): Promise<void> {
    const key = this.key(sessionId, file);
    if (batch.items.length > 0) {
      this.batches.set(key, batch);
      return;
    }
    const entry = batch.entry;
    if (entry === null) {
      if (this.batches.get(key) === batch) this.batches.delete(key);
      return;
    }
    const unchanged = await this.ledger.fileMatchesBackup(entry, file).catch(() => false);
    if (unchanged) {
      await this.ledger.remove(entry).catch(() => undefined);
      batch.entry = null;
      batch.state = "committed";
      if (this.batches.get(key) === batch) this.batches.delete(key);
      return;
    }
    batch.state = "uncertain";
    const next = await this.ledger.markState(entry, "uncertain").catch(() => null);
    if (next !== null) batch.entry = next;
    this.batches.set(key, batch);
  }

  private async record(sessionId: string, file: string, batch: ChangeBatch, changes: readonly OfficeChange[]): Promise<void> {
    if (changes.length === 0) return;
    const key = this.key(sessionId, file);
    batch.items.push(...changes);
    batch.state = "committed";
    this.batches.set(key, batch);
    if (batch.entry === null) return;
    try {
      batch.entry = await this.ledger.commit(batch.entry, batch.items);
    } catch {
      // 清单没落盘：这一轮照常用；重启后认领到的是 prepared（备份完整、items 可能为空，
      // 面板照样显示可回退的备份，P0-6）
    }
  }

  private notify(file: string, changes: number): void {
    if (changes === 0) return;
    this.deps.notify?.(file);
  }

  private async revertBatch(sessionId: string, file: string): Promise<OfficeRevertResult> {
    const key = this.key(sessionId, file);
    // 先认领：重启后（或被配额清理注销后）revert 不依赖面板先读过清单
    const batch = this.batches.get(key) ?? (await this.adopt(sessionId, file));
    if (batch === null) return { ok: false, failure: { code: "no-edits" }, restored: 0 };
    const entry = batch.entry;
    if (entry === null || !entry.hasBackup) {
      return { ok: false, failure: { code: "no-backup" }, restored: 0 };
    }
    // 回退前校验：读失败 / 大小或 hash 对不上都在这里拒绝，原文件一个字节不动（P0-4）
    const verified = await this.ledger.readVerified(entry);
    if (!verified.ok) {
      return { ok: false, failure: { code: "backup-damaged" }, restored: 0 };
    }
    try {
      await writeBytesAtomic(file, verified.bytes);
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
    await this.ledger.remove(entry).catch(() => undefined);
    this.deps.notify?.(file);
    return { ok: true, restored };
  }

  private async discardBatch(sessionId: string, file: string): Promise<OfficeDiscardResult> {
    const key = this.key(sessionId, file);
    // 认领时包括「preparing + 没有备份」的空壳（P0-6）：那半个目录没有数据可回退，
    // 但用户明确「放弃」时必须能删掉，否则崩在准备阶段会永久留盘。
    const batch = this.batches.get(key) ?? (await this.adopt(sessionId, file, { includeShell: true }));
    if (batch === null) return { ok: false, failure: { code: "no-edits" } };
    if (batch.state === "committed") return { ok: false, failure: { code: "not-discardable" } };
    if (batch.entry !== null) {
      try {
        await this.ledger.remove(batch.entry);
      } catch (cause) {
        return { ok: false, failure: { code: "io", detail: cause instanceof Error ? cause.message : String(cause) } };
      }
    }
    this.batches.delete(key);
    return { ok: true };
  }
}
