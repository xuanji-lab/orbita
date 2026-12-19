/**
 * guest 桥完整性校验（P0-5）：SHA-256、最低版本、可选 Authenticode 签名。
 *
 * 为什么启动前必须校验：桥是**唯一往沙箱里送输入、把沙箱画面带回宿主**的组件。
 * 它被换成一个旧版（缺命令 → 模型对着沉默的命令超时）或被替换（别人的 exe 拿到了
 * 宿主映射目录与 TCP 通道）时，光看「exe 在不在」是看不出来的。所以三件事一起判：
 *
 *   1. **版本**：低于 COMPUTER_USE_MIN_BRIDGE_VERSION 的桥拒绝启动（缺命令、回执形状不一致）；
 *   2. **哈希**：与 `bridge-pin.json` 里钉住的 SHA-256 比对（开发构建 = 同目录 sidecar，
 *      打包 = resources/guest-bridge 里的同一份）；不一致 = 被替换，拒绝；
 *   3. **签名**（可选）：没有钉住哈希的生产包可以退一步验 Authenticode；验证器由调用方注入
 *      （PowerShell / WinVerifyTrust 都不在这一层硬编码），没注入就按「没有可信根」拒绝。
 *
 * 开发构建的例外必须**显式**：没有 pin 文件时标记 `devUnverified: true` 而不是假装校验通过；
 * 设置页与诊断包都把它写出来。生产（app.isPackaged）没有 pin 就是拒绝——不静默放行。
 *
 * 纯 node 模块：不 import electron，单测在临时目录里跑。
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  COMPUTER_USE_MIN_BRIDGE_VERSION,
  bridgeVersionAtLeast,
  type ComputerUseBridgeVerdict,
} from "../../shared/computer-use-ops.ts";

export const GUEST_BRIDGE_EXE_NAME = "orbita-guest-bridge.exe";
export const GUEST_BRIDGE_PIN_FILE = "bridge-pin.json";

/** pin 文件形状（由 guest-bridge/build.mjs 生成；build 之后必须更新它） */
export interface BridgePin {
  version: string;
  sha256: string;
}

export async function sha256File(file: string): Promise<string> {
  const bytes = await readFile(file);
  return createHash("sha256").update(bytes).digest("hex");
}

/** 读 pin；坏 JSON / 缺字段一律当作没有 pin（不猜一个哈希） */
export async function readBridgePin(bridgeDir: string): Promise<BridgePin | null> {
  try {
    const raw = await readFile(join(bridgeDir, GUEST_BRIDGE_PIN_FILE), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as { version?: unknown; sha256?: unknown };
    if (typeof record.version !== "string" || record.version.trim() === "") return null;
    if (typeof record.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(record.sha256.trim())) return null;
    return { version: record.version.trim(), sha256: record.sha256.trim().toLowerCase() };
  } catch {
    return null;
  }
}

export interface VerifyBridgeOptions {
  bridgeDir: string;
  /** 打包版：没有 pin 文件 = 拒绝（生产不许静默放行未校验的桥） */
  packaged: boolean;
  /** 最低版本；缺省读 shared 的常量 */
  minimumVersion?: string;
  /** 可选 Authenticode 验证器：只在没有 pin 的打包版上问它 */
  signatureValid?: () => Promise<boolean>;
  /** 测试注入（默认 true） */
  fileExists?: (path: string) => Promise<boolean> | boolean;
}

/**
 * 校验一个桥目录里的 exe。
 *
 * 判定顺序（也是报告顺序）：文件在不在 → pin → 哈希 → 版本 → 签名。
 * 早期失败不继续往下问：一个不存在的 exe 没有哈希可言。
 */
export async function verifyBridge(options: VerifyBridgeOptions): Promise<ComputerUseBridgeVerdict> {
  const exe = join(options.bridgeDir, GUEST_BRIDGE_EXE_NAME);
  const minimum = options.minimumVersion ?? COMPUTER_USE_MIN_BRIDGE_VERSION;
  const exists = options.fileExists ?? existsSync;
  if (!(await exists(exe))) {
    return { ok: false, reason: "missing", detail: exe };
  }
  let sha256: string;
  try {
    sha256 = await sha256File(exe);
  } catch {
    return { ok: false, reason: "read-failed", detail: exe };
  }
  const pin = await readBridgePin(options.bridgeDir);
  if (pin === null) {
    if (options.packaged) {
      // 生产没有 pin：允许退到签名（调用方注入）。没注入验证器 = 没有可信根 → 拒绝。
      if (options.signatureValid !== undefined) {
        const valid = await options.signatureValid().catch(() => false);
        if (!valid) return { ok: false, reason: "signature-invalid", detail: exe };
        return { ok: true, sha256, version: null, devUnverified: false };
      }
      return { ok: false, reason: "unpinned", detail: exe };
    }
    // 开发构建：显式未校验，不假装通过
    return { ok: true, sha256, version: null, devUnverified: true };
  }
  if (pin.sha256 !== sha256) {
    return { ok: false, reason: "pinned-mismatch", detail: `${pin.sha256} != ${sha256}` };
  }
  if (!bridgeVersionAtLeast(pin.version, minimum)) {
    return { ok: false, reason: "version-too-old", detail: `${pin.version} < ${minimum}` };
  }
  return { ok: true, sha256, version: pin.version, devUnverified: false };
}

/**
 * 运行时兜底：桥自己通告的版本低于最低要求时拒绝把它当 running。
 * pin 说的是「文件是什么」，这一条说的是「跑起来的那个确实自报了什么」——
 * 两者都过才算完整（桥被换成一个同哈希但改了自报版本的场景不存在，但版本检查便宜）。
 */
export function announcedVersionAcceptable(version: string, minimum: string = COMPUTER_USE_MIN_BRIDGE_VERSION): boolean {
  if (version.trim() === "") return false;
  // 非 semver（单测的 "test"、将来别的自报形状）不是「旧」的证据：pin 的版本才是启动前判据，
  // 这一条只拦**明确报了低版本**的桥。按 semver 报低了就拒。
  if (!/^\d+\.\d+/.test(version.trim())) return true;
  return bridgeVersionAtLeast(version, minimum);
}
