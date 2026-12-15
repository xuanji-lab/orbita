/**
 * Viewer 的一次性 ticket + 本机回环代理（PR1-5）。
 *
 * 为什么不让内置浏览器直接打 guest 的 noVNC 端口：`msb -p` 只做端口转发，**没有鉴权**；
 * 本机上任何进程都能连。这里在宿主侧加一道一次性的门：
 *   1. `url()` 生成一张 60 秒有效、只能消费一次的 ticket；
 *   2. 首个带 `?ticket=` 的请求换成 HttpOnly cookie 并 302 到 noVNC 页面；
 *   3. 之后同一浏览器的静态资源与 WebSocket 靠 cookie 放行；没有 cookie 的一律 403。
 * 代理只监听 127.0.0.1，不碰外网；`close()` 会断掉所有在途连接（停实例时调用）。
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { cuTexts } from "./ui-language.ts";

export interface ViewerProxyOptions {
  /** guest 里 noVNC/websockify 的端口（hostfwd 到宿主回环的那个本机端口） */
  guestPort: number;
  /** ticket 有效期（毫秒）；缺省 60 秒 */
  ticketTtlMs?: number;
}

interface Ticket {
  expiresAt: number;
  cookie: string;
}

export class MicrosandboxViewerProxy {
  readonly #guestPort: number;
  readonly #ticketTtlMs: number;
  readonly #tickets = new Map<string, Ticket>();
  readonly #sockets = new Set<net.Socket>();
  #server: http.Server | null = null;
  #port: number | null = null;

  constructor(options: ViewerProxyOptions) {
    this.#guestPort = options.guestPort;
    this.#ticketTtlMs = options.ticketTtlMs ?? 60_000;
  }

  async listen(): Promise<number> {
    if (this.#server !== null) return this.#port ?? 0;
    const server = http.createServer((request, response) => this.#handleHttp(request, response));
    server.on("upgrade", (request, socket, head) => this.#handleUpgrade(request, socket as net.Socket, head));
    server.on("connection", (socket) => {
      const typed = socket as net.Socket;
      this.#sockets.add(typed);
      typed.on("close", () => this.#sockets.delete(typed));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    this.#port = typeof address === "object" && address !== null ? address.port : 0;
    this.#server = server;
    return this.#port;
  }

  /** 发一张一次性 ticket，返回交给内置浏览器的 URL 与过期时刻 */
  async issue(): Promise<{ url: string; expiresAt: number }> {
    const port = await this.listen();
    const ticket = randomBytes(24).toString("base64url");
    const cookie = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + this.#ticketTtlMs;
    this.#tickets.set(ticket, { expiresAt, cookie });
    // 顺手清掉过期项（数量很少，不需要定时器）
    for (const [key, value] of this.#tickets) {
      if (value.expiresAt <= Date.now()) this.#tickets.delete(key);
    }
    return {
      url: `http://127.0.0.1:${port}/vnc.html?autoconnect=1&resize=scale&ticket=${ticket}`,
      expiresAt,
    };
  }

  close(): void {
    const server = this.#server;
    this.#server = null;
    this.#port = null;
    this.#tickets.clear();
    this.#cookies.clear();
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    server?.close();
  }

  /** 已消费 ticket 的 cookie 集合（单浏览器会话；close 时一起清） */
  readonly #cookies = new Set<string>();

  #handleHttp(request: http.IncomingMessage, response: http.ServerResponse): void {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const ticket = url.searchParams.get("ticket");
    if (ticket !== null) {
      const entry = this.#tickets.get(ticket);
      this.#tickets.delete(ticket);
      if (entry === undefined || entry.expiresAt <= Date.now()) {
        response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        response.end(cuTexts().viewerTicketInvalid);
        return;
      }
      this.#cookies.add(entry.cookie);
      url.searchParams.delete("ticket");
      response.writeHead(302, {
        Location: `${url.pathname}${url.search}`,
        "Set-Cookie": `orbita_viewer=${entry.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200`,
      });
      response.end();
      return;
    }
    if (!this.#authorizedCookie(request)) {
      response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(cuTexts().viewerTicketRequired);
      return;
    }
    this.#proxyHttp(request, response);
  }

  #authorizedCookie(request: http.IncomingMessage): boolean {
    const token = cookieToken(request.headers.cookie ?? "");
    return token !== null && this.#cookies.has(token);
  }

  #handleUpgrade(request: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    if (!this.#authorizedCookie(request)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = net.connect(this.#guestPort, "127.0.0.1", () => {
      const lines = [`${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1`];
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined) continue;
        lines.push(`${key}: ${Array.isArray(value) ? value.join(", ") : value}`);
      }
      lines.push("", "");
      upstream.write(lines.join("\r\n"));
      if (head.length > 0) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  }

  #proxyHttp(request: http.IncomingMessage, response: http.ServerResponse): void {
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: this.#guestPort,
        path: request.url ?? "/",
        method: request.method,
        headers: request.headers,
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on("error", (cause: Error) => {
      if (!response.headersSent) response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(cuTexts().viewerUpstreamUnreachable(cause.message));
    });
    request.pipe(upstream);
  }
}

function cookieToken(cookie: string): string | null {
  const match = /(?:^|;\s*)orbita_viewer=([^;]+)/.exec(cookie);
  return match === null ? null : (match[1] ?? null);
}
