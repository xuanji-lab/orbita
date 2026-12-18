/**
 * Windows 软件机（PR5）的路径解析与 manifest 读取。
 *
 * **纯读**：manifest 的写入与原子替换由模板构建脚本负责（tmp + rename），主进程只读；
 * 运行时只信 manifest 里写下的健康结论，不现场重跑健康检查。
 *
 * 路径默认值：
 *   home      %APPDATA%\orbita\windows-vm
 *   manifest  <home>\manifest.json
 *   host.json %ProgramData%\AppSandbox\host.json
 * 测试隔离用环境变量 `ORBITA_WINDOWS_VM_HOME` / `ORBITA_WINDOWS_VM_HOST_JSON`，
 * 也允许调用方直接注入各目录（单测用临时目录，不碰产品数据）。
 */
import fs from "node:fs";
import path from "node:path";

export interface WindowsVmPaths {
  /** 应用数据目录下的 windows-vm 根（manifest 落点） */
  home: string;
  /** 模板 manifest 文件 */
  manifest: string;
  /** AppSandbox headless 的 host.json */
  hostJson: string;
  /** 宿主 OpenSSH ssh.exe（System32\OpenSSH） */
  sshExe: string;
  /** AppSandbox 生成的 SSH 私钥 */
  sshKey: string;
  /** AppSandbox 的 SSH known_hosts（隧道 UserKnownHostsFile 同源） */
  sshKnownHosts: string;
  /** 本地 guest-bridge exe（复用现有 guest-bridge 产物） */
  bridgeExe: string;
  /** 本地桥版本旁注文件（可选；没有就 localVersion=null） */
  bridgeVersionFile: string;
  /** AppSandbox 主程序（存在时算 exeSha256 记账；找不到给 null） */
  appsandboxExe: string;
}

export interface WindowsVmPathOverrides {
  env?: Readonly<Record<string, string | undefined>>;
  appDataDir?: string;
  programDataDir?: string;
  bridgeDir?: string;
  systemRoot?: string;
  programFiles?: string;
  sshExe?: string;
  appsandboxExe?: string;
}

function nonEmpty(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function envDir(env: Readonly<Record<string, string | undefined>>, names: readonly string[]): string | null {
  for (const name of names) {
    const value = nonEmpty(env[name]);
    if (value !== null) return value;
  }
  return null;
}

/** 解析 Windows 软件机相关路径（不创建目录、不读文件） */
export function windowsVmPaths(overrides: WindowsVmPathOverrides = {}): WindowsVmPaths {
  const env = overrides.env ?? process.env;
  const appData =
    overrides.appDataDir ??
    envDir(env, ["APPDATA"]) ??
    path.join(envDir(env, ["USERPROFILE"]) ?? "", "AppData", "Roaming");
  const programData =
    overrides.programDataDir ?? envDir(env, ["ProgramData", "PROGRAMDATA"]) ?? "C:\\ProgramData";
  const systemRoot = overrides.systemRoot ?? envDir(env, ["SystemRoot", "SYSTEMROOT"]) ?? "C:\\Windows";
  const programFiles =
    overrides.programFiles ?? envDir(env, ["ProgramFiles", "PROGRAMFILES"]) ?? "C:\\Program Files";

  const isolatedHome = nonEmpty(env["ORBITA_WINDOWS_VM_HOME"]);
  const home = isolatedHome ?? path.join(appData, "orbita", "windows-vm");
  const manifest = path.join(home, "manifest.json");

  const isolatedHostJson = nonEmpty(env["ORBITA_WINDOWS_VM_HOST_JSON"]);
  const hostJson = isolatedHostJson ?? path.join(programData, "AppSandbox", "host.json");

  const sshExe =
    overrides.sshExe ?? path.join(systemRoot, "System32", "OpenSSH", "ssh.exe");
  const sshKey = path.join(programData, "AppSandbox", "ssh", "id_appsandbox");
  const sshKnownHosts = path.join(programData, "AppSandbox", "ssh", "known_hosts");
  const bridgeDir = overrides.bridgeDir ?? path.join(process.cwd(), "guest-bridge", "bin");
  const bridgeExe = path.join(bridgeDir, "orbita-guest-bridge.exe");
  const bridgeVersionFile = path.join(bridgeDir, "orbita-guest-bridge.version");
  const appsandboxExe =
    overrides.appsandboxExe ?? path.join(programFiles, "AppSandbox", "AppSandbox.exe");

  return {
    home,
    manifest,
    hostJson,
    sshExe,
    sshKey,
    sshKnownHosts,
    bridgeExe,
    bridgeVersionFile,
    appsandboxExe,
  };
}

export interface WindowsVmManifestHealth {
  status: "passed" | "failed" | "unknown";
  checkedAt: string;
  /** 人话：失败原因或实测数字（非空时原样展示） */
  detail?: string;
}

export interface WindowsVmManifestTemplate {
  id: string;
  name: string;
  guestOs: string;
  edition?: string;
  build?: string;
  ramMb: number;
  cpuCores: number;
  hddGb: number;
  testMode: boolean;
  sshEnabled: boolean;
  sshDeployKey: boolean;
  /** 模板构建脚本记录的用户名（只记用户名，不记密码） */
  adminUser?: string;
}

export interface WindowsVmManifestAppsandbox {
  version: string;
  apiVersion: string;
  exeSha256: string;
}

export interface WindowsVmManifestBridge {
  version: string;
  sha256: string;
}

export interface WindowsVmManifestIso {
  sha256: string;
  file: string;
}

/** 模板 manifest（schema:1）。字段是跨机器可复核的事实，未知字段忽略。 */
export interface WindowsVmManifest {
  schema: 1;
  name: string;
  appsandbox: WindowsVmManifestAppsandbox;
  template: WindowsVmManifestTemplate;
  iso?: WindowsVmManifestIso;
  bridge: WindowsVmManifestBridge;
  health: WindowsVmManifestHealth;
}

export type WindowsVmManifestReadResult =
  | { ok: true; manifest: WindowsVmManifest; raw: string }
  | { ok: false; error: "missing" | "unreadable" | "corrupt"; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function optionalStringField(record: Record<string, unknown>, key: string): { ok: boolean; value?: string } {
  const value = record[key];
  if (value === undefined) return { ok: true };
  if (typeof value !== "string" || value.trim() === "") return { ok: false };
  return { ok: true, value };
}

function numberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function booleanField(record: Record<string, unknown>, key: string): boolean | null {
  const value = record[key];
  return typeof value === "boolean" ? value : null;
}

/** 哈希统一带计划里的 `sha256:` 前缀且是完整 sha256（probe 与 manifest 才能直接比较） */
const SHA256_FIELD = /^sha256:[0-9a-f]{64}$/;
/** bridge 版本号会拼进 guest 路径与 Startup 脚本名：只允许安全字符，禁止 .. */
const BRIDGE_VERSION_FIELD = /^(?!.*\.\.)[0-9A-Za-z._-]{1,40}$/;

/** 读 + 校验 manifest 必填字段；**不把未知字段当错误**（向前兼容构建脚本加字段）。 */
export function readWindowsVmManifest(file: string): WindowsVmManifestReadResult {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (cause: unknown) {
    const code = (cause as { code?: string } | null)?.code;
    return {
      ok: false,
      error: code === "ENOENT" ? "missing" : "unreadable",
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "corrupt", detail: "invalid JSON" };
  }
  if (!isRecord(parsed)) return { ok: false, error: "corrupt", detail: "manifest is not a JSON object" };

  const missing: string[] = [];
  const check = (name: string, ok: boolean): void => {
    if (!ok) missing.push(name);
  };

  const schema = parsed["schema"];
  check("schema", schema === 1);
  const name = stringField(parsed, "name");
  check("name", name !== null);

  const appsandboxRaw = parsed["appsandbox"];
  const appsandbox = isRecord(appsandboxRaw) ? appsandboxRaw : null;
  check("appsandbox", appsandbox !== null);
  const asVersion = appsandbox === null ? null : stringField(appsandbox, "version");
  const asApiVersion = appsandbox === null ? null : stringField(appsandbox, "apiVersion");
  const asExeSha256 = appsandbox === null ? null : stringField(appsandbox, "exeSha256");
  check("appsandbox.version", asVersion !== null);
  check("appsandbox.apiVersion", asApiVersion !== null);
  check("appsandbox.exeSha256", asExeSha256 !== null && SHA256_FIELD.test(asExeSha256));

  const templateRaw = parsed["template"];
  const template = isRecord(templateRaw) ? templateRaw : null;
  check("template", template !== null);
  const tplId = template === null ? null : stringField(template, "id");
  const tplName = template === null ? null : stringField(template, "name");
  const tplGuestOs = template === null ? null : stringField(template, "guestOs");
  const tplRamMb = template === null ? null : numberField(template, "ramMb");
  const tplCpuCores = template === null ? null : numberField(template, "cpuCores");
  const tplHddGb = template === null ? null : numberField(template, "hddGb");
  const tplTestMode = template === null ? null : booleanField(template, "testMode");
  const tplSshEnabled = template === null ? null : booleanField(template, "sshEnabled");
  const tplSshDeployKey = template === null ? null : booleanField(template, "sshDeployKey");
  check("template.id", tplId !== null);
  check("template.name", tplName !== null);
  check("template.guestOs", tplGuestOs !== null);
  check("template.ramMb", tplRamMb !== null);
  check("template.cpuCores", tplCpuCores !== null);
  check("template.hddGb", tplHddGb !== null);
  check("template.testMode", tplTestMode !== null);
  check("template.sshEnabled", tplSshEnabled !== null);
  check("template.sshDeployKey", tplSshDeployKey !== null);
  const tplEdition = template === null ? { ok: true } : optionalStringField(template, "edition");
  const tplBuild = template === null ? { ok: true } : optionalStringField(template, "build");
  const tplAdminUser = template === null ? { ok: true } : optionalStringField(template, "adminUser");
  check("template.edition", tplEdition.ok);
  check("template.build", tplBuild.ok);
  check("template.adminUser", tplAdminUser.ok);

  let iso: WindowsVmManifestIso | undefined;
  const isoRaw = parsed["iso"];
  let isoOk = true;
  if (isoRaw !== undefined) {
    if (!isRecord(isoRaw)) {
      isoOk = false;
    } else {
      const isoSha = stringField(isoRaw, "sha256");
      const isoFile = stringField(isoRaw, "file");
      if (isoSha === null || isoFile === null || !SHA256_FIELD.test(isoSha)) isoOk = false;
      else iso = { sha256: isoSha, file: isoFile };
    }
  }
  check("iso", isoOk);

  const bridgeRaw = parsed["bridge"];
  const bridge = isRecord(bridgeRaw) ? bridgeRaw : null;
  check("bridge", bridge !== null);
  const bridgeVersion = bridge === null ? null : stringField(bridge, "version");
  const bridgeSha = bridge === null ? null : stringField(bridge, "sha256");
  check("bridge.version", bridgeVersion !== null && BRIDGE_VERSION_FIELD.test(bridgeVersion));
  check("bridge.sha256", bridgeSha !== null && SHA256_FIELD.test(bridgeSha));

  const healthRaw = parsed["health"];
  const health = isRecord(healthRaw) ? healthRaw : null;
  check("health", health !== null);
  const healthStatus = health === null ? null : health["status"];
  const healthStatusOk = healthStatus === "passed" || healthStatus === "failed" || healthStatus === "unknown";
  check("health.status", healthStatusOk);
  const healthCheckedAt = health === null ? null : stringField(health, "checkedAt");
  check("health.checkedAt", healthCheckedAt !== null && !Number.isNaN(Date.parse(healthCheckedAt)));
  const healthDetailRaw = health === null ? undefined : health["detail"];
  const healthDetailOk =
    healthDetailRaw === undefined || (typeof healthDetailRaw === "string" && healthDetailRaw.trim() !== "");
  check("health.detail", healthDetailOk);

  if (missing.length > 0) {
    return { ok: false, error: "corrupt", detail: `missing fields: ${missing.join(", ")}` };
  }

  return {
    ok: true,
    raw,
    manifest: {
      schema: 1,
      name: name as string,
      appsandbox: {
        version: asVersion as string,
        apiVersion: asApiVersion as string,
        exeSha256: asExeSha256 as string,
      },
      template: {
        id: tplId as string,
        name: tplName as string,
        guestOs: tplGuestOs as string,
        ...(tplEdition.value === undefined ? {} : { edition: tplEdition.value }),
        ...(tplBuild.value === undefined ? {} : { build: tplBuild.value }),
        ...(tplAdminUser.value === undefined ? {} : { adminUser: tplAdminUser.value }),
        ramMb: tplRamMb as number,
        cpuCores: tplCpuCores as number,
        hddGb: tplHddGb as number,
        testMode: tplTestMode as boolean,
        sshEnabled: tplSshEnabled as boolean,
        sshDeployKey: tplSshDeployKey as boolean,
      },
      ...(iso === undefined ? {} : { iso }),
      bridge: { version: bridgeVersion as string, sha256: bridgeSha as string },
      health: {
        status: healthStatus as WindowsVmManifestHealth["status"],
        checkedAt: healthCheckedAt as string,
        ...(typeof healthDetailRaw === "string" ? { detail: healthDetailRaw } : {}),
      },
    },
  };
}

/**
 * 本地 guest bridge 版本：优先旁注文件；没有时从旁边源码（开发树）读版本常量。
 * probe 与模板构建脚本共用这一份读法。
 */
export function readLocalBridgeVersion(
  paths: Pick<WindowsVmPaths, "bridgeVersionFile" | "bridgeExe">,
): string | null {
  try {
    const text = fs.readFileSync(paths.bridgeVersionFile, "utf8").trim();
    if (text !== "") return text;
  } catch {
    // 没有旁注文件，继续看源码（仅开发树）
  }
  try {
    const programCs = path.resolve(path.dirname(paths.bridgeExe), "..", "Program.cs");
    const source = fs.readFileSync(programCs, "utf8");
    const match = /private\s+const\s+string\s+Version\s*=\s*"([^"]+)"/.exec(source);
    if (match !== null && match[1] !== undefined && match[1] !== "") return match[1];
  } catch {
    // 打包版没有源码
  }
  return null;
}
