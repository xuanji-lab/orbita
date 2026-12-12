/**
 * 手机读尾部：`tail.load` 的翻页与 `tail.changed` 的推送。
 *
 * - 首页从文件尾读；往更早翻按窗口的「续读点」走，最多 8 个窗口（常规 2 MB），找不到锚点回
 *   `not_found`，绝不从头扫整份。`anchor`（从搜索结果定位到那条）也是同样的 8 个窗口：找到就给
 *   以它开头的一页，找不到同样是 `not_found`。
 *   多个窗口的记录先拼回文件序，再统一折叠回退与过程条目——
 *   不能让一次工具调用串在窗口边界被切成两条。
 * - `rev` 是转录文件的字节数：文件只追加，落一条终态记录就变，跨重启也稳定，不需要另存计数器。
 *   手机只拿它判「变了没有」。推送在终态记录事件后攒 400 ms，再 stat 一次；文件没变不推。
 * - 全局一次只做一份尾部分页，防止多台手机同时翻页把主进程读盘打满。
 *
 * 纯核 + 依赖注入：不 import electron，`node --test` 直测。
 */
import type { AgentEvent } from "../../shared/agent-ipc.ts";
import type { SessionRecord } from "../../shared/session.ts";
import { tailAnchorPageOf, tailEntriesOf, tailPageOf } from "../../shared/mobile-tail.ts";
import { MOBILE_TAIL_PAGE, type TailEntry } from "../../shared/mobile.ts";
import { foldRevertRecords, type TailReadOptions, type TailWindow } from "../session/store.ts";

const MAX_BACK_WINDOWS = 8;
/** 窗口里一条完整行都没有时翻倍重读的上限：单条附图记录可能 1–2 MB，16 MB 足够覆盖 */
const MAX_WINDOW_BYTES = 16 * 1024 * 1024;
const FLUSH_DELAY_MS = 400;
/**
 * 流式增量的合并窗口（毫秒）：50ms = 最多 20 帧/秒。中间帧可以丢，
 * 终态永远以 `tail.changed` + 重拉的 tail 为准。
 */
const DELTA_FLUSH_MS = 50;

export interface TailsDeps {
  tailWindow(id: string, options: TailReadOptions): Promise<TailWindow | null>;
  /** 只 stat、不读内容；推送前拿文件大小当 rev */
  tailStat(id: string): Promise<{ size: number; mtimeMs: number } | null>;
}

export interface TailPage {
  entries: TailEntry[];
  hasMore: boolean;
  rev: number;
}

interface Watch {
  send(sessionId: string, rev: number): void;
  /** 流式增量（能力位 `tail.stream`）；不给就是不收这条会话的增量 */
  delta?: (sessionId: string, messageId: string, seq: number, delta: string) => void;
}

/** 一条正在流式输出的回答在当前合并窗口里攒下的东西 */
interface StreamState {
  messageId: string;
  /** 已发出的增量帧数（下一条的 seq） */
  seq: number;
  pending: string;
  timer: ReturnType<typeof setTimeout> | null;
}

export class MobileTails {
  private readonly deps: TailsDeps;
  private readonly revs = new Map<string, number>();
  private readonly dirty = new Set<string>();
  private readonly watches = new Map<string, Set<Watch>>();
  /** 每条会话的流式合并状态（只在有人看这条会话时存在） */
  private readonly streams = new Map<string, StreamState>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private loads: Promise<unknown> = Promise.resolve();

  constructor(deps: TailsDeps) {
    this.deps = deps;
  }

  revOf(sessionId: string): number {
    return this.revs.get(sessionId) ?? 0;
  }

  /**
   * 一页尾部。文件不存在且不给锚点是空页；`before` / `anchor` 找不到返回 null（调用方回 not_found）。
   * `before`（上一页第一条的 id）与 `anchor`（要定位到的条目 id）互斥，两者由 wire 层保证不同时出现。
   */
  load(sessionId: string, before?: string, anchor?: string): Promise<TailPage | null> {
    const next = this.loads.then(() => this.loadPage(sessionId, before, anchor), () => this.loadPage(sessionId, before, anchor));
    this.loads = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async loadPage(sessionId: string, before?: string, anchor?: string): Promise<TailPage | null> {
    let records: SessionRecord[] = [];
    let endByte: number | undefined;
    let rev = 0;
    let lastPage: { entries: TailEntry[]; hasMore: boolean } | null = null;
    // 单条记录可能比默认 256 KB 窗口还大（首轮带图时 JSONL 一行 1.5 MB 很常见）。
    // 窗口里一条完整行都没有时不能只是往更早退——那条巨行永远跨不过去；原地翻倍重读。
    let maxBytes = 256 * 1024;

    for (let back = 0; back < MAX_BACK_WINDOWS; back += 1) {
      const window = await this.deps.tailWindow(sessionId, {
        maxRecords: Number.POSITIVE_INFINITY,
        maxBytes,
        ...(endByte === undefined ? {} : { endByte }),
      });
      if (window === null) return before === undefined && anchor === undefined && back === 0 ? { entries: [], hasMore: false, rev: 0 } : null;
      if (back === 0) {
        rev = window.end;
        this.revs.set(sessionId, rev);
      }
      if (window.records.length === 0 && window.start > 0 && maxBytes < MAX_WINDOW_BYTES) {
        maxBytes = Math.min(MAX_WINDOW_BYTES, maxBytes * 2);
        continue;
      }
      records = [...window.records, ...records];
      const entries = tailEntriesOf(foldRevertRecords(records));
      if (anchor !== undefined) {
        // 从搜索结果定位：找到就以锚点开头给一页；整个文件读完还没找到才是 not_found
        const anchored = tailAnchorPageOf(entries, anchor, window.start > 0);
        if (anchored !== null) return { entries: anchored.entries, hasMore: anchored.hasMore, rev };
        if (window.start === 0) return null;
      } else {
        const page = tailPageOf(entries, before);
        if (page !== null) {
          lastPage = page;
          // 满一页 / 页内还有更早条目 / 已到文件头就回；否则再往前凑满一页，避免手机原地翻空页
          if (page.entries.length >= MOBILE_TAIL_PAGE || page.hasMore || window.start === 0) {
            return { entries: page.entries, hasMore: page.hasMore || window.start > 0, rev };
          }
        } else if (window.start === 0) {
          return null;
        }
        if (window.start === 0) return page === null ? null : { entries: page.entries, hasMore: page.hasMore, rev };
      }
      const until = endByte ?? window.end;
      // 一行比窗口还大时 next 可能没前进；退到本窗起点找它之前的完整行，不原地打转
      endByte = window.next < until ? window.next : window.start;
      if (endByte >= until) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // 深度到限：找得到锚点就给已读到的一页，否则明确 not_found
    return lastPage === null ? null : { entries: lastPage.entries, hasMore: true, rev };
  }

  /** 同一条连接对同一条会话重复 watch 由调用方幂等；这里每个 Watch 是一份独立订阅 */
  watch(sessionId: string, send: Watch["send"], delta?: Watch["delta"]): () => void {
    const watch: Watch = delta === undefined ? { send } : { send, delta };
    let set = this.watches.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.watches.set(sessionId, set);
    }
    set.add(watch);
    return () => {
      set.delete(watch);
      if (set.size === 0) {
        this.watches.delete(sessionId);
        // 没人看了：未发的那一段丢掉，定时器也收掉（它只服务于流式展示）
        const state = this.streams.get(sessionId);
        if (state?.timer != null) clearTimeout(state.timer);
        this.streams.delete(sessionId);
      }
    };
  }

  /** 只在可能落终态记录的事件后标脏。title / stats 不是转录记录，不制造假 rev */
  onAgentEvent(event: AgentEvent): void {
    if (!("sessionId" in event) || event.sessionId === null) return;
    const sessionId = event.sessionId;
    // 流式回答的文字增量：只收敛给正在看这条会话的连接，没人看就不攒
    if (event.type === "progress" && event.progress.type === "assistant_delta") {
      const delta = event.progress;
      if (delta.kind !== "text" || delta.delta === "") return;
      if (!this.watches.has(sessionId)) return;
      this.pushDelta(sessionId, delta.messageId, delta.delta);
      return;
    }
    const terminalRecord =
      event.type === "fileTurn" ||
      event.type === "compaction" ||
      event.type === "intentRecallRecord" ||
      (event.type === "progress" &&
        ((event.progress.type === "item_finished" && event.progress.item.role === "assistant") ||
          (event.progress.type === "item_started" && event.progress.item.role === "user")));
    if (!terminalRecord || !this.watches.has(sessionId)) return;
    // 一条回答落定了：先把攒着的最后一段增量发掉，再让 tail.changed 收拾终态
    const state = this.streams.get(sessionId);
    if (state !== undefined) {
      if (state.timer != null) clearTimeout(state.timer);
      state.timer = null;
      this.flushDelta(sessionId, state);
    }
    this.dirty.add(sessionId);
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().catch((cause: unknown) => console.error("[mobile] tail.changed 刷新失败", cause));
    }, FLUSH_DELAY_MS);
  }

  /** 攒一段增量；50ms 合并成一帧发（seq 按 messageId 重置） */
  private pushDelta(sessionId: string, messageId: string, delta: string): void {
    let state = this.streams.get(sessionId);
    if (state === undefined) {
      state = { messageId, seq: 0, pending: "", timer: null };
      this.streams.set(sessionId, state);
    } else if (state.messageId !== messageId) {
      // 换了一条回答：旧的那条先把尾巴发完，seq 从 1 重新起
      if (state.timer != null) clearTimeout(state.timer);
      state.timer = null;
      this.flushDelta(sessionId, state);
      state.messageId = messageId;
      state.seq = 0;
    }
    state.pending += delta;
    if (state.timer !== null) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      this.flushDelta(sessionId, state);
    }, DELTA_FLUSH_MS);
    state.timer.unref?.();
  }

  private flushDelta(sessionId: string, state: StreamState): void {
    const delta = state.pending;
    if (delta === "") return;
    state.pending = "";
    state.seq += 1;
    const seq = state.seq;
    const messageId = state.messageId;
    const set = this.watches.get(sessionId);
    if (set === undefined) return;
    for (const watch of set) {
      if (watch.delta === undefined) continue;
      try {
        watch.delta(sessionId, messageId, seq, delta);
      } catch (cause) {
        console.error("[mobile] assistant.delta 没送出去", cause);
      }
    }
  }

  private async flush(): Promise<void> {
    const dirty = [...this.dirty];
    this.dirty.clear();
    for (const sessionId of dirty) {
      const set = this.watches.get(sessionId);
      if (set === undefined) continue;
      const info = await this.deps.tailStat(sessionId);
      const rev = info?.size ?? 0;
      if (this.revOf(sessionId) === rev) continue;
      this.revs.set(sessionId, rev);
      for (const watch of set) {
        try {
          watch.send(sessionId, rev);
        } catch (cause) {
          console.error("[mobile] tail.changed 没送出去", cause);
        }
      }
    }
  }
}
