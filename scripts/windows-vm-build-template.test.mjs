/**
 * Windows 软件机模板构建脚本（PR5-2）：本地假 AppSandbox HTTP server + 假 guest bridge TCP server。
 *
 * 覆盖：成功全链（模板 → 临时克隆 → bridge/隧道 → ping/截图/UIA/CDP/剪贴板/文件 SHA-256 →
 * manifest passed → 克隆销毁复查）、ISO 不存在、模板创建失败、健康检查失败、资源拒绝、
 * 重复 ISO（同名模板已存在不改 manifest）、临时克隆清理（含删除失败复查）、token/密码/剪贴板
 * 不泄漏、CLI 参数 / 退出码。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readWindowsVmManifest } from "../src/main/computer-use/windows-vm-config.ts";
import { buildWindowsVmTemplate } from "../src/main/computer-use/windows-vm-template-build.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "windows-vm", "build-template.mjs");

function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function parseJson(text) {
  if (text.trim() === "") return {};
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const CLEANUP = [];
afterEach(async () => {
  while (CLEANUP.length > 0) {
    const fn = CLEANUP.pop();
    try {
      await fn();
    } catch {
      // 清理失败不影响测试结论
    }
  }
});

/** 假 guest bridge TCP 服务（与 GuestBridgeTcpClient 行协议一致） */
async function createFakeGuestBridge(options = {}) {
  const token = options.token ?? `bridge-token-${randomBytes(8).toString("hex")}`;
  const jpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
  ]);
  const state = {
    clipboard: options.clipboard ?? "initial-clipboard-secret",
    commands: [],
    helloCount: 0,
    sockets: new Set(),
    screenshotStats: options.screenshotStats ?? {
      ok: true,
      width: 1920,
      height: 1080,
      mean: 120.5,
      stdDev: 42.1,
      blackRatio: 0.05,
      whiteRatio: 0.08,
      distinctColors: 180,
    },
    windows: options.windows ?? [
      {
        hwnd: 1001,
        title: "Orbita Test Window",
        process: "test.exe",
        className: "TestWindow",
        x: 0,
        y: 0,
        w: 800,
        h: 600,
        minimized: false,
        visible: true,
      },
    ],
    uiaItems: options.uiaItems ?? [
      {
        ref: "g1:r0",
        stableId: "stable-0",
        name: "Health Button",
        controlType: "button",
        automationId: "",
        className: "",
        x: 10,
        y: 10,
        w: 80,
        h: 24,
        patterns: ["invoke"],
        enabled: true,
        offscreen: false,
        isPassword: false,
      },
    ],
    failCommands: options.failCommands ?? {},
  };

  const replyFor = (command, fields) => {
    const fail = state.failCommands[command];
    if (typeof fail === "string") return { resp: { ok: false, error: fail } };
    switch (command) {
      case "ping":
        return { resp: { ok: true } };
      case "screenshot":
        return { resp: { ok: true, width: 1920, height: 1080, nativeWidth: 1920, nativeHeight: 1080 }, jpeg };
      case "screenshot-stats":
        return { resp: { ...state.screenshotStats } };
      case "win-list":
        return { resp: { ok: true, windows: state.windows } };
      case "uia-list":
        return {
          resp: {
            ok: true,
            hwnd: typeof fields.hwnd === "number" ? fields.hwnd : 1001,
            generation: 1,
            mode: "full",
            window: { title: "Orbita Test Window", className: "TestWindow" },
            items: state.uiaItems,
            removed: [],
            unchanged: 0,
            rectMoved: 0,
            truncated: false,
            passwordFields: 0,
            editFields: 0,
          },
        };
      case "cdp-start":
        return { resp: { ok: true, session: String(fields.session ?? "default"), running: true, port: 9222, product: "Edg/154" } };
      case "cdp-nav":
        return { resp: { ok: true, url: String(fields.url ?? ""), title: "Orbita health", ms: 5 } };
      case "cdp-shot":
        return { resp: { ok: true, width: 800, height: 600, url: "data:", title: "Orbita health" }, jpeg };
      case "cdp-stop":
        return { resp: { ok: true, session: String(fields.session ?? "default"), running: false } };
      case "clipboard-get":
        return { resp: { ok: true, text: state.clipboard, length: state.clipboard.length } };
      case "clipboard-set": {
        const text = typeof fields.text === "string" ? fields.text : "";
        state.clipboard = text;
        return { resp: { ok: true, text, length: text.length, readbackMatch: true } };
      }
      default:
        return { resp: { ok: false, error: `unknown command: ${command}` } };
    }
  };

  const server = net.createServer((socket) => {
    state.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let helloDone = false;
    socket.on("close", () => state.sockets.delete(socket));
    socket.on("error", () => state.sockets.delete(socket));
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line.trim() === "") continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (!helloDone) {
          helloDone = true;
          if (message.t === "hello" && message.token === token) {
            state.helloCount += 1;
            socket.write(`${JSON.stringify({ t: "hello-ok" })}\n`);
          } else {
            socket.write(`${JSON.stringify({ t: "hello-fail" })}\n`);
          }
          continue;
        }
        if (typeof message.id !== "number" || typeof message.command !== "string") continue;
        const fields = typeof message.fields === "object" && message.fields !== null ? message.fields : {};
        state.commands.push({ id: message.id, command: message.command, fields });
        const answer = replyFor(message.command, fields);
        const out = { id: message.id, resp: answer.resp };
        if (answer.jpeg !== undefined) out.jpegBase64 = answer.jpeg.toString("base64");
        socket.write(`${JSON.stringify(out)}\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no fake guest port");
  CLEANUP.push(
    () =>
      new Promise((resolve) => {
        for (const socket of state.sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return { port: address.port, token, state, close: () => server.close() };
}

/** 假 AppSandbox HTTP server（路由 / 鉴权 / 模板构建 / 克隆 / SSH / 文件传输 / 状态推进） */
async function createFakeAppsandbox(options = {}) {
  const token = options.token ?? `host-token-${randomBytes(8).toString("hex")}`;
  const bridgeToken = options.bridgeToken;
  const bridgePort = options.bridgePort;
  const bridgeVersion = options.bridgeVersion ?? "0.16.0";
  const state = {
    token,
    templates: [...(options.templates ?? [])],
    building: new Map(),
    vms: new Map(),
    deleted: [],
    createBodies: [],
    transferBodies: [],
    requests: [],
    installedVms: new Set(),
    guestFiles: new Map(),
    transfers: new Map(),
    sshSessions: new Map(),
    templateSeq: 0,
    cloneSeq: 0,
    transferSeq: 0,
    sshSeq: 0,
    failCreate: options.failCreate ?? null,
    templateDisappear: options.templateDisappear === true,
    templateNeverReady: options.templateNeverReady === true,
    failDelete: options.failDelete === true,
    host: options.host ?? { hostCores: 8, hostRamMb: 32768, freeGb: 200, vmCores: 0, vmRamMb: 0, vmHddGb: 0 },
    version: options.version ?? {
      product: "AppSandbox",
      version: "0.1.15",
      apiVersion: "v1",
      hostOs: "Windows",
      capabilities: {
        snapshots: true,
        templates: true,
        screenshots: true,
        input: true,
        sshSessions: true,
        fileTransfers: true,
        guestOs: ["windows11", "ubuntu2604lts"],
      },
    },
  };

  const formatTemplate = (entry) => {
    const { polls, ...rest } = entry;
    return rest;
  };
  const formatVm = (vm) => ({
    id: vm.id,
    name: vm.name,
    osType: "windows11",
    osName: "Windows 11",
    state: vm.state,
    running: vm.running,
    agentOnline: vm.state === "online",
    sshState: 4,
    sshPort: 2222,
    ramMb: vm.ramMb,
    hddGb: vm.hddGb,
    cpuCores: vm.cpuCores,
    displayOpen: false,
  });

  const findVm = (id) => state.vms.get(id) ?? null;

  const handle = async (req, res) => {
    const url = (req.url ?? "").split("?")[0];
    const method = req.method ?? "GET";
    const raw = await readBody(req);
    const body = parseJson(raw);
    state.requests.push({ method, url, body });

    if (req.headers.authorization !== `Bearer ${state.token}`) {
      json(res, 401, { error: { code: "unauthorized", message: "Authorization required" } });
      return;
    }

    if (method === "GET" && url === "/v1/version") {
      json(res, 200, state.version);
      return;
    }
    if (method === "GET" && url === "/v1/host") {
      json(res, 200, state.host);
      return;
    }
    if (method === "GET" && url === "/v1/templates") {
      const building = [...state.building.values()].map((entry) =>
        formatTemplate({
          id: entry.id,
          name: entry.name,
          osType: "windows11",
          osName: "Windows 11",
          hddGb: 64,
          ready: false,
          state: "building",
          building: true,
          progress: entry.progress,
        }),
      );
      json(res, 200, { templates: [...state.templates, ...building] });
      return;
    }
    let match = /^\/v1\/template-ids\/([^/]+)$/.exec(url);
    if (method === "GET" && match !== null) {
      const id = decodeURIComponent(match[1]);
      const ready = state.templates.find((entry) => entry.id === id);
      if (ready !== undefined) {
        json(res, 200, ready);
        return;
      }
      const building = state.building.get(id);
      if (building === undefined) {
        json(res, 404, { error: { code: "not_found", message: "no such template" } });
        return;
      }
      if (state.templateDisappear) {
        json(res, 404, { error: { code: "not_found", message: "template build failed" } });
        return;
      }
      building.polls += 1;
      if (!state.templateNeverReady && building.polls >= 1) {
        const readyEntry = {
          id: building.id,
          name: building.name,
          osType: "windows11",
          osName: "Windows 11",
          hddGb: 64,
          ready: true,
          state: "ready",
          building: false,
          progress: 100,
        };
        state.building.delete(id);
        state.templates.push(readyEntry);
        json(res, 200, readyEntry);
        return;
      }
      building.progress = Math.min(99, building.progress + 10);
      json(res, 200, {
        id: building.id,
        name: building.name,
        osType: "windows11",
        osName: "Windows 11",
        hddGb: 64,
        ready: false,
        state: "building",
        building: true,
        progress: building.progress,
      });
      return;
    }
    if (method === "POST" && url === "/v1/vms") {
      state.createBodies.push(body);
      if (body.isTemplate === true) {
        const failure = state.failCreate === null ? null : state.failCreate(body, state.token);
        if (failure !== null) {
          json(res, failure.status ?? 500, {
            error: { code: failure.code ?? "operation_failed", message: failure.message ?? "fake create failed" },
          });
          return;
        }
        state.templateSeq += 1;
        const id = `template-${state.templateSeq.toString(16).padStart(16, "0")}`;
        state.building.set(id, { id, name: String(body.name ?? ""), progress: 40, polls: 0 });
        json(res, 202, { ok: true, accepted: true, action: "createTemplate", name: body.name, id });
        return;
      }
      if (typeof body.templateId === "string" && body.templateId !== "") {
        state.cloneSeq += 1;
        const id = `vm-${state.cloneSeq.toString(16).padStart(16, "0")}`;
        state.vms.set(id, {
          id,
          name: String(body.name ?? ""),
          templateId: body.templateId,
          ramMb: body.ramMb,
          hddGb: body.hddGb,
          cpuCores: body.cpuCores,
          state: "booting",
          running: true,
          polls: 0,
        });
        json(res, 202, { ok: true, accepted: true, action: "createVm", name: body.name, id });
        return;
      }
      json(res, 400, { error: { code: "invalid_arg", message: "fake requires templateId or isTemplate" } });
      return;
    }
    if (method === "GET" && url === "/v1/vms") {
      json(res, 200, { vms: [...state.vms.values()].map(formatVm) });
      return;
    }
    match = /^\/v1\/vm-ids\/([^/]+)$/.exec(url);
    if (method === "GET" && match !== null) {
      const vm = findVm(decodeURIComponent(match[1]));
      if (vm === null) {
        json(res, 404, { error: { code: "not_found", message: "no such VM" } });
        return;
      }
      vm.polls += 1;
      if (vm.state === "booting" && vm.polls >= 2) {
        vm.state = "online";
        vm.running = true;
      }
      json(res, 200, formatVm(vm));
      return;
    }
    match = /^\/v1\/vm-ids\/([^/]+)\/(start|stop|delete)$/.exec(url);
    if (method === "POST" && match !== null) {
      const vm = findVm(decodeURIComponent(match[1]));
      if (vm === null) {
        json(res, 404, { error: { code: "not_found", message: "no such VM" } });
        return;
      }
      const action = match[2];
      if (action === "start") {
        vm.running = true;
        vm.state = "booting";
        vm.polls = 0;
        json(res, 202, { ok: true, accepted: true, action: "start", name: vm.name, id: vm.id });
        return;
      }
      if (action === "stop") {
        vm.running = false;
        vm.state = "stopped";
        json(res, 202, { ok: true, accepted: true, action: "stop", name: vm.name, id: vm.id });
        return;
      }
      if (state.failDelete) {
        json(res, 409, { error: { code: "conflict", message: "fake delete refused" } });
        return;
      }
      state.vms.delete(vm.id);
      state.deleted.push(vm.id);
      json(res, 202, { ok: true, accepted: true, action: "delete", name: vm.name, id: vm.id });
      return;
    }
    match = /^\/v1\/vm-ids\/([^/]+)\/sshInfo$/.exec(url);
    if (method === "GET" && match !== null) {
      const vm = findVm(decodeURIComponent(match[1]));
      if (vm === null) {
        json(res, 404, { error: { code: "not_found", message: "no such VM" } });
        return;
      }
      json(res, 200, {
        host: "127.0.0.1",
        port: 2222,
        user: "orbita",
        sshState: 4,
        enabled: true,
        keyDeployed: true,
      });
      return;
    }
    match = /^\/v1\/vm-ids\/([^/]+)\/ssh\/sessions$/.exec(url);
    if (method === "POST" && match !== null) {
      const vmId = decodeURIComponent(match[1]);
      state.sshSeq += 1;
      const sshSessionId = `ssh-${state.sshSeq}`;
      state.sshSessions.set(sshSessionId, { vmId, command: String(body.command ?? "") });
      json(res, 202, { vmId, sshSessionId, closed: false });
      return;
    }
    match = /^\/v1\/vm-ids\/([^/]+)\/ssh\/sessions\/([^/]+)\/read$/.exec(url);
    if (method === "POST" && match !== null) {
      const sessionId = decodeURIComponent(match[2]);
      const session = state.sshSessions.get(sessionId);
      let output = "";
      if (session !== undefined && session.command.includes("ORBITA_BRIDGE_INSTALLED")) {
        output = state.installedVms.has(session.vmId)
          ? "ORBITA_BRIDGE_INSTALLED\r\n"
          : "ORBITA_BRIDGE_MISSING\r\n";
      } else if (session !== undefined && /cmd(\.exe)? \/c ver/i.test(session.command)) {
        output = "\r\nMicrosoft Windows [Version 10.0.26100.1742]\r\n";
      }
      json(res, 200, {
        vmId: decodeURIComponent(match[1]),
        sshSessionId: sessionId,
        running: false,
        exitCode: 0,
        stdinError: 0,
        stdoutBase64: Buffer.from(output, "utf8").toString("base64"),
        stderrBase64: "",
      });
      return;
    }
    match = /^\/v1\/vm-ids\/([^/]+)\/ssh\/sessions\/([^/]+)$/.exec(url);
    if (method === "DELETE" && match !== null) {
      const sessionId = decodeURIComponent(match[2]);
      state.sshSessions.delete(sessionId);
      json(res, 200, { vmId: decodeURIComponent(match[1]), sshSessionId: sessionId, closed: true });
      return;
    }
    match = /^\/v1\/vm-ids\/([^/]+)\/files\/transfers$/.exec(url);
    if (method === "POST" && match !== null) {
      const vmId = decodeURIComponent(match[1]);
      state.transferBodies.push(body);
      state.transferSeq += 1;
      const transferId = `ft-${state.transferSeq.toString(16).padStart(16, "0")}`;
      let result = { transferId, state: "completed" };
      try {
        if (body.direction === "toGuest") {
          const bytes = fs.readFileSync(String(body.hostPath));
          state.guestFiles.set(String(body.guestPath), bytes);
          if (String(body.guestPath).includes("orbita-guest-bridge") || String(body.guestPath).endsWith(".cmd")) {
            state.installedVms.add(vmId);
          }
        } else if (body.direction === "fromGuest") {
          const guestPath = String(body.guestPath);
          let bytes;
          if (guestPath.endsWith("bridge.json")) {
            bytes = Buffer.from(
              JSON.stringify({
                version: bridgeVersion,
                pid: 4242,
                loopback: true,
                fwAllowed: true,
                port: bridgePort,
                token: bridgeToken,
                ipv4: ["127.0.0.1"],
              }),
              "utf8",
            );
          } else {
            bytes = state.guestFiles.get(guestPath);
          }
          if (bytes === undefined) {
            result = { transferId, state: "failed", errorName: "not_found", error: "guest file missing" };
          } else {
            fs.writeFileSync(String(body.hostPath), bytes);
          }
        } else {
          result = { transferId, state: "failed", errorName: "invalid_arg", error: "bad direction" };
        }
      } catch (cause) {
        result = { transferId, state: "failed", errorName: "io_error", error: String(cause) };
      }
      state.transfers.set(transferId, result);
      json(res, 202, { transferId, state: "pending" });
      return;
    }
    match = /^\/v1\/vm-ids\/([^/]+)\/files\/transfers\/([^/]+)$/.exec(url);
    if (method === "GET" && match !== null) {
      const transfer = state.transfers.get(decodeURIComponent(match[2]));
      if (transfer === undefined) {
        json(res, 404, { error: { code: "not_found", message: "no such transfer" } });
        return;
      }
      json(res, 200, transfer);
      return;
    }
    json(res, 404, { error: { code: "not_found", message: `fake route not found: ${method} ${url}` } });
  };

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((cause) => {
      json(res, 500, { error: { code: "test_server_error", message: String(cause) } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no fake appsandbox port");
  CLEANUP.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { port: address.port, token, state };
}

function makeFixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-wvm-template-"));
  CLEANUP.push(async () => fs.rmSync(root, { recursive: true, force: true }));
  const iso = path.join(root, "Win11_IoT_Enterprise_LTSC_2024.iso");
  const isoBytes = options.isoBytes ?? Buffer.from("fake-windows-11-iot-enterprise-ltsc2024-iso-image");
  fs.writeFileSync(iso, isoBytes);

  const bridgeDir = path.join(root, "bridge");
  fs.mkdirSync(bridgeDir, { recursive: true });
  const bridgeExe = path.join(bridgeDir, "orbita-guest-bridge.exe");
  fs.writeFileSync(bridgeExe, "fake-guest-bridge-binary");
  const bridgeVersionFile = path.join(bridgeDir, "orbita-guest-bridge.version");
  fs.writeFileSync(bridgeVersionFile, "0.16.0\n");

  const appsandboxExe = path.join(root, "AppSandbox.exe");
  fs.writeFileSync(appsandboxExe, "fake-appsandbox-exe");
  const sshExe = path.join(root, "ssh.exe");
  fs.writeFileSync(sshExe, "fake-ssh");
  const sshKey = path.join(root, "id_appsandbox");
  fs.writeFileSync(sshKey, "fake-ssh-key");

  const home = path.join(root, "home");
  const hostJson = path.join(root, "host.json");
  const paths = {
    home,
    manifest: path.join(home, "manifest.json"),
    hostJson,
    sshExe,
    sshKey,
    sshKnownHosts: path.join(root, "known_hosts"),
    bridgeExe,
    bridgeVersionFile,
    appsandboxExe,
  };
  const writeHostJson = (port, token) => {
    fs.writeFileSync(
      hostJson,
      JSON.stringify({
        endpoint: `http://127.0.0.1:${port}`,
        port,
        token,
        pid: 1234,
        version: "0.1.15",
        apiVersion: "v1",
        mcpEndpoint: `http://127.0.0.1:${port}/mcp`,
        mcpTransport: "streamable-http",
      }),
    );
  };
  return {
    root,
    iso,
    isoBytes,
    home,
    hostJson,
    paths,
    bridgeExe,
    bridgeVersionFile,
    appsandboxExe,
    writeHostJson,
    sha: sha256(isoBytes),
  };
}

async function setupScenario(scenario = {}) {
  const fx = makeFixture(scenario.fixture);
  const guest = await createFakeGuestBridge(scenario.guest);
  const server = await createFakeAppsandbox({
    token: scenario.hostToken,
    bridgeToken: guest.token,
    bridgePort: guest.port,
    ...(scenario.server ?? {}),
  });
  const hostToken = server.token;
  if (scenario.writeHostJson !== false) fx.writeHostJson(server.port, hostToken);
  const logs = [];
  const killed = [];
  const tunnelSpawns = [];
  const deps = {
    paths: fx.paths,
    hostTempRoot: fx.root,
    pollMs: 1,
    templateBuildTimeoutMs: scenario.templateBuildTimeoutMs ?? 200,
    vmOnlineTimeoutMs: 300,
    vmDeleteTimeoutMs: 100,
    transferTimeoutMs: 500,
    transferPollMs: 1,
    bridgeReadyTimeoutMs: 500,
    bridgePollMs: 1,
    tunnelReadyTimeoutMs: 200,
    tunnelPollMs: 1,
    sshTimeoutMs: 500,
    guestTimeoutMs: 1000,
    connectTimeoutMs: 1000,
    reconnectDelayMs: 0,
    pingRetries: 1,
    pingRetryDelayMs: 0,
    uiaFallbackTimeoutMs: 0,
    log: (line) => logs.push(line),
    spawnTunnel: (exe, args) => {
      tunnelSpawns.push({ exe, args });
      return {
        pid: 4242,
        exited: () => false,
        exitCode: () => null,
        stderrTail: () => "",
        onExit: () => undefined,
        onStderr: () => undefined,
      };
    },
    killPid: async (pid) => {
      killed.push(pid);
    },
    pickLocalPort: async () => guest.port,
    waitForLocalPort: async () => undefined,
    ...(scenario.deps ?? {}),
  };
  const run = (overrides = {}) =>
    buildWindowsVmTemplate(
      {
        isoPath: fx.iso,
        name: "orbita-windows-ltsc2024",
        ...(overrides.options ?? {}),
      },
      { ...deps, ...(overrides.deps ?? {}) },
    );
  const manifestRaw = () => {
    try {
      return fs.readFileSync(fx.paths.manifest, "utf8");
    } catch {
      return null;
    }
  };
  return { fx, guest, server, hostToken, logs, killed, tunnelSpawns, deps, run, manifestRaw };
}

function assertNoSecrets(haystack, secrets) {
  for (const [label, secret] of secrets) {
    if (secret === undefined || secret === null || String(secret).length < 4) continue;
    assert.ok(!haystack.includes(String(secret)), `泄漏了 ${label}`);
  }
}

describe("build-template 成功路径", () => {
  it("模板创建 → 临时克隆健康检查全链 → manifest passed → 克隆销毁复查；token/密码/剪贴板不泄漏", async () => {
    const sc = await setupScenario();
    const result = await sc.run();
    assert.equal(result.ok, true, `${result.code}: ${result.error ?? ""}`);
    assert.equal(result.health, "passed");
    assert.deepEqual(result.checks, ["ping", "screenshot", "uia-list", "cdp", "clipboard", "file-transfer"]);
    assert.equal(result.manifestWritten, true);

    // manifest 内容
    const manifestRaw = sc.manifestRaw();
    assert.ok(manifestRaw !== null);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true, read.ok ? "" : read.detail);
    if (!read.ok) return;
    const manifest = read.manifest;
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.health.status, "passed");
    assert.match(manifest.template.id, /^template-/);
    assert.equal(manifest.template.name, "orbita-windows-ltsc2024");
    assert.equal(manifest.template.guestOs, "windows11");
    assert.equal(manifest.template.build, "26100");
    assert.equal(manifest.template.ramMb, 4096);
    assert.equal(manifest.template.cpuCores, 2);
    assert.equal(manifest.template.hddGb, 64);
    assert.equal(manifest.template.testMode, true);
    assert.equal(manifest.template.sshEnabled, true);
    assert.equal(manifest.template.sshDeployKey, true);
    assert.equal(manifest.template.adminUser, "orbita");
    assert.equal(manifest.iso?.sha256, sc.fx.sha);
    assert.equal(manifest.iso?.file, path.basename(sc.fx.iso));
    assert.equal(manifest.bridge.version, "0.16.0");
    assert.equal(manifest.bridge.sha256, sha256("fake-guest-bridge-binary"));
    assert.equal(manifest.appsandbox.version, "0.1.15");
    assert.equal(manifest.appsandbox.apiVersion, "v1");
    assert.equal(manifest.appsandbox.exeSha256, sha256("fake-appsandbox-exe"));

    // 模板与克隆创建参数：4096MB / 2CPU / 64GB / testMode / ssh / 随机密码
    const templateBody = sc.server.state.createBodies[0];
    assert.equal(templateBody.isTemplate, true);
    assert.equal(templateBody.osType, "windows11");
    assert.equal(templateBody.imagePath, path.resolve(sc.fx.iso));
    assert.equal(templateBody.ramMb, 4096);
    assert.equal(templateBody.hddGb, 64);
    assert.equal(templateBody.cpuCores, 2);
    assert.equal(templateBody.networkMode, 1);
    assert.equal(templateBody.testMode, true);
    assert.equal(templateBody.sshEnabled, true);
    assert.equal(templateBody.sshDeployKey, true);
    assert.equal(templateBody.adminUser, "orbita");
    assert.match(templateBody.adminPass, /^[A-Za-z0-9_-]{20,}$/);

    const cloneBody = sc.server.state.createBodies[1];
    assert.equal(cloneBody.isTemplate, undefined);
    assert.equal(cloneBody.templateId, manifest.template.id);
    assert.equal(cloneBody.osType, "windows11");
    assert.equal(cloneBody.ramMb, 4096);
    assert.equal(cloneBody.hddGb, 64);
    assert.equal(cloneBody.cpuCores, 2);
    assert.equal(cloneBody.testMode, true);
    assert.equal(cloneBody.sshEnabled, true);
    assert.equal(cloneBody.sshDeployKey, true);
    assert.notEqual(cloneBody.adminPass, templateBody.adminPass);

    // bridge 部署（exe + Startup 脚本）与隧道只有一条 ssh 子进程、按 pid 清理
    const toGuest = sc.server.state.transferBodies.filter((body) => body.direction === "toGuest");
    assert.ok(toGuest.some((body) => body.guestPath === "C:\\orbita-bridge\\0.16.0\\orbita-guest-bridge.exe"));
    assert.ok(
      toGuest.some((body) =>
        body.guestPath.startsWith("C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\orbita-bridge-0.16.0"),
      ),
    );
    const fromGuest = sc.server.state.transferBodies.filter((body) => body.direction === "fromGuest");
    assert.ok(fromGuest.some((body) => body.guestPath === "C:\\orbita-out\\bridge.json"));
    assert.ok(
      fromGuest.some((body) => String(body.guestPath).startsWith("C:\\orbita-out\\upload\\orbita-health-")),
    );
    assert.equal(sc.tunnelSpawns.length, 1);
    assert.ok(sc.tunnelSpawns[0].args.includes("-L"));
    assert.deepEqual(sc.killed, [4242]);

    // 健康检查命令：CDP 导航到 data:、截图、剪贴板恢复原值
    const commands = sc.guest.state.commands.map((entry) => entry.command);
    assert.ok(commands.includes("ping"));
    assert.ok(commands.includes("screenshot"));
    assert.ok(commands.includes("screenshot-stats"));
    assert.ok(commands.includes("uia-list"));
    assert.ok(commands.includes("cdp-nav"));
    assert.ok(commands.includes("cdp-shot"));
    assert.ok(commands.includes("cdp-stop"));
    assert.ok(commands.includes("clipboard-get"));
    assert.ok(commands.includes("clipboard-set"));
    assert.equal(sc.guest.state.clipboard, "initial-clipboard-secret", "剪贴板必须恢复原值");

    // 临时克隆销毁并复查 vms 列表消失
    assert.equal(sc.server.state.vms.size, 0);
    assert.equal(sc.server.state.deleted.length, 1);
    assert.match(sc.server.state.deleted[0], /^vm-/);

    // token / adminPass / bridge token / 剪贴板原内容不泄漏到日志 / manifest / 摘要
    const manifestText = sc.manifestRaw() ?? "";
    const combined = `${sc.logs.join("\n")}\n${manifestText}\n${JSON.stringify(result)}`;
    assertNoSecrets(combined, [
      ["host token", sc.hostToken],
      ["template adminPass", templateBody.adminPass],
      ["clone adminPass", cloneBody.adminPass],
      ["bridge token", sc.guest.token],
      ["clipboard original", "initial-clipboard-secret"],
    ]);
  });

  it("重复 ISO（同名模板已存在）：拒绝重建、保留原 passed manifest、不新建模板", async () => {
    const sc = await setupScenario();
    const first = await sc.run();
    assert.equal(first.ok, true, `${first.code}: ${first.error ?? ""}`);
    const manifestBefore = sc.manifestRaw();
    const templateCreatesBefore = sc.server.state.createBodies.filter((body) => body.isTemplate === true).length;
    const requestsBefore = sc.server.state.requests.length;

    const second = await sc.run();
    assert.equal(second.ok, false);
    assert.equal(second.code, "template-exists");
    assert.equal(second.manifestWritten, false);
    assert.equal(sc.manifestRaw(), manifestBefore, "重复构建不能改已通过的 manifest");
    const templateCreatesAfter = sc.server.state.createBodies.filter((body) => body.isTemplate === true).length;
    assert.equal(templateCreatesAfter, templateCreatesBefore);
    const newRequests = sc.server.state.requests.slice(requestsBefore);
    assert.ok(newRequests.every((request) => request.method === "GET"), "拒绝发生在只读检查阶段，不应发写请求");
    assert.ok(!sc.logs.join("\n").includes(sc.hostToken));
  });
});

describe("build-template 失败与清理", () => {
  it("ISO 不存在：非 0、不发任何 AppSandbox 写请求、manifest 标 failed", async () => {
    const sc = await setupScenario();
    const missing = path.join(sc.fx.root, "nope.iso");
    const result = await sc.run({ options: { isoPath: missing } });
    assert.equal(result.ok, false);
    assert.equal(result.code, "iso-missing");
    assert.equal(result.manifestWritten, true);
    assert.equal(sc.server.state.requests.length, 0, "ISO 不存在时不应请求 AppSandbox");
    assert.equal(sc.server.state.vms.size, 0);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true, read.ok ? "" : read.detail);
    if (read.ok) {
      assert.equal(read.manifest.health.status, "failed");
      assert.match(read.manifest.health.detail ?? "", /ISO 不存在/);
      assert.equal(read.manifest.template.id, "unknown");
    }
  });

  it("模板创建失败：返回原因、manifest failed、不创建克隆；错误回显的 token/密码被脱敏", async () => {
    let leakedPass = "";
    const sc = await setupScenario({
      server: {
        failCreate: (body, hostToken) => {
          leakedPass = String(body.adminPass ?? "");
          return {
            status: 500,
            code: "operation_failed",
            message: `create failed token=${hostToken} pass=${leakedPass}`,
          };
        },
      },
    });
    const result = await sc.run();
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /模板创建失败/);
    assert.equal(result.manifestWritten, true);
    assert.equal(sc.server.state.vms.size, 0);
    assert.equal(sc.server.state.building.size, 0);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true, read.ok ? "" : read.detail);
    if (read.ok) assert.equal(read.manifest.health.status, "failed");
    assertNoSecrets(`${sc.logs.join("\n")}\n${sc.manifestRaw()}\n${JSON.stringify(result)}`, [
      ["host token", sc.hostToken],
      ["template adminPass", leakedPass],
    ]);
  });

  it("AppSandbox 版本与 host.json 不一致：appsandbox-version-mismatch、不创建模板、manifest failed", async () => {
    const sc = await setupScenario({
      server: {
        version: {
          product: "AppSandbox",
          version: "0.2.0",
          apiVersion: "v1",
          hostOs: "Windows",
          capabilities: {
            snapshots: true,
            templates: true,
            screenshots: true,
            input: true,
            sshSessions: true,
            fileTransfers: true,
            guestOs: ["windows11", "ubuntu2604lts"],
          },
        },
      },
    });
    const result = await sc.run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "appsandbox-version-mismatch");
    assert.equal(sc.server.state.createBodies.length, 0);
    assert.equal(result.manifestWritten, true);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true);
    if (read.ok) assert.equal(read.manifest.health.status, "failed");
  });

  it("模板构建中途消失：template-build-failed、manifest failed、无克隆", async () => {
    const sc = await setupScenario({ server: { templateDisappear: true } });
    const result = await sc.run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "template-build-failed");
    assert.equal(result.manifestWritten, true);
    assert.equal(sc.server.state.vms.size, 0);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true);
    if (read.ok) assert.equal(read.manifest.health.status, "failed");
  });

  it("健康检查失败（截图全黑）：manifest failed、临时克隆销毁并复查消失、隧道进程按 PID 清理", async () => {
    const sc = await setupScenario({
      guest: {
        screenshotStats: {
          ok: true,
          width: 1920,
          height: 1080,
          mean: 0.2,
          stdDev: 0.1,
          blackRatio: 1,
          whiteRatio: 0,
          distinctColors: 1,
        },
      },
    });
    const result = await sc.run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "health-screenshot-black");
    assert.equal(result.manifestWritten, true);
    assert.deepEqual(sc.killed, [4242]);
    assert.equal(sc.server.state.vms.size, 0, "临时克隆必须销毁");
    assert.equal(sc.server.state.deleted.length, 1);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true, read.ok ? "" : read.detail);
    if (read.ok) {
      assert.equal(read.manifest.health.status, "failed");
      assert.match(read.manifest.health.detail ?? "", /截图疑似黑帧/);
    }
    assert.equal(sc.fx.paths.manifest.includes("manifest.json"), true);
    assert.ok(!sc.logs.join("\n").includes(sc.hostToken));
  });

  it("健康检查失败（uia-list 为空）：同样失败并清理临时克隆", async () => {
    const sc = await setupScenario({ guest: { uiaItems: [] } });
    const result = await sc.run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "health-uia-empty");
    assert.deepEqual(sc.killed, [4242]);
    assert.equal(sc.server.state.vms.size, 0);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true);
    if (read.ok) assert.equal(read.manifest.health.status, "failed");
  });

  it("宿主资源不足：resource-refused、不创建模板、manifest failed", async () => {
    const sc = await setupScenario({
      server: {
        host: { hostCores: 8, hostRamMb: 32768, freeGb: 32, vmCores: 0, vmRamMb: 0, vmHddGb: 0 },
      },
    });
    const result = await sc.run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "resource-refused");
    assert.match(result.error ?? "", /freeGb=32/);
    assert.equal(sc.server.state.createBodies.length, 0);
    assert.equal(result.manifestWritten, true);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true);
    if (read.ok) assert.equal(read.manifest.health.status, "failed");
  });

  it("临时克隆删除失败（vms 列表复查仍在）：cleanup-failed、manifest failed、非成功", async () => {
    const sc = await setupScenario({ server: { failDelete: true } });
    const result = await sc.run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "cleanup-failed");
    assert.match(result.error ?? "", /未能从 AppSandbox vms 列表消失|销毁失败/);
    assert.equal(result.manifestWritten, true);
    const read = readWindowsVmManifest(sc.fx.paths.manifest);
    assert.equal(read.ok, true);
    if (read.ok) assert.equal(read.manifest.health.status, "failed");
    assert.equal(sc.server.state.vms.size, 1, "假服务拒绝删除时克隆仍在，构建必须报清理失败");
  });
});

describe("build-template CLI", () => {
  it("缺 --iso：退出码 2、stdout 一行 JSON、无 manifest 写入", () => {
    const out = spawnSync(process.execPath, [CLI], { encoding: "utf8", timeout: 30_000 });
    assert.equal(out.status, 2);
    const summary = JSON.parse(out.stdout.trim());
    assert.equal(summary.ok, false);
    assert.equal(summary.code, "invalid-args");
    assert.match(out.stderr, /必须提供 --iso/);
  });

  it("ISO 不存在：退出码非 0、manifest 标 failed、stdout 摘要 ok:false", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-wvm-cli-"));
    CLEANUP.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    const missing = path.join(root, "missing.iso");
    const out = spawnSync(
      process.execPath,
      [CLI, "--iso", missing, "--home", path.join(root, "home"), "--host-json", path.join(root, "host.json")],
      { encoding: "utf8", timeout: 30_000, env: { ...process.env, ORBITA_WINDOWS_VM_HOME: "", ORBITA_WINDOWS_VM_HOST_JSON: "" } },
    );
    assert.notEqual(out.status, 0);
    const summary = JSON.parse(out.stdout.trim());
    assert.equal(summary.ok, false);
    assert.equal(summary.code, "iso-missing");
    assert.equal(summary.manifestWritten, true);
    assert.equal(summary.health, "failed");
    const manifestFile = path.join(root, "home", "manifest.json");
    assert.equal(fs.existsSync(manifestFile), true);
    const read = readWindowsVmManifest(manifestFile);
    assert.equal(read.ok, true, read.ok ? "" : read.detail);
    if (read.ok) assert.equal(read.manifest.health.status, "failed");
  });
});
