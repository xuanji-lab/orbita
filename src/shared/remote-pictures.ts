/**
 * 人的头像图（互联）—— IPC 四层契约的第 1 层。
 *
 * 一个人一张图，用在他加入的每一台互联电脑上：本机存一份（<configDir>/remote-picture.bin），
 * 主进程把它传到每台我起过名字的互联电脑上（连不上的下次连上再传，以后新加入、起名的那台起名之后传），
 * 互联电脑上的助手存在 ~/.orbita-shared/pictures/<我的 id>，名册（people.json）里我那一条记一个版本号。
 * 同事的 Orbita 在它本来就在做的那次轮询（list）里看到版本号变了，才去取图的字节，取到的存在本机，
 * 连不上的互联电脑照样画上次见过的图。
 *
 * 图是别人的字节：主进程收到的、渲染进程画之前都按 isPersonPictureBytes 再查一遍（只认 PNG / JPEG / WebP 的文件头、
 * 不超过 PERSON_PICTURE_MAX_BYTES）；渲染进程只用自己从查过的字节造的 blob: URL 画它，不画 SVG
 */

/** 存的图是这么大的正方形（像素）：成员名单与对话里最大画 32px，Retina 下也有富余 */
export const PERSON_PICTURE_SIZE = 96;

/** 存的图最多这么多字节：96×96 的 WebP 通常几 KB；助手、主进程、渲染进程同一个上限 */
export const PERSON_PICTURE_MAX_BYTES = 48 * 1024;

export type PersonPictureFormat = "png" | "jpeg" | "webp";

/** 看文件头认格式：PNG（89 50 4E 47 0D 0A 1A 0A）、JPEG（FF D8 FF）、WebP（RIFF ···· WEBP）；别的一律 null */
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

/** 能当一个人的头像存、能画：字节数组、不空、不超上限、文件头是认得的三种之一 */
export function isPersonPictureBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.length > 0 && value.length <= PERSON_PICTURE_MAX_BYTES && personPictureFormat(value) !== null;
}

/** 一台互联电脑上一个人的图（host = 互联电脑的显示名，同 RemoteWorkspace.host；personId 是他在那台上的身份 id） */
export interface PersonPicture {
  host: string;
  personId: string;
  bytes: Uint8Array;
}

export interface PersonPictures {
  /** 我自己的图（本机那一份）；null = 没设，画首字 */
  mine: Uint8Array | null;
  /** 同事们的图（本机存着的、最近一次从各台互联电脑取到的）。我自己在各台上的那一条不在这里：画 mine */
  people: PersonPicture[];
}

/** 换我的图 / 去掉我的图的结果：本机存下了就是成功（传到各台互联电脑在后台做，连不上的下次连上再传） */
export type PersonPictureResult = { ok: true; pictures: PersonPictures } | { ok: false; failure: "invalid"; detail: string };

export const remotePictureChannels = {
  /** 读一次：我的图 + 本机存着的同事的图 */
  get: "remote-picture:get",
  /** 换我的图：入参是已经裁成方、缩好的字节（isPersonPictureBytes） */
  set: "remote-picture:set",
  /** 去掉我的图（回到首字） */
  clear: "remote-picture:clear",
} as const;

export const remotePicturePushChannels = {
  /** 图变了（我的、或从互联电脑取到了同事新的图）：载荷是整份 PersonPictures，推给所有窗口 */
  changed: "remote-picture:changed",
} as const;
