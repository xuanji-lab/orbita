/**
 * 外来记录里「东西在哪台电脑上」的说法。没有数据的图块（data 为空串）从两处来：镜像副本上传时就拿掉了（只在主人那台电脑上），
 * 本机的视图缓存不存图（view-cache.ts 标 not-cached，读到互联电脑上的那份就有）——两种要说的话不一样。
 */
import type { Messages } from "../../messages-en.ts";

export type ForeignTranscript =
  /** mine = 我另一台电脑上的；名册里查不到时 owner 为 null */
  | { kind: "mirror"; owner: string | null; mine: boolean }
  | { kind: "cloud"; host: string };

export function foreignWhere(foreign: ForeignTranscript, t: Messages): string {
  if (foreign.kind === "cloud") return t.remoteMirror.whereCloud(foreign.host);
  if (foreign.mine) return t.remoteMirror.whereMine;
  return foreign.owner === null ? t.remoteMirror.whereUnknown : t.remoteMirror.whereOwner(foreign.owner);
}

export const UNCACHED_IMAGE = "not-cached";

export function isUncachedImage(image: object): boolean {
  return Reflect.get(image, "omitted") === UNCACHED_IMAGE;
}

export type MissingImagesText =
  | { kind: "stayed"; count: number; where: string }
  | { kind: "uncached"; count: number; host: string }
  | { kind: "unknown"; count: number };

/** 一处里没有数据的图，合成至多两句：缓存里没存的（等读到就有）与上传时就没传的（只在主人那台电脑上） */
export function missingImagesText(images: readonly object[], foreign: ForeignTranscript | null, t: Messages): MissingImagesText[] {
  const uncached = images.filter(isUncachedImage).length;
  const stayed = images.length - uncached;
  const out: MissingImagesText[] = [];
  if (uncached > 0) out.push(foreign?.kind === "cloud" ? { kind: "uncached", count: uncached, host: foreign.host } : { kind: "unknown", count: uncached });
  if (stayed > 0) out.push(foreign === null ? { kind: "unknown", count: stayed } : { kind: "stayed", count: stayed, where: foreignWhere(foreign, t) });
  return out;
}

