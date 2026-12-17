/**
 * AppSandbox HTTP 客户端：用本地假 HTTP server 验路径 / 方法 / body / Bearer / 超时 /
 * 401 重读 host.json / 错误只回 code+facts 且不泄露 token。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AppsandboxClient,
  AppsandboxClientError,
  appsandboxHostJsonPath,
  type AppsandboxFetch,
  type AppsandboxFetchResponse,
} from "./appsandbox-client.ts";

interface RecordedRequest {
  method: string;
  url: string;
  auth: string;
  body: string;
}

interface FakeServer {
  port: number;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

type Handler = (
  req: RecordedRequest,
  res: http.ServerResponse,
) => void | Promise<void>;

async function startServer(handler: Handler): Promise<FakeServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        auth: typeof req.headers.authorization === "string" ? req.headers.authorization : "",
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);
      void Promise.resolve(handler(recorded, res)).catch((cause: unknown) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "test_handler", message: String(cause) } }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function writeHostJson(dir: string, port: number, token: string, version = "0.1.15"): string {
  const file = path.join(dir, "host.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      endpoint: `http://127.0.0.1:${port}`,
      port,
      token,
      pid: 1234,
      version,
      apiVersion: "v1",
      mcpEndpoint: `http://127.0.0.1:${port}/mcp`,
      mcpTransport: "streamable-http",
    }),
  );
  return file;
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "orbita-asb-client-"));
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const servers: FakeServer[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.close();
  }
});

describe("appsandbox-client：host.json 与请求契约", () => {
  it("默认路径遵循 ProgramData（Windows 大小写两种写法都认）", () => {
    assert.equal(
      appsandboxHostJsonPath({ env: { ProgramData: "D:\\PD" } }),
      path.join("D:\\PD", "AppSandbox", "host.json"),
    );
    assert.equal(
      appsandboxHostJsonPath({ env: { PROGRAMDATA: "E:\\PD" } }),
      path.join("E:\\PD", "AppSandbox", "host.json"),
    );
    assert.equal(
      appsandboxHostJsonPath({ env: {} }),
      path.join("C:\\ProgramData", "AppSandbox", "host.json"),
    );
  });

  it("host.json 缺失：appsandbox-missing + facts（不含 token）", async () => {
    const dir = tempDir();
    const client = new AppsandboxClient({ hostJsonPath: path.join(dir, "missing.json") });
    await assert.rejects(
      () => client.version(),
      (error: unknown) => {
        assert.ok(error instanceof AppsandboxClientError);
        assert.equal(error.code, "appsandbox-missing");
        assert.equal(error.facts.reason, "missing");
        assert.equal(error.facts.hostJsonPath, path.join(dir, "missing.json"));
        return true;
      },
    );
  });

  it("所有方法走正确的路径、方法、body，并带 Bearer token", async () => {
    const token = "0123456789abcdef0123456789abcdef01234567";
    const server = await startServer((req, res) => {
      if (req.url === "/v1/version") {
        json(res, 200, { product: "AppSandbox", version: "0.1.15", apiVersion: "v1", capabilities: {} });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/host") {
        json(res, 200, { hostCores: 8, hostRamMb: 32768, freeGb: 200 });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/templates") {
        json(res, 200, { templates: [{ id: "template-0123456789abcdef", name: "tpl", ready: true }] });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/template-ids/template-0123456789abcdef") {
        json(res, 200, { id: "template-0123456789abcdef", name: "tpl", ready: true });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/vms") {
        json(res, 200, { vms: [{ id: "vm-0123456789abcdef", name: "orbita-windows" }] });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/vm-ids/vm-0123456789abcdef") {
        json(res, 200, { id: "vm-0123456789abcdef", name: "orbita-windows" });
        return;
      }
      if (req.url === "/v1/vm-ids/vm-0123456789abcdef/sshInfo") {
        json(res, 200, { host: "127.0.0.1", port: 2222, user: "admin", sshState: 4, keyDeployed: true });
        return;
      }
      if (req.url?.includes("/files/transfers/ft-0123456789abcdef") === true) {
        json(res, 200, { transferId: "ft-0123456789abcdef", state: "completed" });
        return;
      }
      json(res, 200, { ok: true, accepted: true, id: "vm-0123456789abcdef", sshSessionId: "ssh-1" });
    });
    servers.push(server);
    const dir = tempDir();
    const hostJsonPath = writeHostJson(dir, server.port, token);
    const client = new AppsandboxClient({ hostJsonPath });

    const version = await client.version();
    assert.equal(version.version, "0.1.15");
    await client.host();
    await client.templates();
    await client.template("template-0123456789abcdef");
    await client.vms();
    await client.vm("vm-0123456789abcdef");
    await client.create({
      name: "orbita-windows",
      osType: "windows11",
      templateId: "template-0123456789abcdef",
      ramMb: 4096,
      hddGb: 64,
      cpuCores: 2,
      testMode: true,
      sshEnabled: true,
      sshDeployKey: true,
    });
    await client.start("vm-0123456789abcdef", { openDisplay: false });
    await client.stop("vm-0123456789abcdef");
    await client.deleteVm("vm-0123456789abcdef");
    await client.sshInfo("vm-0123456789abcdef");
    await client.sshOpen("vm-0123456789abcdef", { command: "cmd /c ver" });
    await client.sshRead("vm-0123456789abcdef", "ssh-1", { timeoutMs: 100 });
    await client.sshWrite("vm-0123456789abcdef", "ssh-1", { stdin: "dir\r\n", closeStdin: true });
    await client.sshClose("vm-0123456789abcdef", "ssh-1");
    await client.fileList("vm-0123456789abcdef", { side: "guest", path: "C:\\orbita-out" });
    await client.fileTransferStart("vm-0123456789abcdef", {
      direction: "toGuest",
      mode: "file",
      hostPath: "C:\\host\\a.txt",
      guestPath: "C:\\orbita-out\\upload\\a.txt",
    });
    await client.fileTransferStatus("vm-0123456789abcdef", "ft-0123456789abcdef");
    await client.fileTransferCancel("vm-0123456789abcdef", "ft-0123456789abcdef");
    await client.displayStatus("vm-0123456789abcdef");
    await client.displayOpen("vm-0123456789abcdef");
    await client.displayClose("vm-0123456789abcdef");

    for (const request of server.requests) {
      assert.equal(request.auth, `Bearer ${token}`, `${request.method} ${request.url}`);
    }
    const seen = server.requests.map((request) => `${request.method} ${request.url}`);
    assert.deepEqual(seen, [
      "GET /v1/version",
      "GET /v1/host",
      "GET /v1/templates",
      "GET /v1/template-ids/template-0123456789abcdef",
      "GET /v1/vms",
      "GET /v1/vm-ids/vm-0123456789abcdef",
      "POST /v1/vms",
      "POST /v1/vm-ids/vm-0123456789abcdef/start",
      "POST /v1/vm-ids/vm-0123456789abcdef/stop",
      "POST /v1/vm-ids/vm-0123456789abcdef/delete",
      "GET /v1/vm-ids/vm-0123456789abcdef/sshInfo",
      "POST /v1/vm-ids/vm-0123456789abcdef/ssh/sessions",
      "POST /v1/vm-ids/vm-0123456789abcdef/ssh/sessions/ssh-1/read",
      "POST /v1/vm-ids/vm-0123456789abcdef/ssh/sessions/ssh-1",
      "DELETE /v1/vm-ids/vm-0123456789abcdef/ssh/sessions/ssh-1",
      "POST /v1/vm-ids/vm-0123456789abcdef/files/list",
      "POST /v1/vm-ids/vm-0123456789abcdef/files/transfers",
      "GET /v1/vm-ids/vm-0123456789abcdef/files/transfers/ft-0123456789abcdef",
      "DELETE /v1/vm-ids/vm-0123456789abcdef/files/transfers/ft-0123456789abcdef",
      "GET /v1/vm-ids/vm-0123456789abcdef/display",
      "POST /v1/vm-ids/vm-0123456789abcdef/display",
      "DELETE /v1/vm-ids/vm-0123456789abcdef/display",
    ]);
    const createRequest = server.requests.find((request) => request.method === "POST" && request.url === "/v1/vms");
    assert.ok(createRequest !== undefined);
    const createBody = JSON.parse(createRequest.body) as Record<string, unknown>;
    assert.equal(createBody["name"], "orbita-windows");
    assert.equal(createBody["osType"], "windows11");
    assert.equal(createBody["ramMb"], 4096);
    assert.equal(createBody["hddGb"], 64);
    assert.equal(createBody["cpuCores"], 2);
    assert.equal(createBody["testMode"], true);
  });

  it("deleteVmByName：存在则删并返回 id；不存在返回 id=null 且不发 delete", async () => {
    const token = "tok-delete";
    const server = await startServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/vms") {
        json(res, 200, { vms: [{ id: "vm-0123456789abcdef", name: "orbita-windows" }] });
        return;
      }
      json(res, 202, { ok: true, accepted: true });
    });
    servers.push(server);
    const dir = tempDir();
    const client = new AppsandboxClient({ hostJsonPath: writeHostJson(dir, server.port, token) });
    const deleted = await client.deleteVmByName("orbita-windows");
    assert.equal(deleted.id, "vm-0123456789abcdef");
    assert.ok(server.requests.some((request) => request.url === "/v1/vm-ids/vm-0123456789abcdef/delete"));

    const before = server.requests.length;
    const missing = await client.deleteVmByName("does-not-exist");
    assert.equal(missing.id, null);
    assert.equal(server.requests.length, before + 1, "只查了列表，没有发 delete");
  });
});

describe("appsandbox-client：鉴权、错误与超时", () => {
  it("401 时重读 host.json 一次并重试成功", async () => {
    const dir = tempDir();
    const freshToken = "fresh-token-123";
    let serverPort = 0;
    let hostJsonPath = "";
    const server = await startServer((req, res) => {
      if (req.auth !== `Bearer ${freshToken}`) {
        // 模拟 AppSandbox 重启后换了 token：host.json 已经更新
        writeHostJson(dir, serverPort, freshToken);
        json(res, 401, { error: { code: "unauthorized", message: "missing or bad bearer token" } });
        return;
      }
      json(res, 200, { product: "AppSandbox", version: "0.1.15", apiVersion: "v1", capabilities: {} });
    });
    servers.push(server);
    serverPort = server.port;
    hostJsonPath = writeHostJson(dir, server.port, "stale-token");
    const client = new AppsandboxClient({ hostJsonPath });
    const version = await client.version();
    assert.equal(version.version, "0.1.15");
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0]?.auth, "Bearer stale-token");
    assert.equal(server.requests[1]?.auth, `Bearer ${freshToken}`);
  });

  it("连续 401：只重试一次，报 appsandbox-auth，facts 不含 token", async () => {
    const token = "secret-token-abc";
    const server = await startServer((req, res) => {
      const auth = req.auth;
      json(res, 401, {
        error: { code: "unauthorized", message: `missing or bad bearer token: ${auth} / ${token}` },
      });
    });
    servers.push(server);
    const dir = tempDir();
    const client = new AppsandboxClient({ hostJsonPath: writeHostJson(dir, server.port, token) });
    let caught: unknown = null;
    try {
      await client.version();
    } catch (cause: unknown) {
      caught = cause;
    }
    assert.ok(caught instanceof AppsandboxClientError);
    assert.equal(caught.code, "appsandbox-auth");
    assert.equal(caught.facts["status"], "401");
    assert.equal(server.requests.length, 2);
    assert.ok(!JSON.stringify(caught.facts).includes(token));
    assert.ok(!caught.message.includes(token));
  });

  it("HTTP 500 / 坏 JSON：app-sandbox-error + 短错误名，detail 去 token", async () => {
    const token = "secret-token-xyz";
    const server = await startServer((req, res) => {
      if (req.url === "/v1/host") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("not-json");
        return;
      }
      json(res, 500, { error: { code: "operation_failed", message: `boom with ${token} inside` } });
    });
    servers.push(server);
    const dir = tempDir();
    const client = new AppsandboxClient({ hostJsonPath: writeHostJson(dir, server.port, token) });
    await assert.rejects(
      () => client.version(),
      (error: unknown) => {
        assert.ok(error instanceof AppsandboxClientError);
        assert.equal(error.code, "app-sandbox-error");
        assert.equal(error.facts["status"], "500");
        assert.equal(error.facts["errorName"], "operation_failed");
        assert.ok((error.facts["detail"] ?? "").includes("[redacted]"));
        assert.ok(!JSON.stringify(error.facts).includes(token));
        return true;
      },
    );
    await assert.rejects(
      () => client.host(),
      (error: unknown) => {
        assert.ok(error instanceof AppsandboxClientError);
        assert.equal(error.code, "app-sandbox-error");
        assert.equal(error.facts["errorName"], "invalid-json");
        return true;
      },
    );
  });

  it("请求超时：appsandbox-unreachable + reason=timeout", async () => {
    const token = "tok-timeout";
    const server = await startServer((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 250);
    });
    servers.push(server);
    const dir = tempDir();
    const client = new AppsandboxClient({
      hostJsonPath: writeHostJson(dir, server.port, token),
      timeoutMs: 30,
    });
    await assert.rejects(
      () => client.version(),
      (error: unknown) => {
        assert.ok(error instanceof AppsandboxClientError);
        assert.equal(error.code, "appsandbox-unreachable");
        assert.equal(error.facts["reason"], "timeout");
        assert.equal(error.facts["timeoutMs"], "30");
        return true;
      },
    );
  });

  it("连不上：appsandbox-unreachable + reason=network", async () => {
    const server = await startServer((_req, res) => json(res, 200, {}));
    const port = server.port;
    await server.close();
    servers.splice(servers.indexOf(server), 1);
    const dir = tempDir();
    const client = new AppsandboxClient({
      hostJsonPath: writeHostJson(dir, port, "tok"),
      timeoutMs: 500,
    });
    await assert.rejects(
      () => client.version(),
      (error: unknown) => {
        assert.ok(error instanceof AppsandboxClientError);
        assert.equal(error.code, "appsandbox-unreachable");
        assert.equal(error.facts["reason"], "network");
        return true;
      },
    );
  });

  it("注入 fetch 也走同一套超时/取消信号", async () => {
    const dir = tempDir();
    const hostJsonPath = writeHostJson(dir, 1, "tok");
    const fetchImpl: AppsandboxFetch = (_url, init) =>
      new Promise<AppsandboxFetchResponse>((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const client = new AppsandboxClient({ hostJsonPath, fetchImpl, timeoutMs: 20 });
    await assert.rejects(
      () => client.version(),
      (error: unknown) => {
        assert.ok(error instanceof AppsandboxClientError);
        assert.equal(error.code, "appsandbox-unreachable");
        assert.equal(error.facts["reason"], "timeout");
        return true;
      },
    );
  });
});
