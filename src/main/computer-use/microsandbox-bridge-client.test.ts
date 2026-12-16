/**
 * 宿主侧 bridge 客户端：真实 HTTP 往返（127.0.0.1 临时端口），不 mock http。
 *
 * 钉住三件事：
 *   1. 每个请求都带 `Authorization: Bearer <token>`（guest 桥除 /health 外都要求它）；
 *   2. 401 是失败回执，不是「成功但空数据」；
 *   3. `/files/*` 的字节原样往返（upload/download 靠它搬文件）。
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { MicrosandboxBridgeClient } from "./microsandbox-bridge-client.ts";

const TOKEN = "test-token-0123456789abcdef";

interface Fixture {
  port: number;
  close: () => Promise<void>;
  requests: Array<{ method: string; path: string; authorization: string }>;
}

function fixture(options: { cdpDelayMs?: number } = {}): Promise<Fixture> {
  const requests: Array<{ method: string; path: string; authorization: string }> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/";
    const authorization = String(request.headers.authorization ?? "");
    requests.push({ method: request.method ?? "", path, authorization });
    if (path === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true, bridge: "0.3.0-p1" }));
      return;
    }
    if (authorization !== `Bearer ${TOKEN}`) {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return;
    }
    if (path === "/cdp" && options.cdpDelayMs !== undefined) {
      // cdp-download 在 guest 里会等 30 s；这里只验「宿主那份超时真的按调用方给的值算」
      setTimeout(() => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: true, files: ["late.txt"] }));
      }, options.cdpDelayMs);
      return;
    }
    if (request.method === "PUT" && path.startsWith("/files/")) {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: true, bytes: Buffer.concat(chunks).length }));
      });
      return;
    }
    if (request.method === "GET" && path === "/files/upload/a.txt") {
      response.writeHead(200, { "Content-Type": "application/octet-stream" });
      response.end(Buffer.from("file-bytes"));
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: true, width: 1, height: 1 }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        port: address.port,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe("MicrosandboxBridgeClient", () => {
  it("每个请求都带 Bearer token；/files 字节原样往返", async () => {
    const fx = await fixture();
    const client = new MicrosandboxBridgeClient({ port: fx.port, token: TOKEN });
    try {
      const health = await client.health();
      assert.equal(health.ok, true);
      const shot = await client.screenshot();
      assert.equal(shot.ok, true);

      const put = await client.filesPut("upload/a.txt", new Uint8Array([1, 2, 3, 4]));
      assert.equal(put.ok, true);
      const get = await client.filesGet("upload/a.txt");
      assert.equal(get.ok, true);
      if (get.ok) assert.equal(get.body.toString("utf8"), "file-bytes");

      assert.equal(fx.requests.length, 4);
      for (const request of fx.requests) {
        assert.equal(request.authorization, `Bearer ${TOKEN}`, `${request.method} ${request.path}`);
      }
      assert.ok(fx.requests.some((request) => request.path === "/files/upload/a.txt"));
    } finally {
      await fx.close();
    }
  });

  it("截图带上 maxWidth 查询参数（缩放发生在 guest 里）：缺省时不带，带了就是整数", async () => {
    const fx = await fixture();
    const client = new MicrosandboxBridgeClient({ port: fx.port, token: TOKEN });
    try {
      await client.screenshot();
      await client.screenshot(640);
      const shotPaths = fx.requests.filter((request) => request.path.startsWith("/screenshot"));
      assert.deepEqual(
        shotPaths.map((request) => request.path),
        ["/screenshot", "/screenshot?maxWidth=640"],
      );
    } finally {
      await fx.close();
    }
  });

  it("cdp 的超时按调用方给的值算：45 s > guest 30 s 那一格不是摆设", async () => {
    const fx = await fixture({ cdpDelayMs: 500 });
    const client = new MicrosandboxBridgeClient({ port: fx.port, token: TOKEN });
    try {
      const tooShort = await client.cdp("cdp-download", {}, 100);
      assert.equal(tooShort.ok, false);
      if (!tooShort.ok) assert.match(tooShort.error, /100 ms/);

      const long = await client.cdp("cdp-download", {}, 5_000);
      assert.equal(long.ok, true);
      assert.deepEqual(long.ok ? long.body["files"] : null, ["late.txt"]);
    } finally {
      await fx.close();
    }
  });

  it("token 不对时 401 是失败回执（不回假成功）", async () => {
    const fx = await fixture();
    const client = new MicrosandboxBridgeClient({ port: fx.port, token: "wrong-token-000000" });
    try {
      const shot = await client.screenshot();
      assert.equal(shot.ok, false);
      if (!shot.ok) {
        assert.equal(shot.status, 401);
        assert.match(shot.error, /unauthorized/);
      }
    } finally {
      await fx.close();
    }
  });
});
