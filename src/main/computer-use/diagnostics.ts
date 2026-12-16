/**
 * 一键诊断包（P0-4）：把「用户报障时需要看的东西」打成一个 zip。
 *
 * 为什么要有它：电脑使用的故障现场横跨宿主（WSB / 虚拟化 / 桥文件）与 guest（bridge.log /
 * 命令回执），让用户手抄一遍不现实；而把这些原样放进一个文件又很容易把 token 带出去。
 *
 * **白名单打包**，不是黑名单过滤：
 *   · summary.json        —— 平台 / 版本 / 后端 / 沙箱状态 / 预检结果 / 设置里的电脑使用开关；
 *   · bridge/integrity.json —— 桥的版本、SHA-256、校验结论（不含 exe 字节）；
 *   · bridge/bridge-pin.json —— 钉住的哈希与最低版本（公开信息）；
 *   · logs/bridge.log     —— 最后 200 KB，逐行脱敏（token / 密码 / Authorization / 路径里的用户名之外）；
 *   · audit/summary.json  —— trace 数、步数、失败数、动作计数（只有计数，没有原文）；
 *   · files/sandbox-files.json —— 沙箱产物计数。
 *
 * 绝不包含：secrets.json、providers.json、会话转录、截图、环境变量、任何原始输入。
 * 每一行日志都过 sanitizeLine：即使桥把 token 写进了日志，也不会进包。
 */
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import JSZip from "jszip";
import type { ComputerUseDiagnosticsResult } from "../../shared/computer-use-ops.ts";
import type { ComputerUseBridgeVerdict } from "../../shared/computer-use-ops.ts";
import { writeBytesAtomic } from "../atomic-write.ts";
import { countSandboxFiles, type SandboxFilesDeps } from "./sandbox-files.ts";
import { auditSummary, type TraceReplayDeps } from "./trace-replay.ts";
import { GUEST_BRIDGE_PIN_FILE } from "./bridge-integrity.ts";

export interface DiagnosticsDeps {
  configDir: string;
  appVersion: string;
  platform: string;
  packaged: boolean;
  /** 当前后端与状态（现读） */
  backend: () => string;
  status: () => unknown;
  /** 预检结果（可选：不查就不写，别写一份假的）。可以是异步的（现跑一次探测）。 */
  probe?: () => unknown | Promise<unknown>;
  /** 桥目录与校验结论（可选） */
  bridge?: { dir: string; verdict: ComputerUseBridgeVerdict | null };
  /** 设置里与电脑使用有关的开关（已洗过：只有布尔 / 数字 / 字符串数组） */
  settings?: () => unknown;
  /** 审计摘要用的会话；没有就只报 0 */
  sessionId?: string | null;
  traces?: TraceReplayDeps;
  files: SandboxFilesDeps;
  now?: () => number;
}

const LOG_TAIL_BYTES = 200 * 1024;

/** 逐行脱敏：把常见的凭据形状换成 [redacted]，并截断超长行 */
export function sanitizeLine(line: string): string {
  let out = line;
  // Cookie 整行先收掉：它是宿主 / 页面凭据，且形状没有固定的 key 名
  out = out.replace(/\bCookie\s*:\s*[^\r\n]+/gi, "Cookie: [redacted]");
  // password "值" / password '值'（空格分隔、JSON / 日志两种写法）
  out = out.replace(
    /\b(password|passwd|secret|token|api[-_]?key)\s+(["'])([^"']*)\2/gi,
    "$1 [redacted]",
  );
  // 常见的 API key 形态（sk-…）：没有 key 名，只能按值收
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]");
  // Authorization 头先单独收掉：泛化规则会把 "Bearer" 这个方案名当成值一起去掉
  out = out.replace(/Authorization\s*:\s*Bearer\s+\S+/gi, "Authorization: Bearer [redacted]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  out = out.replace(
    /(token|password|passwd|secret|authorization|api[-_]?key)\s*([:=])\s*(?!\[redacted\]|Bearer)\S+/gi,
    "$1$2[redacted]",
  );
  out = out.replace(/["']?(token|password|secret|authorization|api[-_]?key)["']?\s*:\s*["'][^"']*["']/gi, "$1:[redacted]");
  out = out.replace(/\b[A-Fa-f0-9]{32,}\b/g, (match) => (match.length >= 48 ? "[redacted-hex]" : match));
  return out.length > 2_000 ? `${out.slice(0, 2_000)}…` : out;
}

/** 日志尾部（按字节截，再按行脱敏） */
export async function readSanitizedLogTail(path: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const tail = raw.length > LOG_TAIL_BYTES ? raw.slice(raw.length - LOG_TAIL_BYTES) : raw;
  const lines = tail.split(/\r?\n/).map(sanitizeLine);
  return lines.join("\n");
}

/**
 * 生成诊断包。失败只回 write-failed（不抛给 renderer）。
 * `included` 列出实际进包的条目——界面按它说「包里有什么」，不自己猜。
 */
export async function buildDiagnosticsZip(deps: DiagnosticsDeps): Promise<ComputerUseDiagnosticsResult> {
  const now = deps.now ?? Date.now;
  const at = now();
  const zip = new JSZip();
  const included: string[] = [];

  const summary: Record<string, unknown> = {
    at: new Date(at).toISOString(),
    appVersion: deps.appVersion,
    platform: deps.platform,
    packaged: deps.packaged,
    backend: deps.backend(),
    status: deps.status(),
    settings: deps.settings?.() ?? null,
  };
  zip.file("summary.json", JSON.stringify(summary, null, 2));
  included.push("summary.json");

  if (deps.probe !== undefined) {
    let probe: unknown = null;
    try {
      probe = await deps.probe();
    } catch {
      probe = { error: "probe-failed" };
    }
    zip.file("preflight.json", JSON.stringify(probe, null, 2));
    included.push("preflight.json");
  }

  if (deps.bridge !== undefined) {
    zip.file(
      "bridge/integrity.json",
      JSON.stringify(
        {
          dir: deps.bridge.dir,
          verdict: deps.bridge.verdict,
          // bridge.json 里有 TCP token，绝不能进包；这里只给存在性
        },
        null,
        2,
      ),
    );
    included.push("bridge/integrity.json");
    const pin = await readFile(join(deps.bridge.dir, GUEST_BRIDGE_PIN_FILE), "utf8").catch(() => null);
    if (pin !== null) {
      zip.file("bridge/bridge-pin.json", pin);
      included.push("bridge/bridge-pin.json");
    }
  }

  const logTail = await readSanitizedLogTail(join(deps.files.outDir, "bridge.log"));
  if (logTail !== null) {
    zip.file("logs/bridge.log", logTail);
    included.push("logs/bridge.log");
  }

  const counts = await countSandboxFiles(deps.files);
  zip.file("files/sandbox-files.json", JSON.stringify(counts, null, 2));
  included.push("files/sandbox-files.json");

  const audit =
    deps.traces !== undefined && typeof deps.sessionId === "string" && deps.sessionId !== ""
      ? await auditSummary(deps.traces, deps.sessionId)
      : { traces: 0, steps: 0, failures: 0, actions: {} };
  zip.file("audit/summary.json", JSON.stringify(audit, null, 2));
  included.push("audit/summary.json");

  try {
    const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    const dir = join(deps.configDir, "computer-use", "diagnostics");
    await mkdir(dir, { recursive: true });
    // 可读 UTC 时间戳（冒号 / 点换成连字符，Windows 合法且按字典序即时间序）
    const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
    const path = join(dir, `computer-use-diagnostics-${stamp}.zip`);
    await writeBytesAtomic(path, bytes);
    return { ok: true, path, bytes: bytes.length, included };
  } catch {
    return { ok: false, code: "write-failed" };
  }
}
