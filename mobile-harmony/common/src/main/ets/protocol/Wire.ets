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

/** 手机能调的方法——只有这些 */
export const MOBILE_METHODS: string[] = [
  'sessions.list',
  'sessions.watch',
  'sessions.unwatch',
  'tail.load',
  'tail.watch',
  'tail.unwatch',
  'reply',
  'stop',
  'unread.clear',
  'ping'
];

/** 错误码（不认识的按 internal 处理：电脑比手机新时可能多出一种） */
const ERROR_CODES: string[] = ['bad_request', 'unauthorized', 'not_found', 'busy', 'too_large', 'unavailable', 'internal'];

export interface MobileError {
  code: string;
  message: string;
}

export interface HostInfo {
  name: string;
  protocol: number;
}

export type MobileSessionState = 'waiting' | 'running' | 'done' | 'failed' | 'idle';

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
}

export interface TailEntry {
  id: string;
  at: number;
  kind: string;
  text: string | null;
  images: number;
  steps: number;
  failed: number;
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
  sessions?: Object;
  removed?: Object;
  truncated?: Object;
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
  pn?: Object;
  N?: Object;
  r?: Object;
  p?: Object;
  deviceBoxPublic?: Object;
  deviceName?: Object;
  proof?: Object;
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

function arrayOf(value: Object | null | undefined): Object[] | null {
  return Array.isArray(value) ? value as Object[] : null;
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
    requestId: ''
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
    requestId: ''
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
  return {
    id,
    title,
    workspaceId,
    workspaceName,
    state: state as MobileSessionState,
    lastLine,
    updatedAt,
    childrenRunning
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
  return { id, at, kind, text, images: counts[0], steps: counts[1], failed: counts[2] };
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
  return { deviceId, hostProof, host: { name, protocol } };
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
  return { ok: true, code: '', message: '', host: { name, protocol: hostProtocol }, protocol };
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
