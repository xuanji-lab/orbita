/**
 * 手机 → 电脑的附件暂存（`uploads.create` / `uploads.chunk`，能力位 `attachments.upload`）。
 *
 * 手机要在新会话的第一轮带图片 / 文件，但文件是二进制、一帧又只有 64 KB，所以分两步：
 *
 * 1. `create` 占一块暂存：目录 `<rootDir>/<uploadId>/`，数据写 `<uploadId>/<name>`（`name` 已按
 *    文件名规则校验、不含分隔符；目录隔离保证同名不冲突）。
 * 2. `chunk` 按 offset 顺序追加；只认「offset == 已收字节数」，乱序 / 空洞 / 超出声明大小一律拒。
 * 3. `claim` 在 `sessions.start` 前把暂存变成 `StagedUpload[]`：全部存在、都属于这台设备、
 *    都已收齐；图片读出 base64 放进 `data`，文件只给路径（发送时由 `saveExternalFiles`
 *    复制进会话附件目录）。
 * 4. `discard` 在开轮成功之后删目录与内存条目；失败保留，手机可以用同一个 requestId / uploadIds
 *    重试。
 *
 * **生命周期**：只活在内存 + `userData/mobile-uploads/` 下；进程退出即丢——下次启动第一次
 * `create` 会把整个根目录清空再建，上一进程留下的半截暂存不会复活。同一台设备最多
 * `maxPendingPerDevice` 个未完成上传，超出回 `busy`。
 *
 * **安全边界**：
 * - `uploadId` 是 32 个小写十六进制（UUID 去连字符），拼路径前先按正则验一遍。
 * - 暂存目录为 `<id>/<name>`；`name` 只允许单纯文件名（入站与核心各按文件名规则拒过
 *   路径分隔符 / 控制字符 / `..` / 绝对路径），目录 id 隔离同名。
 * - 跨设备一律 `not_found`：不告诉对方「这个 id 存在但不是你的」。
 * - 图片超过 `MOBILE_UPLOAD.imageMaxBytes`（10 MB）在 claim 时回 `too_large`（与读回来预览的
 *   上限一致）。
 *
 * 纯核 + 依赖注入：不 import electron，`node --test` 用临时目录直测。
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  isSafeUploadName,
  MOBILE_UPLOAD,
  type MobileErrorCode,
  type UploadChunkParams,
  type UploadCreateParams,
} from "../../shared/mobile.ts";
import { PROMPT_IMAGE_MIME_TYPES } from "../../shared/prompt-images.ts";
import { isNotFound } from "../fs-errors.ts";

/** 一块已经收齐的暂存；`path` 是暂存数据文件（不是手机给的名字） */
export interface StagedUpload {
  name: string;
  mime: string;
  size: number;
  kind: "image" | "file";
  /** 暂存数据文件的绝对路径；发送时 external 引用会把它复制进会话附件目录 */
  path: string;
  /** 只有图片有：base64 原文（`readFile` 后转），交给 `SubmitAgentInput.images` */
  data?: string;
}

export interface MobileUploadsDeps {
  /** 暂存根目录（生产是 `join(configDir, "mobile-uploads")`） */
  rootDir: string;
  now?(): number;
  /** 同一台设备最多几个未完成上传；默认 `MOBILE_UPLOAD.maxPendingPerDevice` */
  maxUploads?: number;
}

export type UploadCreateOutcome =
  | { ok: true; uploadId: string }
  | { ok: false; code: MobileErrorCode; message: string };

export type UploadChunkOutcome =
  | { ok: true; received: number }
  | { ok: false; code: MobileErrorCode; message: string };

export type UploadClaimOutcome =
  | { ok: true; uploads: StagedUpload[] }
  | { ok: false; code: MobileErrorCode; message: string };

interface Entry {
  deviceId: string;
  name: string;
  mime: string;
  size: number;
  received: number;
  dir: string;
  path: string;
  createdAt: number;
}

const fail = (code: MobileErrorCode, message: string): { ok: false; code: MobileErrorCode; message: string } => ({
  ok: false,
  code,
  message,
});

/** 标准 base64 且是规范形；解码后 1–`MOBILE_UPLOAD.chunkBytes` 字节 */
function decodeChunk(bytes: string): Buffer | null {
  if (bytes.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(bytes)) return null;
  const buffer = Buffer.from(bytes, "base64");
  if (buffer.toString("base64") !== bytes) return null;
  if (buffer.length < 1 || buffer.length > MOBILE_UPLOAD.chunkBytes) return null;
  return buffer;
}

const isImageMime = (mime: string): boolean => PROMPT_IMAGE_MIME_TYPES.includes(mime);

export class MobileUploads {
  private readonly rootDir: string;
  private readonly now: () => number;
  private readonly maxUploads: number;
  private readonly entries = new Map<string, Entry>();
  /** 第一次 create 时清空根目录（上一个进程留下的暂存不复活），只做一次 */
  private rootReady: Promise<void> | null = null;

  constructor(deps: MobileUploadsDeps) {
    this.rootDir = deps.rootDir;
    this.now = deps.now ?? Date.now;
    this.maxUploads = deps.maxUploads ?? MOBILE_UPLOAD.maxPendingPerDevice;
  }

  /** `uploads.create`：声明名字 / MIME / 大小，占一个暂存 id */
  async create(deviceId: string, input: UploadCreateParams): Promise<UploadCreateOutcome> {
    // 入站校验已经查过；核心自己再查一遍，别把安全押在调用方身上
    if (!isSafeUploadName(input.name)) return fail("bad_request", "文件名不合法");
    if (input.mime.length > MOBILE_UPLOAD.mimeMax) return fail("too_large", `MIME 超过 ${MOBILE_UPLOAD.mimeMax} 个字符`);
    if (!Number.isInteger(input.size) || input.size < 1 || input.size > MOBILE_UPLOAD.maxBytes) {
      return fail("bad_request", "文件大小超出允许范围");
    }

    let pending = 0;
    for (const entry of this.entries.values()) {
      if (entry.deviceId === deviceId) pending += 1;
    }
    if (pending >= this.maxUploads) return fail("busy", "同时进行的上传太多了，等几个传完再来");

    await this.ensureRoot();
    const uploadId = randomUUID().replace(/-/g, "");
    const dir = join(this.rootDir, uploadId);
    await mkdir(dir, { recursive: true });
    const path = join(dir, input.name);
    this.entries.set(uploadId, {
      deviceId,
      name: input.name,
      mime: input.mime,
      size: input.size,
      received: 0,
      dir,
      path,
      createdAt: this.now(),
    });
    return { ok: true, uploadId };
  }

  /** `uploads.chunk`：按 offset 顺序追加一片；超声明大小回 `too_large`，偏移不对回 `bad_request` */
  async chunk(deviceId: string, input: UploadChunkParams): Promise<UploadChunkOutcome> {
    if (!MOBILE_UPLOAD.idPattern.test(input.uploadId)) return fail("bad_request", "uploadId 不合法");
    const entry = this.entries.get(input.uploadId);
    if (entry === undefined || entry.deviceId !== deviceId) return fail("not_found", "没有这次上传，重新开始传");

    const bytes = decodeChunk(input.bytes);
    if (bytes === null) return fail("bad_request", "这一片不是有效的 base64，或大小不在 1 字节到 32 KiB 之间");
    if (input.offset !== entry.received) {
      return fail("bad_request", `偏移不对：这里应该从第 ${entry.received} 字节接着传`);
    }
    if (entry.received + bytes.length > entry.size) {
      return fail("too_large", "传上来的字节超过了开始时报的大小");
    }

    await appendFile(entry.path, bytes);
    entry.received += bytes.length;
    return { ok: true, received: entry.received };
  }

  /**
   * `sessions.start` 之前：把这几个 id 变成附件。全部存在、都属于这台设备、都已收齐才放行；
   * 图片读成 base64，文件只给暂存路径。**不删暂存**——开轮成功之后才 `discard`。
   */
  async claim(deviceId: string, ids: readonly string[]): Promise<UploadClaimOutcome> {
    if (ids.length > MOBILE_UPLOAD.maxIdsPerStart) {
      return fail("too_large", `一次最多带 ${MOBILE_UPLOAD.maxIdsPerStart} 个附件`);
    }
    const seen = new Set<string>();
    for (const id of ids) {
      if (!MOBILE_UPLOAD.idPattern.test(id)) return fail("bad_request", "uploadId 不合法");
      if (seen.has(id)) return fail("bad_request", "uploadId 重复了");
      seen.add(id);
    }

    // 先整体校验，再读盘：任何一个不合格都不产出半批附件
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry === undefined || entry.deviceId !== deviceId) return fail("not_found", "有附件找不到，重新传一次");
      if (entry.received !== entry.size) return fail("bad_request", "还有附件没传完");
      if (isImageMime(entry.mime) && entry.size > MOBILE_UPLOAD.imageMaxBytes) {
        return fail("too_large", `图片超过 ${MOBILE_UPLOAD.imageMaxBytes / (1024 * 1024)}MB`);
      }
    }

    const uploads: StagedUpload[] = [];
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry === undefined) return fail("not_found", "有附件找不到，重新传一次");
      const image = isImageMime(entry.mime);
      let data: string | undefined;
      if (image) {
        try {
          data = (await readFile(entry.path)).toString("base64");
        } catch (cause) {
          if (isNotFound(cause)) return fail("not_found", "附件的数据不在了，重新传一次");
          throw cause;
        }
      }
      uploads.push({
        name: entry.name,
        mime: entry.mime,
        size: entry.size,
        kind: image ? "image" : "file",
        path: entry.path,
        ...(data === undefined ? {} : { data }),
      });
    }
    return { ok: true, uploads };
  }

  /** 开轮成功之后删暂存；不存在的 id 安静跳过（重试 / 重复 discard 都安全） */
  async discard(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry === undefined) continue;
      this.entries.delete(id);
      await rm(entry.dir, { recursive: true, force: true });
    }
  }

  /** 当前未完成上传数（测试与诊断用） */
  get pendingCount(): number {
    return this.entries.size;
  }

  /** 第一次 create 时把根目录清空再建：上一个进程留下的半截暂存不复活 */
  private ensureRoot(): Promise<void> {
    this.rootReady ??= (async () => {
      await rm(this.rootDir, { recursive: true, force: true }).catch(() => undefined);
      await mkdir(this.rootDir, { recursive: true });
    })();
    return this.rootReady;
  }
}
