/**
 * Office 渲染的缓存、在途合并与全局并发闸（纯模块，不 import electron，可被 node --test 直接加载）。
 *
 * 为什么要有这一层：`view html` 一次是 0.3–13 s 的子进程（.NET 冷启动 + Defender 扫描）。
 * 面板每次重挂 / 重拉都重跑一遍，既慢又可能把多个 officecli 同时拉起来抢 CPU。
 *
 * 纪律：
 *   - 缓存键含 **realpath + mtime + size + 内容 sha256 + OfficeCLI 版本**：任一分量变化都会
 *     落到新键上。仅靠 mtime/size 不够：同一 OS tick 内等长改写（Word 保存 / 脚本覆写）
 *     可能 stat 完全不变，此时内容 sha256 能兜住；
 *   - 编辑 / 回退 / 通知另有显式失效（见 service.ts），防止失效代数之外还撞回旧条目；
 *   - 条目数与总字节双上限，LRU 淘汰；单条超过字节上限直接不缓存（内存有界）；
 *   - 只缓存成功的 HTML：失败 / 超时（被取消）不进缓存；
 *   - 全局同时最多 2 个渲染子进程，同文件同键在途合并成一次。
 */

/** 缓存条目上限（一份 HTML 通常几百 KB 到 8 MB） */
export const OFFICE_RENDER_CACHE_MAX_ENTRIES = 32;
/** 缓存总字节上限（64 MB，约 8 份上限大小的 HTML，留出浮动余量） */
export const OFFICE_RENDER_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** 全局同时最多跑几个渲染子进程 */
export const OFFICE_RENDER_CONCURRENCY = 2;

export interface RenderCacheIdentity {
  realPath: string;
  /** 纳秒级 mtime（BigInt 转字符串，保留精度） */
  mtimeNs: string;
  /** 文件字节数（BigInt 转字符串） */
  size: string;
  /** 文件内容 sha256（小写 hex）：同 tick / 等长改写的兜底指纹 */
  contentHash: string;
  /** OfficeCLI `--version` 解析出的版本 */
  version: string;
}

/** 缓存键：五个分量缺一不可（任一变都必须 miss） */
export function renderCacheKey(identity: RenderCacheIdentity): string {
  return [identity.realPath, identity.mtimeNs, identity.size, identity.contentHash, identity.version].join("\u0000");
}

interface CacheEntry {
  file: string;
  html: string;
  bytes: number;
}

export interface OfficeRenderCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

/** 有界的 LRU 渲染缓存：按插入序淘汰最旧，命中时移到最新 */
export class OfficeRenderCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, CacheEntry>();
  private total = 0;

  constructor(options: OfficeRenderCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? OFFICE_RENDER_CACHE_MAX_ENTRIES;
    const maxBytes = options.maxBytes ?? OFFICE_RENDER_CACHE_MAX_BYTES;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new RangeError("maxEntries must be a positive integer");
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes must be a positive integer");
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.total;
  }

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    // 命中即刷新：删了重插到 Map 尾部（最新）
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.html;
  }

  /**
   * 写入一条缓存。返回是否真的存下（单条超字节上限 / 空 HTML 不存）。
   * 超出条目数或字节预算时从最旧开始淘汰，直到满足两条上限。
   */
  set(key: string, file: string, html: string): boolean {
    const bytes = Buffer.byteLength(html, "utf8");
    this.remove(key);
    if (bytes === 0 || bytes > this.maxBytes) return false;
    this.entries.set(key, { file, html, bytes });
    this.total += bytes;
    this.evict();
    return true;
  }

  /** 某份文件的所有缓存条目（不分 mtime / 版本）全部失效；返回删掉几条 */
  invalidateFile(file: string): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.file !== file) continue;
      this.entries.delete(key);
      this.total -= entry.bytes;
      removed += 1;
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.total = 0;
  }

  private remove(key: string): void {
    const existing = this.entries.get(key);
    if (existing === undefined) return;
    this.entries.delete(key);
    this.total -= existing.bytes;
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries || this.total > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.remove(oldest.value);
    }
  }
}

/**
 * 简单 FIFO 并发闸：同时最多 `max` 个任务，slot 释放后按排队顺序补位。
 * 任务同步抛错 / 异步 reject 都会释放 slot，不会把闸卡死。
 */
export class ConcurrencyLimiter {
  private readonly max: number;
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError("max must be a positive integer");
    this.max = max;
  }

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.waiters.length;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.active += 1;
        void (async () => {
          try {
            const result = await task();
            this.release();
            resolve(result);
          } catch (error) {
            this.release();
            reject(error);
          }
        })();
      };
      if (this.active < this.max) start();
      else this.waiters.push(start);
    });
  }

  /** 先释放 slot 再兑现调用方的 promise，保证 await 返回时并发额度已经还回去了 */
  private release(): void {
    this.active -= 1;
    this.drain();
  }

  private drain(): void {
    while (this.active < this.max && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next === undefined) return;
      next();
    }
  }
}
