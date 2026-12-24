/**
 * 共享工作区里读别人共享上来的本机会话（读的一半，2026-12-19）：助手 transcript 的 mirror 分支的客户端、
 * 副本里一行 → 一条可渲染记录（当不可信数据校验）、以及与主人本机同一份的回退折叠。
 *
 * 云端布局与读者规矩见 shared/cloud-mirror.ts；读盘的那一步（只信 meta、按 meta.bytes 截、日志不见了重读 meta）
 * 在助手里（helper.ts 的「副本的读的一半」），这里拿到的已是某一次提交时的完整行。
 *
 * 为什么每一行都要再校验：mirrors/ 是能登录这台互联电脑的人谁都能写的目录（没有 ACL）。本地会话的 parseLogLine 只
 * 校验 Orbita 自己的特殊记录（界碑、通道标记、文件账三件），往来消息原样当 TranscriptItem——本机日志是自己写的，
 * 这样没问题；副本里的却可能是任何东西，一条缺了 content 的「user」就能让渲染炸掉。所以先过 parseLogLine（落不落地
 * 的判定只有那一份），往来消息再逐字段校验：不认识的块丢掉、缺字段的整条丢掉、坏的 usage 去掉。
 *
 * 占位：上传时太大没传的一行（{id, role, timestamp, toolCallId?, toolName?, omitted: "too-large", omittedBytes}）
 * 换成同 role、content 为空、带 RemoteOmitted 标记的一条，摆回原位，渲染侧画「太大，没有同步」。图片块的 data 是空串、
 * 带 omitted: "not-synced"，原样留着，渲染侧画占位。读别的会话的工具结果（omitted: "other-session"）：内容、入参、details
 * 一律清空再交出去（上传侧已拿掉；手写进来的也不画），渲染侧画「读了另一条会话，内容没有同步」。
 *
 * 生效视图 = 逐行解析 → foldReverts（store.ts 导出的那一份，与主人本机同一套折叠）→ 同 id 的后一条原地顶替前一条
 * （副本里不该有重复 id；有了也不让渲染的 key 撞车）。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { MIRROR_FORMAT, MIRROR_OWNER_ONLINE_MS } from "../../shared/cloud-mirror.ts";
import type { RemoteOmitted, RemoteRecord } from "../../shared/remote-sessions.ts";
import { foldReverts, parseLogLine } from "../session/store.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";

/** 副本此刻的同步状态（助手按 meta 与 link.json 回；时刻都是互联电脑的钟） */
export interface MirrorState {
  title: string;
  syncedAt: number;
  changedAt: number;
  aliveAt: number;
  /** 主人那边这条此刻在跑（link.json 的 running） */
  running: boolean;
  /** 助手回这一份时互联电脑的钟 */
  now: number;
}

function count(raw: object, key: string): number | null {
  const value: unknown = Reflect.get(raw, key);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 助手回的同步状态（过了 ssh 边界，再校验一遍）；形状不对回 null */
export function parseMirrorState(raw: unknown): MirrorState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const title: unknown = Reflect.get(raw, "title");
  const syncedAt = count(raw, "syncedAt");
  const changedAt = count(raw, "changedAt");
  const aliveAt = count(raw, "aliveAt");
  const now = count(raw, "now");
  if (typeof title !== "string" || syncedAt === null || changedAt === null || aliveAt === null || now === null) return null;
  return { title, syncedAt, changedAt, aliveAt, running: Reflect.get(raw, "running") === true, now };
}

/** 主人在线：互联电脑的钟上，离他最近一次推送 / 心跳不到 MIRROR_OWNER_ONLINE_MS */
export function ownerOnline(aliveAt: number, cloudNow: number): boolean {
  return cloudNow - aliveAt < MIRROR_OWNER_ONLINE_MS;
}

/**
 * 互联电脑钟 − 本机钟，取整到 10 秒：把互联电脑盖的时刻换到本机钟上画「多久前」。量的时候带着一次 ssh 往返的误差，
 * 取整让快照在钟差没变时逐字节相同（侧栏快照「没变不推」靠内容比较）
 */
export function cloudSkew(cloudNow: number, localNow: number): number {
  return Math.round((cloudNow - localNow) / 10_000) * 10_000;
}

interface HelperMirrorTranscript {
  /** 从请求偏移起（reset 时从 0 起）的完整行 */
  lines: string[];
  offset: number;
  /** 这一代已提交的字节数（meta.bytes） */
  size: number;
  generation: number;
  /** true = 代号变了（或游标比提交的还长），lines 从 0 起，调用方整份换掉 */
  reset: boolean;
  /** true = 这一阵一直在换代（读者规矩里的「暂时读不到」）：什么都没读，下次再来 */
  pending: boolean;
  /** true = 记录格式本版不认识：助手没传内容 */
  unsupported: boolean;
  state: MirrorState;
}

/** 读一段副本：transcript 的 mirror 分支（只读到 meta.bytes；一次至多约 2 MiB，调用方按 offset 续读） */
export async function fetchMirrorTranscript(
  exec: SshExecutor,
  target: string,
  args: { sessionId: string; linkId: string; cloudWorkspaceId: string; offset: number; generation: number | null },
): Promise<HelperMirrorTranscript> {
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(
    exec,
    target,
    helperPath,
    {
      cmd: "transcript",
      args: {
        sessionId: args.sessionId,
        offset: args.offset,
        generation: args.generation,
        mirror: { linkId: args.linkId, cloudWorkspaceId: args.cloudWorkspaceId },
        accept: MIRROR_FORMAT,
      },
    },
    60_000,
  );
  if (typeof data !== "object" || data === null) throw new HelperCallError("bad-output", "mirror transcript 回的不是对象");
  const rawLines: unknown = Reflect.get(data, "lines");
  const offset = count(data, "offset");
  const size = count(data, "size");
  const generation = count(data, "generation");
  const state = parseMirrorState(data);
  if (!Array.isArray(rawLines) || offset === null || size === null || generation === null || state === null) {
    throw new HelperCallError("bad-output", "mirror transcript 回的形状不对");
  }
  return {
    lines: rawLines.filter((line): line is string => typeof line === "string"),
    offset,
    size,
    generation,
    reset: Reflect.get(data, "reset") === true,
    pending: Reflect.get(data, "pending") === true,
    unsupported: Reflect.get(data, "unsupported") === true,
    state,
  };
}

// ---------------------------------------------------------------------------
// 一行 → 一条记录
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>;

function isRaw(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ID_MAX = 512;

function isId(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= ID_MAX;
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 块的校验：只留认识的类型、字段类型对的；其余丢掉（渲染侧按 type 分派，认不出的块不该进去） */
function keepBlock(block: unknown, allowed: readonly string[]): boolean {
  if (!isRaw(block) || typeof block["type"] !== "string" || !allowed.includes(block["type"])) return false;
  switch (block["type"]) {
    case "text":
      return typeof block["text"] === "string";
    case "thinking":
      return typeof block["thinking"] === "string";
    case "image":
      return typeof block["data"] === "string" && typeof block["mimeType"] === "string";
    case "toolCall":
      return isId(block["toolCallId"]) && typeof block["toolName"] === "string";
    default:
      return false;
  }
}

function isUsage(value: unknown): boolean {
  if (!isRaw(value) || !isRaw(value["cost"])) return false;
  const cost = value["cost"];
  return (
    ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every((key) => isTime(value[key])) &&
    (value["reasoning"] === undefined || isTime(value["reasoning"])) &&
    ["input", "output", "cacheRead", "cacheWrite", "total"].every((key) => isTime(cost[key]))
  );
}

const ASSISTANT_STATUS = ["streaming", "complete", "error", "aborted"];
const TOOL_STATUS = ["running", "complete", "error"];

/**
 * 图块只留画占位要的几样：数据（副本里恒为空串）、类型、omitted 标记。本机的 image 块可能带 original（指向
 * 主人本机 .attachments/ 的原图引用，上传时已删）——手写进来的也删掉：队友这边按它去读，读的是**自己**的盘
 */
function cleanBlock(block: unknown): unknown {
  if (!isRaw(block) || block["type"] !== "image") return block;
  return { type: "image", data: block["data"], mimeType: block["mimeType"], ...(block["omitted"] === "not-synced" ? { omitted: "not-synced" } : {}) };
}

/** 往来消息的逐字段校验；回校验后的一份（块过滤过、坏的 usage 去掉），整条不像样回 null */
function sanitizeItem(raw: Raw): TranscriptItem | null {
  if (!isId(raw["id"]) || !isTime(raw["timestamp"]) || !Array.isArray(raw["content"])) return null;
  const out: Raw = { ...raw };
  if (out["usage"] !== undefined && !isUsage(out["usage"])) delete out["usage"];
  switch (raw["role"]) {
    case "user":
      out["content"] = raw["content"].filter((block) => keepBlock(block, ["text", "image"])).map(cleanBlock);
      break;
    case "assistant": {
      const model = raw["model"];
      if (!isRaw(model) || typeof model["provider"] !== "string" || typeof model["id"] !== "string") return null;
      if (typeof raw["status"] !== "string" || !ASSISTANT_STATUS.includes(raw["status"])) return null;
      if (raw["errorMessage"] !== undefined && typeof raw["errorMessage"] !== "string") delete out["errorMessage"];
      out["content"] = raw["content"].filter((block) => keepBlock(block, ["text", "thinking", "toolCall"]));
      break;
    }
    case "tool":
      if (!isId(raw["toolCallId"]) || typeof raw["toolName"] !== "string") return null;
      if (typeof raw["status"] !== "string" || !TOOL_STATUS.includes(raw["status"]) || typeof raw["isError"] !== "boolean") return null;
      if (raw["omitted"] === "other-session") {
        // 读别的会话的结果：只认标记，不认里面的任何内容（副本是谁都能写的目录，带着 details 的卡照样不画）
        out["content"] = [];
        out["input"] = {};
        delete out["details"];
        break;
      }
      delete out["omitted"];
      out["content"] = raw["content"].filter((block) => keepBlock(block, ["text", "image"])).map(cleanBlock);
      break;
    default:
      return null;
  }
  return out as unknown as TranscriptItem;
}

/** 太大没有同步的占位行 → 同 role、content 为空、带 RemoteOmitted 标记的一条（摆回原位，渲染侧画占位） */
function fromPlaceholder(raw: Raw): (TranscriptItem & RemoteOmitted) | null {
  const bytes = raw["omittedBytes"];
  if (!isId(raw["id"]) || !isTime(raw["timestamp"]) || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return null;
  const mark: RemoteOmitted = { omitted: "too-large", omittedBytes: bytes };
  const id = raw["id"];
  const timestamp = raw["timestamp"];
  switch (raw["role"]) {
    case "user":
      return { id, role: "user", content: [], timestamp, ...mark };
    case "assistant":
      return { id, role: "assistant", content: [], model: { provider: "", id: "" }, timestamp, status: "complete", stopReason: "stop", ...mark };
    case "tool":
      return {
        id,
        role: "tool",
        toolCallId: isId(raw["toolCallId"]) ? raw["toolCallId"] : id,
        toolName: typeof raw["toolName"] === "string" ? raw["toolName"] : "",
        input: null,
        content: [],
        timestamp,
        status: "complete",
        isError: false,
        ...mark,
      };
    default:
      // 别的 role 太大（理论上只有超长的压缩摘要）：没有能摆回去的样子，不画
      return null;
  }
}

/** 占位行的签名：未转义的 "omitted":"too-large" 只能是某个对象的键值（字符串里的引号都转义了），没有它就不必多解析一次 */
const PLACEHOLDER_MARK = '"omitted":"too-large"';

/** 副本里的一行 → 一条可渲染记录；不认的、坏的回 null（跳过，不挡后面的） */
export function recordFromMirrorLine(line: string): RemoteRecord | null {
  if (line.includes(PLACEHOLDER_MARK)) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return null;
    }
    if (isRaw(raw) && raw["omitted"] === "too-large") return fromPlaceholder(raw);
  }
  const record = parseLogLine(line);
  if (record === undefined) return null;
  switch (record.role) {
    case "user":
    case "assistant":
    case "tool":
      return sanitizeItem(record as unknown as Raw);
    case "compacted":
    case "channel-mark":
    case "file-turn":
    case "revert":
    case "undo":
      // Orbita 自己的特殊记录：parseLogLine 已逐字段校验过
      return record;
    default:
      // intent-recall：上传时整行不传，万一有人手写进来也不画（卡里是别的会话的原话）；
      // 其余（parseLogLine 对不认识的 role 原样放行，本机日志是自己写的才敢这样）：不画
      return null;
  }
}

/**
 * 解析过的记录（按副本里的顺序）→ 生效视图：回退折叠（与主人本机同一份 foldReverts），同 id 的后一条原地顶替前一条
 */
export function effectiveMirrorRecords(parsed: readonly RemoteRecord[]): RemoteRecord[] {
  const folded = foldReverts(parsed);
  const at = new Map<string, number>();
  const out: RemoteRecord[] = [];
  for (const record of folded) {
    const index = at.get(record.id);
    if (index === undefined) {
      at.set(record.id, out.length);
      out.push(record);
    } else out[index] = record;
  }
  return out;
}
