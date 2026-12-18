/**
 * Office 备份账本 —— 可恢复事务、重启认领与配额（用户 2026-12-17 选的策略 A）。
 *
 * **为什么单独成一层**：旧实现是「一个 `<backup>` 文件 + 旁边一个 `<backup>.json`」，
 * 两个文件的写入之间没有顺序保证——进程死在中间，盘上就留下没人认领的备份或指不到
 * 备份的清单。新布局把一批改动收进**一个目录**：
 *
 *   `<backupRoot>/<sessionId>/<startedAt>-<random>/manifest.json`     正式批次
 *   `<backupRoot>/<sessionId>/<startedAt>-<random>/backup.<xlsx|pptx>`
 *   `<backupRoot>/<sessionId>/<startedAt>-<random>/backup.meta.json`  提升前写好的 size / sha256
 *
 * 新备份先落在**未提交的暂存目录** `<backupRoot>/<sessionId>/.staging-<startedAt>-<random>/` 里，
 * `scan` / `adopt` 一概忽略它；只有完整复制、校验通过、并且旧批次回收之后，才整目录
 * rename 成正式批次。这样正式保留批次在任何一瞬间都不超过配额（20 批 / 512MB），
 * 而暂存目录只是一个可恢复的临时态。
 *
 * **事务顺序**（每一步崩溃都留下可解释、可恢复的状态）：
 *   1. 建 `.staging-<name>/`，原子写 `transaction.json`，state = `copying`；
 *   2. 备份复制到暂存目录里的临时文件 → `stat` + `sha256` → 原子写 `backup.meta.json`
 *      （size / sha256，先于 rename）→ rename 到 `backup.<ext>`；
 *   3. 原子改 `transaction.json`，state = `reclaiming`，并把**这一步要删的旧 committed
 *      名单**一起写进去（恢复时能幂等重放）；
 *   4. 删掉名单里的旧 committed（新备份已经完整、已校验、已在暂存目录最终名下）；
 *   5. 整目录 rename `.staging-<name>` → `<name>`（提升为正式批次）；
 *   6. 原子写 `manifest.json`，state = `prepared`，size / sha256 取自 sidecar；
 *   7. 删掉 `backup.meta.json` 与 `transaction.json`（正常 prepared 之后不再需要）；
 *   8. 编辑成功后原子写清单，state = `committed`，并带上 items；
 *   9. 超时 / 状态不确定 → state = `uncertain`（保留，只有用户显式放弃才删）。
 *
 * **恢复**（`scan` 在列目录时顺手做，幂等）：
 *   - `.staging-*` + `transaction.json` 缺失 / 不可读 → 删掉（半成品）；
 *   - state = `copying` → 还没进入回收、旧批一个没动 → 删掉暂存目录；
 *   - state = `reclaiming` 且 sidecar 与备份对得上 → 重放回收名单 → 提升为正式批 → 补写清单；
 *   - 已经在正式目录里、有 sidecar + 事务标记但没有 `manifest.json`（崩在提升之后）→
 *     **从 sidecar 读出 size / sha256** 补写 prepared 清单，再清标记；
 *   - 正式目录已有清单、还剩标记（崩在清理之前）→ 只清标记。
 *   因此「rename 之后、prepared 之前」这一段的备份仍带 hash，同长度损坏 / 截断会被
 *   `readVerified` 判成 `backup-damaged`，不会被写回原文件。
 *
 * **旧布局仍可认领**：`<backup>.json` + `<backup>`（同目录、没有 state），按 `committed`
 * 处理；回退时校验大小（旧清单没有 hash，只校验可读与大小一致）。
 *
 * **配额（策略 A）**：每会话最多 20 个**可回退**批次（已提交 + 已经开好却还没提交的），
 * 总体积 512MB；超限只删最旧的 `committed`，`uncertain` / `preparing` 绝不自动删。
 * 空间腾不出来时本次编辑不备份（`open` 回 `no-room`），调用方照常改文件，只是这一批
 * 不可回退。
 *
 * **回收分两步**（P0-7）：`planReclaim` 只**选**要删哪些最旧的 `committed`，一个字都不删；
 * 等新备份复制完、`stat` + `sha256` 校验过、事务标记也写进去之后，`openLocked`
 * 才真正删它们。这样复制中途失败（磁盘满 / 文件被占）时旧批次全部留着——先删后复制
 * 会把唯一几条回退路径换成一个根本不存在的新备份。
 *
 * **并发（P0-5）**：`open` 的「扫描（含恢复）→ 选回收 → 建暂存目录 → 复制校验 →
 * 删旧批 → 提升 → 写 prepared」整段按会话串行化，不同会话仍可并行。两次开批不可能
 * 同时看见「还空着」的额度；新批只有删掉旧批之后才成为正式批次，因此按盘上正式批次
 * 计数，任何时刻都不超过上限。暂存目录不是保留批次，不计入配额，但恢复时要么被提升
 * 要么被清掉，不会留下无主备份。
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { writeJsonAtomic } from "../atomic-write.ts";
import {
  OFFICE_BACKUP_TOTAL_BYTES,
  OFFICE_MAX_COMMITTED_BATCHES,
  officeFormatOf,
  sameOfficePath,
  type OfficeBatchState,
  type OfficeChange,
} from "../../shared/office.ts";

/** 盘上的一批改动（新布局的目录，或旧布局的 `<backup>.json` + `<backup>`） */
export interface OfficeBackupBatch {
  /** batch = 每批一个目录；legacy = 旧版「备份旁边一份 .json」 */
  layout: "batch" | "legacy";
  /** 批次目录：新布局是子目录，旧布局是会话目录本身（只为了拼路径） */
  dir: string;
  manifestPath: string;
  /** 备份文件绝对路径（`hasBackup:false` 时它还不存在） */
  backup: string;
  file: string;
  startedAt: number;
  items: OfficeChange[];
  state: OfficeBatchState;
  /** 清单记的备份字节数（旧布局按实际 stat 补；prepared 之前缺失时从 sidecar 补） */
  size: number | null;
  /** 清单记的备份 sha256（旧布局为 null；prepared 之前缺失时从 sidecar 补） */
  sha256: string | null;
  /**
   * 备份文件此刻是否存在。`preparing` 批次在写清单与复制备份之间崩溃时不存在；
   * 其它状态写清单前都已经 rename 过，按存在处理（回退时还会再校验一次）。
   */
  hasBackup: boolean;
}

export type OfficeOpenResult =
  | { ok: true; batch: OfficeBackupBatch; removed: OfficeBackupBatch[] }
  | { ok: false; reason: "no-dir" | "no-room" | "io" | "copy-failed" };

/** 暂存目录前缀：`scan` / `adopt` 一律忽略，只有恢复逻辑会动它 */
const STAGING_PREFIX = ".staging-";
/** 暂存事务标记（提升后随目录一起进入正式批，补写清单后删掉） */
const TRANSACTION_NAME = "transaction.json";
/** 备份 sidecar：size / sha256，先于备份 rename 写好；prepared 清单落盘后删掉 */
const META_NAME = "backup.meta.json";

/** `transaction.json` 的一种状态：copying = 还没进入回收；reclaiming = 已进入回收 */
type StagingState = "copying" | "reclaiming";

/** 回收名单里的一条（恢复时幂等重放；用会话内名字而不是绝对路径） */
interface ReclaimRef {
  layout: "batch" | "legacy";
  name: string;
}

interface StagingTransaction {
  version: 1;
  state: StagingState;
  file: string;
  startedAt: number;
  /** 提升后的正式批次目录名 */
  name: string;
  /** 备份文件名（`backup.xlsx` / `backup.pptx` / `backup.bin`） */
  backup: string;
  reclaim: ReclaimRef[];
}

interface BackupMeta {
  size: number;
  sha256: string;
}

export interface OfficeBackupLedgerDeps {
  /** 会话的备份目录；null = 这条会话没有可用的工作台（不备份、不可回退） */
  root: (sessionId: string) => Promise<string | null>;
  /** 测试注入：配额可以调小，不必真的写到 512MB */
  maxBatches?: number;
  maxBytes?: number;
  /** 测试注入：固定的随机后缀 */
  random?: () => string;
  /** 测试注入：备份复制（默认 `copyFile`）；用来模拟磁盘满 / 文件被占用 */
  copy?: (source: string, target: string) => Promise<void>;
  /** 测试注入：删掉一批（默认 `rm -r` / `unlink`）；用来模拟旧批次删不掉（EPERM / EBUSY） */
  remove?: (batch: OfficeBackupBatch) => Promise<void>;
  /** 测试注入：暂存目录提升为正式批次（默认 `rename`）；用来模拟提升失败 */
  promote?: (source: string, target: string) => Promise<void>;
  /**
   * 测试注入：在指定崩溃点停止（异常直接穿透 `open`，不做任何清理），
   * 等价于进程恰好在那一刻死掉。正常使用不设置。
   */
  crashAt?: StagingState | "promoted";
}

/** 测试注入的崩溃：`open` 不捕获、不清理，盘上状态与真崩溃一致 */
export class OfficeLedgerCrash extends Error {
  constructor(point: string) {
    super(`crash injected at ${point}`);
    this.name = "OfficeLedgerCrash";
  }
}

/**
 * 新布局清单里的状态：认得出才认；认不出 / 缺失一律按最保守的 `uncertain`——
 * 被当成 `committed` 会在配额回收时被自动删掉，而状态不明的批次可能正是唯一回退路径。
 * 旧布局（`<backup>.json`）根本没有 state 字段，由 `readLegacy` 显式按 `committed` 处理。
 */
export function normalizeBatchState(raw: unknown): OfficeBatchState {
  if (raw === "preparing" || raw === "prepared" || raw === "committed" || raw === "uncertain") return raw;
  return "uncertain";
}

/** 只认结构正确的清单条目（旧版本没有 author 字段，按 agent 处理） */
function normalizeItems(raw: unknown): OfficeChange[] {
  if (!Array.isArray(raw)) return [];
  const items: OfficeChange[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record["id"] === "string" ? record["id"] : "";
    const command = record["command"];
    const path = typeof record["path"] === "string" ? record["path"] : "";
    if (id === "" || path === "") continue;
    if (command !== "set" && command !== "add" && command !== "remove") continue;
    const before = typeof record["before"] === "string" ? record["before"] : null;
    const after = typeof record["after"] === "string" ? record["after"] : null;
    const author = record["author"] === "user" || record["author"] === "agent" ? record["author"] : undefined;
    items.push({ id, command, path, before, after, ...(author === undefined ? {} : { author }) });
  }
  return items;
}

function recordOf(raw: unknown): Record<string, unknown> | null {
  return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
}

function textOf(raw: unknown): string {
  return typeof raw === "string" ? raw : "";
}

function numberOrNull(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/** 目录名 / 文件名只允许单段，恢复重放时不能穿出会话目录 */
function isPlainName(raw: string): boolean {
  return raw !== "" && !raw.includes("/") && !raw.includes("\\") && raw !== "." && raw !== ".." && !raw.includes("..");
}

async function hashOfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(
    () => true,
    () => false,
  );
}

/** 并发跑一批 IO（200 份清单全塞给 libuv 反而更慢；32 路足够） */
async function runLimited<T>(jobs: readonly (() => Promise<T | null>)[], limit: number): Promise<T[]> {
  const out: T[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const job = jobs[index];
      if (job === undefined) return;
      const value = await job().catch(() => null);
      if (value !== null) out.push(value);
    }
  };
  const width = Math.min(Math.max(1, limit), jobs.length);
  await Promise.all(Array.from({ length: width }, () => worker()));
  return out;
}

/** 这一批占多少配额：按清单 / sidecar 记的备份大小 */
function batchBytes(batch: OfficeBackupBatch): number {
  return batch.size ?? 0;
}

/** 崩在「清单已写、备份还没复制」的空壳：没有备份字节、没有 items，没有可回退的东西 */
function isEmptyShell(batch: OfficeBackupBatch): boolean {
  return batch.layout === "batch" && batch.state === "preparing" && !batch.hasBackup && batch.items.length === 0;
}

/** 同一个文件的多批（旧布局残留 / 清理失败）取最新那批；时间相同按可靠性排 */
function stateRank(state: OfficeBatchState): number {
  if (state === "committed") return 0;
  if (state === "uncertain") return 1;
  if (state === "prepared") return 2;
  return 3;
}

export class OfficeBackupLedger {
  private readonly deps: OfficeBackupLedgerDeps;
  private readonly maxBatches: number;
  private readonly maxBytes: number;
  private readonly random: () => string;
  private readonly copy: (source: string, target: string) => Promise<void>;
  private readonly dropBatch: (batch: OfficeBackupBatch) => Promise<void>;
  private readonly promoteDir: (source: string, target: string) => Promise<void>;
  private readonly crashAt: OfficeBackupLedgerDeps["crashAt"];
  /** 每个会话的临界区尾巴（不同会话互不影响） */
  private readonly sessionTails = new Map<string, Promise<unknown>>();

  constructor(deps: OfficeBackupLedgerDeps) {
    this.deps = deps;
    this.maxBatches = deps.maxBatches ?? OFFICE_MAX_COMMITTED_BATCHES;
    this.maxBytes = deps.maxBytes ?? OFFICE_BACKUP_TOTAL_BYTES;
    this.random = deps.random ?? (() => randomBytes(4).toString("hex"));
    this.copy = deps.copy ?? ((source, target) => copyFile(source, target));
    this.dropBatch = deps.remove ?? ((batch) => this.removeFromDisk(batch));
    this.promoteDir = deps.promote ?? ((source, target) => rename(source, target));
    this.crashAt = deps.crashAt;
  }

  /**
   * 扫描一个会话的全部批次（只读清单 / stat，不读备份字节）。
   * 目录里认两种东西：子目录（新布局，读其中的 manifest.json）与 `*.json`（旧布局）。
   * `.staging-*` 不是批次：顺手做一次恢复（删半成品 / 提升完整事务），随后忽略。
   */
  async scan(sessionId: string): Promise<OfficeBackupBatch[]> {
    return await this.serialize(sessionId, () => this.scanLocked(sessionId));
  }

  /**
   * 认领一份文件的最新有效批次：先按 startedAt 倒序，优先挑备份确实存在的那批。
   * 崩在复制之前、还没有备份也没有 items 的 `preparing` 空壳默认不显示（没有东西可回退），
   * 但也不自动删——`preparing` / `uncertain` 永远不自动删（P0-5）。
   *
   * `includeShell:true` 是给「显式放弃」用的内部路径（P0-6）：空壳没有数据可回退，却是
   * 盘上一份没人认领的目录，只有用户明确要求放弃时才能删。
   */
  async adopt(
    sessionId: string,
    file: string,
    options: { includeShell?: boolean } = {},
  ): Promise<OfficeBackupBatch | null> {
    const all = await this.scan(sessionId);
    const matches = all.filter((batch) => sameOfficePath(batch.file, file));
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
      if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
      return stateRank(a.state) - stateRank(b.state);
    });
    const chosen = matches.find((batch) => batch.hasBackup) ?? (options.includeShell === true ? matches[0] : undefined);
    if (chosen === undefined) return null;
    // 崩在「清单已写、备份还没复制」：这一批没有任何可恢复的数据，也不自动删
    // （`preparing` 绝不自动删，P0-5）——默认不把它当作「有备份的批次」显示
    if (isEmptyShell(chosen) && options.includeShell !== true) return null;
    return chosen;
  }

  /**
   * 开一批并把备份完整复制进暂存目录，整段在会话临界区内完成（P0-5）。
   *
   * 顺序：扫描（含恢复）→ **选中**要回收的旧 committed（不删）→ 建 `.staging-*` +
   * `copying` 事务 → 复制到临时文件 → stat + sha256 → sidecar → rename 到暂存目录最终名 →
   * `reclaiming` 事务（带回收名单）→ 删选中的旧批 → 整目录提升为正式批次 → `prepared` 清单。
   *
   * 正式保留批次只在旧批删完之后才多出一个：任何一瞬间都不会超过配额（R4）。
   * 复制失败时旧批次一个不动、暂存目录删掉（P0-7）；提升失败时暂存目录与事务标记留着，
   * 下次扫描会把它提升成正式批次（旧批已删，新备份不能丢）。
   *
   * `no-room` = 已提交批次删无可删（额度被 uncertain / preparing 占着）：调用方照常编辑，
   * 只是这一批不备份。腾不出空间时**一个都不删**——删了也放不下，只会白丢用户的备份。
   */
  async open(input: { sessionId: string; file: string; startedAt: number; source: string }): Promise<OfficeOpenResult> {
    return await this.serialize(input.sessionId, () => this.openLocked(input));
  }

  private async openLocked(input: { sessionId: string; file: string; startedAt: number; source: string }): Promise<OfficeOpenResult> {
    const dir = await this.sessionDir(input.sessionId);
    if (dir === null) return { ok: false, reason: "no-dir" };
    try {
      await mkdir(dir, { recursive: true });
    } catch {
      return { ok: false, reason: "io" };
    }
    const sourceInfo = await stat(input.source).catch(() => null);
    if (sourceInfo === null) return { ok: false, reason: "copy-failed" };

    // 先恢复（提升上次崩在回收里的暂存批），再按盘上正式批次算配额：否则一个
    // 「已提升、清单还没写」的批次看不见，会被少算一份。
    // 先粗算一次（源文件大小）：腾不出就一个字节都不复制。真正的名单在复制完成后
    // 按**实际备份大小**再算——源文件中途变大也不会把正式保留体积顶出配额。
    // 两次都基于同一份扫描结果：临界区内别人动不了正式批次，而**不能**在复制中途
    // 再扫一次（扫描会把自己这份 copying 暂存当成崩溃残目清掉）。
    const existing = await this.scanLocked(input.sessionId);
    const early = this.planReclaim(existing, sourceInfo.size);
    if (!early.room) return { ok: false, reason: "no-room" };

    const staging = await this.makeStagingDir(dir, input.startedAt);
    if (staging === null) return { ok: false, reason: "io" };
    const name = basename(staging).slice(STAGING_PREFIX.length);
    const extension = officeFormatOf(input.file) ?? "bin";
    const backupName = `backup.${extension}`;
    const transaction: StagingTransaction = {
      version: 1,
      state: "copying",
      file: input.file,
      startedAt: input.startedAt,
      name,
      backup: backupName,
      reclaim: [],
    };
    try {
      await this.writeTransaction(staging, transaction);
    } catch {
      await this.dropStaging(staging);
      return { ok: false, reason: "io" };
    }

    // 复制到暂存目录：临时文件 → stat + sha256 → sidecar → rename 到最终名。
    // sidecar 先于 rename 落盘，所以「备份已完整但清单还没写」的窗口里 hash 一定在。
    const temp = join(staging, `.${backupName}.${this.random()}.tmp`);
    const backupInStaging = join(staging, backupName);
    let size = 0;
    let sha256 = "";
    try {
      await this.copy(input.source, temp);
      const info = await stat(temp);
      size = info.size;
      sha256 = await hashOfFile(temp);
      await this.writeSidecar(staging, { size, sha256 });
      await rename(temp, backupInStaging);
    } catch (cause) {
      if (cause instanceof OfficeLedgerCrash) throw cause;
      await unlink(temp).catch(() => undefined);
      await this.dropStaging(staging);
      return { ok: false, reason: "copy-failed" };
    }
    if (this.crashAt === "copying") throw new OfficeLedgerCrash("copying");

    // 进入回收阶段：按实际备份大小选旧批，把名单一起写进事务标记，恢复时能幂等重放
    // （旧批已删但新批必须能补上）。
    const plan = this.planReclaim(existing, size);
    if (!plan.room) {
      await this.dropStaging(staging);
      return { ok: false, reason: "no-room" };
    }
    const reclaimRefs = plan.reclaim.map((batch) => this.refOf(batch));
    try {
      await this.writeTransaction(staging, { ...transaction, state: "reclaiming", reclaim: reclaimRefs });
    } catch {
      await this.dropStaging(staging);
      return { ok: false, reason: "io" };
    }

    // 新备份已完整、已校验、sidecar 与事务标记都在：此时才真的回收旧批次。
    // 任何一个选中旧批删不掉就放弃这一批（编辑继续但不备份）：它还占着额度，新批落下去
    // 就是配额真的超了；已经删掉的旧批不恢复——删除只会让配额更宽松。
    const removed: OfficeBackupBatch[] = [];
    for (const old of plan.reclaim) {
      try {
        await this.remove(old);
      } catch {
        await this.dropStaging(staging);
        return { ok: false, reason: "no-room" };
      }
      removed.push(old);
    }
    if (this.crashAt === "reclaiming") throw new OfficeLedgerCrash("reclaiming");

    // 提升：整目录 rename。失败时暂存目录（含完整备份与事务标记）留着，下次扫描恢复。
    const batchDir = join(dir, name);
    try {
      await this.promoteDir(staging, batchDir);
    } catch (cause) {
      if (cause instanceof OfficeLedgerCrash) throw cause;
      return { ok: false, reason: "io" };
    }
    if (this.crashAt === "promoted") throw new OfficeLedgerCrash("promoted");

    const batch: OfficeBackupBatch = {
      layout: "batch",
      dir: batchDir,
      manifestPath: join(batchDir, "manifest.json"),
      backup: join(batchDir, backupName),
      file: input.file,
      startedAt: input.startedAt,
      items: [],
      state: "prepared",
      size,
      sha256,
      hasBackup: true,
    };
    try {
      await this.writeManifest(batch);
    } catch {
      // 清单没写进去：备份与 sidecar 都在正式目录里，下次扫描从 sidecar 补写清单后仍可回退
      return { ok: true, batch, removed };
    }
    await this.clearStagingMarks(batchDir);
    return { ok: true, batch, removed };
  }

  /** 建暂存目录（同一时间戳下随机后缀撞了就重试几次） */
  private async makeStagingDir(dir: string, startedAt: number): Promise<string | null> {
    const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = join(dir, `${STAGING_PREFIX}${stamp}-${this.random()}`);
      try {
        await mkdir(candidate);
        return candidate;
      } catch (cause) {
        const code = typeof cause === "object" && cause !== null && "code" in cause ? String((cause as { code?: unknown }).code) : "";
        if (code !== "EEXIST") return null;
      }
    }
    return null;
  }

  /** 编辑成功：清单带上 items、state = committed（落盘失败时调用方保留内存状态） */
  async commit(batch: OfficeBackupBatch, items: readonly OfficeChange[]): Promise<OfficeBackupBatch> {
    let next: OfficeBackupBatch = { ...batch, items: [...items], state: "committed" };
    // 只补 size（配额算体积），**绝不**拿当前备份重新算 sha256 补进去：
    // 没有 hash 的新布局残批如果在这里被“洗白”，readVerified 就会接受一份可能
    // 已经损坏的备份（P0-4）。sha256 为 null 就保持 null，回退继续按 backup-damaged 拒绝。
    if (next.hasBackup && next.size === null) {
      const info = await stat(next.backup).catch(() => null);
      if (info !== null) next = { ...next, size: info.size };
    }
    await this.writeManifest(next);
    if (next.layout === "batch") await this.clearStagingMarks(next.dir);
    return next;
  }

  /** 超时 / 不确定：把状态写进清单（旧布局没有 state，只能维持 committed） */
  async markState(batch: OfficeBackupBatch, state: OfficeBatchState): Promise<OfficeBackupBatch> {
    const next: OfficeBackupBatch = { ...batch, state };
    await this.writeManifest(next);
    return next;
  }

  /** 删掉一批（回退成功 / 用户显式放弃 / 确认文件未变 / 回收配额） */
  async remove(batch: OfficeBackupBatch): Promise<void> {
    await this.dropBatch(batch);
  }

  private async removeFromDisk(batch: OfficeBackupBatch): Promise<void> {
    if (batch.layout === "legacy") {
      await unlink(batch.manifestPath).catch(() => undefined);
      await unlink(batch.backup).catch(() => undefined);
      return;
    }
    await rm(batch.dir, { recursive: true, force: true });
  }

  /**
   * 回退前校验：把备份读成字节，按清单（或 sidecar 补来的）大小与 sha256 核对。
   * 读不出来 / 对不上 → 拒绝，调用方不会碰原文件。
   * 旧布局没有记录 hash，只校验「读得完 + 大小与 stat 一致」；新布局必须逐字节校验，
   * 拿不到 hash 就按损坏处理（P0-4：宁可拒绝，也不把内容不明的字节写回原文件）。
   */
  async readVerified(batch: OfficeBackupBatch): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }> {
    try {
      const bytes = await readFile(batch.backup);
      if (batch.size !== null && bytes.length !== batch.size) return { ok: false };
      if (batch.sha256 !== null) {
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (sha256 !== batch.sha256) return { ok: false };
      } else if (batch.layout === "batch") {
        return { ok: false };
      }
      return { ok: true, bytes };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 文件现在是否还和备份逐字节相同——失败 / 超时之后判断「能不能安全删掉备份」的
   * 唯一依据（只有确认文件未变才删）。
   */
  async fileMatchesBackup(batch: OfficeBackupBatch, file: string): Promise<boolean> {
    try {
      const info = await stat(file);
      if (batch.sha256 !== null && batch.size !== null) {
        if (info.size !== batch.size) return false;
        return (await hashOfFile(file)) === batch.sha256;
      }
      const backupInfo = await stat(batch.backup);
      if (backupInfo.size !== info.size) return false;
      return (await hashOfFile(file)) === (await hashOfFile(batch.backup));
    } catch {
      return false;
    }
  }

  /**
   * 策略 A：最多 maxBatches 个可回退批次（committed + 正在开批 / 崩溃留下的可恢复批次）、
   * 总体积 maxBytes（含 uncertain / preparing 的备份，因为它们不能自动删）。
   *
   * 这里只**选**要回收哪些最旧的 committed，**一个字都不删**（P0-7）：删的动作在
   * `openLocked` 里，等新备份完整落到暂存目录之后。腾不出来就一个都不选。
   *
   * 为什么 preparing / prepared 也算数量：同会话的 `open` 是串行的，但已经开好的批次
   * （上次编辑的）仍然要占名额；只数 committed 会让同一个会话在「上一批还没提交」时
   * 无限开新批。
   */
  private planReclaim(all: readonly OfficeBackupBatch[], incomingSize: number): { room: boolean; reclaim: OfficeBackupBatch[] } {
    const committed = all.filter((batch) => batch.state === "committed").sort((a, b) => a.startedAt - b.startedAt);
    let count = all.filter((batch) => batch.state !== "uncertain").length;
    let bytes = all.reduce((sum, batch) => sum + batchBytes(batch), 0);
    const reclaim: OfficeBackupBatch[] = [];
    for (const batch of committed) {
      if (count + 1 <= this.maxBatches && bytes + incomingSize <= this.maxBytes) break;
      reclaim.push(batch);
      count -= 1;
      bytes -= batchBytes(batch);
    }
    const room = count + 1 <= this.maxBatches && bytes + incomingSize <= this.maxBytes;
    return room ? { room, reclaim } : { room: false, reclaim: [] };
  }

  private async sessionDir(sessionId: string): Promise<string | null> {
    return await this.deps.root(sessionId).catch(() => null);
  }

  /** 同一会话的调用排队；上一个失败不影响下一个 */
  private serialize<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.sessionTails.get(sessionId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.sessionTails.set(sessionId, tail);
    // 尾巴完成后收回表项，避免会话多了不释放（只在没人排队时删）
    void tail.then(() => {
      if (this.sessionTails.get(sessionId) === tail) this.sessionTails.delete(sessionId);
    });
    return next;
  }

  /**
   * 扫描本体（调用方已在该会话的临界区内）。顺带恢复：暂存目录要么清掉、要么提升，
   * 正式目录里「有 sidecar 没清单」的补写清单。恢复动作全部幂等。
   */
  private async scanLocked(sessionId: string): Promise<OfficeBackupBatch[]> {
    const dir = await this.sessionDir(sessionId);
    if (dir === null) return [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const jobs: (() => Promise<OfficeBackupBatch | null>)[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const batchDir = join(dir, entry.name);
        if (entry.name.startsWith(STAGING_PREFIX)) {
          jobs.push(() => this.recoverStaging(dir, batchDir));
        } else {
          jobs.push(async () => {
            // 常见路径：一次读清单就走。没有清单才去做「提升之后、清单之前」的恢复
            const batch = await this.readBatchDir(batchDir);
            if (batch !== null) return batch;
            await this.recoverPromoted(batchDir);
            return await this.readBatchDir(batchDir);
          });
        }
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        const name = entry.name;
        jobs.push(() => this.readLegacy(dir, name));
      }
    }
    return await runLimited(jobs, 32);
  }

  /**
   * 恢复一个暂存目录（幂等）：
   *   - 事务标记缺失 / 不可读 → 半成品，删；
   *   - `copying` → 还没进入回收，旧批一个没动，删；
   *   - `reclaiming` 且 sidecar 与备份对得上 → 重放回收名单 → 提升 → 补写清单；
   *   - `reclaiming` 但暂存内容不完整 → 没有可提升的数据，删（正常流程不会出现）。
   */
  private async recoverStaging(dir: string, stagingDir: string): Promise<OfficeBackupBatch | null> {
    const transaction = await this.readTransaction(stagingDir);
    if (transaction === null || transaction.state === "copying") {
      await this.dropStaging(stagingDir);
      return null;
    }
    const meta = await this.readSidecar(stagingDir);
    const backupPath = join(stagingDir, transaction.backup);
    if (meta === null || !(await this.backupMatches(backupPath, meta))) {
      await this.dropStaging(stagingDir);
      return null;
    }
    await this.applyReclaim(dir, transaction.reclaim);
    const target = join(dir, transaction.name);
    if (await exists(target)) {
      // 提升已经发生过（rename 与「目录已存在」的极端竞争）：暂存目录只是残骸
      await this.dropStaging(stagingDir);
      await this.recoverPromoted(target);
      return await this.readBatchDir(target);
    }
    try {
      await this.promoteDir(stagingDir, target);
    } catch {
      // 提升失败：留着，下次扫描再试（旧批已删，这份备份不能丢）
      return null;
    }
    await this.recoverPromoted(target);
    return await this.readBatchDir(target);
  }

  /**
   * 恢复一个正式目录（幂等）：没有清单但事务标记 / sidecar 在 → 用 sidecar 里的
   * size / sha256 补写 prepared 清单；已有清单 → 只清残留标记。
   */
  private async recoverPromoted(dir: string): Promise<void> {
    const manifestPath = join(dir, "manifest.json");
    if (await exists(manifestPath)) {
      // 正常路径不会在这里留下标记；只有崩在「清单已写、标记还没清」时会有
      if ((await exists(join(dir, TRANSACTION_NAME))) || (await exists(join(dir, META_NAME)))) {
        await this.clearStagingMarks(dir);
      }
      return;
    }
    const transaction = await this.readTransaction(dir);
    if (transaction === null) return;
    const meta = await this.readSidecar(dir);
    if (meta === null || !(await exists(join(dir, transaction.backup)))) return;
    await this.applyReclaim(dirname(dir), transaction.reclaim);
    const batch: OfficeBackupBatch = {
      layout: "batch",
      dir,
      manifestPath,
      backup: join(dir, transaction.backup),
      file: transaction.file,
      startedAt: transaction.startedAt,
      items: [],
      state: "prepared",
      size: meta.size,
      sha256: meta.sha256,
      hasBackup: true,
    };
    await this.writeManifest(batch);
    await this.clearStagingMarks(dir);
  }

  /** 重放回收名单（幂等：已经删掉的就当成功） */
  private async applyReclaim(dir: string, refs: readonly ReclaimRef[]): Promise<void> {
    for (const ref of refs) {
      if (!isPlainName(ref.name)) continue;
      if (ref.layout === "batch") {
        await rm(join(dir, ref.name), { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      await unlink(join(dir, ref.name)).catch(() => undefined);
      await unlink(join(dir, ref.name.slice(0, -".json".length))).catch(() => undefined);
    }
  }

  private refOf(batch: OfficeBackupBatch): ReclaimRef {
    if (batch.layout === "legacy") return { layout: "legacy", name: basename(batch.manifestPath) };
    return { layout: "batch", name: basename(batch.dir) };
  }

  private async writeTransaction(dir: string, transaction: StagingTransaction): Promise<void> {
    await writeJsonAtomic(join(dir, TRANSACTION_NAME), transaction);
  }

  private async readTransaction(dir: string): Promise<StagingTransaction | null> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(dir, TRANSACTION_NAME), "utf8"));
    } catch {
      return null;
    }
    const record = recordOf(raw);
    if (record === null) return null;
    const state = record["state"];
    const file = textOf(record["file"]);
    const startedAt = numberOrNull(record["startedAt"]);
    const name = textOf(record["name"]);
    const backup = textOf(record["backup"]);
    if (state !== "copying" && state !== "reclaiming") return null;
    if (file === "" || startedAt === null || !isPlainName(name) || !isPlainName(backup)) return null;
    const reclaim: ReclaimRef[] = [];
    if (Array.isArray(record["reclaim"])) {
      for (const entry of record["reclaim"]) {
        const ref = recordOf(entry);
        if (ref === null) continue;
        const layout = ref["layout"];
        const refName = textOf(ref["name"]);
        if ((layout !== "batch" && layout !== "legacy") || !isPlainName(refName)) continue;
        reclaim.push({ layout, name: refName });
      }
    }
    return { version: 1, state, file, startedAt, name, backup, reclaim };
  }

  private async writeSidecar(dir: string, meta: BackupMeta): Promise<void> {
    await writeJsonAtomic(join(dir, META_NAME), meta);
  }

  private async readSidecar(dir: string): Promise<BackupMeta | null> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(dir, META_NAME), "utf8"));
    } catch {
      return null;
    }
    const record = recordOf(raw);
    if (record === null) return null;
    const size = numberOrNull(record["size"]);
    const sha256 = textOf(record["sha256"]);
    if (size === null || sha256 === "") return null;
    return { size, sha256 };
  }

  private async backupMatches(path: string, meta: BackupMeta): Promise<boolean> {
    try {
      const info = await stat(path);
      if (info.size !== meta.size) return false;
      return (await hashOfFile(path)) === meta.sha256;
    } catch {
      return false;
    }
  }

  private async dropStaging(stagingDir: string): Promise<void> {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }

  private async clearStagingMarks(dir: string): Promise<void> {
    await unlink(join(dir, TRANSACTION_NAME)).catch(() => undefined);
    await unlink(join(dir, META_NAME)).catch(() => undefined);
  }

  private async readBatchDir(dir: string): Promise<OfficeBackupBatch | null> {
    const manifestPath = join(dir, "manifest.json");
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(manifestPath, "utf8"));
    } catch {
      return null;
    }
    const record = recordOf(raw);
    if (record === null) return null;
    const file = textOf(record["file"]);
    const startedAt = numberOrNull(record["startedAt"]);
    const backupName = textOf(record["backup"]);
    if (file === "" || startedAt === null) return null;
    if (!isPlainName(backupName)) return null;
    const state = normalizeBatchState(record["state"]);
    const backup = join(dir, backupName);
    let size = numberOrNull(record["size"]);
    let sha256 = typeof record["sha256"] === "string" && record["sha256"] !== "" ? record["sha256"] : null;
    // 崩在「提升之后、prepared 清单之前」：清单里没有 size / sha256，sidecar 里有。
    // 从 sidecar 补上，配额按真实体积算，回退也能逐字节校验（P0-4）。
    if (size === null || sha256 === null) {
      const meta = await this.readSidecar(dir);
      if (meta !== null) {
        size = size ?? meta.size;
        sha256 = sha256 ?? meta.sha256;
      }
    }
    // 正常 prepared 清单落盘后就会清掉标记；清理动作本身也可能崩，这里顺手补一次
    // （只在 prepared 状态查：正常批次是 committed，不必为每一份清单多付两次 stat）
    if (
      state === "prepared" &&
      ((await exists(join(dir, TRANSACTION_NAME))) || (await exists(join(dir, META_NAME))))
    ) {
      await this.clearStagingMarks(dir);
    }
    // 只有 preparing 需要 stat：其它状态的清单都在 rename 成功之后才写。
    const hasBackup = state === "preparing" ? await exists(backup) : true;
    return {
      layout: "batch",
      dir,
      manifestPath,
      backup,
      file,
      startedAt,
      items: normalizeItems(record["items"]),
      state,
      size,
      sha256,
      hasBackup,
    };
  }

  private async readLegacy(dir: string, name: string): Promise<OfficeBackupBatch | null> {
    const manifestPath = join(dir, name);
    const backup = join(dir, name.slice(0, -".json".length));
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(manifestPath, "utf8"));
    } catch {
      return null;
    }
    const record = recordOf(raw);
    if (record === null) return null;
    const file = textOf(record["file"]);
    const startedAt = numberOrNull(record["startedAt"]);
    if (file === "" || startedAt === null) return null;
    const info = await stat(backup).catch(() => null);
    if (info === null) return null; // 备份不在：旧清单没有意义（旧版就是这么判的）
    return {
      layout: "legacy",
      dir,
      manifestPath,
      backup,
      file,
      startedAt,
      items: normalizeItems(record["items"]),
      state: "committed",
      size: info.size,
      sha256: null,
      hasBackup: true,
    };
  }

  private async writeManifest(batch: OfficeBackupBatch): Promise<void> {
    if (batch.layout === "legacy") {
      // 旧布局只认这三个字段；不擅自把旧目录改成新布局（认领时两边都能读）
      await writeJsonAtomic(batch.manifestPath, { file: batch.file, startedAt: batch.startedAt, items: batch.items });
      return;
    }
    await writeJsonAtomic(batch.manifestPath, {
      version: 2,
      file: batch.file,
      startedAt: batch.startedAt,
      state: batch.state,
      backup: basename(batch.backup),
      items: batch.items,
      size: batch.size,
      sha256: batch.sha256,
    });
  }
}
