/**
 * guest 桥（scripts/microsandbox/guest/bridge.py）的 CDP 语义：真跑 python，假 Chromium。
 *
 * 为什么要在宿主侧用假 CDP 服务器测：upload 的失败根因是 **objectId 跨 WebSocket 失效**
 * （`-32000 Could not find object with given id`），download 的根因是
 * `Browser.setDownloadBehavior` 发错了 target（page target 上「接受但不生效」）。这两件事
 * 只能从「命令落在哪条连接 / 哪个 target 上」看出来，单测 provider 的字段拼装看不出来。
 *
 * 假服务器同时提供 `/json/version`（browser-level）与 `/json/list`（page），并记录每条
 * CDP 命令落在哪条 socket 上；bridge 只走真实 HTTP + 最小 WS 客户端。
 *
 * 本机没有 python 3 时 skip（Windows 上 `python3` 可能是应用商店占位符，逐个候选试）。
 */
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  get as httpGet,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const BRIDGE = path.join(REPO_ROOT, "scripts/microsandbox/guest/bridge.py");

function findPython(): string | null {
  const candidates = [process.env["ORBITA_PYTHON"], "python3", "python"].filter(
    (item): item is string => typeof item === "string" && item !== "",
  );
  for (const candidate of candidates) {
    try {
      const out = execFileSync(candidate, ["--version"], { encoding: "utf8", timeout: 10_000 });
      if (/Python 3\./.test(out)) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/** 最小 WebSocket 服务端（只够跑 CDP 的 JSON 文本帧，不处理分片与压缩） */
interface FakeSocket {
  role: "browser" | "page";
  socket: Socket;
  /** page 角色时是 target id（PAGE1 / PAGE2…），browser 角色为空串 */
  target: string;
  commands: Array<{ method: string; params: Record<string, unknown> }>;
}

interface FakePage {
  id: string;
  title: string;
  url: string;
  visible: boolean;
}

function wsAccept(key: string): string {
  // 只用于假服务器：按 RFC 6455 拼 accept
  return createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}

function wsFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const head =
    payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([head, payload]);
}

function unmask(payload: Buffer, mask: Buffer): Buffer {
  const out = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) out[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return out;
}

interface FakeCdp {
  port: number;
  server: Server;
  sockets: FakeSocket[];
  pages: FakePage[];
  browserCommands(): Array<{ method: string; params: Record<string, unknown> }>;
  pageCommands(): Array<{ method: string; params: Record<string, unknown> }>;
  /** 某个 target 的 page socket 上收到的命令（断言「这条命令落在了哪个标签」） */
  commandsOn(targetId: string): Array<{ method: string; params: Record<string, unknown> }>;
  close(): Promise<void>;
}

/** 假 Chromium：`/json/version` 给 browser-level WS，`/json/list` 给 page WS */
async function fakeCdp(options: {
  /** 收到 DOM.setFileInputFiles 后，下一次 evaluate 读到的文件名 */
  uploadedNames: string[];
  /** 收到 Browser.setDownloadBehavior 后要落的文件；null = 什么都不落 */
  downloadFile: { name: string; bytes: string } | null;
  /** 多标签 / 可见性 / 密码框（缺省：单页可见、无密码框） */
  pages?: FakePage[];
  /** 这些选择器对应密码框：`cdp-type` 的聚焦脚本会得到 blocked */
  passwordSelectors?: string[];
}): Promise<FakeCdp> {
  const sockets: FakeSocket[] = [];
  const pages: FakePage[] = options.pages ?? [
    { id: "PAGE1", title: "fake", url: "file:///tmp/fake.html", visible: true },
  ];
  const pageFor = (target: string): FakePage | undefined => pages.find((page) => page.id === target);
  const server = createServer((req, res) => {
    if (req.url === "/json/version") {
      const port = (server.address() as AddressInfo).port;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Browser: "Fake/1", webSocketDebuggerUrl: `ws://localhost:${port}/devtools/browser/fake` }));
      return;
    }
    if (req.url === "/json/list") {
      const port = (server.address() as AddressInfo).port;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          pages.map((page) => ({
            id: page.id,
            type: "page",
            title: page.title,
            url: page.url,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${page.id}`,
          })),
        ),
      );
      return;
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const url = String(req.url);
    const role: FakeSocket["role"] = url.includes("/devtools/browser/") ? "browser" : "page";
    const target = role === "page" ? (url.split("/devtools/page/")[1] ?? "") : "";
    const conn: FakeSocket = { role, socket, target, commands: [] };
    sockets.push(conn);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
    );
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const b1 = buffer[0] ?? 0;
        const b2 = buffer[1] ?? 0;
        const op = b1 & 0x0f;
        const masked = (b2 & 0x80) !== 0;
        let len = b2 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          len = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + len) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        const payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
        buffer = buffer.subarray(offset + maskLen + len);
        if (op === 8) {
          socket.end();
          return;
        }
        if (op !== 1) continue;
        const text = (mask === null ? payload : unmask(payload, mask)).toString("utf8");
        const message = JSON.parse(text) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (typeof message.method !== "string") continue;
        const params = message.params ?? {};
        conn.commands.push({ method: message.method, params });
        const reply = (result: Record<string, unknown>): void => {
          socket.write(wsFrame(JSON.stringify({ id: message.id, result })));
        };
        if (message.method === "Runtime.evaluate") {
          const expression = String(params["expression"] ?? "");
          if (expression === "document.visibilityState") {
            const page = pageFor(conn.target);
            reply({ result: { type: "string", value: page?.visible === true ? "visible" : "hidden" } });
            continue;
          }
          if (expression.includes("document.body ? document.body.innerText")) {
            reply({ result: { type: "string", value: `text-of-${conn.target}` } });
            continue;
          }
          if (expression.includes("blocked: true")) {
            const password = (options.passwordSelectors ?? []).some((selector) =>
              expression.includes(JSON.stringify(selector)),
            );
            reply({
              result: {
                type: "object",
                value: password ? { blocked: true, type: "password" } : { blocked: false, tag: "input" },
              },
            });
            continue;
          }
          if (expression.includes(".click()")) {
            reply({ result: { type: "boolean", value: true } });
          } else if (expression.includes(".files")) {
            reply({ result: { type: "object", value: options.uploadedNames } });
          } else {
            // Runtime.evaluate 的 CDP result 里包的是 RemoteObject：{result:{objectId}}
            reply({ result: { type: "object", objectId: "obj-upload-1" } });
          }
          continue;
        }
        if (message.method === "Target.activateTarget") {
          const wanted = String(params["targetId"] ?? "");
          for (const page of pages) page.visible = page.id === wanted;
          reply({});
          continue;
        }
        if (message.method === "DOM.setFileInputFiles") {
          if (params["objectId"] !== "obj-upload-1") {
            socket.write(
              wsFrame(JSON.stringify({ id: message.id, error: { code: -32000, message: "Could not find object with given id" } })),
            );
            continue;
          }
          reply({});
          continue;
        }
        if (message.method === "Browser.setDownloadBehavior") {
          reply({});
          if (options.downloadFile !== null) {
            const dir = String(params["downloadPath"] ?? "");
            setTimeout(() => {
              try {
                writeFileSync(path.join(dir, options.downloadFile?.name ?? "x.bin"), options.downloadFile?.bytes ?? "");
              } catch {
                // 目录不存在就什么都不落：这正是「files:[]」那条分支
              }
            }, 150);
          }
          continue;
        }
        reply({});
      }
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    server,
    sockets,
    pages,
    browserCommands: () => sockets.filter((entry) => entry.role === "browser").flatMap((entry) => entry.commands),
    pageCommands: () => sockets.filter((entry) => entry.role === "page").flatMap((entry) => entry.commands),
    commandsOn: (targetId) =>
      sockets.filter((entry) => entry.target === targetId).flatMap((entry) => entry.commands),
    close: () =>
      new Promise<void>((resolve) => {
        for (const entry of sockets) entry.socket.destroy();
        server.close(() => resolve());
      }),
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

interface GuestBridge {
  port: number;
  token: string;
  sessionRoot: string;
  child: ChildProcess;
  stop(): Promise<void>;
}

async function startBridge(python: string, cdpPort: number, extraEnv: Record<string, string> = {}): Promise<GuestBridge> {
  const sessionDir = mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-session-"));
  const sessionRoot = realpathSync(sessionDir);
  const runDir = mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-run-"));
  const tokenFile = path.join(runDir, "bridge.token");
  const port = await freePort();
  const child = spawn(python, [BRIDGE, "--port", String(port), "--host", "127.0.0.1"], {
    env: {
      ...process.env,
      DISPLAY: ":0",
      ORBITA_CDP_PORT: String(cdpPort),
      ORBITA_SESSION_ROOT: sessionRoot,
      ORBITA_BRIDGE_TOKEN_FILE: tokenFile,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const deadline = Date.now() + 20_000;
  let token = "";
  while (Date.now() < deadline) {
    if (existsSync(tokenFile)) {
      token = readFileSync(tokenFile, "utf8").trim();
    }
    if (token !== "") {
      try {
        const reply = await fetch(`http://127.0.0.1:${port}/health`);
        if (reply.ok) break;
      } catch {
        // 还没起来
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (token === "") throw new Error("guest 桥没有写出 token");
  return {
    port,
    token,
    sessionRoot,
    child,
    stop: async () => {
      child.kill();
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        setTimeout(() => resolve(), 3000);
      });
      rmSync(sessionRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    },
  };
}

function post(port: number, token: string, body: unknown, pathname = "/cdp"): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Content-Length": String(payload.length) },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function rawRequest(
  port: number,
  token: string,
  method: "GET" | "PUT",
  pathname: string,
  bytes?: Buffer,
): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Length": String(bytes?.length ?? 0) },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    if (bytes !== undefined) req.write(bytes);
    req.end();
  });
}

/**
 * 在**同一条 TCP 连接**上读一个 HTTP 响应（只够这个测试用：Content-Length + 明文体）。
 * 用裸 socket 而不是 http.Agent：keep-alive 复不复用要由自己掌控，不能碰运气。
 */
interface KeepAliveState {
  buffer: Buffer;
}

function readHttpResponse(
  state: KeepAliveState,
  socket: Socket,
  timeoutMs = 5000,
): Promise<{ status: number; body: string }> {
  const SEP = Buffer.from("\r\n\r\n");
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("close", onClose);
      clearTimeout(timer);
    };
    const tryParse = (): void => {
      const sep = state.buffer.indexOf(SEP);
      if (sep < 0) return;
      const head = state.buffer.subarray(0, sep).toString("latin1");
      const status = Number(head.split(" ")[1] ?? 0);
      const match = /content-length:\s*(\d+)/i.exec(head);
      const length = match === null ? 0 : Number(match[1]);
      if (state.buffer.length < sep + SEP.length + length) return;
      const body = state.buffer.subarray(sep + SEP.length, sep + SEP.length + length).toString("utf8");
      state.buffer = state.buffer.subarray(sep + SEP.length + length);
      cleanup();
      resolve({ status, body });
    };
    const onData = (chunk: Buffer): void => {
      state.buffer = Buffer.concat([state.buffer, chunk]);
      tryParse();
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("连接提前关闭（响应没读完）"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("读响应超时"));
    }, timeoutMs);
    socket.on("data", onData);
    socket.on("close", onClose);
    tryParse();
  });
}

const python = findPython();
describe("guest bridge · CDP upload / download（真 python + 假 Chromium）", { skip: python === null ? "本机没有 python 3" : false }, () => {
  let bridge: GuestBridge | null = null;
  let cdp: FakeCdp | null = null;

  before(async () => {
    if (python === null) return;
    cdp = await fakeCdp({ uploadedNames: ["payload.txt"], downloadFile: { name: "report.txt", bytes: "download-bytes" } });
    bridge = await startBridge(python, cdp.port);
  });

  after(async () => {
    await bridge?.stop();
    await cdp?.close();
    bridge = null;
    cdp = null;
  });

  it("upload：Runtime.evaluate 与 DOM.setFileInputFiles 落在同一条 WS 上（objectId 不跨连接）", async () => {
    assert.ok(bridge !== null && cdp !== null);
    const bytes = Buffer.from("upload-payload");
    const put = await rawRequest(bridge.port, bridge.token, "PUT", "/files/upload/payload.txt", bytes);
    assert.equal(put.status, 200);

    const reply = await post(bridge.port, bridge.token, {
      command: "cdp-upload",
      fields: { selector: "#file", path: path.join(bridge.sessionRoot, "upload", "payload.txt") },
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.json["ok"], true, JSON.stringify(reply.json));
    assert.deepEqual(reply.json["files"], ["payload.txt"]);

    const pageSockets = cdp.sockets.filter((entry) => entry.role === "page");
    const evaluateSockets = pageSockets.filter((entry) =>
      entry.commands.some((command) => command.method === "Runtime.evaluate"),
    );
    const setFileSockets = pageSockets.filter((entry) =>
      entry.commands.some((command) => command.method === "DOM.setFileInputFiles"),
    );
    assert.ok(evaluateSockets.length > 0);
    assert.deepEqual(
      setFileSockets.map((entry) => entry.socket),
      evaluateSockets.map((entry) => entry.socket),
      "setFileInputFiles 必须与取 objectId 的 evaluate 在同一条 socket 上",
    );
    const setFile = cdp.pageCommands().find((command) => command.method === "DOM.setFileInputFiles");
    assert.equal(setFile?.params["objectId"], "obj-upload-1");
    assert.deepEqual(setFile?.params["files"], [path.join(bridge.sessionRoot, "upload", "payload.txt")]);
  });

  it("download：Browser.setDownloadBehavior 发在 browser-level target，落点会试卷内绝对路径", async () => {
    assert.ok(bridge !== null && cdp !== null);
    const reply = await post(bridge.port, bridge.token, {
      command: "cdp-download",
      fields: { selector: "#download", dir: path.join(bridge.sessionRoot, "downloads", "run1"), timeoutMs: 5000 },
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    assert.equal(reply.json["ok"], true, JSON.stringify(reply.json));
    assert.deepEqual(reply.json["files"], ["report.txt"]);

    const setBehavior = cdp.browserCommands().find((command) => command.method === "Browser.setDownloadBehavior");
    assert.ok(setBehavior, "Browser.setDownloadBehavior 必须在 browser-level 连接上收到");
    assert.equal(
      cdp.pageCommands().some((command) => command.method === "Browser.setDownloadBehavior"),
      false,
      "page target 上收到的话就是老 bug 复发",
    );
    const downloadPath = String(setBehavior.params["downloadPath"] ?? "");
    assert.ok(path.isAbsolute(downloadPath), downloadPath);
    assert.equal(downloadPath.startsWith(bridge.sessionRoot), true, `${downloadPath} 不在 ${bridge.sessionRoot} 内`);
    assert.equal(downloadPath, path.join(bridge.sessionRoot, "downloads", "run1"));
    assert.equal(downloadPath.includes("/root/Downloads"), false);

    const fetched = await rawRequest(bridge.port, bridge.token, "GET", "/files/downloads/run1/report.txt");
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.toString("utf8"), "download-bytes");
  });

  it("download：guest 等满了还没有文件时回 files:[] + timedOut，不冒充成功", async () => {
    assert.ok(bridge !== null);
    const empty = await fakeCdp({ uploadedNames: [], downloadFile: null });
    // 换一台「什么都不落」的假 Chromium：bridge 缓存了旧连接，另起一台桥更干净
    const other = await startBridge(python ?? "python3", empty.port);
    try {
      const reply = await post(other.port, other.token, {
        command: "cdp-download",
        fields: { selector: "#download", dir: path.join(other.sessionRoot, "downloads", "none"), timeoutMs: 900 },
      });
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
      assert.equal(reply.json["ok"], true);
      assert.deepEqual(reply.json["files"], []);
      assert.equal(reply.json["timedOut"], true);
      assert.ok(Number(reply.json["waitedMs"]) >= 800);
    } finally {
      await other.stop();
      await empty.close();
    }
  });

  it("download：dir 逃出会话根 → path escape，不建目录、不点链接", async () => {
    assert.ok(bridge !== null && cdp !== null);
    const reply = await post(bridge.port, bridge.token, {
      command: "cdp-download",
      fields: { selector: "#download", dir: "../../etc", timeoutMs: 500 },
    });
    assert.equal(reply.status, 500);
    assert.match(String(reply.json["error"]), /path escape/);
  });

  it("无 token / 错 token 仍然 401（上传下载没有绕开鉴权）", async () => {
    assert.ok(bridge !== null);
      const reply = await new Promise<number>((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port: bridge?.port, path: "/files/upload/payload.txt" }, (res: IncomingMessage) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on("error", reject);
      });
    assert.equal(reply, 401);
    const wrong = await rawRequest(bridge.port, "wrong-token-000000", "GET", "/files/upload/payload.txt");
    assert.equal(wrong.status, 401);
  });
});

describe("guest bridge · 安全与输入边界（真 python）", { skip: python === null ? "本机没有 python 3" : false }, () => {
  let bridge: GuestBridge | null = null;

  before(async () => {
    if (python === null) return;
    // 屏幕尺寸走环境覆盖：测试机没有 xdotool，越界检查仍要能验
    bridge = await startBridge(python, 9222, { ORBITA_SCREEN_SIZE: "1280x800" });
  });

  after(async () => {
    await bridge?.stop();
    bridge = null;
  });

  it("/health 只回 ok + 版本：不泄漏探测工具名，也不回 Python 的 Server banner", async () => {
    assert.ok(bridge !== null);
    const reply = await fetch(`http://127.0.0.1:${bridge.port}/health`);
    const body = (await reply.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ["bridge", "ok"]);
    assert.equal(typeof body["bridge"], "string");
    assert.equal(body["display"], undefined);
    const server = reply.headers.get("server") ?? "";
    assert.equal(/python/i.test(server), false, server);
  });

  it("点击越界拒（不钳位）：xdotool 会把越界坐标钳到 (0,0)，回 ok 就是假成功", async () => {
    assert.ok(bridge !== null);
    const reply = await post(bridge.port, bridge.token, { action: "click", x: 5000, y: 5000 }, "/input");
    assert.equal(reply.json["ok"], false);
    assert.match(String(reply.json["error"]), /越界/);
    assert.deepEqual(reply.json["screen"], { width: 1280, height: 800 });
    assert.equal(reply.json["delivery"], undefined, "拒绝时不许带 delivery，免得被读成已下发");

    const inside = await post(bridge.port, bridge.token, { action: "click", x: 10, y: 10 }, "/input");
    // 测试机没有 xdotool：命令会失败，但**不该**是越界那条
    assert.equal(/越界/.test(String(inside.json["error"] ?? "")), false);
  });

  it("/exec 拒绝 PID <= 1（kill -TERM 1 会打死整个 guest 桌面栈）", async () => {
    assert.ok(bridge !== null);
    for (const script of ["kill -TERM 1", "kill -TERM 0", "kill -TERM 01"]) {
      const reply = await post(bridge.port, bridge.token, { argv: ["/bin/sh", "-c", script] }, "/exec");
      assert.equal(reply.json["ok"], false, script);
      assert.match(String(reply.json["error"]), /pid >= 2/);
    }
  });

  it("PUT 路径逃逸后同一条 keep-alive 连接上的下一个请求仍正常（不读体会变 501）", async () => {
    assert.ok(bridge !== null);
    const socket = net.connect(bridge.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    const state: KeepAliveState = { buffer: Buffer.alloc(0) };
    try {
      const body = "should-be-drained";
      socket.write(
        `PUT /files/../evil.txt HTTP/1.1\r\nHost: 127.0.0.1\r\n` +
          `Authorization: Bearer ${bridge.token}\r\nContent-Type: application/octet-stream\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: keep-alive\r\n\r\n${body}`,
      );
      const first = await readHttpResponse(state, socket);
      assert.equal(first.status, 403, first.body);
      assert.match(first.body, /path escape/);

      socket.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n");
      const second = await readHttpResponse(state, socket);
      assert.equal(second.status, 200, `同连接的下一个请求被上一个请求的请求体污染了：${second.status} ${second.body}`);
      assert.equal((JSON.parse(second.body) as Record<string, unknown>)["ok"], true);
    } finally {
      socket.destroy();
    }
  });

  it("剪贴板超限明确拒绝（不静默截断）", async () => {
    assert.ok(bridge !== null);
    const tooLong = "字".repeat(200_001);
    const reply = await post(bridge.port, bridge.token, { text: tooLong }, "/clipboard");
    assert.equal(reply.json["ok"], false);
    assert.equal(reply.json["chars"], 200_001);
    assert.match(String(reply.json["error"]), /太长/);
  });

  it("type 文本超限明确拒绝（不静默截断）", async () => {
    assert.ok(bridge !== null);
    const reply = await post(bridge.port, bridge.token, { action: "type", text: "a".repeat(200_001) }, "/input");
    assert.equal(reply.json["ok"], false);
    assert.match(String(reply.json["error"]), /太长/);
  });
});

describe("guest bridge · 密码框与标签页（真 python + 假 Chromium）", { skip: python === null ? "本机没有 python 3" : false }, () => {
  let bridge: GuestBridge | null = null;
  let cdp: FakeCdp | null = null;

  before(async () => {
    if (python === null) return;
    cdp = await fakeCdp({
      uploadedNames: [],
      downloadFile: null,
      pages: [
        { id: "PAGE1", title: "one", url: "file:///tmp/one.html", visible: true },
        { id: "PAGE2", title: "two", url: "file:///tmp/two.html", visible: false },
      ],
      passwordSelectors: ["#pw"],
    });
    // "default" 会话直接用 ORBITA_CDP_PORT 指向的假浏览器（cdp-start 之前的路）
    bridge = await startBridge(python, cdp.port);
  });

  after(async () => {
    await bridge?.stop();
    await cdp?.close();
    bridge = null;
    cdp = null;
  });

  it("cdp-type 对密码框硬拒：不聚焦、不插入任何文本", async () => {
    assert.ok(bridge !== null && cdp !== null);
    const reply = await post(bridge.port, bridge.token, {
      command: "cdp-type",
      fields: { selector: "#pw", text: "s3cret" },
    });
    assert.equal(reply.json["ok"], false, JSON.stringify(reply.json));
    assert.match(String(reply.json["error"]), /密码框/);
    assert.equal(
      cdp.pageCommands().some((command) => command.method === "Input.insertText"),
      false,
      "拒绝之后不能再往页面插文本",
    );
  });

  it("cdp-tabs：index + 数字 active；switch 之后后续命令落在新标签（不落 /json/list 第一个）", async () => {
    assert.ok(bridge !== null && cdp !== null);
    const listed = await post(bridge.port, bridge.token, { command: "cdp-tabs", fields: {} });
    assert.equal(listed.json["ok"], true, JSON.stringify(listed.json));
    const tabs = listed.json["tabs"] as Array<Record<string, unknown>>;
    assert.deepEqual(
      tabs.map((tab) => tab["index"]),
      [0, 1],
    );
    assert.equal(listed.json["active"], 0);
    assert.equal(listed.json["activeId"], "PAGE1");
    assert.deepEqual(
      tabs.map((tab) => tab["active"]),
      [true, false],
    );

    // 第二个标签不是列表第一项：旧实现切完还是从第一个 page 取 ws
    const switched = await post(bridge.port, bridge.token, {
      command: "cdp-tabs",
      fields: { op: "switch", index: 1 },
    });
    assert.equal(switched.json["ok"], true, JSON.stringify(switched.json));
    assert.equal(switched.json["active"], 1);
    assert.equal(switched.json["activeId"], "PAGE2");
    assert.equal(
      cdp.commandsOn("PAGE1").some((command) => command.method === "Target.activateTarget"),
      true,
      "activateTarget 要发给当前会话的标签，而不是 /json/list 的第一个",
    );

    const extracted = await post(bridge.port, bridge.token, { command: "cdp-extract", fields: {} });
    assert.equal(extracted.json["text"], "text-of-PAGE2");
  });

  it("cdp-tabs：index 越界明确失败，不 activate 任何标签", async () => {
    assert.ok(bridge !== null && cdp !== null);
    const before = cdp.pageCommands().filter((command) => command.method === "Target.activateTarget").length;
    const reply = await post(bridge.port, bridge.token, {
      command: "cdp-tabs",
      fields: { op: "switch", index: 9 },
    });
    assert.equal(reply.json["ok"], false);
    assert.match(String(reply.json["error"]), /越界/);
    const after = cdp.pageCommands().filter((command) => command.method === "Target.activateTarget").length;
    assert.equal(after, before);
  });
});
