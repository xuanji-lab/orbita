/**
 * 演示文稿导出前的输入准备：读 deck 与读它引用的图片。
 *
 * 独立成纯 node 模块（不 import electron），这样导出的资源校验能被 `node --test` 直接测；
 * `export.ts` 只管渲染 / 打包 / 隐藏窗口。
 *
 * - deck：单份 ≤ DECK_MAX_BYTES，解析前容忍 UTF-8 BOM（只在解析前剥，不改文件）；
 * - 图片：只从演示文稿所在目录读（realpath 之后仍须在目录内，堵 symlink 逃逸）；
 * - 导出资产有总张数与总字节上限，**在 readFile / base64 / 打包前**先按 stat 预检并拒绝；
 * - 每张图片按魔数校验，认不出（文本改名 / 坏图）的不进资源表，导出时画占位框。
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { readImageInfo } from "../../shared/image-size.ts";
import { DECK_MAX_BYTES, parseDeck, type Deck } from "../../shared/slides.ts";
import { realpathInside } from "../path-boundary.ts";
import { ASSET_MAX_BYTES } from "./assets.ts";
import type { PptxAsset } from "./pptx.ts";

/** 一次导出最多引用多少张不同的图片 */
export const MAX_EXPORT_ASSET_COUNT = 64;
/** 一次导出所有图片的总字节上限（读取 / base64 之前就按 stat 预检） */
export const MAX_EXPORT_ASSET_TOTAL_BYTES = 64 * 1024 * 1024;

export async function loadDeck(realPath: string): Promise<Deck> {
  const info = await stat(realPath);
  if (info.size > DECK_MAX_BYTES) throw new Error(`演示文稿文件太大（${info.size} 字节）`);
  return parseDeck(await readFile(realPath, "utf8")).deck;
}

/** deck 里引用到的全部图片路径（去重、保持出现顺序） */
function imageSources(deck: Deck): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const slide of deck.slides) {
    for (const element of slide.elements) {
      if (element.kind !== "image" || seen.has(element.src)) continue;
      seen.add(element.src);
      out.push(element.src);
    }
  }
  return out;
}

function totalTooLarge(totalBytes: number): Error {
  return new Error(
    `演示文稿图片总大小超出上限（${Math.round(totalBytes / 1024 / 1024)} MB，上限 ${MAX_EXPORT_ASSET_TOTAL_BYTES / 1024 / 1024} MB），无法导出`,
  );
}

/**
 * 读 deck 里引用到的全部图片。
 * 读不到 / 越界 / 单张超 30 MB / 不是支持的图片都不进表（导出时画占位，不让一张坏图拦住整份导出）；
 * 但总张数或总字节超上限是整份导出拒绝——上限检查只做 stat，不把几百 MB 读进内存。
 */
export async function loadAssets(deck: Deck, deckDir: string): Promise<Map<string, PptxAsset>> {
  const sources = imageSources(deck);
  if (sources.length > MAX_EXPORT_ASSET_COUNT) {
    throw new Error(`演示文稿引用的图片太多（${sources.length} 张，上限 ${MAX_EXPORT_ASSET_COUNT} 张），无法导出`);
  }

  const candidates: { src: string; real: string }[] = [];
  let totalBytes = 0;
  for (const src of sources) {
    const real = await realpathInside(join(deckDir, src), [deckDir]);
    if (real === null) continue;
    try {
      const info = await stat(real);
      if (!info.isFile() || info.size > ASSET_MAX_BYTES) continue;
      totalBytes += info.size;
      candidates.push({ src, real });
    } catch {
      // 读不了：当没有
    }
  }
  if (totalBytes > MAX_EXPORT_ASSET_TOTAL_BYTES) throw totalTooLarge(totalBytes);

  const assets = new Map<string, PptxAsset>();
  let readBytes = 0;
  for (const candidate of candidates) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(candidate.real));
    } catch {
      continue; // 读不了：当没有
    }
    if (bytes.length > ASSET_MAX_BYTES) continue;
    const info = readImageInfo(bytes);
    if (info === null) continue; // 魔数不对（文本改名 / 坏图）：不进 PPTX / HTML
    readBytes += bytes.length;
    if (readBytes > MAX_EXPORT_ASSET_TOTAL_BYTES) throw totalTooLarge(readBytes);
    assets.set(candidate.src, { bytes, info });
  }
  return assets;
}
