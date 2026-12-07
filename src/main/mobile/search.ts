/**
 * 手机的全文搜索（`sessions.search`）：在**清单窗口内**（根会话 / 未归档 / 30 天 / ≤200 条）按标题与
 * 每条会话**最近约 2MB** 的消息正文找命中。
 *
 * 口径与尾部一致（设计 4.2）：候选集直接复用 `summaries.ts` 的 `isListableSession` /
 * `LIST_WINDOW_MS` / `LIST_MAX`，**不另写一份过滤器**；正文用
 * `tailEntriesOf(foldRevertRecords(records))` 取，与手机看到的文字是同一份，再补 `mobile-search.ts`
 * 里那两刀（机器提问 / `<channel …>` 信封）。
 *
 * 扫描：每条会话从尾往前最多 `windowsPerSession` 个窗口（默认 256KB），每读一窗就把整段已读记录
 * 重新折叠一次——回退记录总在它回退的消息之后，从新往旧读也能正确去掉被回退的目标；只匹配这一窗
 * 新出现、折叠后仍然存在的条目。
 *
 * 分页：游标是不透明串，里面是 `{ v, q: 查询哈希, u: 首屏时刻, a: 上一条完整扫描会话的 updatedAt, i: 会话 id }`，
 * 用 host 内存里的一把随机密钥 HMAC 签名。下一页按 `(updatedAt desc, id asc)` keyset 继续；
 * host 重启后密钥换了，旧游标一律 `bad_request`，手机从第一页重搜。游标只记会话边界，不记会话内
 * 位置：每条会话要么整条扫完，要么标 `partial`，命中不会被拆到两页。
 *
 * 预算在**会话之间**检查，不在一条会话内部中断：一条会话扫完再判断条数 / 字节 / 墙钟，到了就停在
 * 上一条完整扫描的会话之后。这样每页至少前进一条会话，也不会出现半条会话的结果。
 *
 * 同一时刻只跑一条搜索：已经在搜时新请求直接 `busy`（不排队——排队会让第二台手机等过请求超时）。
 * 单条会话读失败只跳过并记日志，不把整页打成 `internal`。
 *
 * 纯核 + 依赖注入：不 import electron，`node --test` 直测。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  MOBILE_SEARCH,
  type MobileErrorCode,
  type SearchHit,
  type SearchMatch,
  type SearchParams,
  type SearchResult,
} from "../../shared/mobile.ts";
import { moreMatchesOf, normalizeSearchQuery, normalizeSearchText, searchSnippet, searchableEntryText } from "../../shared/mobile-search.ts";
import { tailEntriesOf } from "../../shared/mobile-tail.ts";
import type { SessionMeta, SessionRecord } from "../../shared/session.ts";
import { foldRevertRecords, type TailReadOptions, type TailWindow } from "../session/store.ts";
import { LIST_MAX, isListableSession } from "./summaries.ts";

/** 游标的版本；形状变了抬这个数（旧游标即失效） */
const CURSOR_VERSION = 1;
/** 签名截断到几个 base64url 字符（16 字节 ≈ 22 字符），够防伪造也够短 */
const SIGNATURE_CHARS = 22;

interface CursorPayload {
  v: number;
  /** 查询哈希（归一化后小写再 sha256） */
  q: string;
  /** 首屏时刻：翻页期间沿用，清单窗口按它算，快照语义才一致 */
  u: number;
  /** 上一条**完整扫描**会话的 updatedAt */
  a: number;
  /** 上一条完整扫描会话的 id */
  i: string;
}

export type SearchOutcome = { ok: true; result: SearchResult } | { ok: false; code: MobileErrorCode; message: string };

export interface SearchDeps {
  listMetas(): Promise<SessionMeta[]>;
  /** 与 `MobileTails` 同一个读法；`maxRecords: Infinity` + 默认 `maxBytes`（256KB） */
  tailWindow(id: string, options: TailReadOptions): Promise<TailWindow | null>;
  listWorkspaces(): Promise<readonly { id: string; name: string }[]>;
  now(): number;
  /** 游标签名密钥；不给就现铸一把（只在内存里，重启即失效） */
  cursorKey?: Buffer;
  /** 诊断日志（单条会话读失败）；不给就打到 console.warn */
  log?(line: string): void;
}

/** 一条会话扫出来的东西 */
interface SessionScan {
  bytes: number;
  matches: SearchMatch[];
  /** 匹配的**记录**数（同一条消息里出现几次只算一条） */
  matched: number;
  /** 只扫了最近 `windowsPerSession` 个窗口，更早的没扫 */
  partial: boolean;
}

export class MobileSearch {
  private readonly deps: SearchDeps;
  private readonly cursorKey: Buffer;
  /** 同一时刻只跑一条：不是队列，已经在搜时新请求直接 busy */
  private running = false;

  constructor(deps: SearchDeps) {
    this.deps = deps;
    this.cursorKey = deps.cursorKey ?? randomBytes(16);
  }

  async search(params: SearchParams): Promise<SearchOutcome> {
    if (this.running) return { ok: false, code: "busy", message: "已经有一条搜索在跑，投完再试" };
    this.running = true;
    try {
      return await this.run(params);
    } catch (cause) {
      this.log(`[mobile] 搜索失败：${cause instanceof Error ? cause.message : String(cause)}`);
      return { ok: false, code: "internal", message: "搜索没做成，稍后再试" };
    } finally {
      this.running = false;
    }
  }

  private async run(params: SearchParams): Promise<SearchOutcome> {
    const query = normalizeSearchQuery(params.query);
    const lowerQuery = query.toLowerCase();
    const queryHash = queryHashOf(query);
    const limit = clampLimit(params.limit);
    const startedAt = this.deps.now();

    // 游标：签名 + 版本 + 查询哈希都要对上；解不开 / 换了词 / 重启后一律从第一页重搜
    let after: { a: number; i: string } | null = null;
    let snapshotAt = startedAt;
    if (params.cursor !== undefined) {
      const payload = this.decodeCursor(params.cursor);
      if (payload === null || payload.q !== queryHash) {
        return { ok: false, code: "bad_request", message: "游标失效了，从第一页重搜" };
      }
      after = { a: payload.a, i: payload.i };
      snapshotAt = payload.u;
    }

    const metas = await this.deps.listMetas();
    const now = snapshotAt;
    const eligible = metas.filter((meta) => isListableSession(meta, now)).sort(compareSessions);
    const truncated = eligible.length > LIST_MAX;

    const workspaceNames = new Map((await this.deps.listWorkspaces()).map((workspace) => [workspace.id, workspace.name]));
    const hits: SearchHit[] = [];
    let scanned = 0;
    let bytes = 0;
    let lastScanned: SessionMeta | null = null;
    let index = 0;
    for (; index < eligible.length && index < LIST_MAX; index += 1) {
      const meta = eligible[index];
      if (meta === undefined) break;
      if (after !== null && !isAfter(meta, after)) continue;
      // 预算与页容量都在会话之间检查：至少扫完一条，游标每页必然前进
      if (scanned > 0) {
        if (scanned >= MOBILE_SEARCH.sessionsPerRequest) break;
        if (bytes >= MOBILE_SEARCH.bytesPerRequest) break;
        if (this.deps.now() - startedAt >= MOBILE_SEARCH.deadlineMs) break;
      }
      if (hits.length >= limit) break;

      const titleMatch = normalizeSearchText(meta.title).toLowerCase().includes(lowerQuery);
      let scan: SessionScan;
      try {
        scan = await this.scanSession(meta.id, query);
      } catch (cause) {
        // 一条会话读不出来只跳过它，别把整页打成 internal（与清单的容错口径一致）
        this.log(`[mobile] 搜索时读不出会话 ${meta.id} 的转录，跳过：${cause instanceof Error ? cause.message : String(cause)}`);
        scanned += 1;
        lastScanned = meta;
        continue;
      }
      scanned += 1;
      bytes += scan.bytes;
      lastScanned = meta;
      if (!titleMatch && scan.matches.length === 0) continue;
      hits.push({
        sessionId: meta.id,
        title: meta.title,
        workspaceId: meta.workspaceId,
        workspaceName: meta.workspaceId === null ? null : (workspaceNames.get(meta.workspaceId) ?? null),
        updatedAt: meta.updatedAt,
        titleMatch,
        matches: scan.matches,
        moreMatches: moreMatchesOf(scan.matched, scan.matches.length),
        partial: scan.partial,
      });
    }

    const hasMore = index < eligible.length && index < LIST_MAX;
    const cursor = hasMore && lastScanned !== null ? this.encodeCursor({ v: CURSOR_VERSION, q: queryHash, u: snapshotAt, a: lastScanned.updatedAt, i: lastScanned.id }) : null;
    return {
      ok: true,
      result: {
        hits,
        cursor,
        truncated,
        partialSessions: hits.filter((hit) => hit.partial).length,
      },
    };
  }

  /** 一条会话：从尾往前最多 8 个窗口，每步折叠整段已读记录，只匹配新出现且折叠后仍在的条目 */
  private async scanSession(id: string, query: string): Promise<SessionScan> {
    const lowerQuery = query.toLowerCase();
    let records: SessionRecord[] = [];
    let endByte: number | undefined;
    let bytes = 0;
    let matched = 0;
    let reachedHead = false;
    const matches: SearchMatch[] = [];
    /** 已经看过的条目 id：同一窗里出现过的下一窗不再重复数 */
    const seen = new Set<string>();

    for (let back = 0; back < MOBILE_SEARCH.windowsPerSession; back += 1) {
      const window = await this.deps.tailWindow(id, {
        maxRecords: Number.POSITIVE_INFINITY,
        maxBytes: MOBILE_SEARCH.windowBytes,
        ...(endByte === undefined ? {} : { endByte }),
      });
      if (window === null) {
        // 文件不存在：空会话（第一次就读不到）；读到一半没了按读失败处理，由调用方跳过这条
        if (back === 0) {
          reachedHead = true;
          break;
        }
        throw new Error("转录窗口读到一半没了");
      }
      const until = endByte ?? window.end;
      bytes += Math.max(0, until - window.start);
      records = [...window.records, ...records];
      const entries = tailEntriesOf(foldRevertRecords(records));
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (entry === undefined || seen.has(entry.id)) continue;
        seen.add(entry.id);
        const text = searchableEntryText(entry);
        if (text === null) continue;
        if (!normalizeSearchText(text).toLowerCase().includes(lowerQuery)) continue;
        matched += 1;
        if (matches.length >= MOBILE_SEARCH.matchesPerSession) continue;
        const snippet = searchSnippet(text, query);
        if (snippet !== null) matches.push({ entryId: entry.id, at: entry.at, kind: entry.kind as "user" | "assistant", snippet });
      }
      if (window.start === 0) {
        reachedHead = true;
        break;
      }
      // 一行比窗口还大时 next 不前进：退到本窗起点，不原地打转
      const next = window.next < until ? window.next : window.start;
      if (next >= until) break;
      endByte = next;
    }

    return { bytes, matches, matched, partial: !reachedHead };
  }

  private encodeCursor(payload: CursorPayload): string {
    const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    return `${body}.${this.sign(body)}`;
  }

  private decodeCursor(cursor: string): CursorPayload | null {
    const dot = cursor.lastIndexOf(".");
    if (dot <= 0 || dot === cursor.length - 1) return null;
    const body = cursor.slice(0, dot);
    const signature = cursor.slice(dot + 1);
    const expected = this.sign(body);
    const given = Buffer.from(signature, "utf8");
    const want = Buffer.from(expected, "utf8");
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const { v, q, u, a, i } = record;
    if (v !== CURSOR_VERSION) return null;
    if (typeof q !== "string" || typeof i !== "string" || i === "") return null;
    if (typeof u !== "number" || !Number.isFinite(u) || typeof a !== "number" || !Number.isFinite(a)) return null;
    return { v: CURSOR_VERSION, q, u, a, i };
  }

  private sign(body: string): string {
    return createHmac("sha256", this.cursorKey).update(body).digest("base64url").slice(0, SIGNATURE_CHARS);
  }

  private log(line: string): void {
    (this.deps.log ?? ((entry: string) => console.warn(entry)))(line);
  }
}

/** `limit` 夹到 1–10；wire 层已经卡过，这里再兜一次（测试与将来别的调用方也经过类） */
function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isInteger(limit)) return MOBILE_SEARCH.pageHitsDefault;
  return Math.min(MOBILE_SEARCH.pageHitsMax, Math.max(1, limit));
}

/** 顺序：最近活动倒序，同一时刻按 id 升序（keyset 要一个全序） */
function compareSessions(x: SessionMeta, y: SessionMeta): number {
  if (y.updatedAt !== x.updatedAt) return y.updatedAt - x.updatedAt;
  return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
}

/** 游标之后的会话 */
function isAfter(meta: SessionMeta, after: { a: number; i: string }): boolean {
  if (meta.updatedAt !== after.a) return meta.updatedAt < after.a;
  return meta.id > after.i;
}

/** 查询哈希：归一化后小写再 sha256，取 22 个 base64url 字符——换词（哪怕大小写不同）仍可复用 */
function queryHashOf(query: string): string {
  return createHash("sha256").update(query.toLowerCase()).digest("base64url").slice(0, SIGNATURE_CHARS);
}
