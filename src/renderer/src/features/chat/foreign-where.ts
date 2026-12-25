/**
 * data 为空串的图块有两个来源，说法不同：镜像副本上传时拿掉的（图只在主人那台电脑上），
 * 与本机视图缓存不存的（view-cache.ts 标 not-cached，读到互联电脑上的那份就有）。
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

export function missingImagesText(images: readonly object[], foreign: ForeignTranscript | null, t: Messages): MissingImagesText[] {
  const uncached = images.filter(isUncachedImage).length;
  const stayed = images.length - uncached;
  const out: MissingImagesText[] = [];
  if (uncached > 0) out.push(foreign?.kind === "cloud" ? { kind: "uncached", count: uncached, host: foreign.host } : { kind: "unknown", count: uncached });
  if (stayed > 0) out.push(foreign === null ? { kind: "unknown", count: stayed } : { kind: "stayed", count: stayed, where: foreignWhere(foreign, t) });
  return out;
}

