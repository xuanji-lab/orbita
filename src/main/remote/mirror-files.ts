/**
 * 副本的产出文件（布局见 shared/cloud-mirror.ts 的 files/）：本机这一侧算「这条会话产出了哪些文件」，与互联电脑上的 index 对账，
 * 变了的才传。
 *
 * 「产出」与状态卡同一个口径：状态摘要的 digestOutputs（演示文稿、文档、导出的 Word / PDF / PPTX、点了名的网页与音视频、
 * 写过的图片），加上它的子会话的（by = 子会话标题）；看板不是文件，不算。路径只信落在这条会话能读的根里的
 * （文件面板同一道白名单 resolveFileRoots，realpath 之后判前缀），且是普通文件；别的一律当它不在。
 *
 * 「变了」= 大小或修改时刻和互联电脑上记的不同；一样就沿用记着的 sha256，不重读。内容相同的（sha256 一样）不重传。
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { MIRROR_FILE_MAX_BYTES, MIRROR_FILES_MAX, parseMirrorFilesIndex, type MirrorFileEntry, type MirrorFilesIndex } from "../../shared/cloud-mirror.ts";
import { remoteOutputKindOf, REMOTE_OUTPUT_CHUNK_BYTES, type RemoteOutputKind } from "../../shared/remote-outputs.ts";
import { digestOutputs, type StatusDigestState, type StatusOutputKind } from "../../shared/status-digest.ts";
import type { SessionMeta } from "../../shared/session.ts";

export interface LocalOutput {
  id: string;
  name: string;
  kind: RemoteOutputKind;
  size: number;
  mtime: number;
  by: string | null;
  /** realpath 之后的 */
  path: string;
}

export interface LocalOutputsDeps {
  digests: (ids: readonly string[]) => Promise<Record<string, StatusDigestState | null>>;
  /** 这条会话的直接子会话 */
  children: (id: string) => Promise<readonly SessionMeta[]>;
  /** 这条会话能读的根（文件面板的白名单） */
  roots: (meta: SessionMeta) => Promise<readonly string[]>;
}

export function outputIdOf(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

function kindOf(kind: StatusOutputKind, name: string): RemoteOutputKind | null {
  if (kind === "board") return null;
  if (kind === "file") return remoteOutputKindOf(name);
  return kind;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** 读不到的、不在根里的、不是普通文件的都不在结果里 */
export async function localOutputs(deps: LocalOutputsDeps, meta: SessionMeta): Promise<LocalOutput[]> {
  const kids = await deps.children(meta.id);
  const digests = await deps.digests([meta.id, ...kids.map((kid) => kid.id)]);
  const candidates: { path: string; kind: StatusOutputKind; by: string | null; cwd: string }[] = [];
  const own = digests[meta.id];
  if (own !== null && own !== undefined) for (const output of digestOutputs(own)) candidates.push({ path: output.path, kind: output.kind, by: null, cwd: meta.cwd });
  for (const kid of kids) {
    const digest = digests[kid.id];
    if (digest === null || digest === undefined) continue;
    for (const output of digestOutputs(digest)) candidates.push({ path: output.path, kind: output.kind, by: kid.title, cwd: kid.cwd });
  }
  if (candidates.length === 0) return [];
  const roots: string[] = [];
  for (const root of await deps.roots(meta)) {
    const real = await realpath(root).catch(() => null);
    if (real !== null) roots.push(real);
  }
  const out: LocalOutput[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (out.length >= MIRROR_FILES_MAX) break;
    const absolute = isAbsolute(candidate.path) ? candidate.path : resolve(candidate.cwd, candidate.path);
    const real = await realpath(absolute).catch(() => null);
    if (real === null || seen.has(real) || !roots.some((root) => within(real, root))) continue;
    const info = await stat(real).catch(() => null);
    if (info === null || !info.isFile()) continue;
    const name = basename(real);
    const kind = kindOf(candidate.kind, name);
    if (kind === null) continue;
    seen.add(real);
    out.push({ id: outputIdOf(real), name, kind, size: info.size, mtime: Math.floor(info.mtimeMs), by: candidate.by, path: real });
  }
  return out;
}

export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** 互联电脑上那份 index 里能沿用的：同 id、同大小、同修改时刻 */
function unchanged(local: LocalOutput, cloud: MirrorFilesIndex | undefined): MirrorFileEntry | undefined {
  return cloud?.files.find((entry) => entry.id === local.id && entry.size === local.size && entry.mtime === local.mtime && entry.sha256 !== null);
}

export interface FilesSyncCall {
  (cmd: "mirror-file-put", args: Record<string, unknown>, body: string): Promise<unknown>;
  (cmd: "mirror-files-set", args: Record<string, unknown>): Promise<unknown>;
}

export interface FilesSyncResult {
  index: MirrorFilesIndex | null;
  /** 这一轮上传了多少字节的内容（调用方据此控制一轮的总量） */
  uploaded: number;
}

/**
 * 一条副本的产出对一次账。call 抛出的错原样往外抛（连不上、助手拒了由调用方按关联级处理）；
 * 本机这边读文件出错的那一份这一轮跳过（index 里也不写它，下一轮再试）。
 * budget = 这一轮还能传多少字节；超了的文件这一轮不传、index 不提交——返回 index 为 null，调用方下一轮再来
 */
export async function syncSessionFiles(input: {
  sessionId: string;
  local: readonly LocalOutput[];
  cloud: MirrorFilesIndex | undefined;
  call: FilesSyncCall;
  budget: number;
}): Promise<FilesSyncResult> {
  const { local, cloud, call } = input;
  const entries: MirrorFileEntry[] = [];
  const present = new Set((cloud?.files ?? []).flatMap((entry) => (entry.sha256 === null ? [] : [entry.sha256])));
  let uploaded = 0;
  for (const file of local) {
    if (file.size > MIRROR_FILE_MAX_BYTES) {
      entries.push({ id: file.id, name: file.name, kind: file.kind, size: file.size, mtime: file.mtime, sha256: null, by: file.by });
      continue;
    }
    let digest = unchanged(file, cloud)?.sha256 ?? null;
    if (digest === null) {
      digest = await sha256OfFile(file.path).catch(() => null);
      if (digest === null) continue;
    }
    if (!present.has(digest)) {
      if (uploaded + file.size > input.budget && uploaded > 0) return { index: null, uploaded };
      const sent = await uploadFile(input.sessionId, file, digest, call);
      if (!sent) continue;
      uploaded += file.size;
      present.add(digest);
    }
    entries.push({ id: file.id, name: file.name, kind: file.kind, size: file.size, mtime: file.mtime, sha256: digest, by: file.by });
  }
  if (cloud !== undefined && sameEntries(cloud.files, entries)) return { index: cloud, uploaded };
  if (cloud === undefined && entries.length === 0) return { index: { v: 1, files: [] }, uploaded };
  const data = await call("mirror-files-set", { sessionId: input.sessionId, files: entries });
  const index = parseMirrorFilesIndex({ v: 1, files: typeof data === "object" && data !== null ? Reflect.get(data, "files") : [] });
  return { index: index ?? { v: 1, files: entries }, uploaded };
}

function sameEntries(a: readonly MirrorFileEntry[], b: readonly MirrorFileEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => JSON.stringify(entry) === JSON.stringify(b[index]));
}

/** false = 本机这一份读的途中变了 / 不在了：这一轮跳过 */
async function uploadFile(sessionId: string, file: LocalOutput, digest: string, call: FilesSyncCall): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(file.path, "r");
  } catch {
    return false;
  }
  try {
    const info = await handle.stat();
    if (info.size !== file.size) return false;
    let offset = 0;
    // 助手说暂存的进度与我们的对不上时从它说的地方接着传；来回几次还不收敛就这一轮放弃
    let rounds = Math.ceil(file.size / REMOTE_OUTPUT_CHUNK_BYTES) * 2 + 2;
    do {
      rounds -= 1;
      if (rounds < 0) return false;
      const length = Math.min(REMOTE_OUTPUT_CHUNK_BYTES, file.size - offset);
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
        if (bytesRead === 0) return false;
        filled += bytesRead;
      }
      const data = await call(
        "mirror-file-put",
        { sessionId, sha256: digest, size: file.size, offset, chunkSha256: createHash("sha256").update(buffer).digest("hex") },
        buffer.toString("base64"),
      );
      const done = typeof data === "object" && data !== null && Reflect.get(data, "done") === true;
      const part = typeof data === "object" && data !== null ? Reflect.get(data, "partBytes") : null;
      if (done) return true;
      offset = typeof part === "number" && Number.isSafeInteger(part) && part >= 0 && part <= file.size ? part : offset + length;
    } while (offset < file.size);
    return false;
  } finally {
    await handle.close();
  }
}
