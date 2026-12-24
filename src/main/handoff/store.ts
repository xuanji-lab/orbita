/**
 * 交给互联电脑（交接）的账：`<userData>/handoffs.json`，主进程独占（不在 renderer 的 localStorage——那边重载 / 清缓存
 * 就丢了，而「合上电脑、明天再开」正是这件功能的用法）。整份原子写（临时文件 + rename），条数很少（每条发起会话
 * 同时至多 3 条没交回的），不值得为它做追加日志。
 *
 * 一条记录从交出去起一直留着（交回之后面板仍要列它、智能体仍能续它），直到发起会话被删（看守发现 meta 没了就丢掉）。
 * **纯模块**：不 import electron，node --test 直接加载。
 */
import { readFile } from "node:fs/promises";
import { writeJsonAtomic } from "../atomic-write.ts";
import { isNotFound } from "../fs-errors.ts";
import { parseChannelMessage, type ChannelMessage } from "../../shared/channel.ts";
import type { HandoffFailureCode, HandoffState } from "../../shared/handoff.ts";

export interface HandoffRecord {
  id: string;
  parentId: string;
  title: string;
  host: string;
  dir: string;
  workspaceName: string;
  sessionId: string;
  createdAt: number;
  /** 最近一轮的回合 id（续一轮就换成新的）：看守按它问这一轮结束没有，停也停它 */
  turnId: string;
  state: HandoffState;
  failure?: { code: HandoffFailureCode; detail: string };
  stoppedBy?: "user" | "agent";
  /** worker 最近一轮的最后回答（截断）：check_handoff 给模型，面板取第一行 */
  finalText?: string;
  checkedAt: number | null;
  unreachableSince: number | null;
  /** 这一段连不上已经提醒过用户（超过 24 小时那一次）；连上了就清掉 */
  noticed?: true;
  /**
   * 这一轮交回的那条通道消息：先落在这里（原子写），再追加进通道账本、再推给 renderer——中间断了，
   * 下次启动按这里补（账本里没有这条就补上）。consumed = 发起会话已经收到了（它的会话记录里有指向这条的标记），
   * 或发起会话已归档（结果留在账本里，不开轮）
   */
  report?: { message: ChannelMessage; consumed: boolean };
  fixture?: true;
}

interface HandoffFile {
  version: 1;
  handoffs: HandoffRecord[];
}

const STATES: readonly HandoffState[] = ["running", "done", "blocked", "failed", "stopped"];

function str(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  return typeof value === "string" ? value : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 一条记录：坏的整条跳过（手改过的文件不能让看守崩，也不能编出一条交接） */
function parseHandoffRecord(value: unknown): HandoffRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const id = str(raw, "id");
  const parentId = str(raw, "parentId");
  const title = str(raw, "title");
  const host = str(raw, "host");
  const dir = str(raw, "dir");
  const workspaceName = str(raw, "workspaceName");
  const sessionId = str(raw, "sessionId");
  const turnId = str(raw, "turnId");
  const state = str(raw, "state");
  const createdAt = numOrNull(raw["createdAt"]);
  if (
    id === null ||
    parentId === null ||
    title === null ||
    host === null ||
    dir === null ||
    workspaceName === null ||
    sessionId === null ||
    turnId === null ||
    createdAt === null ||
    state === null ||
    !(STATES as readonly string[]).includes(state)
  ) {
    return null;
  }
  const failureRaw = raw["failure"];
  const failure =
    typeof failureRaw === "object" && failureRaw !== null
      ? (() => {
          const code: unknown = Reflect.get(failureRaw, "code");
          const detail: unknown = Reflect.get(failureRaw, "detail");
          return (code === "auth" || code === "failed") && typeof detail === "string" ? { code: code as HandoffFailureCode, detail } : undefined;
        })()
      : undefined;
  const reportRaw = raw["report"];
  const reportMessage = typeof reportRaw === "object" && reportRaw !== null ? parseChannelMessage(Reflect.get(reportRaw, "message")) : null;
  const stoppedBy = raw["stoppedBy"] === "user" || raw["stoppedBy"] === "agent" ? raw["stoppedBy"] : undefined;
  const finalText = str(raw, "finalText");
  return {
    id,
    parentId,
    title,
    host,
    dir,
    workspaceName,
    sessionId,
    createdAt,
    turnId,
    state: state as HandoffState,
    ...(failure === undefined ? {} : { failure }),
    ...(stoppedBy === undefined ? {} : { stoppedBy }),
    ...(finalText === null ? {} : { finalText }),
    checkedAt: numOrNull(raw["checkedAt"]),
    unreachableSince: numOrNull(raw["unreachableSince"]),
    ...(raw["noticed"] === true ? { noticed: true as const } : {}),
    ...(reportMessage === null
      ? {}
      : { report: { message: reportMessage, consumed: typeof reportRaw === "object" && reportRaw !== null && Reflect.get(reportRaw, "consumed") === true } }),
    ...(raw["fixture"] === true ? { fixture: true as const } : {}),
  };
}

export class HandoffStore {
  private readonly path: string;
  private cache: HandoffRecord[] | null = null;
  /** 写串行：两次改动并发时后一次读到的是前一次写完的结果 */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  async list(): Promise<HandoffRecord[]> {
    if (this.cache !== null) return this.cache;
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (cause) {
      if (isNotFound(cause)) {
        this.cache = [];
        return this.cache;
      }
      throw cause;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 原子写不会留半截；读不出来只能是手改坏了——当空，不让看守崩（下次写会整份换掉）
      console.error("[handoff] handoffs.json 读不出来，当作没有");
      parsed = null;
    }
    const list = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "handoffs") : null;
    this.cache = Array.isArray(list) ? list.map(parseHandoffRecord).filter((record): record is HandoffRecord => record !== null) : [];
    return this.cache;
  }

  async get(id: string): Promise<HandoffRecord | null> {
    return (await this.list()).find((record) => record.id === id) ?? null;
  }

  /** 读改写：mutate 拿到当前整份，回新的整份；串行、原子落盘 */
  update(mutate: (records: HandoffRecord[]) => HandoffRecord[]): Promise<HandoffRecord[]> {
    const run = this.chain.then(async () => {
      const next = mutate([...(await this.list())]);
      const file: HandoffFile = { version: 1, handoffs: next };
      await writeJsonAtomic(this.path, file);
      this.cache = next;
      return next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** 改一条（不在就什么都不做）；回改后的那条 */
  async patch(id: string, change: (record: HandoffRecord) => HandoffRecord): Promise<HandoffRecord | null> {
    let out: HandoffRecord | null = null;
    await this.update((records) =>
      records.map((record) => {
        if (record.id !== id) return record;
        out = change(record);
        return out;
      }),
    );
    return out;
  }
}
