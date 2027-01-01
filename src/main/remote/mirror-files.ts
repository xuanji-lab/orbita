/**
 * 副本的产出文件（布局见 shared/cloud-mirror.ts 的 files/）：本机这一侧算「这条会话产出了哪些文件」，与互联电脑上的 index 对账，
 * 变了的才传。
 *
 * 「产出」与状态卡同一个口径：状态摘要的 digestOutputs（演示文稿、文档、导出的 Word / PDF / PPTX、点了名的网页与音视频、
 * 写过的图片），加上它的子会话的（by = 子会话标题）；看板不是文件，不算。路径只信落在这条会话能读的根里的
 * （文件面板同一道白名单 resolveFileRoots，realpath 之后判前缀），且是普通文件；别的不传。
 *
 * 「变了」= 大小或修改时刻和互联电脑上记的不同；一样就沿用记着的 sha256，不重读。内容相同的（sha256 一样）不重传。
 * 读不出来不等于不在：index 只因确知不在了才少一项（localOutputs 的 missing、syncSessionFiles）。
 */
import { createHash } from "node:crypto";
import { lstat, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isNotFound, openRegularFile, streamRegularFile } from "../fs-errors.ts";
import { MIRROR_FILE_MAX_BYTES, MIRROR_FILES_MAX, parseMirrorFilesIndex, type MirrorFileEntry, type MirrorFilesIndex } from "../../shared/cloud-mirror.ts";
import { remoteOutputKindOf, REMOTE_OUTPUT_CHUNK_BYTES, type RemoteOutputKind } from "../../shared/remote-outputs.ts";
import { digestOutputs, type StatusDigestState, type StatusOutputKind } from "../../shared/status-digest.ts";
import type { SessionMeta } from "../../shared/session.ts";
import type { OutputDigest, StatusDigestStore } from "../session/status-digest.ts";

export interface ReadableOutput {
  id: string;
  name: string;
  kind: RemoteOutputKind;
  size: number;
  mtime: number;
  by: string | null;
  /** realpath 之后的 */
  path: string;
  missing?: undefined;
}

/**
 * 这一轮不在结果里的候选。known = 确知它这一轮不该在 index 里（文件不在了而它所在的根读得到、不在根里、不是普通文件、
 * 排在 MIRROR_FILES_MAX 之后）；unknown = 读不出来，对它一无所知（id 是按路径猜的，可能对不上 index 里的那一项）
 */
export interface MissingOutput {
  id: string;
  missing: "known" | "unknown";
}

/**
 * 这条会话（by = 子会话标题；null = 这条会话自己）的日志一条完整的记录都没有（outputDigests 的 "blank"）：
 * 说明不了它记在 index 里的产出没了——那几项原样留着、次序不变；index 里没有它名下的，就什么都不多做
 */
export interface BlankLogOutput {
  id: typeof BLANK_LOG_ID;
  missing: "blank";
  by: string | null;
}

export const BLANK_LOG_ID = "blank-log";

export type LocalOutput = ReadableOutput | MissingOutput | BlankLogOutput;

export interface LocalOutputsDeps {
  /** StatusDigestStore.outputDigests 的回答 */
  digests: (ids: readonly string[]) => Promise<Record<string, OutputDigest>>;
  /** 这条会话的直接子会话 */
  children: (id: string) => Promise<readonly SessionMeta[]>;
  /** 这条会话能读的根（文件面板的白名单） */
  roots: (meta: SessionMeta) => Promise<readonly string[]>;
  /** true = 本机有 meta 读不出来的会话，看不出它是谁的子会话：子会话的产出不全知道。不给 = 没有 */
  unknownChildren?: () => Promise<boolean>;
}

/** 上传产出用的那一套：摘要取三态的 outputDigests（读不出日志 = unknown），不取给状态卡的 digests */
export function localOutputsDeps(
  store: StatusDigestStore,
  children: LocalOutputsDeps["children"],
  roots: LocalOutputsDeps["roots"],
  unknownChildren?: LocalOutputsDeps["unknownChildren"],
): LocalOutputsDeps {
  return { digests: (ids) => store.outputDigests(ids), children, roots, ...(unknownChildren === undefined ? {} : { unknownChildren }) };
}

/**
 * 上传副本那一侧问的：这条会话的日志读得出、却一条完整的记录都没有（outputDigests 的 blank）。
 * rewritten = 上传那一侧看出日志不是接着原来的写的（比锚点对不上）：摘要先丢掉从头算，不当它是追加
 */
export function blankLogOf(store: StatusDigestStore): (id: string, rewritten: boolean) => Promise<boolean> {
  return async (id, rewritten) => {
    if (rewritten) store.invalidate(id);
    return (await store.outputDigests([id]))[id] === "blank";
  };
}

/** 这条会话（或它的子会话）此刻读不出日志：哪一项都不知道，index 原样留着 */
export const DIGEST_UNKNOWN: MissingOutput = { id: "digest-unknown", missing: "unknown" };

/**
 * 可能还有读不出 meta 的子会话：index 里记在子会话名下（by 不是 null）、又对不上的那些一项都不少；这条会话自己的（by 为 null）照常对账，
 * 读得到的照常传
 */
export const CHILDREN_UNKNOWN: MissingOutput = { id: "children-unknown", missing: "unknown" };

export function outputIdOf(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

function kindOf(kind: Exclude<StatusOutputKind, "board">, name: string): RemoteOutputKind {
  if (kind === "file") return remoteOutputKindOf(name);
  return kind;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * 文件自己确实不在（ENOENT）时它原先的 realpath：从还在的最近一级上级目录的 realpath 拼回去。
 * 途中哪一级读不出来、或是一条断了的软链（盘没挂上、同步盘改了名）→ null，不知道
 */
async function realOfMissing(absolute: string): Promise<string | null> {
  const rest: string[] = [];
  let path = absolute;
  for (;;) {
    const present = await lstat(path).then(
      () => true,
      (error: unknown) => (isNotFound(error) ? false : null),
    );
    if (present === null) return null;
    if (present) {
      const real = await realpath(path).catch(() => null);
      return real === null ? null : join(real, ...rest);
    }
    const parent = dirname(path);
    if (parent === path) return null;
    rest.unshift(basename(path));
    path = parent;
  }
}

/**
 * 读得到的（在根里的普通文件）在前后顺序里各占一格，至多 MIRROR_FILES_MAX 格；读不出来的同样占它那一格（unknown），
 * 不让排在后面的挤进来、等它读得到了再把别的挤出去。顺序：这条会话自己的产出（状态卡的顺序），再按子会话的创建先后。
 * 不知道 ≠ 不在：根解析不了，根下面的一律 unknown；只有根读得到、文件自己 ENOENT 才算确知不在了
 */
export async function localOutputs(deps: LocalOutputsDeps, meta: SessionMeta): Promise<LocalOutput[]> {
  const tail: LocalOutput[] = (await deps.unknownChildren?.()) === true ? [CHILDREN_UNKNOWN] : [];
  const kids = await deps.children(meta.id);
  const digests = await deps.digests([meta.id, ...kids.map((kid) => kid.id)]);
  if (digests[meta.id] === "unknown") return [DIGEST_UNKNOWN];
  // 子会话的摘要读不出来：自己的与读得出来的子会话照列（新的、改了的照传），末尾的 DIGEST_UNKNOWN 让 index 里没列到的一项都不少
  if (kids.some((kid) => digests[kid.id] === "unknown")) tail.push(DIGEST_UNKNOWN);
  const candidates: ({ path: string; kind: Exclude<StatusOutputKind, "board">; by: string | null; cwd: string } | BlankLogOutput)[] = [];
  const add = (digest: OutputDigest | undefined, by: string | null, cwd: string): void => {
    if (digest === "blank") candidates.push({ id: BLANK_LOG_ID, missing: "blank", by });
    if (digest === null || digest === undefined || digest === "unknown" || digest === "blank") return;
    for (const output of digestOutputs(digest)) if (output.kind !== "board") candidates.push({ path: output.path, kind: output.kind, by, cwd });
  };
  add(digests[meta.id], null, meta.cwd);
  for (const kid of kids) add(digests[kid.id], kid.title, kid.cwd);
  if (candidates.length === 0) return tail;
  const resolved: string[] = [];
  const unresolved: string[] = [];
  for (const root of await deps.roots(meta)) {
    const real = await realpath(root).catch(() => null);
    if (real === null) unresolved.push(resolve(root));
    else resolved.push(real, resolve(root));
  }
  const underUnresolved = (path: string): boolean => unresolved.some((root) => within(path, root));
  const inResolved = (path: string): boolean => resolved.some((root) => within(path, root));
  const out: LocalOutput[] = [];
  const seen = new Set<string>();
  let slots = 0;
  for (const candidate of candidates) {
    if ("missing" in candidate) {
      out.push(candidate);
      continue;
    }
    const absolute = isAbsolute(candidate.path) ? candidate.path : resolve(candidate.cwd, candidate.path);
    let output: LocalOutput;
    try {
      const real = await realpath(absolute);
      const id = outputIdOf(real);
      const info = inResolved(real) ? await stat(real).catch(() => null) : undefined;
      if (info === undefined) output = { id, missing: unresolved.length === 0 ? "known" : "unknown" };
      else if (info === null) output = { id, missing: "unknown" };
      else if (!info.isFile()) output = { id, missing: "known" };
      else {
        const name = basename(real);
        output = { id, name, kind: kindOf(candidate.kind, name), size: info.size, mtime: Math.floor(info.mtimeMs), by: candidate.by, path: real };
      }
    } catch (error) {
      const was = isNotFound(error) ? await realOfMissing(absolute) : null;
      const known = was !== null && !underUnresolved(absolute) && !underUnresolved(was) && (inResolved(was) || unresolved.length === 0);
      output = { id: outputIdOf(was ?? absolute), missing: known ? "known" : "unknown" };
    }
    if (seen.has(output.id)) continue;
    seen.add(output.id);
    if (output.missing !== "known") {
      if (slots >= MIRROR_FILES_MAX) output = { id: output.id, missing: "known" };
      else slots += 1;
    }
    out.push(output);
  }
  return [...out, ...tail];
}

export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of await streamRegularFile(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** 互联电脑上那份 index 里能沿用的：同 id、同大小、同修改时刻 */
function unchanged(local: ReadableOutput, cloud: MirrorFilesIndex | undefined): MirrorFileEntry | undefined {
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
  /** 新的产出里因为 index 满了（留着的占满 MIRROR_FILES_MAX）这一轮没进 index、没传的个数 */
  leftOut: number;
  /** 只因 CHILDREN_UNKNOWN 才留着的项数：没有它，这几项这一轮就从 index 里去掉了 */
  heldBack?: number;
  /** 这一轮读不出来（不知道在不在、算不出 sha256、传到一半变了 / 打不开）而沿用旧项或没进 index 的份数：调用方到点再对一次账 */
  skipped?: number;
}

/**
 * 一条副本的产出对一次账。call 抛出的错原样往外抛（连不上、助手拒了由调用方按关联级处理）。
 * 助手按新 index 删掉它没提到的内容，所以 index 里少一项只能是因为确知它不该在了（missing = known、或不再是产出）：
 * 读不出来、算不出 sha256、传到一半变了的，沿用互联电脑上记着的那一项（没记过的这一轮不写，下一轮再试）；
 * 有读不出来、又对不上 index 里哪一项的，index 里没被确知去掉的一项都不少。
 * 一共至多 MIRROR_FILES_MAX 项：index 里已有、这一轮留着的（含读不出来留着的）先占位，新的产出按顺序填剩下的位置，
 * 填不下的这一轮不传、不进 index（leftOut），等位置空出来；已有项的更新与确知不在了的照常换。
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
  const placed = new Set<string>();
  const cloudIds = new Set((cloud?.files ?? []).map((entry) => entry.id));
  const known = new Set(local.flatMap((file) => (file.missing === "known" ? [file.id] : [])));
  const childrenUnsure = local.some((file) => file.id === CHILDREN_UNKNOWN.id);
  const unsure = local.some((file) => file.missing === "unknown" && file.id !== CHILDREN_UNKNOWN.id && !cloudIds.has(file.id));
  const listed = new Set(local.flatMap((file) => (file.missing === "known" || file.id === CHILDREN_UNKNOWN.id ? [] : [file.id])));
  const blank = new Set(local.flatMap((file) => (file.missing === "blank" ? [file.by] : [])));
  const staying = (cloud?.files ?? []).filter((entry) => !known.has(entry.id) && (listed.has(entry.id) || unsure || (childrenUnsure && entry.by !== null) || blank.has(entry.by))).length;
  let room = MIRROR_FILES_MAX - staying;
  let leftOut = 0;
  let skipped = 0;
  const keepPrevious = (id: string): boolean => {
    skipped += 1;
    const previous = cloud?.files.find((entry) => entry.id === id);
    if (previous === undefined || placed.has(id)) return false;
    entries.push(previous);
    placed.add(id);
    return true;
  };
  const present = new Set((cloud?.files ?? []).flatMap((entry) => (entry.sha256 === null ? [] : [entry.sha256])));
  let uploaded = 0;
  for (const file of local) {
    if (file.missing === "blank") {
      let held = false;
      for (const entry of cloud?.files ?? []) {
        if (entry.by !== file.by || placed.has(entry.id) || known.has(entry.id) || listed.has(entry.id)) continue;
        entries.push(entry);
        placed.add(entry.id);
        held = true;
      }
      if (held) skipped += 1;
      continue;
    }
    if (file.missing !== undefined) {
      if (file.missing === "unknown" && file.id !== CHILDREN_UNKNOWN.id) keepPrevious(file.id);
      continue;
    }
    if (!cloudIds.has(file.id)) {
      if (room <= 0) {
        leftOut += 1;
        continue;
      }
      room -= 1;
    }
    if (file.size > MIRROR_FILE_MAX_BYTES) {
      entries.push({ id: file.id, name: file.name, kind: file.kind, size: file.size, mtime: file.mtime, sha256: null, by: file.by });
      placed.add(file.id);
      continue;
    }
    let digest = unchanged(file, cloud)?.sha256 ?? null;
    if (digest === null) {
      digest = await sha256OfFile(file.path).catch(() => null);
      if (digest === null) {
        keepPrevious(file.id);
        continue;
      }
    }
    if (!present.has(digest)) {
      if (uploaded + file.size > input.budget && uploaded > 0) return { index: null, uploaded, leftOut };
      const sent = await uploadFile(input.sessionId, file, digest, call);
      if (!sent) {
        keepPrevious(file.id);
        continue;
      }
      uploaded += file.size;
      present.add(digest);
    }
    entries.push({ id: file.id, name: file.name, kind: file.kind, size: file.size, mtime: file.mtime, sha256: digest, by: file.by });
    placed.add(file.id);
  }
  let heldBack = 0;
  for (const entry of cloud?.files ?? []) {
    if (placed.has(entry.id) || known.has(entry.id)) continue;
    if (unsure) entries.push(entry);
    else if (childrenUnsure && entry.by !== null) {
      entries.push(entry);
      heldBack += 1;
    }
  }
  const held = { ...(heldBack > 0 ? { heldBack } : {}), ...(skipped > 0 ? { skipped } : {}) };
  if (cloud !== undefined && sameEntries(cloud.files, entries)) return { index: cloud, uploaded, leftOut, ...held };
  if (cloud === undefined && entries.length === 0) return { index: { v: 1, files: [] }, uploaded, leftOut, ...held };
  const data = await call("mirror-files-set", { sessionId: input.sessionId, files: entries });
  const index = parseMirrorFilesIndex({ v: 1, files: typeof data === "object" && data !== null ? Reflect.get(data, "files") : [] });
  return { index: index ?? { v: 1, files: entries }, uploaded, leftOut, ...held };
}

function sameEntries(a: readonly MirrorFileEntry[], b: readonly MirrorFileEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => JSON.stringify(entry) === JSON.stringify(b[index]));
}

/** false = 本机这一份读的途中变了 / 不在了：这一轮跳过 */
async function uploadFile(sessionId: string, file: ReadableOutput, digest: string, call: FilesSyncCall): Promise<boolean> {
  let handle: FileHandle;
  try {
    const opened = await openRegularFile(file.path);
    handle = opened.handle;
    if (opened.size !== file.size) {
      await handle.close();
      return false;
    }
  } catch {
    return false;
  }
  try {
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
