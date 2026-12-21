/**
 * 应用图标的 PNG 缓存、上传星球图的存放与校验（electron 无关，node --test 可直接加载）。
 *
 * - userData/app-icon.png：应用中的图标（512×512）。下次启动在 ready 之后、窗口出现之前先读它应用，
 *   Dock / 任务栏不会先闪一下打包图标。
 * - userData/app-icon-upload.png：用户上传的星球图（renderer 已转成 PNG、长边 ≤ 1024），编辑器下次打开读回来。
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  APP_ICON_PNG_MAX_BYTES,
  APP_ICON_PNG_SIZE,
  APP_ICON_UPLOAD_MAX_BYTES,
  APP_ICON_UPLOAD_MAX_SIDE,
} from "../../shared/app-icon.ts";
import { writeBytesAtomic } from "../atomic-write.ts";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 只看签名与 IHDR，回宽高；不是 PNG 回原因字符串 */
function pngHeader(bytes: unknown, maxBytes: number): { width: number; height: number } | string {
  if (!(bytes instanceof Uint8Array)) return "PNG 数据不是字节数组";
  if (bytes.byteLength === 0) return "PNG 数据为空";
  if (bytes.byteLength > maxBytes) return "PNG 数据过大";
  // 24 字节 = 8 签名 + 4 长度 + 4 "IHDR" + 4 宽 + 4 高
  if (bytes.byteLength < 24) return "不是 PNG（数据太短）";
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return "不是 PNG（签名不对）";
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(12) !== 0x49484452) return "不是 PNG（缺 IHDR）";
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/**
 * 校验 renderer 发来的字节确实是 512×512、≤ 4 MB 的 PNG。回 null = 合格，否则回原因。
 * 只看签名与 IHDR 的宽高，不解码像素：真正的解码由 nativeImage 做，解不出来同样拒绝（见 ipc.ts）。
 * 这条 IPC 的载荷来自 renderer，不当作可信输入。
 */
export function validateAppIconPng(bytes: unknown): string | null {
  const header = pngHeader(bytes, APP_ICON_PNG_MAX_BYTES);
  if (typeof header === "string") return header;
  if (header.width !== APP_ICON_PNG_SIZE || header.height !== APP_ICON_PNG_SIZE) {
    return `PNG 尺寸应为 ${APP_ICON_PNG_SIZE}×${APP_ICON_PNG_SIZE}，收到 ${header.width}×${header.height}`;
  }
  return null;
}

/** 上传星球图：PNG、≤ 8 MB、长边 1..1024 */
export function validateUploadPng(bytes: unknown): string | null {
  const header = pngHeader(bytes, APP_ICON_UPLOAD_MAX_BYTES);
  if (typeof header === "string") return header;
  const { width, height } = header;
  if (width < 1 || height < 1 || Math.max(width, height) > APP_ICON_UPLOAD_MAX_SIDE) {
    return `图片长边应在 1–${APP_ICON_UPLOAD_MAX_SIDE} 之间，收到 ${width}×${height}`;
  }
  return null;
}

async function readValid(path: string, validate: (bytes: Uint8Array) => string | null): Promise<Uint8Array | null> {
  try {
    const bytes = new Uint8Array(await readFile(path));
    return validate(bytes) === null ? bytes : null;
  } catch {
    return null;
  }
}

export class AppIconStore {
  private readonly iconPath: string;
  private readonly uploadPath: string;

  constructor(dir: string) {
    this.iconPath = join(dir, "app-icon.png");
    this.uploadPath = join(dir, "app-icon-upload.png");
  }

  /** 读应用中的图标。没有 / 读不出 / 不合格都回 null（停在打包图标上，不报错） */
  read(): Promise<Uint8Array | null> {
    return readValid(this.iconPath, validateAppIconPng);
  }

  async write(png: Uint8Array): Promise<void> {
    await writeBytesAtomic(this.iconPath, png);
  }

  /** 恢复默认：删缓存（本来就没有也算成功） */
  async clear(): Promise<void> {
    await rm(this.iconPath, { force: true });
  }

  readUpload(): Promise<Uint8Array | null> {
    return readValid(this.uploadPath, validateUploadPng);
  }

  async writeUpload(png: Uint8Array): Promise<void> {
    await writeBytesAtomic(this.uploadPath, png);
  }
}
