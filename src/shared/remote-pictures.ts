/**
 * 图是别人的字节：主进程收到的、渲染进程画之前都按 isPersonPictureBytes 再查一遍；
 * 渲染进程只用自己从查过的字节造的 blob: URL 画它，不画 SVG。
 */

/** 正方形边长（像素）：界面最大画 32px，Retina 下也有富余 */
export const PERSON_PICTURE_SIZE = 96;

/** 助手、主进程、渲染进程同一个上限 */
export const PERSON_PICTURE_MAX_BYTES = 48 * 1024;

export type PersonPictureFormat = "png" | "jpeg" | "webp";

export function personPictureFormat(bytes: Uint8Array): PersonPictureFormat | null {
  const at = (index: number): number => bytes[index] ?? -1;
  const ascii = (from: number, text: string): boolean => [...text].every((ch, offset) => at(from + offset) === ch.charCodeAt(0));
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((value, index) => at(index) === value)) return "png";
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "jpeg";
  if (bytes.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) return "webp";
  return null;
}

export function personPictureMime(format: PersonPictureFormat): string {
  return format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : "image/webp";
}

export function isPersonPictureBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.length > 0 && value.length <= PERSON_PICTURE_MAX_BYTES && personPictureFormat(value) !== null;
}

/** host 同 RemoteWorkspace.host；personId 是他在那台互联电脑上的身份 id */
export interface PersonPicture {
  host: string;
  personId: string;
  bytes: Uint8Array;
}

export interface PersonPictures {
  /** 我自己的图（本机那一份）；null = 没设，画首字 */
  mine: Uint8Array | null;
  /** 我自己在各台上的那一条不在这里：画 mine */
  people: PersonPicture[];
}

/** 本机存下了就是成功；传到各台互联电脑在后台做，连不上的下次连上再传 */
export type PersonPictureResult = { ok: true; pictures: PersonPictures } | { ok: false; failure: "invalid"; detail: string };

export const remotePictureChannels = {
  get: "remote-picture:get",
  /** 换我的图：入参是已经裁成方、缩好的字节（isPersonPictureBytes） */
  set: "remote-picture:set",
  clear: "remote-picture:clear",
} as const;

export const remotePicturePushChannels = {
  /** 载荷是整份 PersonPictures，推给所有窗口 */
  changed: "remote-picture:changed",
} as const;
