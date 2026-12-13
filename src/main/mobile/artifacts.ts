/**
 * 手机的会话工作台产物：`artifacts.list` 与 `artifacts.chunk`（能力位 `session.artifacts`）。
 *
 * **只读**：这一刀不上传、不删、不改。手机进一条会话时列一次工作台里的产物（agent 自己写出的
 * plan / 草稿 / 报告），点开某个文件时按 64 KiB 分片下载，自己拼回来。根由主进程从
 * `SessionStore.workbenchPath(id)` 给出，手机传来的只有目录内的相对路径。
 *
 * **范围**：只列会话工作台（`<userData>/workbenches/<sessionId>/`）——不列工作区、不列附件目录、
 * 不列任意路径。目录不存在是正常空态（这条会话还没写过东西）。
 *
 * 安全边界：
 * - `name` 只接受相对路径（契约里的 `isSafeAttachmentName`，允许 `/`）：拒绝绝对路径、`..`、`\`、
 *   NUL、空段、`.`；再 `resolve` / `realpath` 两次确认仍在工作台根内（Windows 也适用）。
 * - 符号链接一律不跟：列目录时跳过（readdir 的 dirent 是 lstat 语义），读分片时 lstat 先拒，
 *   realpath 之后再判一次是否越界。
 * - 任意类型的产物都能分片读；单个文件超过 `MOBILE_ARTIFACT.maxFileBytes`（50 MB）回 `too_large`。
 * - 分片用 `open` + 指定 offset/length，不把整文件读进内存；offset 越界夹到末尾，`eof` 如实。
 * - 递归最多 `maxFiles` 个文件 / `maxDepth` 层，到上限 `truncated` 置真，不静默假装完整。
 *
 * 纯核 + 依赖注入：不 import electron，`node --test` 直测。
 */
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import {
  isSafeAttachmentName,
  MOBILE_ARTIFACT,
  type ArtifactChunkParams,
  type ArtifactChunkResult,
  type ArtifactInfo,
  type ArtifactListResult,
  type MobileErrorCode,
} from "../../shared/mobile.ts";
import { mimeOfExtension } from "../../shared/prompt-images.ts";
import { isNotFound } from "../fs-errors.ts";
import { isInside } from "../path-boundary.ts";

export interface ArtifactDeps {
  /** `SessionStore.workbenchPath(id)`——工作台根只在主进程算，手机不提供路径 */
  workbenchPath(sessionId: string): string;
}

export type ArtifactChunkOutcome =
  | { ok: true; result: ArtifactChunkResult }
  | { ok: false; code: MobileErrorCode; message: string };

/**
 * 认得出的文本扩展名 → MIME。没列进来的按 `file` 处理（照样能分片读，只是手机不预览）。
 * 图片的四种走 `mimeOfExtension`，与附件、上传共用同一份。
 */
const TEXT_MIME: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  text: "text/plain",
  log: "text/plain",
  json: "application/json",
  jsonl: "application/x-ndjson",
  yaml: "text/yaml",
  yml: "text/yaml",
  csv: "text/csv",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  xml: "application/xml",
  ts: "text/plain",
  tsx: "text/plain",
  js: "text/plain",
  jsx: "text/plain",
  mjs: "text/plain",
  cjs: "text/plain",
  py: "text/plain",
  sh: "text/plain",
  ps1: "text/plain",
  sql: "text/plain",
  toml: "text/plain",
  ini: "text/plain",
  conf: "text/plain",
};

const emptyList = (): ArtifactListResult => ({ artifacts: [], truncated: false });

/** 工作台内的相对路径：统一 `/` 分隔（Windows 的 `\` 换成 `/`） */
function relativeName(root: string, path: string): string {
  return relative(root, path).split(/[\\/]/).join("/");
}

/** 末段文件名 */
function displayNameOf(name: string): string {
  const at = name.lastIndexOf("/");
  return at === -1 ? name : name.slice(at + 1);
}

/** 末段的扩展名（小写）；没有 `.` 或只有点开头时 null */
function extensionOf(name: string): string | null {
  const displayName = displayNameOf(name);
  const dot = displayName.lastIndexOf(".");
  if (dot <= 0 || dot === displayName.length - 1) return null;
  return displayName.slice(dot + 1).toLowerCase();
}

/** 扩展名 → `{kind, mime}`；认不出的 MIME 是 null、kind 是 file */
function classify(name: string): { kind: ArtifactInfo["kind"]; mime: string | null } {
  const extension = extensionOf(name);
  if (extension === null) return { kind: "file", mime: null };
  const image = mimeOfExtension(extension);
  if (image !== null) return { kind: "image", mime: image };
  const text = TEXT_MIME[extension];
  if (text !== undefined) return { kind: "text", mime: text };
  return { kind: "file", mime: null };
}

export class MobileArtifacts {
  private readonly deps: ArtifactDeps;

  constructor(deps: ArtifactDeps) {
    this.deps = deps;
  }

  /** `artifacts.list`：递归列工作台产物（最多 200 个 / 四层）；目录不存在是空态 */
  async list(sessionId: string): Promise<ArtifactListResult> {
    const root = this.deps.workbenchPath(sessionId);
    let rootReal: string;
    try {
      const entry = await lstat(root);
      // 工作台根本身被换成链接：按空态处理，不顺着链接去列根外
      if (entry.isSymbolicLink() || !entry.isDirectory()) return emptyList();
      rootReal = await realpath(root);
    } catch (cause) {
      if (isNotFound(cause)) return emptyList();
      throw cause;
    }

    const artifacts: ArtifactInfo[] = [];
    let truncated = false;

    const walk = async (dir: string, level: number): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (cause) {
        // 读不了 ≠ 没有：只有「查无此物」才当空；权限之类照抛（与 SessionStore.list 同一条规矩）
        if (isNotFound(cause)) return;
        throw cause;
      }
      for (const entry of entries) {
        if (artifacts.length >= MOBILE_ARTIFACT.maxFiles) {
          truncated = true;
          return;
        }
        // 符号链接不跟：dirent 是 lstat 语义，链接既不进目录也不当文件列
        if (entry.isSymbolicLink()) continue;
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          // 目录最多下探到第 maxDepth 层；更深的不列，如实标截断
          if (level + 1 > MOBILE_ARTIFACT.maxDepth) {
            truncated = true;
            continue;
          }
          await walk(full, level + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        let stats;
        try {
          stats = await lstat(full);
        } catch (cause) {
          if (isNotFound(cause)) continue; // 列目录与 stat 之间被删了，跳过
          throw cause;
        }
        if (!stats.isFile()) continue;
        const name = relativeName(rootReal, full);
        const { kind, mime } = classify(name);
        artifacts.push({
          name,
          displayName: displayNameOf(name),
          kind,
          mime,
          size: stats.size,
          modifiedAt: Math.floor(stats.mtimeMs),
        });
      }
    };

    await walk(rootReal, 0);
    // readdir 的顺序随文件系统；手机列表要稳定，按相对路径排
    artifacts.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    return { artifacts, truncated };
  }

  /** `artifacts.chunk`：任意产物文件的一片；目录 / 链接 / 越界都拒 */
  async chunk(sessionId: string, input: ArtifactChunkParams): Promise<ArtifactChunkOutcome> {
    const { name } = input;
    // 入站校验已经过一遍；核心自己再查一遍，别把安全押在调用方身上
    if (!isSafeAttachmentName(name) || name.length > MOBILE_ARTIFACT.nameMax) {
      return { ok: false, code: "bad_request", message: "产物路径不合法" };
    }
    if (input.offset < 0 || !Number.isInteger(input.offset) || !Number.isInteger(input.length) || input.length < 1) {
      return { ok: false, code: "bad_request", message: "offset / length 不合法" };
    }

    const root = this.deps.workbenchPath(sessionId);
    let rootReal: string;
    try {
      const entry = await lstat(root);
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        return { ok: false, code: "not_found", message: "没有这个产物" };
      }
      rootReal = await realpath(root);
    } catch (cause) {
      if (isNotFound(cause)) return { ok: false, code: "not_found", message: "没有这个产物" };
      throw cause;
    }

    const candidate = resolve(rootReal, name);
    if (!isInside(rootReal, candidate)) {
      return { ok: false, code: "bad_request", message: "产物路径不合法" };
    }

    let entry;
    try {
      entry = await lstat(candidate);
    } catch (cause) {
      if (isNotFound(cause)) return { ok: false, code: "not_found", message: "没有这个产物" };
      throw cause;
    }
    if (entry.isSymbolicLink()) {
      return { ok: false, code: "not_found", message: "这个产物是链接，这版不读" };
    }
    if (!entry.isFile()) {
      return { ok: false, code: "not_found", message: "没有这个产物" };
    }

    // realpath 之后再判一次：中间目录若是指向根外的链接，解析后就落在根外
    let real: string;
    try {
      real = await realpath(candidate);
    } catch (cause) {
      if (isNotFound(cause)) return { ok: false, code: "not_found", message: "没有这个产物" };
      throw cause;
    }
    if (!isInside(rootReal, real)) {
      return { ok: false, code: "bad_request", message: "产物路径不合法" };
    }

    const stats = await stat(real);
    if (stats.size > MOBILE_ARTIFACT.maxFileBytes) {
      return { ok: false, code: "too_large", message: `产物超过 ${MOBILE_ARTIFACT.maxFileBytes / (1024 * 1024)}MB，这版不读` };
    }

    const { mime } = classify(name);
    // 越界夹取：offset 超过文件长度就落到末尾，返回空片 + eof
    const start = Math.min(input.offset, stats.size);
    const want = Math.min(input.length, MOBILE_ARTIFACT.chunkBytes, stats.size - start);

    const handle = await open(real, "r");
    try {
      const buffer = Buffer.alloc(want);
      let filled = 0;
      while (filled < want) {
        const { bytesRead } = await handle.read(buffer, filled, want - filled, start + filled);
        if (bytesRead <= 0) break;
        filled += bytesRead;
      }
      return {
        ok: true,
        result: {
          name,
          mime: mime ?? "application/octet-stream",
          size: stats.size,
          offset: start,
          bytes: buffer.subarray(0, filled).toString("base64"),
          eof: start + filled >= stats.size,
        },
      };
    } finally {
      await handle.close();
    }
  }
}
