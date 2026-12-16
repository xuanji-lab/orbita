/**
 * 宿主 → guest 最小 bridge 的 HTTP 客户端。只走 127.0.0.1:<hostfwd>，不碰外网。
 *
 * 鉴权：guest 桥每次启动现生成一个随机 token（`/tmp/orbita-run/bridge.token`），
 * provider 用 `msb exec cat` 读到后交给这里；除 `/health`（只回版本）外，所有端点都要求
 * `Authorization: Bearer <token>`。token 不是固定值，也不进仓库。
 *
 * 回执纪律：这里只搬字节与 JSON，**不解释**业务结果；provider 按 endpoint 的契约读字段。
 * 所有请求都有超时（截图 30s、其它 15s），失败回带状态码/原因的结构，不抛「成功」。
 * `cdp-download` 这类要等 guest 落盘的命令由调用方给更长的 `timeoutMs`（45s > guest 的 30s）。
 */
import http from "node:http";
import { cuTexts } from "./ui-language.ts";

export type BridgeReply<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; status: number | null; error: string };

export interface BridgeClientOptions {
  port: number;
  host?: string;
  /** guest 桥启动时生成的鉴权 token（provider 从 guest 读到后传入） */
  token: string;
  timeoutMs?: number;
}

export class MicrosandboxBridgeClient {
  readonly port: number;
  readonly host: string;
  readonly #token: string;
  readonly #timeoutMs: number;

  constructor(options: BridgeClientOptions) {
    this.port = options.port;
    this.host = options.host ?? "127.0.0.1";
    this.#token = options.token;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async health(): Promise<BridgeReply<Record<string, unknown>>> {
    return this.json("GET", "/health");
  }

  /**
   * 整桌面截图。`maxWidth` 由 guest 缩小（宿主没有图像库）：回执里 `width/height` 是
   * 回图尺寸，`nativeWidth/nativeHeight` 是物理屏尺寸——两套尺寸不能混用。
   */
  async screenshot(maxWidth?: number): Promise<BridgeReply<Record<string, unknown>>> {
    const query =
      typeof maxWidth === "number" && Number.isFinite(maxWidth) && maxWidth > 0
        ? `?maxWidth=${Math.round(maxWidth)}`
        : "";
    return this.json("GET", `/screenshot${query}`, undefined, 30_000);
  }

  async input(body: Record<string, unknown>): Promise<BridgeReply<Record<string, unknown>>> {
    return this.json("POST", "/input", body);
  }

  async windows(): Promise<BridgeReply<Record<string, unknown>>> {
    return this.json("GET", "/windows");
  }

  /** `cdp-*` 语义命令的统一入口（bridge 内部做 WS 往返，宿主只收一个扁平回执）。
   *
   * `timeoutMs` 必须**大于** guest 端愿意等的时间：`cdp-download` 在 guest 里会等文件落盘
   * （默认 30 s），宿主如果还用默认 15 s，会先超时、拿不到那份「等到了没有」的回执。
   */
  async cdp(
    command: string,
    fields: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<BridgeReply<Record<string, unknown>>> {
    return this.json("POST", "/cdp", { command, fields }, timeoutMs);
  }

  /** `sandbox_upload` 的字节进 guest（相对会话根的 `upload/<name>`） */
  async filesPut(relativePath: string, data: Uint8Array): Promise<BridgeReply<Record<string, unknown>>> {
    return this.request("PUT", `/files/${encodePath(relativePath)}`, Buffer.from(data), 30_000);
  }

  /** `sandbox_download` 的字节出 guest（相对会话根的 `downloads/<dir>/<name>`） */
  async filesGet(relativePath: string): Promise<BridgeReply<Buffer>> {
    return this.request("GET", `/files/${encodePath(relativePath)}`, undefined, 30_000);
  }

  async exec(body: { argv: string[]; timeoutMs?: number }): Promise<BridgeReply<Record<string, unknown>>> {
    return this.json("POST", "/exec", body, 60_000);
  }

  json(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<BridgeReply<Record<string, unknown>>> {
    return this.request(method, path, body === undefined ? undefined : Buffer.from(JSON.stringify(body)), timeoutMs);
  }

  request<T extends Record<string, unknown> | Buffer>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: Buffer,
    timeoutMs?: number,
  ): Promise<BridgeReply<T>> {
    const timeout = timeoutMs ?? this.#timeoutMs;
    return new Promise((resolve) => {
      let settled = false;
      const done = (reply: BridgeReply<T>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(reply);
      };
      const request = http.request(
        {
          host: this.host,
          port: this.port,
          path,
          method,
          headers: {
            Authorization: `Bearer ${this.#token}`,
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/octet-stream", "Content-Length": String(body.length) }),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const raw = Buffer.concat(chunks);
            const status = response.statusCode ?? 0;
            if (path.startsWith("/files/") && !path.includes("?json=1")) {
              if (status >= 200 && status < 300) done({ ok: true, status, body: raw as T });
              else done({ ok: false, status, error: raw.toString("utf8").slice(0, 500) });
              return;
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw.toString("utf8") || "{}");
            } catch {
              done({ ok: false, status, error: cuTexts().msbBridgeNotJson(status, raw.toString("utf8").slice(0, 200)) });
              return;
            }
            const record = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
            if (status >= 200 && status < 300) done({ ok: true, status, body: record as T });
            else done({ ok: false, status, error: String(record["error"] ?? `HTTP ${status}`) });
          });
          response.on("error", (cause: Error) => done({ ok: false, status: null, error: cause.message }));
        },
      );
      request.on("error", (cause: Error) => done({ ok: false, status: null, error: cause.message }));
      const timer = setTimeout(() => {
        request.destroy(new Error(cuTexts().msbBridgeHttpTimeout(timeout)));
        done({ ok: false, status: null, error: cuTexts().msbBridgeHttpTimeout(timeout) });
      }, timeout);
      if (body !== undefined) request.write(body);
      request.end();
    });
  }
}

/** 路径段编码：保留 `/`，其余逐段 encodeURIComponent（不把 `..` 藏起来，bridge 自己校验） */
function encodePath(relativePath: string): string {
  return relativePath
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}
