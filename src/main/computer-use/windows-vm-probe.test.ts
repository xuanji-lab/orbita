/**
 * Windows 软件机只读探测：全 blocker 组合、资源边界与只读断言。
 * 假 AppSandbox 用本地 http.createServer；所有路径用临时目录，不碰真实环境。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  COMPUTER_USE_WINDOWS_VM_ENV,
  WINDOWS_VM_CPU_CORES,
  WINDOWS_VM_DEFAULT_NAME,
  WINDOWS_VM_HDD_GB,
  WINDOWS_VM_RAM_MB,
  type WindowsVmProbe,
} from "../../shared/computer-use.ts";
import { probeWindowsVm } from "./windows-vm-probe.ts";
import type { WindowsVmPaths } from "./windows-vm-config.ts";

function hashOf(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

interface Scenario {
  version?: Record<string, unknown>;
  host?: Record<string, unknown>;
  templates?: unknown;
  vms?: unknown;
  sshInfo?: Record<string, unknown>;
  unauthorized?: boolean;
  failPath?: string;
  malformedPath?: string;
  delayMs?: number;
}

interface FakeAppsandbox {
  port: number;
  requests: Array<{ method: string; url: string }>;
  close(): Promise<void>;
}

const DEFAULT_VERSION: Record<string, unknown> = {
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
};

const DEFAULT_HOST: Record<string, unknown> = {
  hostCores: 8,
  hostRamMb: 32768,
  freeGb: 200,
  vmCores: 0,
  vmRamMb: 0,
  vmHddGb: 0,
};

const DEFAULT_TEMPLATES: unknown = [
  {
    id: "template-0123456789abcdef",
    name: "orbita-windows-ltsc2024",
    osType: "windows11",
    osName: "Windows 11",
    hddGb: 64,
    ready: true,
    state: "ready",
    building: false,
    progress: 100,
  },
];

const DEFAULT_SSH_INFO: Record<string, unknown> = {
  host: "127.0.0.1",
  port: 2222,
  user: "orbita",
  sshState: 4,
  enabled: true,
  keyDeployed: true,
};

async function startAppsandbox(scenario: Scenario = {}): Promise<FakeAppsandbox> {
  const requests: Array<{ method: string; url: string }> = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    requests.push({ method: req.method ?? "", url });
    const respond = (): void => {
      if (scenario.malformedPath === url) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("not-json");
        return;
      }
      if (scenario.unauthorized === true || url === scenario.failPath) {
        res.writeHead(scenario.unauthorized === true ? 401 : 500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: scenario.unauthorized === true ? "unauthorized" : "operation_failed",
              message: "fake failure",
            },
          }),
        );
        return;
      }
      let body: unknown;
      if (url === "/v1/version") body = scenario.version ?? DEFAULT_VERSION;
      else if (url === "/v1/host") body = scenario.host ?? DEFAULT_HOST;
      else if (url === "/v1/templates") body = { templates: scenario.templates ?? DEFAULT_TEMPLATES };
      else if (url === "/v1/vms") body = { vms: scenario.vms ?? [] };
      else if (/\/v1\/vm-ids\/[^/]+\/sshInfo$/.test(url)) body = scenario.sshInfo ?? DEFAULT_SSH_INFO;
      else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: "no such route" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (scenario.delayMs !== undefined) setTimeout(respond, scenario.delayMs);
    else respond();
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

interface Fixture {
  dir: string;
  paths: WindowsVmPaths;
  bridgeHash: string;
  exeHash: string;
  writeHostJson(port: number, token?: string): void;
  updateManifest(patch: (manifest: Record<string, unknown>) => void): void;
}

function makeManifest(bridgeHash: string, exeHash: string): Record<string, unknown> {
  return {
    schema: 1,
    name: "orbita-windows-ltsc2024",
    appsandbox: { version: "0.1.15", apiVersion: "v1", exeSha256: exeHash },
    template: {
      id: "template-0123456789abcdef",
      name: "orbita-windows-ltsc2024",
      guestOs: "windows11",
      edition: "Windows 11 IoT Enterprise LTSC 2024",
      build: "26100",
      ramMb: WINDOWS_VM_RAM_MB,
      cpuCores: WINDOWS_VM_CPU_CORES,
      hddGb: WINDOWS_VM_HDD_GB,
      testMode: true,
      sshEnabled: true,
      sshDeployKey: true,
    },
    iso: { sha256: `sha256:${"b".repeat(64)}`, file: "Win11LTSC.iso" },
    bridge: { version: "0.16.0", sha256: bridgeHash },
    health: { status: "passed", checkedAt: "2026-12-16T00:00:00.000Z", detail: "ok" },
  };
}

function fixture(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-wvm-probe-"));
  const home = path.join(dir, "home");
  const programData = path.join(dir, "ProgramData");
  const bridgeDir = path.join(dir, "bridge");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(dir, "OpenSSH"), { recursive: true });
  fs.mkdirSync(path.join(programData, "AppSandbox", "ssh"), { recursive: true });
  fs.mkdirSync(bridgeDir, { recursive: true });

  const sshExe = path.join(dir, "OpenSSH", "ssh.exe");
  fs.writeFileSync(sshExe, "fake-ssh");
  const sshKey = path.join(programData, "AppSandbox", "ssh", "id_appsandbox");
  fs.writeFileSync(sshKey, "fake-ssh-key");
  const bridgeExe = path.join(bridgeDir, "orbita-guest-bridge.exe");
  fs.writeFileSync(bridgeExe, "fake-bridge-binary");
  fs.writeFileSync(path.join(bridgeDir, "orbita-guest-bridge.version"), "0.16.0\n");
  const appsandboxExe = path.join(dir, "AppSandbox.exe");
  fs.writeFileSync(appsandboxExe, "fake-appsandbox-exe");

  const bridgeHash = hashOf("fake-bridge-binary");
  const exeHash = hashOf("fake-appsandbox-exe");
  const manifest = path.join(home, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify(makeManifest(bridgeHash, exeHash)));

  const hostJson = path.join(programData, "AppSandbox", "host.json");
  const paths: WindowsVmPaths = {
    home,
    manifest,
    hostJson,
    sshExe,
    sshKey,
    sshKnownHosts: path.join(programData, "AppSandbox", "ssh", "known_hosts"),
    bridgeExe,
    bridgeVersionFile: path.join(bridgeDir, "orbita-guest-bridge.version"),
    appsandboxExe,
  };
  return {
    dir,
    paths,
    bridgeHash,
    exeHash,
    writeHostJson(port: number, token = "test-token-secret"): void {
      fs.writeFileSync(
        hostJson,
        JSON.stringify({
          endpoint: `http://127.0.0.1:${port}`,
          port,
          token,
          pid: 123,
          version: "0.1.15",
          apiVersion: "v1",
          mcpEndpoint: `http://127.0.0.1:${port}/mcp`,
          mcpTransport: "streamable-http",
        }),
      );
    },
    updateManifest(patch: (manifest: Record<string, unknown>) => void): void {
      const current = JSON.parse(fs.readFileSync(manifest, "utf8")) as Record<string, unknown>;
      patch(current);
      fs.writeFileSync(manifest, JSON.stringify(current));
    },
  };
}

const HOST_MEMORY = { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3 };
const servers: FakeAppsandbox[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.close();
  }
});

async function runProbe(
  scenario: Scenario = {},
  options: { fixture?: Fixture; skipHostJson?: boolean; env?: Record<string, string | undefined>; platform?: NodeJS.Platform; hostMemory?: { totalBytes: number; availableBytes: number }; timeoutMs?: number } = {},
): Promise<{ probe: WindowsVmProbe; server: FakeAppsandbox; fx: Fixture }> {
  const fx = options.fixture ?? fixture();
  const server = await startAppsandbox(scenario);
  servers.push(server);
  if (options.skipHostJson !== true) fx.writeHostJson(server.port);
  const probe = await probeWindowsVm({
    paths: fx.paths,
    platform: options.platform ?? "win32",
    enabled: true,
    hostMemory: options.hostMemory ?? HOST_MEMORY,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return { probe, server, fx };
}

function codes(probe: WindowsVmProbe): string[] {
  return probe.blockers.map((blocker) => blocker.code);
}

describe("probeWindowsVm：就绪与只读", () => {
  it("AppSandbox + 健康模板 + 资源够：ready=true，事实齐全且全部请求只读", async () => {
    const fx = fixture();
    const { probe, server } = await runProbe({}, { fixture: fx });
    assert.equal(probe.ready, true, JSON.stringify(probe.blockers));
    assert.deepEqual(probe.blockers, []);
    assert.equal(probe.appsandbox.present, true);
    assert.equal(probe.appsandbox.version, "0.1.15");
    assert.equal(probe.appsandbox.apiVersion, "v1");
    assert.equal(probe.appsandbox.expectedVersion, "0.1.15");
    assert.equal(probe.appsandbox.exeSha256, fx.exeHash);
    assert.equal(probe.template.present, true);
    assert.equal(probe.template.id, "template-0123456789abcdef");
    assert.equal(probe.template.ready, true);
    assert.equal(probe.template.guestOs, "windows11");
    assert.equal(probe.vm.name, WINDOWS_VM_DEFAULT_NAME);
    assert.equal(probe.vm.id, null);
    assert.equal(probe.bridge.localVersion, "0.16.0");
    assert.equal(probe.bridge.localSha256, fx.bridgeHash);
    assert.equal(probe.bridge.installedVersion, "0.16.0");
    assert.equal(probe.ssh.keyPresent, true);
    assert.equal(probe.ssh.sshState, null);
    assert.equal(probe.ssh.sshExePath, fx.paths.sshExe);

    assert.ok(server.requests.every((request) => request.method === "GET"), "探测不能发写请求");
    assert.deepEqual(
      server.requests.map((request) => request.url).sort(),
      ["/v1/host", "/v1/templates", "/v1/version", "/v1/vms"].sort(),
    );
  });

  it("已有目标 VM（running + ssh ready）：回填 vm / ssh 事实且仍只读", async () => {
    const { probe, server } = await runProbe({
      vms: [
        {
          id: "vm-0123456789abcdef",
          name: WINDOWS_VM_DEFAULT_NAME,
          osType: "windows11",
          state: "online",
          running: true,
          ramMb: 4096,
          cpuCores: 2,
          hddGb: 64,
        },
      ],
    });
    assert.equal(probe.ready, true, JSON.stringify(probe.blockers));
    assert.equal(probe.vm.id, "vm-0123456789abcdef");
    assert.equal(probe.vm.state, "online");
    assert.equal(probe.vm.running, true);
    assert.equal(probe.vm.ramMb, 4096);
    assert.equal(probe.vm.cpuCores, 2);
    assert.equal(probe.vm.hddGb, 64);
    assert.equal(probe.ssh.sshState, 4);
    assert.ok(server.requests.some((request) => request.url === "/v1/vm-ids/vm-0123456789abcdef/sshInfo"));
    assert.ok(server.requests.every((request) => request.method === "GET"));
  });

  it("无 VM 且 SSH key 还没生成：不报 ssh-not-ready（创建时再部署）", async () => {
    const fx = fixture();
    fs.rmSync(fx.paths.sshKey);
    const { probe } = await runProbe({}, { fixture: fx });
    assert.equal(probe.ready, true, JSON.stringify(probe.blockers));
    assert.equal(probe.ssh.keyPresent, false);
    assert.ok(!codes(probe).includes("ssh-not-ready"));
  });

  it("探测不写文件（目录清单与 manifest 内容不变）", async () => {
    const fx = fixture();
    const manifestBefore = fs.readFileSync(fx.paths.manifest, "utf8");
    const homeBefore = fs.readdirSync(fx.paths.home).sort();
    const result = await runProbe({}, { fixture: fx });
    assert.equal(result.probe.ready, true);
    assert.equal(fs.readFileSync(fx.paths.manifest, "utf8"), manifestBefore);
    assert.deepEqual(fs.readdirSync(fx.paths.home).sort(), homeBefore);
  });
});

describe("probeWindowsVm：开关与平台", () => {
  it("flag 未设：返回 feature-disabled（即使其他条件都满足）", async () => {
    const fx = fixture();
    const server = await startAppsandbox();
    servers.push(server);
    fx.writeHostJson(server.port);
    const probe = await probeWindowsVm({
      paths: fx.paths,
      platform: "win32",
      env: {},
      hostMemory: HOST_MEMORY,
    });
    assert.equal(probe.ready, false);
    const blocker = probe.blockers.find((item) => item.code === "feature-disabled");
    assert.ok(blocker !== undefined);
    assert.equal(blocker.facts["env"], COMPUTER_USE_WINDOWS_VM_ENV);
  });

  it("env 打开 flag（大小写不敏感）才可能 ready", async () => {
    const fx = fixture();
    const server = await startAppsandbox();
    servers.push(server);
    fx.writeHostJson(server.port);
    const probe = await probeWindowsVm({
      paths: fx.paths,
      platform: "win32",
      env: { [COMPUTER_USE_WINDOWS_VM_ENV]: "TRUE" },
      hostMemory: HOST_MEMORY,
    });
    assert.equal(probe.ready, true, JSON.stringify(probe.blockers));
  });

  it("非 win32：unsupported-platform", async () => {
    const { probe } = await runProbe({}, { platform: "darwin" });
    assert.equal(probe.ready, false);
    assert.ok(codes(probe).includes("unsupported-platform"));
  });
});

describe("probeWindowsVm：AppSandbox 阻塞项", () => {
  it("host.json 缺失：appsandbox-missing", async () => {
    const { probe } = await runProbe({}, { skipHostJson: true });
    assert.equal(probe.appsandbox.present, false);
    const blocker = probe.blockers.find((item) => item.code === "appsandbox-missing");
    assert.ok(blocker !== undefined);
    assert.match(blocker.facts["hostJsonPath"] ?? "", /host\.json$/);
  });

  it("401：appsandbox-auth，不泄露 token", async () => {
    const { probe, fx } = await runProbe({ unauthorized: true });
    const blocker = probe.blockers.find((item) => item.code === "appsandbox-auth");
    assert.ok(blocker !== undefined);
    assert.ok(!JSON.stringify(probe).includes("test-token-secret"));
    assert.ok(!probe.blockers.some((item) => item.code === "appsandbox-unreachable"));
    assert.equal(probe.appsandbox.present, true);
    assert.ok(fx.paths.hostJson.endsWith("host.json"));
  });

  it("连不上 / 超时：appsandbox-unreachable", async () => {
    const server = await startAppsandbox();
    const port = server.port;
    await server.close();
    servers.splice(servers.indexOf(server), 1);
    const fx = fixture();
    fx.writeHostJson(port);
    const probe = await probeWindowsVm({
      paths: fx.paths,
      platform: "win32",
      enabled: true,
      hostMemory: HOST_MEMORY,
      timeoutMs: 500,
    });
    assert.equal(probe.ready, false);
    assert.ok(codes(probe).includes("appsandbox-unreachable"));
  });

  it("API 超时（不抛未捕获异常）：appsandbox-unreachable + reason=timeout", async () => {
    const { probe } = await runProbe({ delayMs: 200 }, { timeoutMs: 25 });
    const blocker = probe.blockers.find((item) => item.code === "appsandbox-unreachable");
    assert.ok(blocker !== undefined);
    assert.equal(blocker.facts["reason"], "timeout");
  });

  it("HTTP 500 / 坏 JSON：app-sandbox-error", async () => {
    const failed = await runProbe({ failPath: "/v1/version" });
    assert.ok(failed.probe.blockers.some((item) => item.code === "app-sandbox-error" && item.facts["status"] === "500"));
    const malformed = await runProbe({ malformedPath: "/v1/host" });
    assert.ok(
      malformed.probe.blockers.some(
        (item) => item.code === "app-sandbox-error" && item.facts["errorName"] === "invalid-json",
      ),
    );
  });

  it("AppSandbox.exe 缺失：appsandbox-missing 阻塞且不能 ready", async () => {
    const fxMissing = fixture();
    fs.rmSync(fxMissing.paths.appsandboxExe);
    const { probe } = await runProbe({}, { fixture: fxMissing });
    assert.equal(probe.ready, false);
    assert.equal(probe.appsandbox.exeSha256, null);
    const blocker = probe.blockers.find((item) => item.code === "appsandbox-missing" && item.facts["exePath"] === fxMissing.paths.appsandboxExe);
    assert.ok(blocker !== undefined);
    assert.equal(blocker.facts["reason"], "exe-missing");
  });

  it("版本 / API 版本 / exe 哈希与 manifest 不符：appsandbox-version-mismatch", async () => {
    const fx = fixture();
    fx.updateManifest((manifest) => {
      const appsandbox = manifest["appsandbox"] as Record<string, unknown>;
      appsandbox["version"] = "0.1.14";
      appsandbox["apiVersion"] = "v2";
      appsandbox["exeSha256"] = `sha256:${"d".repeat(64)}`;
    });
    const { probe } = await runProbe({}, { fixture: fx });
    const mismatches = probe.blockers.filter((item) => item.code === "appsandbox-version-mismatch");
    assert.ok(mismatches.some((item) => item.facts["field"] === "version"));
    assert.ok(mismatches.some((item) => item.facts["field"] === "apiVersion"));
    assert.ok(mismatches.some((item) => item.facts["field"] === "exeSha256"));
  });

  it("capabilities 缺项 / 缺 windows11：appsandbox-capability-missing", async () => {
    const capabilities: Record<string, unknown> = {
      templates: true,
      screenshots: true,
      input: true,
      sshSessions: true,
      fileTransfers: false,
      guestOs: ["ubuntu2604lts"],
    };
    const { probe } = await runProbe({ version: { ...DEFAULT_VERSION, capabilities } });
    const blockers = probe.blockers.filter((item) => item.code === "appsandbox-capability-missing");
    assert.ok(blockers.some((item) => (item.facts["missing"] ?? "").includes("fileTransfers")), JSON.stringify(probe.blockers));
    assert.ok(blockers.some((item) => item.facts["missing"] === "guestOs.windows11"));
  });
});

describe("probeWindowsVm：manifest / 模板阻塞项", () => {
  it("manifest 缺失：template-missing；损坏：template-unhealthy", async () => {
    const fx1 = fixture();
    fs.rmSync(fx1.paths.manifest);
    const missing = await runProbe({}, { fixture: fx1 });
    assert.ok(codes(missing.probe).includes("template-missing"));

    const fx2 = fixture();
    fs.writeFileSync(fx2.paths.manifest, "{bad");
    const corrupt = await runProbe({}, { fixture: fx2 });
    const blocker = corrupt.probe.blockers.find((item) => item.code === "template-unhealthy");
    assert.ok(blocker !== undefined);
    assert.equal(blocker.facts["reason"], "corrupt");
  });

  it("health 未过 / 资源过低 / flags 未开：阻断并带事实", async () => {
    const fx1 = fixture();
    fx1.updateManifest((manifest) => {
      manifest["health"] = { status: "failed", checkedAt: "2026-12-16T00:00:00.000Z", detail: "uia failed" };
    });
    const unhealthy = await runProbe({}, { fixture: fx1 });
    assert.ok(unhealthy.probe.blockers.some((item) => item.code === "template-unhealthy" && item.facts["status"] === "failed"));

    const fx2 = fixture();
    fx2.updateManifest((manifest) => {
      const template = manifest["template"] as Record<string, unknown>;
      template["ramMb"] = 2048;
      template["hddGb"] = 32;
      template["sshDeployKey"] = false;
    });
    const invalid = await runProbe({}, { fixture: fx2 });
    const blockers = invalid.probe.blockers.filter((item) => item.code === "vm-invalid-config");
    assert.ok(blockers.some((item) => item.facts["field"] === "template.resources"));
    assert.ok(blockers.some((item) => item.facts["field"] === "template.flags"));
  });

  it("manifest / 列表 guestOs 非 windows11：template-not-windows11", async () => {
    const fx1 = fixture();
    fx1.updateManifest((manifest) => {
      (manifest["template"] as Record<string, unknown>)["guestOs"] = "ubuntu2604lts";
    });
    const fromManifest = await runProbe({}, { fixture: fx1 });
    assert.ok(codes(fromManifest.probe).includes("template-not-windows11"));

    const fromList = await runProbe({
      templates: [{ ...(DEFAULT_TEMPLATES as Array<Record<string, unknown>>)[0], osType: "ubuntu2604lts" }],
    });
    assert.ok(codes(fromList.probe).includes("template-not-windows11"));
  });

  it("模板列表里没有 / 未 ready：template-missing / template-unhealthy", async () => {
    const missing = await runProbe({ templates: [] });
    assert.ok(codes(missing.probe).includes("template-missing"));

    const notReady = await runProbe({
      templates: [{ ...(DEFAULT_TEMPLATES as Array<Record<string, unknown>>)[0], ready: false, state: "building" }],
    });
    const blocker = notReady.probe.blockers.find((item) => item.code === "template-unhealthy");
    assert.ok(blocker !== undefined);
    assert.equal(blocker.facts["state"], "building");
    assert.equal(notReady.probe.template.ready, false);
  });
});

describe("probeWindowsVm：本地文件 / SSH / VM / 资源边界", () => {
  it("OpenSSH 缺失：openssh-missing", async () => {
    const fx = fixture();
    fs.rmSync(fx.paths.sshExe);
    const { probe } = await runProbe({}, { fixture: fx });
    assert.ok(codes(probe).includes("openssh-missing"));
  });

  it("bridge exe 缺失 / 哈希不符 / 版本不符", async () => {
    const fxMissing = fixture();
    fs.rmSync(fxMissing.paths.bridgeExe);
    assert.ok(codes((await runProbe({}, { fixture: fxMissing })).probe).includes("bridge-missing"));

    const fxHash = fixture();
    fs.writeFileSync(fxHash.paths.bridgeExe, "other-bridge-binary");
    assert.ok(codes((await runProbe({}, { fixture: fxHash })).probe).includes("bridge-hash-mismatch"));

    const fxVersion = fixture();
    fs.writeFileSync(fxVersion.paths.bridgeVersionFile, "0.15.1\n");
    assert.ok(codes((await runProbe({}, { fixture: fxVersion })).probe).includes("bridge-version-mismatch"));
  });

  it("已有 VM 的 SSH 未就绪 / 配置低于下限：ssh-not-ready / vm-invalid-config", async () => {
    const baseVm = {
      id: "vm-0123456789abcdef",
      name: WINDOWS_VM_DEFAULT_NAME,
      osType: "windows11",
      state: "online",
      running: true,
      ramMb: 4096,
      cpuCores: 2,
      hddGb: 64,
    };
    const sshBad = await runProbe({
      vms: [baseVm],
      sshInfo: { ...DEFAULT_SSH_INFO, sshState: 2, keyDeployed: false },
    });
    assert.ok(codes(sshBad.probe).includes("ssh-not-ready"));

    const keyMissing = fixture();
    fs.rmSync(keyMissing.paths.sshKey);
    const sshKey = await runProbe({ vms: [baseVm] }, { fixture: keyMissing });
    assert.ok(codes(sshKey.probe).includes("ssh-not-ready"), JSON.stringify(sshKey.probe.blockers));

    const configBad = await runProbe({
      vms: [{ ...baseVm, ramMb: 2048, cpuCores: 1, hddGb: 32 }],
    });
    const blockers = configBad.probe.blockers.filter((item) => item.code === "vm-invalid-config");
    assert.ok(blockers.some((item) => item.facts["field"] === "vm.ramMb"));
    assert.ok(blockers.some((item) => item.facts["field"] === "vm.cpuCores"));
    assert.ok(blockers.some((item) => item.facts["field"] === "vm.hddGb"));
  });

  it("没有目标 VM 但已有别的 VM：instance-limit", async () => {
    const { probe } = await runProbe({
      vms: [{ id: "vm-ffffffffffffffff", name: "other-vm", osType: "windows11", state: "stopped", running: false }],
    });
    const blocker = probe.blockers.find((item) => item.code === "instance-limit");
    assert.ok(blocker !== undefined);
    assert.equal(blocker.facts["maxInstances"], "1");
    assert.match(blocker.facts["names"] ?? "", /other-vm/);
  });

  it("有目标 VM 但总 VM 数超限：instance-limit 也要报", async () => {
    const targetVm = {
      id: "vm-0123456789abcdef",
      name: WINDOWS_VM_DEFAULT_NAME,
      osType: "windows11",
      state: "stopped",
      running: false,
      ramMb: 4096,
      cpuCores: 2,
      hddGb: 64,
    };
    const { probe } = await runProbe({
      vms: [targetVm, { id: "vm-ffffffffffffffff", name: "other-vm", osType: "windows11", state: "stopped", running: false }],
    });
    const blocker = probe.blockers.find((item) => item.code === "instance-limit");
    assert.ok(blocker !== undefined);
    assert.equal(blocker.facts["targetPresent"], "true");
    assert.equal(blocker.facts["instances"], "2");
  });

  it("打包版缺 bridge 版本旁注：不静默跳过，报 bridge-version-mismatch + 事实", async () => {
    const fx = fixture();
    fs.rmSync(fx.paths.bridgeVersionFile);
    const { probe } = await runProbe({}, { fixture: fx });
    const blocker = probe.blockers.find((item) => item.code === "bridge-version-mismatch");
    assert.ok(blocker !== undefined);
    assert.equal(blocker.facts["actual"], "unknown");
    assert.equal(blocker.facts["reason"], "local-version-missing");
    assert.equal(blocker.facts["expected"], "0.16.0");
    assert.equal(probe.bridge.installedVersion, null);
    assert.equal(probe.ready, false);
    assert.match(blocker.facts["bridgeVersionFile"] ?? "", /orbita-guest-bridge.version$/);
  });

  it("资源边界：磁盘 / CPU / host RAM / 宿主可用内存", async () => {
    const disk = await runProbe({ host: { ...DEFAULT_HOST, freeGb: 10 } });
    assert.ok(codes(disk.probe).includes("insufficient-disk"));
    assert.ok(disk.probe.blockers.some((item) => item.code === "insufficient-disk" && item.facts["freeGb"] === "10"));

    const cpu = await runProbe({ host: { ...DEFAULT_HOST, hostCores: 1 } });
    assert.ok(codes(cpu.probe).includes("insufficient-cpu"));

    const hostRam = await runProbe({ host: { ...DEFAULT_HOST, hostRamMb: 2048 } });
    assert.ok(hostRam.probe.blockers.some((item) => item.code === "insufficient-memory" && item.facts["hostRamMb"] === "2048"));

    const mem = await runProbe(
      {},
      { hostMemory: { totalBytes: 8 * 1024 ** 3, availableBytes: 7 * 1024 ** 3 } },
    );
    const memBlocker = mem.probe.blockers.find((item) => item.code === "insufficient-memory");
    assert.ok(memBlocker !== undefined);
    assert.ok(memBlocker.facts["instanceBytes"] !== undefined);
  });
});
