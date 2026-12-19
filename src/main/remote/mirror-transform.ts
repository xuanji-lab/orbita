/**
 * 上传前的逐行改写：本地会话日志（sessions/<id>.jsonl）的一行 → 云电脑副本里的一行（或整行不传）。
 * 纯函数；云电脑上的副本恰好是本地日志逐行过它之后的拼接（mirror.ts 的上传与测试都以此为准）。
 *
 * 改写什么（shared/cloud-mirror.ts 的读者规矩里写着同一份）：
 * - 解析不了的行 → 不传（本地 parseLogLine 也跳过它；续传游标照样越过它）。
 * - intent-recall（意图召回卡）整行不传：卡里逐字摘着**别的会话**的标题与原话，那些会话不一定在共享的工作区里。
 * - 图片不传：凡是「带字符串 data 的图」——`type: "image"`，或 `mimeType` 以 `image/` 开头——data 置空串、
 *   去掉 original（指向本机原图的引用），加 `omitted: "not-synced"`，读者据此画占位。不按已知路径改，而是整行
 *   深度扫一遍：图会出现在用户消息与工具结果的 content 块里（pi 的 ToolTranscriptItem.content 是顶层的
 *   text | image 块，没有更深的嵌套），也会出现在工具结果的 details 里——show_image 的卡片
 *   `details.showImage.images[]` 是 `{data, mimeType, name}`，**没有 type 字段**，只按 type 找会漏（2026-12-19 核对）。
 * - 改写后仍超过 MIRROR_MAX_LINE_BYTES（8 MiB，含换行）的一行换成占位行（2026-12-19 评审后加）：
 *   `{id, role, timestamp, toolCallId?, toolName?, omitted: "too-large", omittedBytes}`——只留把它摆回原位
 *   需要的几个标量（各自原本就在这一行里，字符串截到 200 字），omittedBytes 是改写后它本来要占的字节数。
 *   读者见到顶层 `omitted: "too-large"` 就画「这一条太大，没有同步」，不当普通记录解析。
 *   阈值的来由：助手的 stdin 上限 16 MiB；上传一批凑到 4 MiB 就停、再多放一步，一步要么是不超过 2 MiB 的
 *   若干整行、要么是单独一行——所以一批最多约 4 + 8 = 12 MiB，装得下一条最大的行，还有余量。
 *   规则放在这个纯函数里而不是上传器里：「副本 = 本地日志逐行过 mirrorLine 的拼接」照字面成立。
 * - 其余原样（含 file-turn 里的快照引用名——正文在本机 .snapshots/，从不上传；revert / undo / compacted /
 *   channel-mark 照传，读者按同一套折叠得到与主人一致的视图）。
 *
 * 附件原图（.attachments/）、快照正文（.snapshots/）、工作台、通道账本（子会话的往来）、pi 本子：
 * 上传侧从不打开它们——只读 sessions/<id>.jsonl。
 */

/** 图块被拿掉数据之后的标记（读者画「图片没有同步」的占位） */
const IMAGE_OMITTED = "not-synced";

function isImageCarrier(value: Record<string, unknown>): boolean {
  if (typeof value["data"] !== "string") return false;
  if (value["type"] === "image") return true;
  const mime = value["mimeType"];
  return typeof mime === "string" && mime.toLowerCase().startsWith("image/");
}

/** 改写后一行（含换行符）的字节上限；超过的换成占位行（见文件头） */
const MIRROR_MAX_LINE_BYTES = 8 * 1024 * 1024;
/** 占位行保留的标量字段：把它摆回原位（哪一条、谁说的、什么时候、配哪次工具调用）够用了 */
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

/**
 * 深度走一遍：图的数据置空、去掉原图引用、打标记。原地改（入参是刚 JSON.parse 出来的、只属于这一行的对象）。
 * 回 false = 太深没走完（调用方整行不传）
 */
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

/**
 * 一行（不含换行符）→ 改写后的一行（带换行符）；null = 这一行不传。
 */
export function mirrorLine(line: string): string | null {
  if (line.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  if ((parsed as { role?: unknown }).role === "intent-recall") return null;
  const record = parsed as Record<string, unknown>;
  if (!scrub(record, 0)) return null;
  const out = `${JSON.stringify(record)}\n`;
  // 先按 UTF-16 长度粗筛（一个码元至多 3 字节），绝大多数行不用真去量字节
  if (out.length * 3 <= MIRROR_MAX_LINE_BYTES) return out;
  const bytes = Buffer.byteLength(out, "utf8");
  return bytes <= MIRROR_MAX_LINE_BYTES ? out : placeholder(record, bytes);
}
