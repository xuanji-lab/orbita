/**
 * 把互联电脑上的一份文件取到这台电脑：预览缓存（只读副本，面板拿它走本地同一套预览）与下载（存到保存框选的位置）。
 *
 * 两种来历，同一个取法：共享工作区树上的（tree-read，核大小与 inode / 纳秒时刻拼的签名），一条会话写过的（files / file-read，
 * 副本的另核整份 sha256）。分块取进同目录的临时文件，每块都核对文件没变，取完才改名；取消、失败、途中变了都删掉临时文件，
 * 选的位置上原来有什么还是什么。从不改互联电脑上的文件。
 *
 * 预览缓存在 <userData>/remote-file-cache/：每份一个子目录（来历的哈希），文件与目录都是只读的——预览通道读得到，
 * 编辑器、表格写回这类写通道写不进去。启动时整个清掉；总量超过上限时丢最久没看的。
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, rename, rm, stat, utimes, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  REMOTE_FILE_CHUNK_BYTES,
  REMOTE_FILE_DOWNLOAD_MAX_BYTES,
  REMOTE_FILE_PREVIEW_MAX_BYTES,
  type RemoteFileDownloadProgress,
  type RemoteFileDownloadResult,
  type RemoteFileFacts,
  type RemoteFileFailure,
  type RemoteFilePreviewResult,
  type RemoteFileSource,
  type RemoteTreePlace,
} from "../../shared/remote-files.ts";
import type { RemoteOutputsSource } from "./outputs.ts";
import { OutputReadError } from "./outputs.ts";
import { cloudSkew } from "./mirror-read.ts";
import { FileReadError, type RemoteTreeSource } from "./tree.ts";

/** 一份文件此刻的样子：modifiedAt 已换到本机钟；sig 变了 = 文件变了 */
export interface RemoteFileState {
  name: string;
  size: number;
  modifiedAt: number;
  sig: string;
}

/** 一份文件的读法：先问它此刻的样子，再按块取；块的 sig 与开头那次不同 = 途中变了。失败抛 FileReadError */
export interface RemoteFileReader {
  facts(): Promise<RemoteFileState>;
  read(offset: number, length: number): Promise<{ data: Buffer; sig: string }>;
  /** 取完的整份要对上的 sha256（副本的产出才有） */
  sha256: () => string | null;
}

function lastSegment(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name === "" ? "file" : name;
}

export function treeReader(source: RemoteTreeSource, place: RemoteTreePlace, now: () => number = Date.now): RemoteFileReader {
  return {
    facts: async () => {
      const chunk = await source.read(place, 0, 0);
      const skew = chunk.now === null ? 0 : cloudSkew(chunk.now, now());
      return { name: lastSegment(place.path), size: chunk.size, modifiedAt: Math.max(0, chunk.mtime - skew), sig: chunk.sig };
    },
    read: async (offset, length) => {
      const chunk = await source.read(place, offset, length);
      return { data: chunk.data, sig: chunk.sig };
    },
    sha256: () => null,
  };
}

function outputFailure(error: unknown): FileReadError {
  if (error instanceof OutputReadError) return new FileReadError(error.failure, error.message);
  return new FileReadError("unreadable", error instanceof Error ? error.message : String(error));
}

export function outputReader(source: RemoteOutputsSource, file: Extract<RemoteFileSource, { kind: "output" }>): RemoteFileReader {
  let digest: string | null = null;
  return {
    facts: async () => {
      const listed = await source.list(file.ref);
      if (!listed.ok) throw new FileReadError(listed.failure === "offline" ? "offline" : listed.failure === "missing" ? "missing" : "unreadable", listed.detail);
      const output = listed.outputs.find((candidate) => candidate.id === file.outputId);
      if (output === undefined) throw new FileReadError("missing", "this output is no longer listed");
      if (!output.downloadable) throw new FileReadError("too-large", `${String(output.size)} bytes`);
      return { name: output.name, size: output.size, modifiedAt: output.changedAt, sig: `${String(output.size)}:${String(output.changedAt)}` };
    },
    read: async (offset, length) => {
      try {
        const chunk = await source.read(file.ref, file.outputId, offset, length);
        digest ??= chunk.sha256;
        return { data: chunk.data, sig: `${String(chunk.size)}:${String(chunk.mtime)}:${chunk.sha256 ?? ""}` };
      } catch (error) {
        throw outputFailure(error);
      }
    },
    sha256: () => digest,
  };
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = (): void => reject(new FileReadError("unreadable", "aborted"));
    if (signal.aborted) fail();
    signal.addEventListener("abort", fail, { once: true });
  });
}

/**
 * 分块取整份进 temp（已建好的空文件），每块核对 sig 与第一块一致、长度正好是 size。取完核 sha256（有的话）。
 * 失败抛 FileReadError；取消时在飞的那一块不等它回来
 */
export async function fetchInto(
  handle: FileHandle,
  reader: RemoteFileReader,
  expected: RemoteFileState,
  options: { signal: AbortSignal; chunkBytes?: number; onProgress?: (received: number) => void },
): Promise<number> {
  const chunkBytes = Math.max(1, Math.min(options.chunkBytes ?? REMOTE_FILE_CHUNK_BYTES, REMOTE_FILE_CHUNK_BYTES));
  const hash = createHash("sha256");
  const stop = aborted(options.signal);
  stop.catch(() => undefined);
  let received = 0;
  let firstSig: string | null = null;
  options.onProgress?.(0);
  // 最后一块多要 1 个字节：多回来了 = 变长了；回得比要的少 = 到头了，不再多问一次
  for (;;) {
    const remaining = expected.size - received;
    const length = Math.min(chunkBytes, remaining + 1);
    const chunk = await Promise.race([reader.read(received, length), stop]);
    firstSig ??= chunk.sig;
    if (chunk.sig !== firstSig) throw new FileReadError("changed", "the file changed on the linked computer while it was being read");
    if (chunk.data.length > remaining) throw new FileReadError("changed", "the file got longer while it was being read");
    if (chunk.data.length === 0) {
      if (remaining > 0) throw new FileReadError("changed", "the file got shorter while it was being read");
      break;
    }
    await handle.write(chunk.data, 0, chunk.data.length, received);
    hash.update(chunk.data);
    received += chunk.data.length;
    options.onProgress?.(received);
    if (received === expected.size && chunk.data.length < length) break;
  }
  const digest = reader.sha256();
  if (digest !== null && hash.digest("hex") !== digest) throw new FileReadError("changed", "content does not match its sha256");
  return received;
}

interface CacheEntry {
  local: string;
  size: number;
  modifiedAt: number;
  sig: string;
  usedAt: number;
}

export interface PreviewCacheOptions {
  dir: string;
  /** 缓存总量上限（字节）；超过时丢最久没看的 */
  maxTotalBytes?: number;
  now?: () => number;
}

/** 缓存总量的默认上限 */
export const PREVIEW_CACHE_MAX_BYTES = 256 * 1024 * 1024;

export function previewKey(file: RemoteFileSource): string {
  const parts =
    file.kind === "tree"
      ? ["tree", file.host, file.dir, file.root, file.path]
      : ["output", file.ref.host, file.ref.dir, file.ref.sessionId, file.ref.mirror?.linkId ?? "", file.outputId];
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32);
}

/** 只读的副本里的文件名：不带路径分隔符与控制字符，保留后缀（预览按后缀分派） */
export function cacheFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim();
  const safe = cleaned === "" || cleaned === "." || cleaned === ".." ? "file" : cleaned;
  const chars = Array.from(safe);
  if (chars.length <= 120) return safe;
  const dot = safe.lastIndexOf(".");
  const ext = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : "";
  return Array.from(safe.slice(0, safe.length - ext.length)).slice(0, 120 - ext.length).join("") + ext;
}

async function writable(path: string): Promise<void> {
  await chmod(path, 0o700).catch(() => undefined);
}

/** 整个缓存目录连同只读的文件删掉（只读目录里的东西要先把目录改回可写才删得动） */
export async function removeTree(path: string): Promise<void> {
  let entries: string[] = [];
  try {
    await writable(path);
    entries = await readdir(path);
  } catch {
    await rm(path, { force: true }).catch(() => undefined);
    return;
  }
  for (const name of entries) {
    const child = join(path, name);
    const info = await lstat(child).catch(() => null);
    if (info?.isDirectory() === true) await removeTree(child);
    else await rm(child, { force: true }).catch(() => undefined);
  }
  await rm(path, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * 预览缓存：`<dir>/view` 是面板白名单里的那个根，平时连同里面的每一层都是只读的——
 * 预览走本地那套读文件的 IPC，那套 IPC 也有写盘的口子，靠磁盘权限把它们都挡在外面；
 * 只有这里自己往里放 / 删的那一下临时打开写权限。临时文件在 `<dir>/stage`，不在白名单里
 */
export class PreviewCache {
  readonly dir: string;
  readonly root: string;
  private readonly stage: string;
  private writers = 0;
  private unlocked: Promise<void> | null = null;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<RemoteFilePreviewResult>>();
  private ready: Promise<void> | null = null;

  constructor(options: PreviewCacheOptions) {
    this.dir = options.dir;
    this.root = join(options.dir, "view");
    this.stage = join(options.dir, "stage");
    this.maxTotalBytes = options.maxTotalBytes ?? PREVIEW_CACHE_MAX_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  /** 上一次运行留下的整个清掉（只在第一次用时做一次） */
  private prepare(): Promise<void> {
    this.ready ??= (async () => {
      await removeTree(this.dir);
      await mkdir(this.stage, { recursive: true, mode: 0o700 });
      await mkdir(this.root, { mode: 0o700 });
      await chmod(this.root, 0o555);
    })();
    return this.ready;
  }

  private async writing<T>(work: () => Promise<T>): Promise<T> {
    this.writers += 1;
    this.unlocked ??= chmod(this.root, 0o700);
    try {
      await this.unlocked;
      return await work();
    } finally {
      this.writers -= 1;
      if (this.writers === 0) {
        this.unlocked = null;
        await chmod(this.root, 0o555).catch(() => undefined);
      }
    }
  }

  /**
   * 预览一份：known 与缓存里那份一样就不问互联电脑；否则先问它此刻的样子，sig 没变也不重取。
   * 同一份同时来两次只取一次
   */
  preview(file: RemoteFileSource, reader: RemoteFileReader, known: RemoteFileFacts | null): Promise<RemoteFilePreviewResult> {
    const key = previewKey(file);
    const running = this.inflight.get(key);
    if (running !== undefined) return running;
    const task = this.previewOnce(key, reader, known).finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  private async previewOnce(key: string, reader: RemoteFileReader, known: RemoteFileFacts | null): Promise<RemoteFilePreviewResult> {
    await this.prepare();
    const cached = this.entries.get(key);
    if (cached !== undefined && known !== null && cached.size === known.size && cached.modifiedAt === known.modifiedAt && (await exists(cached.local))) {
      cached.usedAt = this.now();
      return { ok: true, root: this.root, local: cached.local, size: cached.size, modifiedAt: cached.modifiedAt, fetched: false };
    }
    let facts: RemoteFileState;
    try {
      facts = await reader.facts();
    } catch (error) {
      return failedPreview(error);
    }
    if (cached !== undefined && cached.sig === facts.sig && cached.size === facts.size && (await exists(cached.local))) {
      cached.usedAt = this.now();
      cached.modifiedAt = facts.modifiedAt;
      return { ok: true, root: this.root, local: cached.local, size: cached.size, modifiedAt: facts.modifiedAt, fetched: false };
    }
    if (facts.size > REMOTE_FILE_PREVIEW_MAX_BYTES) return { ok: false, failure: "too-large", detail: `${String(facts.size)} bytes` };
    const folder = join(this.root, key);
    const local = join(folder, cacheFileName(facts.name));
    const temp = join(this.stage, `.${key}.${randomBytes(4).toString("hex")}.part`);
    let handle: FileHandle | null = null;
    try {
      handle = await open(temp, "wx", 0o600);
      await fetchInto(handle, reader, facts, { signal: new AbortController().signal });
      await handle.close();
      handle = null;
      if (cached !== undefined) this.entries.delete(key);
      await this.writing(async () => {
        await removeTree(folder);
        await mkdir(folder, { mode: 0o700 });
        await rename(temp, local);
        const seconds = facts.modifiedAt / 1000;
        await utimes(local, seconds, seconds).catch(() => undefined);
        await chmod(local, 0o444);
        await chmod(folder, 0o555);
      });
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      if (error instanceof FileReadError) return failedPreview(error);
      return { ok: false, failure: "write", detail: error instanceof Error ? error.message : String(error) };
    }
    this.entries.set(key, { local, size: facts.size, modifiedAt: facts.modifiedAt, sig: facts.sig, usedAt: this.now() });
    await this.evict(key);
    return { ok: true, root: this.root, local, size: facts.size, modifiedAt: facts.modifiedAt, fetched: true };
  }

  private async evict(keep: string): Promise<void> {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.size;
    const oldest = [...this.entries.entries()].filter(([key]) => key !== keep).sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [key, entry] of oldest) {
      if (total <= this.maxTotalBytes) break;
      this.entries.delete(key);
      total -= entry.size;
      await this.writing(() => removeTree(dirname(entry.local)));
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function failedPreview(error: unknown): RemoteFilePreviewResult {
  if (error instanceof FileReadError) return { ok: false, failure: error.failure, detail: error.message };
  return { ok: false, failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
}

/** done 多带存到的绝对路径：只留在主进程（「在文件夹中显示」按 downloadId 找它），不回给界面 */
export type TreeDownloadOutcome =
  | Exclude<RemoteFileDownloadResult, { state: "done" }>
  | (Extract<RemoteFileDownloadResult, { state: "done" }> & { path: string });

export interface TreeDownloadDeps {
  reader: RemoteFileReader;
  /** 保存框：回选好的绝对路径；关掉 = null */
  chooseTarget: (fileName: string) => Promise<string | null>;
  onProgress: (progress: RemoteFileDownloadProgress) => void;
  signal: AbortSignal;
  chunkBytes?: number;
}

/** 取一份到这台电脑：先问它此刻的样子（大小上限），再问存哪；写进同目录的临时文件，取完核对没变过才改名 */
export async function downloadFile(deps: TreeDownloadDeps, downloadId: string): Promise<TreeDownloadOutcome> {
  const failed = (failure: RemoteFileFailure, detail: string): TreeDownloadOutcome => ({ downloadId, state: "failed", failure, detail });
  let facts: RemoteFileState;
  try {
    facts = await deps.reader.facts();
  } catch (error) {
    const reason = failedPreview(error);
    return reason.ok ? failed("unreadable", "") : failed(reason.failure, reason.detail);
  }
  if (facts.size > REMOTE_FILE_DOWNLOAD_MAX_BYTES) return failed("too-large", `${String(facts.size)} bytes`);
  if (deps.signal.aborted) return { downloadId, state: "cancelled", dismissed: false };
  const target = await deps.chooseTarget(cacheFileName(facts.name));
  if (target === null) return { downloadId, state: "cancelled", dismissed: true };
  if (deps.signal.aborted) return { downloadId, state: "cancelled", dismissed: false };
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(4).toString("hex")}.orbita-part`);
  let handle: FileHandle | null;
  try {
    handle = await open(temp, "wx", 0o600);
  } catch (error) {
    return failed("write", error instanceof Error ? error.message : String(error));
  }
  try {
    const received = await fetchInto(handle, deps.reader, facts, {
      signal: deps.signal,
      ...(deps.chunkBytes === undefined ? {} : { chunkBytes: deps.chunkBytes }),
      onProgress: (bytes) => deps.onProgress({ downloadId, received: bytes, total: facts.size }),
    });
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, target);
    return { downloadId, state: "done", fileName: basename(target), size: received, path: target };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    if (deps.signal.aborted) return { downloadId, state: "cancelled", dismissed: false };
    if (error instanceof FileReadError) return failed(error.failure, error.message);
    return failed("write", error instanceof Error ? error.message : String(error));
  }
}
