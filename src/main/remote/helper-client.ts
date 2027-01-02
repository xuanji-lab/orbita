/**
 * 请求（JSON {cmd, args}）一律走 stdin，不进命令行：命令行在服务器上对同机所有账号可见（ps / /proc/<pid>/cmdline），
 * 本机的 `ssh … <远端命令>` 也是同一串，而请求里有人写的字。
 * 命令串里只剩助手路径（内容哈希命名，不含人写的字），远端 shell 没有注入面；$HOME 由远端 shell 展开。
 * stdin 第一行是请求的 JSON（JSON.stringify 不产生裸换行），换行之后的全部字节是数据体。
 * 助手文件名带源码哈希：服务器上老的 helper-<旧哈希>.py 原样留着，老客户端照旧调它自己的那份。
 */
import { createHash, randomBytes } from "node:crypto";
import { HELPER_SOURCE } from "./helper.ts";
import { parseShownPaths } from "./shown-paths.ts";
import { cloudUnreachableOf, offlineReasonOf, type SshExecResult, type SshExecutor } from "./ssh-exec.ts";
import type { RemoteOfflineReason } from "../../shared/remote-sessions.ts";
import type { CloudUnreachable } from "../../shared/remote-setup.ts";

export class HelperTransportError extends Error {
  readonly reason: RemoteOfflineReason;
  /** 设置页的细分原因码（no-key / host-key / not-found …，见 cloudUnreachableOf） */
  readonly unreachable: CloudUnreachable;
  /** ssh 的原话（已截断），给界面展开看 */
  readonly detail: string;
  constructor(reason: RemoteOfflineReason, detail: string, unreachable: CloudUnreachable = "unknown") {
    super(`ssh transport failed (${reason}): ${detail}`);
    this.name = "HelperTransportError";
    this.reason = reason;
    this.unreachable = unreachable;
    this.detail = detail;
  }
}

export class HelperCallError extends Error {
  readonly code: string;
  /** 助手的原话（message 前面多了码） */
  readonly detail: string;
  constructor(code: string, message: string) {
    super(`助手报错（${code}）：${message}`);
    this.name = "HelperCallError";
    this.code = code;
    this.detail = message;
  }
}

/**
 * 同一个意思的两个码：互联电脑上的一份记录（Orbita 的，或 ~/.claude/projects 下 Claude Code 的）在却读不出来，助手原样留着它、什么都没删。
 * unreadable 是要据此删、收的命令回的，unreadable-file 是别的命令回的（helper.ts 的 unreadable_file / read_link_strict）。认它们只经这里
 */
const UNREADABLE_RECORD_CODES: ReadonlySet<string> = new Set(["unreadable", "unreadable-file"]);

const RECORD_PATH = /^(~\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?) (?:exists but )?could not be read/;
const SHARED_PREFIX = "~/.orbita-shared/";

/**
 * 是这种错就回那份文件：shown 是给人看的整条路径（~/.orbita-shared/… 或 ~/.claude/projects/…），与 list 的 unreadableRecords 同经 parseShownPaths；
 * file 是它相对 ~/.orbita-shared 的那段（不在那下面的是 null）。路径只收字母数字与 ._-/、不收 ..：它要原样显示给人看。
 * 助手的原话里认不出就都是 null，老助手如此；不是这种错回 null
 */
export function unreadableRecordOf(error: unknown): { file: string | null; shown: string | null } | null {
  if (!(error instanceof HelperCallError) || !UNREADABLE_RECORD_CODES.has(error.code)) return null;
  const matched = RECORD_PATH.exec(error.detail)?.[1];
  const shown = matched !== undefined && matched.length <= SHARED_PREFIX.length + 200 ? (parseShownPaths([matched])?.[0] ?? null) : null;
  const file = shown !== null && shown.startsWith(SHARED_PREFIX) && shown.length > SHARED_PREFIX.length ? shown.slice(SHARED_PREFIX.length) : null;
  return { file, shown };
}

export function helperSha(source: string = HELPER_SOURCE): string {
  return createHash("sha256").update(source).digest("hex");
}

/** 远端路径（含 $HOME，给远端 shell 展开的；只能出现在远端命令串里，不能当本机路径用） */
export function helperRemotePath(sha: string): string {
  return `$HOME/.orbita-shared/bin/helper-${sha.slice(0, 12)}.py`;
}

function isTransportFailure(result: SshExecResult): boolean {
  return result.timedOut || result.spawnError !== null || result.code === 255 || result.code === null;
}

function transportError(result: SshExecResult): HelperTransportError {
  const detail = (result.spawnError ?? result.stderr).trim().slice(0, 200) || `exit ${String(result.code)}`;
  return new HelperTransportError(offlineReasonOf(result), detail, cloudUnreachableOf(result));
}

/** 按执行器、再按「哪台 + 哪一份」记正在放的那一次 */
const placing = new WeakMap<SshExecutor, Map<string, Promise<string>>>();

/**
 * 同一个应用里，同一份助手往同一台电脑上同一时刻只放一次：后来的等着那一次，拿它的结果。
 * 别的客户端同时在放时靠临时名里的随机数互不相踩（内容相同，mv 谁后都一样）。
 */
export function ensureHelper(exec: SshExecutor, target: string, source: string = HELPER_SOURCE): Promise<string> {
  let running = placing.get(exec);
  if (running === undefined) {
    running = new Map();
    placing.set(exec, running);
  }
  const key = `${target}\n${helperSha(source)}`;
  const existing = running.get(key);
  if (existing !== undefined) return existing;
  const flights = running;
  const next = placeHelper(exec, target, source).finally(() => {
    if (flights.get(key) === next) flights.delete(key);
  });
  flights.set(key, next);
  return next;
}

async function placeHelper(exec: SshExecutor, target: string, source: string): Promise<string> {
  const sha = helperSha(source);
  const path = helperRemotePath(sha);
  const probe = await exec({ target, command: `test -f "${path}"`, timeoutMs: 15_000 });
  if (isTransportFailure(probe)) throw transportError(probe);
  if (probe.code === 0) return path;
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const upload = await exec({
    target,
    command: `mkdir -p "$HOME/.orbita-shared/bin" && cat > "${temp}" && mv "${temp}" "${path}"`,
    stdin: source,
    timeoutMs: 30_000,
  });
  if (isTransportFailure(upload)) throw transportError(upload);
  if (upload.code !== 0) throw new HelperCallError("upload-failed", upload.stderr.trim().slice(0, 200) || `exit ${String(upload.code)}`);
  return path;
}

export function helperCommand(helperPath: string): string {
  return `python3 "${helperPath}" --stdin`;
}

export function helperStdin(request: { cmd: string; args: Record<string, unknown> }, body = ""): string {
  return `${JSON.stringify(request)}\n${body}`;
}

/** timeoutMs 默认 30 秒：list 扫几十个文件实测远低于此。 */
export async function callHelper<T>(
  exec: SshExecutor,
  target: string,
  helperPath: string,
  payload: { cmd: string; args: Record<string, unknown> },
  timeoutMs = 30_000,
  body?: string,
): Promise<T> {
  const result = await exec({ target, command: helperCommand(helperPath), timeoutMs, stdin: helperStdin(payload, body) });
  if (isTransportFailure(result)) throw transportError(result);
  // 助手恒输出一行 JSON； stdout 混入别的（profile 脚本乱打印）时取最后一行非空的
  const lines = result.stdout.split("\n").filter((line) => line.trim() !== "");
  const lastLine = lines.at(-1) ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    throw new HelperCallError("bad-output", `助手没回 JSON（exit ${String(result.code)}）：${lastLine.slice(0, 120)}`);
  }
  if (typeof parsed !== "object" || parsed === null) throw new HelperCallError("bad-output", "助手回的 JSON 不是对象");
  const ok = Reflect.get(parsed, "ok");
  if (ok !== true) {
    const error = Reflect.get(parsed, "error");
    const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : null;
    const message = typeof error === "object" && error !== null ? Reflect.get(error, "message") : null;
    throw new HelperCallError(typeof code === "string" ? code : "unknown", typeof message === "string" ? message : "未知错误");
  }
  if (result.code !== 0) throw new HelperCallError("bad-exit", `助手回了 ok 但退出码是 ${String(result.code)}`);
  return Reflect.get(parsed, "data") as T;
}
