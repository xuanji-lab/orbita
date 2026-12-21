/**
 * 一条 WebSocket 连接的薄封装（鸿蒙端）：文本帧进出、按到达顺序取帧、超时、关闭只发生一次。
 *
 * 形状照安卓端 `mobile/src/protocol/socket.ts` 的 `FrameSocket`，多出两处鸿蒙特有的是：
 *
 * 1. **`Origin` 去不掉**。实测鸿蒙的 `webSocket` 在调用方不传 `Origin` 时会自己补一个非空的
 *    （`http://<地址>:<端口>`），传 `{ 'Origin': '' }` 也只会被它覆盖掉——header 这一项只能**追加**，
 *    不能置空。电脑侧的口径是「Origin 缺席或为空串放行，非空一律 403」（`MOBILE_PATH` 的注释），
 *    所以**在电脑侧放宽之前，鸿蒙端连不上已实现的电脑服务**。这里不再尝试置空（试过的三次都
 *    被覆盖），改为带一个自己的标记头 `X-Orbita-Client: harmony`，让电脑侧有办法认出这是原生
 *    客户端、按「原生放行」处理。这一条是跨仓契约的待办，写进本轮报告，不在手机端兜。
 * 2. **`send` 是异步的**（返回 `Promise<boolean>`）。对外仍按同步的 `boolean` 暴露（与安卓端
 *    同一个接口，Link / Pair 不必改），真正的失败在 promise 落下来之后把这条连接判死——
 *    发失败意味着序号已经跳了，这条连接不能再接着用。
 *
 * 取帧两种模式，与安卓端一致：握手段用 `next(timeoutMs)` 一个等一个；进加密段之后用 `listen()`
 * 改成推送。两者不能同时用（`listen` 之后 `next` 排到的帧会先被交出去）。
 *
 * 单帧上限按契约（`Wire.ets` 的快照）：
 * - **入站 ≥ 384 KB**：电脑保证线上不超过 `OUTBOUND_WIRE_MAX_BYTES`（384 KB）。鸿蒙的客户端
 *   没有「单帧上限」这一项可设（`WebSocketRequestOptions` 只有 header / 证书 / 代理 / 协议），
 *   所以这里在收到之后自检：比 384 KB 大的一帧按协议错误断开。（系统层真正的接收缓冲上限
 *   是多少、要不要调，未在设备上验，见报告「未验项」。）
 * - **发送 ≤ 64 KB**（线上字节，电脑的 `maxPayload` 与 `parseInboundFrame` 都卡这个数）。
 */
import { webSocket } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { utf8 } from './Bytes';
import { FRAME_MAX_BYTES, OUTBOUND_WIRE_MAX_BYTES } from './Wire';
import { PairSocket, PairSocketFactory } from './Pair';

/** 电脑服务的 WebSocket 路径（契约 `MOBILE_PATH`） */
export const MOBILE_PATH: string = '/orbita';
/** 电脑服务的默认端口（契约 `MOBILE_DEFAULT_PORT`） */
export const MOBILE_DEFAULT_PORT: number = 47620;

/**
 * 连接层要的那一小块（Link 只依赖这些，测试时可以塞一条假的进来）。
 * `listen` 就是「onMessage」：改成推送之后每来一帧调一次。
 */
export interface LinkSocket {
  /** 发一行文本；false = 发不出去（连接已断，或这一帧超了发送上限） */
  send(text: string): boolean;
  /** 收下一行；超时、断开都抛 `FrameSocketError` */
  next(timeoutMs: number): Promise<string>;
  /** 从此改成推送：每来一帧调一次（排着的先吐出来） */
  listen(listener: (text: string) => void): void;
  /** 连接断了（任何原因）时调一次；已经断了就立刻调 */
  onClose(listener: (error: FrameSocketError) => void): void;
  close(): void;
}

/** 建一条连接：`null` = 没连上（超时 / 被拒 / 出错），由调用方决定要不要重试 */
export type SocketOpener = (url: string, timeoutMs: number) => Promise<LinkSocket | null>;

/** 连接层的错误，带一个可判定的原因（判断「被电脑静默断开」靠它，不靠字符串比较） */
export class FrameSocketError extends Error {
  /** timeout | closed | error | protocol | too_large */
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = 'FrameSocketError';
    this.reason = reason;
  }
}

interface FrameWaiter {
  resolve: (text: string) => void;
  reject: (error: FrameSocketError) => void;
}

/** `ws://地址:端口/path`；`address` 以 `wss://` 开头时走 TLS（443 不写端口）；IPv6 字面量加方括号 */
export function hostUrl(address: string, port: number, path: string): string {
  const secure = /^wss:\/\//i.test(address);
  const bare = secure ? address.slice(6) : address;
  const host = bare.includes(':') ? '[' + bare + ']' : bare;
  if (secure && port === 443) {
    return 'wss://' + host + path;
  }
  return (secure ? 'wss://' : 'ws://') + host + ':' + port.toString() + path;
}

export class FrameSocket implements LinkSocket, PairSocket {
  private readonly ws: webSocket.WebSocket;
  private opened: boolean = false;
  private closed: FrameSocketError | null = null;
  private queue: string[] = [];
  private waiter: FrameWaiter | null = null;
  private messageListener: ((text: string) => void) | null = null;
  private closeListeners: ((error: FrameSocketError) => void)[] = [];
  private openListeners: (() => void)[] = [];

  private constructor(ws: webSocket.WebSocket) {
    this.ws = ws;
    ws.on('open', (): void => {
      if (this.closed !== null || this.opened) {
        return;
      }
      this.opened = true;
      const listeners = this.openListeners.splice(0);
      for (let i = 0; i < listeners.length; i += 1) {
        listeners[i]();
      }
    });
    ws.on('message', (err: BusinessError, value: string | ArrayBuffer): void => {
      if (this.closed !== null) {
        return;
      }
      if (err) {
        this.fail(new FrameSocketError('error', 'message error ' + err.code.toString()));
        return;
      }
      if (typeof value !== 'string') {
        // 线上只有文本帧；二进制当成协议错误
        this.fail(new FrameSocketError('protocol', 'binary frame'));
        return;
      }
      const text = value as string;
      if (utf8(text).length > OUTBOUND_WIRE_MAX_BYTES) {
        this.fail(new FrameSocketError('protocol', 'inbound frame too large'));
        return;
      }
      this.deliver(text);
    });
    ws.on('close', (): void => {
      this.fail(new FrameSocketError('closed', 'socket closed'));
    });
    ws.on('error', (err: BusinessError): void => {
      // 回调里 err 偶尔是空（关闭之后又报一次），别在它上面取值把进程带崩
      let detail = 'unknown';
      if (err) {
        detail = err.code.toString() + ' ' + err.message;
      }
      this.fail(new FrameSocketError('error', 'socket error ' + detail));
    });
  }

  /**
   * 连上（或在 `timeoutMs` 内连不上就失败）。连上之后 `isOpen` 为真。
   * 用 `connect` 的 promise 与 `open` 事件两路里先到的那个——系统两条都会给，不保证先后。
   */
  static connect(url: string, timeoutMs: number): Promise<FrameSocket | null> {
    const socket = new FrameSocket(webSocket.createWebSocket());
    return socket.begin(url, timeoutMs);
  }

  get isOpen(): boolean {
    return this.closed === null && this.opened;
  }

  /** 连上时调一次；已经连上就立刻调 */
  onOpen(listener: () => void): void {
    if (this.opened) {
      listener();
      return;
    }
    this.openListeners.push(listener);
  }

  /** 调发送失败时调一次（`onClose` 的同一条路上也会调，见 `fail`） */
  onError(listener: (error: FrameSocketError) => void): void {
    this.onClose(listener);
  }

  /** 连接断了时调一次；已经断了就立刻调 */
  onClose(listener: (error: FrameSocketError) => void): void {
    const closed = this.closed;
    if (closed !== null) {
      listener(closed);
      return;
    }
    this.closeListeners.push(listener);
  }

  /** 下一帧；`timeoutMs` 内没来就失败（连接照样留着，由调用方决定关不关） */
  next(timeoutMs: number): Promise<string> {
    const queued = this.queue.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    const closed = this.closed;
    if (closed !== null) {
      return Promise.reject(closed);
    }
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.waiter !== null) {
          this.waiter = null;
        }
        reject(new FrameSocketError('timeout', 'frame timeout'));
      }, timeoutMs);
      this.waiter = {
        resolve: (text: string): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(text);
        },
        reject: (error: FrameSocketError): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      };
    });
  }

  /** 从此改成推送：每来一帧调一次（排着的先吐出来） */
  listen(listener: (text: string) => void): void {
    this.messageListener = listener;
    const queued = this.queue.splice(0);
    for (let i = 0; i < queued.length; i += 1) {
      listener(queued[i]);
    }
  }

  send(text: string): boolean {
    if (!this.isOpen) {
      return false;
    }
    if (utf8(text).length > FRAME_MAX_BYTES) {
      // 这一帧电脑一定拒收；序号已经跳过，这条连接不能再接着用
      this.fail(new FrameSocketError('too_large', 'outbound frame too large'));
      return false;
    }
    try {
      this.ws.send(text).then((ok: boolean): void => {
        if (!ok) {
          this.fail(new FrameSocketError('error', 'send failed'));
        }
      }).catch((err: BusinessError): void => {
        this.fail(new FrameSocketError('error', 'send error ' + err.message));
      });
    } catch (cause) {
      // send 参数不对会同步抛（401）：按发送失败处理，连接判死
      this.fail(new FrameSocketError('error', 'send threw'));
      return false;
    }
    return true;
  }

  close(): void {
    this.fail(new FrameSocketError('closed', 'closed by phone'));
  }

  // ———————————————————— 内部 ————————————————————

  private begin(url: string, timeoutMs: number): Promise<FrameSocket | null> {
    return new Promise<FrameSocket | null>((resolve) => {
      let settled = false;
      let timer: number = -1;
      const finish = (socket: FrameSocket | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== -1) {
          clearTimeout(timer);
        }
        resolve(socket);
      };
      this.onOpen((): void => {
        finish(this);
      });
      this.onClose((): void => {
        finish(null);
      });
      timer = setTimeout(() => {
        timer = -1;
        finish(null);
        this.close();
      }, timeoutMs);
      // header 只能追加：系统自己补的 Origin 覆盖不掉，也不试（见文件头）
      const options: webSocket.WebSocketRequestOptions = { header: { 'X-Orbita-Client': 'harmony' } };
      try {
        this.ws.connect(url, options).then((ok: boolean): void => {
          if (!ok) {
            finish(null);
            this.close();
          }
        }).catch((): void => {
          finish(null);
          this.close();
        });
      } catch (cause) {
        finish(null);
      }
    });
  }

  private deliver(text: string): void {
    const listener = this.messageListener;
    if (listener !== null) {
      listener(text);
      return;
    }
    const waiter = this.waiter;
    if (waiter !== null) {
      this.waiter = null;
      waiter.resolve(text);
      return;
    }
    this.queue.push(text);
  }

  private fail(error: FrameSocketError): void {
    if (this.closed !== null) {
      return;
    }
    this.closed = error;
    this.opened = false;
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter !== null) {
      waiter.reject(error);
    }
    try {
      this.ws.close().then((): void => {
      }, (): void => {
      });
    } catch (cause) {
      // 已经断了：关不掉也不要紧
    }
    const listeners = this.closeListeners.splice(0);
    for (let i = 0; i < listeners.length; i += 1) {
      listeners[i](error);
    }
    this.queue = [];
  }
}

/**
 * 把连接交出去的那一层：配对（`Pair.ets` 的 `PairSocketFactory`）与常驻连接（`Link.ets`）
 * 用的是同一个实现，只是超时不同。
 */
export class FrameSocketFactory implements PairSocketFactory {
  open(address: string, port: number, connectTimeoutMs: number): Promise<PairSocket> {
    const url = hostUrl(address, port, MOBILE_PATH);
    return FrameSocket.connect(url, connectTimeoutMs).then((socket: FrameSocket | null): PairSocket => {
      if (socket === null) {
        throw new FrameSocketError('offline', 'connect failed');
      }
      return socket;
    });
  }
}

/** `Link.ets` 用的注入点（不接受配对参数，路径固定） */
export const openFrameSocket: SocketOpener = (url: string, timeoutMs: number): Promise<LinkSocket | null> => {
  return FrameSocket.connect(url, timeoutMs);
};
