/**
 * Windows 软件机 bridge 部署 / bridge.json 读取 / SSH 隧道：
 * 用假 AppSandbox fetch 与假 tunnel 进程验投放步骤、回退、超时、PID 清理与幂等。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AppsandboxClient,
  AppsandboxClientError,
  type AppsandboxFetch,
} from "./appsandbox-client.ts";
import {
  WINDOWS_VM_GUEST_BRIDGE_JSON,
  WindowsVmBridgeManager,
  buildSshTunnelArgs,
  errorTextOf,
  guestBridgeExePath,
  guestProgramDataStartupPath,
  guestUserStartupPath,
  renderStartupScript,
  type TunnelProcess,
} from "./windows-vm-bridge.ts";
import type { WindowsVmPaths } from "./windows-vm-config.ts";

interface Recorded {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

interface FakeAppSandbox {
  client: AppsandboxClient;
  requests: Recorded[];
}

function jsonResponse(status: number, body: unknown): { status: number; text(): Promise<string> } {
  return { status, text: async () => JSON.stringify(body) };
}

function makeClient(
  handler: (request: Recorded) => { status?: number; body: unknown } | undefined,
): FakeAppSandbox {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-wvm-bridge-"));
  const hostJson = path.join(dir, "host.json");
  fs.writeFileSync(
    hostJson,
    JSON.stringify({
      endpoint: "http://127.0.0.1:1",
      port: 1,
      token: "tok-secret",
      pid: 1,
      version: "0.1.15",
      apiVersion: "v1",
    }),
  );
  const requests: Recorded[] = [];
  const fetchImpl: AppsandboxFetch = async (url, init) => {
    const parsed = new URL(url);
    const bodyText = init.body ?? "";
    let body: Record<string, unknown> = {};
    if (bodyText !== "") {
      try {
        body = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const recorded: Recorded = { method: init.method, path: parsed.pathname.replace(/^\/v1/, ""), body };
    requests.push(recorded);
    const reply = handler(recorded);
    if (reply === undefined) return jsonResponse(404, { error: { code: "not_found", message: "no route" } });
    return jsonResponse(reply.status ?? 200, reply.body);
  };
  return { client: new AppsandboxClient({ hostJsonPath: hostJson, fetchImpl, timeoutMs: 1000 }), requests };
}

function makePaths(dir: string): WindowsVmPaths {
  const bridgeDir = path.join(dir, "bridge");
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.writeFileSync(path.join(bridgeDir, "orbita-guest-bridge.exe"), "fake-bridge-binary");
  return {
    home: path.join(dir, "home"),
    manifest: path.join(dir, "home", "manifest.json"),
    hostJson: path.join(dir, "host.json"),
    sshExe: path.join(dir, "ssh.exe"),
    sshKey: path.join(dir, "id_appsandbox"),
    sshKnownHosts: path.join(dir, "known_hosts"),
    bridgeExe: path.join(bridgeDir, "orbita-guest-bridge.exe"),
    bridgeVersionFile: path.join(bridgeDir, "orbita-guest-bridge.version"),
    appsandboxExe: path.join(dir, "AppSandbox.exe"),
  };
}

function sshHandler(options: { stdout?: string; installed?: boolean }): (request: Recorded) => { body: unknown } {
  return (request) => {
    if (request.method === "POST" && request.path === "/vm-ids/vm-1/ssh/sessions") {
      return { body: { vmId: "vm-1", sshSessionId: "ssh-1", closed: false } };
    }
    if (request.method === "POST" && request.path === "/vm-ids/vm-1/ssh/sessions/ssh-1/read") {
      const out = options.stdout ?? (options.installed === true ? "ORBITA_BRIDGE_INSTALLED" : "ORBITA_BRIDGE_MISSING");
      return {
        body: {
          vmId: "vm-1",
          sshSessionId: "ssh-1",
          running: false,
          exitCode: 0,
          stdinError: 0,
          stdoutBase64: Buffer.from(out).toString("base64"),
          stderrBase64: "",
        },
      };
    }
    if (request.method === "DELETE" && request.path === "/vm-ids/vm-1/ssh/sessions/ssh-1") {
      return { body: { vmId: "vm-1", sshSessionId: "ssh-1", closed: true } };
    }
    return { body: { ok: true } };
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-wvm-bridge-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("windows-vm-bridge：纯函数", () => {
  it("Startup 脚本与路径：版本化 exe、--loopback、--out-dir、不跑 netsh", () => {
    const script = renderStartupScript("0.16.0");
    assert.match(script, /^@echo off\r\n/);
    assert.ok(script.includes(guestBridgeExePath("0.16.0")));
    assert.ok(script.includes("--out-dir C:\\orbita-out --loopback"));
    assert.ok(!script.includes("netsh"));
    assert.equal(guestBridgeExePath("0.16.0"), "C:\\orbita-bridge\\0.16.0\\orbita-guest-bridge.exe");
    assert.match(guestProgramDataStartupPath("0.16.0"), /ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\orbita-bridge-0\.16\.0\.cmd$/);
    assert.match(guestUserStartupPath("orbita", "0.16.0"), /^C:\\Users\\orbita\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\/);
  });

  it("SSH 隧道参数：只绑 127.0.0.1、BatchMode、ExitOnForwardFailure、key/known_hosts/port/user；不含 token", () => {
    const args = buildSshTunnelArgs({
      localPort: 55123,
      guestPort: 40001,
      sshInfo: { user: "orbita", port: 2222 },
      sshKey: "C:\\ProgramData\\AppSandbox\\ssh\\id_appsandbox",
      sshKnownHosts: "C:\\ProgramData\\AppSandbox\\ssh\\known_hosts",
    });
    const joined = args.join(" ");
    assert.ok(joined.includes("-T -N -L 127.0.0.1:55123:127.0.0.1:40001"));
    assert.ok(args.includes("BatchMode=yes"));
    assert.ok(args.includes("StrictHostKeyChecking=accept-new"));
    assert.ok(args.includes("UserKnownHostsFile=C:\\ProgramData\\AppSandbox\\ssh\\known_hosts"));
    assert.ok(args.includes("ExitOnForwardFailure=yes"));
    assert.ok(joined.includes("-p 2222 orbita@127.0.0.1"));
    assert.ok(!joined.includes("token"));
  });
});

describe("windows-vm-bridge：部署与 bridge.json", () => {
  it("isInstalled：通过 SSH 准备目录并检查版本化 exe", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    const { client, requests } = makeClient(sshHandler({ installed: true }));
    const manager = new WindowsVmBridgeManager({ client, paths, hostTempRoot: dir, sleep: async () => undefined });
    const installed = await manager.isInstalled("vm-1", { user: "orbita", port: 2222 }, "0.16.0");
    assert.equal(installed, true);
    const sshOpen = requests.find((request) => request.path.endsWith("/ssh/sessions"));
    assert.ok(sshOpen !== undefined);
    const command = String(sshOpen.body["command"] ?? "");
    assert.ok(command.includes("C:\\orbita-out"));
    assert.ok(command.includes("C:\\orbita-bridge\\0.16.0"));
    assert.ok(command.includes("ORBITA_BRIDGE_INSTALLED"));
    assert.ok(command.includes("orbita-bridge-0.16.0.cmd"), "必须同时检查 Startup 脚本，半途部署不算已安装");
    assert.ok(!command.includes("netsh"));
  });

  it("deploy：投放 exe + ProgramData Startup 脚本，清理宿主临时目录", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    const transfers: Record<string, unknown>[] = [];
    const statuses: string[] = [];
    const { client } = makeClient((request) => {
      if (request.method === "POST" && request.path === "/vm-ids/vm-1/files/transfers") {
        transfers.push(request.body);
        return { status: 202, body: { transferId: "ft-1", state: "queued" } };
      }
      if (request.method === "GET" && request.path === "/vm-ids/vm-1/files/transfers/ft-1") {
        statuses.push("checked");
        return { body: { transferId: "ft-1", state: "completed" } };
      }
      return undefined;
    });
    const staging = path.join(dir, "staging");
    fs.mkdirSync(staging);
    const manager = new WindowsVmBridgeManager({
      client,
      paths,
      hostTempRoot: staging,
      transferPollMs: 1,
      sleep: async () => undefined,
    });
    const result = await manager.deploy("vm-1", { user: "orbita", port: 2222 }, "0.16.0");
    assert.equal(result.startupPath, guestProgramDataStartupPath("0.16.0"));
    assert.equal(transfers.length, 2);
    assert.equal(transfers[0]?.["direction"], "toGuest");
    assert.equal(transfers[0]?.["mode"], "file");
    assert.equal(transfers[0]?.["guestPath"], guestBridgeExePath("0.16.0"));
    assert.equal(transfers[0]?.["skipSymbolicLinks"], true);
    assert.equal(transfers[1]?.["guestPath"], guestProgramDataStartupPath("0.16.0"));
    assert.ok(statuses.length >= 2);
    // hostTempRoot 下的 mkdtemp 临时目录已清理（只剩空目录）
    assert.deepEqual(fs.readdirSync(staging), []);
  });

  it("deploy：ProgramData Startup 失败时回退用户 Startup 路径", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    const transfers: Record<string, unknown>[] = [];
    let startupAttempts = 0;
    const { client } = makeClient((request) => {
      if (request.method === "POST" && request.path === "/vm-ids/vm-1/files/transfers") {
        const guestPath = String(request.body["guestPath"] ?? "");
        transfers.push(request.body);
        if (guestPath.includes("ProgramData")) {
          startupAttempts += 1;
          return { status: 409, body: { error: { code: "file_transfer_failed", message: "denied" } } };
        }
        return { status: 202, body: { transferId: "ft-2", state: "queued" } };
      }
      if (request.method === "GET" && request.path === "/vm-ids/vm-1/files/transfers/ft-2") {
        return { body: { transferId: "ft-2", state: "completed" } };
      }
      return undefined;
    });
    const manager = new WindowsVmBridgeManager({ client, paths, hostTempRoot: dir, sleep: async () => undefined });
    const result = await manager.deploy("vm-1", { user: "orbita", port: 2222 }, "0.16.0");
    assert.equal(startupAttempts, 1);
    assert.equal(result.startupPath, guestUserStartupPath("orbita", "0.16.0"));
    assert.equal(transfers.at(-1)?.["guestPath"], guestUserStartupPath("orbita", "0.16.0"));
  });

  it("deploy：同步 AppsandboxClientError(detail=already exists) 归一化识别并跳过 exe；其它错误保留原实例", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    const validStatus = async () => ({ transferId: "ft-sync", state: "completed" });
    let calls = 0;
    const fakeExisting = {
      fileTransferStart: async () => {
        calls += 1;
        if (calls === 1) {
          throw new AppsandboxClientError("app-sandbox-error", {
            errorName: "file_transfer_failed",
            detail: "The destination already exists",
          });
        }
        return { transferId: "ft-sync", state: "queued" };
      },
      fileTransferStatus: validStatus,
      fileTransferCancel: async () => ({ transferId: "ft-sync", state: "cancelled" }),
    } as unknown as AppsandboxClient;
    const manager = new WindowsVmBridgeManager({ client: fakeExisting, paths, hostTempRoot: dir, sleep: async () => undefined });
    const deployed = await manager.deploy("vm-1", { user: "orbita", port: 2222 }, "0.16.0");
    assert.equal(deployed.startupPath, guestProgramDataStartupPath("0.16.0"));
    assert.equal(calls, 2, "第一次 exe 报已存在被跳过，第二次补 Startup 脚本");

    const denied = new AppsandboxClientError("app-sandbox-error", {
      status: "409",
      errorName: "file_transfer_failed",
      detail: "permission denied",
    });
    assert.match(errorTextOf(denied), /permission denied/);
    const fakeDenied = {
      fileTransferStart: async () => {
        throw denied;
      },
      fileTransferStatus: validStatus,
      fileTransferCancel: async () => ({ transferId: "ft-sync", state: "cancelled" }),
    } as unknown as AppsandboxClient;
    const managerDenied = new WindowsVmBridgeManager({ client: fakeDenied, paths, hostTempRoot: dir, sleep: async () => undefined });
    await assert.rejects(
      () => managerDenied.deploy("vm-1", { user: "orbita", port: 2222 }, "0.16.0"),
      (cause: unknown) => {
        assert.equal(cause, denied, "非 already-exists 的 AppsandboxClientError 原样保留 code+facts");
        assert.equal((cause as AppsandboxClientError).facts["detail"], "permission denied");
        return true;
      },
    );
  });

  it("waitForBridgeInfo：fromGuest 取回 bridge.json，校验 loopback/tcp/version", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    const bridgeJson = JSON.stringify({
      version: "0.16.0",
      pid: 7,
      port: 40001,
      token: "bridge-token",
      ipv4: ["127.0.0.1"],
      loopback: true,
    });
    const { client } = makeClient((request) => {
      if (request.method === "POST" && request.path === "/vm-ids/vm-1/files/transfers") {
        assert.equal(request.body["direction"], "fromGuest");
        assert.equal(request.body["guestPath"], WINDOWS_VM_GUEST_BRIDGE_JSON);
        fs.writeFileSync(String(request.body["hostPath"]), bridgeJson);
        return { status: 202, body: { transferId: "ft-3", state: "queued" } };
      }
      if (request.method === "GET" && request.path === "/vm-ids/vm-1/files/transfers/ft-3") {
        return { body: { transferId: "ft-3", state: "completed" } };
      }
      return undefined;
    });
    const staging = path.join(dir, "staging");
    fs.mkdirSync(staging);
    const manager = new WindowsVmBridgeManager({ client, paths, hostTempRoot: staging, sleep: async () => undefined });
    const info = await manager.waitForBridgeInfo("vm-1", "0.16.0", 1000);
    assert.equal(info.version, "0.16.0");
    assert.equal(info.tcp?.port, 40001);
    assert.equal(info.tcp?.token, "bridge-token");
    assert.equal(info.loopback, true);
    assert.deepEqual(fs.readdirSync(staging), [], "临时 bridge.json 已清理");
  });

  it("waitForBridgeInfo：文件还没出现时重试；超时给出明确错误", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    let attempts = 0;
    const { client } = makeClient((request) => {
      if (request.method === "POST" && request.path === "/vm-ids/vm-1/files/transfers") {
        attempts += 1;
        if (attempts === 1) return { status: 404, body: { error: { code: "not_found", message: "no file" } } };
        fs.writeFileSync(
          String(request.body["hostPath"]),
          JSON.stringify({ version: "0.16.0", pid: 1, port: 1, token: "t", ipv4: ["127.0.0.1"], loopback: true }),
        );
        return { status: 202, body: { transferId: "ft-4", state: "queued" } };
      }
      if (request.method === "GET" && request.path === "/vm-ids/vm-1/files/transfers/ft-4") {
        return { body: { transferId: "ft-4", state: "completed" } };
      }
      return undefined;
    });
    const manager = new WindowsVmBridgeManager({ client, paths, hostTempRoot: dir, bridgePollMs: 1, sleep: async () => undefined });
    const info = await manager.waitForBridgeInfo("vm-1", "0.16.0", 500);
    assert.equal(info.tcp?.port, 1);
    assert.equal(attempts, 2);

    const failing = makeClient(() => ({ status: 404, body: { error: { code: "not_found", message: "no file" } } }));
    const failManager = new WindowsVmBridgeManager({
      client: failing.client,
      paths,
      hostTempRoot: dir,
      bridgePollMs: 1,
      bridgeReadyTimeoutMs: 20,
      sleep: async () => undefined,
    });
    await assert.rejects(() => failManager.waitForBridgeInfo("vm-1", "0.16.0"), /bridge\.json|超时|秒/);
  });

  it("waitForBridgeInfo：非 loopback / 缺 TCP / 版本不符立即失败", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    for (const [payload, pattern] of [
      [{ version: "0.16.0", pid: 1, port: 1, token: "t", ipv4: ["127.0.0.1"], loopback: false }, /loopback|回环/],
      [{ version: "0.16.0", pid: 1, loopback: true }, /TCP/],
      [{ version: "0.15.1", pid: 1, port: 1, token: "t", ipv4: ["127.0.0.1"], loopback: true }, /版本/],
    ] as const) {
      const { client } = makeClient((request) => {
        if (request.method === "POST" && request.path === "/vm-ids/vm-1/files/transfers") {
          fs.writeFileSync(String(request.body["hostPath"]), JSON.stringify(payload));
          return { status: 202, body: { transferId: "ft-5", state: "queued" } };
        }
        if (request.method === "GET" && request.path === "/vm-ids/vm-1/files/transfers/ft-5") {
          return { body: { transferId: "ft-5", state: "completed" } };
        }
        return undefined;
      });
      const manager = new WindowsVmBridgeManager({ client, paths, hostTempRoot: dir, sleep: async () => undefined });
      await assert.rejects(() => manager.waitForBridgeInfo("vm-1", "0.16.0"), pattern);
    }
  });

  it("文件传输失败 / 超时：取消并抛出明确错误", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    let cancelled = 0;
    const { client } = makeClient((request) => {
      if (request.method === "POST" && request.path === "/vm-ids/vm-1/files/transfers") {
        return { status: 202, body: { transferId: "ft-6", state: "queued" } };
      }
      if (request.method === "GET" && request.path === "/vm-ids/vm-1/files/transfers/ft-6") {
        return { body: { transferId: "ft-6", state: "running" } };
      }
      if (request.method === "DELETE" && request.path === "/vm-ids/vm-1/files/transfers/ft-6") {
        cancelled += 1;
        return { body: { transferId: "ft-6", state: "cancelled" } };
      }
      return undefined;
    });
    const manager = new WindowsVmBridgeManager({
      client,
      paths,
      hostTempRoot: dir,
      transferTimeoutMs: 20,
      transferPollMs: 1,
      sleep: async () => undefined,
    });
    await assert.rejects(() => manager.deploy("vm-1", { user: "orbita", port: 2222 }, "0.16.0"), /timed out/);
    assert.equal(cancelled, 1);
  });
});

describe("windows-vm-bridge：SSH 隧道", () => {
  function fakeProc(overrides: Partial<TunnelProcess> & { pid?: number | undefined } = {}): TunnelProcess & { listeners: Array<(code: number | null) => void> } {
    let exited = false;
    let code: number | null = null;
    const listeners: Array<(code: number | null) => void> = [];
    const proc = {
      pid: "pid" in overrides ? overrides.pid : 4242,
      listeners,
      exited: () => overrides.exited === undefined ? exited : overrides.exited(),
      exitCode: () => overrides.exitCode === undefined ? code : overrides.exitCode?.() ?? null,
      stderrTail: () => overrides.stderrTail === undefined ? "ssh: connect failed" : overrides.stderrTail?.() ?? "",
      onExit: (listener: (code: number | null) => void) => {
        listeners.push(listener);
      },
      onStderr: () => undefined,
    };
    const withMark = proc as unknown as { markExited: (c: number | null) => void };
    withMark.markExited = (value: number | null) => {
      exited = true;
      code = value;
      for (const listener of listeners) listener(value);
    };
    return proc;
  }

  it("成功建隧道：参数正确、按记录 PID 清理、close 幂等", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    const { client } = makeClient(() => undefined);
    const killed: number[] = [];
    const spawned: Array<{ exe: string; args: string[] }> = [];
    const manager = new WindowsVmBridgeManager({
      client,
      paths,
      hostTempRoot: dir,
      spawnTunnel: (exe, args) => {
        spawned.push({ exe, args });
        return fakeProc({ pid: 4242 });
      },
      killPid: async (pid) => {
        killed.push(pid);
      },
      pickLocalPort: async () => 55123,
      waitForLocalPort: async () => undefined,
    });
    const handle = await manager.openTunnel({ user: "orbita", port: 2222 }, 40001);
    assert.equal(handle.pid, 4242);
    assert.equal(handle.localPort, 55123);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]?.exe, paths.sshExe);
    assert.ok(spawned[0]?.args.includes("127.0.0.1:55123:127.0.0.1:40001"));
    await handle.close();
    await handle.close();
    assert.deepEqual(killed, [4242]);
  });

  it("本地端口等待失败 / 进程提前退出：按 PID 杀掉并抛错", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    const { client } = makeClient(() => undefined);
    const killed: number[] = [];
    const manager = new WindowsVmBridgeManager({
      client,
      paths,
      hostTempRoot: dir,
      spawnTunnel: () => fakeProc({ pid: 3131, stderrTail: () => "bind failed" }),
      killPid: async (pid) => {
        killed.push(pid);
      },
      pickLocalPort: async () => 55124,
      waitForLocalPort: async () => {
        throw new Error("port never opened");
      },
    });
    await assert.rejects(() => manager.openTunnel({ user: "orbita", port: 2222 }, 40001), /port never opened.*bind failed/s);
    assert.deepEqual(killed, [3131]);
  });

  it("拿不到 pid / sshInfo 不完整：直接拒绝", async () => {
    const dir = tmpDir();
    const paths = makePaths(dir);
    const { client } = makeClient(() => undefined);
    const manager = new WindowsVmBridgeManager({
      client,
      paths,
      hostTempRoot: dir,
      spawnTunnel: () => fakeProc({ pid: undefined }),
      pickLocalPort: async () => 55125,
      waitForLocalPort: async () => undefined,
    });
    await assert.rejects(() => manager.openTunnel({ user: "orbita", port: 2222 }, 40001), /pid|SSH/);
    await assert.rejects(() => manager.openTunnel({ user: "", port: 2222 }, 40001), /SSH/);
    await assert.rejects(() => manager.openTunnel({ user: "orbita", port: 2222 }, 0), /TCP/);
  });
});
