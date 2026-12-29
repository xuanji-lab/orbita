/**
 * 本机的小账本（一份 JSON 对象）怎么读：
 * - 没有这个文件 = 空的；
 * - 文件在、读不出来（权限、是个目录……）= 抛错。调用方这一次什么都不写：读不到不等于用户没有，写回去就把原件盖掉了；
 * - 读出来不是 JSON 对象（手改坏了、磁盘坏了）= 原样留一份在旁边（`<文件名>.damaged-<UTC 时刻>-<内容哈希>`，
 *   同样的坏内容只留一份），日志里说一次，再当空的开始。留不下这一份就抛错，同上不写。
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isNotFound } from "./fs-errors.ts";

export type StoreFileRead =
  | { state: "missing" }
  | { state: "ok"; value: Record<string, unknown>; text: string }
  | { state: "damaged"; keptAs: string; text: string };

export interface StoreFileOptions {
  log?: (message: string) => void;
  now?: () => number;
}

const DAMAGED_INFIX = ".damaged-";

/** 进程内说过的：同一份坏内容每 5 秒读一次也只说一次 */
const announced = new Set<string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stampOf(at: number): string {
  return new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
}

export async function readStoreFile(path: string, options: StoreFileOptions = {}): Promise<StoreFileRead> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (isNotFound(error)) return { state: "missing" };
    throw error;
  }
  const text = bytes.toString("utf8");
  try {
    const value: unknown = JSON.parse(text);
    if (isRecord(value)) return { state: "ok", value, text };
  } catch {
    // 不是 JSON：同下
  }
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const keptAs = await keepDamaged(path, bytes, hash, (options.now ?? Date.now)());
  const key = `${path}\0${hash}`;
  if (!announced.has(key)) {
    announced.add(key);
    (options.log ?? console.warn)(`[store] ${basename(path)} 不是一份能读的 JSON，原件留在 ${keptAs}，这份账按空的开始`);
  }
  return { state: "damaged", keptAs, text };
}

/** 一份读得出、却要被盖掉的原件（里面有读不出的条目）：同样的名字留在旁边，同样的内容只留一份 */
export async function keepStoreFileCopy(path: string, text: string, now: number = Date.now()): Promise<string> {
  const bytes = Buffer.from(text, "utf8");
  return keepDamaged(path, bytes, createHash("sha256").update(bytes).digest("hex").slice(0, 12), now);
}

async function keepDamaged(path: string, bytes: Buffer, hash: string, now: number): Promise<string> {
  const dir = dirname(path);
  const prefix = `${basename(path)}${DAMAGED_INFIX}`;
  const known = (await readdir(dir)).find((name) => name.startsWith(prefix) && name.endsWith(`-${hash}`));
  if (known !== undefined) return join(dir, known);
  const target = join(dir, `${prefix}${stampOf(now)}-${hash}`);
  const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
    await chmod(temp, 0o600);
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  return target;
}
