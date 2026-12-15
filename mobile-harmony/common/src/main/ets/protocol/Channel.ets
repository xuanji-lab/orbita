/**
 * 手机这一头的加密信道（鸿蒙端）：`host.hello` → 手机的 `hello` → 电脑的握手应答 → 加密段。
 *
 * 与安卓端 `mobile/src/crypto/channel.ts`、电脑侧 `src/main/mobile/channel.ts` 是镜像：
 * - 连上后电脑先发明文 `host.hello { nonce }`。手机现生成自己的新鲜数 `pn`（每条连接一个，不重用），
 *   用握手密钥 Kh（`HKDF(DH, 盐 = nonce)`）密封 `hello`（手机方向 seq = 1）。
 * - **等到电脑的握手应答**（Kh、电脑方向 seq = 1、`d` 是自己的设备 id）解得开，才算对面是那台电脑；
 *   在这之前不发任何数据帧。
 * - 之后用这条连接的 K（`HKDF(DH, 盐 = nonce ‖ pn ‖ deviceId)`），两个方向的 seq 各自从 1 起、
 *   **恰好加 1**：收到的不是上一个 +1、或解不开，`openInbound` 回 null，调用方断开重连。
 *
 * **出站串行队列（鸿蒙特有的是这条为什么必须在）**：系统密码学是异步的，`sealFrame` 要 await。
 * 如果两个请求各自「取号 → await 密封」，await 之后的完成顺序不保证，后取的号可能先到 socket，
 * 电脑那头看到的就是跳号/乱序而断开。所以 `send()` 把「取号 + 密封 + 交给 socket」整段放进同一条
 * 队列顺序执行；队列外拿不到号。入站同理（解密是异步的），单独一条队列，按到达顺序处理。
 *
 * 取号本身仍是同步的（`sendSeq += 1` 在队列内部、await 之前），队列保证前一个任务完成后才开始下一个。
 */
import { fromBase64, toBase64, utf8 } from './Bytes';
import {
  channelKey,
  helloKey,
  KEY_BYTES,
  NONCE_BYTES,
  openFrame,
  sealFrame,
  secureRandom,
  sharedSecret
} from './Crypto';
import {
  FRAME_MAX_BYTES,
  HandshakeReplyResult,
  handshakeBodyOf,
  HostFrame,
  PROTOCOL_VERSION
} from './Wire';

/** hello 帧（手机方向的第一个加密帧） */
export interface HelloFrameOut {
  v: number;
  type: string;
  id: number;
  d: string;
  n: number;
  ct: string;
}

/** 加密段的一帧（手机 → 电脑） */
export interface SealedFrameOut {
  v: number;
  n: number;
  ct: string;
}

export interface HelloInput {
  /** `host.hello` 里的 nonce（base64） */
  hostNonce: string;
  /** 这一帧的请求 id（沿用 1） */
  requestId: number;
  /** 想改名才带；null = 不带 */
  name: string | null;
  /** 测试注入用；null = 现生成 */
  pn: Uint8Array | null;
}

interface HelloBodyJson {
  pn: string;
  name?: string;
}

/** 交给 socket 的那一步：在队列内部调用，保证顺序 */
export type FrameSink = (frame: SealedFrameOut) => void;

export class PhoneChannel {
  private readonly deviceId: string;
  private readonly shared: Uint8Array;
  private kh: Uint8Array | null = null;
  private nonce: Uint8Array | null = null;
  private pn: Uint8Array | null = null;
  private key: Uint8Array | null = null;
  private sendSeq: number = 0;
  private recvSeq: number = 0;
  /** hello 用 id = 1，之后的数据帧从 2 起（与电脑侧 nextId 的口径一致） */
  private requestId: number = 2;
  private outboundTail: Promise<void> = Promise.resolve();
  private inboundTail: Promise<string | null> = Promise.resolve(null);

  /**
   * `shared` 由调用方先算好（`sharedSecret(设备私钥, 电脑公钥)`）：算不出（对面公钥是坏点）
   * 就不该建信道。
   */
  constructor(deviceId: string, shared: Uint8Array) {
    this.deviceId = deviceId;
    this.shared = shared;
  }

  /** 由设备私钥与电脑公钥建一条信道；公钥是坏点回 null */
  static async create(deviceId: string, devicePrivate: Uint8Array, hostPublic: Uint8Array): Promise<PhoneChannel | null> {
    if (devicePrivate.length !== KEY_BYTES || hostPublic.length !== KEY_BYTES) {
      return null;
    }
    const shared = await sharedSecret(devicePrivate, hostPublic);
    if (shared === null) {
      return null;
    }
    return new PhoneChannel(deviceId, shared);
  }

  get isOpen(): boolean {
    return this.key !== null;
  }

  /** 已发出的最后一个序号（0 = 还没发过） */
  get sentSequence(): number {
    return this.sendSeq;
  }

  /** 已收下的最后一个序号 */
  get receivedSequence(): number {
    return this.recvSeq;
  }

  /** 下一个请求 id（同一条连接内递增；取号是同步的） */
  takeRequestId(): number {
    const id = this.requestId;
    this.requestId += 1;
    return id;
  }

  /**
   * 收到 `host.hello` 之后：铸 `pn`，用 Kh 密封 `hello`（seq = 1）。nonce 不是 32 字节的规范 base64
   * 回 null。一条信道只能 hello 一次。
   */
  async hello(input: HelloInput): Promise<HelloFrameOut | null> {
    if (this.kh !== null) {
      return null;
    }
    const nonce = fromBase64(input.hostNonce);
    if (nonce === null || nonce.length !== NONCE_BYTES) {
      return null;
    }
    let pn: Uint8Array | null = input.pn;
    if (pn === null) {
      pn = await secureRandom(NONCE_BYTES);
    }
    if (pn === null || pn.length !== NONCE_BYTES) {
      return null;
    }
    const kh = await helloKey(this.shared, nonce);
    if (kh === null) {
      return null;
    }
    const body: HelloBodyJson = { pn: toBase64(pn) };
    if (input.name !== null) {
      body.name = input.name;
    }
    const ct = await sealFrame(kh, 'deviceToHost', 1, this.deviceId, JSON.stringify(body));
    if (ct === null) {
      return null;
    }
    this.kh = kh;
    this.nonce = nonce;
    this.pn = pn;
    return {
      v: PROTOCOL_VERSION,
      type: 'hello',
      id: input.requestId,
      d: this.deviceId,
      n: 1,
      ct: toBase64(ct)
    };
  }

  /**
   * 电脑的握手应答：`d` 必须是自己、`n` 必须是 1、Kh 解得开、明文形状对。成功才派生 K、打开信道。
   * 任何一样不对回 null（调用方断开）。
   */
  async acceptHandshake(frame: HostFrame): Promise<HandshakeReplyResult | null> {
    if (this.kh === null || this.nonce === null || this.pn === null || this.key !== null) {
      return null;
    }
    if (frame.kind !== 'handshake' || frame.d !== this.deviceId || frame.n !== 1) {
      return null;
    }
    const ct = fromBase64(frame.ct);
    if (ct === null) {
      return null;
    }
    const plain = await openFrame(this.kh, 'hostToDevice', 1, this.deviceId, ct);
    if (plain === null) {
      return null;
    }
    const outcome = handshakeBodyOf(plain);
    if (outcome === null) {
      return null;
    }
    if (outcome.ok) {
      const key = await channelKey(this.shared, this.nonce, this.pn, this.deviceId);
      if (key === null) {
        return null;
      }
      this.key = key;
    }
    return outcome;
  }

  /**
   * 加密段发出：取号、密封、交给 socket 全在这条队列里顺序完成。并发的几个调用会按调用顺序
   * 落到线上（不会出现后取的号先发）。成功回 true；还没握手、密封失败、队列抛错回 false。
   */
  send(plaintext: string, sink: FrameSink): Promise<boolean> {
    const task = async (): Promise<void> => {
      const key = this.key;
      if (key === null) {
        throw new Error('seal before handshake');
      }
      // 手机 → 电脑按线上字节卡 64 KB（明文永远比线上短，这里先用明文挡一道）
      if (utf8(plaintext).length > FRAME_MAX_BYTES) {
        throw new Error('outbound frame too large');
      }
      this.sendSeq += 1;
      const seq = this.sendSeq;
      const ct = await sealFrame(key, 'deviceToHost', seq, this.deviceId, plaintext);
      if (ct === null) {
        throw new Error('seal failed');
      }
      sink({ v: PROTOCOL_VERSION, n: seq, ct: toBase64(ct) });
    };
    return this.enqueue(task).then((): boolean => true, (): boolean => false);
  }

  /** 只要密封结果（向量自测、单发场景）：与 `send` 同一条队列，序号与顺序一样可靠 */
  async sealOutbound(plaintext: string): Promise<SealedFrameOut | null> {
    const holder: FrameHolder = { frame: null };
    const ok = await this.send(plaintext, (frame: SealedFrameOut): void => {
      holder.frame = frame;
    });
    return ok ? holder.frame : null;
  }

  /**
   * 加密段收到：seq 必须恰好是上一个 +1；解不开、跳号、重号回 null（调用方断开）。
   * 解密是异步的，这里也排队，保证并发调用下 seq 的判定按到达顺序。
   */
  openInbound(frame: HostFrame): Promise<string | null> {
    const task = async (): Promise<string | null> => {
      const key = this.key;
      if (key === null || frame.kind !== 'sealed') {
        return null;
      }
      if (frame.n !== this.recvSeq + 1) {
        return null;
      }
      const ct = fromBase64(frame.ct);
      if (ct === null) {
        return null;
      }
      const plain = await openFrame(key, 'hostToDevice', frame.n, this.deviceId, ct);
      if (plain === null) {
        return null;
      }
      this.recvSeq = frame.n;
      return plain;
    };
    const next = this.inboundTail.then(task);
    this.inboundTail = next.then((): string | null => null, (): string | null => null);
    return next;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.outboundTail.then(task);
    this.outboundTail = next.then((): void => {
    }, (): void => {
    });
    return next;
  }
}

interface FrameHolder {
  frame: SealedFrameOut | null;
}
