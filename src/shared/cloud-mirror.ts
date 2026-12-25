/**
 * 互联电脑上「本机会话的只读副本」的布局契约。助手（main/remote/helper.ts 的 mirror-* 一节）按此写，读者按此读。
 *
 * ```
 * ~/.orbita-shared/mirrors/
 *   .trash/<linkId>-<随机>/        正在删的关联（先整目录改名进来 = 对读者立刻消失，再递归删）
 *   <linkId>/
 *     link.json                    MirrorLink（原子替换写）
 *     link.lock                    写这个关联下任何东西都持它（flock）；读者不拿锁
 *     sessions/
 *       <sid>.meta.json            MirrorSessionMeta —— 这条副本的提交点（原子替换写）
 *       <sid>.g<generation>.jsonl  第 generation 代的记录：只追加；超出 meta.bytes 的部分一律视为未提交
 *       <sid>.part                 换代上传中的暂存（未提交，读者忽略）
 * ```
 *
 * 读者的规矩（换代与删除都不拿锁，写方不为读者留旧文件）：
 * - 只信 meta：前 `meta.bytes` 字节恒是完整的行（每行一个 JSON，`\n` 结尾），之后是写到一半的尾巴，不读。
 * - meta 不在 = 这条副本不在（删除先删 meta）。`link.json` 不在 = 整个关联不在。
 * - 读一条副本：
 *   1. 读 meta（ENOENT → 副本不在）。
 *   2. 打开第 meta.generation 代的日志。ENOENT → 其间写方换了代或删了副本：回第 1 步。
 *      最多重来 5 次，仍不成按「暂时读不到」处理，不报损坏。
 *   3. 从已打开的句柄读恰好 meta.bytes 字节，绝不多读。句柄打开之后旧一代被删或换代都不影响它（同一个 inode）。
 *      读到的不足 meta.bytes（不该发生：同一代只会变长）→ 关句柄，回第 1 步。
 *   读到的因此只会是某一次提交时的完整副本，不会新旧混在一起。
 * - generation 变了 = 主人那边的日志被整份换过，从 0 重读；同一个 generation 只会变长。
 *   generation 对同一个 linkId + sid 从不重复使用（新建时从互联电脑钟的毫秒数起，之后逐代 +1），
 *   所以「删了又传」不会被当成同一代的延续。
 * - 每一行是改写过的 SessionRecord（shared/session.ts）：intent-recall 整行不在；图片的 data 是空串、
 *   带 `omitted: "not-synced"`、没有 `original`。改写后超过 8 MiB 的一行换成占位行
 *   `{id, role, timestamp, toolCallId?, toolName?, omitted: "too-large", omittedBytes}`，不当普通记录解析。
 *   读别的会话的工具（read_task / read_others）的结果行只剩 id / role / toolCallId / toolName / timestamp / status / isError，
 *   content 为 []、input 为 {}、没有 details，顶层带 `omitted: "other-session"`；发起它的助手记录里这些 toolCall 块的
 *   input 为 {}、带同一个标记。老读者看到的是一条空的工具结果，所以 format.version 不升。
 * - format：name 用「生产方命名空间.格式名」。不认识的 format.name、或更高的 format.version：照常列出（标题来自 meta），不解析内容。
 * - archived：只有 true 才写；缺席 = 没归档。它是 meta 上的加法，不是格式变化：format 只管日志的行，
 *   升 version 会让老读者把归档的副本当成「这个版本看不了」。
 * - kind："chat" = 这条是聊天探索（主人那边没给模型任何工具），只有聊天才写；缺席 = 智能体会话。同 archived，
 *   是 meta 上的加法：不认识它的老读者照常把它当一条普通会话列出、照常读。
 * - 时间：createdAt 是主人钟（只作信息）；changedAt / syncedAt / aliveAt 由助手按互联电脑的钟盖，排序与时效只用它们。
 */

import { rootSessions, type SessionMeta } from "./session.ts";

/** 读者用；主人每 60 秒心跳一次，留 2.5 倍余量 */
export const MIRROR_OWNER_ONLINE_MS = 150_000;

/** helper.ts 的 MIRROR_FORMAT 是同一份。读者认 name 相同、version 不高于它的 */
export const MIRROR_FORMAT = { name: "orbita.session-jsonl", version: 1 } as const;

export function isReadableMirrorFormat(format: { name: string; version: number }): boolean {
  return format.name === MIRROR_FORMAT.name && format.version <= MIRROR_FORMAT.version;
}

/** 这条会话若要上传，归哪个本机工作区的共享关联：智能体会话看它所在的工作区，聊天只看用户把它放进了哪里 */
export function mirrorWorkspaceOf(meta: SessionMeta): string | null {
  return meta.kind === "chat" ? (meta.sharedTo?.workspaceId ?? null) : meta.workspaceId;
}

/**
 * 归档与否不论。上传侧（main/remote/mirror.ts）与共享前的「将上传多少条」（renderer）
 * 用同一条，两边的数对得上。linkId 是这次共享关联的 id（还没共享时是 null）：
 * 聊天只认放进来时记下的那一次关联
 */
export function isMirroredSession(meta: SessionMeta, localWorkspaceId: string, linkId: string | null): boolean {
  if (meta.parentId !== undefined || meta.backstage !== undefined) return false;
  if (meta.kind === "chat") return linkId !== null && meta.sharedTo?.workspaceId === localWorkspaceId && meta.sharedTo.linkId === linkId;
  return meta.workspaceId === localWorkspaceId && meta.keepLocal !== true && rootSessions([meta]).length === 1;
}

const LINK_ID_RE = /^lk-[0-9a-f]{16}$/;
const CLOUD_WORKSPACE_ID_RE = /^ws-[0-9a-f]{12}$/;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** 主人的客户端在共享时随机生成 */
export function isLinkId(value: unknown): value is string {
  return typeof value === "string" && LINK_ID_RE.test(value);
}

/** 互联电脑名单（workspaces.json）里共享工作区的 id（助手登记时生成） */
export function isCloudWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && CLOUD_WORKSPACE_ID_RE.test(value);
}

interface MirrorLink {
  linkId: string;
  /** workspaces.json 的条目 id；它从名单里没了，这个关联下的副本就不该再给人看 */
  cloudWorkspaceId: string;
  /** 名册 people.json 的 id；名字读的时候按名册现查 */
  ownerId: string;
  /** 只作信息 */
  client: { name: string; version: string };
  /** 互联电脑钟 */
  createdAt: number;
  /** 互联电脑钟：主人的 Orbita 最近一次推送 / 心跳 */
  aliveAt: number;
  /** 主人那边此刻在跑的会话 id（随推送 / 心跳更新） */
  running: string[];
}

/** 主人客户端自己用的续传游标：对读者不透明 */
export interface MirrorSource {
  /** 已覆盖到的本地日志字节数（总是落在行尾） */
  bytes: number;
  /** 本地日志 [0, min(4096, bytes)) 与 [max(0, bytes - 4096), bytes) 两段拼起来的 sha256（十六进制） */
  anchor: string;
}

interface MirrorSessionMeta {
  sessionId: string;
  format: { name: string; version: number };
  title: string;
  /** 主人钟：会话创建时刻（只作信息） */
  createdAt: number;
  generation: number;
  /** 已提交的字节数：读者只读 `<sid>.g<generation>.jsonl` 的前这么多字节 */
  bytes: number;
  source: MirrorSource;
  /** 互联电脑钟：最近一次有新字节的提交 */
  changedAt: number;
  /** 互联电脑钟：最近一次成功提交 */
  syncedAt: number;
  /** 只有 true 才写；缺席 = 没归档 */
  archived: boolean;
  /** meta.kind === "chat" */
  chat: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseMirrorLink(raw: unknown): MirrorLink | null {
  if (!isRecord(raw)) return null;
  const { linkId, cloudWorkspaceId, ownerId, client, createdAt, aliveAt, running } = raw;
  if (!isLinkId(linkId) || !isCloudWorkspaceId(cloudWorkspaceId)) return null;
  if (typeof ownerId !== "string" || !/^[0-9a-f]{32}$/.test(ownerId)) return null;
  if (!isCount(createdAt) || !isCount(aliveAt)) return null;
  const name = isRecord(client) ? client["name"] : undefined;
  const version = isRecord(client) ? client["version"] : undefined;
  return {
    linkId,
    cloudWorkspaceId,
    ownerId,
    client: { name: typeof name === "string" ? name : "", version: typeof version === "string" ? version : "" },
    createdAt,
    aliveAt,
    running: Array.isArray(running) ? running.filter((id): id is string => typeof id === "string" && SESSION_ID_RE.test(id)) : [],
  };
}

/** 读者与主人的客户端同一条 */
export function parseMirrorSessionMeta(raw: unknown): MirrorSessionMeta | null {
  if (!isRecord(raw)) return null;
  const { sessionId, format, title, createdAt, generation, bytes, source, changedAt, syncedAt, archived, kind } = raw;
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  if (!isRecord(format) || typeof format["name"] !== "string" || !isCount(format["version"])) return null;
  if (typeof title !== "string" || !isCount(createdAt) || !isCount(changedAt) || !isCount(syncedAt)) return null;
  if (!isCount(generation) || generation < 1 || !isCount(bytes)) return null;
  if (!isRecord(source) || !isCount(source["bytes"]) || typeof source["anchor"] !== "string" || !SHA256_RE.test(source["anchor"])) return null;
  return {
    sessionId,
    format: { name: format["name"], version: format["version"] },
    title,
    createdAt,
    generation,
    bytes,
    source: { bytes: source["bytes"], anchor: source["anchor"] },
    changedAt,
    syncedAt,
    archived: archived === true,
    chat: kind === "chat",
  };
}
