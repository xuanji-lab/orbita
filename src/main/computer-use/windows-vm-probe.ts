/**
 * Windows 软件机（AppSandbox 外部服务）的只读探测。
 *
 * **全部只读**：不下载 / 不安装 AppSandbox、不调用 create/start/stop/delete/transfer、
 * 不写任何文件。按顺序收集全部阻塞项（原因码 + 可复核事实），文案由 renderer 拼。
 *
 * 检查顺序：
 *   1) 平台与 feature flag（`ORBITA_CU_WINDOWS_VM`，默认关）；
 *   2) manifest（schema / 模板 / bridge / health）与本地文件（OpenSSH、SSH key、bridge exe、AppSandbox exe）；
 *   3) AppSandbox API：version / capabilities / host 资源 / templates / vms / sshInfo；
 *   4) 资源边界（RAM / CPU / 磁盘 / 宿主内存预留）。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  COMPUTER_USE_WINDOWS_VM_ENV,
  WINDOWS_VM_CPU_CORES,
  WINDOWS_VM_DEFAULT_NAME,
  WINDOWS_VM_HDD_GB,
  WINDOWS_VM_INSTANCE_BYTES,
  WINDOWS_VM_MAX_INSTANCES,
  WINDOWS_VM_RAM_MB,
  windowsVmEnabled,
  windowsVmProbeSkeleton,
  type WindowsVmBlocker,
  type WindowsVmBlockerCode,
  type WindowsVmProbe,
} from "../../shared/computer-use.ts";
import {
  AppsandboxClient,
  AppsandboxClientError,
  type AppsandboxFetch,
  type AppsandboxTemplate,
} from "./appsandbox-client.ts";
import { hostReserveBytes, readHostMemory, type HostMemory } from "./sandbox-admission.ts";
import {
  readWindowsVmManifest,
  windowsVmPaths,
  type WindowsVmManifest,
  type WindowsVmPaths,
} from "./windows-vm-config.ts";

export interface WindowsVmProbeDeps {
  paths?: WindowsVmPaths;
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  /** feature flag 覆盖；缺省读 env 的 `ORBITA_CU_WINDOWS_VM` */
  enabled?: boolean;
  /** 注入客户端（单测可给假 fetch） */
  client?: AppsandboxClient;
  fetchImpl?: AppsandboxFetch;
  timeoutMs?: number;
  /** 宿主内存覆盖（单测不依赖真实机器） */
  hostMemory?: HostMemory;
  /** 本地桥版本覆盖；缺省读旁注文件 / 源码注释 */
  bridgeLocalVersion?: string | null;
  appDataDir?: string;
  programDataDir?: string;
  bridgeDir?: string;
  systemRoot?: string;
  programFiles?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function filePresent(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function sha256File(file: string): string | null {
  try {
    return `sha256:${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;
  } catch {
    return null;
  }
}

/** 本地桥版本：优先注入值；否则旁注文件；再否则从旁边源码（开发树）读版本常量 */
function readBridgeLocalVersion(deps: WindowsVmProbeDeps, paths: WindowsVmPaths): string | null {
  if (deps.bridgeLocalVersion !== undefined) return deps.bridgeLocalVersion;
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

function pushClientError(
  cause: unknown,
  pathLabel: string,
  push: (code: WindowsVmBlockerCode, facts: Record<string, string>) => void,
): void {
  if (cause instanceof AppsandboxClientError) {
    push(cause.code, cause.facts);
    return;
  }
  const detail = cause instanceof Error ? cause.message : String(cause);
  push("app-sandbox-error", { path: pathLabel, detail: detail.slice(0, 240) });
}

/** flag 关 / 未接线时的诊断回执：只有 feature-disabled 这一条阻塞 */
export function featureDisabledWindowsVmProbe(platform: string, reason?: string): WindowsVmProbe {
  const probe = windowsVmProbeSkeleton(platform);
  probe.blockers.push({
    code: "feature-disabled",
    facts: {
      env: COMPUTER_USE_WINDOWS_VM_ENV,
      ...(reason === undefined ? {} : { reason }),
    },
  });
  return probe;
}

export async function probeWindowsVm(deps: WindowsVmProbeDeps = {}): Promise<WindowsVmProbe> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const paths =
    deps.paths ??
    windowsVmPaths({
      env,
      ...(deps.appDataDir === undefined ? {} : { appDataDir: deps.appDataDir }),
      ...(deps.programDataDir === undefined ? {} : { programDataDir: deps.programDataDir }),
      ...(deps.bridgeDir === undefined ? {} : { bridgeDir: deps.bridgeDir }),
      ...(deps.systemRoot === undefined ? {} : { systemRoot: deps.systemRoot }),
      ...(deps.programFiles === undefined ? {} : { programFiles: deps.programFiles }),
    });
  const enabled = deps.enabled ?? windowsVmEnabled(env);

  const probe = windowsVmProbeSkeleton(platform);
  const push = (code: WindowsVmBlockerCode, facts: Record<string, string>): void => {
    probe.blockers.push({ code, facts } as WindowsVmBlocker);
  };
  probe.ssh.sshExePath = paths.sshExe;

  if (platform !== "win32") push("unsupported-platform", { platform });
  if (!enabled) push("feature-disabled", { env: COMPUTER_USE_WINDOWS_VM_ENV });

  // ── manifest ─────────────────────────────────────────────────────────
  const manifestRead = readWindowsVmManifest(paths.manifest);
  let manifest: WindowsVmManifest | null = null;
  if (!manifestRead.ok) {
    if (manifestRead.error === "missing") {
      push("template-missing", { manifestPath: paths.manifest, reason: "missing" });
    } else {
      probe.template.error = manifestRead.detail;
      push("template-unhealthy", {
        manifestPath: paths.manifest,
        reason: manifestRead.error,
        detail: manifestRead.detail,
      });
    }
  } else {
    manifest = manifestRead.manifest;
    probe.appsandbox.expectedVersion = manifest.appsandbox.version;
    probe.template.present = true;
    probe.template.id = manifest.template.id;
    probe.template.name = manifest.template.name;
    probe.template.guestOs = manifest.template.guestOs;

    if (manifest.health.status !== "passed") {
      const detail = manifest.health.detail ?? `health.status=${manifest.health.status}`;
      probe.template.error = detail;
      push("template-unhealthy", {
        manifestPath: paths.manifest,
        status: manifest.health.status,
        checkedAt: manifest.health.checkedAt,
        detail,
      });
    }
    if (manifest.template.guestOs !== "windows11") {
      push("template-not-windows11", {
        templateGuestOs: manifest.template.guestOs,
        templateId: manifest.template.id,
      });
    }
    if (
      manifest.template.ramMb < WINDOWS_VM_RAM_MB ||
      manifest.template.hddGb < WINDOWS_VM_HDD_GB ||
      manifest.template.cpuCores < 1
    ) {
      push("vm-invalid-config", {
        field: "template.resources",
        ramMb: String(manifest.template.ramMb),
        hddGb: String(manifest.template.hddGb),
        cpuCores: String(manifest.template.cpuCores),
        requiredRamMb: String(WINDOWS_VM_RAM_MB),
        requiredHddGb: String(WINDOWS_VM_HDD_GB),
      });
    }
    if (!manifest.template.testMode || !manifest.template.sshEnabled || !manifest.template.sshDeployKey) {
      push("vm-invalid-config", {
        field: "template.flags",
        testMode: String(manifest.template.testMode),
        sshEnabled: String(manifest.template.sshEnabled),
        sshDeployKey: String(manifest.template.sshDeployKey),
      });
    }
  }

  // ── 本地文件（只读）──────────────────────────────────────────────────
  if (!filePresent(paths.sshExe)) {
    push("openssh-missing", { sshExePath: paths.sshExe });
  }
  probe.ssh.keyPresent = filePresent(paths.sshKey);

  if (filePresent(paths.appsandboxExe)) {
    probe.appsandbox.exeSha256 = sha256File(paths.appsandboxExe);
    if (
      manifest !== null &&
      probe.appsandbox.exeSha256 !== null &&
      probe.appsandbox.exeSha256 !== manifest.appsandbox.exeSha256
    ) {
      push("appsandbox-version-mismatch", {
        field: "exeSha256",
        expected: manifest.appsandbox.exeSha256,
        actual: probe.appsandbox.exeSha256,
      });
    }
  } else {
    // 没找到 AppSandbox.exe 时不能跳过校验、更不能 ready=true：缺 exe 是硬阻塞。
    push("appsandbox-missing", { exePath: paths.appsandboxExe, reason: "exe-missing" });
  }

  if (!filePresent(paths.bridgeExe)) {
    push("bridge-missing", { bridgeExePath: paths.bridgeExe });
  } else {
    probe.bridge.localSha256 = sha256File(paths.bridgeExe);
    probe.bridge.localVersion = readBridgeLocalVersion(deps, paths);
    // 版本旁注读到时同时回填 installedVersion（reporter 不恒为 null）；读不到由下面的阻塞项明确说明。
    probe.bridge.installedVersion = probe.bridge.localVersion;
    if (probe.bridge.localSha256 === null) {
      push("bridge-missing", { bridgeExePath: paths.bridgeExe, reason: "unreadable" });
    }
    if (probe.bridge.localVersion === null) {
      push("bridge-version-mismatch", {
        expected: manifest === null ? "unknown" : manifest.bridge.version,
        actual: "unknown",
        reason: "local-version-missing",
        bridgeVersionFile: paths.bridgeVersionFile,
      });
    } else if (manifest !== null && probe.bridge.localVersion !== manifest.bridge.version) {
      push("bridge-version-mismatch", {
        expected: manifest.bridge.version,
        actual: probe.bridge.localVersion,
      });
    }
    if (manifest !== null && probe.bridge.localSha256 !== null && probe.bridge.localSha256 !== manifest.bridge.sha256) {
      push("bridge-hash-mismatch", {
        expected: manifest.bridge.sha256,
        actual: probe.bridge.localSha256,
      });
    }
  }

  // ── AppSandbox API（只读 GET）────────────────────────────────────────
  const hostJsonPresent = filePresent(paths.hostJson);
  probe.appsandbox.present = hostJsonPresent;
  const client =
    deps.client ??
    new AppsandboxClient({
      hostJsonPath: paths.hostJson,
      ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    });

  let apiUsable = false;
  if (!hostJsonPresent) {
    push("appsandbox-missing", { hostJsonPath: paths.hostJson });
  } else {
    try {
      const version = await client.version();
      probe.appsandbox.version = stringOrNull(version.version);
      probe.appsandbox.apiVersion = stringOrNull(version.apiVersion);
      if (probe.appsandbox.version === null || probe.appsandbox.apiVersion === null) {
        push("app-sandbox-error", { path: "/v1/version", errorName: "invalid-json" });
      } else {
        apiUsable = true;
        if (manifest !== null) {
          if (probe.appsandbox.version !== manifest.appsandbox.version) {
            push("appsandbox-version-mismatch", {
              field: "version",
              expected: manifest.appsandbox.version,
              actual: probe.appsandbox.version,
            });
          }
          if (probe.appsandbox.apiVersion !== manifest.appsandbox.apiVersion) {
            push("appsandbox-version-mismatch", {
              field: "apiVersion",
              expected: manifest.appsandbox.apiVersion,
              actual: probe.appsandbox.apiVersion,
            });
          }
        }
        const caps = isRecord(version.capabilities) ? version.capabilities : null;
        if (caps === null) {
          push("appsandbox-capability-missing", { missing: "capabilities" });
        } else {
          const required = ["templates", "screenshots", "input", "sshSessions", "fileTransfers"];
          const missingCaps = required.filter((key) => caps[key] !== true);
          if (missingCaps.length > 0) {
            push("appsandbox-capability-missing", { missing: missingCaps.join(",") });
          }
          const guestOs = caps["guestOs"];
          if (!Array.isArray(guestOs) || !guestOs.includes("windows11")) {
            push("appsandbox-capability-missing", { missing: "guestOs.windows11" });
          }
        }
      }
    } catch (cause: unknown) {
      pushClientError(cause, "/v1/version", push);
    }
  }

  if (apiUsable) {
    // host 资源边界
    try {
      const host = await client.host();
      const hostRamMb = numberOrNull(host.hostRamMb);
      const freeGb = numberOrNull(host.freeGb);
      const hostCores = numberOrNull(host.hostCores);
      if (hostRamMb === null && freeGb === null && hostCores === null) {
        push("app-sandbox-error", { path: "/v1/host", errorName: "invalid-json" });
      } else {
        if (hostCores !== null && hostCores < WINDOWS_VM_CPU_CORES) {
          push("insufficient-cpu", {
            hostCores: String(hostCores),
            requiredCores: String(WINDOWS_VM_CPU_CORES),
          });
        }
        if (hostRamMb !== null && hostRamMb < WINDOWS_VM_RAM_MB) {
          push("insufficient-memory", {
            hostRamMb: String(hostRamMb),
            requiredMb: String(WINDOWS_VM_RAM_MB),
          });
        }
        if (freeGb !== null && freeGb < WINDOWS_VM_HDD_GB) {
          push("insufficient-disk", {
            freeGb: String(freeGb),
            requiredGb: String(WINDOWS_VM_HDD_GB),
          });
        }
      }
      const memory = deps.hostMemory ?? readHostMemory();
      const reserveBytes = hostReserveBytes(memory.totalBytes);
      if (memory.availableBytes - reserveBytes < WINDOWS_VM_INSTANCE_BYTES) {
        push("insufficient-memory", {
          totalBytes: String(Math.max(0, Math.trunc(memory.totalBytes))),
          availableBytes: String(Math.max(0, Math.trunc(memory.availableBytes))),
          reserveBytes: String(reserveBytes),
          instanceBytes: String(WINDOWS_VM_INSTANCE_BYTES),
        });
      }
    } catch (cause: unknown) {
      pushClientError(cause, "/v1/host", push);
    }

    // 模板列表
    if (manifest !== null) {
      try {
        const reply = await client.templates();
        if (!Array.isArray(reply.templates)) {
          push("app-sandbox-error", { path: "/v1/templates", errorName: "invalid-json" });
        } else {
          const found = reply.templates.find((entry) => {
            if (!isRecord(entry)) return false;
            return entry["id"] === manifest.template.id || entry["name"] === manifest.template.name;
          });
          if (found === undefined || !isRecord(found)) {
            probe.template.ready = false;
            probe.template.error = "template not listed";
            push("template-missing", {
              templateId: manifest.template.id,
              templateName: manifest.template.name,
              manifestPath: paths.manifest,
            });
          } else {
            const entry = found as AppsandboxTemplate;
            const ready = entry["ready"] === true;
            const osType = stringOrNull(entry["osType"]);
            probe.template.present = true;
            probe.template.id = stringOrNull(entry["id"]) ?? manifest.template.id;
            probe.template.name = stringOrNull(entry["name"]) ?? manifest.template.name;
            probe.template.ready = ready;
            if (osType !== null) probe.template.guestOs = osType;
            if (!ready) {
              const state = String(entry["state"] ?? "unknown");
              probe.template.error = `template state=${state}`;
              push("template-unhealthy", {
                templateId: manifest.template.id,
                templateName: manifest.template.name,
                state,
                building: String(entry["building"] === true),
                progress: String(numberOrNull(entry["progress"]) ?? ""),
              });
            }
            if (osType !== "windows11") {
              push("template-not-windows11", {
                templateId: manifest.template.id,
                templateGuestOs: osType ?? "unknown",
              });
            }
          }
        }
      } catch (cause: unknown) {
        pushClientError(cause, "/v1/templates", push);
      }
    }

    // VM 列表 + 配置 + SSH
    try {
      const reply = await client.vms();
      if (!Array.isArray(reply.vms)) {
        push("app-sandbox-error", { path: "/v1/vms", errorName: "invalid-json" });
      } else {
        const vmRecords = reply.vms.filter(isRecord);
        const target = vmRecords.find((entry) => entry["name"] === WINDOWS_VM_DEFAULT_NAME) ?? null;
        if (vmRecords.length > WINDOWS_VM_MAX_INSTANCES || (target === null && vmRecords.length >= WINDOWS_VM_MAX_INSTANCES)) {
          push("instance-limit", {
            instances: String(vmRecords.length),
            maxInstances: String(WINDOWS_VM_MAX_INSTANCES),
            targetPresent: String(target !== null),
            names: vmRecords
              .map((entry) => String(entry["name"] ?? ""))
              .join(",")
              .slice(0, 200),
          });
        }
        if (target !== null) {
          const vmId = stringOrNull(target["id"]);
          const vmState = stringOrNull(target["state"]);
          const ramMb = numberOrNull(target["ramMb"]);
          const cpuCores = numberOrNull(target["cpuCores"]);
          const hddGb = numberOrNull(target["hddGb"]);
          const osType = stringOrNull(target["osType"]);
          probe.vm = {
            name: WINDOWS_VM_DEFAULT_NAME,
            id: vmId,
            state: vmState,
            running: target["running"] === true,
            ramMb,
            cpuCores,
            hddGb,
          };
          if (osType !== null && osType !== "windows11") {
            push("vm-invalid-config", { field: "vm.osType", actual: osType, expected: "windows11" });
          }
          if (ramMb !== null && ramMb < WINDOWS_VM_RAM_MB) {
            push("vm-invalid-config", {
              field: "vm.ramMb",
              actual: String(ramMb),
              expectedAtLeast: String(WINDOWS_VM_RAM_MB),
            });
          }
          if (hddGb !== null && hddGb < WINDOWS_VM_HDD_GB) {
            push("vm-invalid-config", {
              field: "vm.hddGb",
              actual: String(hddGb),
              expectedAtLeast: String(WINDOWS_VM_HDD_GB),
            });
          }
          if (cpuCores !== null && cpuCores < WINDOWS_VM_CPU_CORES) {
            push("vm-invalid-config", {
              field: "vm.cpuCores",
              actual: String(cpuCores),
              expectedAtLeast: String(WINDOWS_VM_CPU_CORES),
            });
          }
          if (vmId !== null) {
            try {
              const ssh = await client.sshInfo(vmId);
              const sshState = numberOrNull(ssh.sshState);
              const keyDeployed = ssh["keyDeployed"] === true;
              probe.ssh.sshState = sshState === null ? null : Math.trunc(sshState);
              if (sshState !== 4 || !keyDeployed || !probe.ssh.keyPresent) {
                push("ssh-not-ready", {
                  vmId,
                  sshState: String(sshState ?? "unknown"),
                  keyDeployed: String(keyDeployed),
                  keyPresent: String(probe.ssh.keyPresent),
                  sshKeyPath: paths.sshKey,
                });
              }
            } catch (cause: unknown) {
              pushClientError(cause, "/sshInfo", push);
            }
          }
        }
      }
    } catch (cause: unknown) {
      pushClientError(cause, "/v1/vms", push);
    }
  }

  probe.ready = probe.blockers.length === 0;
  return probe;
}
