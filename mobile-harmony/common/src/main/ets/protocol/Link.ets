/**
 * 和已配对电脑的常驻连接（鸿蒙端）：连上 → 收 `host.hello` → 发 `hello` → **等握手应答** →
 * 加密段收发 → 断了就重连。
 *
 * 与安卓端 `mobile/src/protocol/link.ts` 同一条状态机，逐条对照：
 *
 * | 场景 | 行为 |
 * |---|---|
 * | 正在连（首次或断了之后） | `connecting(attempt, since)` |
 * | 握手成了 | `open(hostName, since)`，并调一次 `onOpen()`（调用方重拉清单 / 尾部、重新订阅） |
 * | 连不上 / 断了 | `waiting(attempt, retryAt, since, shutdown)`，退避 1/2/4/8/15 秒，连上归零 |
 * | 看到 `host.shutdown` | 宽限窗内每 10 秒一试；从第一次看到算起 **3 分钟**过了还不回来 → `stopped`（不无限重连） |
 * | 发过 hello 后被静默断开连续 3 次 | `rejected`（电脑认不出这台手机），不再重连，交给界面引导重新配对 |
 * | 用户点重试 / app 回前台 | `retryNow()`：等待中的立刻连；宽限窗用完停下的，重开一个窗 |
 *
 * 活性与请求：
 * - **应用层心跳**：每 25 秒发 `ping`，10 秒没回就当连接已死、断开重连（手机换网络时 TCP 可能很久
 *   才报错）。这是加密段里的一个普通请求，不是 WebSocket 的 ping 帧。
 * - **请求-应答**：`Map<id, {resolve, reject, timer}>`，15 秒超时回 `unavailable`；应答的 id 对不上
 *   只记日志，不动别的请求（形状不对的请求电脑会回 id = 0，没法对上是哪一个）。
 * - **序号**：`PhoneChannel.openInbound` 收到的不是恰好 +1、或解不开，**断开重连**（不尝试续上）。
 *
 * 握手：`PhoneChannel.hello` → 等握手应答 → `acceptHandshake` 派生 K；成功后 `onOpen()` 重放
 * （Controller 里是先 `sessions.list`，再 `sessions.watch`）。握手之前不发任何数据帧。
 */
import { fromBase64 } from './Bytes';
import { FrameSink, HelloInput, PhoneChannel, SealedFrameOut } from './Channel';
import { Credentials } from './Pair';
import { FrameSocketError, hostUrl, LinkSocket, MOBILE_PATH, SocketOpener } from './Socket';
import {
  HandshakeReplyResult,
  HostFrame,
  MobileError,
  parseHostFrame,
  parseSealedPayload,
  SealedPayload
} from './Wire';

// ————————————————————————————————————————————————————————————————
// 状态
// ————————————————————————————————————————————————————————————————

/** 状态机的五个档（取值即 `LinkStatus.kind`） */
export class LinkKind {
  static readonly Connecting: string = 'connecting';
  static readonly Open: string = 'open';
  static readonly Waiting: string = 'waiting';
  static readonly Rejected: string = 'rejected';
  static readonly Stopped: string = 'stopped';
}

/**
 * 连接状态。**用一张平表而不是五个联合类型**：ArkTS 的判别联合在 `.ets` 里表达起来别扭
 * （对象字面量必须对应声明类型，逐档写五个接口反而更难读），平板式与 `Wire.ets` 的做法一致。
 * 各档用到的字段：
 * - `connecting`：attempt、since；
 * - `open`：hostName、since；
 * - `waiting`：attempt、retryAt、since、shutdown；
 * - `rejected` / `stopped`：无。
 * `since` 是最后一次从电脑收到东西的时刻（0 = 还没有），断线时界面写「最后同步」用。
 */
export interface LinkStatus {
  kind: string;
  attempt: number;
  retryAt: number;
  since: number;
  hostName: string;
  shutdown: boolean;
}

export function connectingStatus(attempt: number, since: number): LinkStatus {
  return { kind: LinkKind.Connecting, attempt, retryAt: 0, since, hostName: '', shutdown: false };
}

export function openStatus(hostName: string, since: number): LinkStatus {
  return { kind: LinkKind.Open, attempt: 0, retryAt: 0, since, hostName, shutdown: false };
}

export function waitingStatus(attempt: number, retryAt: number, since: number, shutdown: boolean): LinkStatus {
  return { kind: LinkKind.Waiting, attempt, retryAt, since, hostName: '', shutdown };
}

export function rejectedStatus(): LinkStatus {
  return { kind: LinkKind.Rejected, attempt: 0, retryAt: 0, since: 0, hostName: '', shutdown: false };
}

export function stoppedStatus(): LinkStatus {
  return { kind: LinkKind.Stopped, attempt: 0, retryAt: 0, since: 0, hostName: '', shutdown: false };
}

// ————————————————————————————————————————————————————————————————
// 请求参数
// ————————————————————————————————————————————————————————————————

/**
 * 一个请求的参数。契约里方法的参数只有这几种形状：
 * 无参（`sessions.list` / `sessions.watch` / `workspaces.list` / `ping` …）、只有 sessionId、
 * 带翻页锚点（`before`）、带消息锚点（`anchor`）、回复三件套、撤回、搜索、新建任务、
 * 列附件（只有 sessionId）、读附件分片（name + offset + length）、
 * 上传（create 的 name / mime / size，chunk 的 uploadId + offset + bytes）。
 * 用 `kind` 分派而不是索引签名（ArkTS 不支持索引签名）。
 * 产物（`artifacts.*`）与附件同形，但分开一套 kind：两边的限额与用处不同，将来改一边不牵动另一边。
 */
export class RequestParams {
  /** none | session | tail | anchor | reply | cancel | search | start | attachments | chunk | uploadCreate | uploadChunk | artifacts | artifactChunk */
  readonly kind: string;
  readonly sessionId: string;
  readonly text: string;
  readonly requestId: string;
  readonly before: string;
  readonly anchor: string;
  readonly query: string;
  readonly cursor: string;
  /** 0 = 不带（电脑按默认 6 条） */
  readonly limit: number;
  /** `sessions.start` 的工作区；'' = 不带（电脑按最近根会话 / Home） */
  readonly workspaceId: string;
  /** `attachments.chunk` 的附件相对路径；'' = 不用 */
  readonly name: string;
  /** `attachments.chunk` 的起始字节（0 = 从头读）；只在 kind === 'chunk' 时用 */
  readonly offset: number;
  /** `attachments.chunk` 要读多少字节；0 = 不用（电脑最多 64 KiB） */
  readonly length: number;
  /** `uploads.create` 的文件名 / MIME / 总字节数；只在 kind === 'uploadCreate' 时用 */
  readonly uploadName: string;
  readonly uploadMime: string;
  readonly uploadSize: number;
  /** `uploads.chunk` 的暂存 id / 起始字节 / 标准 base64；只在 kind === 'uploadChunk' 时用 */
  readonly uploadId: string;
  readonly uploadOffset: number;
  readonly uploadBytes: string;
  /** `sessions.start` 要带的新会话首轮暂存上传；空数组 = 不带字段（旧 host 不认） */
  readonly uploadIds: string[];

  private constructor(kind: string, sessionId: string, text: string, requestId: string, before: string,
    anchor: string, query: string, cursor: string, limit: number, workspaceId: string,
    name: string, offset: number, length: number,
    uploadName: string = '', uploadMime: string = '', uploadSize: number = 0,
    uploadId: string = '', uploadOffset: number = 0, uploadBytes: string = '',
    uploadIds: string[] = []) {
    this.kind = kind;
    this.sessionId = sessionId;
    this.text = text;
    this.requestId = requestId;
    this.before = before;
    this.anchor = anchor;
    this.query = query;
    this.cursor = cursor;
    this.limit = limit;
    this.workspaceId = workspaceId;
    this.name = name;
    this.offset = offset;
    this.length = length;
    this.uploadName = uploadName;
    this.uploadMime = uploadMime;
    this.uploadSize = uploadSize;
    this.uploadId = uploadId;
    this.uploadOffset = uploadOffset;
    this.uploadBytes = uploadBytes;
    this.uploadIds = uploadIds.slice();
  }

  /** 无参方法：params 缺席（不写空对象） */
  static none(): RequestParams {
    return new RequestParams('none', '', '', '', '', '', '', '', 0, '', '', 0, 0);
  }

  /** `{ sessionId }`：`tail.load` 的第一页、`tail.watch`、`tail.unwatch`、`stop`、`unread.clear` */
  static session(sessionId: string): RequestParams {
    return new RequestParams('session', sessionId, '', '', '', '', '', '', 0, '', '', 0, 0);
  }

  /** `{ sessionId, before }`：往上翻一页 */
  static tail(sessionId: string, before: string): RequestParams {
    return new RequestParams('tail', sessionId, '', '', before, '', '', '', 0, '', '', 0, 0);
  }

  /**
   * `{ sessionId, anchor }`：从搜索结果那条消息开始读一页（`tail.anchor` 能力位才发；
   * **不与 `before` 同时发**——新 host 会把两个都给判成 `bad_request`）。
   */
  static tailAnchor(sessionId: string, anchor: string): RequestParams {
    return new RequestParams('anchor', sessionId, '', '', '', anchor, '', '', 0, '', '', 0, 0);
  }

  /** `{ sessionId, text, requestId }`：回一句 */
  static reply(sessionId: string, text: string, requestId: string): RequestParams {
    return new RequestParams('reply', sessionId, text, requestId, '', '', '', '', 0, '', '', 0, 0);
  }

  /** `{ sessionId, requestId }`：撤回一条还没开始的排队回复（`requestId` 就是当初 `reply` 的那个） */
  static cancel(sessionId: string, requestId: string): RequestParams {
    return new RequestParams('cancel', sessionId, '', requestId, '', '', '', '', 0, '', '', 0, 0);
  }

  /** `{ query, cursor?, limit? }`：在全部消息里搜（换词必须丢旧游标） */
  static search(query: string, cursor: string, limit: number): RequestParams {
    return new RequestParams('search', '', '', '', '', '', query, cursor, limit, '', '', 0, 0);
  }

  /**
   * `{ text, workspaceId?, requestId, uploadIds? }`：新建任务（`workspaceId` 为空就不写，电脑按默认走）。
   * `requestId` 是同一个动作的重发凭据（10 分钟内同一个 id 只建一条）；
   * `uploadIds` 空数组不写字段（旧 host 会当成未知字段拒掉）。
   */
  static start(text: string, workspaceId: string, requestId: string, uploadIds: string[]): RequestParams {
    return new RequestParams('start', '', text, requestId, '', '', '', '', 0, workspaceId, '', 0, 0,
      '', '', 0, '', 0, '', uploadIds);
  }

  /** `{ sessionId }`：列出这条会话的附件（`attachments.list`，能力位 `session.attachments`） */
  static attachmentsList(sessionId: string): RequestParams {
    return new RequestParams('attachments', sessionId, '', '', '', '', '', '', 0, '', '', 0, 0);
  }

  /** `{ sessionId, name, offset, length }`：读附件的一片（`attachments.chunk`，最多 64 KiB） */
  static attachmentChunk(sessionId: string, name: string, offset: number, length: number): RequestParams {
    return new RequestParams('chunk', sessionId, '', '', '', '', '', '', 0, '', name, offset, length);
  }

  /** `{ sessionId }`：列出当前会话工作台的产物（`artifacts.list`，能力位 `session.artifacts`） */
  static artifactsList(sessionId: string): RequestParams {
    return new RequestParams('artifacts', sessionId, '', '', '', '', '', '', 0, '', '', 0, 0);
  }

  /** `{ sessionId, name, offset, length }`：读产物的一片（`artifacts.chunk`，最多 64 KiB） */
  static artifactChunk(sessionId: string, name: string, offset: number, length: number): RequestParams {
    return new RequestParams('artifactChunk', sessionId, '', '', '', '', '', '', 0, '', name, offset, length);
  }

  /** `{ name, mime, size }`：先占一块暂存（`uploads.create`，能力位 `attachments.upload`） */
  static uploadsCreate(name: string, mime: string, size: number): RequestParams {
    return new RequestParams('uploadCreate', '', '', '', '', '', '', '', 0, '', '', 0, 0,
      name, mime, size);
  }

  /** `{ uploadId, offset, bytes }`：按顺序追加一片（`uploads.chunk`，解码后最多 32 KiB） */
  static uploadChunk(uploadId: string, offset: number, bytes: string): RequestParams {
    return new RequestParams('uploadChunk', '', '', '', '', '', '', '', 0, '', '', 0, 0,
      '', '', 0, uploadId, offset, bytes);
  }
}

// 请求体的各形状（`JSON.stringify` 要一个声明过的类型）
interface BodyOfNone {
  id: number;
  method: string;
}

interface SessionParamsBody {
  sessionId: string;
}

interface TailParamsBody {
  sessionId: string;
  before: string;
}

interface AnchorParamsBody {
  sessionId: string;
  anchor: string;
}

interface ReplyParamsBody {
  sessionId: string;
  text: string;
  requestId: string;
}

interface CancelParamsBody {
  sessionId: string;
  requestId: string;
}

interface SearchParamsBody {
  query: string;
  cursor?: string;
  limit?: number;
}

interface BodyOfSession {
  id: number;
  method: string;
  params: SessionParamsBody;
}

interface BodyOfTail {
  id: number;
  method: string;
  params: TailParamsBody;
}

interface BodyOfAnchor {
  id: number;
  method: string;
  params: AnchorParamsBody;
}

interface BodyOfReply {
  id: number;
  method: string;
  params: ReplyParamsBody;
}

interface BodyOfCancel {
  id: number;
  method: string;
  params: CancelParamsBody;
}

interface BodyOfSearch {
  id: number;
  method: string;
  params: SearchParamsBody;
}

interface StartParamsBody {
  text: string;
  workspaceId?: string;
  requestId: string;
  uploadIds?: string[];
}

interface BodyOfStart {
  id: number;
  method: string;
  params: StartParamsBody;
}

interface AttachmentsListParamsBody {
  sessionId: string;
}

interface AttachmentChunkParamsBody {
  sessionId: string;
  name: string;
  offset: number;
  length: number;
}

interface BodyOfAttachmentsList {
  id: number;
  method: string;
  params: AttachmentsListParamsBody;
}

interface BodyOfAttachmentChunk {
  id: number;
  method: string;
  params: AttachmentChunkParamsBody;
}

interface UploadCreateParamsBody {
  name: string;
  mime: string;
  size: number;
}

interface UploadChunkParamsBody {
  uploadId: string;
  offset: number;
  bytes: string;
}

interface BodyOfUploadCreate {
  id: number;
  method: string;
  params: UploadCreateParamsBody;
}

interface BodyOfUploadChunk {
  id: number;
  method: string;
  params: UploadChunkParamsBody;
}

function requestBodyOf(id: number, method: string, params: RequestParams | null): string {
  if (params === null || params.kind === 'none') {
    const body: BodyOfNone = { id, method };
    return JSON.stringify(body);
  }
  if (params.kind === 'attachments' || params.kind === 'artifacts') {
    const body: BodyOfAttachmentsList = { id, method, params: { sessionId: params.sessionId } };
    return JSON.stringify(body);
  }
  if (params.kind === 'chunk' || params.kind === 'artifactChunk') {
    const body: BodyOfAttachmentChunk = {
      id,
      method,
      params: { sessionId: params.sessionId, name: params.name, offset: params.offset, length: params.length }
    };
    return JSON.stringify(body);
  }
  if (params.kind === 'uploadCreate') {
    const body: BodyOfUploadCreate = {
      id,
      method,
      params: { name: params.uploadName, mime: params.uploadMime, size: params.uploadSize }
    };
    return JSON.stringify(body);
  }
  if (params.kind === 'uploadChunk') {
    const body: BodyOfUploadChunk = {
      id,
      method,
      params: { uploadId: params.uploadId, offset: params.uploadOffset, bytes: params.uploadBytes }
    };
    return JSON.stringify(body);
  }
  if (params.kind === 'reply') {
    const body: BodyOfReply = {
      id,
      method,
      params: { sessionId: params.sessionId, text: params.text, requestId: params.requestId }
    };
    return JSON.stringify(body);
  }
  if (params.kind === 'cancel') {
    const body: BodyOfCancel = {
      id,
      method,
      params: { sessionId: params.sessionId, requestId: params.requestId }
    };
    return JSON.stringify(body);
  }
  if (params.kind === 'search') {
    // cursor / limit 缺席就不写（旧 host 拒未知字段，空串游标是 `bad_request`）
    const query: SearchParamsBody = { query: params.query };
    if (params.cursor !== '') {
      query.cursor = params.cursor;
    }
    if (params.limit > 0) {
      query.limit = params.limit;
    }
    const body: BodyOfSearch = { id, method, params: query };
    return JSON.stringify(body);
  }
  if (params.kind === 'start') {
    // workspaceId 缺席就不写（空串不是合法 id，旧 host 会把未知字段判成 bad_request）；
    // uploadIds 只在非空时写——旧 host 不认这个字段
    const start: StartParamsBody = { text: params.text, requestId: params.requestId };
    if (params.workspaceId !== '') {
      start.workspaceId = params.workspaceId;
    }
    if (params.uploadIds.length > 0) {
      start.uploadIds = params.uploadIds.slice();
    }
    const body: BodyOfStart = { id, method, params: start };
    return JSON.stringify(body);
  }
  if (params.kind === 'tail') {
    const body: BodyOfTail = {
      id,
      method,
      params: { sessionId: params.sessionId, before: params.before }
    };
    return JSON.stringify(body);
  }
  if (params.kind === 'anchor') {
    const body: BodyOfAnchor = {
      id,
      method,
      params: { sessionId: params.sessionId, anchor: params.anchor }
    };
    return JSON.stringify(body);
  }
  const body: BodyOfSession = { id, method, params: { sessionId: params.sessionId } };
  return JSON.stringify(body);
}

// ————————————————————————————————————————————————————————————————
// 错误与计时
// ————————————————————————————————————————————————————————————————

/** 电脑回的错误（`code` 是契约里那七种之一）；也用于本地判定的「这会儿做不了」 */
export class RequestError extends Error {
  readonly error: MobileError;

  constructor(error: MobileError) {
    super(error.message);
    this.name = 'RequestError';
    this.error = error;
  }
}

/** 各段超时。类而不是常量对象，测试里可以改小（ArkTS 不能展开对象字面量） */
export class LinkTiming {
  connectMs: number = 8000;
  frameMs: number = 10000;
  requestMs: number = 15000;
  pingEveryMs: number = 25000;
  pingTimeoutMs: number = 10000;
  /** 看到 `host.shutdown` 之后的试连间隔 */
  shutdownRetryMs: number = 10000;
  /** 宽限窗：覆盖电脑正常重启；过了就停，等用户手动重试 / 回前台 */
  shutdownGraceMs: number = 180000;
  /** 发过 hello 后被静默断开几次判成「被忘掉」 */
  rejectAfter: number = 3;
  /** 退避：1 / 2 / 4 / 8 / 15 秒 */
  backoffMs: number[] = [1000, 2000, 4000, 8000, 15000];
}

export interface LinkDeps {
  credentials: Credentials;
  /** hello 里带的名字；'' = 不带（不想改名） */
  deviceName: string;
  now: () => number;
  onStatus: (status: LinkStatus) => void;
  /** 加密段里的通知，原样交出去（`host.shutdown` 也交，连接层自己另外记账） */
  onNotification: (payload: SealedPayload) => void;
  /** 每次握手成功后调一次：重新拉数据、重新订阅 */
  onOpen: () => void;
  open: SocketOpener;
  log: (line: string) => void;
  /** 不给就用默认值 */
  timing?: LinkTiming;
}

interface Pending {
  resolve: (result: Object | null) => void;
  reject: (error: RequestError) => void;
  timer: number;
}

/** 一条握手完成的连接 */
class Live {
  readonly socket: LinkSocket;
  readonly channel: PhoneChannel;
  /** hello 用 id = 1，之后的数据帧从 2 起（与电脑侧 nextId 的口径一致） */
  nextId: number = 2;
  readonly pending: Map<number, Pending> = new Map<number, Pending>();
  /** -1 = 没有心跳定时器 */
  pingTimer: number = -1;

  constructor(socket: LinkSocket, channel: PhoneChannel) {
    this.socket = socket;
    this.channel = channel;
  }
}

function describeError(cause: Object): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

// ————————————————————————————————————————————————————————————————
// 常驻连接
// ————————————————————————————————————————————————————————————————

export class HostLink {
  private readonly deps: LinkDeps;
  private readonly timing: LinkTiming;
  private readonly devicePrivate: Uint8Array;
  private readonly hostPublic: Uint8Array;
  private live: Live | null = null;
  /** 本次握手拿到的能力位（断开时清空，下次握手重新写） */
  private hostFeatures: string[] = [];
  private stopped: boolean = true;
  private attempt: number = 0;
  private silentRejects: number = 0;
  private shutdownSeen: boolean = false;
  /** 第一次（最近一次）看到 `host.shutdown` 的时刻：宽限窗的起点；0 = 没看到过 */
  private shutdownAt: number = 0;
  /** 最后一次从电脑收到东西的时刻（握手应答或任何一帧） */
  private lastSeenAt: number = 0;
  /** -1 = 没有重试定时器 */
  private retryTimer: number = -1;
  private generation: number = 0;
  private statusValue: LinkStatus = stoppedStatus();

  constructor(deps: LinkDeps) {
    this.deps = deps;
    this.timing = deps.timing === undefined ? new LinkTiming() : deps.timing;
    const devicePrivate = fromBase64(deps.credentials.devicePrivate);
    const hostPublic = fromBase64(deps.credentials.hostPublic);
    if (devicePrivate === null || hostPublic === null) {
      throw new Error('credentials are not valid base64');
    }
    this.devicePrivate = devicePrivate;
    this.hostPublic = hostPublic;
  }

  get status(): LinkStatus {
    return this.statusValue;
  }

  get isOpen(): boolean {
    return this.live !== null;
  }

  /**
   * 本次握手电脑自报的能力位（旧电脑 = 空数组）。每次重连以握手为准：连上时写、断开时清，
   * 界面拿它决定入口显不显、新字段发不发（`Controller.hasFeature`）。
   */
  get features(): string[] {
    return this.hostFeatures;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.attempt = 0;
    this.silentRejects = 0;
    this.shutdownSeen = false;
    this.shutdownAt = 0;
    this.catchUp(this.connect());
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    if (this.retryTimer !== -1) {
      clearTimeout(this.retryTimer);
      this.retryTimer = -1;
    }
    this.drop('stopped');
    this.setStatus(stoppedStatus());
  }

  /** 用户点了「重试」，或 app 回到前台：等待中的立刻再连一次；宽限窗用完停下的，重新开一个窗 */
  retryNow(): void {
    if (this.live !== null) {
      return;
    }
    // 被电脑忘掉（rejected）不在这里重试——界面引导重新配对
    if (this.statusValue.kind === LinkKind.Rejected) {
      return;
    }
    if (this.stopped) {
      this.stopped = false;
      this.attempt = 0;
      this.silentRejects = 0;
      this.shutdownSeen = false;
      this.shutdownAt = 0;
      this.catchUp(this.connect());
      return;
    }
    if (this.statusValue.kind === LinkKind.Connecting) {
      return;
    }
    if (this.retryTimer !== -1) {
      clearTimeout(this.retryTimer);
      this.retryTimer = -1;
    }
    this.catchUp(this.connect());
  }

  /**
   * 发一个请求，等对应的应答。没连上、发不出去、15 秒没应答、连接断了都回 `RequestError`
   * （`unavailable`）。成功时给 `result`（可能是 null：很多方法没有结果）。
   */
  request(method: string, params: RequestParams | null): Promise<Object | null> {
    const live = this.live;
    if (live === null || !live.channel.isOpen) {
      const offline: MobileError = { code: 'unavailable', message: '还没连上电脑' };
      return Promise.reject(new RequestError(offline));
    }
    const id = live.nextId;
    live.nextId += 1;
    const body = requestBodyOf(id, method, params);
    return new Promise<Object | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        live.pending.delete(id);
        const timeout: MobileError = { code: 'unavailable', message: '电脑没有应答' };
        reject(new RequestError(timeout));
      }, this.timing.requestMs);
      const pending: Pending = { resolve, reject, timer };
      live.pending.set(id, pending);
      // 取号、密封、交给 socket 在 Channel 的同一队列里完成（并发请求不会乱序）
      const sink: FrameSink = (frame: SealedFrameOut): void => {
        if (!live.socket.send(JSON.stringify(frame))) {
          this.settleFailure(live, id, '和电脑断开了');
        }
      };
      live.channel.send(body, sink).then((ok: boolean): void => {
        if (!ok) {
          this.settleFailure(live, id, '这一帧没发出去');
        }
      }).catch((cause: Object): void => {
        this.settleFailure(live, id, describeError(cause));
      });
    });
  }

  // ———————————————————— 内部：状态 ————————————————————

  private setStatus(status: LinkStatus): void {
    this.statusValue = status;
    this.deps.onStatus(status);
  }

  /** connect() 的 promise 自己已经吞掉该处理的错；这里只兜没考虑到的那一种，别让 rejection 飞出去 */
  private catchUp(pending: Promise<void>): void {
    pending.then((): void => {
    }).catch((cause: Object): void => {
      this.deps.log('[link] 连接流程出错：' + describeError(cause));
    });
  }

  // ———————————————————— 内部：连接 ————————————————————

  private async connect(): Promise<void> {
    const generation = this.generation + 1;
    this.generation = generation;
    this.attempt += 1;
    this.setStatus(connectingStatus(this.attempt, this.lastSeenAt));
    const credentials = this.deps.credentials;
    const url = hostUrl(credentials.address, credentials.port, MOBILE_PATH);
    const socket = await this.deps.open(url, this.timing.connectMs);
    if (socket === null) {
      if (generation === this.generation && !this.stopped) {
        this.scheduleRetry();
      }
      return;
    }
    if (generation !== this.generation || this.stopped) {
      socket.close();
      return;
    }
    let helloSent = false;
    try {
      const channel = await PhoneChannel.create(credentials.deviceId, this.devicePrivate, this.hostPublic);
      if (channel === null) {
        throw new Error('bad host key');
      }
      const first: HostFrame | null = parseHostFrame(await socket.next(this.timing.frameMs));
      if (first === null || first.kind !== 'hostHello') {
        throw new Error('expected host.hello');
      }
      const input: HelloInput = {
        hostNonce: first.nonce,
        requestId: 1,
        name: this.deps.deviceName === '' ? null : this.deps.deviceName,
        pn: null
      };
      const hello = await channel.hello(input);
      if (hello === null) {
        throw new Error('bad host nonce');
      }
      helloSent = socket.send(JSON.stringify(hello));
      if (!helloSent) {
        throw new Error('hello not sent');
      }
      // 必须等到握手应答，才发数据帧
      const reply: HostFrame | null = parseHostFrame(await socket.next(this.timing.frameMs));
      if (reply === null || reply.kind !== 'handshake') {
        throw new Error('expected handshake reply');
      }
      const outcome: HandshakeReplyResult | null = await channel.acceptHandshake(reply);
      if (outcome === null || !outcome.ok) {
        throw new Error('handshake rejected');
      }
      if (generation !== this.generation || this.stopped) {
        socket.close();
        return;
      }
      this.attempt = 0;
      this.silentRejects = 0;
      this.shutdownSeen = false;
      this.shutdownAt = 0;
      const live = new Live(socket, channel);
      this.live = live;
      this.lastSeenAt = this.deps.now();
      socket.onClose((error: FrameSocketError): void => {
        if (this.live !== live) {
          return;
        }
        this.drop(error.reason);
        if (!this.stopped) {
          this.scheduleRetry();
        }
      });
      socket.listen((text: string): void => {
        this.onFrame(live, text);
      });
      live.pingTimer = setInterval(() => {
        this.ping(live);
      }, this.timing.pingEveryMs);
      const hostName = outcome.host === null ? '' : outcome.host.name;
      this.hostFeatures = outcome.host === null ? [] : outcome.host.features;
      this.setStatus(openStatus(hostName, this.lastSeenAt));
      this.deps.onOpen();
    } catch (cause) {
      socket.close();
      if (generation !== this.generation) {
        return;
      }
      // hello 发出去之后电脑一声不吭就断：它认不出这台设备（它不回明文）
      let silent = false;
      if (helloSent && cause instanceof FrameSocketError) {
        silent = cause.reason === 'closed' || cause.reason === 'error';
      }
      this.silentRejects = silent ? this.silentRejects + 1 : 0;
      this.deps.log('[link] 握手没成：' + describeError(cause));
      if (this.silentRejects >= this.timing.rejectAfter) {
        this.stopped = true;
        this.setStatus(rejectedStatus());
        return;
      }
      this.scheduleRetry();
    }
  }

  // ———————————————————— 内部：收发 ————————————————————

  private onFrame(live: Live, text: string): void {
    const frame: HostFrame | null = parseHostFrame(text);
    if (frame === null || frame.kind !== 'sealed') {
      this.breakLink(live, 'unexpected frame');
      return;
    }
    live.channel.openInbound(frame).then((plain: string | null): void => {
      if (this.live !== live) {
        return;
      }
      if (plain === null) {
        // 解不开、跳号、重号：按协议断开重连
        this.breakLink(live, 'bad sequence or ciphertext');
        return;
      }
      this.lastSeenAt = this.deps.now();
      const payload: SealedPayload | null = parseSealedPayload(plain);
      if (payload === null) {
        this.deps.log('[link] 认不出的一帧，丢掉');
        return;
      }
      if (payload.kind === 'notification') {
        if (payload.event === 'host.shutdown') {
          this.shutdownSeen = true;
          this.shutdownAt = this.deps.now();
        }
        this.deps.onNotification(payload);
        return;
      }
      const pending = live.pending.get(payload.id);
      if (pending === undefined) {
        this.deps.log('[link] 应答对不上请求（id ' + payload.id.toString() + '）');
        return;
      }
      live.pending.delete(payload.id);
      clearTimeout(pending.timer);
      if (payload.ok) {
        pending.resolve(payload.result);
        return;
      }
      const error: MobileError = payload.error === null
        ? { code: 'internal', message: '电脑回了一个没有原因的失败' }
        : payload.error;
      pending.reject(new RequestError(error));
    }).catch((cause: Object): void => {
      this.breakLink(live, 'open failed: ' + describeError(cause));
    });
  }

  private ping(live: Live): void {
    if (this.live !== live) {
      return;
    }
    let answered = false;
    const timer = setTimeout(() => {
      if (!answered && this.live === live) {
        this.breakLink(live, 'ping timeout');
      }
    }, this.timing.pingTimeoutMs);
    this.request('ping', null).then((result: Object | null): void => {
      answered = true;
      clearTimeout(timer);
    }).catch((cause: Object): void => {
      answered = true;
      clearTimeout(timer);
    });
  }

  private breakLink(live: Live, reason: string): void {
    if (this.live !== live) {
      return;
    }
    this.deps.log('[link] 断开：' + reason);
    this.drop(reason);
    if (!this.stopped) {
      this.scheduleRetry();
    }
  }

  private settleFailure(live: Live, id: number, message: string): void {
    const pending = live.pending.get(id);
    if (pending === undefined) {
      return;
    }
    live.pending.delete(id);
    clearTimeout(pending.timer);
    const error: MobileError = { code: 'unavailable', message };
    pending.reject(new RequestError(error));
  }

  /** 丢下这条连接：停心跳、把所有待应答的请求回 `unavailable`、关 socket（理由只用于文案） */
  private drop(reason: string): void {
    const live = this.live;
    this.live = null;
    this.hostFeatures = [];
    if (live === null) {
      return;
    }
    if (live.pingTimer !== -1) {
      clearInterval(live.pingTimer);
      live.pingTimer = -1;
    }
    const message = reason === 'stopped' ? '已停止' : '和电脑断开了';
    const ids: number[] = [];
    live.pending.forEach((pending: Pending, id: number): void => {
      ids.push(id);
    });
    for (let i = 0; i < ids.length; i += 1) {
      const pending = live.pending.get(ids[i]);
      if (pending === undefined) {
        continue;
      }
      live.pending.delete(ids[i]);
      clearTimeout(pending.timer);
      const failure: MobileError = { code: 'unavailable', message };
      pending.reject(new RequestError(failure));
    }
    live.socket.close();
  }

  private scheduleRetry(): void {
    if (this.stopped) {
      return;
    }
    const now = this.deps.now();
    // 宽限窗用完：电脑一直没回来，停下自动重连，等用户点「重试」或 app 回前台再开新窗
    if (this.shutdownSeen && this.shutdownAt !== 0 && now - this.shutdownAt >= this.timing.shutdownGraceMs) {
      this.stopped = true;
      this.shutdownSeen = false;
      this.shutdownAt = 0;
      if (this.retryTimer !== -1) {
        clearTimeout(this.retryTimer);
        this.retryTimer = -1;
      }
      this.setStatus(stoppedStatus());
      return;
    }
    const backoff = this.timing.backoffMs;
    const index = Math.max(0, Math.min(this.attempt - 1, backoff.length - 1));
    const delay = this.shutdownSeen ? this.timing.shutdownRetryMs : backoff[index];
    const retryAt = now + delay;
    this.setStatus(waitingStatus(this.attempt, retryAt, this.lastSeenAt, this.shutdownSeen));
    if (this.retryTimer !== -1) {
      clearTimeout(this.retryTimer);
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = -1;
      this.catchUp(this.connect());
    }, delay);
  }
}
