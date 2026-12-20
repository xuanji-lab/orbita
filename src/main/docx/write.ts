/**
 * `docx:save` / `docx:save-copy` 的实做（契约在 `shared/docx.ts`）。**纯模块**：不 import electron，
 * `node --test` 直接加载。几条纪律，都是文件域已有的：
 *
 * 1. **hash 冲突检测**：打开（或上次保存）时记下的 sha256 与磁盘现状不一致就拒绝写入，
 *    回 `conflict` —— 文档在外部被改过（另一台设备同步、Word 里改了没关、agent 自己
 *    写了它），覆盖会让那些改动无声消失。一个字节都不写。
 * 2. **落盘前验证产物**（2026-12-19）：引擎序列化出来的字节必须仍是「zip + 有
 *    word/document.xml + 正文 XML 良构」。坏产物回 `invalid`，不碰原文件——半截 docx
 *    比没有 docx 难查得多。
 * 3. **签名包禁止覆盖**（策略 A）：原文件带 OOXML 数字签名时一个字节都不写，回
 *    `signed`，界面引导另存副本；副本由 `saveDocxCopy` 写，并**摘掉签名部件**，
 *    明确告诉用户副本未签名、原签名不适用于副本。
 * 4. **六类保真闸门**：要写的那份如果让页眉页脚 / 脚注 / 公式 / 文本框 / 内容控件 /
 *    分节**整类消失**，回 `fidelity`（附丢失清单），用户明确确认后才带
 *    `allowFidelityLoss` 再写一次。选择性保存实测不丢；整份重排可能丢（见
 *    `fidelity-roundtrip.test.ts`）。
 * 5. **原子写**：临时文件 + rename（`atomic-write.ts`）。
 * 6. **同路径串行**：自动保存与 Ctrl+S 可能同时在途，两条 rename 交叉会让后写的输掉。
 *    按 realpath 排一条队列（`path-lock.ts`，导出同一条），后来的等前一个写完再判 hash。
 * 7. **写盘前改作者**（issue #275）：engine 的序列化器会把上游工具名写进 core/app.xml，
 *    这里在落盘前换成用户本人（`metadata.ts`）；原文档的 creator 是别人时保持原值。
 *
 * 备份：每次覆盖前把**磁盘上的上一版**原样复制进应用数据目录（`docx-backups/`），
 * 每个文件一个子目录、保留最近 keepBackups 份。它不进工作区——工作区是用户的，
 * 多出来的备份文件会出现在文件面板与 git 状态里。
 */
import { mkdir, readFile, readdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { DOCX_MAX_BYTES, type DocxSaveCopyResult, type DocxSaveResult } from "../../shared/docx.ts";
import { writeBytesAtomic } from "../atomic-write.ts";
import { sha256Hex } from "./read.ts";
import { stampDocxAuthor, systemUserName } from "./metadata.ts";
import {
  detectFidelityLoss,
  inspectDocxPackage,
  signaturePartsOf,
  stripDocxSignatures,
  type DocxIntegrityReason,
} from "./integrity.ts";
import { withDocxPathLock } from "./path-lock.ts";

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
  /** 用户已在「会丢掉这些」的提示上确认：保真丢失不再拦 */
  allowFidelityLoss?: boolean;
  /** 测试注入 */
  now?: () => number;
}

export interface DocxSaveCopyOptions {
  /** 原文档路径：副本写在同一个目录（该目录已经过白名单，副本不再另开路径面） */
  path: string;
  data: Uint8Array;
  /** 测试注入 */
  now?: () => number;
}

const DEFAULT_KEEP_BACKUPS = 5;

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
  // 备份也走原子写：写到一半时进程被杀，不该留下一份半截的「上一版」
  await writeBytesAtomic(target, bytes);
  const files = (await readdir(dir)).sort();
  const excess = files.length - keep;
  for (const old of excess > 0 ? files.slice(0, excess) : []) {
    await unlink(join(dir, old)).catch(() => undefined);
  }
  return target;
}

/**
 * 导出 / 外部流程在覆盖目标**之前**留一份上一版（与保存同一套保留策略）。
 * 目标不存在 / 读不了 → null（没有上一版可备份，不是错误）。
 */
export async function backupExistingDocx(
  path: string,
  backupDir: string,
  options: { keepBackups?: number; now?: () => number } = {},
): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    return null;
  }
  return writeBackup(path, bytes, backupDir, options.keepBackups ?? DEFAULT_KEEP_BACKUPS, options.now ?? Date.now);
}

const invalid = (reason: DocxIntegrityReason, detail: string | null): DocxSaveResult => ({
  kind: "invalid",
  reason,
  detail,
});

/**
 * 把 `data` 写回 `path`，前提是磁盘现状仍是 `expectedHash`。
 * 冲突、签名、保真丢失、坏产物都是**值**不是异常（changing hands 的正常情形）；
 * 真正的 IO 故障才抛。
 */
export async function saveDocxFile(options: DocxSaveOptions): Promise<DocxSaveResult> {
  const { path, expectedHash, data } = options;
  const keep = options.keepBackups ?? DEFAULT_KEEP_BACKUPS;
  const now = options.now ?? Date.now;
  if (data.byteLength > DOCX_MAX_BYTES) {
    throw new Error(`Refusing to write a ${data.byteLength}-byte docx (limit ${DOCX_MAX_BYTES})`);
  }

  return withDocxPathLock(path, async (): Promise<DocxSaveResult> => {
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

    // 签名包：只判条目名（不解压），一个字节都不写。原文件与签名保持原样。
    // 放在产物校验之前：签名包根本不该被写，没必要为它解压一份新产物
    const signatureParts = signaturePartsOf(current);
    if (signatureParts.length > 0) return { kind: "signed", signatureParts };

    // 落盘前验产物：坏 zip / 缺正文 / XML 错配都不覆盖原文件（冲突已判过，
    // 这里的失败是引擎自己的问题）
    const incoming = inspectDocxPackage(data);
    if (!incoming.ok) return invalid(incoming.reason, incoming.detail);

    // 保真闸门：整类消失先拦；磁盘上的上一版本身是个坏包时无从比较，放行
    const previous = inspectDocxPackage(current);
    const losses = previous.ok ? detectFidelityLoss(previous.facts, incoming.facts) : [];
    if (losses.length > 0 && options.allowFidelityLoss !== true) return { kind: "fidelity", losses };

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
      fidelityLosses: losses,
    };
  });
}

/** 副本名：`论文.docx` → `论文 (copy).docx` / `论文 (copy 2).docx`（最多试 99 个） */
async function uniqueCopyPath(path: string): Promise<string | null> {
  const dir = dirname(path);
  const base = basename(path, extname(path));
  for (let index = 1; index <= 99; index += 1) {
    const candidate = join(dir, `${base} (copy${index === 1 ? "" : ` ${String(index)}`}).docx`);
    const exists = await stat(candidate).then(() => true).catch(() => false);
    if (!exists) return candidate;
  }
  return null;
}

/**
 * 另存副本（签名包的唯一出口）。与原文件同目录、自动挑不撞名的名字；写之前先摘掉
 * 签名部件——副本是改过正文的另一份文件，留着签名只会让 Word 报「签名无效」。
 * 副本**不覆盖**任何已有文件：99 个候选名都占着就回 `no-copy-name`。
 */
export async function saveDocxCopy(options: DocxSaveCopyOptions): Promise<DocxSaveCopyResult> {
  if (options.data.byteLength > DOCX_MAX_BYTES) {
    throw new Error(`Refusing to write a ${options.data.byteLength}-byte docx (limit ${DOCX_MAX_BYTES})`);
  }
  const inspection = inspectDocxPackage(options.data);
  if (!inspection.ok) return { kind: "invalid", reason: inspection.reason, detail: inspection.detail };

  const { data, removed, unsigned } = stripDocxSignatures(options.data);
  // 摘签名只删条目与两段 XML；摘完仍是同一个包（正文没动）。万一结构异常按原文写，
  // 回执里的 signaturesRemoved 会说实话，界面提示「副本可能仍带签名部件」。
  // 选名与落盘之间夹紧锁：同名副本刚被别人建出来就换下一个名字，绝不覆盖已有文件。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const copyPath = await uniqueCopyPath(options.path);
    if (copyPath === null) return { kind: "failed", reason: "no-copy-name" };
    const result = await withDocxPathLock(copyPath, async (): Promise<DocxSaveCopyResult> => {
      const taken = await stat(copyPath).then(() => true).catch(() => false);
      if (taken) return { kind: "failed", reason: "name-taken" };
      await writeBytesAtomic(copyPath, data);
      const written = await stat(copyPath);
      return {
        kind: "saved",
        path: copyPath,
        size: written.size,
        modifiedAt: written.mtimeMs,
        hash: sha256Hex(data),
        unsigned,
        signaturesRemoved: removed,
      };
    });
    if (result.kind === "saved") return result;
  }
  return { kind: "failed", reason: "name-taken" };
}
