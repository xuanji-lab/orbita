/**
 * 助手的上传与调用。
 *
 * 上传：按内容哈希命名 `~/.orbita-shared/bin/helper-<sha256 前 12 位>.py`，先 `test -f`，缺了才传
 * （stdin 喂 `cat > 临时名 && mv`，mv 原子，两个客户端同时传同一份也只是互相覆盖同名字节）。
 * 调用：远端命令串恒为 `python3 "<路径>" --stdin`，请求（JSON {cmd, args}）一律走 stdin，不进命令行。
 * 理由：命令行在服务器上对同机所有账号可见（ps / /proc/<pid>/cmdline），本机的 `ssh … <远端命令>` 也是同一串；
 * 请求里有人写的字（提示词、交接说明、留言、名字），换什么编码放进命令行都等于公开。
 * stdin 的排布（helperStdin）：第一行是请求的 JSON（JSON.stringify 不产生裸换行，所以一行装得下），
 * 换行之后的全部字节是数据体（目前只有 mirror-push 用）；没有数据体就只有那一行。
 * 命令串里只剩助手路径（内容哈希命名，不含任何人写的字），远端 shell 没有注入面；$HOME 由远端 shell 展开——
 * 客户端不需要知道远端家目录。
 *
 * 新旧并存：助手文件名带源码哈希，改了取参方式 = 新文件名，新客户端先传自己那一份再调；
 * 服务器上老的 helper-<旧哈希>.py 原样留着，老客户端照旧用 argv 调它自己的那份，互不相碰。
 *
 * 错误分两类：传输失败（ssh 255 / 超时 / spawn 失败 → HelperTransportError，带离线原因）与
 * 助手自己报错（HelperCallError，带助手给的 code）。调用方按类决定标不标离线。
 */
import { createHash } from "node:crypto";
import { HELPER_SOURCE } from "./helper.ts";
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
  constructor(code: string, message: string) {
    super(`助手报错（${code}）：${message}`);
    this.name = "HelperCallError";
    this.code = code;
  }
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

/** 确认助手在服务器上（缺了才传），返回远端路径 */
export async function ensureHelper(exec: SshExecutor, target: string, source: string = HELPER_SOURCE): Promise<string> {
  const sha = helperSha(source);
  const path = helperRemotePath(sha);
  const probe = await exec({ target, command: `test -f "${path}"`, timeoutMs: 15_000 });
  if (isTransportFailure(probe)) throw transportError(probe);
  if (probe.code === 0) return path;
  // 临时名带随机后缀：两个客户端同时传同一份不互相踩（内容相同，mv 谁后都一样）
  const temp = `${path}.${createHash("sha256").update(String(process.pid) + String(Date.now())).digest("hex").slice(0, 8)}.tmp`;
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

/** 调助手的远端命令串：只有助手路径，请求在 stdin（helperStdin）。一次性调用与 follow 共用 */
export function helperCommand(helperPath: string): string {
  return `python3 "${helperPath}" --stdin`;
}

/** 喂给助手的 stdin：请求 JSON 一行 + 换行 + 数据体（可空）。助手按第一个换行切开 */
export function helperStdin(request: { cmd: string; args: Record<string, unknown> }, body = ""): string {
  return `${JSON.stringify(request)}\n${body}`;
}

/**
 * 调用助手的一个命令，回 data 字段。helperPath 由 ensureHelper 给（每次同步现取，
 * 哈希变了自动用新文件）。timeoutMs 默认 30 秒：list 扫几十个文件实测远低于此。
 * body：数据体（镜像推送的记录），排在 stdin 里请求那一行之后；头部（命令与各段的长度、摘要）在请求里。
 */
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
