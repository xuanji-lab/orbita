/**
 * 配对（手机这一头的鸿蒙端实现）：地址 + 6 位配对码 → 一份长期凭据（设备 id、设备私钥、电脑公钥）。
 *
 * 分**两条连接**走，理由是**电脑对未认证的连接 10 秒就断**（`MOBILE_CRYPTO.handshakeTimeoutMs`），
 * 而 scrypt（N=2^17, r=8）在手机上要几百毫秒到几秒——在同一条连接里先 `pair.start`、再算 scrypt、
 * 再 `pair.prove`，慢一点的手机就会被电脑当成拖延而断开。提议在 3 分钟内是同一份（同一个 offerId、
 * 盐、IV、box），所以：
 *
 * 1. 第一条连接：`pair.start` 拿到提议，关掉。
 * 2. 离线算 `keyPin = scrypt(码, 盐)`、解开 `box` 得到种子 S。解不开就是配对码不对，**不发证明**。
 * 3. 第二条连接：再 `pair.start` 一次（契约要求证明与 start 在同一条连接上），核对拿到的还是
 *    同一份提议（offerId / salt / iv / box 必须一样；hostBoxPublic 变了说明中间有人换钥匙），
 *    自己生成 X25519 密钥对、算证明、`pair.prove`；验电脑的 `hostProof`，验不过就丢掉刚生成的私钥，
 *    报「地址可能被劫持」。
 *
 * 成功后不在这条连接上 hello：交给常驻连接照常握手，少一条分支。
 *
 * **传输是注入的**：本文件只依赖三个方法（`send` / `next` / `close`），由后续 PR 的网络层用
 * `@kit.NetworkKit` 的 webSocket 实现——这样配对流程可以脱离网络被自测，也不需要在这一层知道
 * WebSocket 的细节（Origin 口径、超时、重连都在传输实现里）。
 */
import { countChars, fromBase64, toBase64 } from './Bytes';
import {
  acceptKdf,
  derivePinKey,
  generateBoxKeyPair,
  openPairingBox,
  pairMessage,
  pairProofOf,
  verifyHostProof
} from './Crypto';
import {
  HostFrame,
  LIMIT_DEVICE_NAME,
  PairStartResult,
  pairProveFrameOf,
  pairProveOf,
  pairStartFrameOf,
  pairStartOf,
  parseHostFrame
} from './Wire';

/** 一条明文段连接（只发不收的帧都在这里） */
export interface PairSocket {
  /** 发一行；false = 发不出去（连接掉了） */
  send(text: string): boolean;
  /** 收下一行；超时或连接断了抛错 */
  next(timeoutMs: number): Promise<string>;
  close(): void;
}

/** 建连接：连上并收到 `host.hello` 由 `openClear` 负责，工厂只管把 socket 交出来 */
export interface PairSocketFactory {
  open(address: string, port: number, connectTimeoutMs: number): Promise<PairSocket>;
}

/** 配对成功后手机要长期留着的东西（私钥进系统密钥库，这里只交出 base64） */
export interface Credentials {
  address: string;
  port: number;
  deviceId: string;
  /** base64：手机自己的 X25519 私钥 */
  devicePrivate: string;
  /** base64：电脑的 X25519 公钥（配对时看到的那把，原样） */
  hostPublic: string;
  hostName: string;
  pairedAt: number;
}

/** 配对失败的原因（与安卓端同一套词） */
export type PairFailure = 'offline' | 'wrongCode' | 'expired' | 'hijacked' | 'busy' | 'protocol';

export interface PairOutcome {
  ok: boolean;
  /** ok 为 false 时才有意义 */
  reason: string;
  credentials: Credentials | null;
  /**
   * 电脑在 `pair.prove` 里自报的能力位（旧电脑 = 空数组）。**只作初始值**：
   * 逐次重连以 `hello` 握手为准（`HostLink.features`），因为电脑升级 / 降级后这份就过期了。
   */
  features: string[];
}

/** 一次成功配对的内部产物：凭据 + 当时看到的能力位 */
interface PairMade {
  credentials: Credentials;
  features: string[];
}

export interface PairInput {
  address: string;
  port: number;
  /** 6 位配对码 */
  code: string;
  deviceName: string;
  socketFactory: PairSocketFactory;
  now: () => number;
}

const CONNECT_TIMEOUT_MS: number = 8000;
const FRAME_TIMEOUT_MS: number = 8000;
const DEFAULT_DEVICE_NAME: string = '鸿蒙手机';

class PairError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export async function pairWithHost(input: PairInput): Promise<PairOutcome> {
  try {
    const made = await runPairing(input);
    return { ok: true, reason: '', credentials: made.credentials, features: made.features };
  } catch (cause) {
    if (cause instanceof PairError) {
      return { ok: false, reason: cause.reason, credentials: null, features: [] };
    }
    return { ok: false, reason: 'offline', credentials: null, features: [] };
  }
}

async function runPairing(input: PairInput): Promise<PairMade> {
  // 1. 拿提议（这条连接用完就关）
  const first = await openClear(input);
  let offer: PairStartResult;
  try {
    offer = await pairStart(first, 1);
  } finally {
    first.close();
  }
  if (!acceptKdf(offer.kdf)) {
    throw new PairError('protocol');
  }
  const salt = fromBase64(offer.salt);
  const iv = fromBase64(offer.iv);
  const box = fromBase64(offer.box);
  const hostPublic = fromBase64(offer.hostBoxPublic);
  if (salt === null || iv === null || box === null || hostPublic === null || hostPublic.length !== 32) {
    throw new PairError('protocol');
  }
  // 2. 离线算 scrypt、解种子
  const keyPin = await derivePinKey(input.code, salt);
  if (keyPin === null) {
    throw new PairError('protocol');
  }
  const seed = await openPairingBox(box, iv, keyPin);
  keyPin.fill(0);
  if (seed === null) {
    throw new PairError('wrongCode');
  }
  if (input.now() >= offer.expiresAt) {
    seed.fill(0);
    throw new PairError('expired');
  }
  // 3. 新连接上再 start 一次，核对是同一份提议，然后证明
  const second = await openClear(input);
  try {
    const again = await pairStart(second, 2);
    if (again.offerId !== offer.offerId || again.salt !== offer.salt || again.iv !== offer.iv || again.box !== offer.box) {
      // 电脑上换了一组码：手里这个码已经作废
      throw new PairError('expired');
    }
    if (again.hostBoxPublic !== offer.hostBoxPublic) {
      throw new PairError('hijacked');
    }
    const device = await generateBoxKeyPair();
    if (device === null) {
      throw new PairError('protocol');
    }
    const deviceName = deviceNameOf(input.deviceName);
    const message = pairMessage({
      offerId: offer.offerId,
      salt,
      iv,
      box,
      hostBoxPublic: hostPublic,
      deviceBoxPublic: device.publicRaw,
      deviceName
    });
    const proof = await pairProofOf(seed, message);
    if (proof === null) {
      device.privateRaw.fill(0);
      throw new PairError('protocol');
    }
    if (!second.send(pairProveFrameOf(3, offer.offerId, toBase64(device.publicRaw), deviceName, toBase64(proof)))) {
      device.privateRaw.fill(0);
      throw new PairError('offline');
    }
    const reply = await clearReply(second, 3);
    if (!reply.ok) {
      device.privateRaw.fill(0);
      throw new PairError(reply.code === 'busy' ? 'busy' : 'expired');
    }
    const result = pairProveOf(reply.result);
    if (result === null) {
      device.privateRaw.fill(0);
      throw new PairError('protocol');
    }
    // 双向确认：电脑拿同一个种子算出的 hostProof 对不上，就不是那台电脑
    const verified = await verifyHostProof(result.hostProof, seed, message, result.deviceId);
    if (!verified) {
      device.privateRaw.fill(0);
      throw new PairError('hijacked');
    }
    return {
      credentials: {
        address: input.address,
        port: input.port,
        deviceId: result.deviceId,
        devicePrivate: toBase64(device.privateRaw),
        hostPublic: offer.hostBoxPublic,
        hostName: result.host.name,
        pairedAt: input.now()
      },
      features: result.host.features
    };
  } finally {
    seed.fill(0);
    second.close();
  }
}

/** 连上并收下电脑的第一帧 `host.hello`（配对用不上 nonce，但要确认对面说的是这套协议） */
async function openClear(input: PairInput): Promise<PairSocket> {
  let socket: PairSocket;
  try {
    socket = await input.socketFactory.open(input.address, input.port, CONNECT_TIMEOUT_MS);
  } catch (cause) {
    throw new PairError('offline');
  }
  try {
    const text = await socket.next(FRAME_TIMEOUT_MS);
    const frame = parseHostFrame(text);
    if (frame === null || frame.kind !== 'hostHello') {
      throw new PairError('protocol');
    }
  } catch (cause) {
    socket.close();
    throw cause instanceof PairError ? cause : new PairError('offline');
  }
  return socket;
}

async function pairStart(socket: PairSocket, id: number): Promise<PairStartResult> {
  if (!socket.send(pairStartFrameOf(id))) {
    throw new PairError('offline');
  }
  const reply = await clearReply(socket, id);
  if (!reply.ok) {
    throw new PairError(reply.code === 'busy' ? 'busy' : 'expired');
  }
  const offer = pairStartOf(reply.result);
  if (offer === null) {
    throw new PairError('protocol');
  }
  return offer;
}

interface ClearOutcome {
  ok: boolean;
  code: string;
  result: Object | null;
}

async function clearReply(socket: PairSocket, id: number): Promise<ClearOutcome> {
  let text: string;
  try {
    text = await socket.next(FRAME_TIMEOUT_MS);
  } catch (cause) {
    throw new PairError('offline');
  }
  const frame = parseHostFrame(text);
  if (frame === null || frame.kind !== 'clearReply') {
    throw new PairError('protocol');
  }
  // 形状不对的请求电脑会回 id = 0
  if (frame.id !== id && frame.id !== 0) {
    throw new PairError('protocol');
  }
  if (!frame.ok) {
    const code = frame.error === null ? 'bad_request' : frame.error.code;
    return { ok: false, code, result: null };
  }
  const result: Object | null = frame.result;
  return { ok: true, code: '', result };
}

/** 设备名：去空白、按码点截到 80、空串退回默认名 */
function deviceNameOf(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return DEFAULT_DEVICE_NAME;
  }
  if (countChars(trimmed) <= LIMIT_DEVICE_NAME) {
    return trimmed;
  }
  let out = '';
  let count = 0;
  for (let i = 0; i < trimmed.length && count < LIMIT_DEVICE_NAME; i += 1) {
    const code = trimmed.charCodeAt(i);
    let piece = trimmed.charAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < trimmed.length) {
      piece += trimmed.charAt(i + 1);
      i += 1;
    }
    out += piece;
    count += 1;
  }
  return out;
}

