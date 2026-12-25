/**
 * 互联电脑上一条会话的产出：列清单、分块取内容（shared/remote-outputs.ts）。只读：助手那一侧只有 files / file-read 两个读命令。
 *
 * 会话要在快照里（同 chat-service 的 resolve：主机按名字找、工作区按主机 + 目录找到它在互联电脑名单里的 id），
 * 清单与内容都由助手按它自己的规矩找（副本只信 index、Claude Code 会话只认它写过且还在工作区里的），这里只把结果当不可信数据校验。
 */
import { createHash, randomBytes } from "node:crypto";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  REMOTE_OUTPUT_CHUNK_BYTES,
  REMOTE_OUTPUT_MAX_BYTES,
  remoteOutputKindOf,
  type RemoteOutput,
  type RemoteOutputDownloadFailure,
  type RemoteOutputDownloadProgress,
  type RemoteOutputDownloadResult,
  type RemoteOutputKind,
  type RemoteOutputsResult,
} from "../../shared/remote-outputs.ts";
import type { RemoteSessionRef, RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { cloudSkew } from "./mirror-read.ts";
import { createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";

export interface OutputChunk {
  data: Buffer;
  size: number;
  /** 副本的产出才有：整份内容的 sha256 */
  sha256: string | null;
  mtime: number;
}

export class OutputReadError extends Error {
  readonly failure: RemoteOutputDownloadFailure;
  constructor(failure: RemoteOutputDownloadFailure, detail: string) {
    super(detail);
    this.name = "OutputReadError";
    this.failure = failure;
  }
}

/** 读的一侧：真的走 ssh，fixture 给合成数据，同一个形状 */
export interface RemoteOutputsSource {
  list(ref: RemoteSessionRef): Promise<RemoteOutputsResult>;
  /** 失败抛 OutputReadError */
  read(ref: RemoteSessionRef, outputId: string, offset: number, length: number): Promise<OutputChunk>;
}

export interface RemoteOutputsDeps {
  exec?: SshExecutor;
  loadConfig: () => Promise<RemoteConfig | null>;
  getSnapshot: () => RemoteSnapshot | null;
  now?: () => number;
}

const OUTPUT_KINDS: readonly RemoteOutputKind[] = ["slides", "pptx", "doc", "word", "web", "pdf", "image", "audio", "video", "file"];
const ID_RE = /^[0-9a-f]{16}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[\u0000-\u001f\u007f/\\]/g, "").trim();
  return name === "" || name === "." || name === ".." ? null : Array.from(name).slice(0, 255).join("");
}

/** 助手回的一项 → RemoteOutput；形状不对丢掉。skew = 互联电脑钟减本机钟（只给在互联电脑上量的时刻用） */
export function parseHelperOutput(raw: unknown, skew: number): RemoteOutput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const name = cleanName(Reflect.get(raw, "name"));
  const size: unknown = Reflect.get(raw, "size");
  const mtime: unknown = Reflect.get(raw, "mtime");
  const by: unknown = Reflect.get(raw, "by");
  const rawKind: unknown = Reflect.get(raw, "kind");
  if (typeof id !== "string" || !ID_RE.test(id) || name === null || !isCount(size) || !isCount(mtime)) return null;
  const kind = typeof rawKind === "string" && (OUTPUT_KINDS as readonly string[]).includes(rawKind) ? (rawKind as RemoteOutputKind) : remoteOutputKindOf(name);
  return {
    id,
    name,
    kind,
    size,
    changedAt: Math.max(0, mtime - skew),
    by: typeof by === "string" ? Array.from(by).slice(0, 300).join("") : null,
    downloadable: Reflect.get(raw, "downloadable") === true && size <= REMOTE_OUTPUT_MAX_BYTES,
  };
}

type Resolved = { host: RemoteHostConfig; args: Record<string, unknown> } | { failure: "offline" | "missing"; detail: string };

export class RemoteOutputsService implements RemoteOutputsSource {
  private readonly exec: SshExecutor;
  private readonly now: () => number;
  private readonly deps: RemoteOutputsDeps;

  constructor(deps: RemoteOutputsDeps) {
    this.deps = deps;
    this.exec = deps.exec ?? createSystemSshExecutor();
    this.now = deps.now ?? (() => Date.now());
  }

  private async resolve(ref: RemoteSessionRef): Promise<Resolved> {
    const config = await this.deps.loadConfig();
    const host = config?.hosts.find((candidate) => candidate.name === ref.host || candidate.id === ref.host);
    if (config === null || host === undefined) return { failure: "offline", detail: `no host named "${ref.host}" in remote.json` };
    const snapshot = this.deps.getSnapshot();
    if (snapshot === null) return { failure: "offline", detail: "no sidebar snapshot yet (never synced)" };
    const workspace = snapshot.workspaces.find((candidate) => candidate.host === ref.host && candidate.dir === ref.dir);
    if (workspace === undefined) return { failure: "missing", detail: `${ref.dir} is not a registered workspace on ${ref.host}` };
    const session = workspace.sessions.find((candidate) => candidate.id === ref.sessionId && candidate.origin?.linkId === ref.mirror?.linkId);
    if (session === undefined) return { failure: "missing", detail: "this session is not in the latest listing" };
    return {
      host,
      args:
        ref.mirror === undefined
          ? { sessionId: ref.sessionId, dir: ref.dir }
          : { sessionId: ref.sessionId, mirror: { linkId: ref.mirror.linkId, cloudWorkspaceId: workspace.id } },
    };
  }

  private async call(host: RemoteHostConfig, cmd: string, args: Record<string, unknown>): Promise<unknown> {
    const helperPath = await ensureHelper(this.exec, host.ssh);
    return callHelper<unknown>(this.exec, host.ssh, helperPath, { cmd, args }, 60_000);
  }

  async list(ref: RemoteSessionRef): Promise<RemoteOutputsResult> {
    const resolved = await this.resolve(ref);
    if ("failure" in resolved) return { ok: false, failure: resolved.failure, detail: resolved.detail };
    let data: unknown;
    try {
      data = await this.call(resolved.host, "files", resolved.args);
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
      if (error instanceof HelperCallError && (error.code === "not-found" || error.code === "forbidden" || error.code === "unknown-workspace")) return { ok: false, failure: "missing", detail: error.message };
      return { ok: false, failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
    }
    const files: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "files") : null;
    const now: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "now") : null;
    const clock: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "clock") : null;
    // 副本的修改时刻是主人那台电脑的钟，换不了；在互联电脑上量的按这次的钟差换到本机
    const skew = clock === "here" && isCount(now) ? cloudSkew(now, this.now()) : 0;
    const outputs = (Array.isArray(files) ? files : []).map((raw) => parseHelperOutput(raw, skew)).filter((output): output is RemoteOutput => output !== null);
    return { ok: true, outputs };
  }

  async read(ref: RemoteSessionRef, outputId: string, offset: number, length: number): Promise<OutputChunk> {
    const resolved = await this.resolve(ref);
    if ("failure" in resolved) throw new OutputReadError(resolved.failure, resolved.detail);
    let data: unknown;
    try {
      data = await this.call(resolved.host, "file-read", { ...resolved.args, fileId: outputId, offset, length });
    } catch (error) {
      if (error instanceof HelperTransportError) throw new OutputReadError("offline", error.detail);
      if (error instanceof HelperCallError && (error.code === "not-found" || error.code === "unknown-workspace")) throw new OutputReadError("missing", error.message);
      if (error instanceof HelperCallError && error.code === "too-large") throw new OutputReadError("too-large", error.message);
      throw new OutputReadError("unreadable", error instanceof Error ? error.message : String(error));
    }
    return parseChunk(data);
  }
}

export function parseChunk(data: unknown): OutputChunk {
  if (typeof data !== "object" || data === null) throw new OutputReadError("unreadable", "file-read returned no object");
  const encoded: unknown = Reflect.get(data, "data");
  const size: unknown = Reflect.get(data, "size");
  const digest: unknown = Reflect.get(data, "sha256");
  const mtime: unknown = Reflect.get(data, "mtime");
  if (typeof encoded !== "string" || !isCount(size) || !isCount(mtime)) throw new OutputReadError("unreadable", "file-read returned an unexpected shape");
  if (digest !== null && (typeof digest !== "string" || !SHA256_RE.test(digest))) throw new OutputReadError("unreadable", "file-read returned a malformed sha256");
  return { data: Buffer.from(encoded, "base64"), size, sha256: digest, mtime };
}

/** done 多带存到的绝对路径：只留在主进程（「打开 / 在文件夹中显示」按 downloadId 找它），不回给界面 */
export type DownloadOutcome =
  | Exclude<RemoteOutputDownloadResult, { state: "done" }>
  | (Extract<RemoteOutputDownloadResult, { state: "done" }> & { path: string });

export interface DownloadDeps {
  source: RemoteOutputsSource;
  /** 保存框：回选好的绝对路径；关掉 = null */
  chooseTarget: (fileName: string) => Promise<string | null>;
  onProgress: (progress: RemoteOutputDownloadProgress) => void;
  signal: AbortSignal;
  chunkBytes?: number;
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(new OutputReadError("unreadable", "aborted"));
    signal.addEventListener("abort", () => reject(new OutputReadError("unreadable", "aborted")), { once: true });
  });
}

/**
 * 取一份产出到这台电脑：先列清单找到它（大小、能不能取），再问存哪；写进同目录的临时文件，取完核对（副本核 sha256，
 * 在互联电脑上跑的核大小与修改时刻前后一致）才改名成选的名字。取消 / 任何失败都删掉临时文件，选的位置上原来有什么还是什么。
 * 取消时在飞的那一块不等它回来
 */
export async function downloadOutput(
  deps: DownloadDeps,
  args: { ref: RemoteSessionRef; outputId: string; downloadId: string },
): Promise<DownloadOutcome> {
  const { downloadId } = args;
  const failed = (failure: RemoteOutputDownloadFailure, detail: string): DownloadOutcome => ({ downloadId, state: "failed", failure, detail });
  const listed = await deps.source.list(args.ref);
  if (!listed.ok) return failed(listed.failure === "offline" ? "offline" : listed.failure === "missing" ? "missing" : "unreadable", listed.detail);
  const output = listed.outputs.find((candidate) => candidate.id === args.outputId);
  if (output === undefined) return failed("missing", "this output is no longer listed");
  if (!output.downloadable || output.size > REMOTE_OUTPUT_MAX_BYTES) return failed("too-large", `${String(output.size)} bytes`);
  if (deps.signal.aborted) return { downloadId, state: "cancelled", dismissed: false };
  const target = await deps.chooseTarget(output.name);
  if (target === null) return { downloadId, state: "cancelled", dismissed: true };
  if (deps.signal.aborted) return { downloadId, state: "cancelled", dismissed: false };
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(4).toString("hex")}.orbita-part`);
  let handle: FileHandle | null;
  try {
    handle = await open(temp, "wx", 0o600);
  } catch (error) {
    return failed("write", error instanceof Error ? error.message : String(error));
  }
  const chunkBytes = Math.min(deps.chunkBytes ?? REMOTE_OUTPUT_CHUNK_BYTES, REMOTE_OUTPUT_CHUNK_BYTES);
  const hash = createHash("sha256");
  let received = 0;
  let first: OutputChunk | null = null;
  const stop = aborted(deps.signal);
  stop.catch(() => undefined);
  try {
    deps.onProgress({ downloadId, received, total: output.size });
    while (received < output.size || first === null) {
      const length = Math.max(1, Math.min(chunkBytes, output.size - received));
      const chunk = await Promise.race([deps.source.read(args.ref, args.outputId, received, length), stop]);
      first ??= chunk;
      if (chunk.size !== output.size || chunk.size !== first.size || chunk.mtime !== first.mtime || chunk.sha256 !== first.sha256) {
        throw new OutputReadError("changed", "the file changed on the linked computer while it was being downloaded");
      }
      if (chunk.data.length === 0 && received < output.size) throw new OutputReadError("changed", "the file got shorter while it was being downloaded");
      if (received + chunk.data.length > output.size) throw new OutputReadError("changed", "the file got longer while it was being downloaded");
      await handle.write(chunk.data, 0, chunk.data.length, received);
      hash.update(chunk.data);
      received += chunk.data.length;
      deps.onProgress({ downloadId, received, total: output.size });
      if (output.size === 0) break;
    }
    if (first.sha256 !== null && hash.digest("hex") !== first.sha256) throw new OutputReadError("changed", "content does not match its sha256");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, target);
    return { downloadId, state: "done", fileName: basename(target), size: received, path: target };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    if (deps.signal.aborted) return { downloadId, state: "cancelled", dismissed: false };
    if (error instanceof OutputReadError) return failed(error.failure, error.message);
    return failed("write", error instanceof Error ? error.message : String(error));
  }
}
