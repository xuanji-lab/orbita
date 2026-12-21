/**
 * docx 保存的调度器 —— 纯模块（无 React、无 IPC），`node --test` 直接可测。
 *
 * 它解决的是同一个问题的两个面：
 *
 * 1. **合并**。原来 DocxView 用一条 promise 链串行化保存：写盘慢的时候，自动保存、
 *    Ctrl+S、切走 flush 会各自往链上挂一轮，链越长，越可能在用户已经停手之后还在
 *    反复序列化 / 写盘（评审：持续编辑期间每个保存完成后又立刻整份保存一次）。
 *    这里只有两种状态：**至多一次在跑**，以及**至多一个尾随**。在跑的时候又来改动，
 *    只置一个尾随位，不排队任意多次。
 * 2. **退避**。写盘失败（EPERM / EBUSY / 磁盘忙）按 1 s、2 s、4 s、8 s、8 s 重试，
 *    最多再试 5 次；成功一次就归零。原来的固定 5 s 会在失败期间一直猛刷，也把
 *    「失败」在界面上刷成一种常态。
 *
 * 尾随的时机：自动保存期间又改了，**不**在当前这一轮结束后立刻再跑一次——那等于
 * 用户还在打字就每隔一个写盘时长整份保存一次。尾随等 debounce（停手 1.5 s）；
 * 只有 Ctrl+S / 切走这种明确要求「现在就存」的请求才把尾随升级成立刻执行。
 *
 * 消费方见 DocxView：`markDirty` 接引擎的改动事件，`requestSave` 接 Ctrl+S / 切走 flush，
 * 真正的序列化 / 写盘 / 闸门 / 冲突判定仍留在视图里（`run` 只跑一次尝试）。
 */
import {
  DOCX_AUTOSAVE_DELAY_MS,
  DOCX_AUTOSAVE_RETRY_BASE_MS,
  DOCX_AUTOSAVE_RETRY_LIMIT,
  DOCX_AUTOSAVE_RETRY_MAX_MS,
} from "../../../../shared/docx.ts";
import type { DocxFlushOutcome } from "./docx-flush.ts";

/** 计时器接口：浏览器传 window.setTimeout；测试注入假表，按毫秒数断言退避序列 */
export interface DocxSaveTimerApi {
  setTimeout: (fn: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
}

export interface DocxSaveSchedulerOptions {
  /** 一次保存尝试（内部已含闸门 / 序列化 / 写盘 / 冲突判定）；抛错按 failed 收场 */
  run: () => Promise<DocxFlushOutcome>;
  timer: DocxSaveTimerApi;
  /** 停手多久后自动保存 */
  debounceMs?: number;
  /** 退避基数、单次上限、重试次数上限 */
  retryBaseMs?: number;
  retryMaxMs?: number;
  retryLimit?: number;
}

/** 保存期间又有改动（deferred）或又有人要保存（immediate）：最多一个尾随 */
type DocxSaveTrailing = "none" | "deferred" | "immediate";

export interface DocxSaveScheduler {
  /** 编辑发生：停手 debounceMs（失败状态下按退避）后自动保存；在跑时只置尾随 */
  markDirty: () => void;
  /**
   * 立刻保存（Ctrl+S / 切走 flush）。在跑时合并成一个「立刻执行的尾随」，
   * 返回的 promise 在**那一次尾随**结算时给出结果；空闲时直接开跑。
   */
  requestSave: () => Promise<DocxFlushOutcome>;
  /** 卸载：清掉计时器，挂着的等待者按失败收场（在跑的那一次不回滚） */
  dispose: () => void;
}

/** 第 attempt 次重试前的等待（attempt 从 1 起）：base × 2^(attempt-1)，封顶 max */
export function docxRetryDelay(
  attempt: number,
  baseMs: number = DOCX_AUTOSAVE_RETRY_BASE_MS,
  maxMs: number = DOCX_AUTOSAVE_RETRY_MAX_MS,
): number {
  const safe = Math.max(1, Math.floor(attempt));
  return Math.min(baseMs * 2 ** (safe - 1), maxMs);
}

export function createDocxSaveScheduler(options: DocxSaveSchedulerOptions): DocxSaveScheduler {
  const { run, timer } = options;
  const debounceMs = options.debounceMs ?? DOCX_AUTOSAVE_DELAY_MS;
  const retryBaseMs = options.retryBaseMs ?? DOCX_AUTOSAVE_RETRY_BASE_MS;
  const retryMaxMs = options.retryMaxMs ?? DOCX_AUTOSAVE_RETRY_MAX_MS;
  const retryLimit = options.retryLimit ?? DOCX_AUTOSAVE_RETRY_LIMIT;

  let timerId: number | null = null;
  let inFlight = false;
  let trailing: DocxSaveTrailing = "none";
  let failures = 0;
  let disposed = false;
  /**
   * 保存期间又来的「要现在保存」的调用方：由**下一轮**（尾随 / 重试）结算。
   * 在跑的这一轮开始时就取走上一轮攒下的那批，本轮结算时一起回答。
   */
  let waiters: Array<(outcome: DocxFlushOutcome) => void> = [];

  const clearTimer = (): void => {
    if (timerId !== null) {
      timer.clearTimeout(timerId);
      timerId = null;
    }
  };

  const schedule = (ms: number): void => {
    clearTimer();
    timerId = timer.setTimeout(() => {
      timerId = null;
      if (!disposed) void startRun();
    }, ms);
  };

  const settle = (outcome: DocxFlushOutcome, answered: Array<(outcome: DocxFlushOutcome) => void>): void => {
    inFlight = false;
    if (disposed) {
      trailing = "none";
      for (const waiter of answered) waiter(outcome);
      return;
    }
    if (outcome.ok) {
      failures = 0;
      const mode = trailing;
      trailing = "none";
      if (mode === "immediate") {
        startRun();
      } else if (mode === "deferred") {
        schedule(debounceMs);
      }
    } else {
      let retry = false;
      if (outcome.reason === "failed") {
        failures += 1;
        retry = failures <= retryLimit;
      }
      trailing = "none";
      if (retry) {
        // 退避期间用户又改了：markDirty 会按同一档退避重排，而不是退回 1.5 s 猛刷
        schedule(docxRetryDelay(failures, retryBaseMs, retryMaxMs));
      } else {
        // 没有下一轮了：这次保存期间攒下的请求不能一直挂着
        const queued = waiters;
        waiters = [];
        for (const waiter of queued) waiter(outcome);
      }
    }
    for (const waiter of answered) waiter(outcome);
  };

  const startRun = (): Promise<DocxFlushOutcome> => {
    clearTimer();
    inFlight = true;
    // 上一轮期间攒下的「要现在保存」：这一轮就是他们等的尾随
    const answered = waiters;
    waiters = [];
    const attempt = (async (): Promise<DocxFlushOutcome> => {
      let outcome: DocxFlushOutcome;
      try {
        outcome = await run();
      } catch {
        // run 自己不该抛（写盘失败是值不是异常），兜底也不能让调度器卡在 saving
        outcome = { ok: false, reason: "failed" };
      }
      settle(outcome, answered);
      return outcome;
    })();
    return attempt;
  };

  const markDirty = (): void => {
    if (disposed) return;
    if (inFlight) {
      // 保存期间继续打字：最多一个尾随，等这一轮结束后按 debounce 跑
      if (trailing === "none") trailing = "deferred";
      return;
    }
    if (failures > 0) {
      // 失败还没恢复：新改动也守退避（否则持续输入会把失败刷成每 1.5 s 一次）
      schedule(docxRetryDelay(Math.min(failures, retryLimit), retryBaseMs, retryMaxMs));
      return;
    }
    schedule(debounceMs);
  };

  const requestSave = (): Promise<DocxFlushOutcome> => {
    if (disposed) return Promise.resolve({ ok: false, reason: "failed" });
    clearTimer();
    if (inFlight) {
      // 明确要求「现在就存」：尾随升级为立刻执行；多个请求共享同一次尾随
      trailing = "immediate";
      return new Promise<DocxFlushOutcome>((resolve) => {
        waiters.push(resolve);
      });
    }
    return startRun();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearTimer();
    const queued = waiters;
    waiters = [];
    for (const waiter of queued) waiter({ ok: false, reason: "failed" });
  };

  return { markDirty, requestSave, dispose };
}
