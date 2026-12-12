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
import { util } from '@kit.ArkTS';
import { countChars, concatBytes, fromBase64, fromUtf8, toHex } from '../protocol/Bytes';
import { secureRandom } from '../protocol/Crypto';
import { LinkKind, LinkStatus, RequestError, RequestParams, stoppedStatus } from '../protocol/Link';
import { Credentials, PairOutcome } from '../protocol/Pair';
import { MOBILE_DEFAULT_PORT } from '../protocol/Socket';
import {
  ArtifactChunkResult,
  ArtifactInfo,
  artifactChunkOf,
  ArtifactListResult,
  artifactsListOf,
  AttachmentChunkResult,
  AttachmentInfo,
  attachmentChunkOf,
  AttachmentsListResult,
  attachmentsListOf,
  Feature,
  MobileError,
  replyCancelOf,
  replyQueuedOf,
  SearchHit,
  SealedPayload,
  SessionSummary,
  sessionsListOf,
  sessionsSearchOf,
  startTaskOf,
  TailEntry,
  TailLoadResult,
  tailLoadOf,
  uploadChunkOf,
  uploadCreatedOf,
  WorkspaceOption,
  workspacesListOf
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
/** 搜索输入防抖（电脑侧要读盘，手机端不每敲一个字就发） */
const SEARCH_DEBOUNCE_MS: number = 350;
/** 一条流式回答最多在手机里攒多少字符（超过就不再追加，等最终 tail 落定；防一条跑飞的回答吃内存） */
const LIVE_TEXT_MAX: number = 20000;
/** 一页几条会话命中（契约 `pageHitsDefault`） */
const SEARCH_PAGE_LIMIT: number = 6;
/** 至少几个码点才发（单字太宽，电脑会回 `bad_request`） */
const SEARCH_MIN_CHARS: number = 2;
/** 查询词上限（契约 `MOBILE_LIMITS.searchQuery`） */
const SEARCH_QUERY_MAX: number = 64;
/** 被 `busy` 挡回来时退避多久再试（设计 4.3） */
const SEARCH_BUSY_RETRY_MS: number = 2000;
/** 新建任务：等新会话出现在清单里最多多久（过了就按 pending 处理，不重复 start） */
const START_WAIT_MS: number = 8000;
/** 工作区清单多新鲜算够（过期后重开面板重拉一次；电脑那头限速 6 次/分） */
const WORKSPACES_TTL_MS: number = 60000;
/** 上传分片大小（契约 `MOBILE_UPLOAD.chunkBytes`）：解码后最多 32 KiB（64 KiB 会超出 64KB 入站帧） */
const UPLOAD_CHUNK_BYTES: number = 32 * 1024;
/** 单个上传的字节上限（契约 `MOBILE_UPLOAD.maxBytes`）：100 MB */
const UPLOAD_FILE_MAX: number = 100 * 1024 * 1024;
/** 一条 `sessions.start` 最多带几个暂存上传（契约 `MOBILE_UPLOAD.maxIdsPerStart`） */
const UPLOAD_MAX_IDS: number = 10;
/** 上传被 `busy` 挡回来时等多久再试（与附件读取同口径） */
const UPLOAD_BUSY_RETRY_MS: number = 250;
/** 一次上传请求被 `busy` 挡回来最多再试几次（不含第一次） */
const UPLOAD_BUSY_RETRIES: number = 3;
/** 附件分片大小（契约 `MOBILE_ATTACHMENT.chunkBytes`）：一次最多 64 KiB */
const ATTACHMENT_CHUNK_BYTES: number = 64 * 1024;
/** 能预览的图片上限（契约 `MOBILE_ATTACHMENT.imageMaxBytes`）：10 MB，超过就只看列表 */
const ATTACHMENT_IMAGE_MAX: number = 10 * 1024 * 1024;
/** host 限速（5 次/秒）挡回来时等多久再试 */
const ATTACHMENT_BUSY_RETRY_MS: number = 250;
/** 一片被 `busy` 挡回来最多再试几次（不含第一次） */
const ATTACHMENT_BUSY_RETRIES: number = 3;
/** 拼一张图最多多少片（10 MB / 64 KiB 向上留余量）：防 host 一直回空片时死循环 */
const ATTACHMENT_MAX_CHUNKS: number = 200;
/** 产物分片大小（契约 `MOBILE_ARTIFACT.chunkBytes`）：一次最多 64 KiB */
const ARTIFACT_CHUNK_BYTES: number = 64 * 1024;
/** 文本预览上限：2 MB，超过就先保存到手机再看 */
const ARTIFACT_TEXT_MAX: number = 2 * 1024 * 1024;
/** 图片预览上限（与附件图片同一个 10 MB，超过就只看列表） */
const ARTIFACT_IMAGE_MAX: number = 10 * 1024 * 1024;
/** 单个产物的字节上限（契约 `MOBILE_ARTIFACT.maxFileBytes`）：50 MB */
const ARTIFACT_FILE_MAX: number = 50 * 1024 * 1024;
/** host 限速（5 次/秒）挡回来时等多久再试 */
const ARTIFACT_BUSY_RETRY_MS: number = 250;
/** 一片被 `busy` 挡回来最多再试几次（不含第一次） */
const ARTIFACT_BUSY_RETRIES: number = 3;
/** 拼一个产物最多多少片（50 MB / 64 KiB 向上留余量）：防 host 一直回空片时死循环 */
const ARTIFACT_MAX_CHUNKS: number = 801;

// ————————————————————————————————————————————————————————————————
// 连接
// ————————————————————————————————————————————————————————————————

/** 常驻连接的那一小块接口（生产是 `HostLink`；假数据 / 测试可以塞别的实现） */
export interface Transport {
  start(): void;
  stop(): void;
  retryNow(): void;
  request(method: string, params: RequestParams | null): Promise<Object | null>;
  /** 本次握手电脑自报的能力位（旧电脑 = 空数组） */
  features(): string[];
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

/**
 * 撤回一条排队回复的结果（`''` = 已经处理完，条子自己变了状态）：
 * `offline` 断线 / 电脑正在退出（条子保持 queued，重连后可再点）、`busy` 限速、其余回 `failed`。
 */
export class CancelOutcome {
  static readonly Done: string = '';
  static readonly Offline: string = 'offline';
  static readonly Busy: string = 'busy';
  static readonly Failed: string = 'failed';
  static readonly NotQueued: string = 'notQueued';
}

/**
 * 下拉刷新清单的结果（`done` = 真拉到最新；其余是没刷成的原因，界面据此给提示）：
 * `offline` 断线 / 电脑没开着、`busy` 已经有一次刷新在路上、`failed` 刷了但失败。
 */
export class RefreshOutcome {
  static readonly Done: string = 'done';
  static readonly Offline: string = 'offline';
  static readonly Busy: string = 'busy';
  static readonly Failed: string = 'failed';
}

/**
 * 新建任务的结果（界面按它挑文案，不在这里拼句子）：
 * - `status`：`started`（新会话已到，已经打开）/ `pending`（电脑建了，但清单还没刷到，
 *   已触发一次受 `LIST_GAP_MS` 限速的刷新）/ `''`（没建起来，看 `error`）；
 * - `error`：`offline | oldHost | empty | random | busy | tooLarge | notFound | unavailable | failed`。
 */
export class StartResult {
  readonly status: string;
  readonly sessionId: string;
  readonly error: string;

  private constructor(status: string, sessionId: string, error: string) {
    this.status = status;
    this.sessionId = sessionId;
    this.error = error;
  }

  static started(sessionId: string): StartResult {
    return new StartResult('started', sessionId, '');
  }

  /** 电脑已经建好了，只是清单还没推过来；不重发 `sessions.start`，不伪造一条会话 */
  static pending(sessionId: string): StartResult {
    return new StartResult('pending', sessionId, '');
  }

  static fail(error: string): StartResult {
    return new StartResult('', '', error);
  }
}

/**
 * `uploads.create` 的结果（界面按 `error` 挑文案）：
 * 成功看 `uploadId`；失败 `error` 是 `offline | oldHost | busy | tooLarge | unavailable | failed`。
 */
export class CreatedUpload {
  readonly uploadId: string;
  readonly error: string;

  private constructor(uploadId: string, error: string) {
    this.uploadId = uploadId;
    this.error = error;
  }

  static ready(uploadId: string): CreatedUpload {
    return new CreatedUpload(uploadId, '');
  }

  static fail(error: string): CreatedUpload {
    return new CreatedUpload('', error);
  }
}

/**
 * `uploads.chunk` 的结果：成功看 `received`（已经收下的总字节数）；
 * 失败 `error` 与 `CreatedUpload` 同口径，另多一个 `failed`（电脑回的 `received` 对不上）。
 */
export class UploadedChunk {
  readonly received: number;
  readonly error: string;

  private constructor(received: number, error: string) {
    this.received = received;
    this.error = error;
  }

  static ready(received: number): UploadedChunk {
    return new UploadedChunk(received, '');
  }

  static fail(error: string): UploadedChunk {
    return new UploadedChunk(-1, error);
  }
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

/**
 * 正在流式输出的回答（能力位 `tail.stream`）的本地缓冲区。**它不是事实**：
 * 回答落定后照旧以 `tail.changed` + 重新拉的 tail 为准，最终页一到就丢掉。
 * `seq` 是同一条回答内的序号（host 从 1 严格加 1），换 `messageId` 就重新起一条。
 */
export class LiveAnswer {
  messageId: string = '';
  seq: number = 0;
  text: string = '';

  copy(): LiveAnswer {
    const next = new LiveAnswer();
    next.messageId = this.messageId;
    next.seq = this.seq;
    next.text = this.text;
    return next;
  }
}

/**
 * 一条会话的对话槽
 */
export class ChatSlot {
  /** 尾部（从旧到新）；null = 还没拉到 */
  tail: TailLoadResult | null = null;
  loading: boolean = false;
  loadingOlder: boolean = false;
  failed: boolean = false;
  /** 此刻打开着的是不是这条 */
  open: boolean = false;
  /** 流式回答的本地缓冲区；null = 现在没有（旧 host / 断线 / 最终页已到） */
  live: LiveAnswer | null = null;
  /**
   * 从搜索结果打开时的那条消息 id：还没到货时界面据此跳过阅读位置恢复；
   * 锚点页一到就清（用一次就清，不拿它当后续重拉的参数）。
   */
  anchorId: string = '';
  /**
   * 正停在一页旧消息上（锚点页不包含最新一条）：`tail.changed` 只标「有新消息」，
   * 不自动重拉；用户点「回到底部」或重新从清单打开时清。
   */
  anchored: boolean = false;
  /** 锚点不在最近可读范围里（已回到底部）：界面提示一句「这条消息不在最近可读范围里」 */
  anchorMiss: boolean = false;
  /** 锚点模式下下面有新消息到了（只提示，不自动拉） */
  newBelow: boolean = false;

  copy(): ChatSlot {
    const next = new ChatSlot();
    next.tail = this.tail;
    next.loading = this.loading;
    next.loadingOlder = this.loadingOlder;
    next.failed = this.failed;
    next.open = this.open;
    next.live = this.live;
    next.anchorId = this.anchorId;
    next.anchored = this.anchored;
    next.anchorMiss = this.anchorMiss;
    next.newBelow = this.newBelow;
    return next;
  }
}

/**
 * 一条会话的附件列表（能力位 `session.attachments`）。只留**当前打开那条**的一份：
 * 换会话 / 关闭时整份换掉，旧回包靠 `sessionId` + 序号守卫丢弃。
 * `problem` 是失败原因词（'' | offline | busy | failed），界面拼文案；已有 `items` 不清，
 * 失败时仍显示上一次的列表，再给一条重试入口。
 */
export class AttachmentState {
  /** 这一份属于哪条会话（'' = 没有） */
  sessionId: string = '';
  items: AttachmentInfo[] = [];
  loading: boolean = false;
  truncated: boolean = false;
  problem: string = '';

  copy(): AttachmentState {
    const next = new AttachmentState();
    next.sessionId = this.sessionId;
    next.items = this.items.slice();
    next.loading = this.loading;
    next.truncated = this.truncated;
    next.problem = this.problem;
    return next;
  }
}

/**
 * 一张读完的图片（只给当次的查看器，不做长期缓存）。
 * `problem` 非空 = 没读成；`null`（整个 Promise）只表示「被取消」（换会话 / 关查看器）。
 * 原因词：`offline | busy | tooLarge | unavailable | notFound | failed | oldHost`。
 */
export class AttachmentImage {
  readonly mime: string;
  readonly bytes: Uint8Array;
  readonly problem: string;

  private constructor(mime: string, bytes: Uint8Array, problem: string) {
    this.mime = mime;
    this.bytes = bytes;
    this.problem = problem;
  }

  static ready(mime: string, bytes: Uint8Array): AttachmentImage {
    return new AttachmentImage(mime, bytes, '');
  }

  static failed(problem: string): AttachmentImage {
    return new AttachmentImage('', new Uint8Array(0), problem);
  }
}

/**
 * 当前打开那条会话的产物列表（能力位 `session.artifacts`）。与附件同一套守卫：
 * 换会话 / 关闭时整份换掉，旧回包靠 `sessionId` + 序号丢弃；失败时保留上一次的列表。
 */
export class ArtifactState {
  /** 这一份属于哪条会话（'' = 没有） */
  sessionId: string = '';
  items: ArtifactInfo[] = [];
  loading: boolean = false;
  truncated: boolean = false;
  problem: string = '';

  copy(): ArtifactState {
    const next = new ArtifactState();
    next.sessionId = this.sessionId;
    next.items = this.items.slice();
    next.loading = this.loading;
    next.truncated = this.truncated;
    next.problem = this.problem;
    return next;
  }
}

/**
 * 一个读完的产物（只给当次的预览器 / 保存，不做长期缓存）。
 * `problem` 非空 = 没读成；整个 Promise 回 `null` 只表示「被取消」。
 * 原因词：`offline | busy | tooLarge | unavailable | notFound | failed | oldHost`。
 * `text` 是文本预览的 UTF-8 解码结果（非文本 / 二进制为 ''，解码失败也给 ''）。
 */
export class ArtifactBlob {
  readonly mime: string;
  readonly size: number;
  readonly bytes: Uint8Array;
  readonly text: string;
  readonly problem: string;

  private constructor(mime: string, size: number, bytes: Uint8Array, text: string, problem: string) {
    this.mime = mime;
    this.size = size;
    this.bytes = bytes;
    this.text = text;
    this.problem = problem;
  }

  static ready(mime: string, size: number, bytes: Uint8Array, text: string): ArtifactBlob {
    return new ArtifactBlob(mime, size, bytes, text, '');
  }

  static failed(problem: string): ArtifactBlob {
    return new ArtifactBlob('', 0, new Uint8Array(0), '', problem);
  }
}

/** 保存时一片一片写出去：返回 false = 这一片没写进去（磁盘满 / URI 失效），整次保存失败 */
export type ArtifactWriter = (bytes: Uint8Array) => boolean;

/** 一片产物分片的结果：`problem` 非空 = 这一片没读到（'' = 读到了） */
class ArtifactChunkOutcome {
  readonly chunk: ArtifactChunkResult | null;
  readonly problem: string;

  constructor(chunk: ArtifactChunkResult | null, problem: string) {
    this.chunk = chunk;
    this.problem = problem;
  }
}

/** base64 → 字节；坏文本回 null（host 只发标准 base64，坏了一片就整张不拼） */
const BASE64: util.Base64Helper = new util.Base64Helper();

function decodeBase64(text: string): Uint8Array | null {
  try {
    return BASE64.decodeSync(text);
  } catch (e) {
    return null;
  }
}

/**
 * 搜索页的状态（一页搜索的结果 + 翻页 + 陈旧标记）。
 * `state`：idle（没输 / 不够 2 字）/ loading（首屏或换词）/ more（翻页）/ ready / failed。
 * `generation` 是轮次号：换词 / 关页 / 重连都 +1，旧应答回来时对不上就丢掉。
 */
export class SearchState {
  /** 搜索页开着没有（开着但输入为空也算） */
  open: boolean = false;
  /** 当前查询词（trim 后） */
  query: string = '';
  hits: SearchHit[] = [];
  state: string = 'idle';
  /** null = 没有下一页 */
  cursor: string | null = null;
  /** '' = 没有失败；其余是 `offline | busy | failed | badCursor` */
  error: string = '';
  /** 结果可能已陈旧（收到 `sessions.changed` / `tail.changed`）：只标，不自动重搜 */
  stale: boolean = false;
  generation: number = 0;
  /** 清单窗口本身被截断（30 天 / 200 条外没搜） */
  truncated: boolean = false;
  /** 有几条会话只扫了最近约 2MB */
  partialSessions: number = 0;

  copy(): SearchState {
    const next = new SearchState();
    next.open = this.open;
    next.query = this.query;
    next.hits = this.hits.slice();
    next.state = this.state;
    next.cursor = this.cursor;
    next.error = this.error;
    next.stale = this.stale;
    next.generation = this.generation;
    next.truncated = this.truncated;
    next.partialSessions = this.partialSessions;
    return next;
  }
}

/**
 * 手机上发出去的那句话（直到它确定发出去、或确定没发出去）。
 * `status`：sending（等电脑回「排没排上」）/ queued（在跑，这一轮跑完后发出）/ cancelling（撤回的
 * 请求在路上）/ cancelled（已撤回，条子留着等用户「放回输入框」或「知道了」）/ sent（已发出，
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
  /** accepted | sent | failed | cancelled | conflict | dismiss */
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

  /** 撤回成了（`{cancelled:true}` 或 `false` 都是「已离队」） */
  static cancelled(requestId: string): ReplyEvent {
    return new ReplyEvent('cancelled', requestId, false, null);
  }

  /** 已经在交给 agent 了，撤不回：终态失败，不给「重试」（再试也晚了） */
  static conflict(requestId: string, error: MobileError): ReplyEvent {
    return new ReplyEvent('conflict', requestId, false, error);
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
  /**
   * 电脑自报的能力位（旧的 = 空数组）。每次重连以 `hello` 握手为准；配对刚完成时先用
   * `pair.prove` 的那份垫一下。空数组 = 入口全部隐藏、新方法一个不发。
   */
  features: string[] = [];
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
  search: SearchState = new SearchState();
  /** 当前打开那条会话的附件（能力位 `session.attachments`；旧 host 恒为空态） */
  attachments: AttachmentState = new AttachmentState();
  /** 当前打开那条会话的产物（能力位 `session.artifacts`；旧 host 恒为空态） */
  artifacts: ArtifactState = new ArtifactState();
  /** 新建任务可选的工作区（`workspaces.list`；能力位不在时一律空数组） */
  workspaces: WorkspaceOption[] = [];
  /** idle | loading | ready | failed */
  workspacesState: string = 'idle';
  /** '' = 没有错误；其余是 `offline | busy | failed | oldHost` */
  workspacesError: string = '';
  /** 上次拉到工作区清单的时刻（0 = 没拉过）；过期后重开面板会重拉 */
  workspacesAt: number = 0;

  copy(): AppState {
    const next = new AppState();
    next.phase = this.phase;
    next.credentials = this.credentials;
    next.pairing = this.pairing.copy();
    next.link = this.link;
    next.hostName = this.hostName;
    next.features = this.features.slice();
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
    next.search = this.search.copy();
    next.attachments = this.attachments.copy();
    next.artifacts = this.artifacts.copy();
    next.workspaces = this.workspaces.slice();
    next.workspacesState = this.workspacesState;
    next.workspacesError = this.workspacesError;
    next.workspacesAt = this.workspacesAt;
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
 * - 「排上了」：灰条留着（queued）；但条子已经 `cancelling` / `cancelled` 时不被它改回去
 *   （用户已经决定撤回，只是 host 那边入队完成得晚一点）；
 * - 撤回成功：变 `cancelled`（条子留着，等用户把原文放回输入框或点「知道了」）；
 *   已是 `sent` / `failed` 的不动——那已经是终态；
 * - `conflict`（已经在交给 agent 了）：变红的终态失败，不给「重试」；
 * - 被拒或 `reply.failed`：变红（failed）。`reply.failed` 可能在 sent 之后才到——话发出去了、
 *   这一轮没跑成——照样显示，所以 sent 的不立刻删，留 10 分钟；`cancelled` 也不被它盖掉；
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
      if (item.status !== 'cancelling' && item.status !== 'cancelled') {
        next.status = event.queued ? 'queued' : 'sent';
      }
    } else if (event.kind === 'sent') {
      // 已经因为别的原因失败的，不被一条迟到的 sent 盖掉；撤回了但话又进了转录，以 sent 为准
      if (item.status !== 'failed') {
        next.status = 'sent';
      }
    } else if (event.kind === 'failed') {
      // 撤回过的不再变红（「撤回了又变红」会让人以为撤回没成）
      if (item.status !== 'cancelled' && item.status !== 'sent') {
        next.status = 'failed';
        next.error = event.error;
      }
    } else if (event.kind === 'cancelled') {
      if (item.status === 'queued' || item.status === 'cancelling' || item.status === 'sending') {
        next.status = 'cancelled';
        next.error = null;
      }
    } else if (event.kind === 'conflict') {
      // 终态：话已经交给 agent 了，撤不回也不该重发
      if (item.status !== 'sent' && item.status !== 'cancelled') {
        next.status = 'failed';
        next.error = event.error;
      }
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
  /** 下拉刷新是不是已经有一次在路上（同一下手势不重复发 `sessions.list`） */
  private pullInFlight: boolean = false;
  /** -1 = 没有定时器 */
  private listTimer: number = -1;
  private tailTimer: number = -1;
  /** 搜索的防抖定时器（-1 = 没有） */
  private searchTimer: number = -1;
  /** 已经 `tail.watch` 过的那条；'' = 没有 */
  private watchedTail: string = '';
  /** 工作区清单是不是已经在路上（同一下不重复发） */
  private workspacesInFlight: boolean = false;
  /** 附件列表的序号：每次拉 / 清都 +1，旧回包对不上就丢 */
  private attachmentsSeq: number = 0;
  /** 图片分片的序号：每开一张图 +1，关查看器 / 换会话再 +1（取消在跑的拼图） */
  private imageSeq: number = 0;
  /** 产物列表的序号：每次拉 / 清都 +1，旧回包对不上就丢 */
  private artifactsSeq: number = 0;
  /** 预览分片的序号：每开一次预览 +1，关预览 / 换会话再 +1（取消在跑的读取） */
  private artifactReadSeq: number = 0;
  /** 保存分片的序号：每开始一次保存 +1，关面板 / 换会话再 +1（取消在跑的写入） */
  private artifactSaveSeq: number = 0;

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

  /**
   * 电脑支持某个能力位吗？旧的电脑（`features` 缺席）与还没握手时一律 false——入口隐藏、
   * 新方法不发（旧 host 对不认识的方法回 `bad_request`）。
   */
  hasFeature(name: string): boolean {
    return this.stateValue.features.includes(name);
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
    this.enterMain(credentials, []);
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
    this.enterMain(credentials, outcome.features);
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

  /**
   * 进 main 并起常驻连接。`features` 是**初始**能力位（配对时从 `pair.prove` 拿到的；
   * 从凭据启动时不知道，先空着）——连上后 `onLinkOpen` 一律换成握手报的，以握手为准。
   */
  private enterMain(credentials: Credentials, features: string[]): void {
    const s = this.stateValue.copy();
    s.phase = 'main';
    s.credentials = credentials;
    s.hostName = credentials.hostName;
    s.features = features.slice();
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
    if (this.searchTimer !== -1) {
      clearTimeout(this.searchTimer);
      this.searchTimer = -1;
    }
    this.watchedTail = '';
    // 换电脑 / 重新配对：缓存里一条对话、一页搜索结果都不留（凭据换了，旧数据不该跟着）
    if (this.stateValue.chats.size > 0 || this.stateValue.openId !== '' || this.stateValue.openedState !== '' ||
      this.stateValue.search.open || this.stateValue.workspaces.length > 0 ||
      this.stateValue.attachments.sessionId !== '' || this.stateValue.artifacts.sessionId !== '') {
      const s = this.stateValue.copy();
      s.chats = new Map<string, ChatSlot>();
      s.openId = '';
      s.openedState = '';
      s.search = new SearchState();
      s.attachments = new AttachmentState();
      s.artifacts = new ArtifactState();
      s.workspaces = [];
      s.workspacesState = 'idle';
      s.workspacesError = '';
      s.workspacesAt = 0;
      this.attachmentsSeq += 1;
      this.imageSeq += 1;
      this.artifactsSeq += 1;
      this.artifactReadSeq += 1;
      this.artifactSaveSeq += 1;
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

  /**
   * 下拉刷新清单（用户在清单页手动触发一次）：
   * - 断线 / 未配对：直接回 `offline`，不白发一条请求；
   * - 已经有一次刷新在路上：回 `busy`，不重复发；
   * - 其余复用 `refreshList()`：**同一套 `LIST_GAP_MS` 限速与 busy 退避**，不在这里另开一条捷径。
   * 失败原因不在这里拼人话，界面按结果码选文案（与 `SendProblem` 同一套口径）。
   */
  async refreshSessions(): Promise<string> {
    if (this.stateValue.phase !== 'main' || this.stateValue.link.kind !== LinkKind.Open) {
      return RefreshOutcome.Offline;
    }
    if (this.pullInFlight) {
      return RefreshOutcome.Busy;
    }
    this.pullInFlight = true;
    try {
      const listed: boolean = await this.refreshList();
      return listed ? RefreshOutcome.Done : RefreshOutcome.Failed;
    } finally {
      this.pullInFlight = false;
    }
  }

  // ———————————————————— 新建任务 ————————————————————

  /**
   * 拉一次可选工作区（`workspaces.list`）并缓存。
   * - 没有能力位（旧电脑）：不发现新方法，标 `failed/oldHost`，界面本来也不该显示选择器；
   * - 断线：直接回 `offline`，不白发一条请求；
   * - 缓存还新鲜（`WORKSPACES_TTL_MS`）：回 `ready`，不再发；
   * - 已经有一次在路上：回 `busy`（界面保留旧列表）。
   * 返回结果码（`ready | offline | busy | failed | oldHost`），界面据此挑文案。
   */
  async listWorkspaces(): Promise<string> {
    if (!this.hasFeature(Feature.WorkspacesList)) {
      this.markWorkspaces('failed', 'oldHost');
      return 'oldHost';
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      if (this.stateValue.workspacesState !== 'ready') {
        this.markWorkspaces('failed', 'offline');
      }
      return 'offline';
    }
    const now = this.deps.now();
    if (this.stateValue.workspacesState === 'ready' &&
      now - this.stateValue.workspacesAt < WORKSPACES_TTL_MS) {
      return 'ready';
    }
    if (this.workspacesInFlight) {
      return 'busy';
    }
    this.workspacesInFlight = true;
    const loading = this.stateValue.copy();
    if (loading.workspaces.length === 0) {
      loading.workspacesState = 'loading';
      loading.workspacesError = '';
      this.commit(loading);
    }
    try {
      const result = workspacesListOf(await this.request('workspaces.list', RequestParams.none()));
      if (result === null) {
        throw new Error('bad workspaces.list result');
      }
      const s = this.stateValue.copy();
      s.workspaces = result.workspaces;
      s.workspacesState = 'ready';
      s.workspacesError = '';
      s.workspacesAt = this.deps.now();
      this.commit(s);
      return 'ready';
    } catch (cause) {
      this.deps.log('[app] 工作区清单没读到：' + describe(cause));
      const error: MobileError = cause instanceof RequestError
        ? cause.error
        : { code: 'internal', message: describe(cause) };
      let code = 'failed';
      if (error.code === 'unavailable' || this.stateValue.link.kind !== LinkKind.Open) {
        code = 'offline';
      } else if (error.code === 'busy') {
        code = 'busy';
      }
      this.markWorkspaces('failed', code);
      return code;
    } finally {
      this.workspacesInFlight = false;
    }
  }

  private markWorkspaces(state: string, error: string): void {
    const s = this.stateValue.copy();
    s.workspacesState = state;
    s.workspacesError = error;
    this.commit(s);
  }

  /**
   * 新建一条根会话（`sessions.start`）：首句就是 `text`，可带 0–10 个暂存上传（`uploadIds`）。
   * - 正文 trim 后 0–4000 个码点；**带 `uploadIds` 时允许空串**，两者都空才回 `empty`；
   * - `uploadIds` 去重、最多 10 个；旧 host 不支持 `attachments.upload` 时不发明新字段，回 `oldHost`；
   * - `requestId` 用 16 字节随机数：断线重发同一个 id 时电脑不会开第二条（这里不重发，
   *   但是同一下双击 / 重试也不该变成两条）；
   * - 成功后等这条会话出现在 `state.sessions`（`sessions.changed` 推到就开，最多 `START_WAIT_MS`）；
   *   到了就 `openSession(id, '')`；超时返回 `pending`（已触发一次受限速的 `sessions.list`，
   *   不重复 start、不伪造会话）。
   */
  async startTask(text: string, workspaceId: string, uploadIds: string[]): Promise<StartResult> {
    if (!this.hasFeature(Feature.SessionsStart)) {
      return StartResult.fail('oldHost');
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      return StartResult.fail('offline');
    }
    const ids: string[] = [];
    for (let i = 0; i < uploadIds.length && ids.length < UPLOAD_MAX_IDS; i += 1) {
      const id = uploadIds[i];
      if (id !== '' && !ids.includes(id)) {
        ids.push(id);
      }
    }
    if (ids.length > 0 && !this.hasFeature(Feature.AttachmentsUpload)) {
      return StartResult.fail('oldHost');
    }
    const body = trimToChars(text.trim(), REPLY_TEXT_MAX);
    if (body === '' && ids.length === 0) {
      return StartResult.fail('empty');
    }
    const random = await secureRandom(16);
    if (random === null) {
      return StartResult.fail('random');
    }
    const requestId = toHex(random);
    let sessionId = '';
    try {
      const result = startTaskOf(
        await this.request('sessions.start', RequestParams.start(body, workspaceId, requestId, ids)));
      if (result === null) {
        throw new Error('bad sessions.start result');
      }
      sessionId = result.sessionId;
    } catch (cause) {
      this.deps.log('[app] 新建任务没成：' + describe(cause));
      if (this.stateValue.link.kind !== LinkKind.Open) {
        return StartResult.fail('offline');
      }
      const error: MobileError = cause instanceof RequestError
        ? cause.error
        : { code: 'internal', message: describe(cause) };
      if (error.code === 'busy') {
        return StartResult.fail('busy');
      }
      if (error.code === 'too_large') {
        return StartResult.fail('tooLarge');
      }
      if (error.code === 'not_found') {
        // 选中的工作区在电脑上已经不在了（没有按默认退）：让用户重新选
        return StartResult.fail('notFound');
      }
      if (error.code === 'unavailable') {
        return StartResult.fail('unavailable');
      }
      return StartResult.fail('failed');
    }
    const appeared = await this.awaitSession(sessionId, START_WAIT_MS);
    if (appeared) {
      this.openSession(sessionId, '');
      return StartResult.started(sessionId);
    }
    // 清单还没推到：让它出现（同一套 2.1s 限速 + busy 退避）；不重复 start
    this.forgetCall(this.refreshList());
    return StartResult.pending(sessionId);
  }

  /** 等一条会话出现在清单里（订阅状态；到货或超时就收订阅与定时器） */
  private awaitSession(id: string, timeoutMs: number): Promise<boolean> {
    if (this.stateValue.sessions.has(id)) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve: (value: boolean) => void): void => {
      let settled: boolean = false;
      let timer: number = -1;
      let unsubscribe: (() => void) | null = null;
      const finish = (appeared: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== -1) {
          clearTimeout(timer);
          timer = -1;
        }
        if (unsubscribe !== null) {
          unsubscribe();
          unsubscribe = null;
        }
        resolve(appeared);
      };
      unsubscribe = this.subscribe((state: AppState): void => {
        if (state.sessions.has(id)) {
          finish(true);
        }
      });
      timer = setTimeout((): void => {
        finish(false);
      }, timeoutMs);
    });
  }

  // ———————————————————— 上传（新会话首轮附件） ————————————————————

  /**
   * 占一块上传暂存（`uploads.create`，能力位 `attachments.upload`）。
   * - 旧 host 不发现状态位就不发这条新方法，回 `oldHost`；断线不白发，回 `offline`；
   * - 大小越界本地先拦（0 或 > 100 MB）回 `tooLarge`；
   * - `busy` 等 250 ms 再试，最多 3 次；其余失败映射成原因词。
   */
  async createUpload(name: string, mime: string, size: number): Promise<CreatedUpload> {
    if (!this.hasFeature(Feature.AttachmentsUpload)) {
      return CreatedUpload.fail('oldHost');
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      return CreatedUpload.fail('offline');
    }
    if (size <= 0 || size > UPLOAD_FILE_MAX) {
      return CreatedUpload.fail('tooLarge');
    }
    let retry = 0;
    while (true) {
      try {
        const result = uploadCreatedOf(await this.request('uploads.create',
          RequestParams.uploadsCreate(name, mime, size)));
        if (result === null) {
          throw new Error('bad uploads.create result');
        }
        return CreatedUpload.ready(result.uploadId);
      } catch (cause) {
        const error: MobileError = cause instanceof RequestError
          ? cause.error
          : { code: 'internal', message: describe(cause) };
        if (error.code === 'busy' && retry < UPLOAD_BUSY_RETRIES) {
          retry += 1;
          await sleep(UPLOAD_BUSY_RETRY_MS);
          continue;
        }
        this.deps.log('[app] 上传暂存没占到：' + describe(cause));
        return CreatedUpload.fail(this.uploadProblemOf(error));
      }
    }
  }

  /**
   * 追加一片（`uploads.chunk`，解码后最多 32 KiB）。`offset` 必须等于电脑已经收下的字节数。
   * - 本地先校验 base64 与片长，省一次往返；`received` 对不上期望值就当失败（不拼错位置）；
   * - `busy` 等 250 ms 再试，最多 3 次；原因词同 `createUpload`。
   */
  async uploadChunk(uploadId: string, offset: number, bytes: string): Promise<UploadedChunk> {
    if (!this.hasFeature(Feature.AttachmentsUpload)) {
      return UploadedChunk.fail('oldHost');
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      return UploadedChunk.fail('offline');
    }
    const raw = fromBase64(bytes);
    if (raw === null || raw.length === 0 || raw.length > UPLOAD_CHUNK_BYTES) {
      return UploadedChunk.fail('failed');
    }
    const expected = offset + raw.length;
    let retry = 0;
    while (true) {
      try {
        const result = uploadChunkOf(await this.request('uploads.chunk',
          RequestParams.uploadChunk(uploadId, offset, bytes)));
        if (result === null) {
          throw new Error('bad uploads.chunk result');
        }
        if (result.received !== expected) {
          this.deps.log('[app] 上传位置对不上：期望 ' + expected.toString() + '，电脑说 ' +
            result.received.toString());
          return UploadedChunk.fail('failed');
        }
        return UploadedChunk.ready(result.received);
      } catch (cause) {
        const error: MobileError = cause instanceof RequestError
          ? cause.error
          : { code: 'internal', message: describe(cause) };
        if (error.code === 'busy' && retry < UPLOAD_BUSY_RETRIES) {
          retry += 1;
          await sleep(UPLOAD_BUSY_RETRY_MS);
          continue;
        }
        this.deps.log('[app] 上传分片没成：' + describe(cause));
        return UploadedChunk.fail(this.uploadProblemOf(error));
      }
    }
  }

  /** 上传失败码 → 界面用的原因词 */
  private uploadProblemOf(error: MobileError): string {
    if (error.code === 'unavailable') {
      return this.stateValue.link.kind === LinkKind.Open ? 'unavailable' : 'offline';
    }
    if (error.code === 'too_large') {
      return 'tooLarge';
    }
    if (error.code === 'busy') {
      return 'busy';
    }
    return 'failed';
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
    if (status.kind !== LinkKind.Open) {
      // 断线 / 正在重连：流式回答没有后续了，别让一段写到一半的字停在屏上
      this.clearLive();
    }
  }

  // ———————————————————— 连上之后 ————————————————————

  private async onLinkOpen(): Promise<void> {
    this.watchedTail = '';
    // 能力位以本次握手为准（旧的电脑一个也没有，入口随之隐藏；配对时的那份只在重连前生效）
    const features = this.transport === null ? [] : this.transport.features();
    const withFeatures = this.stateValue.copy();
    withFeatures.features = features.slice();
    this.commit(withFeatures);
    const listed = await this.refreshList();
    if (!listed) {
      return;
    }
    await this.call('sessions.watch', null);
    const openId = this.stateValue.openId;
    if (openId !== '' && !this.isAnchored(openId)) {
      await this.loadTail(openId, '');
      await this.watchTail(openId);
    } else if (openId !== '') {
      // 锚点页停在旧消息上：重连不把它踢回末尾（照样重新订阅，新消息只标「有新消息」）
      await this.watchTail(openId);
    }
    // 搜索页还开着：用当前词重搜第一页（旧游标作废，generation +1 旧应答自然丢弃）
    const search = this.stateValue.search;
    if (search.open && search.query !== '') {
      this.beginSearch(search.query);
    }
    // 重连后重列一次附件（期间可能有新附件）；旧 host 把上一次的列表清掉，不留一个点不开的入口
    const openIdNow = this.stateValue.openId;
    if (this.hasFeature(Feature.SessionAttachments)) {
      if (openIdNow !== '') {
        this.forget(this.loadAttachments(openIdNow));
      }
    } else if (this.stateValue.attachments.sessionId !== '') {
      this.attachmentsSeq += 1;
      const cleared = this.stateValue.copy();
      cleared.attachments = new AttachmentState();
      this.commit(cleared);
    }
    // 产物同理：新 host 重列，旧 host / 失去能力位就清掉入口与列表
    if (this.hasFeature(Feature.SessionArtifacts)) {
      if (openIdNow !== '') {
        this.forget(this.loadArtifacts(openIdNow));
      }
    } else if (this.stateValue.artifacts.sessionId !== '') {
      this.artifactsSeq += 1;
      const cleared = this.stateValue.copy();
      cleared.artifacts = new ArtifactState();
      this.commit(cleared);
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
      s.search.stale = s.search.stale || s.search.open;
      this.commit(s);
      return;
    }
    if (payload.event === 'tail.changed') {
      const s = this.stateValue.copy();
      s.search.stale = s.search.stale || s.search.open;
      const slot = s.chats.get(payload.sessionId);
      if (slot !== undefined && slot.anchored) {
        // 停在一页旧消息上：不自动重拉（否则用户会被瞬间带到末尾），只标「有新消息」
        const marked = slot.copy();
        marked.newBelow = true;
        s.chats.set(payload.sessionId, marked);
      }
      this.commit(s);
      if (payload.sessionId === this.stateValue.openId && !this.isAnchored(payload.sessionId)) {
        this.scheduleTailReload(payload.sessionId);
      }
      return;
    }
    if (payload.event === 'assistant.delta') {
      this.onDelta(payload);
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

  /**
   * 从搜索结果打开一条命中：会话不在当前清单快照里时（清单刚变 / 被 200 条截断）先用搜索结果里
   * 的标题 / 工作区 / 时间造一条临时摘要——否则整页是空白；`tail.load` 仍可能被 host 的准入集合
   * 拒成 `not_found`，那时界面会回到底部并提示。
   */
  openSearchHit(hit: SearchHit, anchor: string): void {
    if (!this.stateValue.sessions.has(hit.sessionId)) {
      const s = this.stateValue.copy();
      const sessions = cloneSessions(s.sessions);
      const summary: SessionSummary = {
        id: hit.sessionId,
        title: hit.title,
        workspaceId: hit.workspaceId,
        workspaceName: hit.workspaceName,
        state: 'idle',
        lastLine: null,
        updatedAt: hit.updatedAt,
        childrenRunning: 0,
        model: '',
        provider: '',
        usage: null
      };
      sessions.set(hit.sessionId, summary);
      s.sessions = sessions;
      s.order = orderOf(sessions);
      this.commit(s);
    }
    this.openSession(hit.sessionId, anchor);
  }

  /**
   * 打开一条会话。`anchor` 非空 = 从搜索结果来的：先拉锚点那页（需要 `tail.anchor` 能力位），
   * 锚点那条停到顶部；找不到就回到底部并提示。没给锚点时清掉上一次的锚点模式（重新从清单进来
   * 就该回到普通行为）。
   */
  openSession(id: string, anchor: string): void {
    const session = this.stateValue.sessions.get(id);
    if (session === undefined) {
      return;
    }
    // 旧电脑不认 `anchor`（会回 bad_request）：没有能力位就当普通打开
    const target = anchor !== '' && this.hasFeature(Feature.TailAnchor) ? anchor : '';
    const unread = session.state === 'done' || session.state === 'failed';
    const s = this.stateValue.copy();
    const previous = s.openId;
    if (previous !== '' && previous !== id) {
      const stale = s.chats.get(previous);
      if (stale !== undefined && stale.open) {
        const closed = stale.copy();
        closed.open = false;
        // 切会话：上一条的流式缓冲区清掉（它已经不在屏上，回来时以最终 tail 为准）
        closed.live = null;
        s.chats.set(previous, closed);
      }
    }
    s.openId = id;
    s.openedState = session.state;
    s.stopFailed = false;
    // 换会话：上一条的附件列表不再属于眼前这条；旧回包靠序号 + sessionId 守卫丢弃
    const attachmentState = new AttachmentState();
    attachmentState.sessionId = id;
    s.attachments = attachmentState;
    this.attachmentsSeq += 1;
    this.imageSeq += 1;
    // 产物同理：换会话就整份换掉，旧回包与还在跑的分片都按序号丢弃
    const artifactState = new ArtifactState();
    artifactState.sessionId = id;
    s.artifacts = artifactState;
    this.artifactsSeq += 1;
    this.artifactReadSeq += 1;
    this.artifactSaveSeq += 1;
    if (unread) {
      // 选中时只清饼、行不动；返回清单后才离组（`viewed` 由界面用）
      const viewed = cloneSet(s.viewed);
      viewed.add(id);
      s.viewed = viewed;
    }
    const current = s.chats.get(id);
    const slot = current === undefined ? new ChatSlot() : current.copy();
    slot.open = true;
    slot.anchorId = target;
    slot.anchored = false;
    slot.anchorMiss = false;
    slot.newBelow = false;
    s.chats.set(id, slot);
    s.chats = pruneChats(s.chats, id);
    this.commit(s);
    if (unread) {
      this.forgetCall(this.call('unread.clear', RequestParams.session(id)));
    }
    this.forget(this.openTail(id, target));
    // 附件只在这台电脑支持时拉（旧 host 不发新方法、也不画入口）
    if (this.hasFeature(Feature.SessionAttachments)) {
      this.forget(this.loadAttachments(id));
    }
    if (this.hasFeature(Feature.SessionArtifacts)) {
      this.forget(this.loadArtifacts(id));
    }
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
    s.attachments = new AttachmentState();
    this.attachmentsSeq += 1;
    this.imageSeq += 1;
    s.artifacts = new ArtifactState();
    this.artifactsSeq += 1;
    this.artifactReadSeq += 1;
    this.artifactSaveSeq += 1;
    const current = s.chats.get(id);
    if (current !== undefined) {
      const slot = current.copy();
      slot.open = false;
      slot.live = null;
      s.chats.set(id, slot);
    }
    s.chats = pruneChats(s.chats, '');
    this.commit(s);
  }

  private async openTail(id: string, anchor: string): Promise<void> {
    await this.loadTail(id, anchor);
    await this.watchTail(id);
  }

  /**
   * 设置页「清理对话缓存」：只丢掉手机内存里缓存的尾部与搜索快照，**不动凭据、已读记录、草稿**。
   * 正开着的会话按 `closeSession` 的口径先退订尾部（电脑不用再往这台推），再整份清空。
   */
  clearChatCache(): void {
    const id = this.stateValue.openId;
    if (this.tailTimer !== -1) {
      clearTimeout(this.tailTimer);
      this.tailTimer = -1;
    }
    if (id !== '' && this.watchedTail === id) {
      this.watchedTail = '';
      this.forgetCall(this.call('tail.unwatch', RequestParams.session(id)));
    }
    if (this.stateValue.chats.size === 0 && id === '' && this.stateValue.openedState === '' &&
      !this.stateValue.search.open && this.stateValue.attachments.sessionId === '' &&
      this.stateValue.artifacts.sessionId === '') {
      return;
    }
    const s = this.stateValue.copy();
    s.chats = new Map<string, ChatSlot>();
    s.openId = '';
    s.openedState = '';
    s.search = new SearchState();
    s.attachments = new AttachmentState();
    s.artifacts = new ArtifactState();
    this.attachmentsSeq += 1;
    this.imageSeq += 1;
    this.artifactsSeq += 1;
    this.artifactReadSeq += 1;
    this.artifactSaveSeq += 1;
    this.commit(s);
  }

  private isAnchored(id: string): boolean {
    const slot = this.stateValue.chats.get(id);
    return slot !== undefined && slot.anchored;
  }

  /**
   * 拉尾部。`anchor` 非空 = 先读锚点那页（读失败不是错：落回最新页并标 `anchorMiss`）。
   * 锚点页一到，再拉一次最新页比最后一条 id：一样就说明这页已经含着最新（不置 anchored），
   * 否则置 anchored——之后 `tail.changed` 只提示，不自动重拉。
   */
  private async loadTail(id: string, anchor: string): Promise<void> {
    // 能力位没了（重连到旧电脑 / 降级）：不发 anchor，按普通打开
    const target = anchor !== '' && this.hasFeature(Feature.TailAnchor) ? anchor : '';
    anchor = target;
    const start = this.slotOf(id);
    start.loading = start.tail === null;
    start.failed = false;
    start.anchorMiss = false;
    this.setSlot(id, start);
    try {
      if (anchor !== '') {
        let anchored: TailLoadResult | null = null;
        try {
          anchored = tailLoadOf(await this.request('tail.load', RequestParams.tailAnchor(id, anchor)));
        } catch (cause) {
          if (cause instanceof RequestError && cause.error.code === 'not_found') {
            // 锚点不在最近可读范围：回到底部，并让界面提示一句
            const missed = this.slotOf(id);
            missed.anchorId = '';
            missed.anchorMiss = true;
            this.setSlot(id, missed);
            anchored = null;
          } else {
            // ArkTS 只允许 throw Error 子类：RequestError 本身就是 Error，原样抛
            if (cause instanceof Error) {
              throw cause;
            }
            throw new Error(describe(cause));
          }
        }
        if (anchored !== null) {
          // 拿最新页只看最后一条 id（判断这页是不是已经到最新）；不用它覆盖锚点页
          let latestId: string = '';
          try {
            const latest = tailLoadOf(await this.request('tail.load', RequestParams.session(id)));
            if (latest !== null && latest.entries.length > 0) {
              latestId = latest.entries[latest.entries.length - 1].id;
            }
          } catch (cause) {
            this.deps.log('[app] 参照页没读到：' + describe(cause));
          }
          const after = this.slotOf(id);
          after.tail = anchored;
          after.anchorId = '';
          // 参照页没读到（限速 / 断线）时按「停在旧消息上」处理：宁可多一颗「回到底部」，
          // 也不要让下一条 tail.changed 把人从命中那条踢回末尾
          after.anchored = anchored.entries.length > 0 &&
            (latestId === '' || anchored.entries[anchored.entries.length - 1].id !== latestId);
          after.loading = false;
          after.failed = false;
          this.setSlot(id, after);
          return;
        }
      }
      const page = tailLoadOf(await this.request('tail.load', RequestParams.session(id)));
      if (page === null) {
        throw new Error('bad tail.load result');
      }
      const after = this.slotOf(id);
      after.tail = mergeLatest(after.tail, page);
      after.anchorId = '';
      after.loading = false;
      after.failed = false;
      // 最终页到了：流式缓冲区作废（同一条回答已经在 entries 里，留着就重了）
      after.live = null;
      this.setSlot(id, after);
    } catch (cause) {
      this.deps.log('[app] 尾部没读到：' + describe(cause));
      const after = this.slotOf(id);
      after.loading = false;
      after.failed = after.tail === null;
      after.anchorId = '';
      this.setSlot(id, after);
    }
  }

  /** 「回到底部」（锚点模式下的出口）：拉最新页，并恢复 `tail.changed` 的自动重拉 */
  async backToBottom(): Promise<void> {
    const id = this.stateValue.openId;
    if (id === '') {
      return;
    }
    const slot = this.slotOf(id);
    slot.anchored = false;
    slot.newBelow = false;
    slot.anchorId = '';
    this.setSlot(id, slot);
    await this.loadTail(id, '');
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
        this.forget(this.loadTail(id, ''));
      }
    }, TAIL_DEBOUNCE_MS);
  }

  /**
   * 流式增量（能力位 `tail.stream`）：只接当前打开着的那条会话。
   * - 换 `messageId` = 换了一条回答：从 `seq === 1` 重新起一条，`seq` 不是 1 的丢（接不上头）；
   * - 同一条回答内 `seq` 必须正好是上一条 +1；跳号 / 倒退整帧丢（宁可少一段，也不拼错）。
   * 攒到上限就不再加，等最终页——这里的内容从不当成事实，最终页一到就清。
   */
  private onDelta(payload: SealedPayload): void {
    if (!this.hasFeature(Feature.TailStream) || payload.sessionId !== this.stateValue.openId) {
      return;
    }
    const current = this.stateValue.chats.get(payload.sessionId);
    if (current === undefined) {
      return;
    }
    const live = current.live;
    let next: LiveAnswer | null = null;
    if (live !== null && live.messageId === payload.messageId) {
      if (payload.seq !== live.seq + 1) {
        return;
      }
      next = live.copy();
      next.seq = payload.seq;
      if (next.text.length < LIVE_TEXT_MAX) {
        next.text = trimToChars(next.text + payload.delta, LIVE_TEXT_MAX);
      }
    } else if (payload.seq === 1) {
      next = new LiveAnswer();
      next.messageId = payload.messageId;
      next.seq = 1;
      next.text = trimToChars(payload.delta, LIVE_TEXT_MAX);
    } else {
      // 半路加入（打开时回答已经在写）：拿不到前缀，不拼一段没头的字，等最终页
      return;
    }
    const s = this.stateValue.copy();
    const slot = current.copy();
    slot.live = next;
    s.chats.set(payload.sessionId, slot);
    this.commit(s);
  }

  /** 清掉所有槽里的流式缓冲区（断线 / 退出对话时用；不改尾部与阅读位置） */
  private clearLive(): void {
    let changed = false;
    const s = this.stateValue.copy();
    s.chats.forEach((slot: ChatSlot, id: string): void => {
      if (slot.live !== null) {
        const next = slot.copy();
        next.live = null;
        s.chats.set(id, next);
        changed = true;
      }
    });
    if (changed) {
      this.commit(s);
    }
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

  private replyOf(requestId: string): PendingReply | null {
    const replies = this.stateValue.replies;
    for (let i = 0; i < replies.length; i += 1) {
      if (replies[i].requestId === requestId) {
        return replies[i];
      }
    }
    return null;
  }

  /** 只改一条排队条的状态（不动别的） */
  private setReplyStatus(requestId: string, status: string): void {
    const s = this.stateValue.copy();
    const replies: PendingReply[] = [];
    for (let i = 0; i < s.replies.length; i += 1) {
      const item = s.replies[i];
      if (item.requestId === requestId) {
        const next = item.copy();
        next.status = status;
        replies.push(next);
      } else {
        replies.push(item);
      }
    }
    s.replies = replies;
    this.commit(s);
  }

  /**
   * 撤回一条还在排队的回复（`reply.cancel`）：
   * - 只有 `queued` 能撤（`sending` 时电脑可能还没排上，点了可能白点）；
   * - 条子先变 `cancelling`（转圈、禁用重复点击）；
   * - `{cancelled:true|false}` 都按「已离队」处理成 `cancelled`（条子留着，等用户放回输入框 / 知道了）；
   * - `conflict`：话已经在 agent 手里，终态失败（不可重试）；
   * - 断线 / 电脑在退出（`unavailable`）：条子留在队列里，返回 `offline`，重连后可再点；
   *   限速（`busy`）同样留着，返回 `busy`。
   * 返回 `CancelOutcome` 的码（界面只拿它挑 `Copy` 里的提示，不在这里拼句子）。
   */
  async cancelQueued(requestId: string): Promise<string> {
    const item = this.replyOf(requestId);
    if (item === null || item.status !== 'queued') {
      return CancelOutcome.NotQueued;
    }
    if (!this.hasFeature(Feature.ReplyCancel)) {
      return CancelOutcome.Failed;
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      return CancelOutcome.Offline;
    }
    this.setReplyStatus(requestId, 'cancelling');
    try {
      const result = replyCancelOf(await this.request('reply.cancel', RequestParams.cancel(item.sessionId, requestId)));
      if (result === null) {
        throw new Error('bad reply.cancel result');
      }
      this.replyEvent(ReplyEvent.cancelled(requestId));
      return CancelOutcome.Done;
    } catch (cause) {
      const error: MobileError = cause instanceof RequestError
        ? cause.error
        : { code: 'internal', message: describe(cause) };
      if (error.code === 'conflict') {
        this.replyEvent(ReplyEvent.conflict(requestId, error));
        return CancelOutcome.Done;
      }
      // 没撤到：条子留在队列里，不把一个「本来就在排队」的句子画成失败
      if (this.replyOf(requestId) !== null) {
        this.setReplyStatus(requestId, 'queued');
      }
      if (error.code === 'unavailable' || this.stateValue.link.kind !== LinkKind.Open) {
        return CancelOutcome.Offline;
      }
      if (error.code === 'busy') {
        return CancelOutcome.Busy;
      }
      this.deps.log('[app] 撤回没成：' + describe(cause));
      return CancelOutcome.Failed;
    }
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
      if (item.sessionId === sessionId && item.status !== 'sent' && item.status !== 'failed' && item.status !== 'cancelled') {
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

  // ———————————————————— 全文搜索 ————————————————————

  /**
   * 搜索页的输入变化 / 重入 / 重连后重搜：
   * - 输完 350ms 才真发（同一时刻只有一个请求；旧应答按 `generation` 丢弃）；
   * - 换词清空旧命中与游标；同一个词再调（点刷新 / 重连）保留命中只重拉第一页；
   * - 不足 2 个码点不发（`idle`，界面提示「至少 2 个字」）；
   * - 旧电脑（无 `sessions.search`）直接标 `failed/oldHost`（入口本来就不该出现）。
   */
  beginSearch(query: string): void {
    const text = trimToChars(query.trim(), SEARCH_QUERY_MAX);
    const s = this.stateValue.copy();
    const changing = text !== s.search.query;
    s.search.open = true;
    s.search.query = text;
    s.search.generation = s.search.generation + 1;
    s.search.error = '';
    if (changing) {
      s.search.hits = [];
      s.search.cursor = null;
      s.search.truncated = false;
      s.search.partialSessions = 0;
      s.search.stale = false;
    }
    s.search.state = countChars(text) >= SEARCH_MIN_CHARS ? 'loading' : 'idle';
    const generation = s.search.generation;
    this.commit(s);
    if (this.searchTimer !== -1) {
      clearTimeout(this.searchTimer);
      this.searchTimer = -1;
    }
    if (s.search.state !== 'loading') {
      return;
    }
    if (!this.hasFeature(Feature.SessionsSearch)) {
      const failed = this.stateValue.copy();
      failed.search.state = 'failed';
      failed.search.error = 'oldHost';
      this.commit(failed);
      return;
    }
    this.searchTimer = setTimeout(() => {
      this.searchTimer = -1;
      this.forget(this.runSearch(text, '', generation, 0));
    }, SEARCH_DEBOUNCE_MS);
  }

  /** 结果可能陈旧（清单 / 尾部变了）：只标，不自动重搜 */
  refreshSearch(): void {
    const st = this.stateValue.search;
    if (!st.open || st.query === '') {
      return;
    }
    this.beginSearch(st.query);
  }

  /** 载入更多：拿游标再要一页；没有游标 / 正在读 / 断线都不发 */
  async searchMore(): Promise<void> {
    const st = this.stateValue.search;
    if (!st.open || st.cursor === null || st.state === 'loading' || st.state === 'more') {
      return;
    }
    if (!this.hasFeature(Feature.SessionsSearch)) {
      return;
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      const offline = this.stateValue.copy();
      offline.search.state = 'failed';
      offline.search.error = 'offline';
      this.commit(offline);
      return;
    }
    const s = this.stateValue.copy();
    s.search.state = 'more';
    s.search.error = '';
    this.commit(s);
    await this.runSearch(st.query, st.cursor, st.generation, 0);
  }

  /** 关掉搜索页：丢掉未回来的应答（generation +1），清掉全部结果与查询词 */
  closeSearch(): void {
    if (this.searchTimer !== -1) {
      clearTimeout(this.searchTimer);
      this.searchTimer = -1;
    }
    const s = this.stateValue.copy();
    const generation = s.search.generation + 1;
    s.search = new SearchState();
    s.search.generation = generation;
    this.commit(s);
  }

  /**
   * 跑一页搜索。`cursor === ''` 是第一页（替换命中），否则接在后面。
   * `busy` 退避 2 秒重试一次；游标失效（`bad_request`）从第一页重搜一次；其余按失败显示。
   */
  private async runSearch(query: string, cursor: string, generation: number, retry: number): Promise<void> {
    if (this.stateValue.search.generation !== generation) {
      return;
    }
    try {
      const result = sessionsSearchOf(
        await this.request('sessions.search', RequestParams.search(query, cursor, SEARCH_PAGE_LIMIT)));
      if (result === null) {
        throw new Error('bad sessions.search result');
      }
      const s = this.stateValue.copy();
      if (s.search.generation !== generation) {
        return; // 换词 / 关页之后的迟到应答：丢掉
      }
      s.search.hits = cursor === '' ? result.hits : s.search.hits.concat(result.hits);
      s.search.cursor = result.cursor;
      s.search.truncated = s.search.truncated || result.truncated;
      s.search.partialSessions = Math.max(s.search.partialSessions, result.partialSessions);
      s.search.state = 'ready';
      s.search.error = '';
      s.search.stale = false;
      this.commit(s);
    } catch (cause) {
      const error: MobileError = cause instanceof RequestError
        ? cause.error
        : { code: 'internal', message: describe(cause) };
      if (this.stateValue.search.generation !== generation) {
        return;
      }
      if (error.code === 'busy' && retry === 0) {
        setTimeout((): void => {
          this.forget(this.runSearch(query, cursor, generation, 1));
        }, SEARCH_BUSY_RETRY_MS);
        return;
      }
      if (error.code === 'bad_request' && cursor !== '' && retry === 0) {
        // 游标过期（电脑重启 / 换了查询哈希）：从第一页重搜一次
        this.forget(this.runSearch(query, '', generation, 1));
        return;
      }
      this.deps.log('[app] 搜索没成：' + describe(cause));
      const s = this.stateValue.copy();
      s.search.state = 'failed';
      s.search.error = error.code === 'unavailable'
        ? 'offline'
        : (error.code === 'busy' ? 'busy' : 'failed');
      this.commit(s);
    }
  }

  // ———————————————————— 会话附件（只读） ————————————————————

  /** 重列当前打开那条的附件（面板里的「重试」/ 打开面板时）；断线 / 旧 host 不发 */
  refreshAttachments(): void {
    const id = this.stateValue.openId;
    if (id === '' || !this.hasFeature(Feature.SessionAttachments)) {
      return;
    }
    this.forget(this.loadAttachments(id));
  }

  /**
   * 拉一次 `attachments.list`（能力位 `session.attachments`）。
   * - 只给当前打开的那条拉：换了会话就不再发；回包靠序号 + `sessionId` 守卫丢弃；
   * - 断线不白发请求，直接标 `offline`；
   * - 失败时保留上一次的列表（`items` 不动），只多一个可重试的原因。
   */
  async loadAttachments(sessionId: string): Promise<void> {
    if (!this.hasFeature(Feature.SessionAttachments)) {
      return;
    }
    if (this.stateValue.openId !== sessionId) {
      return;
    }
    this.attachmentsSeq += 1;
    const seq = this.attachmentsSeq;
    const loading = this.stateValue.copy();
    const state = loading.attachments.copy();
    state.sessionId = sessionId;
    state.loading = true;
    state.problem = '';
    loading.attachments = state;
    this.commit(loading);
    if (this.stateValue.link.kind !== LinkKind.Open) {
      this.failAttachments(seq, sessionId, 'offline');
      return;
    }
    try {
      const result = attachmentsListOf(
        await this.request('attachments.list', RequestParams.attachmentsList(sessionId)));
      if (result === null) {
        throw new Error('bad attachments.list result');
      }
      this.applyAttachments(seq, sessionId, result);
    } catch (cause) {
      this.deps.log('[app] 附件列表没读到：' + describe(cause));
      const error: MobileError = cause instanceof RequestError
        ? cause.error
        : { code: 'internal', message: describe(cause) };
      let problem = 'failed';
      if (error.code === 'busy') {
        problem = 'busy';
      } else if (error.code === 'unavailable' || this.stateValue.link.kind !== LinkKind.Open) {
        problem = 'offline';
      }
      this.failAttachments(seq, sessionId, problem);
    }
  }

  private applyAttachments(seq: number, sessionId: string, result: AttachmentsListResult): void {
    if (seq !== this.attachmentsSeq || this.stateValue.openId !== sessionId) {
      return;
    }
    const s = this.stateValue.copy();
    const state = s.attachments.copy();
    state.sessionId = sessionId;
    state.items = result.attachments;
    state.truncated = result.truncated;
    state.loading = false;
    state.problem = '';
    s.attachments = state;
    this.commit(s);
  }

  private failAttachments(seq: number, sessionId: string, problem: string): void {
    if (seq !== this.attachmentsSeq || this.stateValue.openId !== sessionId) {
      return;
    }
    const s = this.stateValue.copy();
    const state = s.attachments.copy();
    state.sessionId = sessionId;
    state.loading = false;
    state.problem = problem;
    s.attachments = state;
    this.commit(s);
  }

  /** 关闭查看器 / 换会话时叫停在跑的拼图（已经发出的那一片请求不再管） */
  cancelAttachmentLoad(): void {
    this.imageSeq += 1;
  }

  /**
   * 按 64 KiB 分片读完一张图（只给当前查看器，不缓存）。
   * - 顺序请求，一片接一片，不并发打满 host 的 5 次/秒限速；
   * - `busy` 等 250 ms 再试，一片最多重试 3 次；
   * - 回 `null` = 被取消（换会话 / 关查看器），其余失败回 `AttachmentImage.problem`；
   * - `offset` 对不上 / `eof` 时没拼齐 / 超过 10 MB / 不是图片：都按失败处理，不伪造一张图。
   */
  async loadAttachmentImage(sessionId: string, name: string,
    onProgress: ((done: number, total: number) => void) | null = null): Promise<AttachmentImage | null> {
    if (!this.hasFeature(Feature.SessionAttachments)) {
      return AttachmentImage.failed('oldHost');
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      return AttachmentImage.failed('offline');
    }
    if (this.stateValue.openId !== sessionId) {
      return null;
    }
    const token = this.imageSeq + 1;
    this.imageSeq = token;
    const parts: Uint8Array[] = [];
    let offset = 0;
    let size = -1;
    let mime = '';
    for (let n = 0; n < ATTACHMENT_MAX_CHUNKS; n += 1) {
      if (token !== this.imageSeq || this.stateValue.openId !== sessionId) {
        return null;
      }
      let chunk: AttachmentChunkResult | null = null;
      let retry = 0;
      while (true) {
        try {
          chunk = attachmentChunkOf(await this.request('attachments.chunk',
            RequestParams.attachmentChunk(sessionId, name, offset, ATTACHMENT_CHUNK_BYTES)));
          break;
        } catch (cause) {
          if (token !== this.imageSeq || this.stateValue.openId !== sessionId) {
            return null;
          }
          const error: MobileError = cause instanceof RequestError
            ? cause.error
            : { code: 'internal', message: describe(cause) };
          if (error.code === 'busy' && retry < ATTACHMENT_BUSY_RETRIES) {
            retry += 1;
            await sleep(ATTACHMENT_BUSY_RETRY_MS);
            continue;
          }
          return AttachmentImage.failed(this.chunkProblemOf(error));
        }
      }
      if (chunk === null) {
        return AttachmentImage.failed('failed');
      }
      // host 会把 offset 夹到文件末尾；对不上说明我们在拼的位置已经错了，宁可失败也不拼错
      if (chunk.offset !== offset || chunk.name !== name) {
        return AttachmentImage.failed('failed');
      }
      if (mime === '') {
        mime = chunk.mime;
      } else if (chunk.mime !== mime) {
        return AttachmentImage.failed('failed');
      }
      if (size < 0) {
        size = chunk.size;
      } else if (chunk.size !== size) {
        return AttachmentImage.failed('failed');
      }
      if (size > ATTACHMENT_IMAGE_MAX) {
        return AttachmentImage.failed('tooLarge');
      }
      if (!mime.startsWith('image/')) {
        return AttachmentImage.failed('unavailable');
      }
      const bytes = decodeBase64(chunk.bytes);
      if (bytes === null) {
        return AttachmentImage.failed('failed');
      }
      parts.push(bytes);
      offset += bytes.length;
      if (offset > ATTACHMENT_IMAGE_MAX) {
        return AttachmentImage.failed('tooLarge');
      }
      if (onProgress !== null) {
        const totalChunks = Math.max(1, Math.ceil(size / ATTACHMENT_CHUNK_BYTES));
        onProgress(Math.min(totalChunks, Math.ceil(offset / ATTACHMENT_CHUNK_BYTES)), totalChunks);
      }
      if (chunk.eof) {
        if (offset !== size) {
          return AttachmentImage.failed('failed');
        }
        if (offset === 0) {
          return AttachmentImage.failed('unavailable');
        }
        return AttachmentImage.ready(mime, concatBytes(parts));
      }
      if (bytes.length === 0) {
        // 没到 eof 却给空片：再要也是同一片，不空转
        return AttachmentImage.failed('failed');
      }
    }
    return AttachmentImage.failed('failed');
  }

  /** 分片失败码 → 界面用的原因词 */
  private chunkProblemOf(error: MobileError): string {
    if (error.code === 'unavailable') {
      return this.stateValue.link.kind === LinkKind.Open ? 'unavailable' : 'offline';
    }
    if (error.code === 'too_large') {
      return 'tooLarge';
    }
    if (error.code === 'busy') {
      return 'busy';
    }
    if (error.code === 'not_found') {
      return 'notFound';
    }
    return 'failed';
  }

  // ———————————————————— 会话产物（只读） ————————————————————

  /** 重列当前打开那条的产物（面板里的「重试」/ 打开面板时）；断线 / 旧 host 不发 */
  refreshArtifacts(): void {
    const id = this.stateValue.openId;
    if (id === '' || !this.hasFeature(Feature.SessionArtifacts)) {
      return;
    }
    this.forget(this.loadArtifacts(id));
  }

  /**
   * 拉一次 `artifacts.list`（能力位 `session.artifacts`）。语义与 `loadAttachments` 同一套：
   * 只给当前打开的那条拉，回包靠序号 + `sessionId` 守卫丢弃；断线不白发请求；
   * 失败时保留上一次的列表，只多一个可重试的原因。
   */
  async loadArtifacts(sessionId: string): Promise<void> {
    if (!this.hasFeature(Feature.SessionArtifacts)) {
      return;
    }
    if (this.stateValue.openId !== sessionId) {
      return;
    }
    this.artifactsSeq += 1;
    const seq = this.artifactsSeq;
    const loading = this.stateValue.copy();
    const state = loading.artifacts.copy();
    state.sessionId = sessionId;
    state.loading = true;
    state.problem = '';
    loading.artifacts = state;
    this.commit(loading);
    if (this.stateValue.link.kind !== LinkKind.Open) {
      this.failArtifacts(seq, sessionId, 'offline');
      return;
    }
    try {
      const result = artifactsListOf(
        await this.request('artifacts.list', RequestParams.artifactsList(sessionId)));
      if (result === null) {
        throw new Error('bad artifacts.list result');
      }
      this.applyArtifacts(seq, sessionId, result);
    } catch (cause) {
      this.deps.log('[app] 产物列表没读到：' + describe(cause));
      const error: MobileError = cause instanceof RequestError
        ? cause.error
        : { code: 'internal', message: describe(cause) };
      let problem = 'failed';
      if (error.code === 'busy') {
        problem = 'busy';
      } else if (error.code === 'unavailable' || this.stateValue.link.kind !== LinkKind.Open) {
        problem = 'offline';
      }
      this.failArtifacts(seq, sessionId, problem);
    }
  }

  private applyArtifacts(seq: number, sessionId: string, result: ArtifactListResult): void {
    if (seq !== this.artifactsSeq || this.stateValue.openId !== sessionId) {
      return;
    }
    const s = this.stateValue.copy();
    const state = s.artifacts.copy();
    state.sessionId = sessionId;
    state.items = result.artifacts;
    state.truncated = result.truncated;
    state.loading = false;
    state.problem = '';
    s.artifacts = state;
    this.commit(s);
  }

  private failArtifacts(seq: number, sessionId: string, problem: string): void {
    if (seq !== this.artifactsSeq || this.stateValue.openId !== sessionId) {
      return;
    }
    const s = this.stateValue.copy();
    const state = s.artifacts.copy();
    state.sessionId = sessionId;
    state.loading = false;
    state.problem = problem;
    s.artifacts = state;
    this.commit(s);
  }

  /** 关闭预览 / 换会话时叫停正在读的预览（已经发出的那一片请求不再管） */
  cancelArtifactLoad(): void {
    this.artifactReadSeq += 1;
  }

  /** 关闭面板 / 换会话时叫停正在写盘的保存 */
  cancelArtifactSave(): void {
    this.artifactSaveSeq += 1;
  }

  /**
   * 按 64 KiB 分片读一个产物（只给当次预览，不缓存）。
   * - 顺序请求，一片接一片，不并发打满 host 的 5 次/秒限速；
   * - `busy` 等 250 ms 再试，一片最多重试 3 次；
   * - 回 `null` = 被取消（关预览 / 换会话），其余失败回 `ArtifactBlob.problem`；
   * - `maxBytes` 由调用方给（文本 2 MB / 图片 10 MB）；实际大小超了回 `tooLarge`，
   *   不拼接、不伪造。`offset` / `mime` / `size` 对不上也按失败处理。
   */
  async readArtifact(sessionId: string, name: string, maxBytes: number,
    onProgress: ((done: number, total: number) => void) | null = null): Promise<ArtifactBlob | null> {
    if (!this.hasFeature(Feature.SessionArtifacts)) {
      return ArtifactBlob.failed('oldHost');
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      return ArtifactBlob.failed('offline');
    }
    if (this.stateValue.openId !== sessionId) {
      return null;
    }
    const token = this.artifactReadSeq + 1;
    this.artifactReadSeq = token;
    const parts: Uint8Array[] = [];
    let offset = 0;
    let size = -1;
    let mime = '';
    for (let n = 0; n < ARTIFACT_MAX_CHUNKS; n += 1) {
      if (token !== this.artifactReadSeq || this.stateValue.openId !== sessionId) {
        return null;
      }
      const outcome = await this.artifactChunkAt(sessionId, name, offset);
      if (token !== this.artifactReadSeq || this.stateValue.openId !== sessionId) {
        return null;
      }
      if (outcome.problem !== '') {
        return ArtifactBlob.failed(outcome.problem);
      }
      const chunk = outcome.chunk;
      if (chunk === null) {
        return ArtifactBlob.failed('failed');
      }
      // host 会把 offset 夹到文件末尾；对不上说明我们在拼的位置已经错了，宁可失败也不拼错
      if (chunk.offset !== offset || chunk.name !== name) {
        return ArtifactBlob.failed('failed');
      }
      if (mime === '') {
        mime = chunk.mime;
      } else if (chunk.mime !== mime) {
        return ArtifactBlob.failed('failed');
      }
      if (size < 0) {
        size = chunk.size;
      } else if (chunk.size !== size) {
        return ArtifactBlob.failed('failed');
      }
      if (size > maxBytes) {
        return ArtifactBlob.failed('tooLarge');
      }
      const bytes = decodeBase64(chunk.bytes);
      if (bytes === null) {
        return ArtifactBlob.failed('failed');
      }
      parts.push(bytes);
      offset += bytes.length;
      if (offset > maxBytes) {
        return ArtifactBlob.failed('tooLarge');
      }
      if (onProgress !== null) {
        const totalChunks = Math.max(1, Math.ceil(size / ARTIFACT_CHUNK_BYTES));
        onProgress(Math.min(totalChunks, Math.ceil(offset / ARTIFACT_CHUNK_BYTES)), totalChunks);
      }
      if (chunk.eof) {
        if (offset !== size) {
          return ArtifactBlob.failed('failed');
        }
        const all = concatBytes(parts);
        const text = fromUtf8(all);
        return ArtifactBlob.ready(mime, size, all, text === null ? '' : text);
      }
      if (bytes.length === 0) {
        // 没到 eof 却给空片：再要也是同一片，不空转
        return ArtifactBlob.failed('failed');
      }
    }
    return ArtifactBlob.failed('failed');
  }

  /**
   * 把产物一片一片交给 `write` 写出去（保存到手机），全程只保留当前这一片：
   * **不把 50 MB 一次读进内存**。回 `''` = 写完；`cancelled` = 被取消；其余是原因词
   * （`offline | busy | tooLarge | notFound | unavailable | writeFailed | failed | oldHost`）。
   */
  async downloadArtifact(sessionId: string, name: string, expectedSize: number,
    write: ArtifactWriter, onProgress: ((done: number, total: number) => void) | null = null): Promise<string> {
    if (!this.hasFeature(Feature.SessionArtifacts)) {
      return 'oldHost';
    }
    if (this.stateValue.link.kind !== LinkKind.Open) {
      return 'offline';
    }
    if (this.stateValue.openId !== sessionId) {
      return 'cancelled';
    }
    if (expectedSize > ARTIFACT_FILE_MAX) {
      return 'tooLarge';
    }
    const token = this.artifactSaveSeq + 1;
    this.artifactSaveSeq = token;
    let offset = 0;
    let size = -1;
    let mime = '';
    for (let n = 0; n < ARTIFACT_MAX_CHUNKS; n += 1) {
      if (token !== this.artifactSaveSeq || this.stateValue.openId !== sessionId) {
        return 'cancelled';
      }
      const outcome = await this.artifactChunkAt(sessionId, name, offset);
      if (token !== this.artifactSaveSeq || this.stateValue.openId !== sessionId) {
        return 'cancelled';
      }
      if (outcome.problem !== '') {
        return outcome.problem;
      }
      const chunk = outcome.chunk;
      if (chunk === null) {
        return 'failed';
      }
      if (chunk.offset !== offset || chunk.name !== name) {
        return 'failed';
      }
      if (mime === '') {
        mime = chunk.mime;
      } else if (chunk.mime !== mime) {
        return 'failed';
      }
      if (size < 0) {
        size = chunk.size;
        if (size > ARTIFACT_FILE_MAX) {
          return 'tooLarge';
        }
      } else if (chunk.size !== size) {
        return 'failed';
      }
      const bytes = decodeBase64(chunk.bytes);
      if (bytes === null) {
        return 'failed';
      }
      if (bytes.length > 0 && !write(bytes)) {
        return 'writeFailed';
      }
      offset += bytes.length;
      if (onProgress !== null) {
        const totalChunks = Math.max(1, Math.ceil(size / ARTIFACT_CHUNK_BYTES));
        onProgress(Math.min(totalChunks, Math.ceil(offset / ARTIFACT_CHUNK_BYTES)), totalChunks);
      }
      if (chunk.eof) {
        if (offset !== size) {
          return 'failed';
        }
        return '';
      }
      if (bytes.length === 0) {
        return 'failed';
      }
    }
    return 'failed';
  }

  /** 取一片产物；`busy` 等 250 ms 再试（最多 3 次），其余失败直接回原因词 */
  private async artifactChunkAt(sessionId: string, name: string,
    offset: number): Promise<ArtifactChunkOutcome> {
    let retry = 0;
    while (true) {
      try {
        const chunk = artifactChunkOf(await this.request('artifacts.chunk',
          RequestParams.artifactChunk(sessionId, name, offset, ARTIFACT_CHUNK_BYTES)));
        if (chunk === null) {
          return new ArtifactChunkOutcome(null, 'failed');
        }
        return new ArtifactChunkOutcome(chunk, '');
      } catch (cause) {
        const error: MobileError = cause instanceof RequestError
          ? cause.error
          : { code: 'internal', message: describe(cause) };
        if (error.code === 'busy' && retry < ARTIFACT_BUSY_RETRIES) {
          retry += 1;
          await sleep(ARTIFACT_BUSY_RETRY_MS);
          continue;
        }
        return new ArtifactChunkOutcome(null, this.chunkProblemOf(error));
      }
    }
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
