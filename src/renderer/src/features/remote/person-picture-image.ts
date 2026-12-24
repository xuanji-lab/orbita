/**
 * 选来的图 → 存的头像：先按文件头认格式（只认 PNG / JPEG / WebP，SVG 之类根本不解码），取正中的正方形，
 * 缩到 PERSON_PICTURE_SIZE 见方，编成 WebP；编出来超了上限就降质量再编。没有裁剪工具
 */
import { isPersonPictureBytes, PERSON_PICTURE_SIZE, personPictureFormat, personPictureMime } from "../../../../shared/remote-pictures.ts";

/** 选来的原图最多这么大（解码前就挡住，免得一张几百 MB 的图卡住界面） */
export const PICTURE_INPUT_MAX_BYTES = 20 * 1024 * 1024;

const ACCEPTED = ["image/png", "image/jpeg", "image/webp"];
export const PICTURE_ACCEPT = ACCEPTED.join(",");

/** 依次试的 WebP 质量 */
const QUALITIES = [0.86, 0.72, 0.55, 0.4];

export type PictureProblem = "format" | "too-large" | "unreadable";

export function centreSquare(width: number, height: number): { sx: number; sy: number; side: number } {
  const side = Math.min(width, height);
  return { sx: Math.floor((width - side) / 2), sy: Math.floor((height - side) / 2), side };
}

/** 拖进来 / 粘贴进来的几个文件里取哪一个：头一个类型认得的；都不认得给头一个（好说「只能用…」）；没有文件是 null */
export function pickPictureFile<T extends { type: string }>(files: readonly T[]): T | null {
  return files.find((file) => ACCEPTED.includes(file.type)) ?? files[0] ?? null;
}

/** 按质量从高到低编，取第一份过得了 isPersonPictureBytes 的 */
export async function encodeWithin(encode: (quality: number) => Promise<Uint8Array | null>): Promise<Uint8Array | null> {
  for (const quality of QUALITIES) {
    const bytes = await encode(quality);
    if (bytes !== null && isPersonPictureBytes(bytes)) return bytes;
  }
  return null;
}

export async function preparePicture(file: Blob): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; problem: PictureProblem }> {
  if (file.size > PICTURE_INPUT_MAX_BYTES) return { ok: false, problem: "too-large" };
  const raw = new Uint8Array(await file.arrayBuffer());
  const format = personPictureFormat(raw);
  if (format === null) return { ok: false, problem: "format" };
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([raw], { type: personPictureMime(format) }));
  } catch {
    return { ok: false, problem: "unreadable" };
  }
  try {
    if (bitmap.width === 0 || bitmap.height === 0) return { ok: false, problem: "unreadable" };
    const canvas = document.createElement("canvas");
    canvas.width = PERSON_PICTURE_SIZE;
    canvas.height = PERSON_PICTURE_SIZE;
    const context = canvas.getContext("2d");
    if (context === null) return { ok: false, problem: "unreadable" };
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    const { sx, sy, side } = centreSquare(bitmap.width, bitmap.height);
    context.drawImage(bitmap, sx, sy, side, side, 0, 0, PERSON_PICTURE_SIZE, PERSON_PICTURE_SIZE);
    const bytes = await encodeWithin(
      (quality) =>
        new Promise((resolve) => {
          canvas.toBlob((blob) => {
            if (blob === null) resolve(null);
            else void blob.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)), () => resolve(null));
          }, "image/webp", quality);
        }),
    );
    return bytes === null ? { ok: false, problem: "unreadable" } : { ok: true, bytes };
  } finally {
    bitmap.close();
  }
}
