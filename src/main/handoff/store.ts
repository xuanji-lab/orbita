/**
 * 账放主进程、不放 renderer 的 localStorage：那边重载 / 清缓存就丢了，而「合上电脑、明天再开」正是这件功能的用法。
 * 纯模块：不 import electron，node --test 直接加载。
 */
import { writeJsonAtomic } from "../atomic-write.ts";
import { readStoreFile } from "../store-file.ts";
import { parseChannelMessage, type ChannelMessage } from "../../shared/channel.ts";
import { HANDOFF_FAILURE_CODES, type HandoffFailureCode, type HandoffState } from "../../shared/handoff.ts";
import { isRemoteAgentChoice, type RemoteAgentChoice } from "../../shared/remote-agent.ts";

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
  /**
   * 用这个人自己的哪家服务跑的（只有 id、型号、思考档与显示名，密钥每一轮现取）；缺席 = Claude Code。
   * 老版本读到不认识的键整条照用、写回时丢掉它，之后按 Claude Code 续，互联电脑那边以 engine 失败拒掉
   */
  agent?: { choice: RemoteAgentChoice; providerName: string };
  /**
   * 发出去之前先落的这一笔：after = 发之前最近一轮的回合 id（新交接是 null，turnId 先占 UNSENT_TURN）。
   * 发完、记下新回合 id 时清掉；还在 = 上次断在中间或没记下来，看守去互联电脑的账本里找那一轮（service.ts resolveSending）。
   * requestId = 这一笔随发送交给助手、助手写进账本 start 行的 id：看守只认带着它的那一轮（after 之后最新的那一轮可能是更早一笔放掉的发送起的）。
   * 缺席 = 老版本记下的那一笔，账本里认不出哪一轮是它的。
   * 老版本读到不认识的键整条照用、写回时丢掉它：退回到不知道发过的样子
   */
  sending?: { at: number; after: string | null; requestId?: string };
  /**
   * 这一轮是从账本认出来的（不是 start 回话里拿到的）：账本先有 start、包装进程后写输出文件，到这一刻（本机的钟）之前问到「没有输出」不算没起来。
   * 老版本读到不认识的键丢掉它，照旧一见没有输出就判失败
   */
  startingUntil?: number;
  fixture?: true;
}

/** 合法形状、不会是真的回合 id（助手的是随机 12 位十六进制）：老版本按它去问，问到的是「这一轮没起来」 */
export const UNSENT_TURN = "000000000000";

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
          return (HANDOFF_FAILURE_CODES as readonly unknown[]).includes(code) && typeof detail === "string" ? { code: code as HandoffFailureCode, detail } : undefined;
        })()
      : undefined;
  const reportRaw = raw["report"];
  const reportMessage = typeof reportRaw === "object" && reportRaw !== null ? parseChannelMessage(Reflect.get(reportRaw, "message")) : null;
  const stoppedBy = raw["stoppedBy"] === "user" || raw["stoppedBy"] === "agent" ? raw["stoppedBy"] : undefined;
  const finalText = str(raw, "finalText");
  const agentRaw = raw["agent"];
  const agentChoice: unknown = typeof agentRaw === "object" && agentRaw !== null ? Reflect.get(agentRaw, "choice") : null;
  const providerName: unknown = typeof agentRaw === "object" && agentRaw !== null ? Reflect.get(agentRaw, "providerName") : null;
  const agent = isRemoteAgentChoice(agentChoice) && typeof providerName === "string" ? { choice: { providerId: agentChoice.providerId, modelId: agentChoice.modelId, thinkingLevel: agentChoice.thinkingLevel }, providerName } : undefined;
  const sendingRaw = raw["sending"];
  const sendingAt: unknown = typeof sendingRaw === "object" && sendingRaw !== null ? Reflect.get(sendingRaw, "at") : null;
  const sendingAfter: unknown = typeof sendingRaw === "object" && sendingRaw !== null ? Reflect.get(sendingRaw, "after") : undefined;
  const sendingRequest: unknown = typeof sendingRaw === "object" && sendingRaw !== null ? Reflect.get(sendingRaw, "requestId") : undefined;
  const sending =
    typeof sendingAt === "number" && Number.isFinite(sendingAt) && (sendingAfter === null || typeof sendingAfter === "string")
      ? { at: sendingAt, after: sendingAfter, ...(typeof sendingRequest === "string" && sendingRequest !== "" ? { requestId: sendingRequest } : {}) }
      : undefined;
  const startingUntil = numOrNull(raw["startingUntil"]);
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
    ...(agent === undefined ? {} : { agent }),
    ...(sending === undefined ? {} : { sending }),
    ...(startingUntil === null ? {} : { startingUntil }),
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
    // 坏了的当空、不让看守崩；原件由 readStoreFile 留在旁边，下次写整份换掉的只是坏的那份
    const read = await readStoreFile(this.path);
    const list = read.state === "ok" ? read.value["handoffs"] : null;
    this.cache = Array.isArray(list) ? list.map(parseHandoffRecord).filter((record): record is HandoffRecord => record !== null) : [];
    return this.cache;
  }

  async get(id: string): Promise<HandoffRecord | null> {
    return (await this.list()).find((record) => record.id === id) ?? null;
  }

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

  /** 互联电脑改了名：还记着旧名字的交接改成新名字。返回涉及的母会话 */
  async renameHost(from: string, to: string): Promise<string[]> {
    const parents = new Set<string>();
    await this.update((records) =>
      records.map((record) => {
        if (record.host !== from) return record;
        parents.add(record.parentId);
        return { ...record, host: to };
      }),
    );
    return [...parents];
  }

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
