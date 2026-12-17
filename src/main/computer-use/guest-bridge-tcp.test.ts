/**
 * GuestBridgeTcpClient：用本地假 guest（net.createServer）验行协议握手、命令往返、
 * 内联 JPEG、拒绝/超时/断线错误分类，以及发送前断线一次重连。
 */
import assert from "node:assert/strict";
import net from "node:net";
import { afterEach, describe, it } from "node:test";
import { GuestBridgeTcpClient, GuestBridgeTcpError } from "./guest-bridge-tcp.ts";

interface FakeGuest {
  port: number;
  connections: number;
  requests: Array<{ command: string; fields: Record<string, unknown>; id: number }>;
  close(): Promise<void>;
}

type GuestHandler = (context: {
  command: string;
  fields: Record<string, unknown>;
  id: number;
  socket: net.Socket;
  connectionIndex: number;
  write: (line: string) => void;
}) => void;

const servers: FakeGuest[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.close();
  }
});

async function startFakeGuest(options: {
  token?: string;
  handler?: GuestHandler;
  helloFail?: boolean;
  closeAfterFirstReply?: boolean;
} = {}): Promise<FakeGuest> {
  const token = options.token ?? "tok-123";
  let connections = 0;
  const requests: FakeGuest["requests"] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections += 1;
    const connectionIndex = connections;
    sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    let authenticated = false;
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (message["t"] === "hello") {
          if (options.helloFail === true || message["token"] !== token) {
            socket.write(`${JSON.stringify({ t: "hello-fail" })}\n`);
            socket.end();
            return;
          }
          authenticated = true;
          socket.write(`${JSON.stringify({ t: "hello-ok" })}\n`);
          continue;
        }
        if (!authenticated) return;
        const id = typeof message["id"] === "number" ? message["id"] : 0;
        const command = typeof message["command"] === "string" ? message["command"] : "";
        const fields = (message["fields"] as Record<string, unknown> | undefined) ?? {};
        requests.push({ command, fields, id });
        const write = (out: string): void => {
          socket.write(`${out}\n`);
          if (options.closeAfterFirstReply === true && connectionIndex === 1) {
            socket.end();
          }
        };
        const handler = options.handler;
        if (handler === undefined) {
          write(JSON.stringify({ id, resp: { ok: true, echo: command } }));
        } else {
          handler({ command, fields, id, socket, connectionIndex, write });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const guest: FakeGuest = {
    port: address.port,
    get connections() {
      return connections;
    },
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
  servers.push(guest);
  return guest;
}

async function expectTcpError(
  action: () => Promise<unknown>,
  kind: GuestBridgeTcpError["kind"],
): Promise<GuestBridgeTcpError> {
  let caught: unknown = null;
  try {
    await action();
  } catch (cause: unknown) {
    caught = cause;
  }
  assert.ok(caught instanceof GuestBridgeTcpError, `expected GuestBridgeTcpError, got ${String(caught)}`);
  assert.equal(caught.kind, kind);
  return caught;
}

describe("GuestBridgeTcpClient", () => {
  it("握手 + 命令往返 + 内联 JPEG 解码", async () => {
    const guest = await startFakeGuest({
      handler: ({ command, fields, id, write }) => {
        if (command === "screenshot") {
          write(
            JSON.stringify({
              id,
              resp: { ok: true, width: 2, height: 2, nativeWidth: 4, nativeHeight: 4, jpeg: "tcp-000001.jpg" },
              jpegBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
            }),
          );
          return;
        }
        write(JSON.stringify({ id, resp: { ok: true, fields } }));
      },
    });
    const client = new GuestBridgeTcpClient({ host: "127.0.0.1", port: guest.port, token: "tok-123" });
    await client.connect();
    assert.equal(client.isConnected(), true);
    const pinged = await client.request("ping", {});
    assert.deepEqual(pinged.resp, { ok: true, fields: {} });
    const shot = await client.request("screenshot", { maxWidth: 320 });
    assert.deepEqual(shot.jpeg, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    assert.equal(shot.resp["width"], 2);
    assert.deepEqual(
      guest.requests.map((request) => request.command),
      ["ping", "screenshot"],
    );
    await client.ping(1000);
    client.close();
    assert.equal(client.isConnected(), false);
  });

  it("令牌不符 / hello-fail：undispatched，错误里不泄露 token", async () => {
    const guest = await startFakeGuest({ token: "right-token" });
    const client = new GuestBridgeTcpClient({
      host: "127.0.0.1",
      port: guest.port,
      token: "wrong-token",
      connectTimeoutMs: 500,
    });
    const error = await expectTcpError(() => client.request("ping", {}), "undispatched");
    assert.match(error.message, /hello-fail|令牌不符/);
    assert.ok(!error.message.includes("wrong-token"));
  });

  it("桥明确拒绝：kind=rejected，透传 delivery 与 guestErrorText 映射", async () => {
    const guest = await startFakeGuest({
      handler: ({ id, write }) => {
        write(
          JSON.stringify({
            id,
            resp: {
              ok: false,
              error: "剪贴板文本超过上限（10000 字符，实为 10001 字符）：未读取或写入，请缩短后再试",
              delivery: "refused",
            },
          }),
        );
      },
    });
    const client = new GuestBridgeTcpClient({ host: "127.0.0.1", port: guest.port, token: "tok-123" });
    const error = await expectTcpError(() => client.request("clipboard-set", { text: "x" }), "rejected");
    assert.match(error.message, /超过上限/);
    assert.equal(error.delivery, "refused");
    client.close();
  });

  it("超时：kind=timeout，消息带命令超时", async () => {
    const guest = await startFakeGuest({
      handler: () => {
        // 不回
      },
    });
    const client = new GuestBridgeTcpClient({ host: "127.0.0.1", port: guest.port, token: "tok-123" });
    const error = await expectTcpError(() => client.request("screenshot", {}, 30), "timeout");
    assert.match(error.message, /30ms|超时/);
    assert.equal(client.isConnected(), false);
  });

  it("发出后连接断开：kind=closed（绝不重放）", async () => {
    const guest = await startFakeGuest({
      handler: ({ socket }) => {
        socket.destroy();
      },
    });
    const client = new GuestBridgeTcpClient({ host: "127.0.0.1", port: guest.port, token: "tok-123" });
    await expectTcpError(() => client.request("click", { x: 1, y: 2 }, 1000), "closed");
    assert.equal(guest.requests.length, 1, "断线后不许重放已发出的命令");
  });

  it("发送前连接已断：下一条请求自动重连一次", async () => {
    const guest = await startFakeGuest({ closeAfterFirstReply: true });
    const client = new GuestBridgeTcpClient({
      host: "127.0.0.1",
      port: guest.port,
      token: "tok-123",
      reconnectDelayMs: 5,
    });
    const first = await client.request("ping", {});
    assert.equal(first.resp["echo"], "ping");
    // 等服务端把第一条连接关掉
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(client.isConnected(), false);
    const second = await client.request("ping", { after: true });
    assert.equal(second.resp["echo"], "ping");
    assert.equal(guest.connections, 2, "第二次请求应重连一次");
    client.close();
  });

  it("连不上：undispatched（先拿到端口再关掉 server）", async () => {
    const guest = await startFakeGuest();
    const port = guest.port;
    await guest.close();
    servers.splice(servers.indexOf(guest), 1);
    const client = new GuestBridgeTcpClient({
      host: "127.0.0.1",
      port,
      token: "tok-123",
      connectTimeoutMs: 200,
    });
    await expectTcpError(() => client.request("ping", {}, 200), "undispatched");
  });

  it("回执畸形（缺 resp / ok）：kind=closed", async () => {
    const guest = await startFakeGuest({
      handler: ({ id, write }) => {
        write(JSON.stringify({ id, resp: { noOk: true } }));
      },
    });
    const client = new GuestBridgeTcpClient({ host: "127.0.0.1", port: guest.port, token: "tok-123" });
    await expectTcpError(() => client.request("ping", {}, 1000), "closed");
  });
});
