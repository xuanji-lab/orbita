/**
 * 旧 Marp `.md` 演示文稿 → 新 `.slides.json` 的文件落盘（纯 node，不 import electron，便于单测）。
 *
 * 旧实现先用 `open(candidate, "wx")` 占住目标名再写内容：中途失败就留下 0 字节 / 半截的
 * `.slides.json`。现在的顺序是：
 * - 每个「目录 + 文件名主干」一把内存锁：pickFreeTarget → 资产准备 → JSON 发布串行，避免同进程
 *   并发转换各自选中同一个目标、再互相踩 assets；
 * - 图片先写进本次转换独有的 staging assets（`.marp-stage-*.assets`），deck JSON 仍引用正常的
 *   `<名字>.assets/`；
 * - 完整 JSON 先写同目录临时文件，再用硬链接**独占发布**到目标名（EEXIST 绝不覆盖已有文件）；
 * - 发布失败只清本次 staging 与「自己新建且目标仍不存在」的最终 assets；EEXIST 说明别人可能已经
 *   发布并正在引用共享 assets，**绝不删除**那些资产。已有目标文件原样保留。
 */
import { randomBytes } from "node:crypto";
import { link, open, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { SlidesConverted } from "../../shared/slides-export.ts";
import { collectMarpImages, marpToDeck, type ConvertedImage } from "../../shared/slides-marp.ts";
import { assetsDirName, serializeDeck } from "../../shared/slides.ts";
import { errorCode } from "../fs-errors.ts";
import { realpathInside } from "../path-boundary.ts";
import { saveAssetBytes } from "./assets.ts";

export interface ConvertMarpDeps {
  /** 测试用：注入发布步骤以便验证失败清理 / EEXIST；生产不传 */
  writeDeck?: (target: string, bytes: Uint8Array) => Promise<void>;
}

interface PreparedImage {
  /** 原 `.md` 里写的路径，重建 deck 时按它回填 */
  original: string;
  /** staging 里的安全文件名（最终 assets 也用它，冲突时 saveAssetBytes 会加摘要后缀） */
  file: string;
  bytes: Uint8Array;
  width: number;
  height: number;
}

/** 同一目录 + 文件名主干的转换串行执行（pickFreeTarget 起就进锁，避免选中同一目标） */
const targetLocks = new Map<string, Promise<void>>();

function withTargetLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = targetLocks.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  targetLocks.set(key, settled);
  void settled.finally(() => {
    if (targetLocks.get(key) === settled) targetLocks.delete(key);
  });
  return next;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function pickFreeTarget(dir: string, stem: string): Promise<string> {
  for (let n = 1; n < 1000; n += 1) {
    const candidate = join(dir, `${n === 1 ? stem : `${stem} ${n}`}.slides.json`);
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new Error("同名演示文稿太多，换个名字再转");
}

/**
 * 独占发布：临时文件写完后再 `link` 到目标名（同目录同卷，原子且不覆盖已有目标）。
 * 不支持的 FS 退回到 `open(target, "wx")` 写入，失败时删掉可能留下的半截目标。
 */
export async function writeNewDeckExclusive(target: string, bytes: Uint8Array): Promise<void> {
  const dir = dirname(target);
  const temp = join(dir, `.${basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    try {
      await link(temp, target);
      return;
    } catch (cause) {
      const code = errorCode(cause);
      if (code === "EEXIST") throw cause;
      if (code !== "EPERM" && code !== "ENOSYS" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "EINVAL") throw cause;
    }
    const handle = await open(target, "wx");
    try {
      await handle.writeFile(bytes);
    } catch (cause) {
      await handle.close().catch(() => undefined);
      await unlink(target).catch(() => undefined);
      throw cause;
    }
    await handle.close();
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

/** 把源 `.md` 引用的图片先落到本次转换独有的 staging assets，避免占用最终 `<目标>.assets` */
async function prepareImages(text: string, dir: string, allowed: readonly string[], stageDeckPath: string): Promise<PreparedImage[]> {
  const prepared: PreparedImage[] = [];
  for (const src of collectMarpImages(text)) {
    const path = resolve(isAbsolute(src) ? src : join(dir, src));
    const real = await realpathInside(path, allowed);
    if (real === null) continue; // 找不到 / 在工作区外：转换结果里留一行文字说明
    try {
      const bytes = new Uint8Array(await readFile(real));
      const saved = await saveAssetBytes(stageDeckPath, basename(real), bytes);
      prepared.push({ original: src, file: basename(saved.src), bytes, width: saved.info.width, height: saved.info.height });
    } catch {
      // 不是图片 / 太大：同上
    }
  }
  return prepared;
}

/** 把 staging 里的图片落到目标 deck 的 assets；返回「原路径 → 最终相对路径」 */
async function materializeAssets(target: string, prepared: readonly PreparedImage[]): Promise<Map<string, ConvertedImage>> {
  const images = new Map<string, ConvertedImage>();
  for (const image of prepared) {
    try {
      const saved = await saveAssetBytes(target, image.file, image.bytes);
      images.set(image.original, { src: saved.src, width: saved.info.width, height: saved.info.height });
    } catch {
      // 单张失败：这一处退回「图片未找到」文字说明，其余照常导
    }
  }
  return images;
}

/** 把一份已解析路径的 Marp `.md` 转成同目录的新 `.slides.json`（不覆盖已有文件） */
export async function convertMarpFile(source: string, allowed: readonly string[], deps: ConvertMarpDeps = {}): Promise<SlidesConverted> {
  if (!/\.md$/i.test(source)) throw new Error("只能转换 .md 演示文稿");
  const text = await readFile(source, "utf8");
  const stem = basename(source).replace(/\.md$/i, "");
  const dir = dirname(source);
  const writeDeck = deps.writeDeck ?? writeNewDeckExclusive;

  return withTargetLock(join(dir, stem), async () => {
    const stageDeckPath = join(dir, `.marp-stage-${randomBytes(6).toString("hex")}.slides.json`);
    const stageDir = join(dir, assetsDirName(stageDeckPath));
    try {
      const prepared = await prepareImages(text, dir, allowed, stageDeckPath);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const target = await pickFreeTarget(dir, stem);
        const assetsDir = join(dir, assetsDirName(target));
        const assetsExisted = await pathExists(assetsDir);
        const images = await materializeAssets(target, prepared);
        const deck = marpToDeck(text, stem, images);
        const bytes = Buffer.from(serializeDeck(deck), "utf8");
        try {
          await writeDeck(target, bytes);
          return { path: target, pages: deck.slides.length };
        } catch (cause) {
          const conflict = errorCode(cause) === "EEXIST";
          // 发布时 EEXIST：目标已被别人成功发布，assets 可能正被那份 JSON 引用——绝不删除。
          // 其它失败：只有「目标仍不存在」且 assets 目录是本次新建时才回收，避免删到用户 / 别人的文件。
          if (!conflict && !assetsExisted && !(await pathExists(target))) {
            await rm(assetsDir, { recursive: true, force: true }).catch(() => undefined);
          }
          if (conflict) continue; // 恰好被别人占了名字：换下一个候选
          throw cause;
        }
      }
      throw new Error("同名演示文稿太多，换个名字再转");
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
