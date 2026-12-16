/**
 * microsandbox 的能力探测（PR1-2）。**全部只读**：不下载二进制、不提权、不构建模板、
 * 不启动实例。失败只回原因码 + 事实，文案由 renderer 拼（主进程不回句子）。
 */
import type {
  MicrosandboxBlocker,
  MicrosandboxProbe,
} from "../../shared/computer-use.ts";
import {
  filePresent,
  parseMsbVersion,
  probeWhp,
  sha256File,
  snapshotListed,
  type MicrosandboxPaths,
  type MsbRunner,
} from "./microsandbox-msb.ts";
import { readTemplateManifest } from "./microsandbox-template.ts";

export interface MicrosandboxProbeDeps {
  paths: MicrosandboxPaths;
  runner: MsbRunner;
  /** 平台探测可注入（单测不需要真的跑 PowerShell） */
  platform?: NodeJS.Platform;
  whp?: () => Promise<"enabled" | "disabled" | "unknown">;
}

/**
 * 探测顺序与阻塞项：平台 → msb 存在且可执行 → 版本 → 哈希 → WHP → 模板 manifest →
 * 快照组存在 → 模板健康 → 模板记的二进制与当前二进制一致。
 *
 * 版本/哈希先于 WHP：没有任何 msb 的机器上，先说「放二进制」比说「WHP 没开」更有用。
 * 所有阻塞项都收集（不是遇到第一个就返回），设置页可以一次把该补的都列出来。
 */
export async function probeMicrosandbox(deps: MicrosandboxProbeDeps): Promise<MicrosandboxProbe> {
  const platform = deps.platform ?? process.platform;
  const blockers: MicrosandboxBlocker[] = [];
  const msbPresent = filePresent(deps.paths.msb);
  /**
   * WHP 与 msb 那几条**并行**问：它们互不依赖，串行只是把两段等待加起来（msb 缺失时
   * PowerShell 回退最多 25s，用户会看着「正在检查…」发呆）。msb 不在时连问都不问——
   * 没有 msb 也读不出 WHP 的权威结论，直接报 unknown 比等 25s 诚实。
   */
  const whpProbe =
    platform !== "win32"
      ? Promise.resolve("unknown" as const)
      : (deps.whp ?? (() => probeWhp({ runner: deps.runner, powershell: msbPresent })))();
  let version: string | null = null;
  let sha256: string | null = null;

  if (platform !== "win32") {
    blockers.push({ code: "unsupported-platform", facts: { platform } });
  }

  if (!msbPresent) {
    blockers.push({
      code: "msb-missing",
      facts: { expectedPath: deps.paths.msb, libkrunfwPath: deps.paths.libkrunfw },
    });
  } else {
    sha256 = await sha256File(deps.paths.msb);
    const reply = await deps.runner.run(["--version"], { timeoutMs: 10_000 });
    version = reply.ok ? parseMsbVersion(`${reply.stdout}\n${reply.stderr}`) : null;
    if (!filePresent(deps.paths.libkrunfw)) {
      blockers.push({ code: "libkrunfw-missing", facts: { expectedPath: deps.paths.libkrunfw } });
    }
    if (version === null) {
      blockers.push({
        code: "msb-missing",
        facts: {
          expectedPath: deps.paths.msb,
          reason: reply.timedOut ? "version-timeout" : "version-failed",
          detail: (reply.stderr || reply.stdout).trim().slice(0, 300),
        },
      });
    }
    if (sha256 === null) {
      blockers.push({ code: "msb-hash-mismatch", facts: { expected: "sha256", actual: "unreadable" } });
    }
  }

  const whp = await whpProbe;
  if (platform === "win32" && whp === "disabled") blockers.push({ code: "whp-unavailable", facts: {} });
  if (platform === "win32" && whp === "unknown") blockers.push({ code: "whp-unknown", facts: {} });

  const templateRead = readTemplateManifest(deps.paths.templateManifest);
  let templatePresent = false;
  let templateHealthy = false;
  let snapshot: string | null = null;
  let bridgeVersion: string | null = null;
  let templateError: string | null = null;
  let expectedVersion: string | null = null;
  let expectedSha256: string | null = null;

  if (!templateRead.ok) {
    templateError = `${templateRead.error}: ${templateRead.detail}`;
    blockers.push({
      code: templateRead.error === "missing" ? "template-missing" : "template-corrupt",
      facts: { manifestPath: deps.paths.templateManifest, detail: templateRead.detail },
    });
  } else {
    templatePresent = true;
    const manifest = templateRead.manifest;
    snapshot = manifest.snapshot;
    bridgeVersion = manifest.bridgeVersion;
    expectedVersion = manifest.msbVersion;
    expectedSha256 = manifest.msbSha256;
    templateHealthy = manifest.health.status === "passed";
    if (!templateHealthy) {
      templateError = manifest.health.detail ?? `health.status=${manifest.health.status}`;
      blockers.push({
        code: "template-unhealthy",
        facts: {
          manifestPath: deps.paths.templateManifest,
          status: manifest.health.status,
          checkedAt: manifest.health.checkedAt,
          detail: templateError,
        },
      });
    }
    if (version !== null && manifest.msbVersion !== version) {
      blockers.push({
        code: "msb-version-mismatch",
        facts: { expected: manifest.msbVersion, actual: version },
      });
    }
    if (sha256 !== null && manifest.msbSha256 !== sha256) {
      blockers.push({
        code: "msb-hash-mismatch",
        facts: { expected: manifest.msbSha256, actual: sha256 },
      });
    }
    if (msbPresent && version !== null) {
      const listed = await deps.runner.run(["snapshot", "list", "--format", "json"], { timeoutMs: 20_000 });
      if (!listed.ok || !snapshotListed(`${listed.stdout}\n${listed.stderr}`, manifest.snapshot)) {
        blockers.push({
          code: "template-missing",
          facts: {
            manifestPath: deps.paths.templateManifest,
            snapshot: manifest.snapshot,
            detail: listed.ok ? "snapshot group not listed" : `${listed.stderr || listed.stdout}`.trim().slice(0, 300),
          },
        });
      }
    }
  }

  return {
    ready: blockers.length === 0,
    platform,
    whp,
    msb: {
      present: msbPresent,
      path: deps.paths.msb,
      version,
      sha256,
      expectedVersion,
      expectedSha256,
    },
    template: {
      present: templatePresent,
      healthy: templateHealthy,
      manifestPath: deps.paths.templateManifest,
      snapshot,
      bridgeVersion,
      error: templateError,
    },
    blockers,
  };
}
