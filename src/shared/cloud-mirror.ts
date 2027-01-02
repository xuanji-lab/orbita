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
 *     files/<sid>/                 这条副本的产出文件（加法：老助手、老读者不知道这个目录，照常工作）
 *       index.json                 MirrorFilesIndex（原子替换写）—— 列表只信它
 *       <sha256>                   一份产出的内容，文件名就是内容的 sha256（小写十六进制），只有 index 里带 sha256 的才有
 *       <sha256>.part              上传到一半（读者忽略）
 * ```
 *
 * 产出文件的规矩：
 * - index 里的每一项都是这条会话的产出（状态卡「产出」的同一个口径，见 main/remote/mirror-files.ts）；不带 sha256 的是超过
 *   MIRROR_FILE_MAX_BYTES、只列名字与大小的。主人本机的路径不上传，只有文件名。
 * - 删副本（mirror-remove）连这个目录一起删；关联整个删掉时它在关联目录里，一起没了。
 * - 读者只按 index 里的 id 找文件、按校验过的 sha256 拼路径，不信 index 里的任何字符串当路径。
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
 *   聊天（kind "chat"）里读用户附上的文件的工具（read / read_pdf / cite_pdf / read_docx / read_office / grep / find / ls，
 *   入参路径落在聊天自己的文件夹之外）的结果行同样只剩这几个标量，content 为 []、没有 details，入参照传，
 *   顶层带 `omitted: "attached-file"`；老读者同样看到一条空的工具结果。
 * - format：name 用「生产方命名空间.格式名」。不认识的 format.name、或更高的 format.version：照常列出（标题来自 meta），不解析内容。
 * - archived：只有 true 才写；缺席 = 没归档。它是 meta 上的加法，不是格式变化：format 只管日志的行，
 *   升 version 会让老读者把归档的副本当成「这个版本看不了」。
 * - kind："chat" = 这条是聊天探索（主人那边的模型只读给它的文件、上网、写进聊天自己的文件夹；读附上的文件的结果不随副本上传），只有聊天才写；缺席 = 智能体会话。同 archived，
 *   是 meta 上的加法：不认识它的老读者照常把它当一条普通会话列出、照常读。
 * - 时间：createdAt 是主人钟（只作信息）；changedAt / syncedAt / aliveAt 由助手按互联电脑的钟盖，排序与时效只用它们。
 */

import { rootSessions, type SessionMeta } from "./session.ts";
import type { RemoteOutputKind } from "./remote-outputs.ts";

/** 读者用；主人每 60 秒心跳一次，留 2.5 倍余量 */
export const MIRROR_OWNER_ONLINE_MS = 150_000;

/** helper.ts 的 MIRROR_FORMAT 是同一份。读者认 name 相同、version 不高于它的 */
export const MIRROR_FORMAT = { name: "orbita.session-jsonl", version: 1 } as const;

export function isReadableMirrorFormat(format: { name: string; version: number }): boolean {
  return format.name === MIRROR_FORMAT.name && format.version <= MIRROR_FORMAT.version;
}

const SESSION_LINK_PREFIX = "session:";

/**
 * 单独共享一条会话（不经本机工作区）的关联：CloudLinkArgs / CloudLinkView 的 localWorkspaceId 记成这个键。
 * 互联电脑那边与工作区共享的关联完全一样（link.json 不记本机的工作区），副本照常出现在目标共享工作区里
 */
export function sessionLinkKey(sessionId: string): string {
  return SESSION_LINK_PREFIX + sessionId;
}

/** 单独共享一条会话的关联键 → 那条会话的 id；工作区共享的关联回 null */
export function sessionOfLinkKey(key: string): string | null {
  return key.startsWith(SESSION_LINK_PREFIX) ? key.slice(SESSION_LINK_PREFIX.length) : null;
}

/** 这条会话若要上传，归哪个本机工作区的共享关联：智能体会话看它所在的工作区，聊天只看用户把它放进了哪里 */
export function mirrorWorkspaceOf(meta: SessionMeta): string | null {
  return meta.kind === "chat" ? (meta.sharedTo?.workspaceId ?? null) : meta.workspaceId;
}

/**
 * 一条关联按自己的规矩收不收这条会话，归档与否不论：聊天只认放进来时记下的那一次关联（linkId）。
 * 不回答「副本在哪」（同处两条、停止共享中、单独共享后又留在本地），那是 copyLinksOf；只有它调这里（copy-links-callers.test.ts 守着）
 */
export function isMirroredSession(meta: SessionMeta, localWorkspaceId: string, linkId: string | null): boolean {
  if (meta.parentId !== undefined || meta.backstage !== undefined) return false;
  if (localWorkspaceId === sessionLinkKey(meta.id)) return isStandaloneSession(meta);
  if (meta.kind === "chat") return linkId !== null && meta.sharedTo?.workspaceId === localWorkspaceId && meta.sharedTo.linkId === linkId;
  return meta.workspaceId === localWorkspaceId && meta.keepLocal !== true && rootSessions([meta]).length === 1;
}

/** 一条共享关联在引用判定里要看的几样 */
export interface ReferenceLink {
  localWorkspaceId: string;
  linkId: string;
  pendingUnlink: boolean;
}

/** 同上，再加它通往哪台互联电脑 */
export interface ReferenceLinkAt extends ReferenceLink {
  computerId: string;
}

/** 同上，再加它通往那台上的哪个共享工作区 */
export interface CopyLink extends ReferenceLinkAt {
  cloudWorkspaceId: string;
}

/**
 * 这条会话自己的只读副本此刻放在哪几条关联里（经引用开给队友的不算，见 referredByLink）。上传侧、评论写到哪、
 * 界面说它共享着没有，都问这一条：
 * - 单独共享它的那条：它没留在本地（单独共享时改回过不留在本地，之后再设成留在本地就是不传）；
 * - 它所在的工作区（聊天：放进的那一次）的那条；
 * - 两条通往同一台互联电脑上的同一个共享工作区：那里只放一份，归单独共享的那条，它正在停止共享时也是（删完了工作区的才接着放）；
 * - 正在停止共享的关联不放
 */
export function copyLinksOf<L extends CopyLink>(meta: SessionMeta, links: readonly L[]): L[] {
  const out: L[] = [];
  const single = linkFor(links, sessionLinkKey(meta.id));
  if (single !== undefined && !single.pendingUnlink && meta.keepLocal !== true && isMirroredSession(meta, single.localWorkspaceId, single.linkId)) out.push(single);
  const workspaceId = mirrorWorkspaceOf(meta);
  const link = workspaceId === null ? undefined : linkFor(links, workspaceId);
  const samePlace = single !== undefined && link !== undefined && single.computerId === link.computerId && single.cloudWorkspaceId === link.cloudWorkspaceId;
  if (link !== undefined && !link.pendingUnlink && !samePlace && isMirroredSession(meta, link.localWorkspaceId, link.linkId)) out.push(link);
  return out;
}

/** 同一个本机键下旧关联还在停止共享、新关联已经共享上时，算新的那条 */
function linkFor<L extends ReferenceLink>(links: readonly L[], localWorkspaceId: string): L | undefined {
  return links.find((candidate) => candidate.localWorkspaceId === localWorkspaceId && !candidate.pendingUnlink) ?? links.find((candidate) => candidate.localWorkspaceId === localWorkspaceId);
}

/** 关联视图（remote-setup.ts 的 CloudLinkView）在 copyLinksOf 里的样子，视图的别的字段原样带着 */
export function copyLinkOfView<V extends Omit<CopyLink, "pendingUnlink"> & { state: string }>(view: V): V & CopyLink {
  return { ...view, pendingUnlink: view.state === "pending-unlink" };
}

/** 能单独成一份副本的会话：根会话，或用户自己开的聊天（子会话、幕后会话都不算）。单独共享之前问的就是它 */
export function isStandaloneSession(meta: SessionMeta): boolean {
  if (meta.kind === "chat") return meta.parentId === undefined && meta.backstage === undefined;
  return rootSessions([meta]).length === 1;
}

/**
 * 这条会话自己归哪几条关联（不论此刻传不传）：单独共享它的那条，与它所在的工作区的那条（两条可以同时在）。
 * 聊天只认放进去的那一次关联，记着的关联已经不是现在那次（停止共享过）就当没放进去
 */
function ownLinks<L extends ReferenceLink>(meta: SessionMeta, links: readonly L[]): L[] {
  const out: L[] = [];
  const single = links.find((candidate) => candidate.localWorkspaceId === sessionLinkKey(meta.id));
  if (single !== undefined) out.push(single);
  const workspaceId = mirrorWorkspaceOf(meta);
  const link = workspaceId === null ? undefined : links.find((candidate) => candidate.localWorkspaceId === workspaceId);
  if (link !== undefined && !(meta.kind === "chat" && meta.sharedTo?.linkId !== link.linkId)) out.push(link);
  return out;
}

/** 从一台互联电脑看它自己归的关联：在那台上 → 那几条；只在别的台上 → elsewhere；哪条都不归 → none */
function ownOn<L extends ReferenceLinkAt>(meta: SessionMeta, links: readonly L[], computerId: string): L[] | "elsewhere" | "none" {
  const own = ownLinks(meta, links);
  if (own.length === 0) return "none";
  const here = own.filter((link) => link.computerId === computerId);
  return here.length === 0 ? "elsewhere" : here;
}

/**
 * 被引用而开给同伴的会话（自己不归任何共享关联、也没留在本地）：上传侧与输入框、侧栏、评论用同一条，几边说的对得上。
 * - 引用它的会话的副本在哪（copyLinksOf），它就随那几条关联上传，且那条会话的 meta.openedRefs 里有它；
 * - 它能单独成一份副本、没留在本地（聊天被用户收回过也记作留在本地）；
 * - 它自己不归共享关联（归的话：同一台互联电脑上它本来就在，另一台的从不经引用打开）。
 * 回 linkLocalWorkspaceId → 要随这条关联上传的被引用会话 id
 */
export function referredByLink(metas: readonly SessionMeta[], links: readonly CopyLink[]): Map<string, Set<string>> {
  const byId = new Map(metas.map((meta) => [meta.id, meta]));
  const out = new Map<string, Set<string>>();
  for (const meta of metas) {
    for (const entry of meta.openedOnLinks ?? []) {
      const link = links.find((candidate) => candidate.linkId === entry.linkId && !candidate.pendingUnlink);
      if (link === undefined || !isReferableSession(meta, links)) continue;
      const set = out.get(link.localWorkspaceId) ?? new Set<string>();
      set.add(meta.id);
      out.set(link.localWorkspaceId, set);
    }
  }
  for (const referrer of metas) {
    if (referrer.openedRefs === undefined) continue;
    for (const link of copyLinksOf(referrer, links)) {
      for (const id of referrer.openedRefs) {
        const target = byId.get(id);
        if (target === undefined || !isReferableSession(target, links)) continue;
        const set = out.get(link.localWorkspaceId) ?? new Set<string>();
        set.add(id);
        out.set(link.localWorkspaceId, set);
      }
    }
  }
  return out;
}

/** 被引用时能不能经引用上传（links = 全部共享关联，含停止共享中的） */
export function isReferableSession(meta: SessionMeta, links: readonly ReferenceLink[]): boolean {
  return meta.keepLocal !== true && isStandaloneSession(meta) && ownLinks(meta, links).length === 0;
}

/**
 * 输入框里一颗引用胶囊（发送之前）的判定，从这条消息要去的那台互联电脑看：
 * - opens：发出去就开给同伴（默认），可以改成只给名字；
 * - already：同伴已经能打开（它自己共享到了同一台，或已被别的消息开过），没有可选的；
 * - kept-local：它被明确留在本地（聊天：被用户收回过），默认只给名字，可以特意打开；
 * - elsewhere：它自己共享到了另一台互联电脑，引用从不打开它；
 * - unavailable：子会话之类本来就不单独上传的、或它所在的工作区正在停止共享，只给名字
 */
export type ReferenceVerdict = "opens" | "already" | "kept-local" | "elsewhere" | "unavailable";

export function referenceVerdict(input: {
  target: SessionMeta;
  /** 这条消息所在会话的那条关联要去的互联电脑 */
  computerId: string;
  links: readonly CopyLink[];
  metas: readonly SessionMeta[];
}): ReferenceVerdict {
  const { target, computerId, links } = input;
  if (!isStandaloneSession(target)) return "unavailable";
  const own = ownOn(target, links, computerId);
  if (own === "elsewhere") return "elsewhere";
  if (target.keepLocal === true) return "kept-local";
  if (own !== "none") return own.every((link) => link.pendingUnlink) ? "unavailable" : "already";
  const referred = referredByLink(input.metas, links);
  const sameComputer = links.filter((link) => link.computerId === computerId);
  return sameComputer.some((link) => referred.get(link.localWorkspaceId)?.has(target.id) === true) ? "already" : "opens";
}

/**
 * 发送时用户在输入框上方留着「开给队友」的那些会话，主进程据实再判一次（不信界面）：
 * 写的会话的副本此刻有地方放（copyLinksOf 的第一处，同输入框的 writingLink）、目标在、不是写的会话本身，判定为 opens / already 的记下；
 * kept-local 的是用户特意打开的，记下并改回不留在本地。别的（另一台、子会话、停止共享中、不认识的 id）丢掉。
 */
export function openableOnSend(input: {
  writing: SessionMeta | null;
  ids: readonly string[];
  links: readonly CopyLink[];
  metas: readonly SessionMeta[];
}): { open: string[]; unkeep: string[] } {
  const none = { open: [], unkeep: [] };
  const writing = input.writing;
  const link = writing === null ? undefined : copyLinksOf(writing, input.links)[0];
  if (writing === null || link === undefined) return none;
  const byId = new Map(input.metas.map((meta) => [meta.id, meta]));
  const open: string[] = [];
  const unkeep: string[] = [];
  for (const id of input.ids) {
    if (id === writing.id || open.includes(id)) continue;
    const target = byId.get(id);
    if (target === undefined) continue;
    const verdict = referenceVerdict({ target, computerId: link.computerId, links: input.links, metas: input.metas });
    if (verdict === "opens" || verdict === "already") open.push(id);
    else if (verdict === "kept-local") {
      open.push(id);
      unkeep.push(id);
    }
  }
  return { open, unkeep };
}

/**
 * 互联电脑上的会话（引用者在那台上，不在本机）里一颗本机会话胶囊的判定，从那台互联电脑看。句子与 ReferenceVerdict 同一套：
 * - opens：发出去就经一条通往那台的共享关联把只读副本传上去（同 referredByLink 的被引用会话）；
 * - already：它自己共享在那台上，或已经被开到那台上了；
 * - kept-local：留在本地，默认只给名字，可以特意打开（打开即改回不留在本地）；
 * - elsewhere：它自己共享到了另一台；
 * - unavailable：子会话之类、或我没有任何通往那台的共享关联（没有地方放副本），只给名字
 */
export function linkedReferenceVerdict(input: {
  target: SessionMeta;
  computerId: string;
  links: readonly CopyLink[];
  metas: readonly SessionMeta[];
}): ReferenceVerdict {
  const { target, computerId, links } = input;
  if (!isStandaloneSession(target)) return "unavailable";
  const own = ownOn(target, links, computerId);
  if (own === "elsewhere") return "elsewhere";
  const there = links.filter((link) => link.computerId === computerId && !link.pendingUnlink);
  if (there.length === 0) return "unavailable";
  if (target.keepLocal === true) return "kept-local";
  if (own !== "none") return own.every((link) => link.pendingUnlink) ? "unavailable" : "already";
  const referred = referredByLink(input.metas, links);
  return there.some((link) => referred.get(link.localWorkspaceId)?.has(target.id) === true) ? "already" : "opens";
}

/**
 * 发送时主进程据实再判一次（不信界面）：open = 用户留着「开给队友」。回经哪条关联开（null = 不开，或它自己本来就在那台），
 * 与要不要改回不留在本地（kept-local 被特意打开）。已经开在那台的那条关联优先，免得同一条传两份
 */
export function linkedOpenOnSend(input: {
  target: SessionMeta;
  computerId: string;
  links: readonly CopyLink[];
  metas: readonly SessionMeta[];
  open: boolean;
}): { linkId: string | null; unkeep: boolean } {
  const none = { linkId: null, unkeep: false };
  if (!input.open) return none;
  const verdict = linkedReferenceVerdict(input);
  if (verdict !== "opens" && verdict !== "already" && verdict !== "kept-local") return none;
  if (ownLinks(input.target, input.links).length > 0) return none;
  const there = input.links.filter((link) => link.computerId === input.computerId && !link.pendingUnlink).sort((a, b) => a.linkId.localeCompare(b.linkId));
  const referred = referredByLink(input.metas, input.links);
  const link = there.find((candidate) => referred.get(candidate.localWorkspaceId)?.has(input.target.id) === true) ?? there[0];
  if (link === undefined) return none;
  return { linkId: link.linkId, unkeep: verdict === "kept-local" };
}

/** 互联电脑上一份产出文件的上限：超过的只列名字与大小，不上传内容（读的一侧同一个上限） */
export const MIRROR_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** 一条副本最多列这么多份产出 */
export const MIRROR_FILES_MAX = 200;

export interface MirrorFileEntry {
  /** 16 位小写十六进制：主人本机路径的散列，同一份产出改了内容 id 不变 */
  id: string;
  /** 文件名（不含目录） */
  name: string;
  kind: RemoteOutputKind;
  size: number;
  /** 主人钟：文件的修改时刻（只作信息） */
  mtime: number;
  /** 内容的 sha256；null = 超过上限，只列不传 */
  sha256: string | null;
  /** 子会话做的：它的标题；这条会话自己的 = null */
  by: string | null;
}

export interface MirrorFilesIndex {
  v: 1;
  files: MirrorFileEntry[];
}

const FILE_ID_RE = /^[0-9a-f]{16}$/;
const OUTPUT_KINDS: readonly RemoteOutputKind[] = ["slides", "pptx", "doc", "word", "web", "pdf", "image", "audio", "video", "file"];
const MAX_FILE_NAME = 255;
const MAX_BY = 300;

export function isMirrorFileId(value: unknown): value is string {
  return typeof value === "string" && FILE_ID_RE.test(value);
}

/** 文件名当不可信：去掉目录分隔与控制字符，空的当坏 */
function cleanFileName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[\u0000-\u001f\u007f/\\]/g, "").trim();
  if (name === "" || name === "." || name === "..") return null;
  return Array.from(name).slice(0, MAX_FILE_NAME).join("");
}

export function parseMirrorFileEntry(raw: unknown): MirrorFileEntry | null {
  if (!isRecord(raw)) return null;
  const { id, kind, size, mtime, sha256, by } = raw;
  const name = cleanFileName(raw["name"]);
  if (!isMirrorFileId(id) || name === null) return null;
  if (typeof kind !== "string" || !(OUTPUT_KINDS as readonly string[]).includes(kind)) return null;
  if (!isCount(size) || !isCount(mtime)) return null;
  if (sha256 !== null && (typeof sha256 !== "string" || !SHA256_RE.test(sha256))) return null;
  if (sha256 !== null && size > MIRROR_FILE_MAX_BYTES) return null;
  if (by !== null && typeof by !== "string") return null;
  return { id, name, kind: kind as RemoteOutputKind, size, mtime, sha256, by: by === null ? null : Array.from(by).slice(0, MAX_BY).join("") };
}

/** 坏的项丢掉，不整份作废；同一个 id 只留第一项 */
export function parseMirrorFilesIndex(raw: unknown): MirrorFilesIndex | null {
  if (!isRecord(raw) || raw["v"] !== 1 || !Array.isArray(raw["files"])) return null;
  const seen = new Set<string>();
  const files: MirrorFileEntry[] = [];
  for (const item of raw["files"]) {
    const entry = parseMirrorFileEntry(item);
    if (entry === null || seen.has(entry.id)) continue;
    seen.add(entry.id);
    files.push(entry);
    if (files.length >= MIRROR_FILES_MAX) break;
  }
  return { v: 1, files };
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
  /** 主人那边它不在这条关联的工作区里：是被共享着的会话引用、开给同伴才传上来的 */
  referred: boolean;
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
  const { sessionId, format, title, createdAt, generation, bytes, source, changedAt, syncedAt, archived, kind, referred } = raw;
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
    referred: referred === true,
  };
}
