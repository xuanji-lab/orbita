/**
 * 只走 TCP 的 guest 桥客户端（Windows 软件机 / AppSandbox 后端用）。
 *
 * 与 `bridge-client.ts` 的 WSB 通道分开：
 *   - 这里**只**跑一行一条 JSON 的 TCP 协议（hello 握手 → {id,command,fields} → {id,resp,jpegBase64?}）；
 *   - 不做文件协议回退、不读 out 目录、不改 WSB 的探活逻辑；
 *   - 连接经宿主 OpenSSH `-L` 隧道转到 guest 的 127.0.0.1 端口（见 windows-vm-bridge.ts）。
 *
 * 错误分类（调用方按它决定能不能重试）：
 *   undispatched  没发出去（连不上 / 握手被拒 / 写失败）→ 可安全重试
 *   timeout       已经发出但没等到回执 → 不许重放（一次点击不能变两下）
 *   closed        发出后连接断开 / 回执畸形
 *   rejected      桥明确回了 ok:false（文本走了 guestErrorText 映射；delivery 原样带出）
 * 断线重连只发生在**发送之前**（连接已断或首次写失败且还没写进去），最多一次。
 */
import { connect, type Socket } from "node:net";
import {
  BRIDGE_TCP_CONNECT_TIMEOUT_MS,
  bridgeTcpHello,
  computerUseGuestCommands,
  computerUseGuestTimeoutMs,
  parseComputerUseDelivery,
  type ComputerUseDelivery,
} from "../../shared/computer-use.ts";
import { guestErrorText } from "./bridge-error-text.ts";
import { cuLanguage, cuTexts } from "./ui-language.ts";
import { guestTimeoutMessage } from "./bridge-client.ts";

export type GuestBridgeTcpErrorKind = "undispatched" | "timeout" | "closed" | "rejected";

export class GuestBridgeTcpError extends Error {
  readonly kind: GuestBridgeTcpErrorKind;
  readonly delivery: ComputerUseDelivery | undefined;

  constructor(kind: GuestBridgeTcpErrorKind, message: string, delivery?: ComputerUseDelivery) {
    super(message);
    this.name = "GuestBridgeTcpError";
    this.kind = kind;
    this.delivery = delivery;
  }
}

export interface GuestBridgeTcpTarget {
  host: string;
  port: number;
  token: string;
}

export interface GuestBridgeTcpReply {
  resp: Record<string, unknown>;
  jpeg: Uint8Array | undefined;
}

export interface GuestBridgeTcpOptions extends GuestBridgeTcpTarget {
  connectTimeoutMs?: number;
  defaultTimeoutMs?: number;
  /** 发送前发现连接已断时的重连等待（测试用 0） */
  reconnectDelayMs?: number;
}

/** provider 只依赖这一小份接口（测试可注入假客户端） */
export interface GuestBridgeTcpClientLike {
  connect(): Promise<void>;
  request(
    command: string,
    fields?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<GuestBridgeTcpReply>;
  ping(timeoutMs?: number): Promise<void>;
  close(): void;
  isConnected(): boolean;
}

interface PendingRequest {
  resolve: (reply: GuestBridgeTcpReply) => void;
  reject: (cause: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_BUFFER_CHARS = 16 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeJpeg(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  try {
    return new Uint8Array(Buffer.from(value, "base64"));
  } catch {
    return undefined;
  }
}

export class GuestBridgeTcpClient implements GuestBridgeTcpClientLike {
  private readonly host: string;
  private readonly port: number;
  private readonly token: string;
  private readonly connectTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly reconnectDelayMs: number;
  private socket: Socket | null = null;
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 0;
  private buffer = "";
  private helloWaiter: {
    resolve: (message: Record<string, unknown>) => void;
    reject: (cause: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private closedReason: string | null = null;
  private log: (message: string) => void;

  constructor(options: GuestBridgeTcpOptions & { log?: (message: string) => void }) {
    this.host = options.host;
    this.port = options.port;
    this.token = options.token;
    this.connectTimeoutMs = options.connectTimeoutMs ?? BRIDGE_TCP_CONNECT_TIMEOUT_MS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 45_000;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 0;
    this.log = options.log ?? (() => undefined);
  }

  isConnected(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  connect(): Promise<void> {
    if (this.isConnected()) return Promise.resolve();
    if (this.connectPromise !== null) return this.connectPromise;
    this.connectPromise = this.openConnection().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async openConnection(): Promise<void> {
    this.dropSocketState(cuTexts().tcpClosed);
    this.buffer = "";
    this.closedReason = null;
    if (this.host.trim() === "" || !Number.isInteger(this.port) || this.port <= 0 || this.port > 65535) {
      throw new GuestBridgeTcpError("undispatched", cuTexts().tcpNoAddresses);
    }
    if (this.token === "") {
      throw new GuestBridgeTcpError("undispatched", cuTexts().tcpHelloFail);
    }
    const socket = connect({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (cause: Error) => {
      if (this.socket === socket) this.failConnection(cuTexts().tcpConnectError(cause.message));
    });
    socket.on("close", () => {
      if (this.socket === socket) this.failConnection(cuTexts().tcpClosed);
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new GuestBridgeTcpError("undispatched", cuTexts().tcpConnectTimeout(this.connectTimeoutMs)));
      }, this.connectTimeoutMs);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (cause: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const code = (cause as Error & { code?: string }).code ?? cause.message;
        reject(new GuestBridgeTcpError("undispatched", cuTexts().tcpConnectFailed(code)));
      });
    });

    // 握手：首行 hello + token，等 hello-ok
    const hello = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.helloWaiter === null) return;
        this.helloWaiter = null;
        reject(new GuestBridgeTcpError("undispatched", cuTexts().tcpHelloTimeout(this.connectTimeoutMs)));
      }, this.connectTimeoutMs);
      this.helloWaiter = { resolve, reject, timer };
    });
    try {
      socket.write(`${JSON.stringify({ t: bridgeTcpHello.type, token: this.token })}\n`);
    } catch (cause: unknown) {
      this.failConnection(cuTexts().tcpWriteFailed);
      throw new GuestBridgeTcpError("undispatched", cause instanceof Error ? cause.message : String(cause));
    }
    let message: Record<string, unknown>;
    try {
      message = await hello;
    } catch (cause: unknown) {
      this.closeSocket();
      throw cause instanceof GuestBridgeTcpError
        ? cause
        : new GuestBridgeTcpError("undispatched", cause instanceof Error ? cause.message : String(cause));
    }
    const type = message["t"];
    if (type !== bridgeTcpHello.ok) {
      this.closeSocket();
      const why =
        type === bridgeTcpHello.fail ? cuTexts().tcpHelloFail : cuTexts().tcpHelloUnexpected(String(type));
      throw new GuestBridgeTcpError("undispatched", why);
    }
    this.connected = true;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const at = this.buffer.indexOf("\n");
      if (at < 0) break;
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (line !== "") this.onLine(line);
    }
    if (this.buffer.length > MAX_BUFFER_CHARS) {
      this.failConnection(cuTexts().tcpFrameTooLarge);
      this.closeSocket();
    }
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    if (typeof parsed["id"] === "number") {
      const id = parsed["id"];
      const wait = this.pending.get(id);
      if (wait === undefined) return;
      this.pending.delete(id);
      clearTimeout(wait.timer);
      const respRaw = parsed["resp"];
      if (!isRecord(respRaw) || typeof respRaw["ok"] !== "boolean") {
        wait.reject(new GuestBridgeTcpError("closed", cuTexts().tcpReplyMalformed));
        return;
      }
      const resp = respRaw;
      const jpeg = decodeJpeg(parsed["jpegBase64"]);
      if (resp["ok"] === false) {
        const rawError = typeof resp["error"] === "string" ? resp["error"] : cuTexts().bridgeNoReason;
        const message = guestErrorText(rawError, cuLanguage());
        const delivery = parseComputerUseDelivery(resp["delivery"]);
        wait.reject(new GuestBridgeTcpError("rejected", message, delivery));
        return;
      }
      wait.resolve({ resp, jpeg });
      return;
    }
    const hello = this.helloWaiter;
    if (hello !== null) {
      this.helloWaiter = null;
      clearTimeout(hello.timer);
      hello.resolve(parsed);
    }
  }

  async request(
    command: string,
    fields: Record<string, unknown> = {},
    timeoutMs: number = computerUseGuestTimeoutMs(command),
  ): Promise<GuestBridgeTcpReply> {
    let reconnectUsed = false;
    for (;;) {
      try {
        await this.connect();
      } catch (cause: unknown) {
        if (!reconnectUsed) {
          reconnectUsed = true;
          this.closeSocket();
          await sleep(this.reconnectDelayMs);
          continue;
        }
        if (cause instanceof GuestBridgeTcpError) throw cause;
        throw new GuestBridgeTcpError(
          "undispatched",
          cause instanceof Error ? cause.message : String(cause),
        );
      }
      const socket = this.socket;
      if (socket === null || !this.isConnected()) {
        if (!reconnectUsed) {
          reconnectUsed = true;
          this.closeSocket();
          await sleep(this.reconnectDelayMs);
          continue;
        }
        throw new GuestBridgeTcpError("undispatched", cuTexts().tcpClosed);
      }
      const id = (this.nextId += 1);
      return await new Promise<GuestBridgeTcpReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          this.log(`TCP 命令 ${command} 超时（${timeoutMs}ms）`);
          reject(new GuestBridgeTcpError("timeout", guestTimeoutMessage(command, timeoutMs)));
          this.closeSocket();
        }, timeoutMs);
        this.pending.set(id, { resolve, reject, timer });
        try {
          socket.write(`${JSON.stringify({ id, command, fields })}\n`);
        } catch (cause: unknown) {
          this.pending.delete(id);
          clearTimeout(timer);
          const error = new GuestBridgeTcpError(
            "undispatched",
            cause instanceof Error ? cause.message : String(cause),
          );
          this.closeSocket();
          reject(error);
        }
      });
    }
  }

  async ping(timeoutMs: number = this.connectTimeoutMs): Promise<void> {
    const reply = await this.request(computerUseGuestCommands.ping, {}, timeoutMs);
    if (reply.resp["ok"] !== true) throw new GuestBridgeTcpError("closed", cuTexts().bridgePingShape);
  }

  close(): void {
    this.dropSocketState(cuTexts().tcpClientClosed);
    this.closeSocket();
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    if (socket !== null) {
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {
        // 已经断了
      }
      socket.on("error", () => undefined);
    }
    this.failConnection(cuTexts().tcpClientClosed);
  }

  private dropSocketState(reason: string): void {
    this.failConnection(reason);
  }

  private failConnection(reason: string): void {
    if (this.closedReason === null) this.closedReason = reason;
    this.connected = false;
    for (const [id, wait] of [...this.pending]) {
      this.pending.delete(id);
      clearTimeout(wait.timer);
      wait.reject(new GuestBridgeTcpError("closed", reason));
    }
    const hello = this.helloWaiter;
    if (hello !== null) {
      this.helloWaiter = null;
      clearTimeout(hello.timer);
      hello.reject(new GuestBridgeTcpError("undispatched", reason));
    }
  }
}
