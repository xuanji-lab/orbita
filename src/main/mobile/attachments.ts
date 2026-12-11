/**
 * 手机的会话附件：`attachments.list` 与 `attachments.chunk`（能力位 `session.attachments`）。
 *
 * **只读**：这一刀不上传、不删、不改。手机进一条会话时列一次附件，点开图片时按 64 KiB 分片读，
 * 自己拼回来预览。附件根由主进程从 `SessionStore.attachmentsPath(id)` 给出，手机传来的只有
 * 目录内的相对路径。
 *
 * 目录约定（`session/store.ts`）：`sessions/<id>.attachments/` 里既有 `saveOriginals` 写的
 * `<uuid>.png|jpg|gif|webp`，也有 `saveExternalFiles` 写的 `<uuid>/<原文件名>` 副本；目录不存在
 * 是正常空态（从没发过附件）。
 *
 * 安全边界：
 * - `name` 只接受相对路径（契约里的 `isSafeAttachmentName`）：拒绝绝对路径、`..`、`\`、NUL、
 *   空段、`.`；再 `resolve` / `realpath` 两次确认仍在附件根内（Windows 也适用）。
 * - 符号链接一律不跟：列目录时跳过（readdir 的 dirent 是 lstat 语义），读分片时 lstat 先拒，
 *   realpath 之后再判一次是否越界。
 * - 只读图片（png/jpg/gif/webp）且不超过 `MOBILE_ATTACHMENT.imageMaxBytes`；其它文件不读，
 *   回 `unavailable`。
 * - 分片用 `open` + 指定 offset/length，不把整文件读进内存；offset 越界夹到末尾，`eof` 如实。
 *
 * 纯核 + 依赖注入：不 import electron，`node --test` 直测。
 */
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import {
  isSafeAttachmentName,
  MOBILE_ATTACHMENT,
  type AttachmentChunkParams,
  type AttachmentChunkResult,
  type AttachmentInfo,
  type AttachmentListResult,
  type MobileErrorCode,
} from "../../shared/mobile.ts";
import { mimeOfExtension } from "../../shared/prompt-images.ts";
import { isNotFound } from "../fs-errors.ts";
import { isInside } from "../path-boundary.ts";

export interface AttachmentDeps {
  /** `SessionStore.attachmentsPath(id)`——附件根只在主进程算，手机不提供路径 */
  attachmentsRoot(sessionId: string): string;
}

export type AttachmentOutcome =
  | { ok: true; result: AttachmentChunkResult }
  | { ok: false; code: MobileErrorCode; message: string };

const emptyList = (): AttachmentListResult => ({ attachments: [], truncated: false });

/** 附件目录内的相对路径：统一 `/` 分隔（Windows 的 `\` 换成 `/`） */
function relativeName(root: string, path: string): string {
  return relative(root, path).split(/[\\/]/).join("/");
}

/** 末段文件名 */
function displayNameOf(name: string): string {
  const at = name.lastIndexOf("/");
  return at === -1 ? name : name.slice(at + 1);
}

/** 扩展名 → MIME；末段没有 `.` 或认不出时 null */
function mimeOf(name: string): string | null {
  const displayName = displayNameOf(name);
  const dot = displayName.lastIndexOf(".");
  if (dot === -1) return null;
  return mimeOfExtension(displayName.slice(dot + 1).toLowerCase());
}

export class MobileAttachments {
  private readonly deps: AttachmentDeps;

  constructor(deps: AttachmentDeps) {
    this.deps = deps;
  }

  /** `attachments.list`：递归列附件（最多 200 个 / 三层）；目录不存在是空态 */
  async list(sessionId: string): Promise<AttachmentListResult> {
    const root = this.deps.attachmentsRoot(sessionId);
    let rootReal: string;
    try {
      const entry = await lstat(root);
      if (entry.isSymbolicLink() || !entry.isDirectory()) return emptyList();
      rootReal = await realpath(root);
    } catch (cause) {
      if (isNotFound(cause)) return emptyList();
      throw cause;
    }

    const attachments: AttachmentInfo[] = [];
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
        if (attachments.length >= MOBILE_ATTACHMENT.maxFiles) {
          truncated = true;
          return;
        }
        // 符号链接不跟：dirent 是 lstat 语义，链接既不进目录也不当文件列
        if (entry.isSymbolicLink()) continue;
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          // 根里的文件算第 0 层；目录最多下探到第 maxDepth 层
          if (level + 1 > MOBILE_ATTACHMENT.maxDepth) {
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
        const mime = mimeOf(name);
        attachments.push({
          name,
          displayName: displayNameOf(name),
          kind: mime === null ? "file" : "image",
          mime,
          size: stats.size,
          modifiedAt: Math.floor(stats.mtimeMs),
        });
      }
    };

    await walk(rootReal, 0);
    // readdir 的顺序随文件系统；手机列表要稳定，按相对路径排
    attachments.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    return { attachments, truncated };
  }

  /** `attachments.chunk`：只读图片的一片；非图片 / 超大 / 链接都拒 */
  async chunk(sessionId: string, input: AttachmentChunkParams): Promise<AttachmentOutcome> {
    const { name } = input;
    // 入站校验已经过一遍；核心自己再查一遍，别把安全押在调用方身上
    if (!isSafeAttachmentName(name)) {
      return { ok: false, code: "bad_request", message: "附件路径不合法" };
    }

    const root = this.deps.attachmentsRoot(sessionId);
    let rootReal: string;
    try {
      const entry = await lstat(root);
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        return { ok: false, code: "not_found", message: "没有这个附件" };
      }
      rootReal = await realpath(root);
    } catch (cause) {
      if (isNotFound(cause)) return { ok: false, code: "not_found", message: "没有这个附件" };
      throw cause;
    }

    const candidate = resolve(rootReal, name);
    if (!isInside(rootReal, candidate)) {
      return { ok: false, code: "bad_request", message: "附件路径不合法" };
    }

    let entry;
    try {
      entry = await lstat(candidate);
    } catch (cause) {
      if (isNotFound(cause)) return { ok: false, code: "not_found", message: "没有这个附件" };
      throw cause;
    }
    if (entry.isSymbolicLink()) {
      return { ok: false, code: "unavailable", message: "这个附件是链接，这版不读" };
    }
    if (!entry.isFile()) {
      return { ok: false, code: "not_found", message: "没有这个附件" };
    }

    // realpath 之后再判一次：中间目录若是指向根外的链接，解析后就落在根外
    let real: string;
    try {
      real = await realpath(candidate);
    } catch (cause) {
      if (isNotFound(cause)) return { ok: false, code: "not_found", message: "没有这个附件" };
      throw cause;
    }
    if (!isInside(rootReal, real)) {
      return { ok: false, code: "bad_request", message: "附件路径不合法" };
    }

    const mime = mimeOf(name);
    if (mime === null) {
      return { ok: false, code: "unavailable", message: "这版只能看图片（png / jpg / gif / webp）" };
    }

    const stats = await stat(real);
    if (stats.size > MOBILE_ATTACHMENT.imageMaxBytes) {
      return { ok: false, code: "too_large", message: `图片超过 ${MOBILE_ATTACHMENT.imageMaxBytes / (1024 * 1024)}MB，这版不读` };
    }

    // 越界夹取：offset 超过文件长度就落到末尾，返回空片 + eof
    const start = Math.min(input.offset, stats.size);
    const want = Math.min(input.length, MOBILE_ATTACHMENT.chunkBytes, stats.size - start);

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
          mime,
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
