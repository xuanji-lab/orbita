/**
 * 上传前的逐行改写。纯函数：互联电脑上的副本恰好是本地日志逐行过 mirrorLine 之后的拼接。
 *
 * - intent-recall 整行不传：卡里逐字摘着别的会话的标题与原话，那些会话不一定共享了。
 * - 图片不传，整行深度扫：图也出现在工具结果的 details 里（show_image 的 `details.showImage.images[]` 没有 type 字段），
 *   只按 type 或已知路径找会漏。
 * - 读别的会话的工具：结果只留摆位与状态要的几个标量，调用块的入参换成 {}——被读的会话不一定共享了，原样上传等于
 *   替主人把没共享的东西传了出去。不按「被读的那条其实也共享着」开例外：逐行的纯函数不知道也不该去查。
 *   限度：助手自己的话里照样可以转述它读到的；`<referenced_task …/>` 指针照样带着标题；别的工具不在这条规则里。
 * - 改写后仍超过 MIRROR_MAX_LINE_BYTES 的一行换成占位行。阈值：助手的 stdin 上限 16 MiB，上传一批最多约
 *   4 + 8 = 12 MiB，装得下一条最大的行。
 * - 附件原图、快照正文、通道账本从不上传：上传侧只读 sessions/<id>.jsonl。
 */
import { isAbsolute, relative, resolve, sep } from "node:path";

const IMAGE_OMITTED = "not-synced";

function isImageCarrier(value: Record<string, unknown>): boolean {
  if (typeof value["data"] !== "string") return false;
  if (value["type"] === "image") return true;
  const mime = value["mimeType"];
  return typeof mime === "string" && mime.toLowerCase().startsWith("image/");
}

const OTHER_SESSION_TOOLS: ReadonlySet<string> = new Set(["read_task", "read_others"]);
/**
 * 交给互联电脑的工具：结果里引着互联电脑那条会话最后说的话，同样拿掉；调用入参（交出去的任务说明）是这条会话
 * 自己写的，照传——读副本的人看得到交了什么出去
 */
const HANDOFF_TOOLS: ReadonlySet<string> = new Set(["handoff_to_cloud", "check_handoff", "stop_handoff"]);

function redactsResultOf(name: unknown): boolean {
  return typeof name === "string" && (OTHER_SESSION_TOOLS.has(name) || HANDOFF_TOOLS.has(name));
}
const OTHER_SESSION_OMITTED = "other-session";
const OTHER_SESSION_KEPT = ["id", "role", "toolCallId", "toolName", "timestamp", "status", "isError"] as const;

function isOtherSessionCall(block: unknown): block is Record<string, unknown> {
  if (typeof block !== "object" || block === null || Array.isArray(block)) return false;
  const record = block as Record<string, unknown>;
  if (record["type"] !== "toolCall") return false;
  const name = record["toolName"] ?? record["name"];
  return typeof name === "string" && OTHER_SESSION_TOOLS.has(name);
}

/** 上传器升级后的一次性清扫用它找出云端可能还带着别的会话内容的老副本（mirror.ts 的 transformRev） */
export function readsOtherSession(line: string): boolean {
  if (![...OTHER_SESSION_TOOLS, ...HANDOFF_TOOLS].some((name) => line.includes(name))) return false; // 粗筛：绝大多数行一次 includes 就过
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (record["role"] === "tool") return redactsResultOf(record["toolName"]);
  return record["role"] === "assistant" && Array.isArray(record["content"]) && record["content"].some(isOtherSessionCall);
}

function redactOtherSessions(record: Record<string, unknown>): Record<string, unknown> {
  if (record["role"] === "tool" && redactsResultOf(record["toolName"])) {
    const kept: Record<string, unknown> = {};
    for (const key of OTHER_SESSION_KEPT) if (record[key] !== undefined) kept[key] = record[key];
    return { ...kept, input: {}, content: [], omitted: OTHER_SESSION_OMITTED };
  }
  if (record["role"] === "assistant" && Array.isArray(record["content"])) {
    record["content"] = record["content"].map((block: unknown) => {
      if (!isOtherSessionCall(block)) return block;
      const { input: _input, arguments: _args, ...rest } = block;
      return { ...rest, input: {}, omitted: OTHER_SESSION_OMITTED };
    });
  }
  return record;
}

/**
 * 聊天里读用户附上的文件的工具：结果是那份文件的内容（正文、表格、搜到的行），文件本身从不离开这台电脑，
 * 它的内容也不跟着副本上去——结果只留摆位与状态，入参照传（读副本的人看得到读了哪个文件）。读聊天自己文件夹里的不在此列：
 * 那是模型写的，本来就跟着产出上去。folder 不知道（老调用方）就一律拿掉。
 */
const CHAT_READ_TOOLS: ReadonlySet<string> = new Set(["read", "read_pdf", "cite_pdf", "read_docx", "read_office", "grep", "find", "ls"]);
export const ATTACHED_FILE_OMITTED = "attached-file";

function readsOutside(record: Record<string, unknown>, folder: string | null): boolean {
  const input = record["input"];
  if (folder === null || typeof input !== "object" || input === null) return true;
  const fields = input as Record<string, unknown>;
  const paths = [fields["path"], fields["source"], ...(Array.isArray(fields["paths"]) ? fields["paths"] : [])].filter(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  return paths.some((path) => {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(folder, path);
    const rel = relative(folder, absolute);
    return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  });
}

function redactAttachedReads(record: Record<string, unknown>, folder: string | null): Record<string, unknown> {
  if (record["role"] !== "tool" || typeof record["toolName"] !== "string" || !CHAT_READ_TOOLS.has(record["toolName"])) return record;
  if (!readsOutside(record, folder)) return record;
  const kept: Record<string, unknown> = {};
  for (const key of OTHER_SESSION_KEPT) if (record[key] !== undefined) kept[key] = record[key];
  return { ...kept, input: record["input"] ?? {}, content: [], omitted: ATTACHED_FILE_OMITTED };
}

const MIRROR_MAX_LINE_BYTES = 8 * 1024 * 1024;
const PLACEHOLDER_KEYS = ["id", "role", "timestamp", "toolCallId", "toolName"] as const;

function placeholder(record: Record<string, unknown>, bytes: number): string {
  const kept: Record<string, unknown> = {};
  for (const key of PLACEHOLDER_KEYS) {
    const value = record[key];
    if (typeof value === "string") kept[key] = value.slice(0, 200);
    else if (typeof value === "number" && Number.isFinite(value)) kept[key] = value;
  }
  return `${JSON.stringify({ ...kept, omitted: "too-large", omittedBytes: bytes })}\n`;
}

/** 嵌套超过这么深的行整行不传：走不完就不能保证里面没有图（正常记录不到 10 层） */
const MAX_DEPTH = 64;

/** 原地改（入参是刚 JSON.parse 出来的、只属于这一行的对象）。回 false = 太深没走完（调用方整行不传） */
function scrub(value: unknown, depth: number): boolean {
  if (typeof value !== "object" || value === null) return true;
  if (depth > MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.every((entry) => scrub(entry, depth + 1));
  const record = value as Record<string, unknown>;
  if (isImageCarrier(record)) {
    record["data"] = "";
    delete record["original"];
    record["omitted"] = IMAGE_OMITTED;
  }
  return Object.keys(record).every((key) => scrub(record[key], depth + 1));
}

/** null = 这一行不传。chat：这条是聊天，folder 是它自己的文件夹（读附上的文件的结果不传） */
export function mirrorLine(line: string, chat?: { folder: string | null }): string | null {
  if (line.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  if ((parsed as { role?: unknown }).role === "intent-recall") return null;
  const redacted = redactOtherSessions(parsed as Record<string, unknown>);
  const record = chat === undefined ? redacted : redactAttachedReads(redacted, chat.folder);
  if (!scrub(record, 0)) return null;
  const out = `${JSON.stringify(record)}\n`;
  // 先按 UTF-16 长度粗筛（一个码元至多 3 字节），绝大多数行不用真去量字节
  if (out.length * 3 <= MIRROR_MAX_LINE_BYTES) return out;
  const bytes = Buffer.byteLength(out, "utf8");
  return bytes <= MIRROR_MAX_LINE_BYTES ? out : placeholder(record, bytes);
}
