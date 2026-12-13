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
 *
 * 备份：每次覆盖前把**磁盘上的上一版**原样复制进应用数据目录（`docx-backups/`），
 * 每个文件一个子目录、保留最近 keepBackups 份。它不进工作区——工作区是用户的，
 * 多出来的备份文件会出现在文件面板与 git 状态里。
 */
import { mkdir, readFile, readdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DOCX_MAX_BYTES, isDocxFile, sameDocxPath, type DocxSaveAsResult, type DocxSaveResult } from "../../shared/docx.ts";
import { writeBytesAtomic } from "../atomic-write.ts";
import { docxPackageProblem, sha256Hex } from "./read.ts";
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
  if (data.byteLength > DOCX_MAX_BYTES) {
    throw new Error(`Refusing to write a ${data.byteLength}-byte docx (limit ${DOCX_MAX_BYTES})`);
  }

  return withPathLock(path, async (): Promise<DocxSaveResult> => {
    let current: Buffer | null = null;
    let currentStat = null;
    try {
      current = await readFile(path);
      currentStat = await stat(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      // 文件在外部被删：不悄悄重建——用户以为自己在编辑一份「还在」的文档
      return { kind: "conflict", reason: "missing", modifiedAt: null };
    }
    if (sha256Hex(current) !== expectedHash) {
      return { kind: "conflict", reason: "changed", modifiedAt: currentStat.mtimeMs };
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

export interface DocxSaveCopyOptions {
  /** 副本要写到哪（必须已经带 .docx；对话框那边补扩展名） */
  path: string;
  /** 原文件路径：副本不能是它（那是覆盖，走 saveDocxFile），作者戳也以它为「上一版」 */
  sourcePath: string;
  /** 引擎序列化出来的当前内存版本 */
  data: Uint8Array;
  authorName?: string;
  now?: () => number;
}

/**
 * 路径是不是同一份文件。先比字符串（分隔符 / 盘符大小写），文件已存在时再比 realpath
 * ——用户把保存对话框选到指向原文件的软链接上也是「存回原文件」。文件不存在（这副本
 * 还没写过）时 realpath 拿不到，只靠字符串判。
 */
async function sameFile(a: string, b: string): Promise<boolean> {
  if (sameDocxPath(a, b)) return true;
  const [left, right] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return left !== null && right !== null && sameDocxPath(left, right);
}

/**
 * 把当前内存版本另存为一份副本（`docx:save-as` 的实做）。四条纪律：
 *
 * 1. **不接受存回原文件**：那是覆盖，必须走带冲突检测的 `saveDocxFile`——否则「冲突时
 *    另存副本」会变成绕过冲突检测的写盘后门。
 * 2. **只写合法 docx**：字节先过 `docxPackageProblem`（zip + `word/document.xml`），
 *    半截包不落成 .docx 交给用户。
 * 3. **原子写**：同一套临时文件 + rename。
 * 4. **不改原文件状态**：只回副本的位置与 hash；调用方据此说「副本已存」，
 *    不得把原文件的未保存状态说成已保存。
 */
export async function saveDocxCopy(options: DocxSaveCopyOptions): Promise<DocxSaveAsResult> {
  const { path, sourcePath, data } = options;
  const now = options.now ?? Date.now;
  if (!isDocxFile(path)) return { kind: "invalid", reason: "extension" };
  if (await sameFile(path, sourcePath)) return { kind: "same-path", path };
  if (data.byteLength > DOCX_MAX_BYTES) {
    throw new Error(`Refusing to write a ${data.byteLength}-byte docx (limit ${DOCX_MAX_BYTES})`);
  }
  if ((await docxPackageProblem(data)) !== null) return { kind: "invalid", reason: "not-docx" };
  // 作者身份与原文件同一道（上一版 = 原文件；它已被外部删掉时按「没有上一版」处理）
  const previous = await readFile(sourcePath).catch(() => null);
  const stamped = stampDocxAuthor(data, {
    name: options.authorName ?? systemUserName(),
    now: now(),
    previous,
  });
  await writeBytesAtomic(path, stamped);
  const written = await stat(path);
  return {
    kind: "saved",
    path,
    size: written.size,
    modifiedAt: written.mtimeMs,
    hash: sha256Hex(stamped),
  };
}
