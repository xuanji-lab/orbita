/**
 * microsandbox 模板 manifest 的读取与校验（**纯读**；写由 scripts/microsandbox/build-template.mjs 负责）。
 *
 * 模板纪律（计划 §6.2）：不可变目录、manifest 记录源镜像/包/bridge 版本/二进制哈希、
 * 构建后自动健康检查、失败模板不进入可用列表。运行时只信 manifest 里写下的健康结论，
 * 不现场重跑健康检查（那会拖慢每次启动）。
 */
import fs from "node:fs";
import { cuTexts } from "./ui-language.ts";

export interface MicrosandboxTemplateHealth {
  status: "passed" | "failed" | "unknown";
  checkedAt: string;
  /** 人话：失败原因或实测数字（非空时原样展示） */
  detail?: string;
}

/**
 * 模板里烤进去的 guest 载荷（构建时写入）。发布校验（`scripts/microsandbox/verify-components.mjs`）
 * 拿它与仓库 `guest/` 的现状比对：旧模板没有这一段，或摘要/桥版本对不上，都不可发布。
 */
export interface MicrosandboxTemplateGuest {
  /** `guest/bridge.py` 的 BRIDGE_VERSION（模板里真实的桥版本） */
  bridgeVersion: string;
  /** guest 文件名 → "sha256:<64hex>" */
  files: Record<string, string>;
}

/**
 * 模板 manifest。字段是**跨机器可复核的事实**：源镜像 digest、apt 包清单、bridge 版本、
 * 以及构建时那把 msb / libkrunfw 的 SHA-256（运行时比对，防止「换了二进制却用旧模板」）。
 */
export interface MicrosandboxTemplateManifest {
  schema: 1;
  template: string;
  /** msb snapshot 组名（`msb create --from-snapshot <snapshot>`） */
  snapshot: string;
  baseImage: string;
  baseDigest: string;
  packages: string[];
  bridgeVersion: string;
  /** guest 载荷清单（可缺：旧模板没有这一段，运行时仍然可用，由发布校验拦） */
  guest?: MicrosandboxTemplateGuest;
  msbVersion: string;
  msbSha256: string;
  libkrunfwSha256: string;
  createdAt: string;
  health: MicrosandboxTemplateHealth;
}

export type TemplateReadResult =
  | { ok: true; manifest: MicrosandboxTemplateManifest; raw: string }
  | { ok: false; error: "missing" | "unreadable" | "corrupt"; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : null;
}

/** 读 + 校验必填字段；**不把未知字段当错误**（向前兼容构建脚本加字段）。 */
export function readTemplateManifest(file: string): TemplateReadResult {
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
  } catch (cause: unknown) {
    return { ok: false, error: "corrupt", detail: cause instanceof Error ? cause.message : String(cause) };
  }
  if (!isRecord(parsed)) return { ok: false, error: "corrupt", detail: cuTexts().msbManifestNotObject };
  const schema = parsed["schema"];
  const template = stringField(parsed, "template");
  const snapshot = stringField(parsed, "snapshot");
  const baseImage = stringField(parsed, "baseImage");
  const baseDigest = stringField(parsed, "baseDigest");
  const bridgeVersion = stringField(parsed, "bridgeVersion");
  const msbVersion = stringField(parsed, "msbVersion");
  const msbSha256 = stringField(parsed, "msbSha256");
  const libkrunfwSha256 = stringField(parsed, "libkrunfwSha256");
  const createdAt = stringField(parsed, "createdAt");
  const packages = parsed["packages"];
  const health = parsed["health"];
  const checks: Array<[string, boolean]> = [
    ["schema", schema === 1],
    ["template", template !== null],
    ["snapshot", snapshot !== null],
    ["baseImage", baseImage !== null],
    ["baseDigest", baseDigest !== null],
    ["bridgeVersion", bridgeVersion !== null],
    ["msbVersion", msbVersion !== null],
    ["msbSha256", msbSha256 !== null],
    ["libkrunfwSha256", libkrunfwSha256 !== null],
    ["createdAt", createdAt !== null],
    ["packages", Array.isArray(packages) && packages.every((item) => typeof item === "string")],
    ["health", isRecord(health)],
  ];
  const missing = checks.filter(([, ok]) => !ok).map(([name]) => name);
  if (missing.length > 0) {
    return { ok: false, error: "corrupt", detail: cuTexts().msbManifestMissingFields(missing.join(", ")) };
  }
  const healthRecord = health as Record<string, unknown>;
  const status = healthRecord["status"];
  const checkedAt = stringField(healthRecord, "checkedAt");
  const detail = healthRecord["detail"];
  if (status !== "passed" && status !== "failed" && status !== "unknown") {
    return { ok: false, error: "corrupt", detail: cuTexts().msbManifestBadHealthStatus };
  }
  if (checkedAt === null) {
    return { ok: false, error: "corrupt", detail: cuTexts().msbManifestMissingCheckedAt };
  }
  // guest 段可选（旧模板没写）；写了就必须合法，否则摘要比对会被一个半成品字段糊过去。
  const guestRaw = parsed["guest"];
  let guest: MicrosandboxTemplateGuest | undefined;
  if (guestRaw !== undefined) {
    const guestVersion = isRecord(guestRaw) ? stringField(guestRaw, "bridgeVersion") : null;
    const guestFiles = isRecord(guestRaw) ? guestRaw["files"] : undefined;
    const usable =
      guestVersion !== null &&
      isRecord(guestFiles) &&
      Object.keys(guestFiles).length > 0 &&
      Object.entries(guestFiles).every(
        ([name, digest]) => name !== "" && typeof digest === "string" && /^sha256:[0-9a-f]{64}$/.test(digest),
      );
    if (!usable) {
      return { ok: false, error: "corrupt", detail: cuTexts().msbManifestMissingFields("guest") };
    }
    guest = { bridgeVersion: guestVersion as string, files: guestFiles as Record<string, string> };
  }
  return {
    ok: true,
    raw,
    manifest: {
      schema: 1,
      template: template as string,
      snapshot: snapshot as string,
      baseImage: baseImage as string,
      baseDigest: baseDigest as string,
      packages: packages as string[],
      bridgeVersion: bridgeVersion as string,
      ...(guest === undefined ? {} : { guest }),
      msbVersion: msbVersion as string,
      msbSha256: msbSha256 as string,
      libkrunfwSha256: libkrunfwSha256 as string,
      createdAt: createdAt as string,
      health: {
        status,
        checkedAt,
        ...(typeof detail === "string" && detail !== "" ? { detail } : {}),
      },
    },
  };
}
