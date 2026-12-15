/**
 * `docx:save` 的实做（契约在 `shared/docx.ts`）。**纯模块**：不 import electron，
 * `node --test` 直接加载。三条纪律，都是文件域已有的：
 *
 * 1. **hash 冲突检测**：打开（或上次保存）时记下的 sha256 与磁盘现状不一致就拒绝写入，
 *    回 `conflict` —— 文档在外部被改过（另一台设备同步、Word 里改了没关、agent 自己
 *    写了它），覆盖会让那些改动无声消失。一个字节都不写。
 * 2. **原子写**：临时文件 + rename（`atomic-write.ts`）。半截 docx 比没有 docx 难查得多。
 * 3. **同路径串行**：自动保存与 Ctrl+S 可能同时在途，两条 rename 交叉会让后写的输掉。
 *    按 realpath 排一条队列，后来的等前一个写完再判 hash。
 * 4. **写盘前改作者**（issue #275）：engine 的序列化器会把上游工具名写进 core/app.xml，
 *    这里在落盘前换成用户本人（`metadata.ts`）；原文档的 creator 是别人时保持原值。
 * 5. **Word 占用检测**：同目录的 `~$` 占用文件还在就回 `conflict(locked)`，一个字节不写
 *    （`lock.ts`）；锁消失后重试即可保存。
 * 6. **盘上超大不读**：先 stat，磁盘文件已超过 `DOCX_MAX_BYTES` 就直接回 `conflict(too-large)`，
 *    不读一个字节——外部把文件换成 60 MB 时，读进来只为比一次 hash，RSS 白涨 60 MB。
 *
 * 备份：每次覆盖前把**磁盘上的上一版**原样复制进应用数据目录（`docx-backups/`），
 * 每个文件一个子目录、保留最近 keepBackups 份。它不进工作区——工作区是用户的，
 * 多出来的备份文件会出现在文件面板与 git 状态里。
 */
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DOCX_MAX_BYTES, type DocxSaveResult } from "../../shared/docx.ts";
import { writeBytesAtomic } from "../atomic-write.ts";
import { sha256Hex } from "./read.ts";
import { findDocxLock } from "./lock.ts";
import { stampDocxAuthor, systemUserName } from "./metadata.ts";

export interface DocxSaveOptions {
  path: string;
  expectedHash: string;
  data: Uint8Array;
  /** 应用数据目录下的备份根（`<userData>/docx-backups`）；不给就不备份 */
  backupDir?: string;
  /** 每个文件保留几份上一版；默认 5 */
  keepBackups?: number;
  /** 写进文档的作者名；缺席 = 系统账户名（见 systemUserName） */
  authorName?: string;
  /**
   * 是否先探 Word 的 `~$` 占用文件（默认 true）。测试可以关掉——用不着为
   * 「锁文件」以外的用例在临时目录里再造一份不存在的锁。
   */
  checkLock?: boolean;
  /** 盘上文件与待写内容的上限（默认 DOCX_MAX_BYTES）；盘上超过就不读字节直接回 too-large */
  maxBytes?: number;
  /** 测试注入：读磁盘现状（用它证明盘上超大时确实一个字节都没读） */
  readBytes?: (path: string) => Promise<Buffer>;
  /** 测试注入 */
  now?: () => number;
}

const DEFAULT_KEEP_BACKUPS = 5;

/** 同路径串行：路径 → 队尾 Promise。结算后清掉，Map 不会随保存次数长大 */
const pathQueues = new Map<string, Promise<unknown>>();

function withPathLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = pathQueues.get(path) ?? Promise.resolve();
  // 前一条失败不能拦住后一条：两个分支都接 task
  const next = previous.then(task, task);
  const tail = next.catch(() => undefined);
  pathQueues.set(path, tail);
  void tail.then(() => {
    if (pathQueues.get(path) === tail) pathQueues.delete(path);
  });
  return next;
}

/** 备份目录按路径分（同一目录下两个同名 docx 不会互相覆盖），名字带时间戳排序即新旧 */
function backupDirFor(root: string, path: string): string {
  return join(root, sha256Hex(new TextEncoder().encode(path.toLowerCase())).slice(0, 12));
}

async function writeBackup(
  path: string,
  bytes: Uint8Array,
  root: string,
  keep: number,
  now: () => number,
): Promise<string> {
  const dir = backupDirFor(root, path);
  await mkdir(dir, { recursive: true });
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  const target = join(dir, `${stamp}-${basename(path)}`);
  await writeFile(target, bytes);
  const files = (await readdir(dir)).sort();
  const excess = files.length - keep;
  for (const old of excess > 0 ? files.slice(0, excess) : []) {
    await unlink(join(dir, old)).catch(() => undefined);
  }
  return target;
}

/**
 * 把 `data` 写回 `path`，前提是磁盘现状仍是 `expectedHash`。
 * 冲突是值不是异常（changing hands 的正常情形）；真正的 IO 故障才抛。
 */
export async function saveDocxFile(options: DocxSaveOptions): Promise<DocxSaveResult> {
  const { path, expectedHash, data } = options;
  const keep = options.keepBackups ?? DEFAULT_KEEP_BACKUPS;
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? DOCX_MAX_BYTES;
  const readBytes = options.readBytes ?? ((target: string) => readFile(target));
  if (data.byteLength > maxBytes) {
    throw new Error(`Refusing to write a ${data.byteLength}-byte docx (limit ${maxBytes})`);
  }

  return withPathLock(path, async (): Promise<DocxSaveResult> => {
    // Word 还开着这份文档：它手里的内容随时会写回来，这时候我们覆盖就是互相践踏。
    // 先探占用文件、回一个可读的原因（锁消失后重试即可），一个字节都不写。
    if (options.checkLock !== false) {
      const lockName = await findDocxLock(path);
      if (lockName !== null) {
        return { kind: "conflict", reason: "locked", lockName, modifiedAt: null };
      }
    }

    let current: Buffer;
    let currentStat;
    try {
      // **先 stat**：盘上被换成一个 60 MB 的文件时，读字节只为比一次 hash，RSS 白涨 60 MB。
      // 超过上限就是结论，一个字节都不读。
      currentStat = await stat(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      // 文件在外部被删：不悄悄重建——用户以为自己在编辑一份「还在」的文档
      return { kind: "conflict", reason: "missing", modifiedAt: null };
    }
    if (currentStat.size > maxBytes) {
      return { kind: "conflict", reason: "too-large", size: currentStat.size, modifiedAt: currentStat.mtimeMs };
    }
    try {
      current = await readBytes(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      return { kind: "conflict", reason: "missing", modifiedAt: null };
    }
    if (sha256Hex(current) !== expectedHash) {
      // 把**磁盘现状**的 hash 一并回给 renderer：用户明确选「保留我的版本」时，
      // 下一次保存就拿它当 expectedHash（否则只能重新读盘、丢掉自己的改动）
      return { kind: "conflict", reason: "changed", modifiedAt: currentStat.mtimeMs, hash: sha256Hex(current) };
    }

    let backupPath: string | null = null;
    if (options.backupDir !== undefined) {
      backupPath = await writeBackup(path, current, options.backupDir, keep, now);
    }

    // 作者身份在写盘前套用：engine 的序列化器会把上游工具名写进 core/app.xml，
    // 而磁盘上的上一版是「原作者是谁」的权威（见 metadata.ts）
    const stamped = stampDocxAuthor(data, {
      name: options.authorName ?? systemUserName(),
      now: now(),
      previous: current,
    });

    await writeBytesAtomic(path, stamped);
    const written = await stat(path);
    return {
      kind: "saved",
      size: written.size,
      modifiedAt: written.mtimeMs,
      hash: sha256Hex(stamped),
      backupPath,
    };
  });
}
