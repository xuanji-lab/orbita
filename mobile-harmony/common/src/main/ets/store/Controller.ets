/**
 * app 的全部状态与动作（鸿蒙端）：连接、清单、每会话的对话槽、排队回复。
 *
 * 与安卓端 `mobile/src/store/controller.ts` 同一套语义，界面只读 `getState()` 并 `subscribe()`：
 * 每份状态是**新对象**（不可变快照），旧的不改。ArkTS 没有对象展开，`AppState.copy()` 逐字段抄。
 *
 * 三段：`boot`（读凭据）→ `pair`（配对页）→ `main`（清单 / 对话）。main 里一条常驻连接
 * （`Transport`，生产是 `Link.ets` 的 `HostLink`），每次连上（`onOpen`）按这个次序重放：
 *   1. `sessions.list`（电脑的准入集合是这份清单——`tail.load` / `reply` / `stop` 都要先有它）；
 *   2. `sessions.watch`；
 *   3. 开着的那条对话：`tail.load` + `tail.watch`。
 *
 * 客户端限速（电脑那头的限速是 `sessions.list` 2 秒一次、`tail.load` 1 秒 2 次）：
 * - `sessions.list` 两次之间至少 **2100 ms**；来不及就等够了再发。
 * - `tail.changed` 攒 **500 ms** 再拉（同一段时间里连来几帧只拉一次）。
 * - 被 `busy` 挡回来的重拉：**延后 2100 ms** 再试，不原地重试。
 *
 * 断线期间清单与对话照旧显示（断线前的快照），状态标 `stale`；屏上的状态饼/发送键自己看 `link.kind`。
 *
 * `reply` 的队列在电脑那头（契约：`queued` + `position`，一条会话最多排 5 句）。手机这边只按
 * `requestId` 把 `reply.sent` / `reply.failed` 对回本地那条排队条；本地也按 5 句卡一道，
 * 超了直接变红（`busy`），不必等一个来回。
 */
import { toHex } from '../protocol/Bytes';
import { secureRandom } from '../protocol/Crypto';
import { LinkKind, LinkStatus, RequestError, RequestParams, stoppedStatus } from '../protocol/Link';
import { Credentials, PairOutcome } from '../protocol/Pair';
import { MOBILE_DEFAULT_PORT } from '../protocol/Socket';
import {
  MobileError,
  replyQueuedOf,
  SealedPayload,
  SessionSummary,
  sessionsListOf,
  TailEntry,
  TailLoadResult,
  tailLoadOf
} from '../protocol/Wire';

// ————————————————————————————————————————————————————————————————
// 限速与上限（与契约 / 电脑侧一致）
// ————————————————————————————————————————————————————————————————

/** 两次 `sessions.list` 至少隔多久（电脑的限速是 2 秒一次） */
const LIST_GAP_MS: number = 2100;
/** `tail.changed` 攒多久再拉（电脑的 tail.load 限速 1 秒 2 次） */
const TAIL_DEBOUNCE_MS: number = 500;
/** 回一句的正文上限（字符，契约 `MOBILE_LIMITS.replyText`） */
const REPLY_TEXT_MAX: number = 4000;
/** 一条会话最多排几句（契约：待发队列满了回 busy） */
const MAX_QUEUED_REPLIES: number = 5;
/** 发出去的那句留多久等迟到的 `reply.failed`（与电脑侧 replyDedupMs 同长） */
const SENT_KEEP_MS: number = 600000;
/** 已关闭的会话最多留几个对话槽（超出的整条丢掉，再点开时重拉；打开着的那条永远留着） */
const CHAT_KEEP_CLOSED: number = 8;
/** 一个留下的槽最多留多少条消息；打开着的槽不裁（用户可能正在往上翻） */
const CHAT_TAIL_MAX: number = 240;
/** 超出上限时一次丢一页（与 `tail.load` 一页同量级，免得每来一条都裁） */
const CHAT_TAIL_PAGE: number = 60;

// ————————————————————————————————————————————————————————————————
// 连接
// ————————————————————————————————————————————————————————————————

/** 常驻连接的那一小块接口（生产是 `HostLink`；假数据 / 测试可以塞别的实现） */
export interface Transport {
  start(): void;
  stop(): void;
  retryNow(): void;
  request(method: string, params: RequestParams | null): Promise<Object | null>;
}

export interface TransportCallbacks {
  onStatus: (status: LinkStatus) => void;
  onNotification: (payload: SealedPayload) => void;
  onOpen: () => void;
}

/**
 * `sendReply` 的结果：`''` = 已经交给电脑（进了排队条）；其余是**没交出去**的原因，
 * 界面按它挑 `Copy` 里的文案，不在这里拼人话（文案只有一份真源）。
 */
export class SendProblem {
  static readonly None: string = '';
  /** 断线（`link` 不是 open） */
  static readonly Offline: string = 'offline';
  /** 没有打开着的会话 */
  static readonly NoSession: string = 'noSession';
  /** 正文去掉空白后是空的 */
  static readonly Empty: string = 'empty';
  /** 取不到随机数（requestId 铸不出来） */
  static readonly Random: string = 'random';
  /** 这条会话的待发队列满了（电脑那头最多 5 句） */
  static readonly Full: string = 'full';
}

export interface ControllerDeps {
  loadCredentials: () => Promise<Credentials | null>;
  saveCredentials: (credentials: Credentials) => Promise<boolean>;
  clearCredentials: () => Promise<void>;
  makeTransport: (credentials: Credentials, callbacks: TransportCallbacks) => Transport;
  /** 配对（地址 + 6 位码 → 凭据）；失败时 `reason` 是 `Pair.ets` 那套词 */
  pair: (address: string, port: number, code: string) => Promise<PairOutcome>;
  deviceName: string;
  now: () => number;
  log: (line: string) => void;
}

// ————————————————————————————————————————————————————————————————
// 状态
// ————————————————————————————————————————————————————————————————

/** 一条会话的对话槽 */
export class ChatSlot {
  /** 尾部（从旧到新）；null = 还没拉到 */
  tail: TailLoadResult | null = null;
  loading: boolean = false;
  loadingOlder: boolean = false;
  failed: boolean = false;
  /** 此刻打开着的是不是这条 */
  open: boolean = false;

  copy(): ChatSlot {
    const next = new ChatSlot();
    next.tail = this.tail;
    next.loading = this.loading;
    next.loadingOlder = this.loadingOlder;
    next.failed = this.failed;
    next.open = this.open;
    return next;
  }
}

/**
 * 手机上发出去的那句话（直到它确定发出去、或确定没发出去）。
 * `status`：sending（等电脑回「排没排上」）/ queued（在跑，这一轮跑完后发出）/ sent（已发出，
 * 不画，留 10 分钟等迟到的 `reply.failed`）/ failed（没发出去或这一轮没跑成）。
 */
export class PendingReply {
  requestId: string = '';
  sessionId: string = '';
  text: string = '';
  at: number = 0;
  status: string = 'sending';
  error: MobileError | null = null;

  copy(): PendingReply {
    const next = new PendingReply();
    next.requestId = this.requestId;
    next.sessionId = this.sessionId;
    next.text = this.text;
    next.at = this.at;
    next.status = this.status;
    next.error = this.error;
    return next;
  }
}

/** 排队条的一次改动 */
export class ReplyEvent {
  /** accepted | sent | failed | dismiss */
  readonly kind: string;
  readonly requestId: string;
  readonly queued: boolean;
  readonly error: MobileError | null;

  private constructor(kind: string, requestId: string, queued: boolean, error: MobileError | null) {
    this.kind = kind;
    this.requestId = requestId;
    this.queued = queued;
    this.error = error;
  }

  static accepted(requestId: string, queued: boolean): ReplyEvent {
    return new ReplyEvent('accepted', requestId, queued, null);
  }

  static sent(requestId: string): ReplyEvent {
    return new ReplyEvent('sent', requestId, false, null);
  }

  static failed(requestId: string, error: MobileError): ReplyEvent {
    return new ReplyEvent('failed', requestId, false, error);
  }

  static dismiss(requestId: string): ReplyEvent {
    return new ReplyEvent('dismiss', requestId, false, null);
  }
}

/** 配对页的状态 */
export class PairingState {
  busy: boolean = false;
  /** '' = 没有问题；其余是 `offline | wrongCode | expired | hijacked | busy | protocol | badAddress` */
  problem: string = '';
  address: string = '';

  copy(): PairingState {
    const next = new PairingState();
    next.busy = this.busy;
    next.problem = this.problem;
    next.address = this.address;
    return next;
  }
}

/** 一整份状态（不可变：每次改动都换一个新对象） */
export class AppState {
  /** boot | pair | main */
  phase: string = 'boot';
  credentials: Credentials | null = null;
  pairing: PairingState = new PairingState();
  link: LinkStatus = stoppedStatus();
  hostName: string = '';
  /** 按 id 取；顺序真源是 `order` */
  sessions: Map<string, SessionSummary> = new Map<string, SessionSummary>();
  /** 清单顺序（按最近活动排，见 `orderOf`） */
  order: string[] = [];
  /** loading | ready | failed */
  listState: string = 'loading';
  /** 清单每刷新成功一次（`sessions.list` / `sessions.changed`）就 +1；回前台补报等它前进 */
  listSeq: number = 0;
  truncated: boolean = false;
  /** 这次在手机上打开过的「跑完没看 / 出错」（选中时只清饼、行不动） */
  viewed: Set<string> = new Set<string>();
  /** '' = 没有打开的会话 */
  openId: string = '';
  /** 打开那一刻的状态：未读清掉后电脑会把它推成 idle，顶栏仍写「跑完了」 */
  openedState: string = '';
  chats: Map<string, ChatSlot> = new Map<string, ChatSlot>();
  replies: PendingReply[] = [];
  stopFailed: boolean = false;
  /** 断线中、屏上是上一次连着的快照 */
  stale: boolean = false;

  copy(): AppState {
    const next = new AppState();
    next.phase = this.phase;
    next.credentials = this.credentials;
    next.pairing = this.pairing.copy();
    next.link = this.link;
    next.hostName = this.hostName;
    next.sessions = cloneSessions(this.sessions);
    next.order = this.order.slice();
    next.listState = this.listState;
    next.listSeq = this.listSeq;
    next.truncated = this.truncated;
    next.viewed = cloneSet(this.viewed);
    next.openId = this.openId;
    next.openedState = this.openedState;
    next.chats = cloneChats(this.chats);
    next.replies = this.replies.slice();
    next.stopFailed = this.stopFailed;
    next.stale = this.stale;
    return next;
  }
}

// ————————————————————————————————————————————————————————————————
// 纯函数：清单顺序、尾部合并、排队条回执
// ————————————————————————————————————————————————————————————————

/** 清单顺序：最近活动的在前；同一时刻按 id 定死，避免每帧抖动 */
export function orderOf(sessions: Map<string, SessionSummary>): string[] {
  const ids: string[] = [];
  sessions.forEach((session: SessionSummary, id: string): void => {
    ids.push(id);
  });
  ids.sort((left: string, right: string): number => {
    const a = sessions.get(left);
    const b = sessions.get(right);
    if (a === undefined || b === undefined) {
      return 0;
    }
    if (a.updatedAt !== b.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }
    if (left === right) {
      return 0;
    }
    return left < right ? -1 : 1;
  });
  return ids;
}

/**
 * 拉到最新一页（打开、`tail.changed`、重连之后）：最新一页替换掉旧尾巴；用户已经往上翻过的
 * 更早几页留着——拿最新页的第一条在旧数据里找接缝，接得上就拼，接不上就只留最新页。
 */
export function mergeLatest(current: TailLoadResult | null, page: TailLoadResult): TailLoadResult {
  if (current === null || current.entries.length === 0 || page.entries.length === 0) {
    return page;
  }
  const first = page.entries[0];
  let seam = -1;
  for (let i = 0; i < current.entries.length; i += 1) {
    if (current.entries[i].id === first.id) {
      seam = i;
      break;
    }
  }
  if (seam <= 0) {
    return page;
  }
  const entries: TailEntry[] = [];
  for (let i = 0; i < seam; i += 1) {
    entries.push(current.entries[i]);
  }
  for (let i = 0; i < page.entries.length; i += 1) {
    entries.push(page.entries[i]);
  }
  return { entries, hasMore: current.hasMore, rev: page.rev };
}

/** 往上翻了一页（`before` = 当前第一条）：更早的接在前面，去掉重复 */
export function mergeOlder(current: TailLoadResult, page: TailLoadResult): TailLoadResult {
  const known = new Set<string>();
  for (let i = 0; i < current.entries.length; i += 1) {
    known.add(current.entries[i].id);
  }
  const older: TailEntry[] = [];
  for (let i = 0; i < page.entries.length; i += 1) {
    const entry = page.entries[i];
    if (!known.has(entry.id)) {
      older.push(entry);
    }
  }
  const entries: TailEntry[] = [];
  for (let i = 0; i < older.length; i += 1) {
    entries.push(older[i]);
  }
  for (let i = 0; i < current.entries.length; i += 1) {
    entries.push(current.entries[i]);
  }
  return { entries, hasMore: page.hasMore, rev: current.rev };
}

/**
 * 裁剪对话槽缓存（返回新 Map，不改入参）：
 * - 打开着的那条永远留着，也不裁它的消息——用户可能正往上翻，刚由 `loadEarlier` 接上的更早一页
 *   会被立刻裁掉，看起来就是「按了没反应」；
 * - 已关闭的按最近打开 / 关闭的次序（Map 的插入次序）只留 `CHAT_KEEP_CLOSED` 条，超出的整条丢掉，
 *   再点开时重拉尾部；
 * - 留下的已关闭槽每条只留最新 `CHAT_TAIL_MAX` 条，一次丢一页；裁过就把 `hasMore` 置真，
 *   更早的还在电脑上，重新打开后「载入更早的」还能取回来。
 */
export function pruneChats(chats: Map<string, ChatSlot>, openId: string): Map<string, ChatSlot> {
  const ids: string[] = [];
  chats.forEach((slot: ChatSlot, id: string): void => {
    ids.push(id);
  });
  const closed: string[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    if (ids[i] !== openId) {
      closed.push(ids[i]);
    }
  }
  const dropped: Set<string> = new Set<string>();
  for (let i = 0; i + CHAT_KEEP_CLOSED < closed.length; i += 1) {
    dropped.add(closed[i]);
  }
  const next: Map<string, ChatSlot> = new Map<string, ChatSlot>();
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const slot = chats.get(id);
    if (slot === undefined || dropped.has(id) || id === openId) {
      continue;
    }
    next.set(id, trimTail(slot));
  }
  // 打开着的那条最后放：Map 的次序就是「最近用过」的次序，下一次裁时它排在最前
  const openSlot = chats.get(openId);
  if (openSlot !== undefined) {
    next.set(openId, openSlot);
  }
  return next;
}

/** 一个已关闭的槽：消息多了就丢最旧的一页，留最新的 */
function trimTail(slot: ChatSlot): ChatSlot {
  const tail = slot.tail;
  if (tail === null || tail.entries.length <= CHAT_TAIL_MAX) {
    return slot;
  }
  const over: number = tail.entries.length - CHAT_TAIL_MAX;
  let drop: number = Math.ceil(over / CHAT_TAIL_PAGE) * CHAT_TAIL_PAGE;
  if (drop >= tail.entries.length) {
    drop = tail.entries.length - 1;
  }
  const entries: TailEntry[] = [];
  for (let i = drop; i < tail.entries.length; i += 1) {
    entries.push(tail.entries[i]);
  }
  const next = slot.copy();
  next.tail = { entries: entries, hasMore: true, rev: tail.rev };
  return next;
}

/**
 * 回执怎么改排队条：
 * - 电脑说「没排队、直接发了」或 `reply.sent`：条子收起（记成 sent）；
 * - 「排上了」：灰条留着（queued）；
 * - 被拒或 `reply.failed`：变红（failed）。`reply.failed` 可能在 sent 之后才到——话发出去了、
 *   这一轮没跑成——照样显示，所以 sent 的不立刻删，留 10 分钟；
 * - 用户点「知道了」：删掉。
 */
export function applyReplyEvent(replies: PendingReply[], event: ReplyEvent, now: number): PendingReply[] {
  if (event.kind === 'dismiss') {
    const kept: PendingReply[] = [];
    for (let i = 0; i < replies.length; i += 1) {
      if (replies[i].requestId !== event.requestId) {
        kept.push(replies[i]);
      }
    }
    return kept;
  }
  const live: PendingReply[] = [];
  for (let i = 0; i < replies.length; i += 1) {
    const item = replies[i];
    if (item.status === 'sent' && now - item.at >= SENT_KEEP_MS) {
      continue;
    }
    live.push(item);
  }
  const out: PendingReply[] = [];
  for (let i = 0; i < live.length; i += 1) {
    const item = live[i];
    if (item.requestId !== event.requestId) {
      out.push(item);
      continue;
    }
    const next = item.copy();
    if (event.kind === 'accepted') {
      next.status = event.queued ? 'queued' : 'sent';
    } else if (event.kind === 'sent') {
      // 已经因为别的原因失败的，不被一条迟到的 sent 盖掉
      if (item.status !== 'failed') {
        next.status = 'sent';
      }
    } else if (event.kind === 'failed') {
      next.status = 'failed';
      next.error = event.error;
    }
    out.push(next);
  }
  return out;
}

// ————————————————————————————————————————————————————————————————
// 小工具
// ————————————————————————————————————————————————————————————————

function cloneSessions(source: Map<string, SessionSummary>): Map<string, SessionSummary> {
  const next = new Map<string, SessionSummary>();
  source.forEach((value: SessionSummary, key: string): void => {
    next.set(key, value);
  });
  return next;
}

function cloneChats(source: Map<string, ChatSlot>): Map<string, ChatSlot> {
  const next = new Map<string, ChatSlot>();
  source.forEach((value: ChatSlot, key: string): void => {
    next.set(key, value);
  });
  return next;
}

function cloneSet(source: Set<string>): Set<string> {
  const next = new Set<string>();
  source.forEach((value: string): void => {
    next.add(value);
  });
  return next;
}

function describe(cause: Object): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

/** 按码点截断（不切坏 emoji） */
function trimToChars(text: string, max: number): string {
  let out = '';
  let count = 0;
  for (let i = 0; i < text.length && count < max; i += 1) {
    const code = text.charCodeAt(i);
    let piece = text.charAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      piece += text.charAt(i + 1);
      i += 1;
    }
    out += piece;
    count += 1;
  }
  return out;
}

/** 配对页里解析出来的地址 */
export interface Address {
  address: string;
  port: number;
}

/** 「地址」框里的写法：`主机`、`主机:端口`、`wss://域名`（IPv6 写成 `[::1]:47620`）；写法不对回 null */
export function parseAddress(text: string): Address | null {
  const raw = text.trim();
  if (raw === '') {
    return null;
  }
  // 远程通道：wss://域名 → 存成 `wss://域名`，默认端口 443
  const secure = /^wss:\/\//i.test(raw);
  const value = secure ? raw.replace(/^wss:\/\//i, '') : raw;
  if (value === '') {
    return null;
  }
  const bracket = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(value);
  if (bracket !== null && bracket[1] !== undefined) {
    return withPort((secure ? 'wss://' : '') + bracket[1], bracket[2], secure ? 443 : MOBILE_DEFAULT_PORT);
  }
  const plain = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(value);
  if (plain === null || plain[1] === undefined) {
    return null;
  }
  const host = plain[1];
  if (host.startsWith('-') || host.startsWith('.')) {
    return null;
  }
  return withPort((secure ? 'wss://' : '') + host, plain[2], secure ? 443 : MOBILE_DEFAULT_PORT);
}

function withPort(address: string, port: string | undefined, defaultPort: number = MOBILE_DEFAULT_PORT): Address | null {
  if (port === undefined) {
    return { address, port: defaultPort };
  }
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    return null;
  }
  return { address, port: value };
}

// ————————————————————————————————————————————————————————————————
// Controller
// ————————————————————————————————————————————————————————————————

export class Controller {
  private readonly deps: ControllerDeps;
  private stateValue: AppState = new AppState();
  private listeners: ((state: AppState) => void)[] = [];
  private transport: Transport | null = null;
  private lastListAt: number = 0;
  /** -1 = 没有定时器 */
  private listTimer: number = -1;
  private tailTimer: number = -1;
  /** 已经 `tail.watch` 过的那条；'' = 没有 */
  private watchedTail: string = '';

  constructor(deps: ControllerDeps) {
    this.deps = deps;
  }

  // ———————————————————— 订阅 ————————————————————

  /** 订阅状态变化；返回退订函数 */
  subscribe(listener: (state: AppState) => void): () => void {
    this.listeners.push(listener);
    return (): void => {
      for (let i = 0; i < this.listeners.length; i += 1) {
        if (this.listeners[i] === listener) {
          this.listeners.splice(i, 1);
          return;
        }
      }
    };
  }

  getState(): AppState {
    return this.stateValue;
  }

  private commit(next: AppState): void {
    this.stateValue = next;
    const current = this.listeners.slice();
    for (let i = 0; i < current.length; i += 1) {
      current[i](this.stateValue);
    }
  }

  // ———————————————————— 启动与配对 ————————————————————

  /** 读凭据：有 → 建连接；没有 → 停在未配对态（配对页） */
  async boot(): Promise<void> {
    const credentials = await this.deps.loadCredentials();
    if (credentials === null) {
      const s = this.stateValue.copy();
      s.phase = 'pair';
      this.commit(s);
      return;
    }
    this.enterMain(credentials);
  }

  /** 配对：地址 + 6 位码 → 存凭据 → 进 main 并启动连接 */
  async pair(addressText: string, code: string): Promise<void> {
    if (this.stateValue.pairing.busy) {
      return;
    }
    const target = parseAddress(addressText);
    if (target === null) {
      const s = this.stateValue.copy();
      const pairing = new PairingState();
      pairing.address = addressText;
      pairing.problem = 'badAddress';
      s.pairing = pairing;
      this.commit(s);
      return;
    }
    const busy = this.stateValue.copy();
    const working = new PairingState();
    working.address = addressText.trim();
    working.busy = true;
    busy.pairing = working;
    this.commit(busy);

    const digits = code.replace(/\s+/g, '');
    let outcome: PairOutcome | null = null;
    try {
      outcome = await this.deps.pair(target.address, target.port, digits);
    } catch (cause) {
      this.deps.log('[app] 配对抛错：' + describe(cause));
      outcome = null;
    }
    const settled = this.stateValue.copy();
    const done = new PairingState();
    done.address = addressText.trim();
    if (outcome === null || !outcome.ok || outcome.credentials === null) {
      done.problem = outcome === null || outcome.reason === '' ? 'offline' : outcome.reason;
      settled.pairing = done;
      this.commit(settled);
      return;
    }
    settled.pairing = done;
    this.commit(settled);
    const credentials = outcome.credentials;
    const saved = await this.deps.saveCredentials(credentials);
    if (!saved) {
      // 这一次会话照常用；下次启动会回配对页（见 Credentials.ets 的写入口径）
      this.deps.log('[app] 配对凭据没存住');
    }
    this.enterMain(credentials);
  }

  /** 电脑认不出这台手机了：丢掉凭据，回配对页 */
  async rePair(): Promise<void> {
    const previous = this.stateValue.credentials;
    const address = previous === null ? this.stateValue.pairing.address : previous.address;
    this.teardown();
    await this.deps.clearCredentials();
    const fresh = new AppState();
    fresh.phase = 'pair';
    fresh.pairing.address = address;
    this.commit(fresh);
  }

  private enterMain(credentials: Credentials): void {
    const s = this.stateValue.copy();
    s.phase = 'main';
    s.credentials = credentials;
    s.hostName = credentials.hostName;
    s.listState = 'loading';
    s.stale = false;
    this.commit(s);
    const callbacks: TransportCallbacks = {
      onStatus: (status: LinkStatus): void => {
        this.onLinkStatus(status);
      },
      onNotification: (payload: SealedPayload): void => {
        this.onNotification(payload);
      },
      onOpen: (): void => {
        this.forget(this.onLinkOpen());
      }
    };
    const transport = this.deps.makeTransport(credentials, callbacks);
    this.transport = transport;
    transport.start();
  }

  /** 停连接、清定时器（回配对页 / 重配用） */
  private teardown(): void {
    if (this.transport !== null) {
      this.transport.stop();
      this.transport = null;
    }
    if (this.listTimer !== -1) {
      clearTimeout(this.listTimer);
      this.listTimer = -1;
    }
    if (this.tailTimer !== -1) {
      clearTimeout(this.tailTimer);
      this.tailTimer = -1;
    }
    this.watchedTail = '';
    // 换电脑 / 重新配对：缓存里一条对话都不留（凭据换了，旧数据不该跟着）
    if (this.stateValue.chats.size > 0 || this.stateValue.openId !== '' || this.stateValue.openedState !== '') {
      const s = this.stateValue.copy();
      s.chats = new Map<string, ChatSlot>();
      s.openId = '';
      s.openedState = '';
      this.commit(s);
    }
  }

  retry(): void {
    if (this.transport !== null) {
      this.transport.retryNow();
    }
  }

  /**
   * app 回到前台（`EntryAbility.onForeground` → 页面事件 → 这里）。按当前连接档分三路：
   * - 断着（waiting / stopped）：交给连接层立刻重连（`retryNow`；宽限窗用完停下的会重开一个窗）；
   *   连上后 `onLinkOpen` 自己重放清单、订阅与开着的尾部，所以这里不再额外重拉；
   * - 还开着：**只重拉一次清单**（受 `LIST_GAP_MS` 限速），不重建连接——每次前台都白掉一次握手
   *   只会把刚恢复的连接再断一次；清单之外的东西靠 `tail.changed` / `sessions.changed` 自己跟上；
   * - connecting：重连已经在路上；rejected：电脑认不出这台手机，要重新配对，不试。
   */
  resume(): void {
    if (this.stateValue.phase !== 'main') {
      return;
    }
    const kind = this.stateValue.link.kind;
    if (kind === LinkKind.Rejected || kind === LinkKind.Connecting) {
      return;
    }
    if (kind === LinkKind.Open) {
      this.forgetCall(this.refreshList());
      return;
    }
    if (this.transport !== null) {
      this.transport.retryNow();
    }
  }

  // ———————————————————— 连接状态 ————————————————————

  private onLinkStatus(status: LinkStatus): void {
    const s = this.stateValue.copy();
    s.link = status;
    if (status.kind === LinkKind.Open) {
      s.hostName = status.hostName;
      s.stale = false;
    } else {
      // 断线期间清单与对话照旧显示（断线前的），标 stale
      s.stale = s.sessions.size > 0;
    }
    this.commit(s);
  }

  // ———————————————————— 连上之后 ————————————————————

  private async onLinkOpen(): Promise<void> {
    this.watchedTail = '';
    const listed = await this.refreshList();
    if (!listed) {
      return;
    }
    await this.call('sessions.watch', null);
    const openId = this.stateValue.openId;
    if (openId !== '') {
      await this.loadTail(openId);
      await this.watchTail(openId);
    }
  }

  /** 拉清单；false = 没拉到（界面按 stale 显示旧快照） */
  private async refreshList(): Promise<boolean> {
    const wait = this.lastListAt + LIST_GAP_MS - this.deps.now();
    if (wait > 0) {
      await sleep(wait);
    }
    this.lastListAt = this.deps.now();
    try {
      const result = sessionsListOf(await this.request('sessions.list', null));
      if (result === null) {
        throw new Error('bad sessions.list result');
      }
      const s = this.stateValue.copy();
      const sessions = new Map<string, SessionSummary>();
      for (let i = 0; i < result.sessions.length; i += 1) {
        const session = result.sessions[i];
        sessions.set(session.id, session);
      }
      s.sessions = sessions;
      s.order = orderOf(sessions);
      s.truncated = result.truncated;
      s.listState = 'ready';
      s.listSeq = s.listSeq + 1;
      this.commit(s);
      return true;
    } catch (cause) {
      this.deps.log('[app] 清单没读到：' + describe(cause));
      if (this.stateValue.sessions.size === 0) {
        const s = this.stateValue.copy();
        s.listState = 'failed';
        this.commit(s);
      }
      // 被电脑限速挡回来：延后重拉（不原地重试）
      if (cause instanceof RequestError && cause.error.code === 'busy') {
        if (this.listTimer !== -1) {
          clearTimeout(this.listTimer);
        }
        this.listTimer = setTimeout(() => {
          this.listTimer = -1;
          this.forgetCall(this.refreshList());
        }, LIST_GAP_MS);
      }
      return false;
    }
  }

  // ———————————————————— 通知 ————————————————————

  private onNotification(payload: SealedPayload): void {
    if (payload.event === 'sessions.changed') {
      // 只更新变过的；removed 从清单去掉
      const s = this.stateValue.copy();
      const sessions = cloneSessions(s.sessions);
      for (let i = 0; i < payload.removed.length; i += 1) {
        sessions.delete(payload.removed[i]);
      }
      for (let i = 0; i < payload.sessions.length; i += 1) {
        const session = payload.sessions[i];
        sessions.set(session.id, session);
      }
      s.sessions = sessions;
      s.order = orderOf(sessions);
      s.listState = 'ready';
      s.listSeq = s.listSeq + 1;
      this.commit(s);
      return;
    }
    if (payload.event === 'tail.changed') {
      if (payload.sessionId === this.stateValue.openId) {
        this.scheduleTailReload(payload.sessionId);
      }
      return;
    }
    if (payload.event === 'reply.sent') {
      this.replyEvent(ReplyEvent.sent(payload.requestId));
      return;
    }
    if (payload.event === 'reply.failed') {
      const error: MobileError = payload.error === null
        ? { code: 'internal', message: '回复没发出去' }
        : payload.error;
      this.replyEvent(ReplyEvent.failed(payload.requestId, error));
      return;
    }
    // host.shutdown 由连接层处理（放慢重连、宽限窗），这里不用动
  }

  // ———————————————————— 清单与对话 ————————————————————

  openSession(id: string): void {
    const session = this.stateValue.sessions.get(id);
    if (session === undefined) {
      return;
    }
    const unread = session.state === 'done' || session.state === 'failed';
    const s = this.stateValue.copy();
    const previous = s.openId;
    if (previous !== '' && previous !== id) {
      const stale = s.chats.get(previous);
      if (stale !== undefined && stale.open) {
        const closed = stale.copy();
        closed.open = false;
        s.chats.set(previous, closed);
      }
    }
    s.openId = id;
    s.openedState = session.state;
    s.stopFailed = false;
    if (unread) {
      // 选中时只清饼、行不动；返回清单后才离组（`viewed` 由界面用）
      const viewed = cloneSet(s.viewed);
      viewed.add(id);
      s.viewed = viewed;
    }
    const current = s.chats.get(id);
    const slot = current === undefined ? new ChatSlot() : current.copy();
    slot.open = true;
    s.chats.set(id, slot);
    s.chats = pruneChats(s.chats, id);
    this.commit(s);
    if (unread) {
      this.forgetCall(this.call('unread.clear', RequestParams.session(id)));
    }
    this.forget(this.openTail(id));
  }

  closeSession(): void {
    const id = this.stateValue.openId;
    if (id === '') {
      return;
    }
    if (this.tailTimer !== -1) {
      clearTimeout(this.tailTimer);
      this.tailTimer = -1;
    }
    if (this.watchedTail === id) {
      this.watchedTail = '';
      this.forgetCall(this.call('tail.unwatch', RequestParams.session(id)));
    }
    const s = this.stateValue.copy();
    s.openId = '';
    s.openedState = '';
    const current = s.chats.get(id);
    if (current !== undefined) {
      const slot = current.copy();
      slot.open = false;
      s.chats.set(id, slot);
    }
    s.chats = pruneChats(s.chats, '');
    this.commit(s);
  }

  private async openTail(id: string): Promise<void> {
    await this.loadTail(id);
    await this.watchTail(id);
  }

  private async loadTail(id: string): Promise<void> {
    const start = this.slotOf(id);
    start.loading = start.tail === null;
    start.failed = false;
    this.setSlot(id, start);
    try {
      const page = tailLoadOf(await this.request('tail.load', RequestParams.session(id)));
      if (page === null) {
        throw new Error('bad tail.load result');
      }
      const after = this.slotOf(id);
      after.tail = mergeLatest(after.tail, page);
      after.loading = false;
      after.failed = false;
      this.setSlot(id, after);
    } catch (cause) {
      this.deps.log('[app] 尾部没读到：' + describe(cause));
      const after = this.slotOf(id);
      after.loading = false;
      after.failed = after.tail === null;
      this.setSlot(id, after);
    }
  }

  private async watchTail(id: string): Promise<void> {
    if (this.stateValue.openId !== id || this.watchedTail === id) {
      return;
    }
    if (await this.call('tail.watch', RequestParams.session(id))) {
      this.watchedTail = id;
    }
  }

  private scheduleTailReload(id: string): void {
    if (this.tailTimer !== -1) {
      return;
    }
    this.tailTimer = setTimeout(() => {
      this.tailTimer = -1;
      if (this.stateValue.openId === id) {
        this.forget(this.loadTail(id));
      }
    }, TAIL_DEBOUNCE_MS);
  }

  /** 往上翻一页 */
  async loadEarlier(): Promise<void> {
    const id = this.stateValue.openId;
    if (id === '') {
      return;
    }
    const slot = this.slotOf(id);
    const tail = slot.tail;
    if (tail === null || tail.entries.length === 0 || slot.loadingOlder) {
      return;
    }
    const first = tail.entries[0];
    slot.loadingOlder = true;
    this.setSlot(id, slot);
    try {
      const page = tailLoadOf(await this.request('tail.load', RequestParams.tail(id, first.id)));
      if (page === null) {
        throw new Error('bad tail.load result');
      }
      const after = this.slotOf(id);
      after.tail = after.tail === null ? page : mergeOlder(after.tail, page);
      after.loadingOlder = false;
      this.setSlot(id, after);
    } catch (cause) {
      this.deps.log('[app] 上一页没读到：' + describe(cause));
      const after = this.slotOf(id);
      after.loadingOlder = false;
      this.setSlot(id, after);
    }
  }

  private slotOf(id: string): ChatSlot {
    const current = this.stateValue.chats.get(id);
    return current === undefined ? new ChatSlot() : current.copy();
  }

  private setSlot(id: string, slot: ChatSlot): void {
    const s = this.stateValue.copy();
    s.chats.set(id, slot);
    // 迟到的 tail.load 可能落在一条已经丢掉 / 关掉的会话上：这里再裁一次，别让缓存越界
    s.chats = pruneChats(s.chats, s.openId);
    this.commit(s);
  }

  // ———————————————————— 回一句 ————————————————————

  /**
   * 回一句：铸 requestId，先在排队条里放一条「正在发」，电脑回了再改。
   * 返回 `''` = 交给电脑了；其余是 `SendProblem` 里没交出去的原因（界面据此提示 / 留草稿）。
   * 注意：电脑回了 `reply.failed` 的情况仍算「交出去了」——那条失败在排队条上，带「重试」。
   */
  async sendReply(text: string): Promise<string> {
    const id = this.stateValue.openId;
    const body = trimToChars(text.trim(), REPLY_TEXT_MAX);
    if (id === '') {
      return SendProblem.NoSession;
    }
    if (body === '') {
      return SendProblem.Empty;
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      return SendProblem.Offline;
    }
    const random = await secureRandom(16);
    if (random === null) {
      return SendProblem.Random;
    }
    const requestId = toHex(random);
    const pending = new PendingReply();
    pending.requestId = requestId;
    pending.sessionId = id;
    pending.text = body;
    pending.at = this.deps.now();
    pending.status = 'sending';
    this.addReply(pending);
    if (this.queuedCount(id) > MAX_QUEUED_REPLIES) {
      const busy: MobileError = { code: 'busy', message: '这一轮还没跑完，最多排 ' + MAX_QUEUED_REPLIES.toString() + ' 句' };
      this.replyEvent(ReplyEvent.failed(requestId, busy));
      return SendProblem.Full;
    }
    try {
      const result = replyQueuedOf(await this.request('reply', RequestParams.reply(id, body, requestId)));
      if (result === null) {
        throw new Error('bad reply result');
      }
      this.replyEvent(ReplyEvent.accepted(requestId, result.queued));
    } catch (cause) {
      const error: MobileError = cause instanceof RequestError
        ? cause.error
        : { code: 'internal', message: describe(cause) };
      this.replyEvent(ReplyEvent.failed(requestId, error));
    }
    return SendProblem.None;
  }

  /** 用户点「知道了」：把那条排队条删掉 */
  dismissReply(requestId: string): void {
    this.replyEvent(ReplyEvent.dismiss(requestId));
  }

  private addReply(pending: PendingReply): void {
    const s = this.stateValue.copy();
    const replies = s.replies.slice();
    replies.push(pending);
    s.replies = replies;
    this.commit(s);
  }

  private queuedCount(sessionId: string): number {
    let count = 0;
    const replies = this.stateValue.replies;
    for (let i = 0; i < replies.length; i += 1) {
      const item = replies[i];
      if (item.sessionId === sessionId && item.status !== 'sent' && item.status !== 'failed') {
        count += 1;
      }
    }
    return count;
  }

  private replyEvent(event: ReplyEvent): void {
    const s = this.stateValue.copy();
    s.replies = applyReplyEvent(s.replies, event, this.deps.now());
    this.commit(s);
  }

  // ———————————————————— 直通动作 ————————————————————

  /** 停这一轮 */
  async stop(): Promise<void> {
    const id = this.stateValue.openId;
    if (id === '') {
      return;
    }
    const s = this.stateValue.copy();
    s.stopFailed = false;
    this.commit(s);
    const ok = await this.call('stop', RequestParams.session(id));
    if (!ok) {
      const after = this.stateValue.copy();
      after.stopFailed = true;
      this.commit(after);
    }
  }

  /** 清掉这台的未读（打开时自动调用；界面上也可能手动再点一次） */
  clearUnread(sessionId: string): void {
    const s = this.stateValue.copy();
    const viewed = cloneSet(s.viewed);
    viewed.add(sessionId);
    s.viewed = viewed;
    this.commit(s);
    this.forgetCall(this.call('unread.clear', RequestParams.session(sessionId)));
  }

  // ———————————————————— 小工具 ————————————————————

  private request(method: string, params: RequestParams | null): Promise<Object | null> {
    if (this.transport === null) {
      const offline: MobileError = { code: 'unavailable', message: '还没连上电脑' };
      return Promise.reject(new RequestError(offline));
    }
    return this.transport.request(method, params);
  }

  /** 不关心结果、只关心成没成的调用 */
  private async call(method: string, params: RequestParams | null): Promise<boolean> {
    try {
      await this.request(method, params);
      return true;
    } catch (cause) {
      this.deps.log('[app] ' + method + ' 没成：' + describe(cause));
      return false;
    }
  }

  /** 发了就不管（`call` 内部已经记过日志） */
  private forgetCall(pending: Promise<boolean>): void {
    pending.then((): void => {
    }, (): void => {
    });
  }

  /** 发了就不管（`void` 任务） */
  private forget(pending: Promise<void>): void {
    pending.then((): void => {
    }, (): void => {
    });
  }
}
