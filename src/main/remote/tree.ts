/**
 * 互联电脑上共享工作区的文件树（shared/remote-files.ts）：列一个文件夹的一批、按块读一份文件。只读：助手那一侧只有
 * tree-list / tree-read 两个读命令，根与路径都由助手按 realpath 再判一次，这里只把回的东西当不可信数据校验。
 *
 * 工作区要在快照里（主机按名字找、工作区按主机 + 目录），root 要是它的主文件夹或某个附加文件夹：
 * 界面传什么都不信，名单之外的根在这里就拦下，不去问互联电脑。
 */
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import {
  REMOTE_FILE_CHUNK_BYTES,
  type RemoteFileFailure,
  type RemoteTreeEntry,
  type RemoteTreeEntryKind,
  type RemoteTreeFailure,
  type RemoteTreeListArgs,
  type RemoteTreeListResult,
  type RemoteTreePlace,
} from "../../shared/remote-files.ts";
import { answersTo, findRemoteHost, sameHostIn, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { cloudSkew } from "./mirror-read.ts";
import { createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";

/** 一块内容；mtime 是互联电脑的钟，只拿来比「变没变」。sig 把设备、inode、大小、纳秒时刻拼在一起 */
export interface FileChunk {
  data: Buffer;
  size: number;
  mtime: number;
  sig: string;
  /** 这一刻互联电脑的钟（epoch ms），换算时刻用；没有为 null */
  now: number | null;
}

export class FileReadError extends Error {
  readonly failure: RemoteFileFailure;
  constructor(failure: RemoteFileFailure, detail: string) {
    super(detail);
    this.name = "FileReadError";
    this.failure = failure;
  }
}

/** 读的一侧：真的走 ssh，fixture 给合成数据，同一个形状 */
export interface RemoteTreeSource {
  list(args: RemoteTreeListArgs): Promise<RemoteTreeListResult>;
  /** length 0 = 只问大小与时刻。失败抛 FileReadError */
  read(place: RemoteTreePlace, offset: number, length: number): Promise<FileChunk>;
}

export interface RemoteTreeDeps {
  exec?: SshExecutor;
  loadConfig: () => Promise<RemoteConfig | null>;
  getSnapshot: () => RemoteSnapshot | null;
  now?: () => number;
}

const KINDS: readonly RemoteTreeEntryKind[] = ["file", "directory", "symlink", "other"];
const MAX_NAME_CHARS = 1024;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 助手回的一项 → RemoteTreeEntry；形状不对、名字拼不成路径的丢掉。skew = 互联电脑钟减本机钟 */
export function parseTreeEntry(raw: unknown, skew: number): RemoteTreeEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const name: unknown = Reflect.get(raw, "name");
  const kind: unknown = Reflect.get(raw, "kind");
  const size: unknown = Reflect.get(raw, "size");
  const mtime: unknown = Reflect.get(raw, "mtime");
  if (typeof name !== "string" || name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\u0000")) return null;
  if (name.length > MAX_NAME_CHARS) return null;
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind) || !isCount(mtime)) return null;
  const typed = kind as RemoteTreeEntryKind;
  if (typed === "file" && !isCount(size)) return null;
  return {
    name,
    kind: typed,
    ...(typed === "file" && isCount(size) ? { size } : {}),
    modifiedAt: Math.max(0, mtime - skew),
    nameOk: Reflect.get(raw, "nameOk") !== false,
    ...(Reflect.get(raw, "link") === true && (typed === "file" || typed === "directory") ? { link: true as const } : {}),
  };
}

export function treeFailureOf(error: unknown): { failure: RemoteTreeFailure; detail: string } {
  if (error instanceof HelperTransportError) return { failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    const detail = error.message;
    if (error.code === "unknown-command") return { failure: "unsupported", detail };
    if (error.code === "not-found" || error.code === "unknown-workspace") return { failure: "missing", detail };
    if (error.code === "permission") return { failure: "denied", detail };
    if (error.code === "forbidden") return { failure: "outside", detail };
    if (error.code === "not-directory") return { failure: "not-directory", detail };
    return { failure: "unreadable", detail };
  }
  return { failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
}

export function fileFailureOf(error: unknown): { failure: RemoteFileFailure; detail: string } {
  if (error instanceof HelperCallError && error.code === "not-file") return { failure: "not-file", detail: error.message };
  return treeFailureOf(error);
}

export function parseTreeList(data: unknown, localNow: number): RemoteTreeListResult {
  if (typeof data !== "object" || data === null) return { ok: false, failure: "unreadable", detail: "tree-list returned no object" };
  const raw: unknown = Reflect.get(data, "entries");
  const offset: unknown = Reflect.get(data, "offset");
  const total: unknown = Reflect.get(data, "total");
  const now: unknown = Reflect.get(data, "now");
  if (!Array.isArray(raw) || !isCount(offset) || !isCount(total)) return { ok: false, failure: "unreadable", detail: "tree-list returned an unexpected shape" };
  const skew = isCount(now) ? cloudSkew(now, localNow) : 0;
  const entries = raw.map((item) => parseTreeEntry(item, skew)).filter((entry): entry is RemoteTreeEntry => entry !== null);
  return { ok: true, entries, offset, total, truncated: Reflect.get(data, "truncated") === true };
}

export function parseFileChunk(data: unknown): FileChunk {
  if (typeof data !== "object" || data === null) throw new FileReadError("unreadable", "tree-read returned no object");
  const encoded: unknown = Reflect.get(data, "data");
  const size: unknown = Reflect.get(data, "size");
  const mtime: unknown = Reflect.get(data, "mtime");
  const sig: unknown = Reflect.get(data, "sig");
  const now: unknown = Reflect.get(data, "now");
  if (typeof encoded !== "string" || !isCount(size) || !isCount(mtime) || typeof sig !== "string" || sig.length > 200) {
    throw new FileReadError("unreadable", "tree-read returned an unexpected shape");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > REMOTE_FILE_CHUNK_BYTES) throw new FileReadError("unreadable", "tree-read returned more than one chunk");
  return { data: bytes, size, mtime, sig, now: isCount(now) ? now : null };
}

type Resolved = { host: RemoteHostConfig } | { failure: RemoteTreeFailure; detail: string };

/** root 是工作区的主文件夹或某个附加文件夹（快照里的原样路径），path 字面上在 root 里 */
export function placeAllowed(
  snapshot: RemoteSnapshot,
  place: RemoteTreePlace,
  host?: RemoteHostConfig,
): { ok: true } | { failure: RemoteTreeFailure; detail: string } {
  const workspace = snapshot.workspaces.find(
    (candidate) => (host === undefined ? sameHostIn(snapshot, candidate.host, place.host) : answersTo(host, candidate.host)) && candidate.dir === place.dir,
  );
  if (workspace === undefined) return { failure: "missing", detail: `${place.dir} is not a registered workspace on ${place.host}` };
  if (workspace.attached === undefined) return { failure: "unsupported", detail: "this helper does not know attached folders or the file tree" };
  const roots = [workspace.dir, ...workspace.attached.map((entry) => entry.dir)];
  if (!roots.includes(place.root)) return { failure: "outside", detail: "root is not one of this workspace's folders" };
  const prefix = place.root.endsWith("/") ? place.root : `${place.root}/`;
  if (place.path !== place.root && !place.path.startsWith(prefix)) return { failure: "outside", detail: "path is not inside its root" };
  if (place.path.split("/").some((part) => part === "..")) return { failure: "outside", detail: "path has .." };
  return { ok: true };
}

export class RemoteTreeService implements RemoteTreeSource {
  private readonly exec: SshExecutor;
  private readonly now: () => number;
  private readonly deps: RemoteTreeDeps;
  /** 每台互联电脑的助手路径：传过一次就记着，读一份文件的每一块不再各探一次 */
  private readonly helpers = new Map<string, Promise<string>>();

  constructor(deps: RemoteTreeDeps) {
    this.deps = deps;
    this.exec = deps.exec ?? createSystemSshExecutor();
    this.now = deps.now ?? (() => Date.now());
  }

  private async resolve(place: RemoteTreePlace): Promise<Resolved> {
    const config = await this.deps.loadConfig();
    const host = findRemoteHost(config, place.host);
    if (config === null || host === undefined) return { failure: "offline", detail: `no host named "${place.host}" in remote.json` };
    const snapshot = this.deps.getSnapshot();
    if (snapshot === null) return { failure: "offline", detail: "no sidebar snapshot yet (never synced)" };
    const allowed = placeAllowed(snapshot, place, host);
    return "failure" in allowed ? allowed : { host };
  }

  private async call(host: RemoteHostConfig, cmd: string, args: Record<string, unknown>): Promise<unknown> {
    const run = async (): Promise<unknown> => {
      let helper = this.helpers.get(host.ssh);
      if (helper === undefined) {
        helper = ensureHelper(this.exec, host.ssh);
        this.helpers.set(host.ssh, helper);
        helper.catch(() => this.helpers.delete(host.ssh));
      }
      return callHelper<unknown>(this.exec, host.ssh, await helper, { cmd, args }, 60_000);
    };
    try {
      return await run();
    } catch (error) {
      // 助手文件被人删了（python3 打不开它就没有 JSON）：重新传一次再试一次
      if (!(error instanceof HelperCallError) || error.code !== "bad-output") throw error;
      this.helpers.delete(host.ssh);
      return run();
    }
  }

  async list(args: RemoteTreeListArgs): Promise<RemoteTreeListResult> {
    const resolved = await this.resolve(args);
    if ("failure" in resolved) return { ok: false, failure: resolved.failure, detail: resolved.detail };
    try {
      const data = await this.call(resolved.host, "tree-list", { dir: args.dir, root: args.root, path: args.path, offset: args.offset, limit: args.limit });
      return parseTreeList(data, this.now());
    } catch (error) {
      return { ok: false, ...treeFailureOf(error) };
    }
  }

  async read(place: RemoteTreePlace, offset: number, length: number): Promise<FileChunk> {
    const resolved = await this.resolve(place);
    if ("failure" in resolved) throw new FileReadError(resolved.failure, resolved.detail);
    let data: unknown;
    try {
      data = await this.call(resolved.host, "tree-read", { dir: place.dir, root: place.root, path: place.path, offset, length });
    } catch (error) {
      const failed = fileFailureOf(error);
      throw new FileReadError(failed.failure, failed.detail);
    }
    return parseFileChunk(data);
  }
}
