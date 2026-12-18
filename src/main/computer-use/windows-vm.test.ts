/**
 * WindowsVmSandboxProvider：用假 AppSandbox client / 假 bridge / 假 TCP 客户端验
 * 生命周期、幂等、失败自清理、车道回执映射、文件上传下载、Viewer 与能力声明。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  COMPUTER_USE_DESKTOP_KEY,
  WINDOWS_VM_CPU_CORES,
  WINDOWS_VM_DEFAULT_NAME,
  WINDOWS_VM_HDD_GB,
  WINDOWS_VM_RAM_MB,
  computerUseGuestCommands,
  windowsVmProbeSkeleton,
  type SandboxStatus,
  type WindowsVmProbe,
} from "../../shared/computer-use.ts";
import {
  AppsandboxClient,
  AppsandboxClientError,
  type AppsandboxSshInfo,
  type AppsandboxVm,
  type AppsandboxVmCreateRequest,
} from "./appsandbox-client.ts";
import {
  GuestBridgeTcpError,
  type GuestBridgeTcpClientLike,
  type GuestBridgeTcpReply,
} from "./guest-bridge-tcp.ts";
import { WindowsVmSandboxProvider, WINDOWS_VM_CAPABILITIES, type WindowsVmProviderDeps } from "./windows-vm.ts";
import type { BridgeInfo } from "./bridge-ready.ts";
import type { TunnelHandle, WindowsVmBridgePort } from "./windows-vm-bridge.ts";
import type { WindowsVmPaths } from "./windows-vm-config.ts";

interface ClientCalls {
  find: number;
  create: AppsandboxVmCreateRequest[];
  start: string[];
  stop: string[];
  delete: string[];
  displayOpen: string[];
  displayClose: string[];
  transfers: Record<string, unknown>[];
  cancels: string[];
}

class FakeClient {
  readonly calls: ClientCalls = {
    find: 0,
    create: [],
    start: [],
    stop: [],
    delete: [],
    displayOpen: [],
    displayClose: [],
    transfers: [],
    cancels: [],
  };
  vms: AppsandboxVm[] = [];
  sshInfoValue: AppsandboxSshInfo = { user: "orbita", port: 2222, sshState: 4, keyDeployed: true, enabled: true };
  vmPollCount = 0;
  onlineAfterPolls = 1;
  displayStatuses: Array<Record<string, unknown>> = [{ ready: true, open: false }];
  displayOpenError: Error | null = null;
  stopError: Error | null = null;
  createError: Error | null = null;
  deleteError: Error | null = null;
  transferContent: Record<string, string> = {};
  transferFail = false;
  transferStartError: Error | null = null;

  async findVmByName(name: string): Promise<AppsandboxVm | null> {
    this.calls.find += 1;
    return this.vms.find((vm) => vm.name === name) ?? null;
  }

  async create(body: AppsandboxVmCreateRequest): Promise<Record<string, unknown>> {
    this.calls.create.push(body);
    if (this.createError !== null) throw this.createError;
    const vm: AppsandboxVm = {
      id: `vm-${String(this.vms.length + 1).padStart(16, "0")}`,
      name: body.name,
      osType: body.osType,
      state: "booting",
      running: false,
      ramMb: body.ramMb,
      hddGb: body.hddGb,
      cpuCores: body.cpuCores,
    };
    this.vms.push(vm);
    return { ok: true, accepted: true, id: vm.id };
  }

  async vm(id: string): Promise<AppsandboxVm> {
    const vm = this.vms.find((entry) => entry.id === id);
    if (vm === undefined) throw new AppsandboxClientError("app-sandbox-error", { errorName: "not_found" });
    if (vm.running !== true && vm.state !== "stopped") {
      this.vmPollCount += 1;
      if (this.vmPollCount >= this.onlineAfterPolls) {
        vm.state = "online";
        vm.running = true;
      }
    }
    return { ...vm };
  }

  async start(id: string): Promise<Record<string, unknown>> {
    this.calls.start.push(id);
    const vm = this.vms.find((entry) => entry.id === id);
    if (vm !== undefined) {
      vm.running = true;
      vm.state = "online";
    }
    return { ok: true, accepted: true };
  }

  async stop(id: string): Promise<Record<string, unknown>> {
    this.calls.stop.push(id);
    if (this.stopError !== null) throw this.stopError;
    const vm = this.vms.find((entry) => entry.id === id);
    if (vm !== undefined) {
      vm.running = false;
      vm.state = "stopped";
    }
    return { ok: true, accepted: true };
  }

  async sshInfo(id: string): Promise<AppsandboxSshInfo> {
    void id;
    return { ...this.sshInfoValue };
  }

  async deleteVm(id: string): Promise<Record<string, unknown>> {
    this.calls.delete.push(id);
    if (this.deleteError !== null) throw this.deleteError;
    this.vms = this.vms.filter((entry) => entry.id !== id);
    return { ok: true, accepted: true };
  }

  async displayStatus(id: string): Promise<Record<string, unknown>> {
    void id;
    if (this.displayStatuses.length > 1) return this.displayStatuses.shift() as Record<string, unknown>;
    return this.displayStatuses[0] ?? { ready: true };
  }

  async displayOpen(id: string): Promise<Record<string, unknown>> {
    this.calls.displayOpen.push(id);
    if (this.displayOpenError !== null) throw this.displayOpenError;
    return { ok: true, displayOpen: true };
  }

  async displayClose(id: string): Promise<Record<string, unknown>> {
    this.calls.displayClose.push(id);
    return { ok: true, displayOpen: false };
  }

  async fileTransferStart(vmId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    void vmId;
    this.calls.transfers.push(body);
    if (this.transferStartError !== null) throw this.transferStartError;
    if (this.transferFail) {
      return { transferId: "ft-1", state: "failed", errorName: "denied", error: "denied" };
    }
    if (body["direction"] === "fromGuest") {
      const hostPath = String(body["hostPath"] ?? "");
      const guestPath = String(body["guestPath"] ?? "");
      const name = guestPath.split("\\").pop() ?? "";
      const content = this.transferContent[name];
      if (content !== undefined) fs.writeFileSync(hostPath, content);
    }
    return { transferId: "ft-1", state: "queued" };
  }

  async fileTransferStatus(): Promise<Record<string, unknown>> {
    return { transferId: "ft-1", state: "completed" };
  }

  async fileTransferCancel(vmId: string, transferId: string): Promise<Record<string, unknown>> {
    void vmId;
    this.calls.cancels.push(transferId);
    return { transferId, state: "cancelled" };
  }
}

function makePaths(dir: string): WindowsVmPaths {
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const manifest = path.join(home, "manifest.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      schema: 1,
      name: "orbita-windows-ltsc2024",
      appsandbox: { version: "0.1.15", apiVersion: "v1", exeSha256: `sha256:${"a".repeat(64)}` },
      template: {
        id: "template-0123456789abcdef",
        name: "orbita-windows-ltsc2024",
        guestOs: "windows11",
        ramMb: 4096,
        cpuCores: 2,
        hddGb: 64,
        testMode: true,
        sshEnabled: true,
        sshDeployKey: true,
      },
      bridge: { version: "0.16.0", sha256: `sha256:${"b".repeat(64)}` },
      health: { status: "passed", checkedAt: "2026-12-16T00:00:00.000Z" },
    }),
  );
  return {
    home,
    manifest,
    hostJson: path.join(dir, "host.json"),
    sshExe: path.join(dir, "ssh.exe"),
    sshKey: path.join(dir, "id_appsandbox"),
    sshKnownHosts: path.join(dir, "known_hosts"),
    bridgeExe: path.join(dir, "orbita-guest-bridge.exe"),
    bridgeVersionFile: path.join(dir, "version.txt"),
    appsandboxExe: path.join(dir, "AppSandbox.exe"),
  };
}

interface FakeBridge extends WindowsVmBridgePort {
  installed: boolean;
  deployCalls: Array<{ vmId: string; version: string }>;
  waitCalls: Array<{ vmId: string; version: string }>;
  tunnelCalls: Array<{ guestPort: number }>;
  tunnels: Array<{ handle: TunnelHandle; closed: number }>;
  deployError: Error | null;
  tunnelError: Error | null;
  bridgeInfo: BridgeInfo;
  waitFailuresRemaining: number;
}

function makeBridge(overrides: Partial<FakeBridge> = {}): FakeBridge {
  const bridge: FakeBridge = {
    installed: false,
    deployCalls: [],
    waitCalls: [],
    tunnelCalls: [],
    tunnels: [],
    deployError: null,
    tunnelError: null,
    waitFailuresRemaining: 0,
    bridgeInfo: {
      version: "0.16.0",
      pid: 10,
      tcp: { port: 40001, token: "bridge-token", ipv4: ["127.0.0.1"] },
      loopback: true,
    },
    async isInstalled() {
      return bridge.installed;
    },
    async deploy(vmId, _sshInfo, version) {
      bridge.deployCalls.push({ vmId, version });
      if (bridge.deployError !== null) throw bridge.deployError;
      bridge.installed = true;
      return { startupPath: guestStartupPath(version) };
    },
    async waitForBridgeInfo(vmId, version) {
      bridge.waitCalls.push({ vmId, version });
      if (bridge.waitFailuresRemaining > 0) {
        bridge.waitFailuresRemaining -= 1;
        throw new Error("bridge.json stale / killed");
      }
      return bridge.bridgeInfo;
    },
    async openTunnel(_sshInfo, guestPort) {
      bridge.tunnelCalls.push({ guestPort });
      if (bridge.tunnelError !== null) throw bridge.tunnelError;
      const record = {
        handle: {
          pid: 7777,
          localPort: 51000,
          close: async () => {
            record.closed += 1;
          },
        } as TunnelHandle,
        closed: 0,
      };
      bridge.tunnels.push(record);
      return record.handle;
    },
    ...overrides,
  };
  return bridge;
}

function guestStartupPath(version: string): string {
  return `C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\orbita-bridge-${version}.cmd`;
}

interface FakeTcp extends GuestBridgeTcpClientLike {
  connectCalls: number;
  pingCalls: number;
  closed: number;
  requests: Array<{ command: string; fields: Record<string, unknown> }>;
  handler: (command: string, fields: Record<string, unknown>) => { resp: Record<string, unknown>; jpeg?: Uint8Array } | Promise<{ resp: Record<string, unknown>; jpeg?: Uint8Array }>;
  pingError: Error | null;
}

function makeTcp(): FakeTcp {
  const tcp: FakeTcp = {
    connectCalls: 0,
    pingCalls: 0,
    closed: 0,
    requests: [],
    pingError: null,
    handler: () => ({ resp: { ok: true } }),
    async connect() {
      tcp.connectCalls += 1;
    },
    async request(command, fields = {}) {
      tcp.requests.push({ command, fields });
      const reply = await tcp.handler(command, fields);
      if (reply.resp["ok"] === false) {
        const message = typeof reply.resp["error"] === "string" ? reply.resp["error"] : "rejected";
        throw new GuestBridgeTcpError("rejected", message, "refused");
      }
      return { resp: reply.resp, jpeg: reply.jpeg };
    },
    async ping() {
      tcp.pingCalls += 1;
      if (tcp.pingError !== null) throw tcp.pingError;
    },
    close() {
      tcp.closed += 1;
    },
    isConnected() {
      return true;
    },
  };
  return tcp;
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-wvm-provider-"));
  tempDirs.push(dir);
  return dir;
}

function readyProbe(): WindowsVmProbe {
  const probe = windowsVmProbeSkeleton("win32");
  probe.ready = true;
  return probe;
}

interface Harness {
  provider: WindowsVmSandboxProvider;
  client: FakeClient;
  bridge: FakeBridge;
  tcp: FakeTcp;
  events: SandboxStatus[];
  paths: WindowsVmPaths;
  dir: string;
  providerDeps: WindowsVmProviderDeps;
}

function harness(
  options: {
    client?: FakeClient;
    bridge?: FakeBridge;
    tcp?: FakeTcp;
    probe?: () => Promise<WindowsVmProbe>;
    overrides?: Partial<WindowsVmProviderDeps>;
  } = {},
): Harness {
  const dir = tmpDir();
  const paths = makePaths(dir);
  const client = options.client ?? new FakeClient();
  const bridge = options.bridge ?? makeBridge();
  const tcp = options.tcp ?? makeTcp();
  const events: SandboxStatus[] = [];
  const providerDeps: WindowsVmProviderDeps = {
    paths,
    probe: options.probe ?? (async () => readyProbe()),
    client: client as unknown as AppsandboxClient,
    bridge,
    createTcpClient: () => tcp,
    onStatus: (status) => events.push(status),
    log: () => undefined,
    sleep: async () => undefined,
    onlineTimeoutMs: 300,
    onlinePollMs: 1,
    stopTimeoutMs: 200,
    stopPollMs: 1,
    tunnelPingRetries: 2,
    tunnelPingRetryMs: 1,
    guestTimeoutMs: 1000,
    fileTransferTimeoutMs: 200,
    fileTransferPollMs: 1,
    displayReadyTimeoutMs: 100,
    displayPollMs: 1,
    ...options.overrides,
  };
  const provider = new WindowsVmSandboxProvider(providerDeps);
  return { provider, client, bridge, tcp, events, paths, dir, providerDeps };
}

describe("WindowsVmSandboxProvider：生命周期", () => {
  it("能力声明与计划同源；桌面租约固定全局独占", () => {
    assert.deepEqual(WINDOWS_VM_CAPABILITIES, {
      gui: true,
      realPointer: true,
      screenshot: true,
      windows: true,
      uia: true,
      evidence: "value",
      cdp: true,
      sandboxFiles: true,
      desktopScope: "shared",
      snapshot: "none",
    });
    const h = harness();
    assert.equal(h.provider.id, "windows-vm");
    assert.deepEqual(h.provider.capabilities, WINDOWS_VM_CAPABILITIES);
    assert.equal(h.provider.desktopKey("s1"), COMPUTER_USE_DESKTOP_KEY);
  });

  it("首次 start：创建 → 等在线/SSH → 投放 → 重启一次 → bridge.json → 隧道 → ping", async () => {
    const h = harness();
    const result = await h.provider.start();
    assert.deepEqual(result, { ok: true });
    assert.equal(h.client.calls.create.length, 1);
    const created = h.client.calls.create[0];
    assert.ok(created !== undefined);
    assert.equal(created.name, WINDOWS_VM_DEFAULT_NAME);
    assert.equal(created.osType, "windows11");
    assert.equal(created.templateId, "template-0123456789abcdef");
    assert.equal(created.ramMb, WINDOWS_VM_RAM_MB);
    assert.equal(created.hddGb, WINDOWS_VM_HDD_GB);
    assert.equal(created.cpuCores, WINDOWS_VM_CPU_CORES);
    assert.equal(created.testMode, true);
    assert.equal(created.sshEnabled, true);
    assert.equal(created.sshDeployKey, true);
    // 真实 AppSandbox POST /v1/vms 强制 adminUser/adminPass（模板克隆也要）
    assert.equal(typeof created.adminUser, "string");
    assert.ok((created.adminUser ?? "").length > 0 && (created.adminUser ?? "").length <= 20);
    assert.equal(typeof created.adminPass, "string");
    assert.ok((created.adminPass ?? "").length >= 12 && (created.adminPass ?? "").length <= 127);
    assert.ok(!JSON.stringify(h.provider.status()).includes(created.adminPass ?? "__none__"));
    assert.equal(h.bridge.deployCalls.length, 1);
    assert.equal(h.bridge.deployCalls[0]?.version, "0.16.0");
    // 重启一次：deploy 后 stop，再 start
    assert.equal(h.client.calls.stop.length, 1);
    assert.equal(h.client.calls.start.length, 1);
    assert.equal(h.bridge.waitCalls.length, 1);
    assert.equal(h.bridge.tunnelCalls.length, 1);
    assert.equal(h.bridge.tunnelCalls[0]?.guestPort, 40001);
    assert.equal(h.tcp.connectCalls, 1);
    assert.equal(h.tcp.pingCalls, 1);
    assert.equal(h.provider.status().state, "running");
    const status = h.provider.status();
    if (status.state === "running") {
      assert.equal(status.backend, "windows-vm");
      assert.equal(status.bridgeVersion, "0.16.0");
    }
    assert.deepEqual(
      h.events.map((event) => event.state),
      ["starting", "running"],
    );
    assert.equal((await h.provider.probe()).ready, true);
  });

  it("重复 start 幂等：已有 VM + 已安装 bridge → 不创建、不投放、不重启", async () => {
    const h = harness();
    await h.provider.start();
    await h.provider.stop();
    const stopCountBefore = h.client.calls.stop.length;
    const startCountBefore = h.client.calls.start.length;
    h.bridge.installed = true;
    h.client.onlineAfterPolls = 1;
    h.client.vmPollCount = 0;
    // 停止后的 VM 是 stopped：第二次 start 只启动它，不重建
    const second = await h.provider.start();
    assert.deepEqual(second, { ok: true });
    assert.equal(h.client.calls.create.length, 1);
    assert.equal(h.bridge.deployCalls.length, 1);
    assert.equal(h.client.calls.stop.length, stopCountBefore, "不重复重启（不额外 stop）");
    assert.equal(h.client.calls.start.length, startCountBefore + 1, "只启动已有 VM 一次");
    assert.equal(h.provider.status().state, "running");
  });

  it("并发 start 共享同一次启动：只创建一次、只建一条隧道", async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.provider.start(), h.provider.start()]);
    assert.deepEqual(a, { ok: true });
    assert.deepEqual(b, { ok: true });
    assert.equal(h.client.calls.create.length, 1);
    assert.equal(h.bridge.deployCalls.length, 1);
    assert.equal(h.bridge.tunnelCalls.length, 1);
    assert.equal(h.tcp.connectCalls, 1);
  });

  it("probe 未过：start 拒绝、不建 VM、状态 error", async () => {
    const h = harness({
      probe: async () => {
        const probe = windowsVmProbeSkeleton("win32");
        probe.blockers.push({ code: "appsandbox-missing", facts: { hostJsonPath: "C:\\ProgramData\\AppSandbox\\host.json" } });
        return probe;
      },
    });
    const result = await h.provider.start();
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /appsandbox-missing/);
    assert.equal(h.client.calls.create.length, 0);
    assert.equal(h.provider.status().state, "error");
    if (result.ok === false && "code" in result) {
      assert.equal(result.code, "start-failed");
      assert.match(result.facts?.["detail"] ?? "", /appsandbox-missing/);
    }
    const status = h.provider.status();
    if (status.state === "error") {
      assert.equal(status.code, "start-failed");
      assert.match(status.facts?.["detail"] ?? "", /appsandbox-missing/);
    }
  });

  it("本次新建 VM 在部署失败时：清理隧道/端口，停 VM 但保留磁盘（不 delete）", async () => {
    const bridge = makeBridge({ deployError: new Error("transfer denied") });
    const h = harness({ bridge });
    const result = await h.provider.start();
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /transfer denied/);
    assert.equal(h.client.calls.create.length, 1);
    assert.equal(h.client.calls.delete.length, 0, "不自动删除用户 25–40 GB 磁盘");
    assert.equal(h.client.calls.stop.length, 1, "本次新建失败时停止 VM");
    assert.equal(h.provider.status().state, "error");
    assert.equal(h.tcp.connectCalls, 0);
  });

  it("隧道已开后 ping 失败：关闭隧道与 TCP 客户端，状态 error", async () => {
    const tcp = makeTcp();
    tcp.pingError = new Error("ping failed");
    const h = harness({ tcp });
    const result = await h.provider.start();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /ping failed/);
      assert.equal(result.code, "start-failed");
      assert.match(result.facts?.["detail"] ?? "", /ping failed/);
    }
    assert.equal(h.bridge.tunnels.length, 1);
    assert.equal(h.bridge.tunnels[0]?.closed, 1, "失败时按 PID 清的隧道 close 被调用");
    assert.equal(tcp.closed >= 1, true);
    assert.equal(h.provider.status().state, "error");
  });

  it("stop：清理 tcp/tunnel、关闭 viewer、停止 VM 并保留磁盘；已 off 时幂等", async () => {
    const h = harness();
    assert.deepEqual(await h.provider.stop(), { ok: true });
    await h.provider.start();
    const result = await h.provider.stop();
    assert.deepEqual(result, { ok: true });
    assert.equal(h.tcp.closed, 1);
    assert.equal(h.bridge.tunnels[0]?.closed, 1);
    assert.deepEqual(h.client.calls.displayClose, ["vm-0000000000000001"]);
    assert.equal(h.client.calls.stop.at(-1), "vm-0000000000000001");
    assert.equal(h.provider.status().state, "off");
    assert.deepEqual(await h.provider.stop(), { ok: true });
  });

  it("stop 失败：状态 error，不假装 off", async () => {
    const h = harness();
    await h.provider.start();
    h.client.stopError = new Error("stop refused");
    const result = await h.provider.stop();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /stop refused/);
      assert.equal(result.code, "stop-failed");
      assert.match(result.facts?.["detail"] ?? "", /stop refused/);
    }
    assert.equal(h.provider.status().state, "error");
  });

  it("启动 / 停止遇到 AppsandboxClientError：结果与状态都保留 code+facts", async () => {
    const h = harness();
    await h.provider.start();
    h.client.stopError = new AppsandboxClientError("app-sandbox-error", {
      errorName: "stop_failed",
      detail: "stop api refused",
    });
    const stopped = await h.provider.stop();
    assert.equal(stopped.ok, false);
    if (!stopped.ok) {
      assert.equal(stopped.code, "app-sandbox-error");
      assert.equal(stopped.facts?.["detail"], "stop api refused");
    }
    const status = h.provider.status();
    assert.equal(status.state, "error");
    if (status.state === "error") {
      assert.equal(status.code, "app-sandbox-error");
      assert.equal(status.facts?.["detail"], "stop api refused");
    }
  });

  it("bridge.deploy 抛 AppsandboxClientError：start 逐层保留 code+facts（不包成普通错误）", async () => {
    const bridge = makeBridge({
      deployError: new AppsandboxClientError("app-sandbox-error", {
        status: "409",
        errorName: "file_transfer_failed",
        detail: "transfer denied",
      }),
    });
    const h = harness({ bridge });
    const result = await h.provider.start();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "app-sandbox-error");
      assert.equal(result.facts?.["status"], "409");
      assert.equal(result.facts?.["errorName"], "file_transfer_failed");
      assert.equal(result.facts?.["detail"], "transfer denied");
    }
    const status = h.provider.status();
    assert.equal(status.state, "error");
    if (status.state === "error") {
      assert.equal(status.code, "app-sandbox-error");
      assert.equal(status.facts?.["detail"], "transfer denied");
    }
  });

  it("destroy 时 stop 失败不吞：保留 code+facts，不 delete、不假装 off", async () => {
    const h = harness();
    await h.provider.start();
    h.client.stopError = new AppsandboxClientError("app-sandbox-error", {
      status: "500",
      errorName: "stop_failed",
      detail: "stop refused during destroy",
    });
    const result = await h.provider.destroy();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "app-sandbox-error");
      assert.equal(result.facts?.["status"], "500");
      assert.equal(result.facts?.["detail"], "stop refused during destroy");
    }
    assert.equal(h.client.calls.delete.length, 0);
    assert.equal(h.client.vms.length, 1);
    const status = h.provider.status();
    assert.equal(status.state, "error");
    if (status.state === "error") {
      assert.equal(status.code, "app-sandbox-error");
      assert.equal(status.facts?.["detail"], "stop refused during destroy");
    }
  });

  it("destroy 其它名字且目标存在：只删那一台，不动当前 provider 状态与连接", async () => {
    const h = harness();
    await h.provider.start();
    h.client.vms.push({
      id: "vm-other-000000000001",
      name: "other-vm",
      osType: "windows11",
      state: "stopped",
      running: false,
      ramMb: 4096,
      cpuCores: 2,
      hddGb: 64,
    });
    const result = await h.provider.destroy("other-vm");
    assert.deepEqual(result, { ok: true });
    assert.equal(h.client.calls.delete.includes("vm-other-000000000001"), true);
    assert.equal(h.client.vms.some((vm) => vm.name === "other-vm"), false);
    assert.equal(h.client.vms.some((vm) => vm.name === WINDOWS_VM_DEFAULT_NAME), true);
    assert.equal(h.provider.status().state, "running");
    assert.equal(h.tcp.closed, 0);
    assert.equal(h.bridge.tunnels[0]?.closed, 0);
  });

  it("start 时 AppSandbox client 错误保留 code+facts，不丢事实", async () => {
    const h = harness();
    h.client.createError = new AppsandboxClientError("app-sandbox-error", {
      status: "400",
      errorName: "invalid_arg",
      detail: "Username is required.",
    });
    const result = await h.provider.start();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "app-sandbox-error");
      assert.equal(result.facts?.["status"], "400");
      assert.equal(result.facts?.["errorName"], "invalid_arg");
    }
    const status = h.provider.status();
    assert.equal(status.state, "error");
    if (status.state === "error") {
      assert.equal(status.code, "app-sandbox-error");
      assert.equal(status.facts?.["detail"], "Username is required.");
    }
  });

  it("destroy：按入参名字删除（目标错配不删默认 VM）；失败时状态转 error；不存在回 not-found", async () => {
    const h = harness();
    await h.provider.start();
    const stopBefore = h.client.calls.stop.length;
    const displayCloseBefore = h.client.calls.displayClose.length;
    const wrong = await h.provider.destroy("other-vm");
    assert.equal(wrong.ok, false);
    if (!wrong.ok) assert.equal(wrong.code, "not-found");
    assert.equal(h.client.calls.delete.length, 0, "传其它名字不能删默认 VM");
    assert.equal(h.client.calls.stop.length, stopBefore, "错名不能停当前 VM");
    assert.equal(h.client.calls.displayClose.length, displayCloseBefore, "错名不能关当前 Viewer");
    assert.equal(h.client.vms.length, 1);
    assert.equal(h.client.vms[0]?.running, true);
    assert.equal(h.provider.status().state, "running", "错名 destroy 不能把当前 provider 置 off");
    assert.equal(h.tcp.closed, 0, "错名 destroy 不能清当前 TCP");
    assert.equal(h.bridge.tunnels[0]?.closed, 0, "错名 destroy 不能清当前隧道");

    h.client.deleteError = new AppsandboxClientError("app-sandbox-error", { errorName: "busy" });
    const failed = await h.provider.destroy();
    assert.equal(failed.ok, false);
    assert.equal(h.provider.status().state, "error");
    h.client.deleteError = null;

    const result = await h.provider.destroy();
    assert.deepEqual(result, { ok: true });
    assert.equal(h.client.calls.delete.length, 2);
    assert.equal(h.client.vms.length, 0);
    assert.equal(h.provider.status().state, "off");

    const missing = await h.provider.destroy();
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, "not-found");
  });

  it("已装 bridge 但桥被杀/bridge 信息失败：重启 VM 一次自愈", async () => {
    const client = new FakeClient();
    client.vms = [
      {
        id: "vm-0000000000000001",
        name: WINDOWS_VM_DEFAULT_NAME,
        osType: "windows11",
        state: "stopped",
        running: false,
        ramMb: 4096,
        cpuCores: 2,
        hddGb: 64,
      },
    ];
    const bridge = makeBridge({ installed: true, waitFailuresRemaining: 1 });
    const h = harness({ client, bridge });
    const result = await h.provider.start();
    assert.deepEqual(result, { ok: true });
    assert.equal(h.bridge.deployCalls.length, 0, "已装不缺脚本时不重复投放");
    assert.equal(h.bridge.waitCalls.length, 2, "首次失败后重启再试一次");
    assert.equal(h.client.calls.stop.length, 1, "自愈重启 stop 一次");
    assert.equal(h.client.calls.start.length, 2, "初始启动一次 + 自愈重启一次");
  });
});

describe("WindowsVmSandboxProvider：车道回执", () => {
  async function running(handler: FakeTcp["handler"]): Promise<Harness> {
    const tcp = makeTcp();
    tcp.handler = handler;
    const h = harness({ tcp });
    await h.provider.start();
    tcp.handler = handler;
    return h;
  }

  it("screenshot / windowShot / listWindows：回执与 WSB 同构（含 capture 字段）", async () => {
    const h = await running((command) => {
      if (command === computerUseGuestCommands.screenshot) {
        return {
          resp: {
            ok: true,
            width: 100,
            height: 50,
            nativeWidth: 200,
            nativeHeight: 100,
            maskedRegions: 2,
            maskListed: true,
            maskStale: false,
            maskCacheAgeMs: 12,
            userTyping: true,
          },
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        };
      }
      if (command === computerUseGuestCommands.winShot) {
        return {
          resp: {
            ok: true,
            width: 80,
            height: 40,
            nativeWidth: 160,
            nativeHeight: 80,
            hwnd: 123,
            title: "记事本",
            restoredFromMinimized: true,
          },
          jpeg: new Uint8Array([0xff, 0xd8]),
        };
      }
      return {
        resp: {
          ok: true,
          windows: [
            { hwnd: 123, title: "记事本", process: "notepad.exe", className: "Notepad", x: 1, y: 2, w: 3, h: 4, minimized: false, visible: true },
          ],
        },
      };
    });
    const shot = await h.provider.screenshot(640);
    assert.equal(shot.ok, true);
    if (shot.ok) {
      assert.equal(shot.jpegBase64, Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"));
      assert.equal(shot.width, 100);
      assert.equal(shot.nativeWidth, 200);
      assert.equal(shot.capture?.maskedRegions, 2);
      assert.equal(shot.capture?.userTyping, true);
    }
    const winShot = await h.provider.windowShot({ title: "记事本", maxWidth: 640 });
    assert.equal(winShot.ok, true);
    if (winShot.ok) {
      assert.equal(winShot.hwnd, 123);
      assert.equal(winShot.title, "记事本");
      assert.equal(winShot.restoredFromMinimized, true);
    }
    const list = await h.provider.listWindows();
    assert.equal(list.ok, true);
    if (list.ok) {
      assert.equal(list.windows.length, 1);
      assert.equal(list.windows[0]?.hwnd, 123);
    }
    const screenshotRequest = h.tcp.requests.find((request) => request.command === computerUseGuestCommands.screenshot);
    assert.equal(screenshotRequest?.fields["maxWidth"], 640);
  });

  it("UIA list / act：形状与拒绝 delivery 与 WSB 一致", async () => {
    const h = await running((command, fields) => {
      if (command === computerUseGuestCommands.uiaList) {
        return {
          resp: {
            ok: true,
            hwnd: 99,
            window: { title: "窗口", className: "C" },
            generation: 2,
            mode: "full",
            items: [
              {
                ref: "g2:r1",
                stableId: "s1",
                name: "确定",
                controlType: "button",
                automationId: "ok",
                className: "Button",
                x: 1,
                y: 2,
                w: 3,
                h: 4,
                patterns: ["invoke"],
                enabled: true,
                offscreen: false,
                isPassword: false,
              },
            ],
            removed: [],
            unchanged: 0,
            rectMoved: 0,
            truncated: false,
            passwordFields: 0,
            editFields: 0,
          },
        };
      }
      if (fields["ref"] === "g2:r2") {
        return { resp: { ok: false, error: "g2:r2 指向的控件已经不在了——重新 list 再动作。" } };
      }
      return {
        resp: {
          ok: true,
          hwnd: 99,
          action: "setValue",
          usedPattern: "value",
          name: "输入框",
          controlType: "edit",
          autoSetFocus: true,
          elapsedMs: 5,
          delivery: "confirmed",
          evidence: { kind: "value", detail: "一致" },
          admission: "owned",
          targetExe: "notepad.exe",
        },
      };
    });
    const list = await h.provider.uiaList({ hwnd: 99, maxItems: 20 });
    assert.equal(list.ok, true);
    if (list.ok) {
      assert.equal(list.generation, 2);
      assert.equal(list.items[0]?.ref, "g2:r1");
    }
    const act = await h.provider.uiaAct({ hwnd: 99, ref: "g2:r1", perform: "setValue", value: "x" });
    assert.equal(act.ok, true);
    if (act.ok) {
      assert.equal(act.delivery, "confirmed");
      assert.equal(act.admission?.admission, "owned");
      assert.equal(act.evidence?.kind, "value");
    }
    const actFields = h.tcp.requests.at(-1)?.fields;
    assert.match(String(actFields?.["allowExe"] ?? ""), /msedge\.exe/);
    const rejected = await h.provider.uiaAct({ hwnd: 99, ref: "g2:r2", perform: "invoke" });
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.delivery, "refused");
  });

  it("guestCommand：click/scroll 带 allowExe、admission 与让路字段；type 不带 allowExe", async () => {
    const h = await running((command) => {
      if (command === computerUseGuestCommands.click) {
        return {
          resp: {
            ok: true,
            admission: "owned",
            targetExe: "notepad.exe",
            targetPid: 5,
            yielded: true,
            waitedMs: 300,
            delivery: "unverifiable",
          },
        };
      }
      return { resp: { ok: true, delivery: "unverifiable" } };
    });
    const click = await h.provider.guestCommand(computerUseGuestCommands.click, { x: 1, y: 2 });
    assert.equal(click.ok, true);
    if (click.ok) {
      assert.equal(click.admission?.admission, "owned");
      assert.equal(click.yielded, true);
      assert.equal(click.waitedMs, 300);
    }
    const clickFields = h.tcp.requests.at(-1)?.fields;
    assert.match(String(clickFields?.["allowExe"] ?? ""), /msedge\.exe/);
    await h.provider.guestCommand(computerUseGuestCommands.type, { text: "中文" });
    const typeFields = h.tcp.requests.at(-1)?.fields;
    assert.equal(typeFields?.["allowExe"], undefined);
  });

  it("guestCommandReply / guestShot：CDP 与剪贴板命令原样透传，内联 JPEG 解出", async () => {
    const h = await running((command, fields) => {
      if (fields["reject"] === true) return { resp: { ok: false, error: "burst rejected" } };
      if (command === computerUseGuestCommands.cdpShot) {
        return { resp: { ok: true, url: "https://x", width: 10, height: 5 }, jpeg: new Uint8Array([1, 2, 3]) };
      }
      if (command === computerUseGuestCommands.clipboardGet) {
        return { resp: { ok: true, text: "hello", length: 5 } };
      }
      return { resp: { ok: true, url: "https://x", title: "T" } };
    });
    const nav = await h.provider.guestCommandReply(computerUseGuestCommands.cdpNav, { url: "https://x", session: "default" });
    assert.equal(nav.ok, true);
    if (nav.ok) assert.equal(nav.resp["url"], "https://x");
    const shot = await h.provider.guestShot(computerUseGuestCommands.cdpShot, { session: "default", maxWidth: 1280 });
    assert.equal(shot.ok, true);
    if (shot.ok) assert.deepEqual(shot.jpeg, new Uint8Array([1, 2, 3]));
    const clip = await h.provider.guestCommandReply(computerUseGuestCommands.clipboardGet, {});
    assert.equal(clip.ok, true);
    if (clip.ok) assert.equal(clip.resp["text"], "hello");
    const rejected = await h.provider.guestCommandReply(computerUseGuestCommands.cdpNav, { reject: true });
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.delivery, "refused");
  });

  it("未启动时所有车道都回「没在运行」类错误，不抛", async () => {
    const h = harness();
    const shot = await h.provider.screenshot();
    assert.equal(shot.ok, false);
    const wifi = await h.provider.guestCommandReply(computerUseGuestCommands.cdpStatus, {});
    assert.equal(wifi.ok, false);
  });
});

describe("WindowsVmSandboxProvider：文件传输与 Viewer", () => {
  it("自定义 allowedApps：追加到内置默认，非法 / 非 exe 项被丢弃（白名单负例）", async () => {
    const tcp = makeTcp();
    tcp.handler = () => ({ resp: { ok: true, admission: "allowlisted", targetExe: "notepad.exe", targetPid: 5 } });
    const h = harness({
      tcp,
      overrides: {
        allowedApps: async () => ["C:\\Apps\\Notepad.EXE", "C:\\Tools\\calc.exe", "notepad", "bad.txt", "   "],
      },
    });
    await h.provider.start();
    const click = await h.provider.guestCommand(computerUseGuestCommands.click, { x: 1, y: 2 });
    assert.equal(click.ok, true);
    const allow = String(h.tcp.requests.at(-1)?.fields["allowExe"] ?? "").split(",");
    assert.deepEqual(allow.slice(0, 4), ["msedge.exe", "chrome.exe", "brave.exe", "chromium.exe"]);
    assert.ok(allow.includes("notepad.exe"));
    assert.ok(allow.includes("calc.exe"));
    assert.equal(allow.includes("notepad"), false);
    assert.equal(allow.includes("bad.txt"), false);
    assert.equal(allow.includes("MS Edge.exe"), false);
  });

  it("sandbox_upload：AppSandbox 传到 C:\\orbita-out\\upload\\ 后交给 guest cdp-upload；非法路径拒绝", async () => {
    const tcp = makeTcp();
    tcp.handler = (command) => {
      if (command === computerUseGuestCommands.cdpUpload) {
        return { resp: { ok: true, fileName: "x.txt", selector: "#f" } };
      }
      return { resp: { ok: true } };
    };
    const h = harness({ tcp });
    await h.provider.start();
    const hostFile = path.join(h.dir, "upload.txt");
    fs.writeFileSync(hostFile, "hello");
    const ok = await h.provider.guestCommandReply(computerUseGuestCommands.cdpUpload, {
      selector: "#f",
      path: "C:\\orbita-out\\upload\\123-upload.txt",
      hostPath: hostFile,
      session: "default",
    });
    assert.equal(ok.ok, true);
    const transfer = h.client.calls.transfers[0];
    assert.ok(transfer !== undefined);
    assert.equal(transfer["direction"], "toGuest");
    assert.equal(transfer["hostPath"], hostFile);
    assert.equal(transfer["guestPath"], "C:\\orbita-out\\upload\\123-upload.txt");
    const cdp = h.tcp.requests.find((request) => request.command === computerUseGuestCommands.cdpUpload);
    assert.equal(cdp?.fields["path"], "C:\\orbita-out\\upload\\123-upload.txt");
    assert.equal(cdp?.fields["hostPath"], undefined);

    const bad = await h.provider.guestCommandReply(computerUseGuestCommands.cdpUpload, {
      selector: "#f",
      path: "C:\\Windows\\System32\\x.txt",
      hostPath: hostFile,
    });
    assert.equal(bad.ok, false);
  });

  it("sandbox_upload / sandbox_download 的非结构化与结构化错误都带 code+facts", async () => {
    const tcp = makeTcp();
    tcp.handler = (command) => ({ resp: command === computerUseGuestCommands.cdpDownload ? { ok: true, files: ["a.txt"] } : { ok: true } });
    const client = new FakeClient();
    const h = harness({ client, tcp });
    await h.provider.start();
    const hostFile = path.join(h.dir, "upload.txt");
    fs.writeFileSync(hostFile, "x");
    client.transferStartError = new AppsandboxClientError("app-sandbox-error", {
      status: "403",
      errorName: "file_transfer_failed",
      detail: "upload denied",
    });
    const upload = await h.provider.guestCommandReply(computerUseGuestCommands.cdpUpload, {
      path: "C:\\orbita-out\\upload\\x.txt",
      hostPath: hostFile,
    });
    assert.equal(upload.ok, false);
    if (!upload.ok) {
      assert.equal(upload.code, "app-sandbox-error");
      assert.equal(upload.facts?.["detail"], "upload denied");
    }

    client.transferStartError = new Error("download transfer boom");
    const hostDir = path.join(h.dir, "dl");
    const download = await h.provider.guestCommandReply(computerUseGuestCommands.cdpDownload, {
      selector: "a",
      dir: "C:\\orbita-out\\downloads\\lbl",
      hostDir,
    });
    assert.equal(download.ok, false);
    if (!download.ok) {
      assert.equal(download.code, "download-fetch-failed");
      assert.match(download.facts?.["detail"] ?? "", /download transfer boom/);
    }
  });

  it("sandbox_download：取回字节落到 hostDir；已有目标不覆盖；恶意文件名跳过", async () => {
    const tcp = makeTcp();
    tcp.handler = () => ({ resp: { ok: true, files: ["a.txt", "..\\evil.txt", "b.txt"] } });
    const client = new FakeClient();
    client.transferContent["a.txt"] = "hello";
    client.transferContent["b.txt"] = "world";
    const h = harness({ client, tcp });
    await h.provider.start();
    const hostDir = path.join(h.dir, "downloads");
    fs.mkdirSync(hostDir, { recursive: true });
    const ok = await h.provider.guestCommandReply(computerUseGuestCommands.cdpDownload, {
      selector: "a",
      dir: "C:\\orbita-out\\downloads\\lbl",
      hostDir,
    });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.deepEqual(ok.resp["files"], ["a.txt", "b.txt"]);
    assert.equal(fs.readFileSync(path.join(hostDir, "a.txt"), "utf8"), "hello");
    assert.equal(fs.readFileSync(path.join(hostDir, "b.txt"), "utf8"), "world");
    assert.equal(fs.existsSync(path.join(hostDir, "..", "evil.txt")), false);

    // 已有 a.txt 时不覆盖（删掉 b.txt 让这一轮至少还能落一个）
    fs.writeFileSync(path.join(hostDir, "a.txt"), "keep-me");
    fs.rmSync(path.join(hostDir, "b.txt"));
    const again = await h.provider.guestCommandReply(computerUseGuestCommands.cdpDownload, {
      selector: "a",
      dir: "C:\\orbita-out\\downloads\\lbl",
      hostDir,
    });
    assert.equal(again.ok, true, again.ok ? "" : again.error);
    if (again.ok) assert.deepEqual(again.resp["files"], ["b.txt"]);
    assert.equal(fs.readFileSync(path.join(hostDir, "a.txt"), "utf8"), "keep-me");
  });

  it("Viewer：未 running 明确拒绝；ready 轮询后 display_open 返回 target:window；错误不抛", async () => {
    const h = harness();
    const before = await h.provider.openViewer();
    assert.equal(before.ok, false);

    const client = new FakeClient();
    client.displayStatuses = [
      { ready: false, open: false },
      { ready: true, open: false },
    ];
    const h2 = harness({ client });
    await h2.provider.start();
    const result = await h2.provider.openViewer();
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal("target" in result && result.target, "window");
      assert.equal("url" in result, false);
    }
    assert.deepEqual(h2.client.calls.displayOpen, ["vm-0000000000000001"]);

    client.displayOpenError = new AppsandboxClientError("app-sandbox-error", {
      status: "409",
      errorName: "no_display",
      detail: "no local interactive desktop",
    });
    const failed = await h2.provider.openViewer();
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.code, "viewer-failed");
      assert.match(failed.facts?.["detail"] ?? "", /no_display/);
    }
  });
});
