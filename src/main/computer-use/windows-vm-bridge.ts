/**
 * Windows 软件机的 guest bridge 部署与 SSH 隧道生命周期。
 *
 * 流程（每次 start 只在需要时做）：
 *   1. SSH session 确保 `C:\orbita-out` / `C:\orbita-bridge\<version>` 存在，顺便查
 *      `orbita-guest-bridge.exe` 是否已经装好（版本化路径 → 重复 start 幂等，不重复投放）；
 *   2. AppSandbox `file_transfer` 把本地 bridge exe 与 Startup 脚本投进 guest
 *      （Startup 优先 ProgramData 公共启动目录，失败回退用户 Startup 目录）；
 *   3. 宿主用 AppSandbox `file_transfer` 取回 `C:\orbita-out\bridge.json`，解析 port/token；
 *   4. 起宿主 OpenSSH `ssh -T -N -L 127.0.0.1:<localPort>:127.0.0.1:<guestPort> ...`，
 *      只按记录的 PID 清理（taskkill /PID <pid> /T /F），不按镜像名杀。
 *
 * 纪律：
 *   - 不跑 netsh、不改 guest/宿主防火墙（guest bridge 带 `--loopback`，只绑 127.0.0.1）；
 *   - bridge.json 的 token 与 SSH 私钥不进日志；错误事实只带路径/端口/短 stderr 尾；
 *   - 投放失败 / 隧道起不来都清理自己创建的子进程与临时目录；不留下孤儿 ssh.exe。
 */
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AppsandboxClient, AppsandboxClientError } from "./appsandbox-client.ts";
import { parseBridgeInfo, type BridgeInfo } from "./bridge-ready.ts";
import { cuTexts } from "./ui-language.ts";
import type { WindowsVmPaths } from "./windows-vm-config.ts";

// 保留引用：其它模块（health / tests）从这里取固定的 guest 路径常量时不用再拼一遍
export const WINDOWS_VM_GUEST_BRIDGE_ROOT = "C:\\orbita-bridge";
export const WINDOWS_VM_GUEST_OUT_ROOT = "C:\\orbita-out";
export const WINDOWS_VM_GUEST_BRIDGE_JSON = "C:\\orbita-out\\bridge.json";
export const WINDOWS_VM_GUEST_STARTUP_DIR_PROGRAMDATA =
  "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup";
export const WINDOWS_VM_GUEST_STARTUP_DIR_USER_REST =
  "AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup";

export function guestBridgeExePath(version: string): string {
  return `${WINDOWS_VM_GUEST_BRIDGE_ROOT}\\${version}\\orbita-guest-bridge.exe`;
}

export function guestStartupScriptName(version: string): string {
  return `orbita-bridge-${version}.cmd`;
}

export function guestProgramDataStartupPath(version: string): string {
  return `${WINDOWS_VM_GUEST_STARTUP_DIR_PROGRAMDATA}\\${guestStartupScriptName(version)}`;
}

export function guestUserStartupPath(adminUser: string, version: string): string {
  return `C:\\Users\\${adminUser}\\${WINDOWS_VM_GUEST_STARTUP_DIR_USER_REST}\\${guestStartupScriptName(version)}`;
}

/** Startup 脚本内容：在 guest 交互式桌面登录后拉起桥（--loopback：不碰防火墙） */
export function renderStartupScript(version: string): string {
  const exe = guestBridgeExePath(version);
  return (
    "@echo off\r\n" +
    `start "" /D ${WINDOWS_VM_GUEST_BRIDGE_ROOT}\\${version} "${exe}" --out-dir ${WINDOWS_VM_GUEST_OUT_ROOT} --loopback >> ${WINDOWS_VM_GUEST_OUT_ROOT}\\bridge.log 2>&1\r\n`
  );
}

/** 隧道 ssh.exe 的参数（单独导出给单测，不靠起真进程） */
export function buildSshTunnelArgs(options: {
  localPort: number;
  guestPort: number;
  sshInfo: { user: string; port: number };
  sshKey: string;
  sshKnownHosts: string;
}): string[] {
  return [
    "-T",
    "-N",
    "-L",
    `127.0.0.1:${options.localPort}:127.0.0.1:${options.guestPort}`,
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `UserKnownHostsFile=${options.sshKnownHosts}`,
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    "-i",
    options.sshKey,
    "-p",
    String(options.sshInfo.port),
    `${options.sshInfo.user}@127.0.0.1`,
  ];
}

export interface TunnelProcess {
  pid: number | undefined;
  exited(): boolean;
  exitCode(): number | null;
  stderrTail(): string;
  onExit(listener: (code: number | null) => void): void;
  onStderr(listener: (chunk: string) => void): void;
}

export type SpawnTunnel = (exe: string, args: string[]) => TunnelProcess;
export type KillPid = (pid: number) => Promise<void>;

export interface TunnelHandle {
  pid: number;
  localPort: number;
  close(): Promise<void>;
}

export interface SshInfoLike {
  user?: string;
  port?: number;
  sshState?: number;
  keyDeployed?: boolean;
  [key: string]: unknown;
}

export interface WindowsVmBridgeDeps {
  client: AppsandboxClient;
  paths: WindowsVmPaths;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** file_transfer 单次等待上限与轮询间隔 */
  transferTimeoutMs?: number;
  transferPollMs?: number;
  /** 等 guest 写出 bridge.json 的上限与轮询间隔 */
  bridgeReadyTimeoutMs?: number;
  bridgePollMs?: number;
  /** 等 SSH 本地端口可连接的上限与轮询间隔 */
  tunnelReadyTimeoutMs?: number;
  tunnelPollMs?: number;
  /** SSH 命令总预算 */
  sshTimeoutMs?: number;
  hostTempRoot?: string;
  spawnTunnel?: SpawnTunnel;
  killPid?: KillPid;
  pickLocalPort?: () => Promise<number>;
  waitForLocalPort?: (port: number, timeoutMs: number, aborted: () => boolean) => Promise<void>;
  platform?: NodeJS.Platform;
}

export interface WindowsVmBridgePort {
  isInstalled(vmId: string, sshInfo: SshInfoLike, version: string): Promise<boolean>;
  deploy(vmId: string, sshInfo: SshInfoLike, version: string): Promise<{ startupPath: string }>;
  waitForBridgeInfo(vmId: string, expectedVersion: string, timeoutMs?: number): Promise<BridgeInfo>;
  openTunnel(sshInfo: SshInfoLike, guestPort: number): Promise<TunnelHandle>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function numberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sleepDefault(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeBase64Text(value: unknown): string {
  if (typeof value !== "string" || value === "") return "";
  return Buffer.from(value, "base64").toString("utf8");
}

export interface SshCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** 用 AppSandbox 的 host-owned SSH session 跑一条一次性命令（不依赖 guest 网络） */
export async function runSshCommand(
  client: AppsandboxClient,
  vmId: string,
  command: string,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<SshCommandResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 100;
  const opened = await client.sshOpen(vmId, { command });
  const sessionId = stringField(opened, "sshSessionId");
  if (sessionId === null) {
    throw new AppsandboxClientError("app-sandbox-error", {
      errorName: "ssh_open_failed",
      detail: "ssh session open reply had no sshSessionId",
    });
  }
  let stdout = "";
  let stderr = "";
  const deadline = Date.now() + timeoutMs;
  let exitCode = 0;
  try {
    for (;;) {
      const remaining = Math.max(0, deadline - Date.now());
      const readPoll = Math.min(1000, Math.max(0, remaining));
      const reply = await client.sshRead(vmId, sessionId, { timeoutMs: Math.min(1000, readPoll) });
      stdout += decodeBase64Text(reply["stdoutBase64"]);
      stderr += decodeBase64Text(reply["stderrBase64"]);
      const running = reply["running"];
      if (running === false) {
        exitCode = Math.trunc(numberField(reply, "exitCode") ?? 0);
        return { exitCode, stdout, stderr };
      }
      if (Date.now() >= deadline) {
        throw new AppsandboxClientError("app-sandbox-error", {
          errorName: "ssh_command_timeout",
          detail: `command did not finish within ${timeoutMs}ms`,
        });
      }
      if (pollMs > 0) await sleepDefault(pollMs);
    }
  } finally {
    await client.sshClose(vmId, sessionId).catch(() => undefined);
  }
}

function defaultSpawnTunnel(exe: string, args: string[]): TunnelProcess {
  const child = spawn(exe, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  let code: number | null = null;
  let done = false;
  const exitListeners: Array<(code: number | null) => void> = [];
  const stderrListeners: Array<(chunk: string) => void> = [];
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-2000);
    for (const listener of stderrListeners) listener(chunk);
  });
  child.on("exit", (exitCode) => {
    done = true;
    code = exitCode;
    for (const listener of exitListeners) listener(exitCode);
  });
  child.on("error", () => {
    done = true;
    if (code === null) code = -1;
    for (const listener of exitListeners) listener(code);
  });
  return {
    pid: child.pid,
    exited: () => done,
    exitCode: () => code,
    stderrTail: () => stderr.trim().slice(-300),
    onExit: (listener) => {
      if (done) listener(code);
      else exitListeners.push(listener);
    },
    onStderr: (listener) => {
      stderrListeners.push(listener);
      if (stderr !== "") listener(stderr);
    },
  };
}

async function defaultKillPid(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // 已经退出
    }
    return;
  }
  await new Promise<void>((resolve) => {
    const child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.on("exit", finish);
    child.on("error", finish);
    setTimeout(finish, 5000);
  });
}

async function pickLoopbackPortDefault(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (cause) => reject(cause));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("no loopback port")));
        return;
      }
      const port = address.port;
      server.close((cause) => {
        if (cause !== undefined && cause !== null) reject(cause);
        else resolve(port);
      });
    });
  });
}

async function waitForLocalPortDefault(port: number, timeoutMs: number, aborted: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "not ready";
  for (;;) {
    if (aborted()) throw new Error("ssh tunnel exited before local port was ready");
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: "127.0.0.1", port });
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        socket.removeAllListeners();
        socket.on("error", () => undefined);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        resolve(value);
      };
      socket.setTimeout(Math.min(500, Math.max(50, deadline - Date.now())));
      socket.once("connect", () => finish(true));
      socket.once("error", (cause: Error) => {
        lastError = cause.message;
        finish(false);
      });
      socket.once("timeout", () => finish(false));
    });
    if (ok) return;
    if (Date.now() >= deadline) throw new Error(`local tunnel port 127.0.0.1:${port} not ready: ${lastError}`);
    await sleepDefault(150);
  }
}

/** 统一错误归一化：AppsandboxClientError 把 code/errorName/detail/status 都带出来，不丢 facts */
export function errorTextOf(cause: unknown): string {
  if (cause instanceof AppsandboxClientError) {
    const parts: string[] = [cause.code];
    for (const key of ["errorName", "detail", "status"]) {
      const value = cause.facts[key];
      if (typeof value === "string" && value !== "" && !parts.includes(value)) parts.push(value);
    }
    return parts.join(": ");
  }
  return cause instanceof Error ? cause.message : String(cause);
}

export class WindowsVmBridgeManager implements WindowsVmBridgePort {
  private readonly deps: WindowsVmBridgeDeps;
  private readonly client: AppsandboxClient;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(deps: WindowsVmBridgeDeps) {
    this.deps = deps;
    this.client = deps.client;
    this.sleep = deps.sleep ?? sleepDefault;
  }

  private log(message: string): void {
    (this.deps.log ?? ((line: string) => console.log(`[computer-use/windows-vm] ${line}`)))(message);
  }

  private async waitTransfer(vmId: string, transferId: string): Promise<Record<string, unknown>> {
    const timeoutMs = this.deps.transferTimeoutMs ?? 90_000;
    const pollMs = this.deps.transferPollMs ?? 250;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = await this.client.fileTransferStatus(vmId, transferId);
      const state = stringField(status, "state") ?? "unknown";
      if (state === "completed") return status;
      if (state === "failed" || state === "cancelled" || state === "cancelling") {
        const errorName = stringField(status, "errorName") ?? state;
        const detail = stringField(status, "error") ?? "";
        throw new Error(`file transfer ${state}: ${errorName}${detail === "" ? "" : ` (${detail})`}`);
      }
      if (Date.now() >= deadline) {
        await this.client.fileTransferCancel(vmId, transferId).catch(() => undefined);
        throw new Error(`file transfer timed out after ${timeoutMs}ms`);
      }
      await this.sleep(pollMs);
    }
  }

  private async transfer(
    vmId: string,
    body: { direction: "toGuest" | "fromGuest"; mode: "file" | "directory"; hostPath: string; guestPath: string },
  ): Promise<Record<string, unknown>> {
    const started = await this.client.fileTransferStart(vmId, {
      ...body,
      skipSymbolicLinks: true,
    });
    const transferId = stringField(started, "transferId");
    if (transferId === null) {
      throw new AppsandboxClientError("app-sandbox-error", {
        errorName: "file_transfer_start_failed",
        detail: "transfer start reply had no transferId",
      });
    }
    return await this.waitTransfer(vmId, transferId);
  }

  /** 宿主文件 → guest 目标文件（AppSandbox file_transfer；目标已存在不覆盖） */
  async uploadFile(vmId: string, hostPath: string, guestPath: string): Promise<void> {
    await this.transfer(vmId, { direction: "toGuest", mode: "file", hostPath, guestPath });
  }

  /** guest 源文件 → 宿主目标文件（AppSandbox file_transfer；目标已存在不覆盖） */
  async downloadFile(vmId: string, guestPath: string, hostPath: string): Promise<void> {
    await this.transfer(vmId, { direction: "fromGuest", mode: "file", hostPath, guestPath });
  }

  async isInstalled(vmId: string, sshInfo: SshInfoLike, version: string): Promise<boolean> {
    const exe = guestBridgeExePath(version);
    const programDataScript = guestProgramDataStartupPath(version);
    const user = typeof sshInfo.user === "string" ? sshInfo.user : "";
    const userScript =
      user !== "" && !/[\\/]/.test(user) && user !== "." && user !== ".."
        ? guestUserStartupPath(user, version)
        : programDataScript;
    // 只装了一半（exe 在但 Startup 脚本缺失）不算已安装，否则后续重启永远不会拉起桥
    const command =
      `cmd.exe /c mkdir "${WINDOWS_VM_GUEST_OUT_ROOT}" 2>nul & ` +
      `mkdir "${WINDOWS_VM_GUEST_OUT_ROOT}\\upload" 2>nul & ` +
      `mkdir "${WINDOWS_VM_GUEST_OUT_ROOT}\\downloads" 2>nul & ` +
      `mkdir "${WINDOWS_VM_GUEST_BRIDGE_ROOT}\\${version}" 2>nul & ` +
      `if exist "${exe}" (if exist "${programDataScript}" (echo ORBITA_BRIDGE_INSTALLED) else ` +
      `(if exist "${userScript}" (echo ORBITA_BRIDGE_INSTALLED) else (echo ORBITA_BRIDGE_MISSING))) ` +
      `else (echo ORBITA_BRIDGE_MISSING)`;
    if (typeof sshInfo.user !== "string" || sshInfo.user === "" || typeof sshInfo.port !== "number") {
      throw new Error(cuTexts().windowsVmSshNotReady);
    }
    const result = await runSshCommand(this.client, vmId, command, {
      timeoutMs: this.deps.sshTimeoutMs ?? 30_000,
    });
    const installed = result.stdout.includes("ORBITA_BRIDGE_INSTALLED");
    this.log(`检查 guest bridge 安装状态：${installed ? "已安装" : "未安装"}（版本 ${version}）`);
    return installed;
  }

  async deploy(vmId: string, sshInfo: SshInfoLike, version: string): Promise<{ startupPath: string }> {
    const tempRoot = this.deps.hostTempRoot ?? os.tmpdir();
    const tempDir = await mkdtemp(path.join(tempRoot, "orbita-wvm-deploy-"));
    const stagedExe = path.join(tempDir, "orbita-guest-bridge.exe");
    const stagedScript = path.join(tempDir, guestStartupScriptName(version));
    try {
      await copyFile(this.deps.paths.bridgeExe, stagedExe);
      await writeFile(stagedScript, renderStartupScript(version), "utf8");
      const guestExe = guestBridgeExePath(version);
      try {
        await this.transfer(vmId, {
          direction: "toGuest",
          mode: "file",
          hostPath: stagedExe,
          guestPath: guestExe,
        });
        this.log(`已投放 guest bridge（版本 ${version}）`);
      } catch (cause: unknown) {
        // 半途部署（上次 exe 已落到版本化路径、Startup 脚本没写成）：AppSandbox 不覆盖已存在目标，
        // 明确是「目标已存在」就继续补脚本；其它错误（权限/超时）照原样抛出。
        if (!/already exists/i.test(errorTextOf(cause))) throw cause;
        this.log(`guest bridge exe 已存在（版本 ${version}），跳过重复投放`);
      }

      const programDataStartup = guestProgramDataStartupPath(version);
      let startupPath = programDataStartup;
      try {
        await this.transfer(vmId, {
          direction: "toGuest",
          mode: "file",
          hostPath: stagedScript,
          guestPath: programDataStartup,
        });
      } catch (cause: unknown) {
        const adminUser = typeof sshInfo.user === "string" ? sshInfo.user : "";
        if (adminUser === "" || /[\\/]/.test(adminUser) || adminUser === "." || adminUser === "..") {
          throw cause;
        }
        startupPath = guestUserStartupPath(adminUser, version);
        this.log(`ProgramData Startup 投放失败，回退用户 Startup：${startupPath}`);
        await this.transfer(vmId, {
          direction: "toGuest",
          mode: "file",
          hostPath: stagedScript,
          guestPath: startupPath,
        });
      }
      return { startupPath };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async waitForBridgeInfo(vmId: string, expectedVersion: string, timeoutMs?: number): Promise<BridgeInfo> {
    const budget = timeoutMs ?? this.deps.bridgeReadyTimeoutMs ?? 60_000;
    const pollMs = this.deps.bridgePollMs ?? 500;
    const tempRoot = this.deps.hostTempRoot ?? os.tmpdir();
    const tempDir = await mkdtemp(path.join(tempRoot, "orbita-wvm-bridgeinfo-"));
    const deadline = Date.now() + budget;
    let lastError = "";
    try {
      for (let attempt = 0; ; attempt += 1) {
        const hostPath = path.join(tempDir, `bridge-${attempt}.json`);
        let info: BridgeInfo | null = null;
        try {
          await this.transfer(vmId, {
            direction: "fromGuest",
            mode: "file",
            hostPath,
            guestPath: WINDOWS_VM_GUEST_BRIDGE_JSON,
          });
          const raw = await readFile(hostPath, "utf8");
          info = parseBridgeInfo(raw);
          if (info === null) lastError = "bridge.json incomplete or invalid JSON";
        } catch (cause: unknown) {
          if (cause instanceof AppsandboxClientError && cause.code === "appsandbox-auth") {
            throw cause;
          }
          lastError = errorTextOf(cause);
        } finally {
          await rm(hostPath, { force: true }).catch(() => undefined);
        }
        if (info !== null) {
          if (info.loopback !== true) throw new Error(cuTexts().windowsVmBridgeNotLoopback);
          if (info.tcp === undefined) throw new Error(cuTexts().windowsVmBridgeNoTcp);
          if (info.version !== expectedVersion) {
            throw new Error(cuTexts().windowsVmBridgeVersionMismatch(info.version, expectedVersion));
          }
          return info;
        }
        if (Date.now() >= deadline) {
          throw new Error(cuTexts().windowsVmBridgeJsonTimeout(Math.round(budget / 1000), lastError.slice(0, 160)));
        }
        this.log(`等 guest bridge.json（还差 ${Math.max(0, deadline - Date.now())}ms）`);
        await this.sleep(pollMs);
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async openTunnel(sshInfo: SshInfoLike, guestPort: number): Promise<TunnelHandle> {
    if (
      typeof sshInfo.user !== "string" ||
      sshInfo.user === "" ||
      typeof sshInfo.port !== "number" ||
      !Number.isFinite(sshInfo.port)
    ) {
      throw new Error(cuTexts().windowsVmSshNotReady);
    }
    if (!Number.isInteger(guestPort) || guestPort <= 0 || guestPort > 65535) {
      throw new Error(cuTexts().windowsVmBridgeNoTcp);
    }
    const pickPort = this.deps.pickLocalPort ?? pickLoopbackPortDefault;
    const localPort = await pickPort();
    const args = buildSshTunnelArgs({
      localPort,
      guestPort,
      sshInfo: { user: sshInfo.user, port: Math.trunc(sshInfo.port) },
      sshKey: this.deps.paths.sshKey,
      sshKnownHosts: this.deps.paths.sshKnownHosts,
    });
    const spawnTunnel = this.deps.spawnTunnel ?? defaultSpawnTunnel;
    const killPid = this.deps.killPid ?? defaultKillPid;
    const proc = spawnTunnel(this.deps.paths.sshExe, args);
    if (proc.pid === undefined || !Number.isInteger(proc.pid) || proc.pid <= 0) {
      throw new Error(cuTexts().windowsVmTunnelSpawnFailed);
    }
    const pid = proc.pid;
    const waitPort = this.deps.waitForLocalPort ?? waitForLocalPortDefault;
    const timeoutMs = this.deps.tunnelReadyTimeoutMs ?? 15_000;
    try {
      await waitPort(localPort, timeoutMs, () => proc.exited());
      if (proc.exited()) throw new Error(cuTexts().windowsVmTunnelExited(String(proc.exitCode() ?? "?"), proc.stderrTail()));
      this.log(`SSH 隧道已就绪：127.0.0.1:${localPort} → guest:${guestPort}（pid ${pid}）`);
    } catch (cause: unknown) {
      await killPid(pid).catch(() => undefined);
      const detail = proc.stderrTail();
      const base = errorTextOf(cause);
      throw new Error(detail === "" ? base : `${base}（ssh: ${detail}）`);
    }
    let closed = false;
    return {
      pid,
      localPort,
      close: async () => {
        if (closed) return;
        closed = true;
        await killPid(pid).catch(() => undefined);
      },
    };
  }
}
