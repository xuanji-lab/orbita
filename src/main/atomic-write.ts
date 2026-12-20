/**
 * 原子写 —— 临时文件 + fsync + rename。
 *
 * AGENTS.md：「配置与会话元数据走原子写（临时文件 + rename），禁裸 `writeFileSync`」。
 * 理由是 rename 在同一文件系统内是原子的：进程在写到一半时被杀，磁盘上要么是旧的完整文件、
 * 要么是新的完整文件，**不会是半截 JSON**。半截 JSON 会让下次启动读不出配置。
 *
 * 「原子」只保证目录项切换，不保证内容已经落盘：断电时 rename 可能先于数据到达磁盘，
 * 留下 0 字节或截断的新文件。所以临时文件在 rename 之前必须 fsync；rename 之后目录
 * 尽力 fsync（见 `syncDirectoryBestEffort` 的失败策略）。
 *
 * 抽到这里是因为已经有三个消费者（provider 除外的 settings / workspace / session）；
 * 在此之前它是三份逐字相同的代码。
 */
import { randomBytes } from "node:crypto";
import { type FileHandle, mkdir, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

/**
 * Windows 上杀软 / 搜索索引器可能瞬时锁住刚创建的临时文件或目标文件，rename 撞上就是
 * EPERM / EACCES / EBUSY（2026-08-31 真实咬过一次：meta.json 落盘失败）。这种锁通常
 * 几十毫秒内自己放开——退避重试基本都能过；重试耗尽就照原样抛，由调用方接。
 */
const RETRY_DELAYS_MS = [25, 50, 100];

/** 失败发生在哪一步。挂在抛出的错误上（`error.atomicWrite`），既有调用方看不到它也不受影响。 */
type AtomicWriteStage = "temp" | "fsync" | "rename";

interface AtomicWriteFailure {
  stage: AtomicWriteStage;
  target: string;
  tempPath: string;
  /** 临时文件是否已删掉。false 表示 unlink 也失败，磁盘上可能留下 `*.tmp`。 */
  tempRemoved: boolean;
  code: string | null;
}

function isTransientLock(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY";
}

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** 把 `value` 序列化成带尾换行的格式化 JSON，原子落到 `filePath`。 */
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * `mode`：覆盖已有文件时传它的权限位——rename 换掉的是整个 inode，不带它新文件会按 umask 落成 644，
 * 原来 600 / 755 的权限就悄悄丢了。临时文件上先 chmod 再 fsync + rename，没有「新文件短暂是 644」的窗口。
 *
 * 不传 `mode` 时自动沿用目标文件原有的权限位（显式传入的优先）。Windows 上 chmod 只作用于只读位，
 * 其余位被忽略；属主（chown）只有 POSIX 才尝试，且失败不改变写入结果——这两点都不假装保留。
 */
export async function writeTextAtomic(filePath: string, text: string, options?: { mode?: number }): Promise<void> {
  await writeAtomic(filePath, text, options?.mode);
}

/** 二进制版（附图原图）：同一套临时文件 + fsync + rename——半张图比没有图更难排查 */
export async function writeBytesAtomic(filePath: string, bytes: Uint8Array): Promise<void> {
  await writeAtomic(filePath, bytes);
}

interface TargetInfo {
  /** 目标文件原有的权限位；目标不存在 / 不是普通文件时为 null */
  mode: number | null;
  /** 仅 POSIX 有意义；Windows 上为 null，不做属主保留的承诺 */
  uid: number | null;
  gid: number | null;
}

async function readTargetInfo(target: string): Promise<TargetInfo> {
  try {
    const info = await stat(target, { bigint: true });
    if (!info.isFile()) return { mode: null, uid: null, gid: null };
    return {
      mode: Number(info.mode & 0o7777n),
      // Windows 的 uid/gid 恒为 0，chown 也不可用——别把「没保留」说成保留
      uid: process.platform === "win32" ? null : Number(info.uid),
      gid: process.platform === "win32" ? null : Number(info.gid),
    };
  } catch {
    // 目标不存在（新建）或读不到：没有可继承的元数据
    return { mode: null, uid: null, gid: null };
  }
}

/* ------------------------------------------------------------------ *
 * 路径锁：同一目标的并发写串行化。
 *
 * rename 本身是原子的，并发写不会写出半截文件；但两个写者各自「写临时文件 → fsync →
 * rename」时，后 rename 的那个会把先落盘的内容整个盖掉——调用方以为自己的写成功了，
 * 实际内容已经被另一个写者顶掉。按目标身份串行化，至少让同一进程内的写有确定次序。
 *
 * 键必须按「真实文件身份」而不是路径字符串：
 * - 硬链接两个路径指向同一 inode，字符串比较会放它们并行；stat 的 dev + ino 才认得出；
 * - Windows / macOS 默认大小写不敏感，`A.json` 与 `a.json` 是同一个文件；
 * - 分隔符与相对路径变体经 `path.resolve` 归一；
 * - 父目录有符号链接 / junction 时，`realpath(父目录)` 兜底，文件还不存在也能撞上同一个键。
 * ------------------------------------------------------------------ */

interface LockEntry {
  /** 队尾：新来者等它，再把自己的 release 挂上去 */
  tail: Promise<void>;
  /** 持有者 + 排队者；归零时从表里删掉，避免长期运行后表无限增长 */
  refs: number;
}

const fileLocks = new Map<string, LockEntry>();

function normalizeCase(key: string): string {
  // Windows 与 macOS（默认 APFS）大小写不敏感；对大小写敏感的文件系统多锁一点无副作用
  return process.platform === "win32" || process.platform === "darwin" ? key.toLowerCase() : key;
}

async function lockKeys(target: string): Promise<string[]> {
  const keys = new Set<string>();
  const resolved = resolve(target);
  keys.add(`path:${normalizeCase(resolved)}`);

  try {
    const info = await stat(resolved, { bigint: true });
    // 硬链接 / 大小写变体 / 短路径别名最终都落到这组 dev + ino 上
    keys.add(`ino:${info.dev.toString()}:${info.ino.toString()}`);
  } catch {
    // 目标还不存在：用父目录的 realpath + 文件名兜底（父目录此时已经 mkdir 过）
  }

  try {
    const realParent = await realpath(dirname(resolved));
    keys.add(`parent:${normalizeCase(realParent)}/${normalizeCase(basename(resolved))}`);
  } catch {
    // 父目录都 realpath 不了：只剩 path 键，仍然覆盖字符串变体
  }

  return [...keys].sort();
}

async function acquireLock(key: string): Promise<() => void> {
  let entry = fileLocks.get(key);
  if (entry === undefined) {
    entry = { tail: Promise.resolve(), refs: 0 };
    fileLocks.set(key, entry);
  }
  entry.refs += 1;
  const previous = entry.tail;
  let release!: () => void;
  const held = new Promise<void>((resolveHeld) => {
    release = resolveHeld;
  });
  entry.tail = previous.then(() => held);
  await previous;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    entry.refs -= 1;
    if (entry.refs === 0 && fileLocks.get(key) === entry) fileLocks.delete(key);
  };
}

/**
 * 按排序后的键依次取锁（固定顺序防死锁），跑完倒序释放。
 * 键集合里只要有一个撞上（硬链接是 ino 键、路径变体是 path 键），两个写就串行。
 */
async function withFileLocks<T>(keys: readonly string[], task: () => Promise<T>): Promise<T> {
  const releases: (() => void)[] = [];
  try {
    for (const key of keys) releases.push(await acquireLock(key));
    return await task();
  } finally {
    for (let index = releases.length - 1; index >= 0; index -= 1) {
      const release = releases[index];
      if (release !== undefined) release();
    }
  }
}

/* ------------------------------------------------------------------ *
 * 持久化与失败处理
 * ------------------------------------------------------------------ */

/**
 * rename 之后目录也刷一下，让目录项本身落盘。
 *
 * 失败策略：**尽力而为，失败不影响写入结果**。rename 已经成功，内容就是新的；此时把
 * 「目录 fsync 失败」抛给调用方，只会让它以为写入失败、重试或报错，而磁盘上其实已经是
 * 新内容。Windows 上目录能 open 但 `sync()` 报 EPERM（NTFS 的目录刷盘走另一条路径），
 * 这条分支在 Windows 上基本必然失败，也只能忽略。
 */
async function syncDirectoryBestEffort(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch {
    // 见上：平台不支持 / 权限不足都只影响「目录项是否立刻落盘」，不能反过来判写入失败
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function attachFailure(error: unknown, failure: AtomicWriteFailure): void {
  if (typeof error !== "object" || error === null) return;
  const record = error as { atomicWrite?: AtomicWriteFailure };
  if (record.atomicWrite !== undefined) return;
  try {
    record.atomicWrite = failure;
  } catch {
    // 冻结对象 / 只读错误：结构化信息是附加项，加不上也要保持原错误原样抛出
  }
}

function codeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

async function writeAtomic(filePath: string, data: string | Uint8Array, explicitMode?: number): Promise<void> {
  const target = resolve(filePath);
  const directory = dirname(target);
  await mkdir(directory, { recursive: true });

  // 锁键先按「当前磁盘状态」算：文件已存在时 ino 键让硬链接别名互斥；不存在时 path 键覆盖字符串变体
  const keys = await lockKeys(target);
  await withFileLocks(keys, async () => {
    // 拿到锁之后再读一次元数据：等待期间目标可能被前一个写者换成了新 inode
    const existing = await readTargetInfo(target);

    for (let attempt = 0; ; attempt += 1) {
      // 随机后缀：同一目标被并发写时两个临时文件不会互相踩
      const tempPath = `${target}.${randomBytes(4).toString("hex")}.tmp`;
      let handle: FileHandle | undefined;
      let stage: AtomicWriteStage = "temp";
      try {
        handle = await open(tempPath, "w");
        await (typeof data === "string" ? handle.writeFile(data, "utf8") : handle.writeFile(data));

        // 显式 mode 优先；否则沿用原文件的权限位（rename 会换掉整个 inode，不带就按 umask 重来）
        // 先 chown 再 chmod：chown 可能清掉 setuid / setgid 位，顺序反了权限位就白设
        if (existing.uid !== null && existing.gid !== null) {
          // POSIX 属主尽力保留：非 root 改不了别人的文件，失败只影响属主、不影响内容
          await handle.chown(existing.uid, existing.gid).catch(() => undefined);
        }
        const mode = explicitMode ?? existing.mode;
        if (mode !== null) await handle.chmod(mode);

        stage = "fsync";
        await handle.sync();
        // Windows 上必须先关句柄再 rename，否则目标被自己持有的句柄占着
        await handle.close();
        handle = undefined;
        stage = "rename";
        await rename(tempPath, target);

        await syncDirectoryBestEffort(directory);
        return;
      } catch (error) {
        if (handle !== undefined) {
          await handle.close().catch(() => undefined);
          handle = undefined;
        }
        let tempRemoved = true;
        await unlink(tempPath).catch((cause: unknown) => {
          // 临时文件根本没创建成功（open 就失败）时 unlink 报 ENOENT，不算「残留」
          if (codeOf(cause) !== "ENOENT") tempRemoved = false;
        });

        const delay = RETRY_DELAYS_MS[attempt];
        if (delay === undefined || !isTransientLock(error)) {
          attachFailure(error, { stage, target, tempPath, tempRemoved, code: codeOf(error) });
          throw error;
        }
        await sleep(delay);
      }
    }
  });
}
