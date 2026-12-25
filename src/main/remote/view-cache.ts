/**
 * 不存原始行、不存游标：缓存只用来首屏，视图照旧从头向互联电脑读一遍，第一推是整份 reset、把缓存整份换成真的——
 * 被回退 / 换代 / 截短 / 替换过都不会出现「缓存后面接上不相干的行」。缓存里没有图片数据。
 *
 * 文件名 = 互联电脑 id 的摘要 - 目录的摘要 - 整个键的摘要：移除一台互联电脑 / 一个共享工作区时按前缀删，不必逐个解析。
 * 文件里也存着完整的键，读时比对（摘要撞上也不会串）。读到坏的一律删掉、当没有。
 *
 * 单条序列化超过 48 MiB 不缓存：再大的会话本机解析缓存本身就要半秒以上，首屏收益不大。
 * 助手每个工作区至多列 500 条：到了上限的工作区不按名单删（没列出来的不等于不在）。
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteReadResult, RemoteRecord, RemoteUserAuthor } from "../../shared/remote-sessions.ts";
import { writeTextAtomic } from "../atomic-write.ts";
import { recordFromMirrorLine } from "./mirror-read.ts";

/** 缓存文件的格式版本：改了存的东西就加一，旧的一律当坏的删掉 */
const VERSION = 2;

const MiB = 1024 * 1024;

export interface ViewCacheKey {
  /** fixture 下用主机名 */
  hostId: string;
  dir: string;
  sessionId: string;
  /** 镜像副本的关联 id；互联电脑上的 Claude Code 会话是 null */
  linkId: string | null;
}

export interface ViewCacheOptions {
  dir: string;
  debounceMs?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
}

type OkResult = Extract<RemoteReadResult, { ok: true }>;

interface Live {
  key: ViewCacheKey;
  records: RemoteRecord[];
  authors: Map<string, RemoteUserAuthor["author"]>;
  confirmedAt: number;
  /** 盘上那份比内存旧（内容或确认时刻变过） */
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function digest(text: string, length: number): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

function sameKey(a: unknown, b: ViewCacheKey): boolean {
  if (typeof a !== "object" || a === null) return false;
  return (
    Reflect.get(a, "hostId") === b.hostId &&
    Reflect.get(a, "dir") === b.dir &&
    Reflect.get(a, "sessionId") === b.sessionId &&
    Reflect.get(a, "linkId") === b.linkId
  );
}

/** 与副本里上传时拿掉的图（not-synced）分开标：界面据此说「读到就有」，而不是「图在主人那台电脑上」 */
const IMAGE_NOT_CACHED = "not-cached";

function withoutImageData(record: RemoteRecord): RemoteRecord {
  const content: unknown = Reflect.get(record, "content");
  if (!Array.isArray(content) || !content.some((block) => isImageWithData(block))) return record;
  const stripped = content.map((block: unknown) =>
    isImageWithData(block) ? { type: "image", data: "", mimeType: String(Reflect.get(block, "mimeType")), omitted: IMAGE_NOT_CACHED } : block,
  );
  return { ...record, content: stripped } as RemoteRecord;
}

function isImageWithData(block: unknown): block is object {
  return typeof block === "object" && block !== null && Reflect.get(block, "type") === "image" && Reflect.get(block, "data") !== "";
}

function isAuthor(value: unknown): value is RemoteUserAuthor {
  if (typeof value !== "object" || value === null || typeof Reflect.get(value, "recordId") !== "string") return false;
  const author: unknown = Reflect.get(value, "author");
  if (author === null) return true;
  return typeof author === "object" && author !== null && typeof Reflect.get(author, "id") === "string" && typeof Reflect.get(author, "name") === "string";
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class ViewCache {
  private readonly dir: string;
  private readonly debounceMs: number;
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;
  private readonly live = new Map<string, Live>();
  /** 文件名 → 在写的那一次（读同一条先等它写完，不读到上一份） */
  private readonly writing = new Map<string, Promise<void>>();

  constructor(options: ViewCacheOptions) {
    this.dir = options.dir;
    this.debounceMs = options.debounceMs ?? 2000;
    this.maxEntryBytes = options.maxEntryBytes ?? 48 * MiB;
    this.maxTotalBytes = options.maxTotalBytes ?? 256 * MiB;
    this.now = options.now ?? (() => Date.now());
  }

  private fileOf(key: ViewCacheKey): string {
    const whole = JSON.stringify([key.hostId, key.dir, key.sessionId, key.linkId]);
    return `${digest(key.hostId, 16)}-${digest(key.dir, 16)}-${digest(whole, 32)}.json`;
  }

  /** 读到就摸一下文件时间：淘汰按「最近打开」 */
  async load(key: ViewCacheKey): Promise<OkResult | null> {
    const file = this.fileOf(key);
    await this.writing.get(file);
    const path = join(this.dir, file);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (!isNotFound(error)) console.warn(`[remote] view cache read failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const entry = this.parse(text, key);
    if (entry === null) {
      await unlink(path).catch(() => undefined);
      return null;
    }
    const at = new Date(this.now());
    await utimes(path, at, at).catch(() => undefined);
    return {
      ok: true,
      records: entry.records,
      authors: entry.authors,
      reset: true,
      cursor: "",
      turn: null,
      turnFailure: null,
      cached: { confirmedAt: entry.confirmedAt },
    };
  }

  private parse(text: string, key: ViewCacheKey): { confirmedAt: number; records: RemoteRecord[]; authors: RemoteUserAuthor[] } | null {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof raw !== "object" || raw === null || Reflect.get(raw, "v") !== VERSION || !sameKey(Reflect.get(raw, "key"), key)) return null;
    const confirmedAt: unknown = Reflect.get(raw, "confirmedAt");
    const rawRecords: unknown = Reflect.get(raw, "records");
    const rawAuthors: unknown = Reflect.get(raw, "authors");
    // 确认时刻：不是正数的当坏的；在将来（时钟往回拨过、写坏了）的按「刚刚」算，不说「将来看到的」
    if (typeof confirmedAt !== "number" || !Number.isFinite(confirmedAt) || confirmedAt <= 0) return null;
    if (!Array.isArray(rawRecords) || !Array.isArray(rawAuthors)) return null;
    const records: RemoteRecord[] = [];
    for (const item of rawRecords) {
      const record = recordFromMirrorLine(JSON.stringify(item));
      if (record === null) return null;
      records.push(record);
    }
    if (!rawAuthors.every(isAuthor)) return null;
    return { confirmedAt: Math.min(confirmedAt, this.now()), records, authors: rawAuthors };
  }

  /**
   * 推给界面的一份读结果：成功的按界面同一套并进内存、记下「互联电脑此刻确认过」，内容变了去抖写盘；
   * 「不在了」（missing）删掉这一条。先显示缓存的那一推（带 cached）不算互联电脑确认，不收。
   * 没有底（这一条在内存里没有、也不是 reset）的增量不收：宁可盘上旧一点，也不存半份
   */
  observe(key: ViewCacheKey, result: RemoteReadResult): void {
    const file = this.fileOf(key);
    if (!result.ok) {
      if (result.failure === "missing") this.remove(file);
      return;
    }
    if (result.cached !== undefined) return;
    let entry = this.live.get(file);
    const changed = result.reset || result.records.length > 0;
    if (result.reset) {
      if (entry !== undefined && entry.timer !== null) clearTimeout(entry.timer);
      entry = { key, records: [...result.records], authors: new Map(), confirmedAt: this.now(), dirty: true, timer: null };
      this.live.set(file, entry);
    } else {
      if (entry === undefined) return;
      const index = new Map(entry.records.map((record, i) => [record.id, i]));
      for (const record of result.records) {
        const at = index.get(record.id);
        if (at === undefined) {
          index.set(record.id, entry.records.length);
          entry.records.push(record);
        } else entry.records[at] = record;
      }
      entry.confirmedAt = this.now();
      entry.dirty = true;
    }
    for (const author of result.authors) entry.authors.set(author.recordId, author.author);
    if (changed) this.schedule(file, entry);
  }

  /** 这条没人看了：还没落盘的（含只是确认时刻往后挪了）现在写，然后放掉内存里的 */
  release(key: ViewCacheKey): void {
    const file = this.fileOf(key);
    const entry = this.live.get(file);
    if (entry === undefined) return;
    this.live.delete(file);
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.dirty) void this.write(file, entry);
  }

  async flush(): Promise<void> {
    for (const [file, entry] of this.live) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.timer = null;
      if (entry.dirty) void this.write(file, entry);
    }
    await Promise.all([...this.writing.values()]);
  }

  async removeHost(hostId: string): Promise<void> {
    await this.removeByPrefix(`${digest(hostId, 16)}-`);
  }

  async removeWorkspace(hostId: string, dir: string): Promise<void> {
    await this.removeByPrefix(`${digest(hostId, 16)}-${digest(dir, 16)}-`);
  }

  /** 到了上限的工作区不动；有人正看着（内存里有）或在写的不动。回删掉的条数 */
  async pruneHost(hostId: string, listing: readonly { dir: string; capped: boolean; keys: readonly ViewCacheKey[] }[]): Promise<number> {
    const prefix = `${digest(hostId, 16)}-`;
    const byDir = new Map(listing.map((workspace) => [digest(workspace.dir, 16), workspace]));
    const keep = new Set(listing.flatMap((workspace) => workspace.keys.map((key) => this.fileOf(key))));
    let removed = 0;
    for (const name of await this.names()) {
      if (!name.startsWith(prefix) || !name.endsWith(".json") || keep.has(name)) continue;
      if (this.live.has(name) || this.writing.has(name)) continue;
      const workspace = byDir.get(name.slice(prefix.length, prefix.length + 16));
      if (workspace !== undefined && workspace.capped) continue;
      await unlink(join(this.dir, name)).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }

  private async removeByPrefix(prefix: string): Promise<void> {
    for (const [file, entry] of this.live) {
      if (!file.startsWith(prefix)) continue;
      if (entry.timer !== null) clearTimeout(entry.timer);
      this.live.delete(file);
    }
    await Promise.all([...this.writing.values()]);
    for (const name of await this.names()) {
      if (name.startsWith(prefix)) await unlink(join(this.dir, name)).catch(() => undefined);
    }
  }

  private remove(file: string): void {
    const entry = this.live.get(file);
    if (entry !== undefined && entry.timer !== null) clearTimeout(entry.timer);
    this.live.delete(file);
    const previous = this.writing.get(file) ?? Promise.resolve();
    const task = previous.then(() => unlink(join(this.dir, file)).catch(() => undefined));
    this.track(file, task);
  }

  private schedule(file: string, entry: Live): void {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.live.get(file) === entry) void this.write(file, entry);
    }, this.debounceMs);
    entry.timer.unref();
  }

  /** 同一条的写排队，不并发 */
  private write(file: string, entry: Live): Promise<void> {
    entry.dirty = false;
    const value = {
      v: VERSION,
      key: entry.key,
      confirmedAt: entry.confirmedAt,
      records: entry.records.map(withoutImageData),
      authors: [...entry.authors].map(([recordId, author]) => ({ recordId, author })),
    };
    const previous = this.writing.get(file) ?? Promise.resolve();
    const task = previous.then(async () => {
      const text = JSON.stringify(value);
      const path = join(this.dir, file);
      if (Buffer.byteLength(text) > this.maxEntryBytes) {
        await unlink(path).catch(() => undefined);
        return;
      }
      try {
        await writeTextAtomic(path, text);
      } catch (error) {
        console.warn(`[remote] view cache write failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      await this.evict(file);
    });
    this.track(file, task);
    return task;
  }

  private track(file: string, task: Promise<void>): void {
    this.writing.set(file, task);
    void task.finally(() => {
      if (this.writing.get(file) === task) this.writing.delete(file);
    });
  }

  private async names(): Promise<string[]> {
    try {
      return await readdir(this.dir);
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  /** 总量超了：按最近打开（mtime）从最久的删起，刚写的那条不删；顺手删掉一分钟前留下的临时文件（写到一半没了的） */
  private async evict(justWritten: string): Promise<void> {
    const entries: { name: string; size: number; at: number }[] = [];
    for (const name of await this.names()) {
      const info = await stat(join(this.dir, name)).catch(() => null);
      if (info === null) continue;
      if (!name.endsWith(".json")) {
        if (name.endsWith(".tmp") && this.now() - info.mtimeMs > 60_000) await unlink(join(this.dir, name)).catch(() => undefined);
        continue;
      }
      entries.push({ name, size: info.size, at: info.mtimeMs });
    }
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    entries.sort((a, b) => a.at - b.at);
    for (const entry of entries) {
      if (total <= this.maxTotalBytes) break;
      if (entry.name === justWritten) continue;
      await unlink(join(this.dir, entry.name)).catch(() => undefined);
      total -= entry.size;
    }
  }
}
