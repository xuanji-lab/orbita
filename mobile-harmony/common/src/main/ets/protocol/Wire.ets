/**
 * 手机端的**入站校验**（电脑 → 手机）：照安卓端 `mobile/src/protocol/wire.ts` 与电脑侧
 * `src/shared/mobile-wire.ts` 的口径。
 *
 * 规矩：
 * - 帧按**线上字节**卡上限：契约的 `MOBILE_OUTBOUND_WIRE_MAX_BYTES` = 384 KB（电脑出站明文上限
 *   256 KB，加 16 字节 tag、base64 膨胀 4/3、再加帧外壳，向上留余量）。不能从 256 KB 明文自己
 *   折算——折算出来的数比契约小，会把落在余量里的合法大帧误拒。
 * - 缺字段、类型不对：这一帧不认（调用方断开或丢弃）。**多出来的字段不拒**——电脑比手机新时
 *   加字段是加法，手机照旧能用；形状变了电脑会抬协议版本，那时握手就对不上。
 * - 清单里单条会话坏了只丢那一条，不让一条坏数据挡住整张清单。
 *
 * ArkTS 写法：JSON 一律先 `JSON.parse` 再按显式字段表逐项 `typeof` 判，不认索引签名、不用 any。
 * 每帧校验完**另建新对象**，对端发来的原对象不往下传。
 */
import { KdfParams } from './Crypto';
import { countChars, fromBase64, hasControlChars, hasUnpairedSurrogates, utf8 } from './Bytes';

// ————————————————————————————————————————————————————————————————
// 常量（`src/shared/mobile.ts` 里手机这一半的快照）
// ————————————————————————————————————————————————————————————————

/** 协议版本。两边对不上就握手失败——形状变了抬这个数，不在线上兼容旧形状 */
export const PROTOCOL_VERSION: number = 1;

/** 手机 → 电脑单帧上限（电脑入站按线上字节卡这个数） */
export const FRAME_MAX_BYTES: number = 64 * 1024;
/** 电脑 → 手机出站线上（base64 后）上限：手机入站按这个数卡 */
export const OUTBOUND_WIRE_MAX_BYTES: number = 384 * 1024;

/** 配对时手机自报的名字上限（与契约一致） */
export const LIMIT_DEVICE_NAME: number = 80;

/** 提议 id：16 字节随机写成 32 个小写十六进制字符 */
const OFFER_ID_SHAPE: RegExp = /^[0-9a-f]{32}$/;
/** 设备 id：同上 */
const DEVICE_ID_SHAPE: RegExp = /^[0-9a-f]{32}$/;
/** 上传暂存 id：UUID 去掉连字符后的 32 个小写十六进制（契约 `MOBILE_UPLOAD.idPattern`） */
const UPLOAD_ID_SHAPE: RegExp = /^[0-9a-f]{32}$/;

/**
 * 手机能调的方法——只有这些（`reply.cancel` / `sessions.search` / `workspaces.list` /
 * `sessions.start` 要能力位放行才发）
 */
export const MOBILE_METHODS: string[] = [
  'sessions.list',
  'sessions.watch',
  'sessions.unwatch',
  'sessions.search',
  'workspaces.list',
  'sessions.start',
  'uploads.create',
  'uploads.chunk',
  'attachments.list',
  'attachments.chunk',
  'artifacts.list',
  'artifacts.chunk',
  'tail.load',
  'tail.watch',
  'tail.unwatch',
  'reply',
  'reply.cancel',
  'stop',
  'unread.clear',
  'ping'
];

/**
 * 错误码（不认识的按 internal 处理：电脑比手机新时可能多出一种）。
 * `conflict`：目标已经被别的动作占住、不能再改（撤回一条已经交给 agent 的回复）。
 */
const ERROR_CODES: string[] = [
  'bad_request',
  'unauthorized',
  'not_found',
  'busy',
  'too_large',
  'unavailable',
  'conflict',
  'internal'
];

export interface MobileError {
  code: string;
  message: string;
}

/**
 * 电脑自报的身份与能力。`features` 是**加法**：旧电脑不带这个字段，新手机按空数组处理
 * （入口隐藏、不发送新方法）；新电脑多给几个不认识的名字也不拒。
 * `pair.prove` 与 `hello` 两处都有，每次重连以 `hello` 为准。
 */
export interface HostInfo {
  name: string;
  protocol: number;
  features: string[];
}

/** 能力位名（与电脑侧 `MOBILE_FEATURES` 一致） */
export class Feature {
  /** 撤回一条还没开始的排队回复 */
  static readonly ReplyCancel: string = 'reply.cancel';
  /** 全部消息里的搜索 */
  static readonly SessionsSearch: string = 'sessions.search';
  /** 从搜索结果定位到那条消息 */
  static readonly TailAnchor: string = 'tail.anchor';
  /** `SessionSummary.model` / `provider`：这条会话用的型号 */
  static readonly SummaryModel: string = 'summary.model';
  /** `SessionSummary.usage`：用量快照 */
  static readonly SummaryUsage: string = 'summary.usage';
  /** `TailEntry.plan`：过程条目上的计划清单 */
  static readonly TailPlan: string = 'tail.plan';
  /** `assistant.delta` 通知：正在流式输出的回答增量 */
  static readonly TailStream: string = 'tail.stream';
  /** `TailEntry.tools`：过程条目里每个工具的短摘要 */
  static readonly ProcessTools: string = 'process.tools';
  /** `workspaces.list`：新建任务时能选的工作区清单 */
  static readonly WorkspacesList: string = 'workspaces.list';
  /** `sessions.start`：新建一条根会话并开第一轮 */
  static readonly SessionsStart: string = 'sessions.start';
  /** `attachments.list` / `attachments.chunk`：只读列出会话附件并分片读图片 */
  static readonly SessionAttachments: string = 'session.attachments';
  /** `uploads.create` / `uploads.chunk` + `sessions.start` 的 `uploadIds`：新会话首轮带图片 / 文件 */
  static readonly AttachmentsUpload: string = 'attachments.upload';
  /** `artifacts.list` / `artifacts.chunk`：列出会话工作台的产物并分片下载 */
  static readonly SessionArtifacts: string = 'session.artifacts';
}

export type MobileSessionState = 'waiting' | 'running' | 'done' | 'failed' | 'idle';

/**
 * 一条会话的用量快照（能力位 `summary.usage`）。**缺数据就不给**：整个 `usage` 缺席，
 * 而不是填 0——0 在这里会被读成「真的没花」。`contextPercent` / `contextTokens` 为 null
 * 表示不知道（压缩后到下一次模型响应之前是 null），界面不编。
 */
export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** 累计花费（美元）。provider 没有价目表时是 0——0 不是免费，是不知道 */
  cost: number;
  contextTokens: number | null;
  /** 上下文窗口；0 = 不知道（别拿它算百分比） */
  contextWindow: number;
  contextPercent: number | null;
}

/** 过程条目里一个工具的只读摘要（绝不下发原始 input / result） */
export interface TailToolSummary {
  name: string;
  /** done / failed / running */
  status: string;
  /** 首行短摘要；host 没给安全摘要时是 '' */
  summary: string;
}

/** 计划清单里的一项 */
export interface TailPlanItem {
  text: string;
  /** done / in_progress / waiting / pending（不认识的按 pending 显示） */
  status: string;
  /** 这一项自己等的短语；'' = 没有 */
  waitingFor: string;
}

/** 过程条目上挂着的一张计划（只读） */
export interface TailPlan {
  items: TailPlanItem[];
  /** 有哪一步卡在「等」上时，它就是那一步等的短语；'' = 没有 */
  waitingFor: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  /** null = 不属于任何工作区 */
  workspaceId: string | null;
  workspaceName: string | null;
  state: MobileSessionState;
  lastLine: string | null;
  updatedAt: number;
  childrenRunning: number;
  /** 型号 id（能力位 `summary.model`）；'' = 没有 / 旧 host 不带 */
  model: string;
  /** 服务商 id；与 model 同进同出，'' = 没有 */
  provider: string;
  /** 用量快照（能力位 `summary.usage`）；null = 没有账本 / 旧 host 不带 */
  usage: SessionUsage | null;
}

export interface TailEntry {
  id: string;
  at: number;
  kind: string;
  text: string | null;
  images: number;
  steps: number;
  failed: number;
  /** process：这一串里跑过的工具（能力位 `process.tools`）；空数组 = 没有 */
  tools: TailToolSummary[];
  /** process：最近一次 `update_plan` 的清单（能力位 `tail.plan`）；null = 没有 */
  plan: TailPlan | null;
}

export interface HelloBody {
  pn: string;
  /** null = 不带名字 */
  name: string | null;
}

export interface PairStartResult {
  offerId: string;
  expiresAt: number;
  kdf: KdfParams;
  salt: string;
  iv: string;
  box: string;
  hostBoxPublic: string;
}

export interface PairProveResult {
  deviceId: string;
  hostProof: string;
  host: HostInfo;
}

export interface SessionsListResult {
  sessions: SessionSummary[];
  truncated: boolean;
}

export interface TailLoadResult {
  entries: TailEntry[];
  hasMore: boolean;
  rev: number;
}

export interface ReplyQueuedResult {
  queued: boolean;
  position: number;
}

export interface PingResult {
  now: number;
}

/** `reply.cancel` 的结果：`false` 不是错误，代表「现在队列里没有它了」 */
export interface ReplyCancelResult {
  cancelled: boolean;
}

/** 一个可选的工作区（`workspaces.list` 的条目）：只有 id 与显示名，没有路径 */
export interface WorkspaceOption {
  id: string;
  name: string;
}

/** `workspaces.list` 的结果 */
export interface WorkspacesListResult {
  workspaces: WorkspaceOption[];
}

/** `sessions.start` 的结果：新会话的 id（首句已经在开轮时发出去了） */
export interface StartTaskResult {
  sessionId: string;
}

/** `uploads.create` 的结果：一块暂存（能力位 `attachments.upload`） */
export interface UploadCreated {
  /** 32 个小写十六进制字符 */
  uploadId: string;
}

/** `uploads.chunk` 的结果：到这一片为止电脑已经收下的总字节数 */
export interface UploadChunkResult {
  received: number;
}

/**
 * 一条会话附件（`attachments.list` 的条目，能力位 `session.attachments`）。
 * `name` 是附件目录内的相对路径（统一 `/`，外部文件的副本是 `<uuid>/原文件名`），host 不下发绝对路径。
 * `kind` 只看扩展名认不认得出 png / jpg / gif / webp；认不出的都算 `file`，这版不读。
 */
export interface AttachmentInfo {
  name: string;
  displayName: string;
  /** image | file */
  kind: string;
  /** 图片的 mime；文件 / 认不出时 null */
  mime: string | null;
  size: number;
  modifiedAt: number;
}

/** `attachments.list` 的结果：坏条目丢掉，好的照收 */
export interface AttachmentsListResult {
  attachments: AttachmentInfo[];
  /** 文件数 / 目录层数到上限，列表不完整 */
  truncated: boolean;
}

/** `attachments.chunk` 的结果（一次最多 64 KiB） */
export interface AttachmentChunkResult {
  name: string;
  mime: string;
  size: number;
  /** 实际开始读的位置（越界时 host 夹到文件末尾） */
  offset: number;
  /** 标准 base64（不带 `data:` 前缀） */
  bytes: string;
  /** 这一片读到了文件末尾 */
  eof: boolean;
}

/**
 * 一条会话工作台的产物（`artifacts.list` 的条目，能力位 `session.artifacts`）。
 * `name` 是工作台内的相对路径（统一 `/`），`displayName` 是末段；host 不下发绝对路径。
 * `kind`：四种图片是 `image`，认得出的文本是 `text`，其余是 `file`（也按分片读）。
 */
export interface ArtifactInfo {
  name: string;
  displayName: string;
  /** text | image | file */
  kind: string;
  mime: string | null;
  size: number;
  modifiedAt: number;
}

/** `artifacts.list` 的结果：坏条目丢掉，好的照收；`truncated` = 列表不完整 */
export interface ArtifactListResult {
  artifacts: ArtifactInfo[];
  truncated: boolean;
}

/** `artifacts.chunk` 的结果（一次最多 64 KiB） */
export interface ArtifactChunkResult {
  name: string;
  mime: string;
  size: number;
  /** 实际开始读的位置（越界时 host 夹到文件末尾） */
  offset: number;
  /** 标准 base64（不带 `data:` 前缀） */
  bytes: string;
  /** 这一片读到了文件末尾 */
  eof: boolean;
}

/** 一条命中片段（搜索）：`entryId` 可直接当 `tail.load` 的 `anchor` */
export interface SearchMatch {
  entryId: string;
  at: number;
  kind: string;
  /** 单行纯文本，两端可能带 `…`；没有偏移，高亮由手机自己找 */
  snippet: string;
}

/** 一条会话命中（搜索） */
export interface SearchHit {
  sessionId: string;
  title: string;
  workspaceId: string | null;
  workspaceName: string | null;
  updatedAt: number;
  /** 标题命中（正文没命中时 `matches` 为空） */
  titleMatch: boolean;
  /** 命中的消息片段，最多 3 条，时间倒序 */
  matches: SearchMatch[];
  /** 已扫描范围内还有多少条匹配消息没列出来（== 99 表示「更多」）；**不是**全历史总数 */
  moreMatches: number;
  /** 这条会话只扫了最近约 2MB，更早的没扫 */
  partial: boolean;
}

/** `sessions.search` 的结果 */
export interface SessionsSearchResult {
  hits: SearchHit[];
  /** null = 没有下一页 */
  cursor: string | null;
  /** 清单窗口本身被截断（>200 条 / 30 天外没搜） */
  truncated: boolean;
  /** 有几条会话只扫到了最近约 2MB */
  partialSessions: number;
}

/**
 * 线上一帧。四种外壳用 `kind` 区分；各字段按 kind 取用，其余保持默认值：
 * - `hostHello`：`nonce`；
 * - `clearReply`：`id` / `ok` / `result` / `error`；
 * - `handshake`：`d` / `n` / `ct`；
 * - `sealed`：`n` / `ct`。
 */
export interface HostFrame {
  kind: string;
  id: number;
  nonce: string;
  d: string;
  n: number;
  ct: string;
  ok: boolean;
  result: Object | null;
  error: MobileError | null;
}

/** 密文里的一帧：应答或通知，字段按 kind 取用 */
export interface SealedPayload {
  kind: string;
  id: number;
  ok: boolean;
  result: Object | null;
  error: MobileError | null;
  event: string;
  sessions: SessionSummary[];
  removed: string[];
  sessionId: string;
  rev: number;
  requestId: string;
  /** `assistant.delta`：同一条回答的 id / 一条回答内从 1 严格加 1 的序号 / 增量文本 */
  messageId: string;
  seq: number;
  delta: string;
}

// ————————————————————————————————————————————————————————————————
// 小工具
// ————————————————————————————————————————————————————————————————

/**
 * 从 JSON 里拿到的对象字段表。JSON.parse 的结果没有静态类型，`as` 到这里之后仍逐个字段
 * `typeof` 判——`as` 只决定编译器怎么看，运行时的字节还是对端说了算。
 */
interface RawFields {
  v?: Object;
  type?: Object;
  id?: Object;
  ok?: Object;
  result?: Object;
  error?: Object;
  n?: Object;
  ct?: Object;
  d?: Object;
  nonce?: Object;
  event?: Object;
  params?: Object;
  code?: Object;
  message?: Object;
  name?: Object;
  protocol?: Object;
  uploadId?: Object;
  received?: Object;
  sessions?: Object;
  removed?: Object;
  truncated?: Object;
  attachments?: Object;
  artifacts?: Object;
  displayName?: Object;
  mime?: Object;
  size?: Object;
  modifiedAt?: Object;
  offset?: Object;
  length?: Object;
  bytes?: Object;
  eof?: Object;
  entries?: Object;
  hasMore?: Object;
  rev?: Object;
  queued?: Object;
  position?: Object;
  now?: Object;
  sessionId?: Object;
  requestId?: Object;
  offerId?: Object;
  expiresAt?: Object;
  kdf?: Object;
  salt?: Object;
  iv?: Object;
  box?: Object;
  hostBoxPublic?: Object;
  deviceId?: Object;
  hostProof?: Object;
  host?: Object;
  title?: Object;
  workspaceId?: Object;
  workspaceName?: Object;
  state?: Object;
  lastLine?: Object;
  updatedAt?: Object;
  childrenRunning?: Object;
  at?: Object;
  kind?: Object;
  text?: Object;
  images?: Object;
  steps?: Object;
  failed?: Object;
  features?: Object;
  cancelled?: Object;
  query?: Object;
  cursor?: Object;
  limit?: Object;
  hits?: Object;
  titleMatch?: Object;
  matches?: Object;
  snippet?: Object;
  entryId?: Object;
  moreMatches?: Object;
  partial?: Object;
  partialSessions?: Object;
  pn?: Object;
  N?: Object;
  r?: Object;
  p?: Object;
  deviceBoxPublic?: Object;
  deviceName?: Object;
  proof?: Object;
  model?: Object;
  provider?: Object;
  usage?: Object;
  tools?: Object;
  plan?: Object;
  messageId?: Object;
  seq?: Object;
  delta?: Object;
  items?: Object;
  waitingFor?: Object;
  contextTokens?: Object;
  contextWindow?: Object;
  contextPercent?: Object;
  totalTokens?: Object;
  inputTokens?: Object;
  outputTokens?: Object;
  cacheReadTokens?: Object;
  cacheWriteTokens?: Object;
  cost?: Object;
  summary?: Object;
  status?: Object;
  workspaces?: Object;
}

function parseObject(text: string): RawFields | null {
  let parsed: Object;
  try {
    parsed = JSON.parse(text) as Object;
  } catch (e) {
    return null;
  }
  return objectOf(parsed);
}

function objectOf(value: Object | null | undefined): RawFields | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as RawFields;
}

function stringOf(value: Object | null | undefined): string | null {
  return typeof value === 'string' ? value as string : null;
}

function intOf(value: Object | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value as number) ? value as number : null;
}

function nonNegIntOf(value: Object | null | undefined): number | null {
  const n = intOf(value);
  return n !== null && n >= 0 ? n : null;
}

function boolOf(value: Object | null | undefined): boolean | null {
  return typeof value === 'boolean' ? value as boolean : null;
}

/** 非负有限数（token 计数与花费允许小数；NaN / Infinity / 负数都不认） */
function amountOf(value: Object | null | undefined): number | null {
  if (typeof value !== 'number') {
    return null;
  }
  const n = value as number;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function arrayOf(value: Object | null | undefined): Object[] | null {
  return Array.isArray(value) ? value as Object[] : null;
}

/**
 * 能力位：缺席 = 空数组（旧电脑）；非字符串 / 空串的条目丢掉，好的照收。
 * 能力位只用来放行入口，形状不对最多是「入口不出现」，不该让握手失败。
 */
function featuresOf(value: Object | null | undefined): string[] {
  const list = arrayOf(value);
  if (list === null) {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const name = stringOf(list[i]);
    if (name !== null && name !== '' && !out.includes(name)) {
      out.push(name);
    }
  }
  return out;
}

/** 定长 base64：写法不是规范形、解码后长度不对，都算不认 */
function fixedBase64Of(value: Object | null | undefined, bytes: number): string | null {
  const text = stringOf(value);
  if (text === null) {
    return null;
  }
  const decoded = fromBase64(text);
  if (decoded === null || decoded.length !== bytes) {
    return null;
  }
  return text;
}

function errorOf(value: Object | null | undefined): MobileError | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const code = stringOf(fields.code);
  const message = stringOf(fields.message);
  if (code === null || message === null) {
    return null;
  }
  return { code: ERROR_CODES.includes(code) ? code : 'internal', message };
}

function emptyFrame(kind: string): HostFrame {
  return { kind, id: 0, nonce: '', d: '', n: 0, ct: '', ok: false, result: null, error: null };
}

// ————————————————————————————————————————————————————————————————
// 帧的外壳
// ————————————————————————————————————————————————————————————————

/** 一行文本 → 一帧。超长、不是 JSON、版本不对、认不出形状：回 null（调用方断开） */
export function parseHostFrame(text: string): HostFrame | null {
  if (utf8(text).length > OUTBOUND_WIRE_MAX_BYTES) {
    return null;
  }
  const fields = parseObject(text);
  if (fields === null) {
    return null;
  }
  if (intOf(fields.v) !== PROTOCOL_VERSION) {
    return null;
  }
  const type = stringOf(fields.type);
  if (type === 'host.hello') {
    const nonce = stringOf(fields.nonce);
    if (nonce === null) {
      return null;
    }
    const frame = emptyFrame('hostHello');
    frame.nonce = nonce;
    return frame;
  }
  if (type !== null) {
    return null;
  }
  if (fields.ok !== undefined && fields.ok !== null) {
    const id = nonNegIntOf(fields.id);
    if (id === null) {
      return null;
    }
    const ok = boolOf(fields.ok);
    if (ok === true) {
      const frame = emptyFrame('clearReply');
      frame.id = id;
      frame.ok = true;
      frame.result = fields.result === undefined ? null : fields.result;
      return frame;
    }
    if (ok === false) {
      const error = errorOf(fields.error);
      if (error === null) {
        return null;
      }
      const frame = emptyFrame('clearReply');
      frame.id = id;
      frame.ok = false;
      frame.error = error;
      return frame;
    }
    return null;
  }
  const n = nonNegIntOf(fields.n);
  const ct = stringOf(fields.ct);
  if (n === null || n < 1 || ct === null) {
    return null;
  }
  const d = fields.d === undefined || fields.d === null ? null : stringOf(fields.d);
  if (fields.d !== undefined && fields.d !== null) {
    if (d === null || n !== 1) {
      return null;
    }
    const frame = emptyFrame('handshake');
    frame.d = d;
    frame.n = 1;
    frame.ct = ct;
    return frame;
  }
  const frame = emptyFrame('sealed');
  frame.n = n;
  frame.ct = ct;
  return frame;
}

// ————————————————————————————————————————————————————————————————
// 密文里的应答与通知
// ————————————————————————————————————————————————————————————————

/** 解开的明文 → 应答或通知；认不出回 null（这一帧丢掉，不波及别的） */
export function parseSealedPayload(plain: string): SealedPayload | null {
  const fields = parseObject(plain);
  if (fields === null) {
    return null;
  }
  const event = stringOf(fields.event);
  if (event !== null) {
    return notificationOf(event, fields.params);
  }
  const id = nonNegIntOf(fields.id);
  if (id === null) {
    return null;
  }
  const payload: SealedPayload = {
    kind: 'reply',
    id,
    ok: false,
    result: null,
    error: null,
    event: '',
    sessions: [],
    removed: [],
    sessionId: '',
    rev: 0,
    requestId: '',
    messageId: '',
    seq: 0,
    delta: ''
  };
  if (boolOf(fields.ok) === true) {
    payload.ok = true;
    payload.result = fields.result === undefined ? null : fields.result;
    return payload;
  }
  if (boolOf(fields.ok) === false) {
    const error = errorOf(fields.error);
    if (error === null) {
      return null;
    }
    payload.error = error;
    return payload;
  }
  return null;
}

function emptyPayload(event: string): SealedPayload {
  return {
    kind: 'notification',
    id: 0,
    ok: false,
    result: null,
    error: null,
    event,
    sessions: [],
    removed: [],
    sessionId: '',
    rev: 0,
    requestId: '',
    messageId: '',
    seq: 0,
    delta: ''
  };
}

function notificationOf(event: string, params: Object | null | undefined): SealedPayload | null {
  const fields = objectOf(params);
  if (fields === null) {
    return null;
  }
  if (event === 'sessions.changed') {
    const sessions = arrayOf(fields.sessions);
    const removed = arrayOf(fields.removed);
    if (sessions === null || removed === null) {
      return null;
    }
    const payload = emptyPayload(event);
    payload.sessions = sessionsOf(sessions);
    const gone: string[] = [];
    for (let i = 0; i < removed.length; i += 1) {
      const id = stringOf(removed[i]);
      if (id !== null) {
        gone.push(id);
      }
    }
    payload.removed = gone;
    return payload;
  }
  if (event === 'tail.changed') {
    const sessionId = stringOf(fields.sessionId);
    const rev = nonNegIntOf(fields.rev);
    if (sessionId === null || rev === null) {
      return null;
    }
    const payload = emptyPayload(event);
    payload.sessionId = sessionId;
    payload.rev = rev;
    return payload;
  }
  if (event === 'assistant.delta') {
    const sessionId = stringOf(fields.sessionId);
    const messageId = stringOf(fields.messageId);
    const seq = nonNegIntOf(fields.seq);
    const delta = stringOf(fields.delta);
    if (sessionId === null || messageId === null || messageId === '' || seq === null || seq < 1 || delta === null) {
      return null;
    }
    const payload = emptyPayload(event);
    payload.sessionId = sessionId;
    payload.messageId = messageId;
    payload.seq = seq;
    payload.delta = delta;
    return payload;
  }
  if (event === 'reply.sent') {
    const requestId = stringOf(fields.requestId);
    if (requestId === null) {
      return null;
    }
    const payload = emptyPayload(event);
    payload.requestId = requestId;
    return payload;
  }
  if (event === 'reply.failed') {
    const requestId = stringOf(fields.requestId);
    const error = errorOf(fields.error);
    if (requestId === null || error === null) {
      return null;
    }
    const payload = emptyPayload(event);
    payload.requestId = requestId;
    payload.error = error;
    return payload;
  }
  if (event === 'host.shutdown') {
    return emptyPayload(event);
  }
  return null;
}

// ————————————————————————————————————————————————————————————————
// 数据形状
// ————————————————————————————————————————————————————————————————

const STATES: string[] = ['waiting', 'running', 'done', 'failed', 'idle'];

/** 一条会话摘要；形状不对回 null */
export function sessionOf(value: Object | null | undefined): SessionSummary | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const id = stringOf(fields.id);
  const title = stringOf(fields.title);
  if (id === null || id === '' || title === null) {
    return null;
  }
  let workspaceId: string | null = null;
  if (fields.workspaceId !== undefined && fields.workspaceId !== null) {
    workspaceId = stringOf(fields.workspaceId);
    if (workspaceId === null) {
      return null;
    }
  }
  let workspaceName: string | null = null;
  if (fields.workspaceName !== undefined && fields.workspaceName !== null) {
    workspaceName = stringOf(fields.workspaceName);
    if (workspaceName === null) {
      return null;
    }
  }
  const state = stringOf(fields.state);
  if (state === null || !STATES.includes(state)) {
    return null;
  }
  let lastLine: string | null = null;
  if (fields.lastLine !== undefined && fields.lastLine !== null) {
    lastLine = stringOf(fields.lastLine);
    if (lastLine === null) {
      return null;
    }
  }
  const updatedAt = nonNegIntOf(fields.updatedAt);
  const childrenRunning = nonNegIntOf(fields.childrenRunning);
  if (updatedAt === null || childrenRunning === null) {
    return null;
  }
  // 可选字段（能力位把关的加法）：坏了只丢那一个字段，不拖垮整条会话——旧 host 干脆不带
  const model = fields.model === undefined || fields.model === null ? '' : stringOf(fields.model);
  const provider = fields.provider === undefined || fields.provider === null ? '' : stringOf(fields.provider);
  return {
    id,
    title,
    workspaceId,
    workspaceName,
    state: state as MobileSessionState,
    lastLine,
    updatedAt,
    childrenRunning,
    model: model === null ? '' : model,
    provider: provider === null ? '' : provider,
    usage: usageOf(fields.usage)
  };
}

/** 用量快照：字段类型不对就当没有账本，不伪造 0 */
export function usageOf(value: Object | null | undefined): SessionUsage | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const inputTokens = nonNegIntOf(fields.inputTokens);
  const outputTokens = nonNegIntOf(fields.outputTokens);
  const cacheReadTokens = nonNegIntOf(fields.cacheReadTokens);
  const cacheWriteTokens = nonNegIntOf(fields.cacheWriteTokens);
  const totalTokens = nonNegIntOf(fields.totalTokens);
  const cost = amountOf(fields.cost);
  const contextWindow = nonNegIntOf(fields.contextWindow);
  if (inputTokens === null || outputTokens === null || cacheReadTokens === null ||
    cacheWriteTokens === null || totalTokens === null || cost === null || contextWindow === null) {
    return null;
  }
  let contextTokens: number | null = null;
  if (fields.contextTokens !== undefined && fields.contextTokens !== null) {
    contextTokens = nonNegIntOf(fields.contextTokens);
    if (contextTokens === null) {
      return null;
    }
  }
  let contextPercent: number | null = null;
  if (fields.contextPercent !== undefined && fields.contextPercent !== null) {
    contextPercent = amountOf(fields.contextPercent);
    if (contextPercent === null || contextPercent > 100) {
      return null;
    }
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    cost,
    contextTokens,
    contextWindow,
    contextPercent
  };
}

/** 清单里坏的那几条丢掉，好的照收 */
export function sessionsOf(values: Object[]): SessionSummary[] {
  const out: SessionSummary[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const session = sessionOf(values[i]);
    if (session !== null) {
      out.push(session);
    }
  }
  return out;
}

export function tailEntryOf(value: Object | null | undefined): TailEntry | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const id = stringOf(fields.id);
  const at = nonNegIntOf(fields.at);
  const kind = stringOf(fields.kind);
  if (id === null || at === null || kind === null) {
    return null;
  }
  if (kind !== 'user' && kind !== 'assistant' && kind !== 'process') {
    return null;
  }
  let text: string | null = null;
  if (fields.text !== undefined) {
    text = stringOf(fields.text);
    if (text === null) {
      return null;
    }
  }
  const counts: number[] = [];
  const rawCounts: (Object | undefined)[] = [fields.images, fields.steps, fields.failed];
  for (let i = 0; i < rawCounts.length; i += 1) {
    if (rawCounts[i] === undefined) {
      counts.push(0);
      continue;
    }
    const count = nonNegIntOf(rawCounts[i]);
    if (count === null) {
      return null;
    }
    counts.push(count);
  }
  return { id, at, kind, text, images: counts[0], steps: counts[1], failed: counts[2], tools: toolsOf(fields.tools), plan: planOf(fields.plan) };
}

/** 工具短摘要：坏的那条丢掉，其余照收（旧 host 不带 = 空数组） */
function toolsOf(value: Object | null | undefined): TailToolSummary[] {
  const list = arrayOf(value);
  if (list === null) {
    return [];
  }
  const out: TailToolSummary[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const fields = objectOf(list[i]);
    if (fields === null) {
      continue;
    }
    const name = stringOf(fields.name);
    const status = stringOf(fields.status);
    if (name === null || name === '' || status === null || status === '') {
      continue;
    }
    const summary = fields.summary === undefined || fields.summary === null ? '' : stringOf(fields.summary);
    out.push({ name, status, summary: summary === null ? '' : summary });
  }
  return out;
}

/** 计划：没有任何可显示的项 = null（与 host 的 `planOf` 同一口径） */
function planOf(value: Object | null | undefined): TailPlan | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const list = arrayOf(fields.items);
  if (list === null || list.length === 0) {
    return null;
  }
  const items: TailPlanItem[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = objectOf(list[i]);
    if (item === null) {
      continue;
    }
    const text = stringOf(item.text);
    const status = stringOf(item.status);
    if (text === null || text === '' || status === null || status === '') {
      continue;
    }
    const waitingFor = item.waitingFor === undefined || item.waitingFor === null ? '' : stringOf(item.waitingFor);
    items.push({ text, status, waitingFor: waitingFor === null ? '' : waitingFor });
  }
  if (items.length === 0) {
    return null;
  }
  const waitingFor = fields.waitingFor === undefined || fields.waitingFor === null ? '' : stringOf(fields.waitingFor);
  return { items, waitingFor: waitingFor === null ? '' : waitingFor };
}

// ————————————————————————————————————————————————————————————————
// 各方法的结果
// ————————————————————————————————————————————————————————————————

export function sessionsListOf(value: Object | null | undefined): SessionsListResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const sessions = arrayOf(fields.sessions);
  const truncated = boolOf(fields.truncated);
  if (sessions === null || truncated === null) {
    return null;
  }
  return { sessions: sessionsOf(sessions), truncated };
}

export function tailLoadOf(value: Object | null | undefined): TailLoadResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const rawEntries = arrayOf(fields.entries);
  const hasMore = boolOf(fields.hasMore);
  const rev = nonNegIntOf(fields.rev);
  if (rawEntries === null || hasMore === null || rev === null) {
    return null;
  }
  const entries: TailEntry[] = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = tailEntryOf(rawEntries[i]);
    if (entry === null) {
      // 尾部里坏一条：整页不认（与安卓端一致，尾部是有序的，缺一条就接不上）
      return null;
    }
    entries.push(entry);
  }
  return { entries, hasMore, rev };
}

export function replyQueuedOf(value: Object | null | undefined): ReplyQueuedResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const queued = boolOf(fields.queued);
  const position = nonNegIntOf(fields.position);
  if (queued === null || position === null) {
    return null;
  }
  return { queued, position };
}

export function pingOf(value: Object | null | undefined): PingResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const now = nonNegIntOf(fields.now);
  return now === null ? null : { now };
}

/** `reply.cancel` 的结果：`{ cancelled }` */
export function replyCancelOf(value: Object | null | undefined): ReplyCancelResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const cancelled = boolOf(fields.cancelled);
  return cancelled === null ? null : { cancelled };
}

/** 一个工作区选项；id / 名字缺一个就丢掉这一条（其余照收，不拖垮整页） */
export function workspaceOptionOf(value: Object | null | undefined): WorkspaceOption | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const id = stringOf(fields.id);
  const name = stringOf(fields.name);
  if (id === null || id === '' || name === null || name === '') {
    return null;
  }
  return { id, name };
}

/** `workspaces.list` 的结果：容器形状不对回 null；条目坏一条只丢一条 */
export function workspacesListOf(value: Object | null | undefined): WorkspacesListResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const raw = arrayOf(fields.workspaces);
  if (raw === null) {
    return null;
  }
  const workspaces: WorkspaceOption[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const option = workspaceOptionOf(raw[i]);
    if (option !== null) {
      workspaces.push(option);
    }
  }
  return { workspaces };
}

/**
 * 一条附件；形状不对回 null（由调用方丢掉这一条，不拖垮整张列表）。
 * `name` / `displayName` 为空、`kind` 不认识、大小 / 时间不是非负整数都算坏条目。
 */
export function attachmentOf(value: Object | null | undefined): AttachmentInfo | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const name = stringOf(fields.name);
  const displayName = stringOf(fields.displayName);
  const kind = stringOf(fields.kind);
  const size = nonNegIntOf(fields.size);
  const modifiedAt = nonNegIntOf(fields.modifiedAt);
  if (name === null || name === '' || displayName === null || size === null || modifiedAt === null) {
    return null;
  }
  if (kind !== 'image' && kind !== 'file') {
    return null;
  }
  let mime: string | null = null;
  if (fields.mime !== undefined && fields.mime !== null) {
    mime = stringOf(fields.mime);
    if (mime === null) {
      return null;
    }
  }
  return { name, displayName, kind, mime, size, modifiedAt };
}

/** `attachments.list` 的结果：外层形状不对回 null；条目坏一条只丢一条 */
export function attachmentsListOf(value: Object | null | undefined): AttachmentsListResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const raw = arrayOf(fields.attachments);
  const truncated = boolOf(fields.truncated);
  if (raw === null || truncated === null) {
    return null;
  }
  const attachments: AttachmentInfo[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = attachmentOf(raw[i]);
    if (item !== null) {
      attachments.push(item);
    }
  }
  return { attachments, truncated };
}

/** `attachments.chunk` 的结果：字段缺一个 / 类型不对就整片不认（拼错一片整张图就坏了） */
export function attachmentChunkOf(value: Object | null | undefined): AttachmentChunkResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const name = stringOf(fields.name);
  const mime = stringOf(fields.mime);
  const size = nonNegIntOf(fields.size);
  const offset = nonNegIntOf(fields.offset);
  const bytes = stringOf(fields.bytes);
  const eof = boolOf(fields.eof);
  if (name === null || name === '' || mime === null || mime === '' || size === null ||
    offset === null || bytes === null || eof === null) {
    return null;
  }
  return { name, mime, size, offset, bytes, eof };
}

/**
 * 一条产物；形状不对回 null（由调用方丢掉这一条，不拖垮整张列表）。
 * `name` / `displayName` 为空、`kind` 不认识、大小 / 时间不是非负整数都算坏条目。
 */
export function artifactOf(value: Object | null | undefined): ArtifactInfo | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const name = stringOf(fields.name);
  const displayName = stringOf(fields.displayName);
  const kind = stringOf(fields.kind);
  const size = nonNegIntOf(fields.size);
  const modifiedAt = nonNegIntOf(fields.modifiedAt);
  if (name === null || name === '' || displayName === null || size === null || modifiedAt === null) {
    return null;
  }
  if (kind !== 'text' && kind !== 'image' && kind !== 'file') {
    return null;
  }
  let mime: string | null = null;
  if (fields.mime !== undefined && fields.mime !== null) {
    mime = stringOf(fields.mime);
    if (mime === null) {
      return null;
    }
  }
  return { name, displayName, kind, mime, size, modifiedAt };
}

/** `artifacts.list` 的结果：外层形状不对回 null；条目坏一条只丢一条 */
export function artifactsListOf(value: Object | null | undefined): ArtifactListResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const raw = arrayOf(fields.artifacts);
  const truncated = boolOf(fields.truncated);
  if (raw === null || truncated === null) {
    return null;
  }
  const artifacts: ArtifactInfo[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = artifactOf(raw[i]);
    if (item !== null) {
      artifacts.push(item);
    }
  }
  return { artifacts, truncated };
}

/** `artifacts.chunk` 的结果：字段缺一个 / 类型不对就整片不认（拼错一片整个文件就坏了） */
export function artifactChunkOf(value: Object | null | undefined): ArtifactChunkResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const name = stringOf(fields.name);
  const mime = stringOf(fields.mime);
  const size = nonNegIntOf(fields.size);
  const offset = nonNegIntOf(fields.offset);
  const bytes = stringOf(fields.bytes);
  const eof = boolOf(fields.eof);
  if (name === null || name === '' || mime === null || mime === '' || size === null ||
    offset === null || bytes === null || eof === null) {
    return null;
  }
  return { name, mime, size, offset, bytes, eof };
}

/** `sessions.start` 的结果：`sessionId` 非空才算数 */
export function startTaskOf(value: Object | null | undefined): StartTaskResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const sessionId = stringOf(fields.sessionId);
  if (sessionId === null || sessionId === '') {
    return null;
  }
  return { sessionId };
}

/** `uploads.create` 的结果：`uploadId` 必须是 32 个小写十六进制，否则整条不认 */
export function uploadCreatedOf(value: Object | null | undefined): UploadCreated | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const uploadId = stringOf(fields.uploadId);
  if (uploadId === null || !UPLOAD_ID_SHAPE.test(uploadId)) {
    return null;
  }
  return { uploadId };
}

/** `uploads.chunk` 的结果：`received` 是非负整数（调用方再核对它是不是 offset + 这一片长度） */
export function uploadChunkOf(value: Object | null | undefined): UploadChunkResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const received = nonNegIntOf(fields.received);
  if (received === null) {
    return null;
  }
  return { received };
}

/** 一条命中片段；形状不对回 null（由调用方丢掉这一条，不拖垮整页） */
export function searchMatchOf(value: Object | null | undefined): SearchMatch | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const entryId = stringOf(fields.entryId);
  const at = nonNegIntOf(fields.at);
  const kind = stringOf(fields.kind);
  const snippet = stringOf(fields.snippet);
  if (entryId === null || entryId === '' || at === null || kind === null || snippet === null) {
    return null;
  }
  return { entryId, at, kind, snippet };
}

function searchMatchesOf(values: Object[]): SearchMatch[] {
  const out: SearchMatch[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const match = searchMatchOf(values[i]);
    if (match !== null) {
      out.push(match);
    }
  }
  return out;
}

/** 一条会话命中；形状不对回 null（丢掉这一条，其余照收） */
export function searchHitOf(value: Object | null | undefined): SearchHit | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const sessionId = stringOf(fields.sessionId);
  const title = stringOf(fields.title);
  if (sessionId === null || sessionId === '' || title === null) {
    return null;
  }
  let workspaceId: string | null = null;
  if (fields.workspaceId !== undefined && fields.workspaceId !== null) {
    workspaceId = stringOf(fields.workspaceId);
    if (workspaceId === null) {
      return null;
    }
  }
  let workspaceName: string | null = null;
  if (fields.workspaceName !== undefined && fields.workspaceName !== null) {
    workspaceName = stringOf(fields.workspaceName);
    if (workspaceName === null) {
      return null;
    }
  }
  const updatedAt = nonNegIntOf(fields.updatedAt);
  const titleMatch = boolOf(fields.titleMatch);
  const rawMatches = arrayOf(fields.matches);
  const moreMatches = nonNegIntOf(fields.moreMatches);
  const partial = boolOf(fields.partial);
  if (updatedAt === null || titleMatch === null || rawMatches === null || moreMatches === null || partial === null) {
    return null;
  }
  return {
    sessionId,
    title,
    workspaceId,
    workspaceName,
    updatedAt,
    titleMatch,
    matches: searchMatchesOf(rawMatches),
    moreMatches,
    partial
  };
}

/**
 * `sessions.search` 的结果。外层字段缺一个就整页不认（没有 cursor 就没法翻页）；
 * 里面坏掉的命中 / 片段只丢那一条——搜索页宁可少一行，也不该整页变成失败。
 */
export function sessionsSearchOf(value: Object | null | undefined): SessionsSearchResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const rawHits = arrayOf(fields.hits);
  const truncated = boolOf(fields.truncated);
  const partialSessions = nonNegIntOf(fields.partialSessions);
  if (rawHits === null || truncated === null || partialSessions === null) {
    return null;
  }
  let cursor: string | null = null;
  if (fields.cursor !== undefined && fields.cursor !== null) {
    cursor = stringOf(fields.cursor);
    if (cursor === null) {
      return null;
    }
  }
  const hits: SearchHit[] = [];
  for (let i = 0; i < rawHits.length; i += 1) {
    const hit = searchHitOf(rawHits[i]);
    if (hit !== null) {
      hits.push(hit);
    }
  }
  return { hits, cursor, truncated, partialSessions };
}

// ————————————————————————————————————————————————————————————————
// 明文段：配对提议 / 证明的结果，hello 的密文
// ————————————————————————————————————————————————————————————————

/** `pair.start` 的结果：定长字段（offerId / 盐 / IV / box / 公钥）一个都不能少 */
export function pairStartOf(value: Object | null | undefined): PairStartResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const offerId = stringOf(fields.offerId);
  const expiresAt = nonNegIntOf(fields.expiresAt);
  const salt = stringOf(fields.salt);
  const iv = stringOf(fields.iv);
  const box = stringOf(fields.box);
  const hostBoxPublic = stringOf(fields.hostBoxPublic);
  const kdfFields = objectOf(fields.kdf);
  if (offerId === null || !OFFER_ID_SHAPE.test(offerId) || expiresAt === null) {
    return null;
  }
  if (salt === null || iv === null || box === null || hostBoxPublic === null || kdfFields === null) {
    return null;
  }
  const name = stringOf(kdfFields.name);
  const n = intOf(kdfFields.N);
  const r = intOf(kdfFields.r);
  const p = intOf(kdfFields.p);
  if (name === null || n === null || r === null || p === null) {
    return null;
  }
  return { offerId, expiresAt, kdf: { name, N: n, r, p }, salt, iv, box, hostBoxPublic };
}

/** `pair.prove` 的结果：设备 id 与 hostProof 是金字段 */
export function pairProveOf(value: Object | null | undefined): PairProveResult | null {
  const fields = objectOf(value);
  if (fields === null) {
    return null;
  }
  const deviceId = stringOf(fields.deviceId);
  const hostProof = stringOf(fields.hostProof);
  const hostFields = objectOf(fields.host);
  if (deviceId === null || !DEVICE_ID_SHAPE.test(deviceId) || hostProof === null || hostFields === null) {
    return null;
  }
  const name = stringOf(hostFields.name);
  const protocol = intOf(hostFields.protocol);
  if (name === null || protocol === null) {
    return null;
  }
  return { deviceId, hostProof, host: { name, protocol, features: featuresOf(hostFields.features) } };
}

/**
 * 握手应答的明文 `{ id, ok, result | error }`（`v` 可有可无：电脑侧把 ClearReply 原样封进去）。
 * 成功时带 `host` 与 `protocol`；失败时带一句原因。
 */
export interface HandshakeReplyResult {
  ok: boolean;
  code: string;
  message: string;
  host: HostInfo | null;
  protocol: number;
}

export function handshakeBodyOf(plain: string): HandshakeReplyResult | null {
  const fields = parseObject(plain);
  if (fields === null) {
    return null;
  }
  if (boolOf(fields.ok) === false) {
    const error = errorOf(fields.error);
    if (error === null) {
      return null;
    }
    return { ok: false, code: error.code, message: error.message, host: null, protocol: 0 };
  }
  if (boolOf(fields.ok) !== true) {
    return null;
  }
  const result = objectOf(fields.result);
  if (result === null) {
    return null;
  }
  const hostFields = objectOf(result.host);
  const protocol = intOf(result.protocol);
  if (hostFields === null || protocol === null) {
    return null;
  }
  const name = stringOf(hostFields.name);
  const hostProtocol = intOf(hostFields.protocol);
  if (name === null || hostProtocol === null) {
    return null;
  }
  // 旧电脑不带 features → 空数组：入口隐藏、新方法不发，其余照旧
  const features = featuresOf(hostFields.features);
  return { ok: true, code: '', message: '', host: { name, protocol: hostProtocol, features }, protocol };
}

/** `hello` 的密文里解开的东西：`{ pn, name? }`；名字想改才带，可以是空串 */
export function helloBodyOf(plain: string): HelloBody | null {
  const fields = parseObject(plain);
  if (fields === null) {
    return null;
  }
  const pn = fixedBase64Of(fields.pn, 32);
  if (pn === null) {
    return null;
  }
  if (fields.name === undefined) {
    return { pn, name: null };
  }
  const name = stringOf(fields.name);
  if (name === null) {
    return null;
  }
  const trimmed = name.trim();
  if (hasControlChars(trimmed, false) || hasUnpairedSurrogates(trimmed) || countChars(trimmed) > LIMIT_DEVICE_NAME) {
    return null;
  }
  return { pn, name: trimmed };
}

// ————————————————————————————————————————————————————————————————
// 明文段：手机发出去的两种帧（形状钉在这里，Pair 不自己拼 JSON）
// ————————————————————————————————————————————————————————————————

/** `pair.start`：没有参数（缺席，不写空对象） */
export function pairStartFrameOf(id: number): string {
  return JSON.stringify({ v: PROTOCOL_VERSION, type: 'pair.start', id });
}

/** `pair.prove`：证明自己拿到了种子 S，并登记自己的加密公钥 */
export function pairProveFrameOf(id: number, offerId: string, deviceBoxPublic: string, deviceName: string, proof: string): string {
  const params: PairProveParams = { offerId, deviceBoxPublic, deviceName, proof };
  return JSON.stringify({ v: PROTOCOL_VERSION, type: 'pair.prove', id, params });
}

interface PairProveParams {
  offerId: string;
  deviceBoxPublic: string;
  deviceName: string;
  proof: string;
}
