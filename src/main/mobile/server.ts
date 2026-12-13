/**
 * 手机的监听服务：WebSocket 服务器 + 每条连接的状态机 + 二十个方法的分发。
 *
 * 安全边界（规格 + 2026-11-25 安全审查第 4 / 5 / 6 条）：
 * - 现有 IPC 通道没有调用方鉴权，其中一条能取回明文密钥——**手机不桥接它们**，只开契约里
 *   列出的二十个方法，每个方法的入参都过 `mobile-wire.ts` 的手写校验。
 * - 单帧上限 64 KB（`maxPayload`，`ws` 默认是 100 MiB）、关压缩、带 `Origin` 的握手只认原生
 *   客户端（见 `verifyClient` 的注释：浏览器网页能跨源连 WebSocket，鸿蒙原生客户端清不掉
 *   Origin，用自定义握手头区分）；未认证的连接最多 8 条，**其中同一个来源地址最多 2 条**
 *   （不分来源的话一台主机就能把 8 条占满，真手机连不上——2026-11-25 审查 S1）；10 秒内没过握手
 *   就断；总连接最多 16 条；一台设备只留一条连接（重连顶掉旧的）。
 * - 每个连接的回调整体 try/catch：主进程没有 uncaughtException 兜底，一处抛错整个应用退出。
 * - 撤销立刻断：先 terminate 连接，再清这台设备的待发回复，最后落盘；每个 `await` 之后、
 *   往连接写东西之前，都复查这条连接是不是还活着。
 * - `reply` 按设备去重：10 分钟内同一个 `requestId` 回上次的结果，不再发一轮（断线重连的
 *   手机会重发）。`sessions.start` 同一套：断线重发不会在电脑上多开一条任务、多起一轮。
 *   `reply.cancel` 撤回成功后把那条换成墓碑：10 分钟内同一个 `requestId` 再
 *   `reply` 回 `conflict`，不重新排队（否则重连重发会把「撤回」又变成一次发送）。
 *   `tail.load` / `reply` / `reply.cancel` / `stop` / `unread.clear` 只认 `sessions.list` 清单里
 *   的会话（安全审查第 7 条）。
 * - `stop` 只对「在跑或有待发的」会话调 `abort`——对空闲会话调 abort 会白白拉起 agent 进程
 *   （`abort` 先 `ensure()`）。
 *
 * 诊断：有手机连着时每 10 秒记一次主进程事件循环延迟的分位数（验收要拿这个数）。
 */
import { randomBytes } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage } from "node:http";
import {
  errorReply,
  mobileNotification,
  MOBILE_CRYPTO,
  MOBILE_FRAME_MAX_BYTES,
  MOBILE_HOST_FEATURES,
  MOBILE_OUTBOUND_PLAINTEXT_MAX_BYTES,
  MOBILE_PATH,
  MOBILE_PROTOCOL_VERSION,
  okReply,
  type ClearReply,
  type HelloFrame,
  type HelloResult,
  type MobileMethod,
  type MobileNotifications,
  type MobileReply,
  type MobileRequest,
  type MobileSettings,
  type PairProveFrame,
} from "../../shared/mobile.ts";
import { isSealedFrame, parseInboundFrame, parseRequest, requestIdOf, requestIdOfFrame, type InboundFrame } from "../../shared/mobile-wire.ts";
import { SecureChannel } from "./channel.ts";
import { PairingBook } from "./pairing.ts";
import type { HostCrypto } from "./host-keys.ts";
import type { MobileCatalog } from "./summaries.ts";
import type { MobileTails } from "./tails.ts";
import type { MobileSearch } from "./search.ts";
import type { MobileStore } from "./store.ts";
import { mobileSettingsOf, toMobileDevice } from "./store.ts";
import type { ReplyQueue, ReplySubmit } from "./replies.ts";
import type { MobileTasks, StartTaskInput, StartTaskOutcome } from "./tasks.ts";
import type { MobileAttachments } from "./attachments.ts";
import type { MobileArtifacts } from "./artifacts.ts";
import type { MobileUploads, StagedUpload } from "./uploads.ts";

export interface MobileServerDeps {
  store: MobileStore;
  catalog: MobileCatalog;
  tails: MobileTails;
  search: MobileSearch;
  replies: ReplyQueue;
  /** 新建任务（`workspaces.list` / `sessions.start`）：独立冷路径，热路径不碰它 */
  tasks: MobileTasks;
  /** 会话附件（`attachments.list` / `attachments.chunk`）：只读，分片读图片 */
  attachments: MobileAttachments;
  /** 会话工作台产物（`artifacts.list` / `artifacts.chunk`）：只读，分片下载任意文件 */
  artifacts: MobileArtifacts;
  /** 新会话首轮的上传暂存（`uploads.create` / `uploads.chunk` + `sessions.start` 的 uploadIds） */
  uploads: MobileUploads;
  isRunning(sessionId: string): boolean;
  abort(sessionId: string): Promise<void>;
  setUnread(id: string, unread: null): Promise<void>;
  /** 会话 meta 变了（未读被手机清了）：广播给开着的桌面窗口 */
  metaChanged(id: string): void;
  hostName(): string;
  now(): number;
  log?(line: string): void;
  /** 配对码派生的注入：测试换轻量版（生产走 scrypt，一次 128 MiB） */
  derivePinKey?: (code: Buffer, salt: Buffer) => Promise<Buffer>;
}

/** 每台设备一张去重表：`requestId` → 首次调用的 Promise（并发重发也只开一轮） */
type DedupTable<T> = Map<string, Map<string, { at: number; outcome: Promise<T> }>>;

interface Connection {
  socket: WebSocket;
  address: string;
  channel: SecureChannel;
  /** 已过握手：这是哪台设备 */
  deviceId: string | null;
  /** 这条连接上 `pair.start` 给过的提议 id（`pair.prove` 只认它——同一个证明不能换条连接重放） */
  offeredOfferId: string | null;
  /** 这条连接上配对成功的设备 id（接下来只收它的 hello） */
  provenDeviceId: string | null;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  /** 最近一次收到任何帧（含 pong）的时刻 */
  aliveAt: number;
  /** 入站帧率（最近一秒的时间戳） */
  frames: number[];
  /** 出站令牌桶：这一秒已经发了多少字节 */
  sentBytes: number;
  sentWindowStart: number;
  /** 看清单的退订 */
  unwatchCatalog: (() => void) | null;
  /** 看尾部的退订（按会话） */
  unwatchTails: Map<string, () => void>;
  /** 关了（或被顶掉 / 撤销）之后不再写 */
  closed: boolean;
}

/** 每条连接每秒最多收几帧（契约常量） */
const FRAME_LIMIT = MOBILE_CRYPTO.maxFramesPerSecond;

/**
 * 原生客户端在握手里自报身份的请求头：只有原生 app 能加，网页 JS 加不了。
 * 鸿蒙的 WebSocket 强制带非空 Origin 且清不掉，靠这个头放行；值见下一条。
 */
const MOBILE_NATIVE_CLIENT_HEADER = "x-orbita-client";
/** 鸿蒙原生客户端（`Socket.ets` 里设的同一个值） */
const MOBILE_NATIVE_CLIENT_HARMONY = "harmony";

/** 对端的来源地址。只绑 IPv4，正常就是点分四段；个别系统把 IPv4 写成 IPv4 映射的 IPv6，按里面的 IPv4 算 */
function addressOf(request: IncomingMessage): string {
  return (request.socket.remoteAddress ?? "").replace(/^::ffff:/i, "");
}

/**
 * 一条还没认出设备的连接能不能进：全局的未认证上限，加「同一个来源地址最多占几条」。
 * `peers` 是此刻所有未认证连接的来源地址。两个上限都在契约的 `MOBILE_CRYPTO` 里。
 */
export function admitsUnauthenticated(peers: readonly string[], address: string): boolean {
  if (peers.length >= MOBILE_CRYPTO.maxUnauthenticatedConnections) return false;
  let fromAddress = 0;
  for (const peer of peers) {
    if (peer === address) fromAddress += 1;
  }
  return fromAddress < MOBILE_CRYPTO.maxUnauthenticatedConnectionsPerAddress;
}

export class MobileServer {
  private readonly deps: MobileServerDeps;
  private server: WebSocketServer | null = null;
  private pairing: PairingBook | null = null;
  private hostCryptoValue: HostCrypto | null = null;
  private readonly connections = new Set<Connection>();
  private readonly byDevice = new Map<string, Connection>();
  /** `reply` 去重：每台设备最近 10 分钟的 requestId → 首次调用的 Promise（并发重发也只开一轮） */
  private readonly replyDedup: DedupTable<ReplySubmit> = new Map();
  /** `sessions.start` 去重：同一套——同一个 requestId 10 分钟内只建一条任务 */
  private readonly startDedup: DedupTable<StartTaskOutcome> = new Map();
  private listenError: string | null = null;
  private loopMonitor: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;

  constructor(deps: MobileServerDeps) {
    this.deps = deps;
  }

  /** 配对提议簿（设置页「生成配对码」用它）；主机密钥 ensure 之后才有 */
  pairingBook(): PairingBook | null {
    return this.pairing;
  }

  /** 按设置起监听；起不来把原因记进 `listenError`（设置页如实显示），不静默换地址 */
  async start(hostCrypto: HostCrypto): Promise<void> {
    await this.stop();
    this.stopping = false;
    const state = await this.deps.store.read();
    if (!state.enabled || state.bind === null) return;
    this.pairing = new PairingBook({
      now: this.deps.now,
      hostBoxPublic: hostCrypto.publicRaw,
      derivePinKey: this.deps.derivePinKey,
    });
    this.hostCryptoValue = hostCrypto;
    this.listenError = null;

    const wss = new WebSocketServer({
      host: state.bind.address,
      port: state.bind.port,
      path: MOBILE_PATH,
      maxPayload: MOBILE_FRAME_MAX_BYTES,
      perMessageDeflate: false,
      verifyClient: (info, cb) => this.verifyClient(info, cb),
    });
    this.server = wss;
    wss.on("error", (cause: NodeJS.ErrnoException) => {
      if (this.server !== wss) return;
      // 地址不在本机（换了网络 / Tailscale 断了）、端口被占：如实记下，设置页显示
      // 设置页只显示用户的话：Node 的原文（listen EADDRINUSE: address already in use …）只进下面那行日志
      this.listenError =
        cause.code === "EADDRNOTAVAIL"
          ? "这个地址现在不在本机上"
          : cause.code === "EADDRINUSE"
            ? `端口 ${state.bind?.port} 被别的程序占着，换一个端口。`
            : "没能在这个地址和端口上接手机的连接，换一个端口或地址再试。详细原因在电脑的日志里。";
      this.deps.log?.(`[mobile] 监听失败（${state.bind?.address}:${state.bind?.port}）：${cause.message}`);
    });
    wss.on("listening", () => {
      if (this.server !== wss) return;
      this.listenError = null;
      this.deps.log?.(`[mobile] 手机服务监听中：${state.bind?.address}:${state.bind?.port}${MOBILE_PATH}`);
    });
    wss.on("connection", (socket, request) => {
      try {
        this.onConnection(socket, request);
      } catch (cause) {
        console.error("[mobile] 新连接的处理出错", cause);
        socket.terminate();
      }
    });
    // start 返回时设置页看到的就是真状态：要么已经 listening，要么 error 已记下
    await new Promise<void>((resolve) => {
      wss.once("listening", () => resolve());
      wss.once("error", () => resolve());
    });
  }

  /** 启动 / 启用失败（例如系统密钥库不可用）：设置页仍能拿到原因 */
  reportError(message: string): void {
    this.listenError = message;
  }

  /** 停监听：给每台在线手机发 `host.shutdown`，关服务器。设置里的开关不动 */
  async stop(): Promise<void> {
    this.stopping = true;
    this.listenError = null;
    this.stopLoopMonitor();
    const server = this.server;
    this.server = null;
    this.pairing?.cancel();
    this.pairing = null;
    this.hostCryptoValue = null;
    for (const conn of [...this.connections]) {
      if (conn.deviceId !== null) this.sendNotification(conn, "host.shutdown", {});
      this.terminate(conn);
    }
    this.byDevice.clear();
    if (server !== null) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // 没有连接时 close 立刻回；有连接时被 terminate 完也会回
        setTimeout(resolve, 1_000).unref?.();
      });
    }
  }

  /** 设置页用：此刻的 MobileSettings（合并落盘状态、现算的候选、监听的真实状态） */
  async settings(candidates: MobileSettings["candidates"]): Promise<MobileSettings> {
    const state = await this.deps.store.read();
    return mobileSettingsOf(state, candidates, this.server !== null && this.listenError === null, this.listenError);
  }

  /** 在线状态（设备列表用） */
  isConnected(deviceId: string): boolean {
    return this.byDevice.has(deviceId);
  }

  /**
   * 撤销一台设备（安全审查第 5 条的顺序）：先断连接（terminate，不等关闭握手），
   * 再清它排着的回复，最后落盘删记录——之后的 hello 解不开，因为表里没它了。
   */
  async revokeDevice(deviceId: string): Promise<void> {
    await this.deps.store.removeDevice(deviceId, async () => {
      // store 已先删内存：从这里开始，新 hello 与异步应答都查不到这台设备
      const conn = this.byDevice.get(deviceId);
      if (conn !== undefined) this.terminate(conn);
      this.byDevice.delete(deviceId);
      await this.deps.replies.cancelForSource(deviceId, { code: "unauthorized", message: "这台设备已被电脑忘掉" });
    });
  }

  /** 回执出口（ReplyQueue 的观察者调）：发给发起它的那台设备；不在线就丢（断线不补发） */
  notifyReply(event: "reply.sent" | "reply.failed", deviceId: string, params: MobileNotifications["reply.sent"] | MobileNotifications["reply.failed"]): void {
    const conn = this.byDevice.get(deviceId);
    if (conn === undefined) return;
    this.sendNotification(conn, event, params);
  }

  // ———————————————————— 连接生命周期 ————————————————————

  /**
   * 握手时的门槛（安全审查第 4 条）：路径、Origin、连接数上限。verifyClient 是同步回调，
   * 到 onConnection 把连接记进表之间不让出，所以这里数出来的数是准的
   */
  private verifyClient(info: { origin: string; req: IncomingMessage }, cb: (result: boolean, code?: number, message?: string) => void): void {
    // 浏览器网页能跨源连 WebSocket，所以带 Origin 的握手默认拒。
    // 例外只有鸿蒙原生客户端：@ohos.net.webSocket 会强制带上非空 Origin 且清不掉，而网页 JS
    // 无法给 WebSocket 追加自定义请求头——于是 `X-Orbita-Client: harmony` 只能由原生客户端发出，
    // 可以当作「这是原生 app、不是网页」的标记。缺这个头时行为不变：非空 Origin 一律 403。
    if (info.origin !== undefined && info.origin !== "") {
      if (info.req.headers[MOBILE_NATIVE_CLIENT_HEADER] !== MOBILE_NATIVE_CLIENT_HARMONY) {
        cb(false, 403, "Forbidden");
        return;
      }
    }
    if (this.connections.size >= MOBILE_CRYPTO.maxConnections) {
      cb(false, 503, "Too Many Connections");
      return;
    }
    const peers: string[] = [];
    for (const conn of this.connections) {
      if (conn.deviceId === null) peers.push(conn.address);
    }
    if (!admitsUnauthenticated(peers, addressOf(info.req))) {
      cb(false, 503, "Too Many Connections");
      return;
    }
    cb(true);
  }

  private onConnection(socket: WebSocket, request: IncomingMessage): void {
    const crypto = this.hostCryptoValue;
    if (crypto === null || this.stopping) {
      socket.terminate();
      return;
    }
    const address = addressOf(request);
    const conn: Connection = {
      socket,
      address,
      channel: new SecureChannel(crypto.privateKey),
      deviceId: null,
      offeredOfferId: null,
      provenDeviceId: null,
      handshakeTimer: null,
      pingTimer: null,
      aliveAt: this.deps.now(),
      frames: [],
      sentBytes: 0,
      sentWindowStart: this.deps.now(),
      unwatchCatalog: null,
      unwatchTails: new Map(),
      closed: false,
    };
    this.connections.add(conn);
    // 10 秒内没过握手就断
    conn.handshakeTimer = setTimeout(() => {
      if (conn.deviceId === null) this.terminate(conn);
    }, MOBILE_CRYPTO.handshakeTimeoutMs);

    socket.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      try {
        // 线上只认 UTF-8 JSON 文本帧；二进制没有协议含义
        if (isBinary) {
          this.terminate(conn);
          return;
        }
        this.onMessage(conn, data);
      } catch (cause) {
        // 主进程没有 uncaughtException 兜底：一处抛错整个应用退出，必须在这里接住
        console.error("[mobile] 处理一帧时出错", cause);
        this.terminate(conn);
      }
    });
    socket.on("pong", () => {
      conn.aliveAt = this.deps.now();
    });
    socket.on("close", () => this.cleanup(conn));
    socket.on("error", (cause) => {
      console.error("[mobile] 连接出错", cause);
      this.terminate(conn);
    });

    this.sendPlain(conn, conn.channel.hostHello());
  }

  private cleanup(conn: Connection): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.handshakeTimer !== null) clearTimeout(conn.handshakeTimer);
    if (conn.pingTimer !== null) clearInterval(conn.pingTimer);
    conn.unwatchCatalog?.();
    for (const sessionId of conn.unwatchTails.keys()) this.deps.catalog.noteTailUnwatched(sessionId);
    for (const unwatch of conn.unwatchTails.values()) unwatch();
    conn.unwatchTails.clear();
    this.connections.delete(conn);
    if (conn.deviceId !== null && this.byDevice.get(conn.deviceId) === conn) {
      this.byDevice.delete(conn.deviceId);
    }
    if (this.byDevice.size === 0) this.stopLoopMonitor();
  }

  private terminate(conn: Connection): void {
    this.cleanup(conn);
    conn.socket.terminate();
  }

  // ———————————————————— 帧处理 ————————————————————

  private onMessage(conn: Connection, data: Buffer | ArrayBuffer | Buffer[]): void {
    conn.aliveAt = this.deps.now();
    const now = this.deps.now();
    conn.frames = conn.frames.filter((at) => now - at < 1_000);
    conn.frames.push(now);
    if (conn.frames.length > FRAME_LIMIT) {
      this.terminate(conn);
      return;
    }
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
    const text = buf.toString("utf8");
    const parsed = parseInboundFrame(text);
    if (!parsed.ok) {
      // 明文段给一句带错误码的应答再断（手机联调时好看）；加密段的错帧直接断。
      // 应答尽量带上请求自己的 id（审查 N1）：读不出才是 0
      if (conn.deviceId === null) this.sendPlain(conn, { v: MOBILE_PROTOCOL_VERSION, id: requestIdOfFrame(text), ok: false, error: parsed.error });
      this.terminate(conn);
      return;
    }
    const frame = parsed.value;
    if (conn.deviceId === null) {
      void this.onClearFrame(conn, frame).catch((cause: unknown) => {
        console.error("[mobile] 明文帧的处理出错", cause);
        this.terminate(conn);
      });
      return;
    }
    if (isSealedFrame(frame)) {
      const plaintext = conn.channel.openInbound(frame);
      if (plaintext === null) {
        // 解不开 / 跳号 / 重号：按协议断开
        this.terminate(conn);
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(plaintext);
      } catch {
        this.sendSealed(conn, errorReply(0, "bad_request", "frame is not JSON"));
        return;
      }
      const request = parseRequest(raw);
      if (!request.ok) {
        // 形状不对的请求也带它自己的 id（审查 N1）：手机才对得上是哪一句没发成
        this.sendSealed(conn, errorReply(requestIdOf(raw), request.error.code, request.error.message));
        return;
      }
      void this.dispatch(conn, request.value).catch((cause: unknown) => {
        console.error("[mobile] 方法执行出错", cause);
        this.sendSealed(conn, errorReply(request.value.id, "internal", "电脑这边出了点错"));
      });
      return;
    }
    // 已认出设备之后再来明文帧：协议不允许，断
    this.terminate(conn);
  }

  /** 明文段的三种帧：pair.start / pair.prove / hello */
  private async onClearFrame(conn: Connection, frame: InboundFrame): Promise<void> {
    if (isSealedFrame(frame)) {
      this.terminate(conn);
      return;
    }
    if (frame.type === "pair.start") {
      if (this.pairing === null || !this.pairing.admitStart(conn.address)) {
        this.sendPlain(conn, { v: MOBILE_PROTOCOL_VERSION, id: frame.id, ok: false, error: { code: "busy", message: "配对请求太频繁了，等一分钟再来" } });
        return;
      }
      const offer = this.pairing.currentOfferWire();
      if (offer === null) {
        this.sendPlain(conn, { v: MOBILE_PROTOCOL_VERSION, id: frame.id, ok: false, error: { code: "unavailable", message: "配对码还没生成——在电脑的设置里点「生成配对码」" } });
        return;
      }
      conn.offeredOfferId = offer.offerId;
      this.sendPlain(conn, { v: MOBILE_PROTOCOL_VERSION, id: frame.id, ok: true, result: offer });
      return;
    }
    if (frame.type === "pair.prove") {
      await this.onPairProve(conn, frame);
      return;
    }
    // hello
    await this.onHello(conn, frame);
  }

  private async onPairProve(conn: Connection, frame: PairProveFrame): Promise<void> {
    const book = this.pairing;
    // 必须先发过 pair.start（同一条连接）：旁听的第三方不能拿录下的证明换条连接登记孤儿设备
    if (book === null || conn.offeredOfferId === null || conn.offeredOfferId !== frame.params.offerId) {
      this.sendPlain(conn, { v: MOBILE_PROTOCOL_VERSION, id: frame.id, ok: false, error: { code: "unauthorized", message: "先在这条连接上要配对提议" } });
      this.terminate(conn);
      return;
    }
    const deviceId = randomBytes(16).toString("hex");
    const verdict = book.prove(frame, deviceId);
    if (!verdict.ok) {
      this.sendPlain(conn, { v: MOBILE_PROTOCOL_VERSION, id: frame.id, ok: false, error: verdict.error });
      return;
    }
    await this.deps.store.addDevice({
      id: deviceId,
      name: frame.params.deviceName,
      boxPublic: verdict.deviceBoxPublic.toString("base64"),
      pairedAt: this.deps.now(),
      lastSeenAt: null,
    });
    if (conn.closed) return;
    conn.provenDeviceId = deviceId;
    const result = { deviceId, hostProof: verdict.hostProof.toString("base64"), host: { name: this.deps.hostName(), protocol: MOBILE_PROTOCOL_VERSION, features: MOBILE_HOST_FEATURES } };
    this.sendPlain(conn, { v: MOBILE_PROTOCOL_VERSION, id: frame.id, ok: true, result });
  }

  private async onHello(conn: Connection, frame: HelloFrame): Promise<void> {
    // 这条连接刚配过对：只收那台设备的 hello
    if (conn.provenDeviceId !== null && conn.provenDeviceId !== frame.d) {
      this.terminate(conn);
      return;
    }
    const device = await this.deps.store.device(frame.d);
    if (conn.closed) return;
    const body = conn.channel.acceptHello(
      frame,
      device === null ? null : { id: device.id, boxPublic: Buffer.from(device.boxPublic, "base64") },
    );
    if (body === null) {
      this.terminate(conn);
      return;
    }
    const previous = this.byDevice.get(frame.d);
    if (previous === undefined && this.byDevice.size >= MOBILE_CRYPTO.maxOnlineDevices) {
      this.terminate(conn);
      return;
    }
    conn.deviceId = frame.d;
    if (conn.handshakeTimer !== null) clearTimeout(conn.handshakeTimer);
    conn.handshakeTimer = null;
    // 一台设备只留一条连接：重连顶掉旧的（手机换了网络，旧连接多半已经半死）
    if (previous !== undefined && previous !== conn) this.terminate(previous);
    this.byDevice.set(frame.d, conn);
    void this.deps.store.touchDevice(frame.d, this.deps.now()).catch(() => undefined);
    if (body.name !== undefined) void this.deps.store.renameDevice(frame.d, body.name).catch(() => undefined);
    const reply: ClearReply<HelloResult> = {
      v: MOBILE_PROTOCOL_VERSION,
      id: frame.id,
      ok: true,
      result: { host: { name: this.deps.hostName(), protocol: MOBILE_PROTOCOL_VERSION, features: MOBILE_HOST_FEATURES }, protocol: MOBILE_PROTOCOL_VERSION },
    };
    this.sendPlain(conn, conn.channel.sealHandshakeReply(reply, frame.d));
    conn.pingTimer = setInterval(() => {
      if (this.deps.now() - conn.aliveAt > MOBILE_CRYPTO.idleTimeoutMs) {
        this.terminate(conn);
        return;
      }
      conn.socket.ping();
    }, MOBILE_CRYPTO.heartbeatMs);
    this.startLoopMonitor();
  }

  // ———————————————————— 二十个方法 ————————————————————

  private async dispatch(conn: Connection, request: MobileRequest): Promise<void> {
    const deviceId = conn.deviceId;
    if (deviceId === null) return;
    const reply = await this.runMethod(conn, deviceId, request);
    this.sendSealed(conn, reply);
  }

  private async runMethod(conn: Connection, deviceId: string, request: MobileRequest): Promise<MobileReply> {
    const id = request.id;
    switch (request.method) {
      case "ping":
        return okReply(id, { now: this.deps.now() });
      case "sessions.list": {
        if (!this.admit(deviceId, "sessions.list")) return errorReply(id, "busy", "清单刷得太勤了，两秒一次");
        const result = await this.deps.catalog.list();
        return okReply(id, result);
      }
      case "sessions.search": {
        if (!this.admit(deviceId, "sessions.search")) return errorReply(id, "busy", "搜索太勤了，一分钟六次");
        const outcome = await this.deps.search.search(request.params);
        return outcome.ok ? okReply(id, outcome.result) : errorReply(id, outcome.code, outcome.message);
      }
      case "workspaces.list": {
        if (!this.admit(deviceId, "workspaces.list")) return errorReply(id, "busy", "刷得太勤了，一分钟六次");
        return okReply(id, await this.deps.tasks.listWorkspaces());
      }
      case "sessions.start": {
        // 断线重发：10 分钟内同一个 requestId 直接回当初那条的 sessionId，不再开第二条
        const table = this.dedup(this.startDedup, deviceId);
        const seen = table.get(request.params.requestId);
        if (seen !== undefined) {
          const previous = await seen.outcome;
          return previous.ok
            ? okReply(id, { sessionId: previous.sessionId })
            : errorReply(id, previous.code, previous.message);
        }
        if (!this.admit(deviceId, "sessions.start")) return errorReply(id, "busy", "开任务太勤了，歇一分钟");
        const { text, workspaceId, uploadIds } = request.params;
        // 去重检查之后、tasks.start 之前 claim：全部存在、都属于这台设备、都已收齐才往下走。
        // claim 失败（not_found / too_large / bad_request）不落去重表，手机修好之后可以重试同一个 requestId
        let uploads: StagedUpload[] = [];
        if (uploadIds !== undefined && uploadIds.length > 0) {
          const claimed = await this.deps.uploads.claim(deviceId, uploadIds);
          if (!claimed.ok) return errorReply(id, claimed.code, claimed.message);
          uploads = claimed.uploads;
        }
        const startInput: StartTaskInput = { text };
        if (workspaceId !== undefined) startInput.workspaceId = workspaceId;
        if (uploads.length > 0) startInput.uploads = uploads;
        // Promise 在第一次调用时就进表：两帧背靠背到达也不会各开一条
        const pending = this.deps.tasks.start(startInput);
        table.set(request.params.requestId, { at: this.deps.now(), outcome: pending });
        let outcome: StartTaskOutcome;
        try {
          outcome = await pending;
        } catch (cause) {
          table.delete(request.params.requestId);
          throw cause;
        }
        if (!outcome.ok) return errorReply(id, outcome.code, outcome.message);
        // 开轮成功才丢暂存；失败保留，手机可以重试。丢失败不影响已经开起来的那一轮
        if (uploadIds !== undefined && uploadIds.length > 0) {
          try {
            await this.deps.uploads.discard(uploadIds);
          } catch (cause) {
            console.warn("[mobile] 暂存文件没删干净", cause);
          }
        }
        // 此刻 meta 可能还没落盘（settleFirstTurn 在 agent 应答之后）：让清单补标几次，
        // 不靠后续 agent 事件碰运气（2026-12-10 PR-5 验收 P2-2）
        this.deps.catalog.noteStarted(outcome.sessionId);
        return okReply(id, { sessionId: outcome.sessionId });
      }
      case "uploads.create": {
        if (!this.admit(deviceId, "uploads.create")) return errorReply(id, "busy", "开始上传太勤了，歇一分钟");
        const outcome = await this.deps.uploads.create(deviceId, request.params);
        return outcome.ok ? okReply(id, { uploadId: outcome.uploadId }) : errorReply(id, outcome.code, outcome.message);
      }
      case "uploads.chunk": {
        if (!this.admit(deviceId, "uploads.chunk")) return errorReply(id, "busy", "传得太快了，缓一下");
        const outcome = await this.deps.uploads.chunk(deviceId, request.params);
        return outcome.ok ? okReply(id, { received: outcome.received }) : errorReply(id, outcome.code, outcome.message);
      }
      case "attachments.list": {
        const sessionId = request.params.sessionId;
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        if (!this.admit(deviceId, "attachments.list")) return errorReply(id, "busy", "附件刷得太勤了，歇一分钟");
        return okReply(id, await this.deps.attachments.list(sessionId));
      }
      case "attachments.chunk": {
        const sessionId = request.params.sessionId;
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        if (!this.admit(deviceId, "attachments.chunk")) return errorReply(id, "busy", "读得太快了，缓一下");
        const outcome = await this.deps.attachments.chunk(sessionId, request.params);
        return outcome.ok ? okReply(id, outcome.result) : errorReply(id, outcome.code, outcome.message);
      }
      case "artifacts.list": {
        const sessionId = request.params.sessionId;
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        if (!this.admit(deviceId, "artifacts.list")) return errorReply(id, "busy", "产物刷得太勤了，歇一分钟");
        return okReply(id, await this.deps.artifacts.list(sessionId));
      }
      case "artifacts.chunk": {
        const sessionId = request.params.sessionId;
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        if (!this.admit(deviceId, "artifacts.chunk")) return errorReply(id, "busy", "下载得太快了，缓一下");
        const outcome = await this.deps.artifacts.chunk(sessionId, request.params);
        return outcome.ok ? okReply(id, outcome.result) : errorReply(id, outcome.code, outcome.message);
      }
      case "sessions.watch": {
        conn.unwatchCatalog ??= this.deps.catalog.subscribe((changed, removed) => {
          this.sendNotification(conn, "sessions.changed", { sessions: changed, removed });
        });
        return okReply(id, null);
      }
      case "sessions.unwatch": {
        conn.unwatchCatalog?.();
        conn.unwatchCatalog = null;
        return okReply(id, null);
      }
      case "tail.load": {
        if (!this.admit(deviceId, "tail.load")) return errorReply(id, "busy", "翻得太勤了");
        if (!this.deps.catalog.snapshotIds().has(request.params.sessionId)) {
          return errorReply(id, "not_found", "这条任务不在你的清单里");
        }
        const page = await this.deps.tails.load(request.params.sessionId, request.params.before, request.params.anchor);
        if (page === null) {
          return errorReply(
            id,
            "not_found",
            request.params.anchor === undefined ? "没找到这个位置，重新拉一次尾部" : "这条消息不在最近可读范围里，已回到最新",
          );
        }
        // 手机已经打开这条会话：本次运行的「刚跑完」不再继续算没看过（meta 未读另有 unread.clear）
        this.deps.catalog.clearSettled(request.params.sessionId);
        return okReply(id, page);
      }
      case "tail.watch": {
        const sessionId = request.params.sessionId;
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        if (!conn.unwatchTails.has(sessionId)) {
          if (conn.unwatchTails.size >= MOBILE_CRYPTO.methodLimits["tail.watch"][0]) {
            return errorReply(id, "busy", "同时看的任务太多了");
          }
          conn.unwatchTails.set(
            sessionId,
            this.deps.tails.watch(
              sessionId,
              (watchedId, rev) => {
                this.sendNotification(conn, "tail.changed", { sessionId: watchedId, rev });
              },
              // 流式增量只给这条连接（它 tail.watch 了这条会话）；旧手机不认识这个通知就忽略
              (watchedId, messageId, seq, delta) => {
                this.sendNotification(conn, "assistant.delta", { sessionId: watchedId, messageId, seq, delta });
              },
            ),
          );
          // 手机正开着这条：它这一轮跑完不标「跑完没看」
          this.deps.catalog.noteTailWatched(sessionId);
        }
        this.deps.catalog.clearSettled(sessionId);
        return okReply(id, null);
      }
      case "tail.unwatch": {
        const unwatch = conn.unwatchTails.get(request.params.sessionId);
        if (unwatch !== undefined) {
          unwatch();
          conn.unwatchTails.delete(request.params.sessionId);
          this.deps.catalog.noteTailUnwatched(request.params.sessionId);
        }
        return okReply(id, null);
      }
      case "reply": {
        const { sessionId, text, requestId } = request.params;
        // 去重（安全审查第 7 条）：断线重连的手机会重发同一条；10 分钟内回上次的结果
        const seen = this.dedup(this.replyDedup, deviceId).get(requestId);
        if (seen !== undefined) {
          const previous = await seen.outcome;
          return "error" in previous
            ? errorReply(id, previous.error.code, previous.error.message)
            : okReply(id, { queued: previous.queued, position: previous.position });
        }
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        if (!this.admit(deviceId, "reply")) return errorReply(id, "busy", "回得太勤了，歇一分钟");
        // Promise 在第一次调用时就进表：两帧背靠背到达也不会各自开一轮
        const pending = this.deps.replies.submit(sessionId, { requestId, text, source: deviceId });
        this.dedup(this.replyDedup, deviceId).set(requestId, { at: this.deps.now(), outcome: pending });
        let outcome: ReplySubmit;
        try {
          outcome = await pending;
        } catch (cause) {
          this.dedup(this.replyDedup, deviceId).delete(requestId);
          throw cause;
        }
        return "error" in outcome
          ? errorReply(id, outcome.error.code, outcome.error.message)
          : okReply(id, { queued: outcome.queued, position: outcome.position });
      }
      case "reply.cancel": {
        const { sessionId, requestId } = request.params;
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        if (!this.admit(deviceId, "reply.cancel")) return errorReply(id, "busy", "撤得太勤了，歇一分钟");
        const outcome = await this.deps.replies.cancelOne(sessionId, requestId, deviceId);
        switch (outcome) {
          case "cancelled": {
            // 墓碑：重连后手机把当初那条 reply 再发一遍时回 conflict，不能把它重新排回队列
            const tombstone: ReplySubmit = { error: { code: "conflict", message: "这条回复已经撤回了，要再发就重新发一句" } };
            this.dedup(this.replyDedup, deviceId).set(requestId, { at: this.deps.now(), outcome: Promise.resolve(tombstone) });
            return okReply(id, { cancelled: true });
          }
          case "started":
            return errorReply(id, "conflict", "这条已经在发出去了，撤不回；要停就按停止");
          case "foreign":
            return errorReply(id, "unauthorized", "这句不是你发的");
          case "unavailable":
            return errorReply(id, "unavailable", "电脑正在退出，撤不回这条了");
          case "gone":
            return okReply(id, { cancelled: false });
        }
      }
      case "stop": {
        const sessionId = request.params.sessionId;
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        // 停止 = 停当前这一轮 + 清掉手机里排的队。只对「在跑或有待发」的调 abort——
        // 对空闲会话调它会白白拉起 agent 进程（abort 先 ensure()）
        await this.deps.replies.cancel(sessionId, { code: "unavailable", message: "你按了停止，这句话没有发出去" });
        if (this.deps.isRunning(sessionId) || this.deps.replies.pendingCount(sessionId) > 0) {
          await this.deps.abort(sessionId);
        }
        return okReply(id, null);
      }
      case "unread.clear": {
        const sessionId = request.params.sessionId;
        if (!this.deps.catalog.snapshotIds().has(sessionId)) return errorReply(id, "not_found", "这条任务不在你的清单里");
        await this.deps.setUnread(sessionId, null);
        this.deps.catalog.clearSettled(sessionId);
        // 桌面窗口要是开着，让它也知道 meta 变了
        this.deps.metaChanged(sessionId);
        return okReply(id, null);
      }
    }
  }

  /** 每台设备各方法的重活限速（契约的 methodLimits） */
  private readonly methodHits = new Map<string, number[]>();

  private admit(deviceId: string, method: MobileMethod): boolean {
    const limit = MOBILE_CRYPTO.methodLimits[method as keyof typeof MOBILE_CRYPTO.methodLimits] as readonly [number, number] | undefined;
    if (limit === undefined) return true;
    const [count, windowMs] = limit;
    if (!Number.isFinite(windowMs)) return true; // tail.watch 的并发上限在 dispatch 里管
    const key = `${deviceId}${method}`;
    const now = this.deps.now();
    const hits = (this.methodHits.get(key) ?? []).filter((at) => now - at < windowMs);
    if (hits.length >= count) {
      this.methodHits.set(key, hits);
      return false;
    }
    hits.push(now);
    this.methodHits.set(key, hits);
    return true;
  }

  /** 某台设备的去重表（每台设备一张，顺手清过期的）。存的是 Promise：两帧背靠背到达也只会开一轮 */
  private dedup<T>(tables: DedupTable<T>, deviceId: string): Map<string, { at: number; outcome: Promise<T> }> {
    let table = tables.get(deviceId);
    if (table === undefined) {
      table = new Map();
      tables.set(deviceId, table);
    }
    const now = this.deps.now();
    for (const [key, entry] of table) {
      if (now - entry.at >= MOBILE_CRYPTO.replyDedupMs) table.delete(key);
    }
    return table;
  }

  // ———————————————————— 出站 ————————————————————

  private sendPlain(conn: Connection, frame: unknown): void {
    if (conn.closed || conn.socket.readyState !== conn.socket.OPEN) return;
    conn.socket.send(JSON.stringify(frame));
  }

  /** 加密段的出站：取号与密封在同一个同步函数里（`sealOutbound`），拿到就发 */
  private sendSealed(conn: Connection, payload: unknown): void {
    if (conn.closed || conn.deviceId === null) return;
    const plaintext = JSON.stringify(payload);
    const bytes = Buffer.byteLength(plaintext, "utf8");
    if (bytes > MOBILE_OUTBOUND_PLAINTEXT_MAX_BYTES) {
      console.error(`[mobile] 一帧出站的明文超了 ${MOBILE_OUTBOUND_PLAINTEXT_MAX_BYTES} 字节（${bytes}），没发`);
      return;
    }
    // 出站预算：超太多就断（安全审查第 6 条：不攒到天上去）
    const now = this.deps.now();
    if (now - conn.sentWindowStart >= 1_000) {
      conn.sentWindowStart = now;
      conn.sentBytes = 0;
    }
    conn.sentBytes += bytes;
    if (conn.sentBytes > MOBILE_CRYPTO.outboundBytesPerSecond * 2) {
      console.error("[mobile] 出站超预算，断开");
      this.terminate(conn);
      return;
    }
    if (conn.socket.readyState !== conn.socket.OPEN) return;
    conn.socket.send(JSON.stringify(conn.channel.sealOutbound(plaintext)));
  }

  private sendNotification<E extends keyof MobileNotifications>(
    conn: Connection,
    event: E,
    params: MobileNotifications[E],
  ): void {
    this.sendSealed(conn, mobileNotification(event, params));
  }

  // ———————————————————— 事件循环延迟诊断 ————————————————————

  /** 有手机连着时每 10 秒记一次主进程事件循环延迟的分位数（验收要拿这个数） */
  private startLoopMonitor(): void {
    if (this.loopTimer !== null) return;
    this.loopMonitor = monitorEventLoopDelay({ resolution: 1 });
    this.loopMonitor.enable();
    this.loopTimer = setInterval(() => {
      const histogram = this.loopMonitor;
      if (histogram === null) return;
      const toMs = (ns: number): string => (ns / 1e6).toFixed(1);
      this.deps.log?.(
        `[mobile] 主进程事件循环延迟（手机连着 ${this.byDevice.size} 台）：p50=${toMs(histogram.percentile(50))}ms p99=${toMs(histogram.percentile(99))}ms max=${toMs(histogram.max)}ms`,
      );
      histogram.reset();
    }, 10_000);
    this.loopTimer.unref?.();
  }

  private stopLoopMonitor(): void {
    if (this.loopTimer !== null) clearInterval(this.loopTimer);
    this.loopTimer = null;
    this.loopMonitor?.disable();
    this.loopMonitor = null;
  }
}
