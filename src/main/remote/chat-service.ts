/**
 * 远程会话对话区的主进程服务：读记录 / 订阅增量 / 发话 / 停（契约在 shared/remote-sessions.ts 末尾）。
 *
 * - 读（read）：助手 transcript 按字节偏移拿完整行，累计后全量重转成 TranscriptItem（策略与实测见
 *   transcript.ts 文件头）；游标就是字节偏移的字符串形。增量按「id 消失 → reset 全量；同 id 内容变了 /
 *   新 id → 按 id 覆盖」算（rewind 会让旧枝的记录消失，文件却只增不减）。
 * - 订阅（watch）：按 webContents 记（IPC 层翻生命周期），一个窗口同时只看一条（watch 新的即隐式
 *   退订旧的）。同一条会话不论几个窗口在看，共用一份「看着的视图」与**一条 follow 连接**（助手的长驻
 *   命令，见 follow.ts / helper.ts 的 cmd_follow）：互联电脑上有新行立刻推过来；从 Orbita 发起的回合的
 *   逐字增量在这里攒成「正在写的那条回复」的全文，节流约 100ms 经 `partial` 推给界面；整条消息落进
 *   会话文件（records 里有了）的那次推送里同时把它的 partial 清掉，同一段话不会出现两遍。
 *   follow 连不上或中途断开 → 退回每 2 秒轮询 transcript；follow 恢复（收到 hello）→ 轮询自动停。
 *   每个订阅者自己记「推给它的是什么」（id → JSON），新订阅者第一推恒为全量 reset。
 *   最后一个订阅者走了 → 停掉 follow（kill 本机 ssh，互联电脑上的 follow 读到 stdin EOF 退出）。
 * - 发话 / 停：走 turns.ts 的 startTurn / stopTurn；claudeConfigDir / claudePath 从 remote.json 的
 *   主机配置取（不从 renderer 传）。成功后立刻触发一次侧栏快照同步 + 该会话的订阅者立刻刷新。
 * - 只有开会话的人能发、能停（2026-12-19）：快照里这条的 author 不是我（别人的 / 未署名的）或它是镜像会话，一律 read-only，
 *   不调助手（readOnlyReason）。快照里还没有的（刚新开、侧栏还没同步到）照常交给助手，助手按它记着的会话主人再拒一次（not-owner → read-only）。
 * - 失败原因码按契约：offline / spawn / unknown-workspace / no-login / no-name / read-only（send），offline / missing /
 *   unreadable / unsupported-format（read），not-running / offline / read-only（stop）。回合结束后的失败（含 Claude
 *   登录失效 auth）走 chunk 的 turnFailure。
 *
 * 镜像会话（ref.mirror 在场：别人本机会话的只读副本，2026-12-19）走同一套视图 / 订阅 / follow，只换读法：
 * - 拉取走助手 transcript 的 mirror 分支（mirror-read.ts），游标是「代号 + 字节偏移」；每行当不可信数据校验成
 *   RemoteRecord 存着，生效视图 = 主人本机同一份 foldReverts（回退 / 撤销 / 压缩在读时折叠）。代号变了（主人那边整份
 *   换过）视图整份换掉，订阅者收到 reset；
 * - follow 带 {mirror, generation, accept}：新提交的行、同步状态（mirror 事件）、心跳里互联电脑的钟都推过来；
 * - 副本 / 关联没了（停止共享、会话被删 / 归档 / 移出）→ missing，格式不认识 → unsupported-format：两者都停掉这条的
 *   follow 与 2 秒一次的轮询（不对着一个不在了的东西一直问），界面说清楚。但「没了」不一定是永久的（主人取消归档、
 *   上传端在同一个关联 id 下重建关联目录、互联电脑那边一时读不到），所以停住的视图仍低频复查：侧栏同步出一份新快照、
 *   且里面又列出了同一关联下的这条时立刻查一次；此外最多每 mirrorRecheckMs（默认 30 秒）查一次兜底。
 *   查到副本回来了 → 视图整份从头读（不沿用旧的代号 / 偏移：关联重建后代号可能撞上旧的）、清掉失败、推一次 reset、
 *   follow 接着跟；还是没有 / 连不上 → 什么都不推（界面继续说「不再共享」，不闪）。
 * - 发话 / 停一律 read-only，不调助手：ref 带 mirror，或快照里这条会话是副本，都算——不只靠界面停用（readOnlyReason）。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { MIRROR_FORMAT } from "../../shared/cloud-mirror.ts";
import type {
  RemoteReadResult,
  RemoteRecord,
  RemoteSendResult,
  RemoteSessionRef,
  RemoteSnapshot,
  RemoteStopResult,
  RemoteTranscriptChunk,
  RemoteTranscriptUpdate,
  RemoteTurn,
  RemoteUserAuthor,
} from "../../shared/remote-sessions.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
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

/** 一轮结束的失败。auth = Claude 登录失效（claudeConfigDir 没配 / 登录过期），界面给单独指引 */
export interface TurnFailure {
  turnId: string;
  code: "auth" | "failed";
  detail: string;
}

type Partial = NonNullable<RemoteTranscriptChunk["partial"]>;

/** 镜像会话的视图状态（ViewData.mirror；Claude Code 会话是 null） */
interface MirrorView {
  linkId: string;
  /** 目标共享工作区的 id（快照里那个工作区的 id，resolve 时填） */
  cloudWorkspaceId: string;
  /** 视图吃下的是哪一代；null = 还没读过 */
  generation: number | null;
  /** 逐行校验过的记录（副本里的顺序，没折叠）；生效视图由它折叠出来 */
  parsed: RemoteRecord[];
  state: MirrorState | null;
  /** 互联电脑钟 − 本机钟（取整到 10 秒） */
  skew: number;
  /** 副本没了 / 格式不认识：这条不再常规拉取、不再跟，只低频复查（见 recheckHalted） */
  halted: boolean;
  /** 停住之后上一次复查的时刻（本机钟；停住那一刻也算一次） */
  checkedAt: number;
  /** 上一次复查（或停住）时的侧栏快照：快照换了一份、又列出这条，才因侧栏而复查 */
  checkedSnapshot: RemoteSnapshot | null;
  /** 复查在飞（轮询定时器不等上一轮结束，防并发） */
  rechecking: boolean;
  /**
   * 停住 / 恢复各 +1。发出时与落定时不同的拉取是旧的：不许改视图（停住之前发出、恢复之后才回来的一次拉取
   * 带的是旧的代号与偏移，吃进来会把恢复后的视图弄乱）
   */
  epoch: number;
}

/** 一条会话到目前为止读到的东西（read 与 watch 各有各的，互不消费对方的增量） */
interface ViewData {
  lines: string[];
  offset: number;
  size: number;
  records: RemoteRecord[];
  turns: LedgerTurn[];
  live: LiveTurn | null;
  /** 已查过失败的回合 id（每个结束的回合只查一次） */
  failureCheckedTurnId: string | null;
  turnFailure: TurnFailure | null;
  mirror: MirrorView | null;
}

/** read() 用的视图：增量状态（jsonById）就挂在视图上，调用方拿游标续读 */
interface SessionView extends ViewData {
  jsonById: Map<string, string>;
}

/** 逐字增量攒出的「正在写的那条回复」：一条消息（messageId）的若干块（index → 正文 / 思考） */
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
  /** records 变一次 +1；订阅者按它判断要不要重算增量 */
  version: number;
  /** 当前 records 的 id → JSON（version 变了才重算） */
  json: Map<string, string>;
  jsonVersion: number;
  /** 会话文件里已经落盘的 assistant 块数（按 message.id）：partial 里扣掉这些，同一段话不画两遍 */
  persisted: Map<string, { text: number; thinking: number }>;
  partial: PartialState | null;
  /**
   * 没写完就结束的那一轮停下时写出来的（回合结束却没有 result：被停 / 进程被杀）：Claude Code 不落盘半截回复，
   * 留着给界面画成「已停止」，下一轮开始或视图重来时清掉
   */
  stopped: Partial | null;
  partialTimer: ReturnType<typeof setTimeout> | null;
  stream: FollowStream | null;
  /** 轮询中的那一次（同一视图不并发拉） */
  polling: Promise<void> | null;
  /** 最近一次失败（轮询拉不到）；成功后清掉 */
  failure: Extract<RemoteReadResult, { ok: false }> | null;
  /** 本机缓存里这条的键（见 Watcher.cacheKey）；没人看了据此落盘放掉 */
  cacheKey: ViewCacheKey | null;
}

interface Watcher {
  ref: RemoteSessionRef;
  viewKey: string;
  sink: (update: RemoteTranscriptUpdate) => void;
  /** 已推给它的记录：id → JSON（算它自己的增量） */
  sent: Map<string, string>;
  sentVersion: number;
  /** 上次推送的内容指纹：没变不推 */
  lastPushKey: string;
  /** 本机缓存里这条的键（没开缓存、或配置里找不到这台互联电脑时 null）：推给它的每一份都喂给缓存 */
  cacheKey: ViewCacheKey | null;
}

export interface RemoteChatDeps {
  /** 缺省 = 系统 ssh 执行器（测试注入本地执行器） */
  exec?: SshExecutor;
  /**
   * 长驻跟随用的流式执行器。缺省：没注入 exec（生产）时用系统 ssh；注入了 exec 而没给它（老测试）
   * 时不开流式、只轮询——免得测试悄悄去连一个叫 local 的真主机
   */
  streamer?: SshStreamer | null;
  loadConfig: () => Promise<RemoteConfig | null>;
  /** 当前侧栏快照（校验工作区在不在里面）；还没同步过是 null */
  getSnapshot: () => RemoteSnapshot | null;
  /** 发话 / 停 / 回合起止之后立刻触发一次侧栏快照同步 */
  requestSidebarSync: () => void;
  now?: () => number;
  /** 轮询间隔（follow 不在线时），默认 2000 */
  intervalMs?: number;
  /** partial 推送节流，默认 100 */
  partialThrottleMs?: number;
  /**
   * 主机配置里 claudeConfigDir 为 null（自动）时，发话前问它用哪个登录目录（设置服务按主机缓存探测结果）。
   * 不给 = 照配置原样（老测试）
   */
  resolveLoginDir?: (host: RemoteHostConfig) => Promise<LoginResolution>;
  /**
   * 本机缓存（view-cache.ts）：打开时先把上次看到的推给界面（不等网络），推给界面的每一份都喂给它（变了去抖写盘，
   * 「不在了」删掉），没人看了落盘放掉。不给 = 不缓存（老测试）
   */
  cache?: ViewCache | null;
  /** 只给测试：透传给 FollowStream（调小心跳 / 退避 / 助手参数） */
  followOptions?: { backoffMs?: readonly number[]; staleMs?: number; helperArgs?: Record<string, unknown> };
  /** 停住的镜像视图（副本不在 / 格式看不了）兜底复查的间隔，默认 30000 */
  mirrorRecheckMs?: number;
}

type Resolved = { host: RemoteHostConfig; workspaceId: string } | { failure: "offline" | "unknown-workspace"; detail: string };

function unresolvedFailure(resolved: Extract<Resolved, { failure: string }>): ReadFailure {
  return { ok: false, failure: resolved.failure === "unknown-workspace" ? "missing" : resolved.failure, detail: resolved.detail };
}

type ReadFailure = Extract<RemoteReadResult, { ok: false }>;

/** 镜像会话一次拉取最多续读几页（一页约 2 MiB；够一条 256 MiB 上限的副本读完） */
const MIRROR_MAX_PAGES = 160;

/** 副本的同步状态比手上的旧多少以内算「迟到的旧观察」丢掉（再旧就当互联电脑的钟被往回拨了） */
const STALE_STATE_MS = 60_000;

/** 别人的 / 未署名的会话：发话 / 停的拒绝原话（英文技术事实；界面按快照的署名自己拼句子） */
const NOT_MINE_SEND = "this session was not started by you; only the person who started it can send to it";
const NOT_MINE_STOP = "this session was not started by you; only the person who started it can stop it";

/** turnOutcome 先问 done 时用的偏移：越过任何真实文件的末尾，助手夹到末尾、不回内容 */
const PAST_END = 2 ** 40;
/** 结束后读回合输出的最后这么多字节（同 detectTurnFailure 的窗口） */
const TAIL_WINDOW = 262_144;
/**
 * 尾窗里没找到 result 行（这一行本身比尾窗还长，尾窗从行中间开始）时，再从末尾往前读这么多字节找一次。
 * 只在结束了、又没找到回答时读一次（助手一页 256 KB，至多 16 次 ssh）；再长的回答当没有
 */
const RESULT_WINDOW_MAX = 4 * 1024 * 1024;

/** persisted 表的上限：只有最近几条消息会被 partial 用到 */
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

/** 游标：Claude Code 会话是字节偏移；镜像会话是「g代号:偏移」（换代后旧游标自然对不上，从头读） */
function cursorOf(view: ViewData): string {
  if (view.mirror === null) return String(view.offset);
  return `g${String(view.mirror.generation ?? 0)}:${String(view.offset)}`;
}

/** 镜像会话的读失败里，哪些让这条停下不再问（副本不在了 / 这个版本看不了） */
function haltsMirror(failure: ReadFailure): boolean {
  return failure.failure === "missing" || failure.failure === "unsupported-format";
}

export class RemoteChatService {
  private readonly deps: Omit<RemoteChatDeps, "exec" | "streamer" | "now" | "intervalMs" | "partialThrottleMs" | "mirrorRecheckMs"> & {
    exec: SshExecutor;
    streamer: SshStreamer | null;
    now: () => number;
    intervalMs: number;
    partialThrottleMs: number;
    mirrorRecheckMs: number;
  };
  /** read() 的视图 */
  private readonly views = new Map<string, SessionView>();
  private readonly viewSyncing = new Map<string, Promise<RemoteReadResult>>();
  /** watch 的视图（按会话共用） */
  private readonly watchViews = new Map<string, WatchView>();
  /** watcher：key 是 webContents（IPC 层给），一个窗口一条会话 */
  private readonly watchers = new Map<object, Watcher>();
  /** 订阅了、却还对不上快照的（没有视图）：轮询时再对（见 watch） */
  private readonly unresolved = new Set<object>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: RemoteChatDeps) {
    this.deps = {
      ...deps,
      exec: deps.exec ?? createSystemSshExecutor(),
      streamer: deps.streamer !== undefined ? deps.streamer : deps.exec === undefined ? createSystemSshStreamer() : null,
      now: deps.now ?? (() => Date.now()),
      intervalMs: deps.intervalMs ?? 2000,
      partialThrottleMs: deps.partialThrottleMs ?? 100,
      mirrorRecheckMs: deps.mirrorRecheckMs ?? 30_000,
    };
  }

  private viewKey(ref: RemoteSessionRef): string {
    return `${ref.host}${ref.dir}${ref.sessionId}${ref.mirror?.linkId ?? ""}`;
  }

  /**
   * 这条会话我只能看的原因（主进程据此拒发话 / 停，不只靠界面停用）；null = 是我的，或快照里还没有它（新开）：
   * - mirror：ref 带 mirror，或快照里这条是副本（在主人自己的电脑上跑）；
   * - not-mine：快照里这条的 author 不是这个工作区的 me（别人开的；未署名的 author 为 null，也算）。
   * 「我」用快照的 me，与侧栏分组同一个口径（界面停用与主进程拒绝不会对不上）
   */
  private readOnlyReason(ref: RemoteSessionRef): "mirror" | "not-mine" | null {
    if (ref.mirror !== undefined) return "mirror";
    const workspace = this.deps.getSnapshot()?.workspaces.find((candidate) => candidate.host === ref.host && candidate.dir === ref.dir);
    const session = workspace?.sessions.find((candidate) => candidate.id === ref.sessionId);
    if (workspace === undefined || session === undefined) return null;
    if (session.origin !== undefined) return "mirror";
    return session.author !== null && session.author.id === workspace.me ? null : "not-mine";
  }

  /** ref → 主机配置 + 「工作区在当前快照里」校验。快照还没有 = 没法校验 = 当连不上处理 */
  private async resolve(ref: RemoteSessionRef): Promise<Resolved> {
    const config = await this.deps.loadConfig();
    const host = config?.hosts.find((candidate) => candidate.name === ref.host || candidate.id === ref.host);
    if (config === null || host === undefined) {
      return { failure: "offline", detail: `no host named "${ref.host}" in remote.json` };
    }
    const snapshot = this.deps.getSnapshot();
    if (snapshot === null) {
      return { failure: "offline", detail: "no sidebar snapshot yet (never synced)" };
    }
    const workspace = snapshot.workspaces.find((candidate) => candidate.host === ref.host && candidate.dir === ref.dir);
    if (workspace === undefined) {
      return { failure: "unknown-workspace", detail: `${ref.dir} is not a registered workspace on ${ref.host}` };
    }
    return { host, workspaceId: workspace.id };
  }

  // ---------------------------------------------------------------------------
  // 拉取（read 与轮询共用）
  // ---------------------------------------------------------------------------

  /** 从 view.offset 拉一页并吃进视图；失败回失败结果（视图不动） */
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
    // 不变式（与镜像会话的 pullMirror 同一条）：view.offset 只进不退；view.lines 恰好是会话文件 [0, view.offset) 的
    // 每一行、各一次。拉取在飞时 follow 可能已经把同一段及之后的行吃进视图：再按发出时的起点追加，行会重复、偏移被
    // 拨回去（follow 随后按这个旧偏移重连，又把那一段再送一遍）。所以视图的偏移已不是发出时的那个，这次结果整个丢掉
    // （行、偏移、回合状态都不动——follow 推来的更新）
    if (view.offset !== sentOffset) return { ok: true, added: [], changed: false };
    if (fetched.offset < sentOffset) {
      // 文件比视图读到的还短：被换了 / 截短了（助手把超出的偏移夹到文件末尾）。手里的行不再是它的前缀：清空从头重读一次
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

  /**
   * 镜像会话：从 (代号, 偏移) 续读到这一代已提交的末尾（一页约 2 MiB，接着读直到读完）。代号变了整份换掉；
   * 「暂时读不到」（一直在换代）这次什么都不改，下次再来。added 回的是吃进来的行（只用来判断有没有变化）
   */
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
      // 这一页是按发出时的 (代号, 偏移) 读的；落定时视图若已不在那里，结果作废（见下面的不变式）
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
      // 拉的途中视图停住 / 恢复过：这一页是按旧的代号与偏移读的，不动视图（调用方按 epoch 丢掉这次结果）
      if (mirror.epoch !== epoch) return { ok: true, added: [], changed: false };
      // 不变式：同一代里 view.offset 只进不退；mirror.parsed 恰好是这一代已提交字节 [0, view.offset) 里的每一行、各一次。
      // 拉取在飞时 follow 可能已经把同一段及之后的行（含回退、或换到了新的一代）吃进视图：这时再按发出时的起点
      // 追加，会把吃过的行再吃一遍（回退掉的记录复活）、把偏移拨回去，follow 在线、不再轮询，视图就一直错着。
      // 所以视图的 (代号, 偏移) 不再是发出时的那个，这一页一律丢掉（不改状态也不改记录；follow 已经在推新的了）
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
      if (fetched.offset === view.offset && fetched.offset < fetched.size) break; // 没有进展（提交的一段不以换行结尾）：下次再来
      view.offset = fetched.offset;
      if (view.offset >= fetched.size) break;
    }
    if (changed) view.records = effectiveMirrorRecords(mirror.parsed);
    // changed 而 added 为空：换了代、新的一代是空的——订阅者也要看到「整份换掉了」
    return { ok: true, added, changed };
  }

  /** 助手回的同步状态 → 视图（钟差按这一次量） */
  private applyMirrorState(mirror: MirrorView, state: MirrorState): void {
    // 按互联电脑的钟只进不退：follow 没在线时发出去的一次拉取可能在 follow 的新状态之后才回来，
    // 它带的是更早的观察（主人还离线），不许盖掉新的（不然界面卡在「主人不在线」，follow 不会再推同一个状态）。
    // 差一分钟以上当作互联电脑的钟被往回拨了，照收，免得状态从此冻住
    const current = mirror.state;
    if (current !== null && state.now < current.now && current.now - state.now < STALE_STATE_MS) return;
    mirror.state = state;
    mirror.skew = cloudSkew(state.now, this.deps.now());
  }

  private convert(lines: readonly string[]): { ok: true; records: TranscriptItem[] } | ReadFailure {
    try {
      return { ok: true, records: recordsFromClaudeCodeLines(lines).records };
    } catch (error) {
      return { ok: false, failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  // ---------------------------------------------------------------------------
  // 读（一次性）
  // ---------------------------------------------------------------------------

  /** IPC read：cursor 缺席 = 从头读全量；游标对不上（重启丢了缓存）自动从头重读并标 reset */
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

  /**
   * 一次性读全量、**不留视图**（agent 的 read_others 用）：现建一个视图拉完就丢，不进 views / watchViews。
   * 长跑的应用里 agent 读再多条会话也不在这里攒缓存；界面开着的那条（watch 的视图）一点不动，照旧 follow。
   * 花费与界面第一次打开同一条一样（一次 transcript / mirror 读，回合结束时外加一次查失败原因）
   */
  async readDetached(ref: RemoteSessionRef): Promise<RemoteReadResult> {
    const resolved = await this.resolve(ref);
    if ("failure" in resolved) {
      return { ok: false, failure: resolved.failure === "unknown-workspace" ? "missing" : resolved.failure, detail: resolved.detail };
    }
    return this.pullResult({ ...emptyViewData(ref), jsonById: new Map() }, resolved, ref);
  }

  /** 测试 / 诊断：这个服务手里留着几份会话视图（read 的缓存 + watch 的视图） */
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
    // 游标与缓存对不上（重启 / 缓存被清 / 没带游标）：从头重读
    if (view === undefined || cursor === undefined || cursorOf(view) !== cursor) {
      view = { ...emptyViewData(ref), jsonById: new Map() };
      this.views.set(key, view);
    }
    return this.pullResult(view, resolved, ref);
  }

  /** 在给定视图上拉一次，回本次的读结果（增量 / 全量由视图的 jsonById 定） */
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
   * 回合失败的检测（轮询路径与 follow 重连后补查用；follow 在线时回合结束事件直接带结果）：回合结束了
   * （live 为 null）且最新账本回合还没查过，就读它 ndjson 的**尾部**找 is_error 的 result（开了逐字
   * 增量后 ndjson 很长，result 在最后）。认证失效（"Failed to authenticate…"）单独成码 auth。
   * 新回合起来时清掉。一次性的 read（没赶上 live→null 跳变）也能补上：不看跳变看「最新回合查没查过」。
   */
  private async detectTurnFailure(view: ViewData, host: RemoteHostConfig, sessionId: string, endedTurnId?: string): Promise<void> {
    if (view.mirror !== null) return; // 副本没有回合账本
    if (view.live !== null) {
      view.turnFailure = null;
      return;
    }
    // endedTurnId：follow 刚报结束的那一轮（账本更新可能还在路上，不看 view.turns）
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
      if (view.live === null) view.turnFailure = parseTurnFailure(latest.turnId, tail);
    } catch {
      // 查失败原因本身失败（回合输出被清了等）：不挡读取主路
    }
  }

  // ---------------------------------------------------------------------------
  // 订阅
  // ---------------------------------------------------------------------------

  /** IPC watch：一个窗口同时只看一条（watch 新的即隐式退订旧的）；订阅即推一份全量（reset） */
  async watch(key: object, ref: RemoteSessionRef, sink: (update: RemoteTranscriptUpdate) => void): Promise<void> {
    this.unwatch(key);
    const viewKey = this.viewKey(ref);
    const watcher: Watcher = { ref, viewKey, sink, sent: new Map(), sentVersion: -1, lastPushKey: "", cacheKey: null };
    this.watchers.set(key, watcher);
    if (this.timer === null) {
      this.timer = setInterval(() => void this.pollWatchers(), this.deps.intervalMs);
      if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
    }
    // 先显示本机缓存（只读本机的 remote.json 与缓存文件，不碰网络）：上次看到的整份先推过去，界面说「正在检查」。
    // 视图本身不从缓存起步——下面照旧从头向互联电脑读，第一推是整份 reset，缓存被整份换成真的（view-cache.ts 文件头）
    const cache = this.deps.cache ?? null;
    if (cache !== null) {
      const config = await this.deps.loadConfig();
      const host = config?.hosts.find((candidate) => candidate.name === ref.host || candidate.id === ref.host);
      if (this.watchers.get(key) !== watcher) return;
      if (host !== undefined) {
        watcher.cacheKey = { hostId: host.id, dir: ref.dir, sessionId: ref.sessionId, linkId: ref.mirror?.linkId ?? null };
        const cached = await cache.load(watcher.cacheKey);
        if (this.watchers.get(key) !== watcher) return;
        if (cached !== null) this.pushResultTo(watcher, cached, true);
      }
    }
    const resolved = await this.resolve(ref);
    if (this.watchers.get(key) !== watcher) return;
    if ("failure" in resolved) {
      this.pushResultTo(watcher, unresolvedFailure(resolved), true);
      // 还对不上快照（刚启动还没同步过、离线时快照里没有这个工作区……）：没有视图就没人轮询它。
      // 记成待定，轮询时再对一次，对上了照常建视图——不靠用户点「重试」（2026-12-20 F8）
      this.unresolved.add(key);
      return;
    }
    await this.attach(key, watcher, resolved);
  }

  /** 订阅者对上了快照：建 / 复用视图、拉首屏、起 follow */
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
      };
      this.watchViews.set(viewKey, view);
    }
    if (view.mirror !== null) view.mirror.cloudWorkspaceId = resolved.workspaceId;
    // 先拉一次（首屏 + follow 的起点）；follow 已在线的视图不拉，直接把当前全量推给新订阅者
    if (view.stream?.currentState !== "live") await this.pollView(view);
    if (this.watchers.get(key) !== watcher) return;
    this.pushTo(watcher, view, true);
    this.ensureStream(view);
  }

  unwatch(key: object): void {
    this.unresolved.delete(key);
    const watcher = this.watchers.get(key);
    if (watcher === undefined) return;
    this.watchers.delete(key);
    // 这条会话没人看了：停 follow、丢视图
    if (![...this.watchers.values()].some((other) => other.viewKey === watcher.viewKey)) this.dropView(watcher.viewKey);
    if (this.watchers.size === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get watcherCount(): number {
    return this.watchers.size;
  }

  /** 测试 / 诊断：某条会话的 follow 连接状态（没有连接是 null） */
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
    if (view.partialTimer !== null) clearTimeout(view.partialTimer);
    view.partialTimer = null;
  }

  private watchersOf(viewKey: string): Watcher[] {
    return [...this.watchers.values()].filter((watcher) => watcher.viewKey === viewKey);
  }

  /** 轮询：只轮 follow 不在线的视图（在线的有推送） */
  private async pollWatchers(): Promise<void> {
    // 待定的订阅者：再对一次快照（只读本机，不碰网络）；对上了就建视图，跟着下面的轮询走
    for (const key of [...this.unresolved]) {
      const watcher = this.watchers.get(key);
      if (watcher === undefined) {
        this.unresolved.delete(key);
        continue;
      }
      const resolved = await this.resolve(watcher.ref);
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
      // 拉的途中 follow 已经报了「副本不在 / 看不了」并停住视图（或停住后又恢复了）：这次拉到的是旧内容，丢掉——
      // 不然它会清掉失败、把旧内容当全量再推一遍（界面从「不再共享」又跳回旧记录）
      if (view.mirror !== null && (view.mirror.halted || view.mirror.epoch !== epoch)) return;
      if (!pulled.ok) {
        view.failure = pulled;
        if (view.mirror !== null && haltsMirror(pulled)) this.haltMirror(view);
        return;
      }
      view.failure = null;
      if (pulled.changed) this.afterLinesApplied(view, pulled.added);
      if (view.live === null || view.live.turnId !== hadLive?.turnId) view.partial = null;
      if (view.live !== null && view.live.turnId !== view.stopped?.turnId) view.stopped = null; // 又起了一轮
    })().finally(() => {
      view.polling = null;
    });
    view.polling = task;
    return task;
  }

  /** 镜像会话不在了 / 看不了：停 follow、停常规轮询（界面已收到原因），之后只低频复查（recheckHalted） */
  private haltMirror(view: WatchView): void {
    if (view.mirror === null) return;
    view.mirror.halted = true;
    view.mirror.epoch += 1;
    view.mirror.checkedAt = this.deps.now();
    view.mirror.checkedSnapshot = this.deps.getSnapshot();
    view.stream?.stop();
    view.stream = null;
  }

  /** 停住的视图该不该复查：侧栏新同步出的快照又列出了同一关联下的这条，或离上次复查已过兜底间隔 */
  private recheckDue(view: WatchView, mirror: MirrorView): boolean {
    if (mirror.rechecking) return false;
    if (this.deps.now() - mirror.checkedAt >= this.deps.mirrorRecheckMs) return true;
    const snapshot = this.deps.getSnapshot();
    if (snapshot === null || snapshot === mirror.checkedSnapshot) return false;
    return snapshot.workspaces.some(
      (workspace) =>
        workspace.host === view.ref.host &&
        workspace.dir === view.ref.dir &&
        workspace.sessions.some((session) => session.id === view.ref.sessionId && session.origin?.linkId === mirror.linkId),
    );
  }

  /**
   * 复查一条停住的镜像视图：从头读进一份新的视图数据（不沿用旧代号 / 偏移——关联目录重建后代号可能与旧的相同而内容
   * 不同）。读到了 → 换上、清失败、订阅者收到 reset 全量、follow 接着跟；没读到（还是不在 / 连不上 / 格式不认识）→
   * 什么都不推，界面停在原来那句话上
   */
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
        // 诊断：follow 的每次上线 / 掉线 / 停都留一行（主进程日志里能还原「为什么退回了轮询」）
        const sid = view.ref.sessionId.slice(0, 8);
        if (state === "down") console.warn(`[remote] follow ${sid} down: ${detail.slice(0, 200)}`);
        else if (state === "live" || state === "stopped") console.log(`[remote] follow ${sid} ${state}`);
      },
      ...this.deps.followOptions,
    });
    view.stream = stream;
    stream.start();
  }

  // ---------------------------------------------------------------------------
  // follow 事件 → 视图
  // ---------------------------------------------------------------------------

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
        if (event.live !== null && event.live.turnId !== view.stopped?.turnId) view.stopped = null; // 又起了一轮
        if (before !== null && event.live === null) {
          // 断线期间回合结束了：没收到结束事件，按轮询那一套补查失败原因
          void this.detectTurnFailure(view, view.host, view.ref.sessionId).then(() => this.pushView(view));
          return;
        }
        this.pushView(view);
        return;
      }
      case "lines": {
        if (event.offset <= view.offset) return; // 整批已经吃过（轮询抢先）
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
        // 没有 result = 没写完就停了（停 / 杀进程）：停下那一刻写出来、还没落盘的留着（得在 live 清掉之前取）
        const unfinished = event.result === null ? partialOf(view) : null;
        view.stopped = unfinished === null ? null : { ...unfinished, stopped: true };
        view.live = null;
        view.partial = null;
        if (event.result === null) {
          // 回合结束却没有 result 事件（claude 没走到 stream-json 就退出，比如没登录时只留一句话）：
          // 按轮询那一套读输出尾部补查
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

  /** 镜像会话的 follow 事件 → 视图（没有回合、没有逐字增量） */
  private onMirrorEvent(view: WatchView, mirror: MirrorView, event: FollowEvent): void {
    if (this.watchViews.get(view.key) !== view || mirror.halted) return;
    switch (event.kind) {
      case "hello": {
        if (event.mirror !== null) this.applyMirrorState(mirror, event.mirror);
        if (event.generation !== null && (event.generation !== mirror.generation || (event.offset === 0 && view.offset > event.size))) {
          // 断线期间主人那边整份换过（或视图比提交的还长，不该发生）：助手从 0 起，视图整份换掉（之后的 lines 从 0 接上）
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

  /** 换代：视图整份换成新的一代（从 0 起），订阅者下一推收到 reset */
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

  /** 新行吃进来之后：版本 +1、记下哪些 assistant 块已经落盘（partial 据此扣掉） */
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
    view.partialTimer = setTimeout(() => {
      view.partialTimer = null;
      if (this.watchViews.get(view.key) === view) this.pushView(view);
    }, this.deps.partialThrottleMs);
    view.partialTimer.unref();
  }

  // ---------------------------------------------------------------------------
  // 推送
  // ---------------------------------------------------------------------------

  private pushView(view: WatchView): void {
    // 立刻推的这次已经带上最新的 partial：挂着的节流推送作废
    if (view.partialTimer !== null) {
      clearTimeout(view.partialTimer);
      view.partialTimer = null;
    }
    for (const watcher of this.watchersOf(view.key)) this.pushTo(watcher, view, false);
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
    // 喂给本机缓存：成功的并进去（变了去抖写盘），「不在了」删掉；先显示缓存的那一推它自己认得、不收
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

  // ---------------------------------------------------------------------------
  // 发话 / 停
  // ---------------------------------------------------------------------------

  /** byAgent：这一轮是本机 Orbita 智能体交来的（交接，main/handoff/）——助手登记主人时另记一笔，列表据此标出来 */
  async send(args: RemoteSessionRef & { isNew: boolean; text: string; model?: string; effort?: string; byAgent?: boolean }): Promise<RemoteSendResult> {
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
    // 没起名不起回合（2026-12-18：名字是必需的，不拿主机名兜底）；界面带去设置 › 互联起名
    const me = resolved.host.me;
    if (me === null) return { started: false, failure: "no-name", detail: `no name chosen on ${resolved.host.name} yet` };
    // 自动登录目录：用探测选出的那个；一个可用的都没有就不起回合（没带登录目录的裸跑曾清空过凭据文件）
    let claudeConfigDir = resolved.host.claudeConfigDir;
    if (claudeConfigDir === null && this.deps.resolveLoginDir !== undefined) {
      const login = await this.deps.resolveLoginDir(resolved.host);
      if (!login.ok) return { started: false, failure: login.failure, detail: login.detail };
      claudeConfigDir = login.claudeConfigDir;
    }
    try {
      const result = await startTurn(this.deps.exec, resolved.host.ssh, {
        dir: args.dir,
        sessionId: args.sessionId,
        prompt: args.text,
        resume: !args.isNew,
        // 模型 / 思考档：界面选了才带；没选 = 互联电脑的默认（什么都不传）
        ...(args.model === undefined ? {} : { model: args.model }),
        ...(args.effort === undefined ? {} : { effort: args.effort }),
        claudePath: resolved.host.claudePath,
        claudeConfigDir,
        identityId: me.id,
        ...(args.byAgent === true ? { via: "agent" as const } : {}),
      });
      if (!result.started) return { started: false, busy: result.busy };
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
      return { started: false, failure: "spawn", detail: error instanceof Error ? error.message : String(error) };
    }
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
      this.afterTurnChanged();
      return { stopped: true };
    } catch (error) {
      if (error instanceof HelperTransportError) return { stopped: false, reason: "offline", detail: error.message };
      if (error instanceof HelperCallError && error.code === "not-owner") return { stopped: false, reason: "read-only", detail: error.message };
      return { stopped: false, reason: "not-running", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 交接的看守问「这一轮怎样了」（main/handoff/）：读这一轮输出的尾部，不读整份会话记录（长跑的会话记录可能有几十 MB，
   * 每分钟问一次读不起）。先拿一个越过末尾的偏移问一次（只回 done 与 size，不回内容）；结束了再读最后 256KB 找
   * result 事件——失败的分类同 detectTurnFailure（parseTurnFailure），最后的回答是 result 事件的正文。
   * 连不上 = unreachable（看守退避再问）；这一轮没有输出文件 = 没起来，按失败；工作区已不在名单里也按失败（读不到了）
   */
  async turnOutcome(ref: RemoteSessionRef, turnId: string): Promise<TurnOutcome> {
    const resolved = await this.resolve(ref);
    if ("failure" in resolved) {
      if (resolved.failure === "offline") return { state: "unreachable", detail: resolved.detail };
      return { state: "ended", failure: { code: "failed", detail: resolved.detail }, finalText: null };
    }
    try {
      const probe = await tailTurn(this.deps.exec, resolved.host.ssh, { sessionId: ref.sessionId, turnId, offset: PAST_END });
      if (!probe.done) return { state: "running" };
      const tail = await tailTurn(this.deps.exec, resolved.host.ssh, {
        sessionId: ref.sessionId,
        turnId,
        offset: Math.max(0, probe.size - TAIL_WINDOW),
      });
      let data = tail.data;
      let finalText = lastResultText(data);
      if (finalText === null && probe.size > TAIL_WINDOW) {
        // result 行比尾窗还长：往前多读一段，逐页接起来再找
        data = await this.readTurnRange(resolved.host.ssh, ref.sessionId, turnId, Math.max(0, probe.size - RESULT_WINDOW_MAX), probe.size);
        finalText = lastResultText(data);
      }
      const failure = parseTurnFailure(turnId, { data });
      return {
        state: "ended",
        failure: failure === null ? null : { code: failure.code, detail: failure.detail },
        finalText,
      };
    } catch (error) {
      if (error instanceof HelperTransportError) return { state: "unreachable", detail: error.message };
      if (error instanceof HelperCallError && error.code === "not-found") {
        return { state: "ended", failure: { code: "failed", detail: "the turn left no output (it did not start)" }, finalText: null };
      }
      // 助手回了看不懂的东西等：不当结束（会话可能还在跑），当这一次没问到
      return { state: "unreachable", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 一轮输出的 [from, to) 字节，按助手的页（256 KB）接起来 */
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

  /**
   * 发话 / 停之后：侧栏立刻同步一次（新开会话的标题靠它跟上），订阅者立刻刷一轮——
   * follow 在线的视图不用（回合起止会经 follow 推过来），不在线的立刻拉一次，不等 2 秒
   */
  private afterTurnChanged(): void {
    this.deps.requestSidebarSync();
    void this.pollWatchers();
  }

  /** 应用退出 / 测试收尾：停所有 follow（kill 本机 ssh 子进程）、清定时器 */
  stopAll(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.watchers.clear();
    for (const key of [...this.watchViews.keys()]) this.dropView(key);
  }
}

function liveToTurn(live: LiveTurn): RemoteTurn {
  return { turnId: live.turnId, by: live.by, startedAt: live.startedAt };
}

/**
 * 增量：有 id 消失（rewind 砍了旧枝）或从没给过 → reset 全量；否则给「新增 + 内容变了」的那些。
 * 回新的「已给」表
 */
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

/** 副本里的每一行 → 校验过的记录（坏的、不认的跳过） */
function parseMirrorLines(lines: readonly string[]): RemoteRecord[] {
  const out: RemoteRecord[] = [];
  for (const line of lines) {
    const record = recordFromMirrorLine(line);
    if (record !== null) out.push(record);
  }
  return out;
}

/** 镜像会话的同步状态（换到本机钟）；Claude Code 会话不带 */
function mirrorInfoOf(view: ViewData): { mirror?: { syncedAt: number; ownerOnline: boolean } } {
  const state = view.mirror?.state;
  if (view.mirror === null || state === null || state === undefined) return {};
  return { mirror: { syncedAt: state.syncedAt - view.mirror.skew, ownerOnline: ownerOnline(state.aliveAt, state.now) } };
}

function isTranscriptItem(record: RemoteRecord): record is TranscriptItem {
  return record.role === "user" || record.role === "assistant" || record.role === "tool";
}

/**
 * 本批里的用户消息逐条给署名（没有的给 null——经 Orca / 命令行发的不标、也不当成「我」）。
 * 镜像会话不署名：整条都是主人的，界面在顶上说是谁的
 */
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

/**
 * 会话文件的一行若是主线程的 assistant 消息，数它带了几个（非空）正文块 / 思考块。
 * Claude Code 每个非空内容块完成时落一行、同一条消息的各行共用 message.id（官方文档
 * agent-sdk/streaming-output「Message flow」：each AssistantMessage carries only its own content block,
 * and both share the same message ID）。
 */
export function persistedBlocksOf(line: string): { messageId: string; text: number; thinking: number } | null {
  if (!line.includes('"assistant"')) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null || Reflect.get(obj, "type") !== "assistant") return null;
  if (Reflect.get(obj, "isSidechain") === true) return null;
  const message: unknown = Reflect.get(obj, "message");
  if (typeof message !== "object" || message === null) return null;
  const messageId: unknown = Reflect.get(message, "id");
  const content: unknown = Reflect.get(message, "content");
  if (typeof messageId !== "string" || !Array.isArray(content)) return null;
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

/**
 * 「正在写的那条回复」的全文：当前消息里还没落盘的块。按块序排，每个通道扣掉已落盘的前 N 个非空块
 * （Claude Code 不为空白正文块落行，所以空白块不参与计数）。都空 = null。
 */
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

/**
 * Claude Code 认证失败的说法（官方文档 code.claude.com/docs/en/errors「Authentication errors」：
 * 「Not logged in · Please run /login」「Invalid API key · Fix external API key」「Authentication required · Sign in again
 * to continue」，-p / SDK 的「Failed to authenticate: …」；troubleshoot-install 页的「Login expired · Please run /login」）
 */
const AUTH_FAILURE =
  /failed to authenticate|authentication|oauth|invalid.{0,20}(api.?key|token)|unauthorized|not logged in|login expired|please run \/login|apikeyhelper script is failing/i;

/** 失败原文 → 失败码：认证失效单独成码（界面给登录指引） */
export function classifyTurnFailure(turnId: string, detail: string): TurnFailure {
  const text = detail.slice(0, 300);
  return { turnId, code: AUTH_FAILURE.test(text) ? "auth" : "failed", detail: text };
}

/**
 * 从 ndjson 文本里找 is_error 的 result 事件；认证失效单独成码（见 detectTurnFailure）。
 * 没有 is_error 的 result、却有一行不是 JSON 的认证失败原话（claude 的 stderr 与 stdout 并在同一个文件里：
 * 它没走到 stream-json 就退出时只留下一句话）→ 也算 auth，原话给界面。
 * 整份输出里一个 result 事件都没有、却有一行以「error:」开头的原话（claude 在回合开始前就拒了命令行，比如这台互联电脑上的
 * Claude Code 不认 --effort / --model 的值：官方说明 /headless「Basic usage」——传了无效的参数，Claude Code 在运行开始前
 * 把错误写到 stderr）→ failed，原话给界面（2026-12-21：选了模型 / 思考档之后的失败要读得懂）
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
