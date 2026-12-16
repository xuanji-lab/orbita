/**
 * microsandbox 生命周期诊断日志（PR4-3）：一行一个 JSON 事件，追加到应用数据目录。
 *
 * 为什么是 JSONL 而不是 winston / pino：首期只需要「事后回答那次 create 为什么慢 / 失败在
 * 哪一步」，一行一条事件用 `jq`/`Select-String` 就能查；引入日志框架会把依赖与配置面一起
 * 拖进来（计划 §14 的纪律：能不加就不加）。
 *
 * 收录范围：实例 / 会话 / 动作 / 耗时 / 结果。**不收录**提示词、截图、文件内容、文件路径
 * 列表与任何 secrets——字段是白名单式的，调用方多塞的键会被丢掉（见 `sanitize`）。路径也
 * 不收：`msbName` 是实例名（`orbita-<hex>`），不是磁盘路径。
 *
 * 写盘纪律：
 *   - 串行 append（一条 promise 链）：两个实例同时 stop 时不会交错出半行；
 *   - 写失败只记一次 log，**不让日志问题拖垮实例生命周期**；
 *   - 读到的坏行（上一次强杀留下的半截）与写入无关：追加不解析旧内容。
 */
import { appendFile, mkdir, open, stat } from "node:fs/promises";
import { dirname } from "node:path";

/** 生命周期动作。`orphan` 是「对账时发现 msb 里有、Registry 里没有」的观察事件。 */
export type MicrosandboxDiagnosticAction =
  | "create"
  | "start"
  | "stop"
  | "reset"
  | "destroy"
  | "adopt"
  | "orphan"
  | "error";

export type MicrosandboxDiagnosticResult = "ok" | "failed" | "observed";

/** 落盘的一行。字段即白名单；没有 `message` / `path` / `content` 这类自由文本。 */
export interface MicrosandboxDiagnosticEvent {
  timestamp: string;
  action: MicrosandboxDiagnosticAction;
  result: MicrosandboxDiagnosticResult;
  instanceId?: string;
  sessionId?: string;
  msbName?: string;
  durationMs?: number;
  /** 失败原因码（`start-failed` / `stop-failed` / `provider-error` …），不是人话 */
  code?: string;
}

export interface MicrosandboxDiagnostics {
  /** 记一条事件（不阻塞调用方；写失败只 log 一次） */
  record(event: MicrosandboxDiagnosticEvent): void;
  /** 等队列排空（单测 / 应用退出用） */
  flush(): Promise<void>;
}

export interface MicrosandboxDiagnosticsOptions {
  file: string;
  now?: () => Date;
  log?: (message: string) => void;
}

/** 白名单：只留这 8 个键，其余（自由文本 / 路径 / 凭据）一律丢弃。 */
const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "timestamp",
  "action",
  "result",
  "instanceId",
  "sessionId",
  "msbName",
  "durationMs",
  "code",
]);

function sanitize(event: MicrosandboxDiagnosticEvent): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(event)) {
    if (!ALLOWED_KEYS.has(key)) continue;
    if (typeof value === "string") {
      // 控制字符会把一行 JSONL 拆成两行（日志解析就废了）；统一折成空格。
      out[key] = value.replace(/[\r\n]+/g, " ").slice(0, 200);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = Math.max(0, Math.round(value));
    }
  }
  return out;
}

/** 上一次强杀可能留下没有换行的半截行：先补一个 \n，别让新事件接在坏行尾巴上 */
async function ensureLineStart(file: string): Promise<void> {
  try {
    const info = await stat(file);
    if (info.size === 0) return;
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(1);
      await handle.read(buffer, 0, 1, info.size - 1);
      if (buffer[0] !== 0x0a) await appendFile(file, "\n", "utf8");
    } finally {
      await handle.close();
    }
  } catch {
    // 文件还不存在（首次写）：无需处理
  }
}

export function createMicrosandboxDiagnostics(options: MicrosandboxDiagnosticsOptions): MicrosandboxDiagnostics {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((message: string) => console.log(`[msb-diag] ${message}`));
  let chain: Promise<void> = Promise.resolve();
  let dirReady = false;
  let warned = false;

  return {
    record(event: MicrosandboxDiagnosticEvent): void {
      const line = `${JSON.stringify({ ...sanitize(event), timestamp: event.timestamp || now().toISOString() })}\n`;
      chain = chain.then(async () => {
        try {
          if (!dirReady) {
            await mkdir(dirname(options.file), { recursive: true });
            await ensureLineStart(options.file);
            dirReady = true;
          }
          await appendFile(options.file, line, "utf8");
        } catch (cause: unknown) {
          if (!warned) {
            warned = true;
            log(`诊断日志写不进去（不影响实例运行）：${cause instanceof Error ? cause.message : String(cause)}`);
          }
        }
      });
    },
    async flush(): Promise<void> {
      await chain;
    },
  };
}
