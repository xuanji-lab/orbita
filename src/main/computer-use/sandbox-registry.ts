/**
 * 每会话 microsandbox 实例的 Registry（PR2-1）——**单文件 JSON + 临时文件 rename 原子写**。
 *
 * 为什么是一个 JSON 文件而不是数据库：首期只有几台实例、每台一行记录，读整份比查库还快；
 * 计划 §9 明确不引 SQLite/Redis。为什么必须原子写：写一半被强杀时，下一次启动读到的是
 * 半截 JSON——那会把「有实例」读成「没有」，于是再建一台同名/同端口的实例。临时文件 + rename
 * 在同一个目录里是原子的：读者要么看到旧文件，要么看到新文件。
 *
 * 崩溃恢复的对账**不在这里**做（这里只负责「记录是完整的」）：`microsandbox-farm.ts`
 * 拿 `msb list` 的真实实例与这份记录比，得出 orphan / missing。这样职责清楚：
 * Registry 回答「我们以为有什么」，Farm 回答「实际有什么」。
 *
 * 并发：所有变更走一条 promise 链（`#queue`），先改内存再整份落盘；两个并发 upsert
 * 不会互相覆盖（后一个在前一个的 rename 之后才读内存快照写自己的）。
 */
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { SandboxInstanceState } from "../../shared/computer-use.ts";

/** Registry 落盘的一行。字段与 `SandboxInstanceRow` 的持久部分一一对应。 */
export interface SandboxRegistryRecord {
  instanceId: string;
  sessionId: string;
  msbName: string;
  hostPort: number;
  viewerPort: number;
  state: SandboxInstanceState;
  createdAt: string;
  lastActive: string;
  templateId: string;
}

interface RegistryFile {
  schema: 1;
  instances: SandboxRegistryRecord[];
}

export interface SandboxRegistryOptions {
  /** 落盘路径（通常是 `<microsandbox root>/instances.json`） */
  file: string;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface RegistryLoadReport {
  /** 读到并接受的记录数 */
  accepted: number;
  /** 形状不对、被跳过的记录数（不静默丢：log 里有逐条原因） */
  skipped: number;
  /** 文件是坏的：已备份到 backupPath，Registry 从空开始 */
  corrupt: { backupPath: string; detail: string } | null;
}

const RECORD_STATES: readonly SandboxInstanceState[] = [
  "creating",
  "starting",
  "running",
  "stopping",
  "stopped",
  "error",
  "orphan",
  "missing",
];

function isRecordState(value: unknown): value is SandboxInstanceState {
  return typeof value === "string" && (RECORD_STATES as readonly string[]).includes(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65_535;
}

/** 只接受形状完整的记录；别的字段多一个少一个都不影响（向前兼容）。 */
export function parseRegistryRecord(value: unknown): SandboxRegistryRecord | null {
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!nonEmptyString(record["instanceId"])) return null;
  if (!nonEmptyString(record["sessionId"])) return null;
  if (!nonEmptyString(record["msbName"])) return null;
  if (!positiveInt(record["hostPort"])) return null;
  if (!positiveInt(record["viewerPort"])) return null;
  if (!isRecordState(record["state"])) return null;
  if (!nonEmptyString(record["createdAt"])) return null;
  if (!nonEmptyString(record["lastActive"])) return null;
  if (!nonEmptyString(record["templateId"])) return null;
  return {
    instanceId: record["instanceId"],
    sessionId: record["sessionId"],
    msbName: record["msbName"],
    hostPort: record["hostPort"],
    viewerPort: record["viewerPort"],
    state: record["state"],
    createdAt: record["createdAt"],
    lastActive: record["lastActive"],
    templateId: record["templateId"],
  };
}

export class SandboxInstanceRegistry {
  readonly #file: string;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  /** 内存真源：落盘只是它的镜像；读方永远读这里，不等 IO。 */
  #records: SandboxRegistryRecord[] = [];
  /** 变更串行化：并发调用排队，后一个看到前一个的结果 */
  #queue: Promise<void> = Promise.resolve();
  /** 临时文件名计数器：同一进程里两次写不会撞名 */
  #writeSeq = 0;
  #loaded = false;
  #report: RegistryLoadReport = { accepted: 0, skipped: 0, corrupt: null };

  constructor(options: SandboxRegistryOptions) {
    this.#file = options.file;
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? ((message: string) => console.log(`[sandbox-registry] ${message}`));
  }

  get file(): string {
    return this.#file;
  }

  /** 读一次盘。**不存在 = 空**（不是错误）；坏文件先备份再空起，绝不静默覆盖用户的记录。 */
  async load(): Promise<RegistryLoadReport> {
    await this.#serialize(async () => {
      this.#records = [];
      this.#loaded = true;
      let raw: string;
      try {
        raw = await readFile(this.#file, "utf8");
      } catch (cause: unknown) {
        const code = (cause as { code?: string } | null)?.code;
        if (code !== "ENOENT") {
          this.#log(`读取失败（按空表处理）：${errorMessage(cause)}`);
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (cause: unknown) {
        const backupPath = await this.#backupBroken(raw);
        this.#log(`文件损坏，已备份到 ${backupPath}：${errorMessage(cause)}`);
        throw new CorruptRegistry(backupPath, errorMessage(cause));
      }
      if (parsed === null || typeof parsed !== "object") {
        const backupPath = await this.#backupBroken(raw);
        this.#log(`文件不是对象，已备份到 ${backupPath}`);
        throw new CorruptRegistry(backupPath, "not-an-object");
      }
      const file = parsed as Partial<RegistryFile>;
      const rawInstances = Array.isArray(file.instances) ? file.instances : [];
      const accepted: SandboxRegistryRecord[] = [];
      let skipped = 0;
      for (const item of rawInstances) {
        const record = parseRegistryRecord(item);
        if (record === null) {
          skipped += 1;
          this.#log(`跳过形状不完整的记录：${JSON.stringify(item).slice(0, 200)}`);
          continue;
        }
        accepted.push(record);
      }
      this.#records = accepted;
      this.#report = { accepted: accepted.length, skipped, corrupt: null };
    }).catch((cause: unknown) => {
      // CorruptRegistry 已经备份并记了日志：这里把它变成「空表 + 报告」，不抛给调用方
      if (cause instanceof CorruptRegistry) {
        this.#records = [];
        this.#report = { accepted: 0, skipped: 0, corrupt: { backupPath: cause.backupPath, detail: cause.detail } };
        return;
      }
      throw cause;
    });
    return this.#report;
  }

  /** 只读快照（克隆一份，调用方改不动内存真源） */
  list(): readonly SandboxRegistryRecord[] {
    return this.#records.map((record) => ({ ...record }));
  }

  get(instanceId: string): SandboxRegistryRecord | null {
    const found = this.#records.find((record) => record.instanceId === instanceId);
    return found === undefined ? null : { ...found };
  }

  findBySession(sessionId: string): SandboxRegistryRecord | null {
    const found = this.#records.find((record) => record.sessionId === sessionId);
    return found === undefined ? null : { ...found };
  }

  findByMsbName(msbName: string): SandboxRegistryRecord | null {
    const found = this.#records.find((record) => record.msbName === msbName);
    return found === undefined ? null : { ...found };
  }

  /** 插入或整条替换（按 instanceId） */
  async upsert(record: SandboxRegistryRecord): Promise<void> {
    const normalized = parseRegistryRecord(record);
    if (normalized === null) throw new Error(`registry: 记录形状不合法（${record.instanceId}）`);
    await this.#serialize(async () => {
      this.#assertLoaded();
      const index = this.#records.findIndex((item) => item.instanceId === normalized.instanceId);
      if (index === -1) this.#records.push(normalized);
      else this.#records[index] = normalized;
      await this.#flush();
    });
  }

  /** 局部更新；记录不存在时返回 null（不凭空造一条） */
  async patch(
    instanceId: string,
    patch: Partial<Omit<SandboxRegistryRecord, "instanceId">> & { touch?: boolean },
  ): Promise<SandboxRegistryRecord | null> {
    return await this.#serialize(async () => {
      this.#assertLoaded();
      const index = this.#records.findIndex((item) => item.instanceId === instanceId);
      if (index === -1) return null;
      const current = this.#records[index] as SandboxRegistryRecord;
      const next: SandboxRegistryRecord = {
        ...current,
        ...(patch.sessionId === undefined ? {} : { sessionId: patch.sessionId }),
        ...(patch.msbName === undefined ? {} : { msbName: patch.msbName }),
        ...(patch.hostPort === undefined ? {} : { hostPort: patch.hostPort }),
        ...(patch.viewerPort === undefined ? {} : { viewerPort: patch.viewerPort }),
        ...(patch.state === undefined ? {} : { state: patch.state }),
        ...(patch.createdAt === undefined ? {} : { createdAt: patch.createdAt }),
        ...(patch.lastActive === undefined ? {} : { lastActive: patch.lastActive }),
        ...(patch.templateId === undefined ? {} : { templateId: patch.templateId }),
        ...(patch.touch === true ? { lastActive: this.#now().toISOString() } : {}),
      };
      if (parseRegistryRecord(next) === null) throw new Error(`registry: 更新后记录不合法（${instanceId}）`);
      this.#records[index] = next;
      await this.#flush();
      return { ...next };
    });
  }

  async remove(instanceId: string): Promise<boolean> {
    return await this.#serialize(async () => {
      this.#assertLoaded();
      const before = this.#records.length;
      this.#records = this.#records.filter((record) => record.instanceId !== instanceId);
      if (this.#records.length === before) return false;
      await this.#flush();
      return true;
    });
  }

  // ── internals ───────────────────────────────────────────────

  /** 串行化：所有读改写都排在同一条链上，异常不毒化后续 */
  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #assertLoaded(): void {
    if (!this.#loaded) throw new Error("registry: 先 load() 再读写");
  }

  /** 原子写：同目录临时文件 → rename。目录不存在时先建。 */
  async #flush(): Promise<void> {
    const payload: RegistryFile = { schema: 1, instances: this.#records };
    const body = `${JSON.stringify(payload, null, 2)}\n`;
    const dir = dirname(this.#file);
    await mkdir(dir, { recursive: true });
    const tmp = `${this.#file}.tmp-${process.pid}-${(this.#writeSeq += 1)}`;
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(tmp, this.#file);
    } catch (cause: unknown) {
      await unlink(tmp).catch(() => undefined);
      throw cause;
    }
  }

  /** 坏文件挪到旁边（不删）；返回备份路径。 */
  async #backupBroken(raw: string): Promise<string> {
    const stamp = this.#now().toISOString().replaceAll(":", "-").replaceAll(".", "-");
    const backupPath = `${this.#file}.corrupt-${stamp}`;
    try {
      const handle = await open(backupPath, "w");
      try {
        await handle.writeFile(raw, "utf8");
      } finally {
        await handle.close();
      }
    } catch (cause: unknown) {
      this.#log(`坏文件备份失败：${errorMessage(cause)}`);
    }
    return backupPath;
  }
}

class CorruptRegistry extends Error {
  readonly backupPath: string;
  readonly detail: string;
  constructor(backupPath: string, detail: string) {
    super(`registry 文件损坏（已备份：${backupPath}）`);
    this.backupPath = backupPath;
    this.detail = detail;
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
