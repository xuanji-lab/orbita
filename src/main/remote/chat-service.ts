/**
 * 增量按「id 消失 → reset 全量；新 id / 同 id 内容变了 → 按 id 覆盖」算：rewind 会让旧枝的记录消失，文件却只增不减。
 * 只有开会话的人能发、能停：主进程按快照拒绝（readOnlyReason），不只靠界面停用；快照里还没有的交给助手，
 * 助手按它记着的会话主人再拒一次。
 * 镜像副本「没了」不一定是永久的（主人取消归档、上传端重建关联目录），所以停住的视图仍低频复查。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { ProviderSecrets } from "../../shared/agent-ipc.ts";
import { MIRROR_FORMAT } from "../../shared/cloud-mirror.ts";
import { agentLogVersion, engineOf, isAgentLogHeader, type LinkedPlace, type RemoteAgentChoice, type RunnerInstallUpdate } from "../../shared/remote-agent.ts";
import type { LinkedSubAgent } from "../../shared/linked-sub.ts";
import type {
  RemoteReadResult,
  RemoteRecord,
  RemoteRenameSessionArgs,
  RemoteSendRef,
  RemoteSendResult,
  RemoteSessionEditResult,
  RemoteSessionRef,
  RemoteSnapshot,
  RemoteStopResult,
  RemoteTranscriptChunk,
  RemoteTranscriptUpdate,
  RemoteTurn,
  RemoteUserAuthor,
} from "../../shared/remote-sessions.ts";
import { answersTo, findRemoteHost, RemoteConfigDamaged, sameHostIn, type RemoteConfig, type RemoteConfigState, type RemoteHostConfig } from "./config.ts";
import { FollowStream, type FollowEvent, type FollowState } from "./follow.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import {
  cloudSkew,
  effectiveMirrorRecords,
  fetchMirrorTranscript,
  ownerOnline,
  recordFromMirrorLine,
  type MirrorState,
} from "./mirror-read.ts";
import type { LoginResolution } from "./setup-service.ts";
import type { ViewCache, ViewCacheKey } from "./view-cache.ts";
import { lastResultText, startTurn, stopTurn, tailTurn, type TurnOutcome } from "./turns.ts";
import { attributeTurns, fetchTranscript, recordsFromClaudeCodeLines, type LedgerTurn, type LiveTurn } from "./transcript.ts";
import { createSystemSshExecutor, createSystemSshStreamer, type SshExecutor, type SshStreamer } from "./ssh-exec.ts";
import { ALWAYS_ON, INTERCONNECT_OFF_DETAIL, type InterconnectSwitch } from "./interconnect-switch.ts";
import { startAgentTurn } from "./agent-turns.ts";
import { deleteRemoteSession, renameRemoteSession, sessionEditFailure } from "./session-edit.ts";
import { installRunner, singleFlight, type RunnerInstallResult, type RunnerSource } from "./runner-install.ts";
import { deliverRefs, dropRefCopies, type LinkedRefDeps } from "./linked-refs.ts";
import { linkedReferrerKey } from "../../shared/session.ts";

/** auth = Claude 登录失效，界面给单独指引；runner = 互联电脑上的执行器死了 */
export interface TurnFailure {
  turnId: string;
  code: "auth" | "failed" | "runner";
  detail: string;
}

/** 用自己的模型发话时主进程装配的服务：密钥只在 secrets 里，label 是列表与模型行上显示的名字 */
export type AgentProviderResolution =
  | { ok: true; secrets: ProviderSecrets; label: { name: string; kind?: string } }
  | { ok: false; detail: string };

type Partial = NonNullable<RemoteTranscriptChunk["partial"]>;

interface MirrorView {
  linkId: string;
  cloudWorkspaceId: string;
  /** null = 还没读过 */
  generation: number | null;
  /** 副本里的顺序，没折叠 */
  parsed: RemoteRecord[];
  state: MirrorState | null;
  /** 互联电脑钟 − 本机钟（取整到 10 秒） */
  skew: number;
  /** 副本没了 / 格式不认识：不再常规拉取、不再跟，只低频复查 */
  halted: boolean;
  /** 本机钟；停住那一刻也算一次 */
  checkedAt: number;
  /** 快照换了一份、又列出这条，才因侧栏而复查 */
  checkedSnapshot: RemoteSnapshot | null;
  /** 轮询定时器不等上一轮结束，防并发 */
  rechecking: boolean;
  /** 停住 / 恢复各 +1。发出时与落定时不同的拉取带的是旧的代号与偏移，不许改视图 */
  epoch: number;
}

/** read 与 watch 各有各的，互不消费对方的增量 */
interface ViewData {
  lines: string[];
  offset: number;
  size: number;
  records: RemoteRecord[];
  turns: LedgerTurn[];
  live: LiveTurn | null;
  /** 每个结束的回合只查一次 */
  failureCheckedTurnId: string | null;
  turnFailure: TurnFailure | null;
  mirror: MirrorView | null;
}

interface SessionView extends ViewData {
  jsonById: Map<string, string>;
}

interface PartialState {
  turnId: string;
  messageId: string;
  blocks: Map<number, { channel: "text" | "thinking"; text: string }>;
}

/** watch 用的视图：几个窗口看同一条会话时共用，follow 连接挂在它上面 */
interface WatchView extends ViewData {
  key: string;
  ref: RemoteSessionRef;
  host: RemoteHostConfig;
  version: number;
  json: Map<string, string>;
  jsonVersion: number;
  /** 按 message.id：partial 里扣掉这些，同一段话不画两遍 */
  persisted: Map<string, { text: number; thinking: number }>;
  partial: PartialState | null;
  /** 回合结束却没有 result（被停 / 进程被杀）时写出来的：Claude Code 不落盘半截回复，留着给界面画成「已停止」 */
  stopped: Partial | null;
  /** 挂着的节流推送的取消口 */
  partialTimer: (() => void) | null;
  stream: FollowStream | null;
  /** 同一视图不并发拉 */
  polling: Promise<void> | null;
  failure: Extract<RemoteReadResult, { ok: false }> | null;
  /** 没人看了据此落盘放掉 */
  cacheKey: ViewCacheKey | null;
  /** 上一次报给 onTurn 的（「running:<turnId>」之类）；null = 还没看到过一轮在跑，结束也就不报 */
  reported: string | null;
}

interface Watcher {
  ref: RemoteSessionRef;
  viewKey: string;
  sink: (update: RemoteTranscriptUpdate) => void;
  sent: Map<string, string>;
  sentVersion: number;
  lastPushKey: string;
  cacheKey: ViewCacheKey | null;
}

export interface RemoteChatDeps {
  exec?: SshExecutor;
  /** 注入了 exec 而没给它时不开流式、只轮询：免得测试悄悄去连一个叫 local 的真主机 */
  streamer?: SshStreamer | null;
  loadConfig: () => Promise<RemoteConfig | null>;
  /** 还没同步过是 null */
  getSnapshot: () => RemoteSnapshot | null;
  requestSidebarSync: () => void;
  /** 我的一条会话的回合起止，这台电脑一知道就报（侧栏据此先画，不等同步）。host 是互联电脑现在的名字 */
  onTurn?: (ref: { host: string; dir: string; sessionId: string }, state: "running" | "waiting" | "failed", turnId: string | null) => void;
  now?: () => number;
  /** follow 不在线时的轮询间隔，默认 2000 */
  intervalMs?: number;
  partialThrottleMs?: number;
  /** 节流推送用的定时器，回取消函数；默认 setTimeout（unref） */
  partialTimer?: (callback: () => void, ms: number) => () => void;
  /** 主机配置里 claudeConfigDir 为 null（自动）时，发话前问它用哪个登录目录 */
  resolveLoginDir?: (host: RemoteHostConfig) => Promise<LoginResolution>;
  cache?: ViewCache | null;
  /** 只给测试 */
  followOptions?: { backoffMs?: readonly number[]; staleMs?: number; helperArgs?: Record<string, unknown> };
  mirrorRecheckMs?: number;
  /** 用自己的模型发话：取服务（含明文密钥），只在发话那一刻 */
  resolveAgentProvider?: (providerId: string, modelId: string) => Promise<AgentProviderResolution>;
  /** 本机这边的执行器（开发时现做，打包后随包带） */
  runnerSource?: RunnerSource;
  /** 放执行器的进度，推给所有主窗口 */
  onRunnerInstall?: (update: RunnerInstallUpdate) => void;
  /** 用自己的模型开一轮时告诉那一轮它在哪（按最近一次探测，不另连）；缺席 = 不说 */
  placeOf?: (host: RemoteHostConfig) => LinkedPlace | null;
  /** 发话里带着会话引用时读本机会话、把它开给那台的队友（main/remote/linked-refs.ts）；缺席 = 本机会话的引用读不出来 */
  refSources?: Pick<LinkedRefDeps, "local" | "planOpenOnLinked">;
  /** 我开的一条互联会话删掉了：它引用过的本机会话不再因它开给队友（referrer = linkedReferrerKey） */
  onLinkedSessionDeleted?: (referrer: string) => Promise<void>;
  /** 这台电脑上哪些命令行智能体能接子会话（shared/linked-sub.ts）；缺席或 null = 不说，那一轮没有子会话这件工具 */
  subAgentsOf?: (host: RemoteHostConfig) => Promise<LinkedSubAgent[] | null>;
  /** 互联总开关：关了停下所有在看的、不轮询；关着时来的订阅先记着，开回来照常看。缺席 = 一直开着 */
  interconnect?: InterconnectSwitch;
  /** 找某台、分「真移走了」与「remote.json 读不清楚（坏了、不在）」用同一次读；缺席 = 只看 loadConfig，不在一律当读不清楚 */
  readConfig?: () => Promise<RemoteConfigState>;
}

type Resolved = { host: RemoteHostConfig; workspaceId: string } | { failure: "offline" | "unknown-workspace"; detail: string };

/**
 * turns：账本里这条会话的 start（旧 → 新）；notStarted = 记了 start、却没走到起 claude / 执行器（原因原文）。
 * attempts：发出去了、账本里还没有 start 的那几次，age = 那边的钟上过了多久（毫秒，跟本机的钟不比时刻、只比时长）；
 * failed = 那边确知它起不来了；started = 账本里没有它的 start 行（坏了），可包装进程已经起来了（.started 在、或 pid 还活着），turnId 就是那一轮。
 * windowAge：比它年轻的都看过了（毫秒，那边的钟）；全看过了是 null。账本只读了尾部、轮数或 attempts 到了上限都把它压低；
 * 问的时候带了请求 id，带着它的那一轮不受轮数上限。助手没说 windowAll（它的上限不算进 windowAge）：当 0，什么都不算看全。
 * exhaustive = false：列出来的里没有，不等于没起过（老助手）。
 * requestIds = 这个助手把发送带来的请求 id 记进 start 行（turns / attempts 的 requestId）；false = 老助手，哪一轮属于哪一笔认不出
 */
export type TurnStarts =
  | {
      kind: "listed";
      turns: readonly { turnId: string; notStarted: string | null; requestId: string | null }[];
      attempts: readonly { age: number; failed: string | null; requestId: string | null; turnId: string | null; started: boolean }[];
      windowAge: number | null;
      exhaustive: boolean;
      requestIds: boolean;
    }
  | { kind: "unknown"; detail: string }
  | { kind: "unreachable"; detail: string }
  | { kind: "gone"; detail: string };

function parseTurnStarts(data: unknown): TurnStarts {
  const bad = (what: string): TurnStarts => ({ kind: "unknown", detail: `turn-starts answered something unexpected (${what})` });
  if (typeof data !== "object" || data === null) return bad("not an object");
  const rawTurns: unknown = Reflect.get(data, "turns");
  const rawAttempts: unknown = Reflect.get(data, "attempts");
  const windowAge: unknown = Reflect.get(data, "windowAge");
  if (!Array.isArray(rawTurns) || !Array.isArray(rawAttempts) || !(windowAge === null || (typeof windowAge === "number" && Number.isFinite(windowAge)))) {
    return bad("turns / attempts / windowAge");
  }
  const field = (raw: unknown, key: string): unknown => (typeof raw === "object" && raw !== null ? Reflect.get(raw, key) : undefined);
  const text = (value: unknown, max: number): string | null => (typeof value === "string" && value !== "" ? value.slice(0, max) : null);
  const turns: { turnId: string; notStarted: string | null; requestId: string | null }[] = [];
  for (const raw of rawTurns) {
    const turnId = field(raw, "turnId");
    if (typeof turnId !== "string" || turnId === "") return bad("a turn without an id");
    turns.push({ turnId, notStarted: text(field(raw, "notStarted"), 300), requestId: text(field(raw, "requestId"), 64) });
  }
  const attempts: { age: number; failed: string | null; requestId: string | null; turnId: string | null; started: boolean }[] = [];
  for (const raw of rawAttempts) {
    const age = field(raw, "age");
    if (typeof age !== "number" || !Number.isFinite(age)) return bad("an attempt without an age");
    attempts.push({
      age,
      failed: text(field(raw, "failed"), 300),
      requestId: text(field(raw, "requestId"), 64),
      turnId: text(field(raw, "turnId"), 40),
      started: field(raw, "started") === true,
    });
  }
  return { kind: "listed", turns, attempts, windowAge: Reflect.get(data, "windowAll") === true ? windowAge : 0, exhaustive: true, requestIds: Reflect.get(data, "requestIds") === true };
}

function unresolvedFailure(resolved: Extract<Resolved, { failure: string }> | ReadFailure): ReadFailure {
  if ("ok" in resolved) return resolved;
  return { ok: false, failure: resolved.failure === "unknown-workspace" ? "missing" : resolved.failure, detail: resolved.detail };
}

type ReadFailure = Extract<RemoteReadResult, { ok: false }>;

/** 一页约 2 MiB；够一条 256 MiB 上限的副本读完 */
const MIRROR_MAX_PAGES = 160;

/** 副本的同步状态比手上的旧多少以内算迟到的旧观察丢掉；再旧就当互联电脑的钟被往回拨了 */
const STALE_STATE_MS = 60_000;

const NOT_MINE_SEND = "this session was not started by you; only the person who started it can send to it";
const NOT_MINE_STOP = "this session was not started by you; only the person who started it can stop it";
const NOT_MINE_EDIT = "only the person who started this session can rename or delete it; a copy follows its owner's own session";

/** 越过任何真实文件的末尾：助手夹到末尾、不回内容 */
const PAST_END = 2 ** 40;
const TAIL_WINDOW = 262_144;
/** 尾窗从 result 行中间开始时再往前读这么多字节找一次；再长的回答当没有 */
const RESULT_WINDOW_MAX = 4 * 1024 * 1024;

/** 只有最近几条消息会被 partial 用到 */
const PERSISTED_KEEP = 200;

function emptyViewData(ref: RemoteSessionRef): ViewData {
  return {
    lines: [],
    offset: 0,
    size: 0,
    records: [],
    turns: [],
    live: null,
    failureCheckedTurnId: null,
    turnFailure: null,
    mirror:
      ref.mirror === undefined
        ? null
        : {
            linkId: ref.mirror.linkId,
            cloudWorkspaceId: "",
            generation: null,
            parsed: [],
            state: null,
            skew: 0,
            halted: false,
            checkedAt: 0,
            checkedSnapshot: null,
            rechecking: false,
            epoch: 0,
          },
  };
}

/** 镜像会话是「g代号:偏移」：换代后旧游标自然对不上，从头读 */
function cursorOf(view: ViewData): string {
  if (view.mirror === null) return String(view.offset);
  return `g${String(view.mirror.generation ?? 0)}:${String(view.offset)}`;
}

function unrefTimer(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

function haltsMirror(failure: ReadFailure): boolean {
  return failure.failure === "missing" || failure.failure === "unsupported-format";
}

export class RemoteChatService {
  private readonly deps: Omit<RemoteChatDeps, "exec" | "streamer" | "now" | "intervalMs" | "partialThrottleMs" | "partialTimer" | "mirrorRecheckMs" | "interconnect"> & {
    exec: SshExecutor;
    streamer: SshStreamer | null;
    now: () => number;
    intervalMs: number;
    partialThrottleMs: number;
    partialTimer: (callback: () => void, ms: number) => () => void;
    mirrorRecheckMs: number;
    interconnect: InterconnectSwitch;
  };
  private readonly views = new Map<string, SessionView>();
  private readonly viewSyncing = new Map<string, Promise<RemoteReadResult>>();
  private readonly watchViews = new Map<string, WatchView>();
  private readonly watchers = new Map<object, Watcher>();
  /** 订阅了、却还对不上快照的：轮询时再对 */
  private readonly unresolved = new Set<object>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 这次运行里装好过的执行器（按互联电脑）；助手说没有就忘掉重装 */
  private readonly runners = new Map<string, string>();
  private readonly installOnce = singleFlight<string, RunnerInstallResult>();

  constructor(deps: RemoteChatDeps) {
    this.deps = {
      ...deps,
      exec: deps.exec ?? createSystemSshExecutor(),
      streamer: deps.streamer !== undefined ? deps.streamer : deps.exec === undefined ? createSystemSshStreamer() : null,
      now: deps.now ?? (() => Date.now()),
      intervalMs: deps.intervalMs ?? 2000,
      partialThrottleMs: deps.partialThrottleMs ?? 100,
      partialTimer: deps.partialTimer ?? unrefTimer,
      mirrorRecheckMs: deps.mirrorRecheckMs ?? 30_000,
      interconnect: deps.interconnect ?? ALWAYS_ON,
    };
    this.deps.interconnect.onChange((on) => {
      if (on) this.resume();
      else this.stopAll();
    });
  }

  private startPolling(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => void this.pollWatchers(), this.deps.intervalMs);
    if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
  }

  private resume(): void {
    if (this.watchers.size === 0) return;
    this.startPolling();
    void this.pollWatchers();
  }

  private viewKey(ref: RemoteSessionRef): string {
    return `${ref.host}${ref.dir}${ref.sessionId}${ref.mirror?.linkId ?? ""}`;
  }

  /** null = 是我的，或快照里还没有它（新开）。「我」用快照的 me，与侧栏分组同一个口径 */
  private readOnlyReason(ref: RemoteSessionRef): "mirror" | "not-mine" | null {
    if (ref.mirror !== undefined) return "mirror";
    const snapshot = this.deps.getSnapshot();
    const workspace = snapshot?.workspaces.find((candidate) => sameHostIn(snapshot, candidate.host, ref.host) && candidate.dir === ref.dir);
    const session = workspace?.sessions.find((candidate) => candidate.id === ref.sessionId);
    if (workspace === undefined || session === undefined) return null;
    if (session.origin !== undefined) return "mirror";
    return session.author !== null && session.author.id === workspace.me ? null : "not-mine";
  }

  /** 订阅者对快照：remote.json 读不出来回 unreadable（照推给界面、记成待定，读得出来了轮询再对），不抛到没人接的地方 */
  private async resolveWatched(ref: RemoteSessionRef): Promise<Resolved | ReadFailure> {
    try {
      return await this.resolve(ref);
    } catch (error) {
      if (error instanceof RemoteConfigDamaged) return { ok: false, failure: "unreadable", detail: error.message };
      throw error;
    }
  }

  /** 快照还没有 = 没法校验 = 当连不上处理 */
  private async resolve(ref: RemoteSessionRef): Promise<Resolved> {
    const config = await this.deps.loadConfig();
    const host = findRemoteHost(config, ref.host);
    if (config === null || host === undefined) {
      return { failure: "offline", detail: `no host named "${ref.host}" in remote.json` };
    }
    const snapshot = this.deps.getSnapshot();
    if (snapshot === null) {
      return { failure: "offline", detail: "no sidebar snapshot yet (never synced)" };
    }
    const workspace = snapshot.workspaces.find((candidate) => answersTo(host, candidate.host) && candidate.dir === ref.dir);
    if (workspace === undefined) {
      return { failure: "unknown-workspace", detail: `${ref.dir} is not a registered workspace on ${ref.host}` };
    }
    return { host, workspaceId: workspace.id };
  }

  private async pullInto(
    view: ViewData,
    host: RemoteHostConfig,
    sessionId: string,
  ): Promise<{ ok: true; added: string[]; changed: boolean } | ReadFailure> {
    if (view.mirror !== null) return this.pullMirror(view, view.mirror, host, sessionId);
    const sentOffset = view.offset;
    let fetched;
    try {
      fetched = await fetchTranscript(this.deps.exec, host.ssh, { sessionId, offset: sentOffset });
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.message };
      if (error instanceof HelperCallError && (error.code === "not-found" || error.code === "forbidden")) {
        // forbidden = 会话不在任何已登记工作区里：对「看共享工作区」这个功能来说等于不在
        return { ok: false, failure: "missing", detail: error.message };
      }
      return { ok: false, failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
    }
    // 不变式：view.offset 只进不退，view.lines 恰好是会话文件 [0, view.offset) 的每一行、各一次。拉取在飞时 follow
    // 可能已吃进同一段：再按发出时的起点追加会重复行、拨回偏移，所以偏移变了这次结果整个丢掉
    if (view.offset !== sentOffset) return { ok: true, added: [], changed: false };
    if (fetched.offset < sentOffset) {
      // 文件比视图读到的还短：被换了 / 截短了。手里的行不再是它的前缀：清空从头重读
      view.lines = [];
      view.records = [];
      view.offset = 0;
      view.size = 0;
      const reread = await this.pullInto(view, host, sessionId);
      return reread.ok ? { ...reread, changed: true } : reread;
    }
    if (fetched.lines.length > 0) {
      const converted = this.convert([...view.lines, ...fetched.lines]);
      if (!converted.ok) return converted;
      view.lines.push(...fetched.lines);
      view.records = converted.records;
    }
    view.offset = fetched.offset;
    view.size = fetched.size;
    view.turns = fetched.turns;
    view.live = fetched.live;
    await this.detectTurnFailure(view, host, sessionId);
    return { ok: true, added: fetched.lines, changed: fetched.lines.length > 0 };
  }

  /** 「暂时读不到」（一直在换代）这次什么都不改，下次再来。added 只用来判断有没有变化 */
  private async pullMirror(
    view: ViewData,
    mirror: MirrorView,
    host: RemoteHostConfig,
    sessionId: string,
  ): Promise<{ ok: true; added: string[]; changed: boolean } | ReadFailure> {
    const added: string[] = [];
    let changed = false;
    const epoch = mirror.epoch;
    for (let page = 0; page < MIRROR_MAX_PAGES; page += 1) {
      const sentGeneration = mirror.generation;
      const sentOffset = view.offset;
      let fetched;
      try {
        fetched = await fetchMirrorTranscript(this.deps.exec, host.ssh, {
          sessionId,
          linkId: mirror.linkId,
          cloudWorkspaceId: mirror.cloudWorkspaceId,
          offset: view.offset,
          generation: mirror.generation,
        });
      } catch (error) {
        if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.message };
        if (error instanceof HelperCallError && error.code === "not-found") return { ok: false, failure: "missing", detail: error.message };
        return { ok: false, failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
      }
      // 拉的途中视图停住 / 恢复过：这一页是按旧的代号与偏移读的，不动视图
      if (mirror.epoch !== epoch) return { ok: true, added: [], changed: false };
      // 不变式：同一代里 view.offset 只进不退，mirror.parsed 恰好是这一代已提交字节 [0, view.offset) 的每一行、各一次。
      // follow 已吃进同一段（含回退、换代）时再追加，回退掉的记录会复活、偏移被拨回，所以这一页丢掉
      if (mirror.generation !== sentGeneration || view.offset !== sentOffset) break;
      this.applyMirrorState(mirror, fetched.state);
      if (fetched.unsupported) {
        return { ok: false, failure: "unsupported-format", detail: "this copy was written in a format this version cannot read" };
      }
      if (fetched.pending) break;
      if (fetched.reset || mirror.generation !== fetched.generation) {
        mirror.generation = fetched.generation;
        mirror.parsed = [];
        view.offset = 0;
        changed = true;
      }
      if (fetched.lines.length > 0) {
        mirror.parsed.push(...parseMirrorLines(fetched.lines));
        added.push(...fetched.lines);
        changed = true;
      }
      view.size = fetched.size;
      if (fetched.offset === view.offset && fetched.offset < fetched.size) break; // 提交的一段不以换行结尾：下次再来
      view.offset = fetched.offset;
      if (view.offset >= fetched.size) break;
    }
    if (changed) view.records = effectiveMirrorRecords(mirror.parsed);
    // changed 而 added 为空：换了代、新的一代是空的——订阅者也要看到「整份换掉了」
    return { ok: true, added, changed };
  }

  private applyMirrorState(mirror: MirrorView, state: MirrorState): void {
    // 按互联电脑的钟只进不退：晚回来的拉取带的是更早的观察，不许盖掉 follow 推的新状态。
    // 差一分钟以上当作互联电脑的钟被往回拨了，照收，免得状态从此冻住
    const current = mirror.state;
    if (current !== null && state.now < current.now && current.now - state.now < STALE_STATE_MS) return;
    mirror.state = state;
    mirror.skew = cloudSkew(state.now, this.deps.now());
  }

  private convert(lines: readonly string[]): { ok: true; records: RemoteRecord[] } | ReadFailure {
    const first = lines[0];
    if (first !== undefined && isAgentLogHeader(first)) {
      const version = agentLogVersion(first);
      if (version !== 1) return { ok: false, failure: "unsupported-format", detail: `session log version ${String(version)}` };
      return { ok: true, records: effectiveMirrorRecords(parseMirrorLines(lines.slice(1))) };
    }
    try {
      return { ok: true, records: recordsFromClaudeCodeLines(lines).records };
    } catch (error) {
      return { ok: false, failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 游标对不上（重启丢了缓存）自动从头重读并标 reset */
  async read(ref: RemoteSessionRef, cursor?: string): Promise<RemoteReadResult> {
    const resolved = await this.resolve(ref);
    if ("failure" in resolved) {
      // read 的失败码没有 unknown-workspace：工作区不在名单里 = 这条会话对这个功能不存在
      return { ok: false, failure: resolved.failure === "unknown-workspace" ? "missing" : resolved.failure, detail: resolved.detail };
    }
    if (ref.mirror === undefined && cursor !== undefined) {
      const offset = Number.parseInt(cursor, 10);
      if (!Number.isInteger(offset) || offset < 0) {
        return { ok: false, failure: "unreadable", detail: `malformed cursor: ${String(cursor).slice(0, 40)}` };
      }
    }
    return this.syncView(ref, resolved, cursor);
  }

  /** 不留视图：长跑的应用里 agent 读再多条会话也不在这里攒缓存，界面开着的那条 watch 视图不动 */
  async readDetached(ref: RemoteSessionRef): Promise<RemoteReadResult> {
    const resolved = await this.resolve(ref);
    if ("failure" in resolved) {
      return { ok: false, failure: resolved.failure === "unknown-workspace" ? "missing" : resolved.failure, detail: resolved.detail };
    }
    return this.pullResult({ ...emptyViewData(ref), jsonById: new Map() }, resolved, ref);
  }

  get retainedViewCount(): number {
    return this.views.size + this.watchViews.size;
  }

  /** 同一 session 的并发读共享一次同步 */
  private syncView(ref: RemoteSessionRef, resolved: { host: RemoteHostConfig; workspaceId: string }, cursor: string | undefined): Promise<RemoteReadResult> {
    const key = this.viewKey(ref);
    const running = this.viewSyncing.get(key);
    if (running !== undefined) return running;
    const task = this.doSyncView(ref, resolved, cursor, key).finally(() => this.viewSyncing.delete(key));
    this.viewSyncing.set(key, task);
    return task;
  }

  private async doSyncView(
    ref: RemoteSessionRef,
    resolved: { host: RemoteHostConfig; workspaceId: string },
    cursor: string | undefined,
    key: string,
  ): Promise<RemoteReadResult> {
    let view = this.views.get(key);
    if (view === undefined || cursor === undefined || cursorOf(view) !== cursor) {
      view = { ...emptyViewData(ref), jsonById: new Map() };
      this.views.set(key, view);
    }
    return this.pullResult(view, resolved, ref);
  }

  private async pullResult(view: SessionView, resolved: { host: RemoteHostConfig; workspaceId: string }, ref: RemoteSessionRef): Promise<RemoteReadResult> {
    if (view.mirror !== null) view.mirror.cloudWorkspaceId = resolved.workspaceId;
    const pulled = await this.pullInto(view, resolved.host, ref.sessionId);
    if (!pulled.ok) return pulled;
    const { batch, reset, json } = diffRecords(view.records, view.jsonById, view.jsonById.size === 0);
    view.jsonById = json;
    return {
      ok: true,
      records: batch,
      authors: authorsOf(view, batch),
      reset,
      cursor: cursorOf(view),
      turn: view.live === null ? null : liveToTurn(view.live),
      turnFailure: view.turnFailure,
      ...mirrorInfoOf(view),
    };
  }

  /**
   * 轮询路径与 follow 重连后补查用（follow 在线时回合结束事件直接带结果）。看「最新回合查没查过」而不看 live→null 跳变，
   * 一次性的 read 也能补上。读 ndjson 的尾部：开了逐字增量后文件很长，result 在最后
   */
  private async detectTurnFailure(view: ViewData, host: RemoteHostConfig, sessionId: string, endedTurnId?: string): Promise<void> {
    if (view.mirror !== null) return; // 副本没有回合账本
    if (view.live !== null) {
      view.turnFailure = null;
      return;
    }
    // follow 刚报结束的那一轮：账本更新可能还在路上，不看 view.turns
    const latest = endedTurnId === undefined ? view.turns.at(-1) : { turnId: endedTurnId };
    if (latest === undefined || latest.turnId === "" || view.failureCheckedTurnId === latest.turnId) return;
    view.failureCheckedTurnId = latest.turnId;
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      let tail = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, {
        cmd: "tail",
        args: { sessionId, turnId: latest.turnId, offset: 0 },
      });
      // 一次只回 256KB：文件更长就再读最后 256KB（切进来的半行解析不了，自然跳过）
      const size = typeof tail === "object" && tail !== null ? Reflect.get(tail, "size") : null;
      const got = typeof tail === "object" && tail !== null ? Reflect.get(tail, "offset") : null;
      if (typeof size === "number" && typeof got === "number" && size > got) {
        tail = await callHelper<unknown>(this.deps.exec, host.ssh, helperPath, {
          cmd: "tail",
          args: { sessionId, turnId: latest.turnId, offset: Math.max(0, size - 262_144) },
        });
      }
      // 读尾部期间又起了新一轮：结论作废（新回合起来时 turnFailure 已清）
      if (view.live !== null) return;
      const failed = typeof tail === "object" && tail !== null ? Reflect.get(tail, "failed") : null;
      view.turnFailure = parseTurnFailure(latest.turnId, tail) ?? (typeof failed === "string" && failed !== "" ? classifyTurnFailure(latest.turnId, failed.slice(0, 300)) : null);
    } catch {
      // 查失败原因本身失败（回合输出被清了等）：不挡读取主路
    }
  }

  /** 一个窗口同时只看一条：watch 新的即隐式退订旧的 */
  async watch(key: object, ref: RemoteSessionRef, sink: (update: RemoteTranscriptUpdate) => void): Promise<void> {
    this.unwatch(key);
    const viewKey = this.viewKey(ref);
    const watcher: Watcher = { ref, viewKey, sink, sent: new Map(), sentVersion: -1, lastPushKey: "", cacheKey: null };
    this.watchers.set(key, watcher);
    if (!this.deps.interconnect.on()) {
      this.pushResultTo(watcher, { ok: false, failure: "offline", detail: INTERCONNECT_OFF_DETAIL }, true);
      this.unresolved.add(key);
      return;
    }
    this.startPolling();
    // 先推本机缓存（不碰网络）；视图本身不从缓存起步，照旧从头向互联电脑读，第一推是整份 reset
    const cache = this.deps.cache ?? null;
    if (cache !== null) {
      // remote.json 读不出来就不先推缓存：找不到这台，照下面的轮询回
      const config = await this.deps.loadConfig().catch(() => null);
      const host = findRemoteHost(config, ref.host);
      if (this.watchers.get(key) !== watcher) return;
      if (host !== undefined) {
        watcher.cacheKey = { hostId: host.id, dir: ref.dir, sessionId: ref.sessionId, linkId: ref.mirror?.linkId ?? null };
        const cached = await cache.load(watcher.cacheKey);
        if (this.watchers.get(key) !== watcher) return;
        if (cached !== null) this.pushResultTo(watcher, cached, true);
      }
    }
    const resolved = await this.resolveWatched(ref);
    if (this.watchers.get(key) !== watcher) return;
    if ("failure" in resolved) {
      this.pushResultTo(watcher, unresolvedFailure(resolved), true);
      // 还对不上快照（刚启动还没同步过等）：没有视图就没人轮询它，记成待定，轮询时再对
      this.unresolved.add(key);
      return;
    }
    await this.attach(key, watcher, resolved);
  }

  private async attach(key: object, watcher: Watcher, resolved: Extract<Resolved, { host: RemoteHostConfig }>): Promise<void> {
    const { ref, viewKey } = watcher;
    let view = this.watchViews.get(viewKey);
    if (view === undefined) {
      view = {
        ...emptyViewData(ref),
        key: viewKey,
        ref,
        host: resolved.host,
        version: 0,
        json: new Map(),
        jsonVersion: -1,
        persisted: new Map(),
        partial: null,
        stopped: null,
        partialTimer: null,
        stream: null,
        polling: null,
        failure: null,
        cacheKey: watcher.cacheKey,
        reported: null,
      };
      this.watchViews.set(viewKey, view);
    }
    if (view.mirror !== null) view.mirror.cloudWorkspaceId = resolved.workspaceId;
    // follow 已在线的视图不拉，直接把当前全量推给新订阅者
    if (view.stream?.currentState !== "live") await this.pollView(view);
    if (this.watchers.get(key) !== watcher) return;
    this.reportTurn(view);
    this.pushTo(watcher, view, true);
    this.ensureStream(view);
  }

  unwatch(key: object): void {
    this.unresolved.delete(key);
    const watcher = this.watchers.get(key);
    if (watcher === undefined) return;
    this.watchers.delete(key);
    if (![...this.watchers.values()].some((other) => other.viewKey === watcher.viewKey)) this.dropView(watcher.viewKey);
    if (this.watchers.size === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get watcherCount(): number {
    return this.watchers.size;
  }

  followState(ref: RemoteSessionRef): FollowState | null {
    return this.watchViews.get(this.viewKey(ref))?.stream?.currentState ?? null;
  }

  private dropView(viewKey: string): void {
    const view = this.watchViews.get(viewKey);
    if (view === undefined) return;
    console.log(`[remote] follow ${view.ref.sessionId.slice(0, 8)} no watchers left, stopping`);
    this.watchViews.delete(viewKey);
    if (view.cacheKey !== null) this.deps.cache?.release(view.cacheKey);
    view.stream?.stop();
    view.stream = null;
    view.partialTimer?.();
    view.partialTimer = null;
  }

  private watchersOf(viewKey: string): Watcher[] {
    return [...this.watchers.values()].filter((watcher) => watcher.viewKey === viewKey);
  }

  private async pollWatchers(): Promise<void> {
    if (!this.deps.interconnect.on()) return;
    // 待定的订阅者：再对一次快照（只读本机，不碰网络）；对上了就建视图，跟着下面的轮询走
    for (const key of [...this.unresolved]) {
      const watcher = this.watchers.get(key);
      if (watcher === undefined) {
        this.unresolved.delete(key);
        continue;
      }
      const resolved = await this.resolveWatched(watcher.ref);
      if (this.watchers.get(key) !== watcher || !this.unresolved.has(key)) continue;
      if ("failure" in resolved) {
        this.pushResultTo(watcher, unresolvedFailure(resolved), false);
        continue;
      }
      this.unresolved.delete(key);
      await this.attach(key, watcher, resolved);
    }
    for (const view of [...this.watchViews.values()]) {
      if (view.mirror?.halted === true) {
        await this.recheckHalted(view, view.mirror);
        continue;
      }
      if (view.stream?.currentState === "live") continue;
      await this.pollView(view);
      if (this.watchViews.get(view.key) !== view) continue;
      this.pushView(view);
    }
  }

  private pollView(view: WatchView): Promise<void> {
    if (view.polling !== null) return view.polling;
    const task = (async () => {
      const resolved = await this.resolve(view.ref);
      if ("failure" in resolved) {
        view.failure = {
          ok: false,
          failure: resolved.failure === "unknown-workspace" ? "missing" : resolved.failure,
          detail: resolved.detail,
        };
        return;
      }
      view.host = resolved.host;
      if (view.mirror !== null) view.mirror.cloudWorkspaceId = resolved.workspaceId;
      const hadLive = view.live;
      const epoch = view.mirror?.epoch;
      const pulled = await this.pullInto(view, resolved.host, view.ref.sessionId);
      // 拉的途中 follow 已停住视图（或停住后又恢复）：拉到的是旧内容，丢掉，不然界面从「不再共享」又跳回旧记录
      if (view.mirror !== null && (view.mirror.halted || view.mirror.epoch !== epoch)) return;
      if (!pulled.ok) {
        view.failure = pulled;
        if (view.mirror !== null && haltsMirror(pulled)) this.haltMirror(view);
        return;
      }
      view.failure = null;
      if (pulled.changed) this.afterLinesApplied(view, pulled.added);
      if (view.live === null || view.live.turnId !== hadLive?.turnId) view.partial = null;
      if (view.live !== null && view.live.turnId !== view.stopped?.turnId) view.stopped = null;
    })().finally(() => {
      view.polling = null;
    });
    view.polling = task;
    return task;
  }

  private haltMirror(view: WatchView): void {
    if (view.mirror === null) return;
    view.mirror.halted = true;
    view.mirror.epoch += 1;
    view.mirror.checkedAt = this.deps.now();
    view.mirror.checkedSnapshot = this.deps.getSnapshot();
    view.stream?.stop();
    view.stream = null;
  }

  private recheckDue(view: WatchView, mirror: MirrorView): boolean {
    if (mirror.rechecking) return false;
    if (this.deps.now() - mirror.checkedAt >= this.deps.mirrorRecheckMs) return true;
    const snapshot = this.deps.getSnapshot();
    if (snapshot === null || snapshot === mirror.checkedSnapshot) return false;
    return snapshot.workspaces.some(
      (workspace) =>
        sameHostIn(snapshot, workspace.host, view.ref.host) &&
        workspace.dir === view.ref.dir &&
        workspace.sessions.some((session) => session.id === view.ref.sessionId && session.origin?.linkId === mirror.linkId),
    );
  }

  /** 从头读，不沿用旧代号 / 偏移：关联目录重建后代号可能与旧的相同而内容不同。没读到就什么都不推 */
  private async recheckHalted(view: WatchView, mirror: MirrorView): Promise<void> {
    if (!this.recheckDue(view, mirror)) return;
    mirror.rechecking = true;
    mirror.checkedAt = this.deps.now();
    mirror.checkedSnapshot = this.deps.getSnapshot();
    try {
      const resolved = await this.resolve(view.ref);
      if ("failure" in resolved) return;
      const fresh = emptyViewData(view.ref);
      const probe = fresh.mirror;
      if (probe === null) return;
      probe.cloudWorkspaceId = resolved.workspaceId;
      const pulled = await this.pullInto(fresh, resolved.host, view.ref.sessionId);
      if (!pulled.ok || this.watchViews.get(view.key) !== view || view.mirror !== mirror || !mirror.halted) return;
      view.host = resolved.host;
      mirror.cloudWorkspaceId = probe.cloudWorkspaceId;
      mirror.generation = probe.generation;
      mirror.parsed = probe.parsed;
      mirror.state = probe.state;
      mirror.skew = probe.skew;
      mirror.halted = false;
      mirror.epoch += 1;
      view.records = fresh.records;
      view.offset = fresh.offset;
      view.size = fresh.size;
      view.failure = null;
      view.version += 1;
      console.log(`[remote] follow ${view.ref.sessionId.slice(0, 8)} mirror copy is back, resuming`);
      this.pushView(view);
      this.ensureStream(view);
    } finally {
      mirror.rechecking = false;
    }
  }

  private ensureStream(view: WatchView): void {
    if (view.stream !== null || this.deps.streamer === null || view.mirror?.halted === true) return;
    const mirror = view.mirror;
    const stream = new FollowStream({
      exec: this.deps.exec,
      streamer: this.deps.streamer,
      target: view.host.ssh,
      sessionId: view.ref.sessionId,
      getOffset: () => view.offset,
      ...(mirror === null
        ? {}
        : {
            getExtra: () => ({
              mirror: { linkId: mirror.linkId, cloudWorkspaceId: mirror.cloudWorkspaceId },
              generation: mirror.generation,
              accept: MIRROR_FORMAT,
            }),
          }),
      onEvent: (event) => (mirror === null ? this.onFollowEvent(view, event) : this.onMirrorEvent(view, mirror, event)),
      onState: (state, detail) => {
        // follow 的每次上线 / 掉线 / 停都留一行：主进程日志里能还原「为什么退回了轮询」
        const sid = view.ref.sessionId.slice(0, 8);
        if (state === "down") console.warn(`[remote] follow ${sid} down: ${detail.slice(0, 200)}`);
        else if (state === "live" || state === "stopped") console.log(`[remote] follow ${sid} ${state}`);
      },
      ...this.deps.followOptions,
    });
    view.stream = stream;
    stream.start();
  }

  private onFollowEvent(view: WatchView, event: FollowEvent): void {
    if (this.watchViews.get(view.key) !== view) return;
    switch (event.kind) {
      case "hello": {
        if (event.offset !== view.offset) {
          // 起点对不上：文件比视图短（被换了）→ 视图从头来；否则（轮询抢先吃了一段）按当前偏移重连
          if (view.offset > event.size) this.resetViewData(view);
          view.stream?.restartNow(`offset mismatch: hello ${String(event.offset)} vs view ${String(view.offset)}`);
          return;
        }
        view.failure = null;
        view.turns = event.turns;
        const before = view.live;
        view.live = event.live;
        if (event.live === null || event.live.turnId !== view.partial?.turnId) view.partial = null;
        if (event.live !== null && event.live.turnId !== view.stopped?.turnId) view.stopped = null;
        if (before !== null && event.live === null) {
          // 断线期间回合结束了：没收到结束事件，按轮询那一套补查失败原因
          void this.detectTurnFailure(view, view.host, view.ref.sessionId).then(() => this.pushView(view));
          return;
        }
        this.pushView(view);
        return;
      }
      case "lines": {
        if (event.offset <= view.offset) return; // 轮询抢先吃过
        if (event.from !== view.offset) {
          view.stream?.restartNow(`lines gap: from ${String(event.from)} vs view ${String(view.offset)}`);
          return;
        }
        const converted = this.convert([...view.lines, ...event.lines]);
        if (!converted.ok) {
          view.failure = converted;
          this.pushView(view);
          return;
        }
        view.lines.push(...event.lines);
        view.records = converted.records;
        view.offset = event.offset;
        view.size = Math.max(view.size, event.offset);
        view.failure = null;
        this.afterLinesApplied(view, event.lines);
        this.pushView(view);
        return;
      }
      case "turn-start": {
        view.live = event.turn;
        view.turnFailure = null;
        view.stopped = null;
        // follow 每次接上活回合都从它输出的开头重放：累积从零开始，不会重复
        view.partial = { turnId: event.turn.turnId, messageId: "", blocks: new Map() };
        this.pushView(view);
        this.deps.requestSidebarSync();
        return;
      }
      case "turn-end": {
        if (view.live !== null && view.live.turnId !== event.turnId) return;
        // 没有 result = 没写完就停了：还没落盘的留着（得在 live 清掉之前取）
        const unfinished = event.result === null ? partialOf(view) : null;
        view.stopped = unfinished === null ? null : { ...unfinished, stopped: true };
        view.live = null;
        view.partial = null;
        if (event.result === null) {
          // 回合结束却没有 result 事件（claude 没走到 stream-json 就退出，比如没登录）：读输出尾部补查
          view.turnFailure = null;
          void this.detectTurnFailure(view, view.host, view.ref.sessionId, event.turnId).then(() => this.pushView(view));
          this.pushView(view);
          this.deps.requestSidebarSync();
          return;
        }
        view.failureCheckedTurnId = event.turnId;
        view.turnFailure = event.result.isError ? classifyTurnFailure(event.turnId, event.result.text) : null;
        this.pushView(view);
        this.deps.requestSidebarSync();
        return;
      }
      case "ledger":
        view.turns = event.turns;
        return;
      case "delta": {
        if (view.live === null || view.live.turnId !== event.turnId) return;
        let partial = view.partial;
        if (partial === null || partial.turnId !== event.turnId) {
          partial = { turnId: event.turnId, messageId: "", blocks: new Map() };
          view.partial = partial;
        }
        if (partial.messageId !== event.messageId) {
          // 新的一条消息（上一条的块很快会落进会话文件）
          partial.messageId = event.messageId;
          partial.blocks = new Map();
        }
        const block = partial.blocks.get(event.index);
        if (block === undefined || block.channel !== event.channel) {
          partial.blocks.set(event.index, { channel: event.channel, text: event.text });
        } else {
          block.text += event.text;
        }
        this.schedulePartialPush(view);
        return;
      }
      case "hb":
      case "bye":
      case "error":
        return;
    }
  }

  private onMirrorEvent(view: WatchView, mirror: MirrorView, event: FollowEvent): void {
    if (this.watchViews.get(view.key) !== view || mirror.halted) return;
    switch (event.kind) {
      case "hello": {
        if (event.mirror !== null) this.applyMirrorState(mirror, event.mirror);
        if (event.generation !== null && (event.generation !== mirror.generation || (event.offset === 0 && view.offset > event.size))) {
          // 断线期间主人那边整份换过：助手从 0 起，视图整份换掉
          this.resetMirror(view, mirror, event.generation);
        }
        if (event.offset !== view.offset) {
          view.stream?.restartNow(`offset mismatch: hello ${String(event.offset)} vs view ${String(view.offset)}`);
          return;
        }
        view.failure = null;
        this.pushView(view);
        return;
      }
      case "lines": {
        if (event.generation !== null && event.generation !== mirror.generation) {
          if (event.from !== 0) {
            view.stream?.restartNow(`generation gap: ${String(event.generation)} from ${String(event.from)}`);
            return;
          }
          this.resetMirror(view, mirror, event.generation);
        }
        if (event.offset <= view.offset) return;
        if (event.from !== view.offset) {
          view.stream?.restartNow(`lines gap: from ${String(event.from)} vs view ${String(view.offset)}`);
          return;
        }
        mirror.parsed.push(...parseMirrorLines(event.lines));
        view.records = effectiveMirrorRecords(mirror.parsed);
        view.offset = event.offset;
        view.size = Math.max(view.size, event.offset);
        view.failure = null;
        view.version += 1;
        this.pushView(view);
        return;
      }
      case "mirror":
        this.applyMirrorState(mirror, event.state);
        this.pushView(view);
        return;
      case "hb":
        // 心跳带着互联电脑的钟：主人掉线（aliveAt 不再更新）靠它被看出来
        if (event.t !== null && mirror.state !== null) {
          this.applyMirrorState(mirror, { ...mirror.state, now: event.t });
          this.pushView(view);
        }
        return;
      case "error": {
        const failure: ReadFailure | null =
          event.code === "not-found"
            ? { ok: false, failure: "missing", detail: event.message }
            : event.code === "unsupported-format"
              ? { ok: false, failure: "unsupported-format", detail: event.message }
              : null;
        if (failure === null) return; // 别的（连不上、助手坏了）：follow 自己重连，期间轮询
        view.failure = failure;
        this.haltMirror(view);
        this.pushView(view);
        return;
      }
      default:
        return;
    }
  }

  private resetMirror(view: WatchView, mirror: MirrorView, generation: number): void {
    mirror.generation = generation;
    mirror.parsed = [];
    view.records = [];
    view.offset = 0;
    view.size = 0;
    view.version += 1;
  }

  private resetViewData(view: WatchView): void {
    Object.assign(view, emptyViewData(view.ref));
    view.version += 1;
    view.persisted = new Map();
    view.partial = null;
    view.stopped = null;
  }

  private afterLinesApplied(view: WatchView, newLines: readonly string[]): void {
    view.version += 1;
    for (const line of newLines) {
      const counted = persistedBlocksOf(line);
      if (counted === null) continue;
      const current = view.persisted.get(counted.messageId) ?? { text: 0, thinking: 0 };
      current.text += counted.text;
      current.thinking += counted.thinking;
      view.persisted.delete(counted.messageId);
      view.persisted.set(counted.messageId, current);
      if (view.persisted.size > PERSISTED_KEEP) {
        const oldest = view.persisted.keys().next().value;
        if (oldest !== undefined) view.persisted.delete(oldest);
      }
    }
  }

  private schedulePartialPush(view: WatchView): void {
    if (view.partialTimer !== null) return;
    view.partialTimer = this.deps.partialTimer(() => {
      view.partialTimer = null;
      if (this.watchViews.get(view.key) === view) this.pushView(view);
    }, this.deps.partialThrottleMs);
  }

  private pushView(view: WatchView): void {
    // 立刻推的这次已经带上最新的 partial：挂着的节流推送作废
    if (view.partialTimer !== null) {
      view.partialTimer();
      view.partialTimer = null;
    }
    this.reportTurn(view);
    for (const watcher of this.watchersOf(view.key)) this.pushTo(watcher, view, false);
  }

  /** 只报看着它跑过的那一轮的结束：打开时就已经结束了的，侧栏本来就知道 */
  private reportTurn(view: WatchView): void {
    if (view.mirror !== null || view.failure !== null || this.deps.onTurn === undefined) return;
    const ref = { host: view.host.name, dir: view.ref.dir, sessionId: view.ref.sessionId };
    if (view.live !== null) {
      const key = `running:${view.live.turnId}`;
      if (view.reported === key) return;
      view.reported = key;
      this.deps.onTurn(ref, "running", view.live.turnId);
      return;
    }
    if (view.reported === null) return;
    const turnId = view.reported.slice(view.reported.indexOf(":") + 1);
    const state = view.turnFailure !== null && view.turnFailure.turnId === turnId ? "failed" : "waiting";
    const key = `${state}:${turnId}`;
    if (view.reported === key) return;
    view.reported = key;
    this.deps.onTurn(ref, state, turnId);
  }

  private currentJson(view: WatchView): Map<string, string> {
    if (view.jsonVersion !== view.version) {
      view.json = new Map(view.records.map((record) => [record.id, JSON.stringify(record)]));
      view.jsonVersion = view.version;
    }
    return view.json;
  }

  private pushTo(watcher: Watcher, view: WatchView, force: boolean): void {
    if (view.failure !== null) {
      this.pushResultTo(watcher, view.failure, force);
      return;
    }
    let batch: RemoteRecord[] = [];
    let reset = false;
    if (watcher.sentVersion !== view.version) {
      const diff = diffRecords(view.records, watcher.sent, watcher.sentVersion === -1, this.currentJson(view));
      batch = diff.batch;
      reset = diff.reset;
      watcher.sent = diff.json;
      watcher.sentVersion = view.version;
    }
    const partial = partialOf(view) ?? view.stopped;
    const result: RemoteReadResult = {
      ok: true,
      records: batch,
      authors: authorsOf(view, batch),
      reset,
      cursor: cursorOf(view),
      turn: view.live === null ? null : liveToTurn(view.live),
      turnFailure: view.turnFailure,
      partial,
      ...mirrorInfoOf(view),
    };
    this.pushResultTo(watcher, result, force || batch.length > 0 || reset);
  }

  private pushResultTo(watcher: Watcher, result: RemoteReadResult, force: boolean): void {
    // 内容只在这些东西变了时变：游标、活回合、失败、partial（长度足以区分：只增不减，换消息时 turn 或长度会变）
    const pushKey = result.ok
      ? `ok:${result.cursor}:${result.turn?.turnId ?? ""}:${result.turnFailure?.turnId ?? ""}:${
          result.partial === null || result.partial === undefined
            ? "-"
            : `${result.partial.turnId}/${String(result.partial.text.length)}/${String(result.partial.thinking.length)}`
        }:${result.mirror === undefined ? "" : `${String(result.mirror.syncedAt)}/${String(result.mirror.ownerOnline)}`}`
      : `err:${result.failure}:${result.detail}`;
    if (watcher.cacheKey !== null) this.deps.cache?.observe(watcher.cacheKey, result);
    if (!force && pushKey === watcher.lastPushKey) return;
    watcher.lastPushKey = pushKey;
    if (!result.ok) {
      // 失败之后再成功要重新给全量（界面在失败时可能清了记录）
      watcher.sent = new Map();
      watcher.sentVersion = -1;
    }
    watcher.sink({ ...watcher.ref, result });
  }

  /**
   * 带着会话引用的一句：先把引用交到那台上（linked-refs.ts），正文换成写好位置的那份再起回合；回合没起来就删掉这次写下的副本。
   * 不是我能发的会话、那台不在、没起名的，照原样交给下面去拒，一份副本都不写
   */
  async send(
    args: RemoteSessionRef & {
      isNew: boolean;
      text: string;
      model?: string;
      effort?: string;
      byAgent?: boolean;
      agent?: RemoteAgentChoice;
      refs?: readonly RemoteSendRef[];
      requestId?: string;
    },
  ): Promise<RemoteSendResult> {
    const { refs, ...plain } = args;
    if (refs === undefined || refs.length === 0 || this.readOnlyReason(plain) !== null) return this.sendPlain(plain);
    const resolved = await this.resolve(plain);
    if ("failure" in resolved || resolved.host.me === null) return this.sendPlain(plain);
    const delivered = await deliverRefs(
      { exec: this.deps.exec, getSnapshot: this.deps.getSnapshot, read: (ref) => this.readDetached(ref), ...this.deps.refSources },
      { host: resolved.host, identityId: resolved.host.me.id, me: resolved.host.me.name, sessionId: plain.sessionId, prompt: plain.text, refs },
    );
    if (!delivered.ok) return { started: false, failure: delivered.failure, detail: delivered.detail };
    const result = await this.sendPlain({ ...plain, text: delivered.prompt });
    if (result.started) await delivered.commit().catch(() => undefined);
    else if (delivered.written.length > 0) await dropRefCopies(this.deps.exec, resolved.host.ssh, { identityId: resolved.host.me.id, sessionId: plain.sessionId, keys: delivered.written });
    return result;
  }

  /** byAgent：这一轮是本机 Orbita 智能体交来的（交接）；助手登记主人时另记一笔，列表据此标出来 */
  private async sendPlain(
    args: RemoteSessionRef & { isNew: boolean; text: string; model?: string; effort?: string; byAgent?: boolean; agent?: RemoteAgentChoice; requestId?: string },
  ): Promise<RemoteSendResult> {
    const readOnly = this.readOnlyReason(args);
    if (readOnly === "mirror") {
      return { started: false, failure: "read-only", detail: "this session runs on its owner's computer; only they can send to it" };
    }
    if (readOnly === "not-mine") {
      return { started: false, failure: "read-only", detail: NOT_MINE_SEND };
    }
    const resolved = await this.resolve(args);
    if ("failure" in resolved) {
      return { started: false, failure: resolved.failure, detail: resolved.detail };
    }
    // 没起名不起回合：名字是必需的，不拿主机名兜底
    const me = resolved.host.me;
    if (me === null) return { started: false, failure: "no-name", detail: `no name chosen on ${resolved.host.name} yet` };
    const engine = args.isNew ? null : engineOf(this.summaryOf(args));
    const wanted = args.agent === undefined ? "claude-code" : "orbita";
    if (engine !== null && this.summaryOf(args) !== undefined && engine !== wanted) {
      return { started: false, failure: "engine", detail: `this session is run by ${engine === "orbita" ? "Orbita with its owner's own model" : "Claude Code"}` };
    }
    if (args.agent !== undefined) return this.sendAgent(args, args.agent, resolved.host, me.id, args.byAgent === true);
    // 一个可用的登录目录都没有就不起回合：没带登录目录的裸跑曾清空过凭据文件
    let claudeConfigDir = resolved.host.claudeConfigDir;
    if (claudeConfigDir === null && this.deps.resolveLoginDir !== undefined) {
      const login = await this.deps.resolveLoginDir(resolved.host);
      if (!login.ok) {
        if (login.failure === "config-damaged") throw new RemoteConfigDamaged(null);
        return { started: false, failure: login.failure, detail: login.detail };
      }
      claudeConfigDir = login.claudeConfigDir;
    }
    try {
      const result = await startTurn(this.deps.exec, resolved.host.ssh, {
        dir: args.dir,
        sessionId: args.sessionId,
        prompt: args.text,
        resume: !args.isNew,
        // 没选 = 互联电脑的默认（什么都不传）
        ...(args.model === undefined ? {} : { model: args.model }),
        ...(args.effort === undefined ? {} : { effort: args.effort }),
        claudePath: resolved.host.claudePath,
        claudeConfigDir,
        identityId: me.id,
        ...(args.byAgent === true ? { via: "agent" as const } : {}),
        ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
      });
      if (!result.started) return { started: false, busy: result.busy };
      this.deps.onTurn?.({ host: resolved.host.name, dir: args.dir, sessionId: args.sessionId }, "running", result.turnId);
      this.afterTurnChanged();
      return { started: true, turnId: result.turnId };
    } catch (error) {
      if (error instanceof HelperTransportError) return { started: false, failure: "offline", detail: error.message };
      if (error instanceof HelperCallError && error.code === "unknown-workspace") {
        return { started: false, failure: "unknown-workspace", detail: error.message };
      }
      // 本机记着的 id 不在互联电脑的名册里（名册被清过）：同没起名
      if (error instanceof HelperCallError && error.code === "no-identity") {
        return { started: false, failure: "no-name", detail: error.message };
      }
      // 快照里还没有这条（或快照旧了），助手按它记着的会话主人认出不是我的
      if (error instanceof HelperCallError && error.code === "not-owner") {
        return { started: false, failure: "read-only", detail: error.message };
      }
      if (error instanceof HelperCallError && error.code === "engine") return { started: false, failure: "engine", detail: error.message };
      return { started: false, failure: "spawn", detail: error instanceof Error ? error.message : String(error), ...(refusedBeforeSpawn(error) ? { notStarted: true as const } : {}) };
    }
  }

  private summaryOf(ref: RemoteSessionRef): RemoteSnapshot["workspaces"][number]["sessions"][number] | undefined {
    const snapshot = this.deps.getSnapshot();
    const workspace = snapshot?.workspaces.find((candidate) => sameHostIn(snapshot, candidate.host, ref.host) && candidate.dir === ref.dir);
    return workspace?.sessions.find((candidate) => candidate.id === ref.sessionId);
  }

  /** 设置页「装 Orbita」：不等发话现在就放；已经放着的那份由助手认出来，不重传 */
  async prepareRunner(target: Pick<RemoteHostConfig, "ssh" | "name">): Promise<RunnerInstallResult> {
    return this.ensureRunner(target, true);
  }

  /** 执行器先放好（同一台互联电脑同一时刻只放一次），再起一轮；密钥只在这一趟 ssh 的 stdin 里 */
  private async ensureRunner(host: Pick<RemoteHostConfig, "ssh" | "name">, fresh: boolean): Promise<RunnerInstallResult> {
    const known = this.runners.get(host.ssh);
    if (known !== undefined && !fresh) return { ok: true, name: known };
    const source = this.deps.runnerSource;
    if (source === undefined) return { ok: false, failure: "build", detail: "this build of Orbita carries no runner" };
    const result = await this.installOnce(host.ssh, () =>
      installRunner({ exec: this.deps.exec, target: host.ssh, source, onState: (state) => this.deps.onRunnerInstall?.({ host: host.name, state }) }),
    );
    if (result.ok) this.runners.set(host.ssh, result.name);
    else this.runners.delete(host.ssh);
    return result;
  }

  private async sendAgent(
    args: RemoteSessionRef & { isNew: boolean; text: string; requestId?: string },
    choice: RemoteAgentChoice,
    host: RemoteHostConfig,
    identityId: string,
    byAgent: boolean,
  ): Promise<RemoteSendResult> {
    const resolver = this.deps.resolveAgentProvider;
    if (resolver === undefined) return { started: false, failure: "provider", detail: "no model services on this computer" };
    const place = this.deps.placeOf?.(host) ?? null;
    const subAgents = (await this.deps.subAgentsOf?.(host).catch(() => null)) ?? null;
    let fresh = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const runner = await this.ensureRunner(host, fresh);
      if (!runner.ok) {
        const failure = runner.failure === "old-helper" ? "old-helper" : runner.failure === "offline" ? "offline" : "runner";
        return { started: false, failure, detail: runner.detail, install: runner.failure };
      }
      const provider = await resolver(choice.providerId, choice.modelId);
      if (!provider.ok) return { started: false, failure: "provider", detail: provider.detail };
      try {
        const result = await startAgentTurn(this.deps.exec, host.ssh, {
          dir: args.dir,
          sessionId: args.sessionId,
          prompt: args.text,
          runner: runner.name,
          provider: provider.secrets,
          label: provider.label,
          modelId: choice.modelId,
          thinkingLevel: choice.thinkingLevel,
          identityId,
          ...(byAgent ? { via: "agent" as const } : {}),
          ...(place === null ? {} : { place }),
          ...(subAgents === null ? {} : { subAgents }),
          ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
        });
        if (!result.started) return { started: false, busy: result.busy };
        this.deps.onTurn?.({ host: host.name, dir: args.dir, sessionId: args.sessionId }, "running", result.turnId);
        this.afterTurnChanged();
        return { started: true, turnId: result.turnId };
      } catch (error) {
        if (error instanceof HelperCallError && error.code === "no-runner" && attempt === 0) {
          fresh = true;
          continue;
        }
        return { started: false, ...agentStartFailure(error), ...(refusedBeforeSpawn(error) ? { notStarted: true as const } : {}) };
      }
    }
    return { started: false, failure: "runner", detail: "the runner went missing right after it was installed" };
  }

  async stop(args: RemoteSessionRef & { turnId: string }): Promise<RemoteStopResult> {
    const readOnly = this.readOnlyReason(args);
    if (readOnly === "mirror") {
      return { stopped: false, reason: "read-only", detail: "this session runs on its owner's computer; only they can stop it" };
    }
    if (readOnly === "not-mine") {
      return { stopped: false, reason: "read-only", detail: NOT_MINE_STOP };
    }
    const resolved = await this.resolve(args);
    if ("failure" in resolved) {
      return { stopped: false, reason: "offline", detail: resolved.detail };
    }
    try {
      const result = await stopTurn(this.deps.exec, resolved.host.ssh, {
        sessionId: args.sessionId,
        turnId: args.turnId,
        identityId: resolved.host.me?.id ?? null,
      });
      if (!result.stopped) return { stopped: false, reason: "not-running", detail: result.reason ?? "not-running" };
      this.deps.onTurn?.({ host: resolved.host.name, dir: args.dir, sessionId: args.sessionId }, "waiting", args.turnId);
      this.afterTurnChanged();
      return { stopped: true };
    } catch (error) {
      if (error instanceof HelperTransportError) return { stopped: false, reason: "offline", detail: error.message };
      if (error instanceof HelperCallError && error.code === "not-owner") return { stopped: false, reason: "read-only", detail: error.message };
      return { stopped: false, reason: "not-running", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 标题记在互联电脑上；侧栏、标题、交接与选择器都从下一份快照拿 */
  renameSession(args: RemoteRenameSessionArgs): Promise<RemoteSessionEditResult> {
    return this.editSession(args, (target, identityId) => renameRemoteSession(this.deps.exec, target, { sessionId: args.sessionId, title: args.title, identityId }));
  }

  /** 互联电脑上挪进回收的文件夹，三十天后才真删；正开着它的看到「已经不在了」 */
  async deleteSession(args: RemoteSessionRef): Promise<RemoteSessionEditResult> {
    const deleted: { referrer: string | null } = { referrer: null };
    const result = await this.editSession(args, async (target, identityId, hostId) => {
      await deleteRemoteSession(this.deps.exec, target, { sessionId: args.sessionId, identityId });
      deleted.referrer = linkedReferrerKey(hostId, args.sessionId);
    });
    if (result.ok && deleted.referrer !== null) await this.deps.onLinkedSessionDeleted?.(deleted.referrer).catch(() => undefined);
    return result;
  }

  private async editSession(ref: RemoteSessionRef, call: (target: string, identityId: string, hostId: string) => Promise<void>): Promise<RemoteSessionEditResult> {
    if (this.readOnlyReason(ref) !== null) return { ok: false, failure: "read-only", detail: NOT_MINE_EDIT };
    const resolved = await this.resolve(ref);
    if ("failure" in resolved) return { ok: false, failure: resolved.failure === "offline" ? "offline" : "missing", detail: resolved.detail };
    const identityId = resolved.host.me?.id;
    if (identityId === undefined) return { ok: false, failure: "read-only", detail: `no name chosen on ${resolved.host.name} yet` };
    try {
      await call(resolved.host.ssh, identityId, resolved.host.id);
    } catch (error) {
      return sessionEditFailure(error);
    }
    this.deps.requestSidebarSync();
    return { ok: true };
  }

  /** 设置里没有这台：remote.json 读得清楚才算真移走了；读不清楚（坏了、权限）或没给判断的办法 = 不知道 */
  private async hostFor(ref: RemoteSessionRef): Promise<{ host: RemoteHostConfig } | { failure: "gone" | "unknown"; detail: string }> {
    const unknown = { failure: "unknown", detail: `no host named "${ref.host}" in remote.json, and remote.json could not be read cleanly` } as const;
    if (this.deps.readConfig === undefined) {
      const host = findRemoteHost(await this.deps.loadConfig(), ref.host);
      return host !== undefined ? { host } : unknown;
    }
    const read = await this.deps.readConfig().catch(() => null);
    if (read === null) return unknown;
    const host = findRemoteHost(read.state === "ok" ? read.config : read.state === "damaged" ? read.partial : null, ref.host);
    if (host !== undefined) return { host };
    // 读得出来、里面真没有它才算移走了；文件不在也是不知道（应用自己从不删这份文件）
    if (read.state !== "ok") return unknown;
    return { failure: "gone", detail: `the linked computer "${ref.host}" is no longer set up in this app` };
  }

  /**
   * 只读这一轮输出的尾部，不读整份会话记录（长跑的会话记录可能有几十 MB，每分钟问一次读不起）。
   * 连不上 = unreachable（看守退避再问）；没有输出文件按失败；那台电脑从设置里移走了 = gone。
   * 工作区不在快照里照样去问：回合不认工作区，快照缺它也可能只是那台第一次同步就没连上
   */
  async turnOutcome(ref: RemoteSessionRef, turnId: string): Promise<TurnOutcome | { state: "gone"; detail: string }> {
    const resolved = await this.resolve(ref);
    let ssh: string;
    if ("failure" in resolved) {
      const found = await this.hostFor(ref);
      if ("failure" in found) return found.failure === "gone" ? { state: "gone", detail: found.detail } : { state: "unreachable", detail: resolved.detail };
      if (resolved.failure !== "unknown-workspace") return { state: "unreachable", detail: resolved.detail };
      ssh = found.host.ssh;
    } else {
      ssh = resolved.host.ssh;
    }
    try {
      const probe = await tailTurn(this.deps.exec, ssh, { sessionId: ref.sessionId, turnId, offset: PAST_END });
      if (!probe.done) return { state: "running" };
      const tail = await tailTurn(this.deps.exec, ssh, {
        sessionId: ref.sessionId,
        turnId,
        offset: Math.max(0, probe.size - TAIL_WINDOW),
      });
      let data = tail.data;
      let finalText = lastResultText(data);
      if (finalText === null && probe.size > TAIL_WINDOW) {
        // result 行比尾窗还长：往前多读一段，逐页接起来再找
        data = await this.readTurnRange(ssh, ref.sessionId, turnId, Math.max(0, probe.size - RESULT_WINDOW_MAX), probe.size);
        finalText = lastResultText(data);
      }
      const failed = tail.failed ?? probe.failed;
      const failure = parseTurnFailure(turnId, { data }) ?? (failed === null ? null : classifyTurnFailure(turnId, failed));
      return {
        state: "ended",
        failure: failure === null ? null : { code: failure.code === "runner" ? "failed" : failure.code, detail: failure.detail },
        finalText,
      };
    } catch (error) {
      if (error instanceof HelperTransportError) return { state: "unreachable", detail: error.message };
      if (error instanceof HelperCallError && error.code === "not-found") {
        return { state: "ended", failure: { code: "failed", detail: "the turn left no output (it did not start)" }, finalText: null, noOutput: true };
      }
      // 助手回了看不懂的东西等：不当结束（会话可能还在跑），当这一次没问到
      return { state: "unreachable", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 这条会话在互联电脑账本里起过的回合，与发出去了、还没在账本里记下 start 的那几次（交接据此认一笔说不准的发送）。
   * 三种回答不折在一起：listed = 问到了；unknown = 问到了助手、它说不准（账本读不了、回的看不懂、老助手找不到会话文件）；
   * unreachable = 没问到；gone = 那台电脑从设置里移走了，再也问不到
   */
  async turnStarts(ref: RemoteSessionRef, requestId?: string): Promise<TurnStarts> {
    if (!(this.deps.interconnect ?? ALWAYS_ON).on()) return { kind: "unreachable", detail: INTERCONNECT_OFF_DETAIL };
    const found = await this.hostFor(ref);
    if ("failure" in found) return found.failure === "gone" ? { kind: "gone", detail: found.detail } : { kind: "unreachable", detail: found.detail };
    const ssh = found.host.ssh;
    try {
      const helperPath = await ensureHelper(this.deps.exec, ssh);
      return parseTurnStarts(await callHelper<unknown>(this.deps.exec, ssh, helperPath, { cmd: "turn-starts", args: { sessionId: ref.sessionId, ...(requestId !== undefined ? { requestId } : {}) } }, 60_000));
    } catch (error) {
      if (error instanceof HelperTransportError) return { kind: "unreachable", detail: error.message };
      if (error instanceof HelperCallError && error.code === "unknown-command") return this.transcriptTurns(ssh, ref.sessionId);
      return { kind: "unknown", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 老助手没有 turn-starts：从 transcript 带的账本回合里认。它只在有会话文件时（或 start 不到 60 秒时）回账本，
   * 还按名册筛掉认不出的起的人，所以「列出来的里没有」不能当「没起过」：exhaustive = false
   */
  private async transcriptTurns(ssh: string, sessionId: string): Promise<TurnStarts> {
    for (const offset of [PAST_END, 0]) {
      try {
        const turns = (await fetchTranscript(this.deps.exec, ssh, { sessionId, offset })).turns.map((turn) => ({ turnId: turn.turnId, notStarted: null, requestId: null }));
        return { kind: "listed", turns, attempts: [], windowAge: null, exhaustive: false, requestIds: false };
      } catch (error) {
        if (error instanceof HelperTransportError) return { kind: "unreachable", detail: error.message };
        if (!(error instanceof HelperCallError && error.code === "not-found")) return { kind: "unknown", detail: error instanceof Error ? error.message : String(error) };
      }
    }
    return { kind: "unknown", detail: "the helper on the linked computer is older and finds no session file for it yet" };
  }

  private async readTurnRange(target: string, sessionId: string, turnId: string, from: number, to: number): Promise<string> {
    let offset = from;
    let data = "";
    while (offset < to) {
      const page = await tailTurn(this.deps.exec, target, { sessionId, turnId, offset });
      if (page.offset <= offset) break;
      data += page.data;
      offset = page.offset;
    }
    return data;
  }

  /** 新开会话的标题靠侧栏同步跟上；follow 在线的视图不用刷（回合起止会经 follow 推过来） */
  private afterTurnChanged(): void {
    this.deps.requestSidebarSync();
    void this.pollWatchers();
  }

  stopAll(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.watchers.clear();
    this.unresolved.clear();
    for (const key of [...this.watchViews.keys()]) this.dropView(key);
  }
}

function liveToTurn(live: LiveTurn): RemoteTurn {
  return { turnId: live.turnId, by: live.by, startedAt: live.startedAt };
}

/** 有 id 消失（rewind 砍了旧枝）或从没给过 → reset 全量；否则给新增 + 内容变了的那些 */
function diffRecords(
  records: readonly RemoteRecord[],
  sent: ReadonlyMap<string, string>,
  fresh: boolean,
  precomputed?: Map<string, string>,
): { batch: RemoteRecord[]; reset: boolean; json: Map<string, string> } {
  const next = precomputed ?? new Map(records.map((record) => [record.id, JSON.stringify(record)]));
  const removed = [...sent.keys()].some((id) => !next.has(id));
  const reset = fresh || removed;
  const batch = reset ? [...records] : records.filter((record) => sent.get(record.id) !== next.get(record.id));
  return { batch, reset, json: next };
}

function parseMirrorLines(lines: readonly string[]): RemoteRecord[] {
  const out: RemoteRecord[] = [];
  for (const line of lines) {
    const record = recordFromMirrorLine(line);
    if (record !== null) out.push(record);
  }
  return out;
}

function mirrorInfoOf(view: ViewData): { mirror?: { syncedAt: number; ownerOnline: boolean } } {
  const state = view.mirror?.state;
  if (view.mirror === null || state === null || state === undefined) return {};
  return { mirror: { syncedAt: state.syncedAt - view.mirror.skew, ownerOnline: ownerOnline(state.aliveAt, state.now) } };
}

function isTranscriptItem(record: RemoteRecord): record is TranscriptItem {
  return record.role === "user" || record.role === "assistant" || record.role === "tool";
}

/** 没有署名的给 null：经 Orca / 命令行发的不标、也不当成「我」。镜像会话不署名：整条都是主人的 */
function authorsOf(view: ViewData, batch: readonly RemoteRecord[]): RemoteUserAuthor[] {
  if (view.mirror !== null || !batch.some((record) => record.role === "user")) return [];
  const attribution = attributeTurns(view.records.filter(isTranscriptItem), view.turns);
  const authors: RemoteUserAuthor[] = [];
  for (const record of batch) {
    if (record.role !== "user") continue;
    authors.push({ recordId: record.id, author: attribution.get(record.id) ?? null });
  }
  return authors;
}

/** Claude Code 每个非空内容块完成时落一行，同一条消息的各行共用 message.id */
export function persistedBlocksOf(line: string): { messageId: string; text: number; thinking: number } | null {
  if (!line.includes('"assistant"')) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null) return null;
  // Orbita 的记录：一条助手消息完成时整条落一行，id 即增量里的 messageId
  if (Reflect.get(obj, "role") === "assistant" && typeof Reflect.get(obj, "id") === "string") {
    return blocksOf(String(Reflect.get(obj, "id")), Reflect.get(obj, "content"));
  }
  if (Reflect.get(obj, "type") !== "assistant") return null;
  if (Reflect.get(obj, "isSidechain") === true) return null;
  const message: unknown = Reflect.get(obj, "message");
  if (typeof message !== "object" || message === null) return null;
  const messageId: unknown = Reflect.get(message, "id");
  const content: unknown = Reflect.get(message, "content");
  if (typeof messageId !== "string") return null;
  return blocksOf(messageId, content);
}

function blocksOf(messageId: string, content: unknown): { messageId: string; text: number; thinking: number } | null {
  if (!Array.isArray(content)) return null;
  let text = 0;
  let thinking = 0;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const type: unknown = Reflect.get(block, "type");
    const value: unknown = Reflect.get(block, type === "thinking" ? "thinking" : "text");
    if (typeof value !== "string" || value.trim() === "") continue;
    if (type === "text") text += 1;
    else if (type === "thinking") thinking += 1;
  }
  return { messageId, text, thinking };
}

/** 每个通道扣掉已落盘的前 N 个非空块：Claude Code 不为空白正文块落行，所以空白块不参与计数 */
function partialOf(view: WatchView): Partial | null {
  const partial = view.partial;
  if (view.live === null || partial === null || partial.turnId !== view.live.turnId || partial.messageId === "") return null;
  const persisted = view.persisted.get(partial.messageId) ?? { text: 0, thinking: 0 };
  const blocks = [...partial.blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
  const pick = (channel: "text" | "thinking"): string =>
    blocks
      .filter((block) => block.channel === channel && block.text.trim() !== "")
      .slice(persisted[channel])
      .map((block) => block.text)
      .join("\n\n");
  const text = pick("text");
  const thinking = pick("thinking");
  if (text === "" && thinking === "") return null;
  return { turnId: partial.turnId, text, thinking };
}

/** Claude Code 认证失败的说法（code.claude.com/docs/en/errors「Authentication errors」，及 -p / SDK 的「Failed to authenticate」） */
const AUTH_FAILURE =
  /failed to authenticate|authentication|oauth|invalid.{0,20}(api.?key|token)|unauthorized|not logged in|login expired|please run \/login|apikeyhelper script is failing/i;

/**
 * 起进程之后才可能出的错（start-failed：包装进程已经起了、等不到它报到；internal：没想到的异常，位置不明），
 * 以及没读懂助手回话的（bad-output / bad-exit / unknown）：说不准。其余是助手答了话、拒在起进程之前
 */
const AFTER_SPAWN_OR_UNREAD = new Set(["start-failed", "internal", "bad-output", "bad-exit", "unknown"]);

function refusedBeforeSpawn(error: unknown): boolean {
  return error instanceof HelperCallError && !AFTER_SPAWN_OR_UNREAD.has(error.code);
}

function agentStartFailure(error: unknown): { failure: Extract<RemoteSendResult, { failure: string }>["failure"]; detail: string } {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof HelperTransportError) return { failure: "offline", detail };
  if (!(error instanceof HelperCallError)) return { failure: "spawn", detail };
  switch (error.code) {
    case "unknown-workspace":
      return { failure: "unknown-workspace", detail };
    case "no-identity":
      return { failure: "no-name", detail };
    case "not-owner":
      return { failure: "read-only", detail };
    case "engine":
      return { failure: "engine", detail };
    case "unknown-command":
      return { failure: "old-helper", detail };
    default:
      return { failure: "spawn", detail };
  }
}

const RUNNER_FAILURE = "runner:";

export function classifyTurnFailure(turnId: string, detail: string): TurnFailure {
  if (detail.startsWith(RUNNER_FAILURE)) return { turnId, code: "runner", detail: detail.slice(RUNNER_FAILURE.length).trim().slice(0, 300) };
  const text = detail.slice(0, 300);
  return { turnId, code: AUTH_FAILURE.test(text) ? "auth" : "failed", detail: text };
}

/**
 * claude 的 stderr 与 stdout 并在同一个文件里：没有 is_error 的 result、却有一行不是 JSON 的认证失败原话 → auth；
 * 一个 result 都没有、却有一行以「error:」开头（回合开始前就拒了命令行，比如不认 --effort / --model 的值）→ failed
 */
export function parseTurnFailure(turnId: string, tailData: unknown): TurnFailure | null {
  if (typeof tailData !== "object" || tailData === null) return null;
  const text = Reflect.get(tailData, "data");
  if (typeof text !== "string") return null;
  let failure: TurnFailure | null = null;
  let plainAuth: string | null = null;
  let plainError: string | null = null;
  let sawResult = false;
  for (const line of text.split("\n")) {
    if (line.includes('"type":"result"') || line.includes('"type": "result"')) sawResult = true;
    if (!line.includes('"is_error"')) {
      const plain = line.trim();
      if (plain !== "" && !plain.startsWith("{") && AUTH_FAILURE.test(plain)) plainAuth = plain;
      else if (/^error:/i.test(plain)) plainError = plain;
      continue;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj !== "object" || obj === null) continue;
    if (Reflect.get(obj, "is_error") !== true) continue;
    const resultText = Reflect.get(obj, "result");
    failure = classifyTurnFailure(turnId, typeof resultText === "string" ? resultText : JSON.stringify(obj));
  }
  if (failure !== null) return failure;
  if (plainAuth !== null) return classifyTurnFailure(turnId, plainAuth);
  return plainError !== null && !sawResult ? classifyTurnFailure(turnId, plainError) : null;
}
