/**
 * 电脑使用的运维面契约（PR7）：沙箱文件、后端事实、审计回放、诊断包、桥完整性。
 *
 * 为什么单开一份而不是继续堆进 computer-use.ts：那一份已经 2800 行，讲的是「沙箱里能做什么」；
 * 这一份讲的是「用户与运维要看什么」。两者都被 main / preload / renderer / agent 读，
 * 但边界不同：这里全部是**可序列化的事实**，不含命令、不含生命周期机。
 *
 * 三条硬规矩：
 *   1. **主进程只回原因码 + 事实**。界面文案在 renderer 的 messages 表里拼，主进程不写句子。
 *   2. **路径永远不过渲染进程的边界检查**：文件打开与截图读取都在主进程按真实路径判一次，
 *      renderer 拿到的只是结果。
 *   3. **秘密不进诊断包**：这份契约里没有任何字段会装 token / 密码 / 原始输入。
 */
import type { IsolationTier } from "./computer-use.ts";

// ── 桥完整性（P0-5）────────────────────────────────────────────────────

/**
 * 宿主接受的最低 guest 桥版本。低于它的桥会**在启动前**被拒（旧桥缺命令、回执形状不一致，
 * 放进去只会让模型对着一个沉默的命令超时）。
 *
 * 与 guest-bridge/Program.cs 的 `Version` 常量在同一版里同步；改桥就等于改这里。
 */
export const COMPUTER_USE_MIN_BRIDGE_VERSION = "0.19.0";

/** 桥完整性结论：ok = 可以启动；refused = 拒绝并给出原因码 */
export type ComputerUseBridgeVerdict =
  | {
      ok: true;
      sha256: string;
      version: string | null;
      /** 开发构建没有钉住哈希时走这条路：明确标出来，不当成生产校验通过 */
      devUnverified: boolean;
    }
  | {
      ok: false;
      reason: "missing" | "pinned-mismatch" | "version-too-old" | "unpinned" | "signature-invalid" | "read-failed";
      /** 机器可读的细节（路径 / 实际版本 / 实际哈希），界面自己决定说不说、怎么说 */
      detail: string;
    };

/** bridge.json 里的版本是否满足最低要求（`major.minor.patch`，缺段按 0） */
export function bridgeVersionAtLeast(version: string, minimum: string = COMPUTER_USE_MIN_BRIDGE_VERSION): boolean {
  return compareBridgeVersions(version, minimum) >= 0;
}

export function compareBridgeVersions(left: string, right: string): number {
  const parse = (value: string): number[] =>
    value
      .trim()
      .split(".")
      .map((part) => {
        const numeric = Number.parseInt(part.replace(/[^0-9].*$/, ""), 10);
        return Number.isFinite(numeric) ? numeric : 0;
      });
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

// ── 沙箱文件（P0-1）────────────────────────────────────────────────────

/** 一个沙箱产出的宿主文件。路径是宿主绝对路径，只用于展示与「打开」 */
export interface ComputerUseSandboxFile {
  /** 文件名（界面主行） */
  name: string;
  /** 宿主绝对路径 */
  path: string;
  /** 字节数；读不到时是 -1（不把「不知道」写成 0） */
  size: number;
  modifiedAt: number;
  /** downloads = 正常交付；quarantine = 已隔离（高风险 / 超限 / MOTW 失败） */
  kind: "downloads" | "quarantine";
  /** 下载标签（downloads/ 下的子目录名） */
  label: string;
}

export type ComputerUseSandboxFilesResult =
  | { ok: true; files: ComputerUseSandboxFile[] }
  | { ok: false; code: "not-windows" | "read-failed" };

export type ComputerUseOpenFileResult =
  | { ok: true }
  | { ok: false; code: "outside" | "missing" | "open-failed" };

/** 打开沙箱文件的宿主侧实现只认这两个根：out/downloads 与 out/downloads/<label>/quarantine */
export const COMPUTER_USE_DOWNLOADS_DIR = "downloads";
export const COMPUTER_USE_QUARANTINE_DIR = "quarantine";

// ── 后端事实（P0-2）────────────────────────────────────────────────────

/** 可序列化的能力声明（与 main/provider.ts 的 SandboxCapabilities 同形，去掉桌面键细节） */
export interface ComputerUseBackendFacts {
  gui: boolean;
  realPointer: boolean;
  screenshot: boolean;
  windows: boolean;
  uia: boolean;
  evidence: "value" | "window" | "none";
  cdp: boolean;
  sandboxFiles: boolean;
  desktopScope: "shared" | "per-session";
  snapshot: "none" | "overlay";
}

/**
 * `computer_status` 的事实包。**只装事实**：文案由工具层 / 界面按语言拼。
 * `lease` 是「桌面现在归谁」，与设置页同一份租约，不另写一套。
 */
export interface ComputerUseStatusFacts {
  backend: string;
  state: "off" | "starting" | "running" | "stopping" | "error";
  running: boolean;
  bridgeVersion: string | null;
  capabilities: ComputerUseBackendFacts | null;
  isolationTier: IsolationTier | null;
  /** 空闲自动停止的剩余毫秒数；null = 不计时（没开 / 没在跑 / 有人持有） */
  idleStopInMs: number | null;
  lease: { sessionId: string; title: string; heldMs: number } | null;
  /** 启动前预检的就绪结论（probe().ready），null = 本次没探 */
  probeReady: boolean | null;
}

// ── 审计回放（P0-6）────────────────────────────────────────────────────

export interface ComputerUseTraceSummary {
  traceId: string;
  steps: number;
  startedAt: number;
  lastAt: number;
  failures: number;
  shots: number;
}

/** 回放里的一步：只带可公开展示的摘要，不装原始输入 */
export interface ComputerUseTraceStep {
  seq: number;
  at: number;
  action: string;
  intent: string | null;
  ok: boolean;
  failureKind: string | null;
  nextRung: string | null;
  evidence: { kind: string; detail: string } | null;
  error: string | null;
  durationMs: number;
  /** 截图 data URL；shotMissing = 记录里有图但文件已不在 */
  shotDataUrl: string | null;
  shotMissing: boolean;
  shot: { width: number; height: number; nativeWidth: number; nativeHeight: number; mime?: string } | null;
}

export type ComputerUseTraceListResult =
  | { ok: true; traces: ComputerUseTraceSummary[] }
  | { ok: false; code: "no-session" | "read-failed" };

export type ComputerUseTraceReadResult =
  | { ok: true; traceId: string; steps: ComputerUseTraceStep[] }
  | { ok: false; code: "no-session" | "not-found" | "read-failed" };

// ── 诊断包（P0-4）────────────────────────────────────────────────────

export type ComputerUseDiagnosticsResult =
  | { ok: true; path: string; bytes: number; included: string[] }
  | { ok: false; code: "write-failed" };

// ── 交接（P0-2）────────────────────────────────────────────────────────

/** 用户对一张交接卡的回答。done = 我已经做完；cancelled = 放弃这一步 */
export type ComputerUseHandoffAnswer = "done" | "cancelled";

/** 交接卡最多挂多久（毫秒）：用户可能真的去登录，给足时间；到点按 cancelled 收口 */
export const COMPUTER_USE_HANDOFF_TIMEOUT_MS = 15 * 60_000;
