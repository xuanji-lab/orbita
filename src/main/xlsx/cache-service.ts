/**
 * 公式缓存 worker 的主进程一侧：一条常驻线程 + 按 id 对号，带总超时、堆上限与崩溃重建。
 *
 * 与 `xlsx/service.ts` 同一个思路，但**单独一条线程**：xlsx 解析 / 写回那条线程忙时，
 * 公式缓存不该排在它后面；公式缓存崩了 / 超时也只丢自己这一条，下一次请求重建（P0-5）。
 *
 * 线程入口是打包产物 `out/main/cache-worker.js`（与 `xlsx-worker` 同目录）。
 */
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  MAX_CACHED_CELLS,
  type FormulaCacheApply,
  type FormulaCacheEngine,
  type FormulaCacheFingerprint,
  type FormulaCacheScan,
} from "./cache-types.ts";

/** 一次扫描或写回的总时限。50 MB 的工作簿实测远小于此；到点就丢线程（P0-5） */
export const FORMULA_CACHE_TIMEOUT_MS = 30_000;

/** 公式缓存线程的堆上限（MB）：正常工作簿用不到；撞上就说明是病态文件 / 构造包 */
export const FORMULA_CACHE_WORKER_HEAP_MB = 512;

/** worker 的一条请求 */
export type FormulaCacheWorkerRequest =
  | { id: number; kind: "scan"; path: string; maxCells: number }
  | {
      id: number;
      kind: "apply";
      path: string;
      fingerprint: FormulaCacheFingerprint;
      values: [string, string][];
      maxCells: number;
    };

/** worker 的回执 */
export type FormulaCacheWorkerReply =
  | { id: number; ok: true; kind: "scan"; scan: FormulaCacheScan }
  | { id: number; ok: true; kind: "apply"; apply: FormulaCacheApply }
  | { id: number; ok: false; error: string };

interface PendingRequest {
  settle: (reply: Extract<FormulaCacheWorkerReply, { ok: true }>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface FormulaCacheWorkerOptions {
  /** 测试注入：换掉真线程（源码直跑时用） */
  entry?: () => Worker;
  timeoutMs?: number;
  heapMb?: number;
}

const failMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export class FormulaCacheWorker implements FormulaCacheEngine {
  private readonly options: FormulaCacheWorkerOptions;
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(options: FormulaCacheWorkerOptions = {}) {
    this.options = options;
  }

  scan(path: string, maxCells: number = MAX_CACHED_CELLS): Promise<FormulaCacheScan> {
    return this.post(
      (id) => ({ id, kind: "scan", path, maxCells }),
      (reply) => (reply.kind === "scan" ? reply.scan : undefined),
      "扫描",
    );
  }

  apply(
    path: string,
    fingerprint: FormulaCacheFingerprint,
    values: ReadonlyMap<string, string>,
    maxCells: number = MAX_CACHED_CELLS,
  ): Promise<FormulaCacheApply> {
    return this.post(
      (id) => ({ id, kind: "apply", path, fingerprint, values: [...values.entries()], maxCells }),
      (reply) => (reply.kind === "apply" ? reply.apply : undefined),
      "写回",
    );
  }

  /** 收尾（应用退出 / 测试）：丢掉线程并把在途请求拒掉 */
  dispose(): void {
    const target = this.worker;
    this.worker = null;
    if (target !== null) void target.terminate();
    this.failPending("formula cache worker disposed");
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? FORMULA_CACHE_TIMEOUT_MS;
  }

  private createWorker(): Worker {
    if (this.options.entry !== undefined) return this.options.entry();
    if (typeof __dirname !== "string") {
      throw new Error("formula cache worker entry is unavailable in this runtime");
    }
    return new Worker(join(__dirname, "cache-worker.js"), {
      resourceLimits: { maxOldGenerationSizeMb: this.options.heapMb ?? FORMULA_CACHE_WORKER_HEAP_MB },
    });
  }

  private ensureWorker(): Worker {
    if (this.worker !== null) return this.worker;
    const created = this.createWorker();
    created.on("message", (reply: FormulaCacheWorkerReply) => {
      const request = this.settle(reply.id);
      if (request === undefined) return;
      if (reply.ok) request.settle(reply);
      else request.reject(new Error(reply.error));
    });
    // 只有它还是「当前线程」时才结账：error 之后会重建，旧线程的 exit 不该动新请求
    created.on("error", (cause: Error) => {
      if (this.worker === created) {
        this.worker = null;
        this.failPending(`formula cache worker failed: ${failMessage(cause)}`);
      }
    });
    created.on("exit", (code: number) => {
      if (this.worker === created) {
        this.worker = null;
        this.failPending(`formula cache worker exited (${code})`);
      }
    });
    this.worker = created;
    return created;
  }

  private settle(id: number): PendingRequest | undefined {
    const request = this.pending.get(id);
    if (request === undefined) return undefined;
    this.pending.delete(id);
    clearTimeout(request.timer);
    return request;
  }

  private failPending(reason: string): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private discard(target: Worker): void {
    if (this.worker === target) this.worker = null;
    void target.terminate();
  }

  private post<T>(
    request: (id: number) => FormulaCacheWorkerRequest,
    pick: (reply: Extract<FormulaCacheWorkerReply, { ok: true }>) => T | undefined,
    label: string,
  ): Promise<T> {
    const target = this.ensureWorker();
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.settle(id);
        if (pending === undefined) return;
        this.discard(target);
        this.failPending(`formula cache worker timed out after ${Math.round(this.timeoutMs / 1000)}s`);
        reject(new Error(`${label}超时（${Math.round(this.timeoutMs / 1000)} 秒），已跳过公式缓存`));
      }, this.timeoutMs);
      this.pending.set(id, {
        settle: (reply) => {
          const value = pick(reply);
          if (value === undefined) reject(new Error("formula cache worker 的回执与请求对不上"));
          else resolve(value);
        },
        reject,
        timer,
      });
      target.postMessage(request(id));
    });
  }
}

let shared: FormulaCacheWorker | null = null;

/** 进程内单例：一条公式缓存线程，反复起停反而更贵 */
export function formulaCacheWorker(): FormulaCacheWorker {
  if (shared === null) shared = new FormulaCacheWorker();
  return shared;
}
