/**
 * Windows 软件机模板构建（PR5-2）：只调用 AppSandbox HTTP API，不下载 ISO / AppSandbox / 驱动。
 *
 * 流程：
 *   1) 校验用户自备的 LTSC ISO、本地 AppSandbox.exe、guest bridge exe / 版本；
 *   2) 读 host.json → 检查 AppSandbox 版本 / capabilities / 宿主资源 / 模板重名；
 *   3) 创建 windows11 模板（4096MB / 2CPU / 64GB / testMode / sshEnabled / sshDeployKey），
 *      随机 admin 密码只进请求体，不落日志 / manifest / IPC；
 *   4) 模板 ready 后创建临时克隆 → 等 online + SSH → 复用 WindowsVmBridgeManager 投放 bridge /
 *      重启一次 / 隧道 / ping → 截图非黑 → uia-list 非空 → CDP 导航 + 截图 → 剪贴板
 *      set/get/恢复 → 文件上传/下载 SHA-256 往返；
 *   5) 任何一步失败都标记 health.status="failed" 并写 manifest（原子 tmp+rename）；
 *   6) 无论成败都销毁临时克隆，并复查 AppSandbox `vms` 列表里确实消失。
 *
 * 纪律：token / 密码 / 剪贴板内容不进日志与 manifest；失败详情先脱敏再截短。
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  WINDOWS_VM_CPU_CORES,
  WINDOWS_VM_HDD_GB,
  WINDOWS_VM_RAM_MB,
  computerUseGuestCommands,
} from "../../shared/computer-use.ts";
import {
  AppsandboxClient,
  AppsandboxClientError,
  type AppsandboxFetch,
  type AppsandboxSshInfo,
  type AppsandboxTemplate,
} from "./appsandbox-client.ts";
import { GuestBridgeTcpClient } from "./guest-bridge-tcp.ts";
import {
  WINDOWS_VM_GUEST_OUT_ROOT,
  WindowsVmBridgeManager,
  errorTextOf,
  runSshCommand,
  type KillPid,
  type SpawnTunnel,
  type TunnelHandle,
} from "./windows-vm-bridge.ts";
import {
  readLocalBridgeVersion,
  windowsVmPaths,
  type WindowsVmManifest,
  type WindowsVmPathOverrides,
  type WindowsVmPaths,
} from "./windows-vm-config.ts";

export const WINDOWS_VM_TEMPLATE_DEFAULT_NAME = "orbita-windows-ltsc2024";
const ADMIN_USER = "orbita";
const HEALTH_CDP_SESSION = "orbita-health";
const HEALTH_DATA_URL =
  "data:text/html;charset=utf-8," +
  encodeURIComponent(
    "<!doctype html><html><head><title>Orbita health</title></head>" +
      "<body style=\"background:#e8eef7;color:#102a43;font-family:sans-serif\">" +
      "<h1 style=\"padding:24px\">Orbita Windows VM health</h1>" +
      "<button id=\"go\" style=\"padding:8px 16px\">health-check</button></body></html>",
  );
const ZERO_SHA256 = `sha256:${"0".repeat(64)}`;
const TEMPLATE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export interface WindowsVmTemplateBuildOptions {
  /** 用户正版 LTSC ISO 的绝对 / 相对路径 */
  isoPath: string;
  /** 模板名；缺省 orbita-windows-ltsc2024 */
  name?: string;
  /** 覆盖 manifest 落点根目录（缺省 `%APPDATA%\orbita\windows-vm`） */
  home?: string;
  /** 覆盖 AppSandbox host.json 路径（缺省 `%ProgramData%\AppSandbox\host.json`） */
  hostJsonPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface WindowsVmTemplateBuildDeps
  extends Pick<
    WindowsVmPathOverrides,
    "appDataDir" | "programDataDir" | "bridgeDir" | "systemRoot" | "programFiles" | "sshExe" | "appsandboxExe"
  > {
  env?: Readonly<Record<string, string | undefined>>;
  /** 测试直接注入整套路径（临时目录 / 假文件） */
  paths?: WindowsVmPaths;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: AppsandboxFetch;
  hostTempRoot?: string;
  /** 隧道 / 清理注入（单测用假进程与假本地端口，不 spawn 真 ssh） */
  spawnTunnel?: SpawnTunnel;
  killPid?: KillPid;
  pickLocalPort?: () => Promise<number>;
  waitForLocalPort?: (port: number, timeoutMs: number, aborted: () => boolean) => Promise<void>;
  templateBuildTimeoutMs?: number;
  vmOnlineTimeoutMs?: number;
  vmDeleteTimeoutMs?: number;
  transferTimeoutMs?: number;
  transferPollMs?: number;
  bridgeReadyTimeoutMs?: number;
  bridgePollMs?: number;
  tunnelReadyTimeoutMs?: number;
  tunnelPollMs?: number;
  sshTimeoutMs?: number;
  guestTimeoutMs?: number;
  connectTimeoutMs?: number;
  reconnectDelayMs?: number;
  pollMs?: number;
  pingRetries?: number;
  pingRetryDelayMs?: number;
  uiaFallbackTimeoutMs?: number;
}

export interface WindowsVmTemplateBuildResult {
  ok: boolean;
  code: string;
  error?: string;
  manifestPath: string;
  manifestWritten: boolean;
  health: "passed" | "failed";
  checks: string[];
  templateId: string | null;
}

interface BuildFailureFields {
  preserveManifest?: boolean;
}

class BuildFailure extends Error {
  readonly code: string;
  readonly preserveManifest: boolean;

  constructor(code: string, message: string, fields: BuildFailureFields = {}) {
    super(message);
    this.name = "BuildFailure";
    this.code = code;
    this.preserveManifest = fields.preserveManifest === true;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function errorMessageOf(cause: unknown): string {
  if (cause instanceof BuildFailure) return cause.message;
  if (cause instanceof AppsandboxClientError) return errorTextOf(cause);
  return cause instanceof Error ? cause.message : String(cause);
}

function sleepDefault(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Buffer(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function sha256FileSync(file: string): string | null {
  try {
    return sha256Buffer(fs.readFileSync(file));
  } catch {
    return null;
  }
}

function sha256FileStream(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk: string | Buffer) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(`sha256:${hash.digest("hex")}`));
  });
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function positiveMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

/** 原子写 manifest：同目录 tmp + rename（不留半截文件） */
export function writeWindowsVmManifestAtomic(file: string, manifest: WindowsVmManifest): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8" });
    fs.renameSync(tmp, file);
  } catch (cause: unknown) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 临时文件本来就可能没写成
    }
    throw cause;
  }
}

export async function buildWindowsVmTemplate(
  options: WindowsVmTemplateBuildOptions,
  deps: WindowsVmTemplateBuildDeps = {},
): Promise<WindowsVmTemplateBuildResult> {
  const env = deps.env ?? options.env ?? process.env;
  const now = deps.now ?? ((): number => Date.now());
  const sleep = deps.sleep ?? sleepDefault;
  const pollMs = positiveMs(deps.pollMs, 1000);
  const log =
    deps.log ??
    ((line: string): void => {
      process.stderr.write(`[windows-vm/template] ${line}\n`);
    });

  const name = (options.name ?? WINDOWS_VM_TEMPLATE_DEFAULT_NAME).trim();
  const isoInput = options.isoPath.trim();
  const isoPath = isoInput === "" ? "" : path.resolve(isoInput);

  const envForPaths: Record<string, string | undefined> = { ...env };
  if (options.home !== undefined) envForPaths["ORBITA_WINDOWS_VM_HOME"] = options.home;
  if (options.hostJsonPath !== undefined) envForPaths["ORBITA_WINDOWS_VM_HOST_JSON"] = options.hostJsonPath;

  const paths =
    deps.paths ??
    windowsVmPaths({
      env: envForPaths,
      ...(deps.appDataDir === undefined ? {} : { appDataDir: deps.appDataDir }),
      ...(deps.programDataDir === undefined ? {} : { programDataDir: deps.programDataDir }),
      ...(deps.bridgeDir === undefined ? {} : { bridgeDir: deps.bridgeDir }),
      ...(deps.systemRoot === undefined ? {} : { systemRoot: deps.systemRoot }),
      ...(deps.programFiles === undefined ? {} : { programFiles: deps.programFiles }),
      ...(deps.sshExe === undefined ? {} : { sshExe: deps.sshExe }),
      ...(deps.appsandboxExe === undefined ? {} : { appsandboxExe: deps.appsandboxExe }),
    });

  const secrets = new Set<string>();
  const redact = (text: string): string => {
    let out = text;
    for (const secret of secrets) {
      if (secret.length >= 4) out = out.split(secret).join("[redacted]");
    }
    return out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
  };

  const bridgeVersionLocal = readLocalBridgeVersion(paths);
  const manifest: WindowsVmManifest = {
    schema: 1,
    name,
    appsandbox: {
      version: "unknown",
      apiVersion: "unknown",
      exeSha256: sha256FileSync(paths.appsandboxExe) ?? ZERO_SHA256,
    },
    template: {
      id: "unknown",
      name,
      guestOs: "windows11",
      ramMb: WINDOWS_VM_RAM_MB,
      cpuCores: WINDOWS_VM_CPU_CORES,
      hddGb: WINDOWS_VM_HDD_GB,
      testMode: true,
      sshEnabled: true,
      sshDeployKey: true,
      adminUser: ADMIN_USER,
    },
    bridge: {
      version: bridgeVersionLocal ?? "0.0.0",
      sha256: sha256FileSync(paths.bridgeExe) ?? ZERO_SHA256,
    },
    health: { status: "failed", checkedAt: new Date(now()).toISOString(), detail: "not started" },
  };

  const client = new AppsandboxClient({
    hostJsonPath: paths.hostJson,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    timeoutMs: 15_000,
  });

  const checks: string[] = [];
  let failureCode: string | null = null;
  let failureMessage = "";
  let preserveManifest = false;

  const setHealth = (status: "passed" | "failed", detail: string): void => {
    manifest.health = {
      status,
      checkedAt: new Date(now()).toISOString(),
      detail: redact(detail).slice(0, 500),
    };
  };

  let cloneId: string | null = null;
  let cloneName: string | null = null;
  let tunnel: TunnelHandle | null = null;
  let tcp: GuestBridgeTcpClient | null = null;
  let bridge: WindowsVmBridgeManager | null = null;

  try {
    if (!TEMPLATE_NAME_PATTERN.test(name) || name === "." || name === "..") {
      throw new BuildFailure("invalid-name", "模板名只允许字母、数字、点、下划线和连字符（1–64 字符）");
    }
    if (isoPath === "") throw new BuildFailure("iso-missing", "必须用 --iso 指定用户正版 Windows 11 LTSC ISO 路径");
    if (!isFile(isoPath)) throw new BuildFailure("iso-missing", `ISO 不存在或不是文件：${isoPath}`);
    log("计算 ISO SHA-256…");
    try {
      manifest.iso = { sha256: await sha256FileStream(isoPath), file: path.basename(isoPath) };
    } catch (cause: unknown) {
      throw new BuildFailure("iso-unreadable", `ISO 不可读：${errorMessageOf(cause)}`);
    }

    if (!isFile(paths.appsandboxExe)) {
      throw new BuildFailure("appsandbox-missing", `找不到 AppSandbox 主程序：${paths.appsandboxExe}`);
    }
    manifest.appsandbox.exeSha256 = sha256FileSync(paths.appsandboxExe) ?? ZERO_SHA256;

    if (!isFile(paths.bridgeExe)) {
      throw new BuildFailure("bridge-missing", `找不到 guest bridge：${paths.bridgeExe}（先运行 bun run build:bridge）`);
    }
    if (bridgeVersionLocal === null) {
      throw new BuildFailure("bridge-version-missing", `读不到 guest bridge 版本：${paths.bridgeVersionFile}`);
    }
    manifest.bridge = {
      version: bridgeVersionLocal,
      sha256: sha256FileSync(paths.bridgeExe) ?? ZERO_SHA256,
    };

    const hostRead = client.readHostJson();
    if (!hostRead.ok) {
      throw new BuildFailure(
        hostRead.facts["reason"] === "missing" ? "appsandbox-missing" : "appsandbox-error",
        `AppSandbox host.json 不可用：${paths.hostJson}（${hostRead.facts["reason"] ?? "invalid"}）`,
      );
    }
    secrets.add(hostRead.info.token);

    // ── AppSandbox API：只读检查 ───────────────────────────────────────
    let versionReply: Record<string, unknown>;
    let hostReply: Record<string, unknown>;
    try {
      const info = await client.version();
      versionReply = info as Record<string, unknown>;
    } catch (cause: unknown) {
      throw new BuildFailure(
        cause instanceof AppsandboxClientError ? cause.code : "app-sandbox-error",
        `AppSandbox /v1/version 失败：${errorMessageOf(cause)}`,
      );
    }
    const apiVersion = strOrNull(versionReply["apiVersion"]);
    const asVersion = strOrNull(versionReply["version"]);
    if (asVersion === null || apiVersion === null) {
      throw new BuildFailure("app-sandbox-error", "AppSandbox /v1/version 回执缺少 version / apiVersion");
    }
    if (hostRead.info.version !== asVersion || hostRead.info.apiVersion !== apiVersion) {
      throw new BuildFailure(
        "appsandbox-version-mismatch",
        `host.json 与 /v1/version 不一致：host.json=${hostRead.info.version}/${hostRead.info.apiVersion}，API=${asVersion}/${apiVersion}`,
      );
    }
    manifest.appsandbox.version = asVersion;
    manifest.appsandbox.apiVersion = apiVersion;
    const caps = isRecord(versionReply["capabilities"]) ? versionReply["capabilities"] : null;
    if (caps === null) throw new BuildFailure("appsandbox-capability-missing", "AppSandbox 未声明 capabilities");
    const missingCaps = ["templates", "fileTransfers", "sshSessions"].filter((key) => caps[key] !== true);
    const guestOs = caps["guestOs"];
    if (!Array.isArray(guestOs) || !guestOs.includes("windows11")) missingCaps.push("guestOs.windows11");
    if (missingCaps.length > 0) {
      throw new BuildFailure(
        "appsandbox-capability-missing",
        `AppSandbox 缺少能力：${missingCaps.join(", ")}（版本 ${asVersion} / API ${apiVersion}）`,
      );
    }
    log(`AppSandbox ${asVersion}（API ${apiVersion}）可用`);

    try {
      const info = await client.host();
      hostReply = info as Record<string, unknown>;
    } catch (cause: unknown) {
      throw new BuildFailure(
        cause instanceof AppsandboxClientError ? cause.code : "app-sandbox-error",
        `AppSandbox /v1/host 失败：${errorMessageOf(cause)}`,
      );
    }
    const hostCores = numOrNull(hostReply["hostCores"]);
    const hostRamMb = numOrNull(hostReply["hostRamMb"]);
    const freeGb = numOrNull(hostReply["freeGb"]);
    if (hostCores === null && hostRamMb === null && freeGb === null) {
      throw new BuildFailure("app-sandbox-error", "AppSandbox /v1/host 回执缺少资源字段");
    }
    const resourceShortfalls: string[] = [];
    if (hostCores !== null && hostCores < WINDOWS_VM_CPU_CORES) {
      resourceShortfalls.push(`hostCores=${hostCores} < ${WINDOWS_VM_CPU_CORES}`);
    }
    if (hostRamMb !== null && hostRamMb < WINDOWS_VM_RAM_MB) {
      resourceShortfalls.push(`hostRamMb=${hostRamMb} < ${WINDOWS_VM_RAM_MB}`);
    }
    if (freeGb !== null && freeGb < WINDOWS_VM_HDD_GB) {
      resourceShortfalls.push(`freeGb=${freeGb} < ${WINDOWS_VM_HDD_GB}`);
    }
    if (resourceShortfalls.length > 0) {
      throw new BuildFailure(
        "resource-refused",
        `宿主资源不足，拒绝创建模板：${resourceShortfalls.join("；")}`,
      );
    }

    // 模板不可变：同名模板已存在时不重建（要换 ISO 请用新的 --name 新建）
    try {
      const templatesReply = await client.templates();
      const existing = (Array.isArray(templatesReply.templates) ? templatesReply.templates : []).find(
        (entry) =>
          isRecord(entry) &&
          typeof entry["name"] === "string" &&
          entry["name"].trim().toLowerCase() === name.toLowerCase(),
      );
      if (existing !== undefined) {
        const existingId = isRecord(existing) ? strOrNull(existing["id"]) : null;
        throw new BuildFailure(
          "template-exists",
          `同名模板已存在（${name}${existingId === null ? "" : ` / ${existingId}`}）；模板不可变，请换 --name 新建`,
          { preserveManifest: true },
        );
      }
    } catch (cause: unknown) {
      if (cause instanceof BuildFailure) throw cause;
      throw new BuildFailure(
        cause instanceof AppsandboxClientError ? cause.code : "app-sandbox-error",
        `AppSandbox /v1/templates 失败：${errorMessageOf(cause)}`,
      );
    }

    // ── 创建模板 ──────────────────────────────────────────────────────
    const templatePass = randomBytes(24).toString("base64url");
    secrets.add(templatePass);
    log(`创建 Windows 11 模板 ${name}（4096MB / 2CPU / 64GB / testMode / ssh）…`);
    let templateId: string | null = null;
    try {
      const created = await client.create({
        name,
        osType: "windows11",
        imagePath: isoPath,
        ramMb: WINDOWS_VM_RAM_MB,
        hddGb: WINDOWS_VM_HDD_GB,
        cpuCores: WINDOWS_VM_CPU_CORES,
        networkMode: 1,
        testMode: true,
        sshEnabled: true,
        sshDeployKey: true,
        isTemplate: true,
        adminUser: ADMIN_USER,
        adminPass: templatePass,
      });
      if (created.ok === false) throw new BuildFailure("template-create-failed", "create-reply-not-accepted");
      templateId = strOrNull(created.id);
      if (templateId === null) throw new BuildFailure("template-create-failed", "create-reply-missing-template-id");
    } catch (cause: unknown) {
      if (cause instanceof AppsandboxClientError) {
        throw new BuildFailure(cause.code, `模板创建失败：${errorTextOf(cause)}`);
      }
      throw new BuildFailure("template-create-failed", `模板创建失败：${errorMessageOf(cause)}`);
    }
    manifest.template.id = templateId;
    manifest.template.name = name;
    const templateIdFixed = templateId;
    log(`模板构建已排队：${templateIdFixed}（等待 ready）`);

    const templateTimeoutMs = positiveMs(deps.templateBuildTimeoutMs, 2 * 60 * 60 * 1000);
    const templateDeadline = now() + templateTimeoutMs;
    let lastLoggedProgress = -1;
    for (;;) {
      let template: AppsandboxTemplate;
      try {
        template = await client.template(templateIdFixed);
      } catch (cause: unknown) {
        if (cause instanceof AppsandboxClientError && cause.facts["status"] === "404") {
          throw new BuildFailure("template-build-failed", "模板构建中途消失（AppSandbox 返回 404），构建失败");
        }
        throw new BuildFailure(
          cause instanceof AppsandboxClientError ? cause.code : "app-sandbox-error",
          `查询模板状态失败：${errorMessageOf(cause)}`,
        );
      }
      const progress = numOrNull(template["progress"]);
      if (progress !== null && Math.floor(progress / 10) !== lastLoggedProgress) {
        lastLoggedProgress = Math.floor(progress / 10);
        log(`模板构建进度 ${Math.trunc(progress)}%`);
      }
      if (template["ready"] === true && template["building"] !== true) {
        const templateOs = strOrNull(template["osType"]);
        if (templateOs !== null) manifest.template.guestOs = templateOs;
        const templateName = strOrNull(template["name"]);
        if (templateName !== null) manifest.template.name = templateName;
        break;
      }
      if (template["state"] === "failed") {
        throw new BuildFailure("template-build-failed", "AppSandbox 报告模板构建失败（state=failed）");
      }
      if (now() >= templateDeadline) {
        throw new BuildFailure("template-build-timeout", `模板构建超过 ${templateTimeoutMs}ms 仍未 ready`);
      }
      await sleep(pollMs);
    }
    if (manifest.template.guestOs !== "windows11") {
      throw new BuildFailure(
        "template-not-windows11",
        `模板 guestOs=${manifest.template.guestOs}（只接受 windows11）`,
      );
    }
    log(`模板就绪：${manifest.template.id}（${manifest.template.name}）`);

    // ── 临时克隆 + 健康检查 ──────────────────────────────────────────
    const vmOnlineTimeoutMs = positiveMs(deps.vmOnlineTimeoutMs, 10 * 60 * 1000);
    const vmDeleteTimeoutMs = positiveMs(deps.vmDeleteTimeoutMs, 60 * 1000);
    cloneName = `orbita-wvm-health-${now().toString(36)}-${randomBytes(4).toString("hex")}`;
    const clonePass = randomBytes(24).toString("base64url");
    secrets.add(clonePass);
    log(`创建临时克隆：${cloneName}`);
    try {
      const cloneReply = await client.create({
        name: cloneName,
        osType: "windows11",
        templateId: templateIdFixed,
        ramMb: WINDOWS_VM_RAM_MB,
        hddGb: WINDOWS_VM_HDD_GB,
        cpuCores: WINDOWS_VM_CPU_CORES,
        networkMode: 1,
        testMode: true,
        sshEnabled: true,
        sshDeployKey: true,
        adminUser: ADMIN_USER,
        adminPass: clonePass,
      });
      cloneId = strOrNull(cloneReply.id);
    } catch (cause: unknown) {
      throw new BuildFailure(
        cause instanceof AppsandboxClientError ? cause.code : "clone-create-failed",
        `临时克隆创建失败：${errorMessageOf(cause)}`,
      );
    }
    if (cloneId === null) {
      const found = await client.findVmByName(cloneName).catch(() => null);
      cloneId = found !== null ? strOrNull(found.id) : null;
    }
    if (cloneId === null) throw new BuildFailure("clone-create-failed", "临时克隆创建回执里没有 vm id");
    const fixedCloneId = cloneId;

    const waitOnlineAndSsh = async (): Promise<AppsandboxSshInfo & { user: string; port: number }> => {
      const deadline = now() + vmOnlineTimeoutMs;
      let startedByUs = false;
      let lastState = "unknown";
      for (;;) {
        const vm = await client.vm(fixedCloneId);
        lastState = strOrNull(vm.state) ?? "unknown";
        if (vm.running !== true && lastState === "stopped" && !startedByUs) {
          startedByUs = true;
          await client.start(fixedCloneId, { openDisplay: false });
        }
        if (vm.running === true && lastState === "online") {
          const ssh = await client.sshInfo(fixedCloneId);
          if (
            ssh.sshState === 4 &&
            ssh["keyDeployed"] === true &&
            typeof ssh.user === "string" &&
            ssh.user !== "" &&
            typeof ssh.port === "number" &&
            Number.isFinite(ssh.port)
          ) {
            return ssh as AppsandboxSshInfo & { user: string; port: number };
          }
        }
        if (now() >= deadline) {
          throw new BuildFailure(
            "clone-online-timeout",
            `临时克隆未在 ${vmOnlineTimeoutMs}ms 内 online + SSH 就绪（state=${lastState}）`,
          );
        }
        await sleep(pollMs);
      }
    };
    const waitStopped = async (): Promise<void> => {
      const deadline = now() + vmOnlineTimeoutMs;
      for (;;) {
        const vm = await client.vm(fixedCloneId);
        const state = strOrNull(vm.state) ?? "unknown";
        if (vm.running !== true && state === "stopped") return;
        if (now() >= deadline) {
          throw new BuildFailure("clone-stop-timeout", `临时克隆未在 ${vmOnlineTimeoutMs}ms 内停止（state=${state}）`);
        }
        await sleep(pollMs);
      }
    };

    let sshInfo = await waitOnlineAndSsh();
    log(`临时克隆 online：${fixedCloneId}`);

    // 从 guest 读 Windows build（cmd /c ver → "Version 10.0.26100.x" 取第三段）写进 manifest
    try {
      const ver = await runSshCommand(client, fixedCloneId, "cmd.exe /c ver", {
        timeoutMs: positiveMs(deps.sshTimeoutMs, 30_000),
        pollMs: 1,
      });
      const match = /Version\s+\d+\.\d+\.(\d+)/i.exec(ver.stdout);
      const build = match !== null && match[1] !== undefined ? match[1] : null;
      if (build === null || build === "") {
        throw new BuildFailure("windows-build-unknown", "无法从 guest 的 cmd /c ver 读取 Windows build");
      }
      manifest.template.build = build;
      log(`guest Windows build：${build}`);
    } catch (cause: unknown) {
      if (cause instanceof BuildFailure) throw cause;
      throw new BuildFailure("windows-build-unknown", `读取 guest Windows build 失败：${errorMessageOf(cause)}`);
    }

    const hostTempRoot = deps.hostTempRoot;
    bridge = new WindowsVmBridgeManager({
      client,
      paths,
      log: (line: string): void => log(`bridge: ${line}`),
      sleep,
      ...(hostTempRoot === undefined ? {} : { hostTempRoot }),
      ...(deps.transferTimeoutMs === undefined ? {} : { transferTimeoutMs: deps.transferTimeoutMs }),
      transferPollMs: deps.transferPollMs ?? pollMs,
      ...(deps.bridgeReadyTimeoutMs === undefined ? {} : { bridgeReadyTimeoutMs: deps.bridgeReadyTimeoutMs }),
      bridgePollMs: deps.bridgePollMs ?? pollMs,
      ...(deps.tunnelReadyTimeoutMs === undefined ? {} : { tunnelReadyTimeoutMs: deps.tunnelReadyTimeoutMs }),
      tunnelPollMs: deps.tunnelPollMs ?? pollMs,
      ...(deps.sshTimeoutMs === undefined ? {} : { sshTimeoutMs: deps.sshTimeoutMs }),
      ...(deps.spawnTunnel === undefined ? {} : { spawnTunnel: deps.spawnTunnel }),
      ...(deps.killPid === undefined ? {} : { killPid: deps.killPid }),
      ...(deps.pickLocalPort === undefined ? {} : { pickLocalPort: deps.pickLocalPort }),
      ...(deps.waitForLocalPort === undefined ? {} : { waitForLocalPort: deps.waitForLocalPort }),
    });

    let installed = false;
    try {
      installed = await bridge.isInstalled(fixedCloneId, sshInfo, bridgeVersionLocal);
      if (!installed) {
        log(`投放 guest bridge ${bridgeVersionLocal}…`);
        await bridge.deploy(fixedCloneId, sshInfo, bridgeVersionLocal);
        await client.stop(fixedCloneId);
        await waitStopped();
        await client.start(fixedCloneId, { openDisplay: false });
        sshInfo = await waitOnlineAndSsh();
      }
    } catch (cause: unknown) {
      if (cause instanceof BuildFailure) throw cause;
      throw new BuildFailure("bridge-deploy-failed", `guest bridge 部署失败：${errorMessageOf(cause)}`);
    }

    let bridgeInfo;
    try {
      bridgeInfo = await bridge.waitForBridgeInfo(fixedCloneId, bridgeVersionLocal);
    } catch (cause: unknown) {
      throw new BuildFailure(
        cause instanceof AppsandboxClientError ? cause.code : "bridge-info-failed",
        `读取 guest bridge.json 失败：${errorMessageOf(cause)}`,
      );
    }
    const tcpChannel = bridgeInfo.tcp;
    if (tcpChannel === undefined) throw new BuildFailure("bridge-no-tcp", "guest bridge.json 没有通告 TCP 通道");
    secrets.add(tcpChannel.token);
    try {
      tunnel = await bridge.openTunnel(sshInfo, tcpChannel.port);
    } catch (cause: unknown) {
      throw new BuildFailure("tunnel-failed", `SSH 隧道建立失败：${errorMessageOf(cause)}`);
    }
    tcp = new GuestBridgeTcpClient({
      host: "127.0.0.1",
      port: tunnel.localPort,
      token: tcpChannel.token,
      connectTimeoutMs: positiveMs(deps.connectTimeoutMs, 5000),
      defaultTimeoutMs: positiveMs(deps.guestTimeoutMs, 60_000),
      reconnectDelayMs: deps.reconnectDelayMs ?? 200,
      log: (line: string): void => log(`tcp: ${line}`),
    });

    // 1) ping（连接/隧道建好后最多重试几次）
    const pingRetries = Math.max(1, Math.trunc(deps.pingRetries ?? 3));
    const pingRetryDelayMs = deps.pingRetryDelayMs ?? 500;
    let lastPingError = "ping failed";
    let pinged = false;
    for (let attempt = 0; attempt < pingRetries; attempt += 1) {
      try {
        await tcp.connect();
        await tcp.ping(10_000);
        pinged = true;
        break;
      } catch (cause: unknown) {
        lastPingError = errorMessageOf(cause);
        if (tcp !== null) tcp.close();
        if (attempt + 1 < pingRetries) await sleep(pingRetryDelayMs);
      }
    }
    if (!pinged) throw new BuildFailure("health-ping-failed", `ping 失败：${lastPingError}`);
    checks.push("ping");
    log("健康检查 ping 通过");

    const requireOk = async (
      command: string,
      fields: Record<string, unknown>,
      timeoutMs?: number,
    ): Promise<{ resp: Record<string, unknown>; jpeg: Uint8Array | undefined }> => {
      if (tcp === null) throw new BuildFailure("health-failed", "TCP 通道未连接");
      const reply = await tcp.request(command, fields, timeoutMs);
      if (reply.resp["ok"] !== true) {
        throw new BuildFailure(`health-${command}-failed`, `${command} 回执 ok != true`);
      }
      return reply;
    };

    // 2) 截图非黑（screenshot 出 JPEG + screenshot-stats 数字判定）
    try {
      const shot = await requireOk(computerUseGuestCommands.screenshot, { maxWidth: 1280 });
      if (shot.jpeg === undefined || shot.jpeg.length === 0) {
        throw new BuildFailure("health-screenshot-failed", "screenshot 没有返回 JPEG");
      }
      const stats = await requireOk(computerUseGuestCommands.screenshotStats, { maxWidth: 640 });
      const width = numOrNull(stats.resp["width"]);
      const height = numOrNull(stats.resp["height"]);
      const mean = numOrNull(stats.resp["mean"]);
      const blackRatio = numOrNull(stats.resp["blackRatio"]);
      const distinctColors = numOrNull(stats.resp["distinctColors"]);
      if (width === null || height === null || width <= 0 || height <= 0 || mean === null || blackRatio === null) {
        throw new BuildFailure("health-screenshot-failed", "screenshot-stats 缺少尺寸 / 亮度字段");
      }
      if (blackRatio >= 0.98 || mean <= 2 || (distinctColors !== null && distinctColors < 2)) {
        throw new BuildFailure(
          "health-screenshot-black",
          `截图疑似黑帧 / 纯色：width=${width} height=${height} mean=${mean} blackRatio=${blackRatio}`,
        );
      }
    } catch (cause: unknown) {
      if (cause instanceof BuildFailure) throw cause;
      throw new BuildFailure("health-screenshot-failed", `截图检查失败：${errorMessageOf(cause)}`);
    }
    checks.push("screenshot");
    log("健康检查截图非黑通过");

    // 3) uia-list 非空（先看现有窗口；没有可动作控件时先拉起浏览器窗口再试）
    const toast = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
    const tryUiaFromWindows = async (): Promise<boolean> => {
      const listed = await requireOk(computerUseGuestCommands.winList, {}, 15_000);
      const windowsRaw = listed.resp["windows"];
      const windows = Array.isArray(windowsRaw) ? windowsRaw.filter(isRecord) : [];
      const candidates = windows
        .filter((win) => typeof win["hwnd"] === "number" && (win["hwnd"] as number) > 0 && win["visible"] !== false)
        .slice(0, 6);
      for (const win of candidates) {
        const hwnd = win["hwnd"] as number;
        try {
          const listedUia = await requireOk(computerUseGuestCommands.uiaList, { hwnd, maxItems: 50 }, 30_000);
          const items = listedUia.resp["items"];
          if (Array.isArray(items) && items.length > 0) return true;
        } catch {
          // 单个窗口的 UIA 失败（已关闭 / 不是标准窗口）：换下一个候选
        }
      }
      return false;
    };
    try {
      let uiaOk = await tryUiaFromWindows();
      if (!uiaOk) {
        log("现有窗口没有 uia-list 控件，拉起浏览器窗口后重试…");
        try {
          await tcp.request(computerUseGuestCommands.cdpStart, { session: HEALTH_CDP_SESSION, browser: "edge" }, 60_000);
        } catch (cause: unknown) {
          log(`唤起浏览器失败（继续重试窗口列表）：${toast(cause)}`);
        }
        const fallbackDeadline = now() + (deps.uiaFallbackTimeoutMs ?? 30_000);
        for (;;) {
          uiaOk = await tryUiaFromWindows();
          if (uiaOk || now() >= fallbackDeadline) break;
          await sleep(pollMs);
        }
      }
      if (!uiaOk) throw new BuildFailure("health-uia-empty", "win-list / uia-list 没有得到任何可动作控件");
    } catch (cause: unknown) {
      if (cause instanceof BuildFailure) throw cause;
      throw new BuildFailure("health-uia-failed", `uia-list 检查失败：${errorMessageOf(cause)}`);
    }
    checks.push("uia-list");
    log("健康检查 uia-list 非空通过");

    // 4) CDP 导航 + 截图（随后停止健康检查浏览器）
    try {
      await requireOk(
        computerUseGuestCommands.cdpStart,
        { session: HEALTH_CDP_SESSION, browser: "edge" },
        60_000,
      );
      const nav = await requireOk(
        computerUseGuestCommands.cdpNav,
        { session: HEALTH_CDP_SESSION, url: HEALTH_DATA_URL },
        45_000,
      );
      const navUrl = strOrNull(nav.resp["url"]);
      if (navUrl === null || !navUrl.startsWith("data:")) {
        throw new BuildFailure("health-cdp-failed", "cdp-nav 回执 url 不是预期的 data: 页面");
      }
      const cdpShot = await requireOk(
        computerUseGuestCommands.cdpShot,
        { session: HEALTH_CDP_SESSION, maxWidth: 800, maskLabel: "Masked" },
        45_000,
      );
      if (cdpShot.jpeg === undefined || cdpShot.jpeg.length === 0) {
        throw new BuildFailure("health-cdp-failed", "cdp-shot 没有返回 JPEG");
      }
      if (cdpShot.jpeg.length < 4 || cdpShot.jpeg[0] !== 0xff || cdpShot.jpeg[1] !== 0xd8) {
        throw new BuildFailure("health-cdp-failed", "cdp-shot JPEG 字节头不对");
      }
      const width = numOrNull(cdpShot.resp["width"]);
      const height = numOrNull(cdpShot.resp["height"]);
      if (width !== null && width <= 0) throw new BuildFailure("health-cdp-failed", "cdp-shot width <= 0");
      if (height !== null && height <= 0) throw new BuildFailure("health-cdp-failed", "cdp-shot height <= 0");
    } catch (cause: unknown) {
      if (cause instanceof BuildFailure) throw cause;
      throw new BuildFailure("health-cdp-failed", `CDP 检查失败：${errorMessageOf(cause)}`);
    } finally {
      try {
        await tcp.request(computerUseGuestCommands.cdpStop, { session: HEALTH_CDP_SESSION }, 15_000);
      } catch (cause: unknown) {
        log(`停止健康检查浏览器失败（忽略）：${redact(errorMessageOf(cause))}`);
      }
    }
    checks.push("cdp");
    log("健康检查 CDP 导航 + 截图通过");

    // 5) 剪贴板 set/get + 恢复原值（内容不进日志 / 错误）
    try {
      const prevReply = await tcp.request(computerUseGuestCommands.clipboardGet, {}, 15_000);
      const previous = prevReply.resp["text"];
      if (typeof previous !== "string") {
        throw new BuildFailure("health-clipboard-failed", "clipboard-get 回执缺少 text 字段");
      }
      if (previous.trim() !== "" && previous.length <= 256) secrets.add(previous);
      const marker = `orbita-health-${randomBytes(8).toString("hex")}`;
      let stepError: unknown = null;
      try {
        const setReply = await requireOk(computerUseGuestCommands.clipboardSet, { text: marker }, 15_000);
        if (setReply.resp["text"] !== marker || setReply.resp["readbackMatch"] !== true) {
          throw new BuildFailure("health-clipboard-failed", "clipboard-set 写入读回不一致");
        }
        const getReply = await requireOk(computerUseGuestCommands.clipboardGet, {}, 15_000);
        if (getReply.resp["text"] !== marker) {
          throw new BuildFailure("health-clipboard-failed", "clipboard-get 读回与写入不一致");
        }
      } catch (cause: unknown) {
        stepError = cause;
      }
      try {
        const restore = await tcp.request(computerUseGuestCommands.clipboardSet, { text: previous }, 15_000);
        if (restore.resp["ok"] !== true || restore.resp["text"] !== previous) {
          throw new BuildFailure("health-clipboard-restore-failed", "restore-readback-mismatch");
        }
      } catch (cause: unknown) {
        if (stepError === null) {
          stepError = new BuildFailure("health-clipboard-restore-failed", `恢复原剪贴板失败：${errorMessageOf(cause)}`);
        }
      }
      if (stepError !== null) throw stepError;
    } catch (cause: unknown) {
      if (cause instanceof BuildFailure) throw cause;
      throw new BuildFailure("health-clipboard-failed", `剪贴板检查失败：${errorMessageOf(cause)}`);
    }
    checks.push("clipboard");
    log("健康检查剪贴板 set/get/恢复通过");

    // 6) 文件上传 / 下载 SHA-256 往返
    const tempRoot = hostTempRoot ?? os.tmpdir();
    let tempDir: string | null = null;
    try {
      tempDir = await mkdtemp(path.join(tempRoot, "orbita-wvm-transfer-"));
      const nonce = randomBytes(8).toString("hex");
      const content = Buffer.concat([
        Buffer.from("orbita windows-vm health file roundtrip\n", "utf8"),
        randomBytes(64 * 1024),
      ]);
      const hostUpload = path.join(tempDir, "upload.bin");
      const hostDownload = path.join(tempDir, `download-${nonce}.bin`);
      await writeFile(hostUpload, content);
      const expected = sha256Buffer(content);
      const guestUpload = `${WINDOWS_VM_GUEST_OUT_ROOT}\\upload\\orbita-health-${nonce}.bin`;
      await bridge.uploadFile(fixedCloneId, hostUpload, guestUpload);
      await bridge.downloadFile(fixedCloneId, guestUpload, hostDownload);
      const downloaded = await readFile(hostDownload);
      const actual = sha256Buffer(downloaded);
      if (downloaded.length !== content.length || actual !== expected) {
        throw new BuildFailure(
          "health-file-transfer-mismatch",
          `文件往返不一致：expected=${expected.slice(0, 19)}… actual=${actual.slice(0, 19)}… size=${downloaded.length}/${content.length}`,
        );
      }
    } catch (cause: unknown) {
      if (cause instanceof BuildFailure) throw cause;
      throw new BuildFailure("health-file-transfer-failed", `文件上传/下载检查失败：${errorMessageOf(cause)}`);
    } finally {
      if (tempDir !== null) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    checks.push("file-transfer");
    log("健康检查文件上传/下载 SHA-256 往返通过");
  } catch (cause: unknown) {
    failureCode = cause instanceof BuildFailure ? cause.code : cause instanceof AppsandboxClientError ? cause.code : "template-build-failed";
    failureMessage = errorMessageOf(cause);
    if (cause instanceof BuildFailure && cause.preserveManifest) preserveManifest = true;
  } finally {
    // 清理：先关 TCP / 隧道，再停 + 删临时克隆并复查 vms 列表
    if (tcp !== null) {
      try {
        tcp.close();
      } catch {
        // 已断开
      }
      tcp = null;
    }
    if (tunnel !== null) {
      const handle = tunnel;
      tunnel = null;
      try {
        await handle.close();
      } catch (cause: unknown) {
        const detail = `SSH 隧道清理失败：${redact(errorMessageOf(cause))}`;
        if (failureCode === null) {
          failureCode = "cleanup-failed";
          failureMessage = detail;
        } else {
          failureMessage = `${failureMessage}；${detail}`;
        }
      }
    }
    if (cloneId !== null) {
      const vmId = cloneId;
      const vmName = cloneName;
      let cleanupDetail: string | null = null;
      try {
        await client.stop(vmId).catch(() => undefined);
        await client.deleteVm(vmId).catch(() => undefined);
        const deleteTimeoutMs = positiveMs(deps.vmDeleteTimeoutMs, 60 * 1000);
        const deadline = now() + deleteTimeoutMs;
        let gone = false;
        for (;;) {
          const reply = await client.vms();
          const list = Array.isArray(reply.vms) ? reply.vms.filter(isRecord) : [];
          const stillThere = list.some(
            (vm) =>
              (typeof vm["id"] === "string" && vm["id"] === vmId) ||
              (vmName !== null && typeof vm["name"] === "string" && vm["name"] === vmName),
          );
          if (!stillThere) {
            gone = true;
            break;
          }
          if (now() >= deadline) break;
          await client.deleteVm(vmId).catch(() => undefined);
          await sleep(Math.min(pollMs, 500));
        }
        if (!gone) cleanupDetail = `临时克隆 ${vmId} 在 ${deleteTimeoutMs}ms 内未能从 AppSandbox vms 列表消失`;
        else log(`临时克隆已销毁并复查消失：${vmId}`);
      } catch (cause: unknown) {
        cleanupDetail = `临时克隆销毁失败：${redact(errorTextOf(cause))}`;
      }
      if (cleanupDetail !== null) {
        if (failureCode === null) {
          failureCode = "cleanup-failed";
          failureMessage = cleanupDetail;
        } else {
          failureMessage = `${failureMessage}；${cleanupDetail}`;
        }
      }
      cloneId = null;
    }
  }

  const templateIdResult = manifest.template.id === "unknown" ? null : manifest.template.id;
  if (failureCode !== null) {
    const clean = redact(failureMessage).slice(0, 500);
    const canWrite = !preserveManifest;
    let manifestWritten = false;
    if (canWrite) {
      setHealth("failed", clean);
      try {
        writeWindowsVmManifestAtomic(paths.manifest, manifest);
        manifestWritten = true;
      } catch (cause: unknown) {
        log(`写失败 manifest 失败：${redact(errorMessageOf(cause))}`);
      }
    }
    log(`构建失败（${failureCode}）：${clean}${preserveManifest ? "（保留原 manifest）" : manifestWritten ? "（manifest 已标 failed）" : ""}`);
    return {
      ok: false,
      code: failureCode,
      error: clean,
      manifestPath: paths.manifest,
      manifestWritten,
      health: "failed",
      checks,
      templateId: templateIdResult,
    };
  }

  setHealth("passed", checks.join(", "));
  try {
    writeWindowsVmManifestAtomic(paths.manifest, manifest);
  } catch (cause: unknown) {
    const clean = redact(`写 manifest 失败：${errorMessageOf(cause)}`).slice(0, 500);
    log(`构建失败（manifest-write-failed）：${clean}`);
    return {
      ok: false,
      code: "manifest-write-failed",
      error: clean,
      manifestPath: paths.manifest,
      manifestWritten: false,
      health: "failed",
      checks,
      templateId: templateIdResult,
    };
  }
  log(`模板构建成功：${manifest.template.id}，manifest 已写入 ${paths.manifest}`);
  return {
    ok: true,
    code: "ok",
    manifestPath: paths.manifest,
    manifestWritten: true,
    health: "passed",
    checks,
    templateId: templateIdResult,
  };
}
