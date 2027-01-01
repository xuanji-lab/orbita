/**
 * 只打开会话的 `sessions/<id>.jsonl`；别的文件（附件、快照、工作台、通道账本、pi 本子）从不打开。
 *
 * - 续传游标不在本机：互联电脑上每条副本的 meta 里记着已覆盖的本地字节数 source.bytes 与锚点 source.anchor
 *   （本地日志头尾各 4KB 的 sha256），与数据同一次提交。本机只缓存上次看到的。
 * - 本地文件比 source.bytes 短、锚点对不上、或 SessionStore 报了整份替换 → 整份重传成新的一代；
 *   否则只传 [source.bytes, 最后一个换行) 的新行。半行不传，等它写完。
 * - 一次读用同一个文件句柄：整份替换走的是 rename，句柄拿着的是旧 inode，读到的恒是同一份文件的一致快照。
 * - 推送带 expect；对不上（上一次提交了、回执丢了）回 conflict + 现在的 meta，按它重算，所以不会重传、不会乱序。
 *
 * 失败从不抛进 record()；本机照常写日志，回来时对账补上的恰好是缺口。
 *
 * 续传游标不记录是哪一版 mirrorLine 改写的，所以每条关联记一个 transformRev：低于 MIRROR_TRANSFORM_REV 的关联
 * 清扫一遍已覆盖的那一段，受影响的整份换一代。全部换完、这一轮同步成功了才记上；中途失败会从头再扫（多传，不漏）。
 *
 * 删副本是这个服务对别人视图唯一的破坏性动作，只认正面证据：本地 meta 在且写着归到了别的工作区 / 不是根会话
 * （归档不算）；本地 meta 与日志都不在盘上了；用户停止共享。「运行时没了 / 换了」「内存索引里没有」「配置读不出来」
 * 「正在退出」「meta 旁的 guard 读不出来」都不是证据。运行时一旦作废，它在飞的那一次不再发起任何助手调用：否则退出时在飞的对账回来，
 * 会按「已不在 runtimes 里」把这个关联的全部副本删光。
 */
import { createHash, randomBytes } from "node:crypto";
import { lstat, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  copyLinksOf,
  isReferableSession,
  isStandaloneSession,
  linkedOpenOnSend,
  MIRROR_FILES_MAX,
  MIRROR_OWNER_ONLINE_MS,
  openableOnSend,
  parseMirrorFilesIndex,
  parseMirrorLink,
  parseMirrorSessionMeta,
  sessionLinkKey,
  sessionOfLinkKey,
  type MirrorFilesIndex,
  type CopyLink,
  type MirrorSource,
} from "../../shared/cloud-mirror.ts";
import type { CloudLinkArgs, CloudLinkFailure, CloudLinkResult, CloudLinkState, CloudLinkView, CloudLocalCause, CloudUnlinkArgs, CloudUnlinkResult } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { writeTextAtomic } from "../atomic-write.ts";
import { ioErrorCode, isEmptiedLog, isNotFound, isReadableDir, isUnreadable, openRegularFile, readRegularFile, streamOf, type RegularFile } from "../fs-errors.ts";
import { readStoreFile } from "../store-file.ts";
import {
  LinkNotInConfig,
  loadRemoteConfig,
  mutateRemoteConfig,
  parseLink,
  readRemoteConfigState,
  RemoteConfigDamaged,
  updateRemoteLink,
  updateRemoteLinkWhere,
  type RemoteConfig,
  type RemoteConfigState,
  type RemoteHostConfig,
  type RemoteLinkConfig,
} from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError, unreadableRecordOf } from "./helper-client.ts";
import { syncSessionFiles, type FilesSyncCall, type LocalOutput } from "./mirror-files.ts";
import { mirrorLine, readsOtherSession } from "./mirror-transform.ts";
import { createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";
import { ALWAYS_ON, type InterconnectSwitch } from "./interconnect-switch.ts";

interface MirrorSessionSource {
  list(): Promise<SessionMeta[]>;
  /** 钩子里 O(1) 判断归属，不读盘 */
  indexedMeta(id: string): SessionMeta | undefined;
  recordPath(id: string): string;
  /** readMeta 回 null 时据它分「删了」（stat 是 ENOENT）与「在、读不出来」 */
  metaPath(id: string): string;
  /** null = 不在或读不出来；内存索引里没有时用它确认，不拿「索引里没有」当证据 */
  readMeta(id: string): Promise<SessionMeta | null>;
  /** 聊天自己的文件夹（工作台）：读它里面的结果照传，读附上的文件的结果不传。缺席 = 聊天里读文件的结果一律不传 */
  workbenchPath?(id: string): string;
  /** meta 旁的 guard 读不出来的会话（meta-guard.ts）：它们缺了的 openedRefs 不算删经引用传的副本的证据 */
  unknownGuards?(): ReadonlySet<string>;
  /** 其中「留在本地」只是猜的（用户还没亲手定）：不算删它自己副本的证据。不给 = 同 unknownGuards */
  assumedLocal?(): ReadonlySet<string>;
  /** meta 在却读不出来的会话：它们不在 list() 里，引用了谁看不出来。不给 = 没有 */
  unreadableMetas?(): Promise<ReadonlySet<string>>;
}

/** openOnSend / openOnLinked 写 meta 用 */
interface MirrorSessionWriter {
  setKeepLocal(id: string, keepLocal: boolean): Promise<void>;
  addOpenedRefs(id: string, ids: readonly string[]): Promise<void>;
  addOpenedOnLink(id: string, linkId: string, referrer: string): Promise<void>;
}

export interface MirrorComments {
  parked: (link: RemoteLinkConfig, notes: unknown) => void;
  states: (link: RemoteLinkConfig, sessionIds: readonly string[]) => Promise<{ thread: string; state: "open" | "done" }[]>;
  restored: () => void;
}

interface MirrorTimers {
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

interface MirrorTuning {
  debounceMs: number;
  /** 一直在写也不会一直往后拖 */
  maxDelayMs: number;
  heartbeatMs: number;
  reconcileMs: number;
  /** 最后一档封顶 */
  backoffMs: readonly number[];
  /** stdin；单条会话一步读的本地字节上限是它的一半 */
  pushBytes: number;
  pushTimeoutMs: number;
  /** 一直在长的会话留到下一轮，别把一个关联占死 */
  maxPushesPerRun: number;
  /** 关联级、换个时间也一样的助手报错之后多久再试（不走传输退避） */
  slowRetryMs: number;
  /** 一条会话的推送被确定性地拒了之后隔离多久 */
  rejectRetryMs: number;
  /** 一轮最多传这么多字节的产出文件，剩下的留到下一轮 */
  filesBytesPerRun: number;
}

function defaultMirrorTuning(platform: NodeJS.Platform = process.platform): MirrorTuning {
  const win = platform === "win32"; // 没有 ssh 连接复用：每次推送一次完整握手，合并窗口放大
  return {
    debounceMs: win ? 3000 : 1500,
    maxDelayMs: win ? 8000 : 5000,
    heartbeatMs: Math.floor(MIRROR_OWNER_ONLINE_MS / 2.5), // 读者 150 秒没见心跳算主人不在线：每分钟一次，丢一两次也不误判
    reconcileMs: 10 * 60_000,
    backoffMs: [5000, 15_000, 60_000],
    pushBytes: 4 * 1024 * 1024,
    pushTimeoutMs: 120_000,
    maxPushesPerRun: 40,
    slowRetryMs: 10 * 60_000,
    rejectRetryMs: 60 * 60_000,
    filesBytesPerRun: 64 * 1024 * 1024,
  };
}

interface MirrorServiceDeps {
  configPath: string;
  sessions: MirrorSessionSource;
  hasLocalWorkspace: (id: string) => Promise<boolean>;
  clientVersion: string;
  exec?: SshExecutor;
  /** 随推送 / 心跳写进 link.json 的 running */
  running?: () => readonly string[];
  /** 一条会话的产出文件（mirror-files.ts 的 localOutputs）；不给 = 不传产出 */
  outputs?: ((meta: SessionMeta) => Promise<LocalOutput[]>) | null;
  /** 这条会话的日志读得出、却一条完整的记录都没有（mirror-files.ts 的 blankLogOf）；不给 = 不问 */
  logBlank?: ((id: string, rewritten: boolean) => Promise<boolean>) | null;
  /** 不给 = openOnSend 什么都不记 */
  writer?: MirrorSessionWriter | null;
  /** 不给 = 不收挪开的评论、不请助手放回 */
  comments?: MirrorComments | null;
  /**
   * 删离开共享的副本之前，助手回的这几条副本上的全部评论（comment-collect 的 notes）交给它存进本机，回重新读盘确认在本机的 id；
   * 它抛错、或有一条没确认 = 没存下，副本不删。不给 = 不收回、直接删（老的做法）
   */
  takeBack?: ((link: RemoteLinkConfig, notes: unknown[]) => Promise<ReadonlySet<string>>) | null;
  /** openOnSend 把特意打开的会话改回不留在本地，前后各调一次，同 session:set-keep-local（评论跟着会话走）；它失败不拦改动 */
  onKeepLocal?: (id: string, keepLocal: boolean, phase: "before" | "after") => Promise<void>;
  onChange?: (views: CloudLinkView[]) => void;
  now?: () => number;
  timers?: MirrorTimers;
  tuning?: Partial<MirrorTuning>;
  /** 关着时不上传、不排定时器；开回来从对账接着传。不给 = 一直开着 */
  interconnect?: InterconnectSwitch;
}

interface CloudCopy {
  generation: number;
  bytes: number;
  source: MirrorSource;
  title: string;
  archived: boolean;
  chat: boolean;
  referred: boolean;
}

interface Staging {
  handle: FileHandle;
  size: number;
  offset: number;
  partBytes: number;
  /** 本地日志 [0, 4096) 与已读部分的最后 4096 字节（算锚点） */
  head: Buffer;
  tail: Buffer;
  generation: number;
  /** 换代开始时那边的副本记着的本机字节数 */
  copied: number;
  /** 空日志也要先 stage 一个空的暂存文件，commit 才有东西可改名 */
  started: boolean;
}

interface LinkRuntime {
  link: RemoteLinkConfig;
  computerName: string;
  /** null = 不知道（还没对过账 / 上次失败了），下一次运行先 mirror-state */
  cloud: Map<string, CloudCopy> | null;
  reconcileAt: number;
  dirty: Set<string>;
  regenerate: Set<string>;
  /**
   * 它们的副本可能已在互联电脑上提交、回执还没处理（cloud 里还没有）：这时被迁出 / 删掉，
   * 标脏不能只看 cloud，不然这一轮落下的副本要等到下一次对账才删
   */
  uploading: Set<string>;
  staging: Map<string, Staging>;
  /**
   * null = 这条关联不用扫或已扫完记上了；否则是这次清扫标了要换代的会话，
   * 它们都换完且一轮同步成功，就把 transformRev 记进 remote.json
   */
  sweep: Set<string> | null;
  /** 扫完到记上之间不重复扫；失败重试也不重扫，regenerate 里记着要换的 */
  swept: boolean;
  /** 扫的时候本地日志不在、没扫成的副本：每次对账再扫，它们还在云端就不记 transformRev */
  unscanned: Set<string>;
  /** → 到什么时候之前不再试 */
  rejected: Map<string, number>;
  /**
   * 本机日志在却读不出来、这一轮跳过的会话 → 到什么时候再放回 dirty（放回之后、读成之前是 Infinity：还在里面就不再记日志）。
   * 不算待同步、不留 staging；到点后下一次运行（心跳、别的改动、对账、立即同步都算）再试，不在一份锁着的文件上空转
   */
  unreadableLogs: Map<string, number>;
  /** 有产出这一轮读不出来 / 没传成而沿用旧项（或没进 index）的会话 → 到什么时候再放回 filesDirty；同 unreadableLogs 的节奏（retryLater / dueAgain） */
  unreadableOutputs: Map<string, number>;
  /** 互联电脑上每条副本的产出 index（mirror-state 带回来的）；null 同 cloud */
  cloudFiles: Map<string, MirrorFilesIndex>;
  /** 产出要再对一次账的会话 */
  filesDirty: Set<string>;
  restored: Set<string>;
  /** 互联电脑上整个关联真的删掉了（mirror-unlink 成功）；只有它让停止共享回 deleted */
  unlinked: boolean;
  /** 不知道用户停没停过它（停止共享的记录读不出来）：不传，等用户确认或停止共享。每次 start 按当时的配置与意图重算（deriveLink） */
  paused: boolean;
  /** 上一轮读不出配置：它推出来的暂停、停止共享都不作数，等 start 读得出配置、按 deriveLink 重推之前一次助手都不调 */
  underived: boolean;
  /** 云端副本 id → 因为它们（本机 meta 读不出来的会话）才没收回：它们可能就是引用它的那条 */
  heldBy: Map<string, Set<string>>;
  /** 产出 index 里有项只因为有读不出 meta 的会话（可能是它的子会话）才留着的副本 */
  filesHeld: Set<string>;
  state: CloudLinkState;
  failure: CloudLinkFailure | null;
  /** 上一次失败只是还没轮到：连不上，或队友正在写评论（很快再收一次）。停止共享在等时这一行照旧说等连上 */
  waiting: boolean;
  syncedAt: number | null;
  failures: number;
  slow: boolean;
  /** 这一轮有离开共享的副本因为队友一直在写评论没删成：会话留在 dirty，过一会儿再试，不算关联出错 */
  commentsBusy: boolean;
  /** 上一次记进日志的本机失败：同一个失败重试多少次也只记一次 */
  loggedFailure: string | null;
  alive: boolean;
  timer: unknown;
  timerKind: "debounce" | "backoff" | "heartbeat" | null;
  firstDirtyAt: number | null;
  inFlight: Promise<void> | null;
  again: boolean;
  disposed: boolean;
}

/** mirrorLine 改了「哪些内容不上传」就加一。 */
const MIRROR_TRANSFORM_REV = 3;

/** null = 本地日志此刻不在或读不出来（系统报的任何读错），扫不了：这一条留到下一轮再扫。程序错照抛 */
async function logReadsOtherSession(path: string, bytes: number): Promise<boolean | null> {
  if (bytes <= 0) return false;
  let stream: Awaited<ReturnType<typeof streamOf>>;
  try {
    const file = await openRegularFile(path);
    if (isEmptiedLog(file.size, bytes)) {
      await file.handle.close();
      return null;
    }
    stream = await streamOf(path, file, { start: 0, end: bytes - 1, encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (readsOtherSession(line)) {
        lines.close();
        stream.destroy();
        return true;
      }
    }
    return false;
  } catch (error) {
    if (ioErrorCode(error) === null) throw error;
    return null;
  }
}

interface PushItem {
  sessionId: string;
  op: "append" | "stage" | "commit" | "meta";
  expect: { generation: number; bytes?: number; partBytes?: number };
  length: number;
  sha256: string;
  source?: MirrorSource;
  title?: string;
  createdAt?: number;
  /** 只有 true 才带；缺席 = 没归档 */
  archived?: true;
  /** 只有聊天才带 */
  kind?: "chat";
  /** 只有经引用传的才带 */
  referred?: true;
}

interface Step {
  item: PushItem;
  data: Buffer;
  commit: (result: PushResult) => Promise<void>;
  discard: () => Promise<void>;
}

interface PushResult {
  sessionId: string;
  ok: boolean;
  code: string | null;
  meta: CloudCopy | null;
  partBytes: number;
}

const ANCHOR_WINDOW = 4096;
const MAX_CONFLICTS = 3;
/** 助手的上限是 500 */
const REMOVE_BATCH = 100;
const STOP_WAIT_MS = 3000;

class RunAborted extends Error {}

/** 本机这边不让删、不让传的理由（评论没落到本机盘上、会话的记录读不出来、remote.json 读不出来） */
class LocalStateError extends Error {
  readonly localCause: CloudLocalCause;
  constructor(localCause: CloudLocalCause, message: string) {
    super(message);
    this.localCause = localCause;
  }
}

class NotLinked extends Error {}

/** remote.json 记不下停止共享时，记在它旁边的这份里 */
const UNLINK_INTENTS_FILE = "remote-unlinks.json";

interface UnlinkIntent {
  localWorkspaceId: string;
  at: number;
}

/** 停止共享时 remote.json 里已经没有这条（文件不在、这条读不出来）：整条关联记在意图里，配置读得出来时补回去、删掉那边的副本 */
interface LostLink {
  at: number;
  link: RemoteLinkConfig;
  /** 记下时那台电脑的名字：remote.json 不在时那一行照样叫得出它；老记录没有，退到电脑 id */
  computerName?: string;
  /** 没共享成就撤回的那条：界面已经说了没共享，补回去删之前不出一行 */
  abandoned?: true;
}

/**
 * unsureUntil 不为 null = 这份记录坏过 / 读不出来过：这一刻之前共享上的关联里可能有用户停过、却已认不出来的，
 * 一律暂停，直到用户确认（立即同步，记进 resumedAt）或停止共享。
 * links 存在单独的键里（items 的写法不变）：旧版重建这份文件时丢掉它，只剩按 localWorkspaceId 认的 items
 */
interface UnlinkIntents {
  items: UnlinkIntent[];
  unsureUntil: number | null;
  links: LostLink[];
}

function parseLostLinks(value: Record<string, unknown> | null): LostLink[] {
  const raw: unknown = value?.["links"];
  return (Array.isArray(raw) ? raw : []).flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const at: unknown = Reflect.get(entry, "at");
    const link = parseLink(Reflect.get(entry, "link"), null, new Set());
    const name: unknown = Reflect.get(entry, "computerName");
    const named = typeof name === "string" && name.trim() !== "" && name.length <= 200 ? { computerName: name } : {};
    const abandoned = Reflect.get(entry, "abandoned") === true ? { abandoned: true as const } : {};
    return typeof at === "number" && Number.isFinite(at) && link !== null ? [{ at, link: { ...link, pendingUnlink: true }, ...named, ...abandoned }] : [];
  });
}

/** 同 config.ts 的 serializeRemoteConfig 里一条关联的样子 */
function lostLinkBody(lost: LostLink): Record<string, unknown> {
  const { link } = lost;
  return {
    at: lost.at,
    ...(lost.computerName === undefined ? {} : { computerName: lost.computerName }),
    ...(lost.abandoned === true ? { abandoned: true } : {}),
    link: {
      linkId: link.linkId,
      localWorkspaceId: link.localWorkspaceId,
      computerId: link.computerId,
      cloudWorkspaceId: link.cloudWorkspaceId,
      cloudWorkspaceName: link.cloudWorkspaceName,
      ownerId: link.ownerId,
      linkedAt: link.linkedAt,
      ...(link.transformRev === undefined ? {} : { transformRev: link.transformRev }),
      ...(link.resumedAt === undefined ? {} : { resumedAt: link.resumedAt }),
    },
  };
}

/**
 * 一条关联此刻能做什么，只从配置里的这一条与停止共享的意图推出来：start 对新建的与已有的运行时都用它。
 * 意图停了它 → pending-unlink；那份意图坏过、这条是那之前共享上的 → 暂停
 */
function deriveLink(link: RemoteLinkConfig, intents: UnlinkIntents): { link: RemoteLinkConfig; paused: boolean } {
  const stopping = !link.pendingUnlink && intents.items.some((intent) => stopsLink(intent, link));
  return { link: stopping ? { ...link, pendingUnlink: true } : link, paused: intents.unsureUntil !== null && sharedSince(link) <= intents.unsureUntil };
}

/** 意图按这条关联最后一次（重新）开始共享的时刻比：那之前记下的停止共享才算它的 */
function sharedSince(link: RemoteLinkConfig): number {
  return Math.max(link.linkedAt, link.resumedAt ?? 0);
}

function stopsLink(intent: UnlinkIntent, link: RemoteLinkConfig): boolean {
  return intent.localWorkspaceId === link.localWorkspaceId && sharedSince(link) <= intent.at;
}

/** 坏掉的那份里还认得出的几条（写的时候就是这个键序） */
function salvageUnlinkIntents(text: string): UnlinkIntent[] {
  const found: UnlinkIntent[] = [];
  for (const match of text.matchAll(/\{\s*"localWorkspaceId"\s*:\s*"([^"\\]{1,200})"\s*,\s*"at"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*\}/g)) {
    const at = Number(match[2]);
    if (match[1] !== undefined && Number.isFinite(at)) found.push({ localWorkspaceId: match[1], at });
  }
  return found;
}

function parseUnlinkIntents(value: Record<string, unknown> | null): UnlinkIntent[] {
  const items: unknown = value?.["items"];
  return (Array.isArray(items) ? items : []).flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const id: unknown = Reflect.get(item, "localWorkspaceId");
    const at: unknown = Reflect.get(item, "at");
    return typeof id === "string" && typeof at === "number" && Number.isFinite(at) ? [{ localWorkspaceId: id, at }] : [];
  });
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

/** 日志是 0 字节、那边的副本却有内容：同读不出来（isUnreadable 认得），这一条先不传、点名、到点再试 */
function emptiedLog(path: string, copied: number): Error {
  return Object.assign(new Error(`${path} is empty but its copy holds ${String(copied)} bytes`), { code: "EINVAL", syscall: "read", path });
}

/** 日志读得出、有字节，却一条完整的记录都没有，而那边的副本有内容：同读不出来 */
function blankLog(path: string, copied: number): Error {
  return Object.assign(new Error(`${path} holds no complete record but its copy holds ${String(copied)} bytes`), { code: "EINVAL", syscall: "read", path });
}

/** 换代暂存着的那一份（同一个句柄）在原地被截短了：同读不出来，已读的那一截不拿去换代 */
function truncatedWhileStaging(path: string, size: number, staged: number): Error {
  return Object.assign(new Error(`${path} shrank to ${String(size)} bytes while ${String(staged)} bytes of it were being staged`), { code: "EINVAL", syscall: "read", path });
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function anchorOf(head: Buffer, tail: Buffer): string {
  return sha256(Buffer.concat([head, tail]));
}

function copyOf(raw: unknown): CloudCopy | null {
  const meta = parseMirrorSessionMeta(raw);
  return meta === null ? null : { generation: meta.generation, bytes: meta.bytes, source: meta.source, title: meta.title, archived: meta.archived, chat: meta.chat, referred: meta.referred };
}

function parsePushResult(raw: unknown): PushResult | null {
  if (typeof raw !== "object" || raw === null) return null;
  const sessionId = Reflect.get(raw, "sessionId");
  if (typeof sessionId !== "string") return null;
  const code = Reflect.get(raw, "code");
  const partBytes = Reflect.get(raw, "partBytes");
  return {
    sessionId,
    ok: Reflect.get(raw, "ok") === true,
    code: typeof code === "string" ? code : null,
    meta: copyOf(Reflect.get(raw, "meta")),
    partBytes: typeof partBytes === "number" && Number.isSafeInteger(partBytes) && partBytes >= 0 ? partBytes : 0,
  };
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.max(0, length));
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled === buffer.length ? buffer : buffer.subarray(0, filled);
}

/**
 * 一步要么 ≤ limit 字节的最长若干整行，要么恰好是比 limit 长的第一行——一批推送的大小据此有界。
 * 只剩半行回空 Buffer。
 */
async function readLines(handle: FileHandle, position: number, size: number, limit: number): Promise<Buffer> {
  const first = await readAt(handle, position, Math.min(limit, size - position));
  const cut = first.lastIndexOf(0x0a);
  if (cut >= 0) return first.subarray(0, cut + 1);
  let scanned = first.length;
  let chunk = Math.max(1, first.length);
  while (position + scanned < size) {
    const more = await readAt(handle, position + scanned, Math.min(chunk, size - position - scanned));
    if (more.length === 0) break;
    const newline = more.indexOf(0x0a);
    if (newline >= 0) return readAt(handle, position, scanned + newline + 1);
    scanned += more.length;
    chunk *= 2;
  }
  return Buffer.alloc(0);
}

function transformLines(raw: Buffer, chat?: { folder: string | null }): Buffer {
  const out: string[] = [];
  let start = 0;
  for (;;) {
    const end = raw.indexOf(0x0a, start);
    if (end < 0) break;
    const line = mirrorLine(raw.toString("utf8", start, end), chat);
    if (line !== null) out.push(line);
    start = end + 1;
  }
  return Buffer.from(out.join(""), "utf8");
}

/** 缺席 = 没归档 / 不是聊天 / 是工作区里的会话，与云端 meta 同一口径 */
function marksOf(meta: SessionMeta, referred: boolean): { archived?: true; kind?: "chat"; referred?: true } {
  return {
    ...(meta.archived ? { archived: true as const } : {}),
    ...(meta.kind === "chat" ? { kind: "chat" as const } : {}),
    ...(referred ? { referred: true as const } : {}),
  };
}

function lastBytes(previous: Buffer, more: Buffer, max: number): Buffer {
  const joined = previous.length === 0 ? more : Buffer.concat([previous, more]);
  return joined.length <= max ? joined : joined.subarray(joined.length - max);
}

/**
 * 关联级的助手报错：推送遇到它不做逐条隔离，整个关联进 failing。那边一份记录读不出来（unreadableRecordOf，link.json 就是）也算：
 * 整条关联停下、说坏了，不逐条隔离也不丢产出。
 * 其中 not-found（关联目录被删，下次对账按同一个 linkId 重建）与 upload-failed（多半是网络）走传输退避
 */
const LINK_LEVEL_CODES = new Set([
  "not-found",
  "target-missing",
  "no-identity",
  "refused",
  "upload-failed",
  "bad-invocation",
  "unknown-command",
  "bad-output", // 助手没回 JSON / 退出码不对：多半是助手本身坏了或版本不对，不是哪一条会话的事
  "bad-exit",
]);
const TRANSIENT_CODES = new Set(["not-found", "conflict", "upload-failed", "comments-changed"]);

function isRejection(error: unknown): error is HelperCallError {
  return error instanceof HelperCallError && !LINK_LEVEL_CODES.has(error.code) && unreadableRecordOf(error) === null;
}

/** 只有助手明确回的确定性报错走慢重试；本机这边的读盘出错按暂时的处理 */
function isTransient(error: unknown): boolean {
  return !(error instanceof HelperCallError) || TRANSIENT_CODES.has(error.code);
}

function localCauseOf(error: unknown): CloudLocalCause {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 4; at = at.cause, depth += 1) {
    if (at instanceof LocalStateError) return at.localCause;
    if (at instanceof RemoteConfigDamaged) return "config-damaged";
    const code: unknown = Reflect.get(at, "code");
    if (code === "ENOSPC" || code === "EDQUOT") return "no-space";
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "no-permission";
  }
  return "other";
}

/** 不是助手、也不是连接回的错，都出在本机这边 */
function failureOf(error: unknown): CloudLinkFailure {
  const detail = error instanceof Error ? error.message.slice(0, 300) : String(error);
  if (error instanceof HelperTransportError) return { reason: "offline", unreachable: error.unreachable, detail: error.detail };
  if (error instanceof HelperCallError && error.code === "no-identity") return { reason: "no-name", detail: error.message };
  const record = unreadableRecordOf(error);
  if (record !== null) return { reason: "damaged", detail, ...(record.file === null ? {} : { file: record.file }) };
  if (error instanceof HelperCallError) return { reason: "helper", detail };
  return { reason: "local", cause: localCauseOf(error), detail };
}

export class MirrorService {
  private readonly deps: Required<Omit<MirrorServiceDeps, "tuning">> & { tuning: MirrorTuning };
  private readonly runtimes = new Map<string, LinkRuntime>();
  /** ensureHelper 每次要一个 test -f 往返，推送频繁，记住它；助手跑不起来时作废 */
  private readonly helperPaths = new Map<string, string>();
  private lastViewsKey = "";
  /** 在途的 link() 回来也不建 */
  private stopped = false;
  private releasing: Promise<void> = Promise.resolve();
  /** remote.json（或停止共享的意图）此刻读不出来：过一会儿再 start 一次，读得出来时补上意图、接上关联 */
  private startRetry: unknown = null;
  /** remote-unlinks.json 的读改写一个接一个 */
  private intentsChain: Promise<unknown> = Promise.resolve();

  constructor(deps: MirrorServiceDeps) {
    this.deps = {
      ...deps,
      exec: deps.exec ?? createSystemSshExecutor(),
      running: deps.running ?? (() => []),
      outputs: deps.outputs ?? null,
      logBlank: deps.logBlank ?? null,
      writer: deps.writer ?? null,
      comments: deps.comments ?? null,
      takeBack: deps.takeBack ?? null,
      onKeepLocal: deps.onKeepLocal ?? (() => Promise.resolve()),
      onChange: deps.onChange ?? (() => undefined),
      now: deps.now ?? (() => Date.now()),
      timers: deps.timers ?? { set: (run, ms) => setTimeout(run, ms).unref(), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
      tuning: { ...defaultMirrorTuning(), ...deps.tuning },
      interconnect: deps.interconnect ?? ALWAYS_ON,
    };
    this.deps.interconnect.onChange((on) => {
      if (on) void this.start().catch((error: unknown) => console.error("[mirror] 打开互联后接着上传失败", error));
      else void this.release();
    });
  }

  async start(): Promise<void> {
    // 刚关又开：等关的那次放完（在飞的那次落地），新的运行时才接手，不与旧的同时传
    await this.releasing;
    if (this.stopped || !this.deps.interconnect.on()) return;
    const intents = await this.applyUnlinkIntents();
    let read: Awaited<ReturnType<typeof readRemoteConfigState>>;
    try {
      read = await readRemoteConfigState(this.deps.configPath);
    } catch (error) {
      console.warn("[mirror] remote.json 读不出来，共享这次不接上，过一会儿再试", error);
      this.retryStartLater();
      return;
    }
    if (this.stopped || !this.deps.interconnect.on()) return;
    if (read.state !== "ok") {
      // 坏了，或共享着 / 记着停止共享的时候不见了：不知道有哪些共享，什么都不传、不删、不改已有的运行时；读得出来的那几条照样列出来，
      // 那一行说本机的设置读不出来（它们的 run 在调助手之前就停在这里）。不在、又什么都没有 = 没开这个功能
      if (read.state === "missing" && this.runtimes.size === 0 && intents.items.length === 0 && intents.links.length === 0) return;
      this.noteConfigProblem(read);
      this.retryStartLater();
      const partial = read.state === "damaged" ? read.partial : { hosts: [], links: [] };
      for (const link of partial.links) {
        if (this.runtimes.has(link.localWorkspaceId)) continue;
        const derived = deriveLink(link, intents);
        const rt = this.addRuntime(derived.link, partial);
        rt.paused = derived.paused;
        this.schedule(rt, 0);
      }
      for (const lost of intents.links) {
        if (lost.abandoned === true || this.runtimes.has(lost.link.localWorkspaceId)) continue;
        const rt = this.addRuntime({ ...lost.link, pendingUnlink: true }, partial);
        if (lost.computerName !== undefined && !partial.hosts.some((host) => host.id === lost.link.computerId)) rt.computerName = lost.computerName;
        this.schedule(rt, 0);
      }
      this.emit();
      return;
    }
    this.configProblem = null;
    // 记着的停止共享在等它那台电脑回到名单里：加电脑不会叫 start，自己隔一阵再看
    if (intents.links.length > 0) this.retryStartLater();
    const config = read.config;
    for (const link of config.links) {
      const derived = deriveLink(link, intents);
      const rt = this.runtimes.get(link.localWorkspaceId);
      if (rt === undefined) {
        const fresh = this.addRuntime(derived.link, config);
        fresh.paused = derived.paused;
        this.schedule(fresh, 0);
        continue;
      }
      // 换了一条关联（同一个工作区又共享了一次）：旧的那个运行时下一轮按配置收摊，再 start 时接上新的
      if (rt.link.linkId !== link.linkId) continue;
      const before = { paused: rt.paused, pending: rt.link.pendingUnlink };
      rt.link = { ...rt.link, ...derived.link, pendingUnlink: rt.link.pendingUnlink || derived.link.pendingUnlink };
      rt.computerName = config.hosts.find((host) => host.id === link.computerId)?.name ?? rt.computerName;
      rt.paused = derived.paused;
      if (rt.underived) {
        rt.underived = false;
        this.schedule(rt, 0);
      }
      if (!before.pending && rt.link.pendingUnlink) {
        rt.dirty.clear();
        rt.regenerate.clear();
      }
      if (before.paused !== rt.paused || before.pending !== rt.link.pendingUnlink) this.schedule(rt, 0);
    }
    this.emit();
  }

  /** 位置被占着、先不补回去的停止共享：每条只记一次日志 */
  private readonly slotTakenNoted = new Set<string>();

  /** 上一次记进日志的配置问题：同一个问题每 60 秒重试一次也只说一次 */
  private configProblem: string | null = null;

  private noteConfigProblem(read: Exclude<RemoteConfigState, { state: "ok" }>): void {
    const key = read.state === "missing" ? "missing" : (read.unopened ?? read.keptAs ?? "entries");
    if (this.configProblem === key) return;
    this.configProblem = key;
    const what =
      read.state === "missing"
        ? "不在了（共享着或记着停止共享的时候）"
        : read.unopened !== undefined
          ? `在却打不开（${read.unopened}）`
          : read.keptAs === null
            ? "里有读不出来的条目"
          : `不是一份能读的 JSON（原样留着，副本在 ${read.keptAs}）`;
    console.warn(`[mirror] ${this.deps.configPath} ${what}：共享一律不传不删，修好之后自动接上`);
  }

  private retryStartLater(): void {
    if (this.startRetry !== null || this.stopped || !this.deps.interconnect.on()) return;
    this.startRetry = this.deps.timers.set(() => {
      this.startRetry = null;
      void this.start().catch((error: unknown) => console.error("[mirror] 重读 remote.json 后接着上传失败", error));
    }, this.deps.tuning.backoffMs.at(-1) ?? 60_000);
  }

  /** 卡住的 ssh 不拖住退出：最多等 3 秒，它自己的超时会收掉 */
  async stop(): Promise<void> {
    this.stopped = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.release(), new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS)))]);
    clearTimeout(timer);
  }

  /**
   * 放下所有关联的运行时（关联记录留在 remote.json 里）：不再排、不再传。releasing 一直等到在飞的那几次真的落地，
   * 连同之前几次还没放完的：一条关联同一时刻只有一个上传者
   */
  private release(): Promise<void> {
    const before = this.releasing;
    if (this.startRetry !== null) this.deps.timers.clear(this.startRetry);
    this.startRetry = null;
    const released = (async (): Promise<void> => {
      const inFlight: Promise<void>[] = [];
      for (const rt of [...this.runtimes.values()]) {
        if (rt.inFlight !== null) inFlight.push(rt.inFlight);
        await this.dispose(rt);
      }
      await Promise.allSettled([before, ...inFlight]);
    })();
    this.releasing = released;
    return released;
  }

  onRecordAppended(id: string): void {
    this.touch(id, false);
  }

  onLogSeeded(id: string): void {
    this.touch(id, false);
  }

  onLogReplaced(id: string): void {
    this.touch(id, true);
  }

  onMetaWritten(id: string): void {
    this.touch(id, false);
  }

  onRemoved(id: string): void {
    const key = sessionLinkKey(id);
    const single = this.runtimes.get(key);
    if (single === undefined || !single.link.pendingUnlink) void this.unlinkRemoved(id, key);
    this.touch(id, false);
  }

  /** 单独共享的会话删掉了：关联整个删掉（同停止共享，连不上就等连上再删）。只认盘上确实没有了 */
  private async unlinkRemoved(id: string, key: string): Promise<void> {
    if ((await this.sessionPresence(id).catch(() => "unreadable" as const)) !== "gone") return;
    await this.unlink({ localWorkspaceId: key }).catch((error: unknown) => console.error(`[mirror] 删掉的会话 ${id} 没能停止共享`, error));
  }

  onPhase(id: string): void {
    if (this.runtimes.size === 0) return;
    for (const rt of this.targetsOf(this.deps.sessions.indexedMeta(id))) {
      rt.alive = true;
      this.schedule(rt);
    }
  }

  /**
   * 它曾在别的关联的云端副本里（迁出 / 删了）→ 那个关联也标脏，运行时把副本删掉。
   * 它引用开给同伴的会话跟着变（新引用了一条、它自己换了关联 / 留在本地了）→ 那些会话也标脏
   */
  private touch(id: string, replaced: boolean): void {
    if (this.runtimes.size === 0) return;
    const affected = this.noteRefs(id);
    this.touchOne(id, replaced);
    for (const ref of affected) this.touchOne(ref, false);
  }

  private touchOne(id: string, replaced: boolean): void {
    const targets = this.targetsOf(this.deps.sessions.indexedMeta(id));
    for (const rt of this.runtimes.values()) {
      if (rt.link.pendingUnlink) continue;
      if (targets.has(rt) || rt.cloud?.has(id) === true || rt.staging.has(id) || rt.uploading.has(id)) {
        rt.dirty.add(id);
        if (replaced && targets.has(rt)) {
          rt.regenerate.add(id);
          rt.rejected.delete(id); // 整份换了：被拒的那份内容不在了，再试
        }
        this.schedule(rt);
      }
    }
  }

  /** 引用者 → 它记着的 openedRefs 与它当时所在的关联（ownLinks 的 linkId，排好序拼起来）；被引用者 → 引用它的会话 */
  private readonly refsOf = new Map<string, { refs: readonly string[]; links: string }>();
  private readonly referrers = new Map<string, Set<string>>();
  private lastUnreadable: ReadonlySet<string> = new Set();

  /** 记下这条会话现在的 openedRefs；回要重算去向的被引用会话（引用变了的，或引用者换了关联的全部） */
  private noteRefs(id: string): Set<string> {
    const meta = this.deps.sessions.indexedMeta(id);
    const refs = meta?.openedRefs ?? [];
    const links = [...this.ownLinks(meta)].map((rt) => rt.link.linkId).sort().join(" ");
    const before = this.refsOf.get(id);
    const affected = new Set<string>();
    if (before === undefined && refs.length === 0) return affected;
    const previous = before?.refs ?? [];
    for (const ref of previous) if (!refs.includes(ref)) this.referrers.get(ref)?.delete(id);
    for (const ref of refs) {
      const set = this.referrers.get(ref) ?? new Set<string>();
      set.add(id);
      this.referrers.set(ref, set);
    }
    const moved = before !== undefined && before.links !== links;
    for (const ref of new Set([...previous, ...refs])) {
      if (moved || !previous.includes(ref) || !refs.includes(ref)) affected.add(ref);
    }
    if (refs.length === 0) this.refsOf.delete(id);
    else this.refsOf.set(id, { refs, links });
    return affected;
  }

  /**
   * 这条会话的副本该在哪几条关联里：它自己归的那些（ownLinks），加上引用开给同伴、本身又在上传的会话所在的那些
   * （shared/cloud-mirror.ts 的 referredByLink，同一个判定）
   */
  private targetsOf(meta: SessionMeta | undefined): Set<LinkRuntime> {
    const out = new Set<LinkRuntime>();
    if (meta === undefined) return out;
    for (const own of this.ownLinks(meta)) out.add(own);
    for (const entry of meta.openedOnLinks ?? []) {
      const rt = [...this.runtimes.values()].find((candidate) => candidate.link.linkId === entry.linkId && !candidate.link.pendingUnlink);
      if (rt !== undefined && isReferableSession(meta, this.referenceLinks())) out.add(rt);
    }
    const referrers = this.referrers.get(meta.id);
    if (referrers === undefined || referrers.size === 0 || !isReferableSession(meta, this.referenceLinks())) return out;
    for (const referrerId of referrers) {
      const referrer = this.deps.sessions.indexedMeta(referrerId);
      if (referrer?.openedRefs?.includes(meta.id) !== true) continue;
      for (const rt of this.ownLinks(referrer)) out.add(rt);
    }
    return out;
  }

  private referenceLinks(): CopyLink[] {
    return [...this.runtimes.values()].map((rt) => ({
      localWorkspaceId: rt.link.localWorkspaceId,
      linkId: rt.link.linkId,
      computerId: rt.link.computerId,
      cloudWorkspaceId: rt.link.cloudWorkspaceId,
      pendingUnlink: rt.link.pendingUnlink,
    }));
  }

  /** 这条会话自己归的关联：shared/cloud-mirror.ts 的 copyLinksOf，界面与评论同一条 */
  private ownLinks(meta: SessionMeta | undefined): Set<LinkRuntime> {
    if (meta === undefined) return new Set();
    const links = [...this.runtimes.values()].map((rt) => ({ ...rt.link, rt }));
    return new Set(copyLinksOf(meta, links).map((entry) => entry.rt));
  }

  /**
   * 输入框发送时用户留着「开给队友」的会话：按此刻的 meta 与关联再判一次（openableOnSend），过了的记进写的会话的 openedRefs，
   * 其中原本留在本地的改回不留在本地。回真正记下的
   */
  async openOnSend(writingId: string, ids: readonly string[]): Promise<string[]> {
    const writer = this.deps.writer;
    if (ids.length === 0 || writer === null) return [];
    const metas = await this.deps.sessions.list();
    const links = this.referenceLinks();
    const { open, unkeep } = openableOnSend({ writing: metas.find((meta) => meta.id === writingId) ?? null, ids, links, metas });
    if (open.length === 0) return [];
    await writer.addOpenedRefs(writingId, open);
    for (const id of unkeep) {
      await this.deps.onKeepLocal(id, false, "before").catch(() => undefined);
      await writer.setKeepLocal(id, false);
      await this.deps.onKeepLocal(id, false, "after").catch(() => undefined);
    }
    return open;
  }

  /**
   * 互联电脑上的会话里引用了本机会话、发送时（open）留着「开给队友」：按此刻的 meta 与关联再判一次（linkedOpenOnSend）。
   * 回落账的那一步：回合起来了才调 commit，在被引用那条上记下经哪条关联开、被谁引用，
   * 特意打开的留在本地改回不留在本地（同 openOnSend）。会话不在回 null
   */
  async planOpenOnLinked(input: { computerId: string; referrer: string; id: string; open: boolean }): Promise<{ commit: () => Promise<void> } | null> {
    const metas = await this.deps.sessions.list();
    const target = metas.find((meta) => meta.id === input.id) ?? null;
    if (target === null) return null;
    const writer = this.deps.writer;
    const keep = { commit: () => Promise.resolve() };
    if (writer === null || writer === undefined) return keep;
    const { linkId, unkeep } = linkedOpenOnSend({ target, computerId: input.computerId, links: this.referenceLinks(), metas, open: input.open });
    if (linkId === null) return keep;
    return {
      commit: async () => {
        if (unkeep) {
          await this.deps.onKeepLocal(input.id, false, "before").catch(() => undefined);
          await writer.setKeepLocal(input.id, false);
          await this.deps.onKeepLocal(input.id, false, "after").catch(() => undefined);
        }
        await writer.addOpenedOnLink(input.id, linkId, input.referrer);
      },
    };
  }

  async links(): Promise<CloudLinkView[]> {
    const config = await loadRemoteConfig(this.deps.configPath).catch(() => null);
    for (const rt of this.runtimes.values()) {
      const host = config?.hosts.find((candidate) => candidate.id === rt.link.computerId);
      if (host !== undefined) rt.computerName = host.name;
    }
    return this.views();
  }

  async link(args: CloudLinkArgs): Promise<CloudLinkResult> {
    if (this.runtimes.has(args.localWorkspaceId)) {
      return { ok: false, failure: "already-linked", detail: "this workspace is already shared (or still being unshared)" };
    }
    const sessionId = sessionOfLinkKey(args.localWorkspaceId);
    if (sessionId !== null) {
      const problem = await this.singleProblem(sessionId);
      if (problem !== null) return { ok: false, failure: "not-found", detail: problem };
    } else if (!(await this.deps.hasLocalWorkspace(args.localWorkspaceId))) {
      return { ok: false, failure: "not-found", detail: `no local workspace ${args.localWorkspaceId}` };
    }
    const read = await readRemoteConfigState(this.deps.configPath);
    if (read.state === "damaged") return { ok: false, failure: "config-damaged", detail: `${this.deps.configPath} can't be read; nothing was shared` };
    const host = read.state === "ok" ? read.config.hosts.find((candidate) => candidate.id === args.computerId) : undefined;
    if (host === undefined) return { ok: false, failure: "not-found", detail: `no linked computer with id ${args.computerId}` };
    if (host.me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host.name} yet` };
    const linkId = `lk-${randomBytes(8).toString("hex")}`;
    let workspaceName = "";
    try {
      const data = await this.call(null, host, "mirror-link", {
        linkId,
        cloudWorkspaceId: args.cloudWorkspaceId,
        identityId: host.me.id,
        client: { name: "orbita", version: this.deps.clientVersion },
      });
      const name = typeof data === "object" && data !== null ? Reflect.get(data, "workspaceName") : null;
      workspaceName = typeof name === "string" ? name : "";
      if (parseMirrorLink(typeof data === "object" && data !== null ? Reflect.get(data, "link") : null) === null) {
        await this.withdrawNewLink(host, { linkId, ownerId: host.me.id });
        return { ok: false, failure: "invalid", detail: "mirror-link returned an unexpected shape" };
      }
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
      if (error instanceof HelperCallError && error.code === "no-identity") return { ok: false, failure: "no-name", detail: error.message };
      if (error instanceof HelperCallError && error.code === "unknown-workspace") return { ok: false, failure: "unknown-workspace", detail: error.message };
      return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
    }
    const link: RemoteLinkConfig = {
      linkId,
      localWorkspaceId: args.localWorkspaceId,
      computerId: host.id,
      cloudWorkspaceId: args.cloudWorkspaceId,
      cloudWorkspaceName: workspaceName,
      ownerId: host.me.id,
      linkedAt: this.deps.now(),
      pendingUnlink: false,
      // 新关联：云端还什么都没有，没有老版本改写的副本要扫
      transformRev: MIRROR_TRANSFORM_REV,
    };
    // 共享没成就什么都不留：本机记不下关联，互联电脑上刚建的那个空关联当场删掉
    let next: RemoteConfig;
    try {
      next = await mutateRemoteConfig(this.deps.configPath, (current) => ({
        ...current,
        links: [...current.links.filter((existing) => existing.localWorkspaceId !== link.localWorkspaceId), link],
      }));
    } catch (error) {
      await this.withdrawNewLink(host, link);
      return { ok: false, failure: "invalid", detail: `could not record the share on this computer: ${error instanceof Error ? error.message : String(error)}` };
    }
    // 留在本地放在最后改：改不成，关联记成停止共享（由运行时去删，连不上就等着），会话仍留在本地
    if (sessionId !== null) {
      const problem = await this.unkeepForShare(sessionId);
      if (problem !== null) {
        await this.abandonLink(host, link);
        return { ok: false, failure: "invalid", detail: problem };
      }
    }
    // 正在退出 / 互联刚关：关联记下了，下次启动（或开回来）从对账开始
    if (this.stopped || !this.deps.interconnect.on()) return { ok: true };
    const rt = this.addRuntime(link, next);
    rt.cloud = new Map();
    rt.reconcileAt = this.deps.now();
    const all = await this.deps.sessions.list();
    for (const meta of all) this.noteRefs(meta.id);
    for (const meta of all) {
      if (this.targetsOf(meta).has(rt)) rt.dirty.add(meta.id);
    }
    this.emit();
    this.schedule(rt, 0);
    return { ok: true };
  }

  /** 刚建、还没传过任何东西的关联在互联电脑上删掉；删不成只记日志：那里只有一个没有副本的空关联 */
  private async withdrawNewLink(host: RemoteHostConfig, link: Pick<RemoteLinkConfig, "linkId" | "ownerId">): Promise<void> {
    try {
      await this.call(null, host, "mirror-unlink", { linkId: link.linkId, identityId: link.ownerId, known: [] });
    } catch (error) {
      console.warn(`[mirror] 没共享成，互联电脑上刚建的空关联 ${link.linkId} 没删掉（${error instanceof Error ? error.message : String(error)}）`);
    }
  }

  /** remote.json 记不成停止共享时，它里面留着的是一条照常共享的关联：只有 remote-unlinks.json 里的意图能拦住下次 start 把它接上 */
  private async abandonLink(host: RemoteHostConfig, link: RemoteLinkConfig): Promise<void> {
    const next = await this.withIntents(async (): Promise<RemoteConfig | null> => {
      try {
        return await updateRemoteLink(this.deps.configPath, link.linkId, (existing) => ({ ...existing, pendingUnlink: true }));
      } catch (error) {
        console.warn(`[mirror] 没共享成的关联 ${link.linkId} 记不成停止共享（${error instanceof Error ? error.message : String(error)}），记在 ${this.intentsPath()}`);
        await this.recordUnlinkIntent(link.localWorkspaceId, { link, computerName: host.name, abandoned: true }).catch((intentError: unknown) =>
          console.error(`[mirror] 没共享成的关联 ${link.linkId} 在 ${this.intentsPath()} 也记不下，下次启动会把它当照常共享接上`, intentError),
        );
        return null;
      }
    });
    if (next === null) {
      await this.withdrawNewLink(host, link);
      this.retryStartLater();
      return;
    }
    if (this.stopped || !this.deps.interconnect.on() || this.runtimes.has(link.localWorkspaceId)) return;
    const rt = this.addRuntime({ ...link, pendingUnlink: true }, next);
    this.emit();
    this.schedule(rt, 0);
  }

  /** 单独共享一条留在本地的会话是特意打开它（同 openOnSend）：改回不留在本地。回 null = 好了；改不了回原因，不共享 */
  private async unkeepForShare(sessionId: string): Promise<string | null> {
    const writer = this.deps.writer;
    const meta = this.deps.sessions.indexedMeta(sessionId) ?? (await this.deps.sessions.readMeta(sessionId).catch(() => null));
    if (writer === null || meta?.keepLocal !== true) return null;
    try {
      await this.deps.onKeepLocal(sessionId, false, "before").catch(() => undefined);
      await writer.setKeepLocal(sessionId, false);
      await this.deps.onKeepLocal(sessionId, false, "after").catch(() => undefined);
      return null;
    } catch (error) {
      return `could not turn off keep-local: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** 单独共享一条会话之前：它在、能单独成一份副本、此刻没有副本在别的关联里（随所在的工作区、或放进的工作区共享着） */
  private async singleProblem(sessionId: string): Promise<string | null> {
    const meta = (await this.deps.sessions.list()).find((candidate) => candidate.id === sessionId);
    if (meta === undefined) return `no local session ${sessionId}`;
    if (!isStandaloneSession(meta)) return "only a root session can be shared on its own";
    if (this.ownLinks(meta).size > 0) return "this session is already shared with its workspace";
    return null;
  }

  /** deleted 只在互联电脑上真的删掉了时为 true；别的（连不上、那台回错、本机记不下而记在旁边）都是 false，之后再删 */
  async unlink(args: CloudUnlinkArgs): Promise<CloudUnlinkResult> {
    const rt = this.runtimes.get(args.localWorkspaceId);
    if (rt === undefined) return this.unlinkWithoutRuntime(args.localWorkspaceId);
    if (!rt.link.pendingUnlink) {
      // 先记下再改内存：remote.json 记不下就记进旁边的意图；两处都记不下才抛，什么都没动
      await this.markUnlink(rt.link, rt.computerName);
      rt.link = { ...rt.link, pendingUnlink: true };
      rt.dirty.clear();
      rt.regenerate.clear();
      this.emit();
    }
    // 在飞的推送先让它落完（它落下的东西随整个关联一起删），再删
    await this.runNow(rt);
    return { ok: true, deleted: rt.unlinked };
  }

  /** remote.json 里没有这条（不见了、这条读不出来）或写不进：整条关联记进意图，读得出来时补回去再删 */
  private markUnlink(link: RemoteLinkConfig, computerName: string): Promise<void> {
    return this.withIntents(async () => {
      try {
        await updateRemoteLink(this.deps.configPath, link.linkId, (current) => ({ ...current, pendingUnlink: true }));
      } catch (error) {
        await this.recordUnlinkIntent(link.localWorkspaceId, { link, computerName });
        console.warn(`[mirror] remote.json 记不下停止共享（${error instanceof Error ? error.message : String(error)}），记在 ${this.intentsPath()}，读得出来时补上`);
        this.retryStartLater();
      }
    });
  }

  /**
   * 没有运行时（互联关着、remote.json 读不出来、还没接上）：在 remote.json 里记下要删，由运行时去删。remote.json 读不出、
   * 写不进（坏了、没权限、盘满）时记进旁边的 remote-unlinks.json，start 读得出 remote.json 时先把它补记进去；那份也记不下才抛。
   * 读得出的 remote.json 里没有这条共享、也没记着它 = 本来就没共享；remote.json 不在同读不出来，记下。
   * 记下的意图按工作区 id 与此刻：只停这一刻之前共享上的那条（stopsLink），之后再共享的同一个工作区不受它管
   */
  private async unlinkWithoutRuntime(localWorkspaceId: string): Promise<CloudUnlinkResult> {
    const settled = await this.withIntents(async (): Promise<CloudUnlinkResult | null> => {
      try {
        await updateRemoteLinkWhere(this.deps.configPath, (link) => link.localWorkspaceId === localWorkspaceId, `a share of ${localWorkspaceId}`, (link) => ({ ...link, pendingUnlink: true }));
        return null;
      } catch (error) {
        // 读得出来、里面真没有这条才可能是本来就没共享；文件不在是不知道，同读不出来一样记下
        if (error instanceof LinkNotInConfig && !error.missing) {
          const recorded = await this.readIntents().catch(() => null);
          if (recorded === null || recorded.links.some((lost) => lost.link.localWorkspaceId === localWorkspaceId)) return { ok: true, deleted: false };
          return { ok: true, deleted: true };
        }
        await this.recordUnlinkIntent(localWorkspaceId);
        console.warn(`[mirror] remote.json 记不下停止共享（${error instanceof Error ? error.message : String(error)}），记在 ${this.intentsPath()}，读得出来时补上`);
        this.retryStartLater();
        return { ok: true, deleted: false };
      }
    });
    if (settled !== null) return settled;
    if (this.stopped || !this.deps.interconnect.on()) return { ok: true, deleted: false };
    await this.start();
    const rt = this.runtimes.get(localWorkspaceId);
    if (rt === undefined) return { ok: true, deleted: false };
    await this.runNow(rt);
    return { ok: true, deleted: rt.unlinked };
  }

  private intentsPath(): string {
    return join(dirname(this.deps.configPath), UNLINK_INTENTS_FILE);
  }

  /**
   * remote-unlinks.json 与它指着的 remote.json 里那条一起变：读其中一份来决定写另一份的每一步都在这条链上（链里不再进链）。
   * 读写 remote-unlinks.json 的也只在这条链上
   */
  private withIntents<T>(run: () => Promise<T>): Promise<T> {
    const next = this.intentsChain.then(run, run);
    this.intentsChain = next.catch(() => undefined);
    return next;
  }

  /** 读不出来（权限、是个目录）照抛；坏了的原样留一份在旁边（readStoreFile），里面认得出的几条照样算，坏的那一刻记成 unsureUntil */
  private async readIntents(): Promise<UnlinkIntents> {
    const read = await readStoreFile(this.intentsPath());
    if (read.state === "missing") return { items: [], unsureUntil: null, links: [] };
    if (read.state === "ok") {
      const until: unknown = read.value["unsureUntil"];
      return { items: parseUnlinkIntents(read.value), unsureUntil: typeof until === "number" && Number.isFinite(until) ? until : null, links: parseLostLinks(read.value) };
    }
    const modified = await stat(this.intentsPath()).then((info) => info.mtimeMs, () => this.deps.now());
    const salvaged = Number(/"unsureUntil"\s*:\s*(\d+(?:\.\d+)?)/.exec(read.text)?.[1] ?? 0);
    return { items: salvageUnlinkIntents(read.text), unsureUntil: Math.max(modified, salvaged), links: [] };
  }

  private async writeIntents(intents: UnlinkIntents): Promise<void> {
    if (intents.items.length === 0 && intents.unsureUntil === null && intents.links.length === 0) {
      await rm(this.intentsPath(), { force: true });
      return;
    }
    const body = {
      version: 1,
      items: intents.items,
      ...(intents.unsureUntil === null ? {} : { unsureUntil: intents.unsureUntil }),
      ...(intents.links.length === 0 ? {} : { links: intents.links.map(lostLinkBody) }),
    };
    await writeTextAtomic(this.intentsPath(), `${JSON.stringify(body)}\n`, { mode: 0o600 });
  }

  /** 只在 withIntents 里调 */
  private async recordUnlinkIntent(localWorkspaceId: string, lost?: { link: RemoteLinkConfig; computerName: string; abandoned?: true }): Promise<void> {
    const current = await this.readIntents();
    const at = this.deps.now();
    const items = current.items.filter((item) => item.localWorkspaceId !== localWorkspaceId);
    items.push({ localWorkspaceId, at });
    const links = current.links.filter((each) => each.link.linkId !== lost?.link.linkId);
    if (lost !== undefined) links.push({ at, link: { ...lost.link, pendingUnlink: true }, computerName: lost.computerName, ...(lost.abandoned === true ? { abandoned: true as const } : {}) });
    await this.writeIntents({ items, unsureUntil: current.unsureUntil, links });
  }

  /**
   * 这条关联在互联电脑上删掉了：remote.json 里的那条与记着的停止它的意图在同一步里去掉，补记意图的那一步插不进两者之间。
   * remote.json 里那条去不掉照抛（意图留着）；意图去不掉只记日志（那边已经删了，下次补回去也只是再删一次空的）
   */
  private forgetUnlinked(link: RemoteLinkConfig): Promise<void> {
    return this.withIntents(async () => {
      await updateRemoteLink(this.deps.configPath, link.linkId, () => null).catch((error: unknown) => {
        if (!(error instanceof LinkNotInConfig)) throw error;
      });
      try {
        const current = await this.readIntents();
        const items = current.items.filter((item) => !stopsLink(item, link));
        const links = current.links.filter((lost) => lost.link.linkId !== link.linkId);
        if (items.length === current.items.length && links.length === current.links.length) return;
        await this.writeIntents({ items, unsureUntil: current.unsureUntil, links });
      } catch (error) {
        console.warn(`[mirror] ${this.intentsPath()} 里停止 ${link.linkId} 的意图没去掉，下次启动再补一次（那边已经删了，补了也只是再删一次空的）`, error);
      }
    });
  }

  /**
   * 记在 remote-unlinks.json 里的停止共享补记进 remote.json；那之后才共享的不算。补进去的在那份里也留着，等互联电脑上删掉时
   * 与 remote.json 里那条一起去掉（forgetUnlinked）；remote.json 不在、读不出、记不下就原样留着。回的是还没补进去的。那份读不出来时 unsureUntil 是它最后一次变动的时刻（拿不到就是此刻）：那之前共享上的一律暂停
   */
  private applyUnlinkIntents(): Promise<UnlinkIntents> {
    return this.withIntents(async () => {
      let intents: UnlinkIntents;
      try {
        intents = await this.readIntents();
      } catch (error) {
        console.warn(`[mirror] ${this.intentsPath()} 读不出来，不知道哪些共享已被停止：它们先暂停上传`, error);
        const changed = await stat(this.intentsPath()).then((info) => Math.max(info.mtimeMs, info.ctimeMs), () => this.deps.now());
        return { items: [], unsureUntil: changed, links: [] };
      }
      if (intents.items.length === 0 && intents.links.length === 0) {
        await this.writeIntents(intents).catch(() => undefined);
        return intents;
      }
      // 补不回去的留着：那台互联电脑不在配置里的等它回来，位置被后来的一次共享占着的等那一次停了
      let waiting: LostLink[] = intents.links;
      let standing: LostLink[] = [];
      let stopping: UnlinkIntent[] = [];
      try {
        const read = await readRemoteConfigState(this.deps.configPath);
        if (read.state !== "ok") return intents;
        await mutateRemoteConfig(this.deps.configPath, (current) => {
          const due = (link: RemoteLinkConfig): boolean => intents.items.some((intent) => stopsLink(intent, link));
          const back: RemoteLinkConfig[] = [];
          waiting = [];
          standing = [];
          for (const lost of intents.links) {
            if (current.links.some((link) => link.linkId === lost.link.linkId)) {
              standing.push(lost);
              continue;
            }
            if (!current.hosts.some((host) => host.id === lost.link.computerId)) waiting.push(lost);
            else if (current.links.some((link) => link.localWorkspaceId === lost.link.localWorkspaceId)) {
              waiting.push(lost);
              if (!this.slotTakenNoted.has(lost.link.linkId)) {
                this.slotTakenNoted.add(lost.link.linkId);
                console.warn(`[mirror] 停止共享的 ${lost.link.linkId} 先不补回 remote.json（${lost.link.localWorkspaceId} 又共享着一次）：那一次停了之后再补回去删副本`);
              }
            } else {
              back.push(lost.link);
              standing.push(lost);
            }
          }
          stopping = intents.items.filter((intent) => [...current.links, ...back].some((link) => stopsLink(intent, link)));
          if (!current.links.some(due) && back.length === 0) throw new NotLinked();
          return { ...current, links: [...current.links.map((link) => (due(link) ? { ...link, pendingUnlink: true } : link)), ...back] };
        });
      } catch (error) {
        if (!(error instanceof NotLinked)) {
          console.warn(`[mirror] remote.json 还记不下 ${this.intentsPath()} 里的停止共享，下次再补`, error);
          return intents;
        }
      }
      const kept = new Set(waiting.map((lost) => `${lost.link.localWorkspaceId}\0${String(lost.at)}`));
      const applied = { items: intents.items.filter((item) => kept.has(`${item.localWorkspaceId}\0${String(item.at)}`)), unsureUntil: intents.unsureUntil, links: waiting };
      await this.writeIntents({
        items: intents.items.filter((item) => kept.has(`${item.localWorkspaceId}\0${String(item.at)}`) || stopping.includes(item)),
        unsureUntil: intents.unsureUntil,
        links: [...waiting, ...standing],
      });
      return applied;
    });
  }

  async onWorkspaceRemoved(localWorkspaceId: string): Promise<void> {
    await this.unlink({ localWorkspaceId });
  }

  /** 暂停着的（停止共享的记录读不出来）：这就是用户确认它照常共享，记进 remote.json，重启之后也不再暂停 */
  async syncNow(args: CloudUnlinkArgs): Promise<void> {
    const rt = this.runtimes.get(args.localWorkspaceId);
    if (rt === undefined) return;
    if (rt.paused && !rt.link.pendingUnlink) {
      const at = this.deps.now();
      await updateRemoteLink(this.deps.configPath, rt.link.linkId, (link) => ({ ...link, resumedAt: at }));
      rt.link = { ...rt.link, resumedAt: at };
      rt.paused = false;
    }
    rt.cloud = null;
    rt.failures = 0;
    rt.slow = false;
    rt.rejected.clear();
    await this.runNow(rt);
  }

  /**
   * 移除一台互联电脑之前：还在等连上删副本的关联先删一次（评论照样先收回本机）。timeoutMs 内没删成的就留在那台上，
   * 回没删成的个数。互联关着时不连，回 remote.json 里记着的还等着删的个数
   */
  async settlePendingUnlinks(computerId: string, timeoutMs: number): Promise<number> {
    if (!this.deps.interconnect.on()) {
      const config = await loadRemoteConfig(this.deps.configPath).catch(() => null);
      return config?.links.filter((link) => link.computerId === computerId && link.pendingUnlink).length ?? 0;
    }
    const pending = [...this.runtimes.values()].filter((rt) => rt.link.computerId === computerId && rt.link.pendingUnlink);
    if (pending.length === 0) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled(pending.map((rt) => this.runNow(rt))), new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
    return pending.filter((rt) => !rt.unlinked).length;
  }

  /** 互联电脑上不动；记着的停止它上面那几条关联的意图同 remote.json 里那几条一起丢掉 */
  async dropComputer(computerId: string): Promise<void> {
    for (const rt of [...this.runtimes.values()]) {
      if (rt.link.computerId === computerId) await this.dispose(rt);
    }
    this.emit();
    await this.withIntents(async () => {
      const current = await this.readIntents();
      const gone = current.links.filter((lost) => lost.link.computerId === computerId);
      if (gone.length === 0) return;
      const items = current.items.filter((item) => !gone.some((lost) => stopsLink(item, lost.link)));
      await this.writeIntents({ items, unsureUntil: current.unsureUntil, links: current.links.filter((lost) => !gone.includes(lost)) });
    }).catch((error: unknown) => console.warn(`[mirror] ${this.intentsPath()} 里停止 ${computerId} 上那几条关联的意图没去掉`, error));
  }

  private addRuntime(link: RemoteLinkConfig, config: RemoteConfig): LinkRuntime {
    const rt: LinkRuntime = {
      link,
      computerName: config.hosts.find((host) => host.id === link.computerId)?.name ?? link.computerId,
      cloud: null,
      reconcileAt: 0,
      dirty: new Set(),
      regenerate: new Set(),
      uploading: new Set(),
      staging: new Map(),
      sweep: null,
      swept: (link.transformRev ?? 0) >= MIRROR_TRANSFORM_REV,
      unscanned: new Set(),
      rejected: new Map(),
      unreadableLogs: new Map(),
      unreadableOutputs: new Map(),
      cloudFiles: new Map(),
      filesDirty: new Set(),
      restored: new Set(),
      unlinked: false,
      paused: false,
      underived: false,
      heldBy: new Map(),
      filesHeld: new Set(),
      state: link.pendingUnlink ? "pending-unlink" : "syncing",
      failure: null,
      waiting: false,
      syncedAt: null,
      failures: 0,
      slow: false,
      commentsBusy: false,
      loggedFailure: null,
      alive: true,
      timer: null,
      timerKind: null,
      firstDirtyAt: null,
      inFlight: null,
      again: false,
      disposed: false,
    };
    this.runtimes.set(link.localWorkspaceId, rt);
    return rt;
  }

  private async dispose(rt: LinkRuntime): Promise<void> {
    rt.disposed = true;
    this.clearTimer(rt);
    if (this.runtimes.get(rt.link.localWorkspaceId) === rt) this.runtimes.delete(rt.link.localWorkspaceId);
    await this.abortStaging(rt);
  }

  private clearTimer(rt: LinkRuntime): void {
    if (rt.timer !== null) this.deps.timers.clear(rt.timer);
    rt.timer = null;
    rt.timerKind = null;
  }

  private setTimer(rt: LinkRuntime, kind: "debounce" | "backoff" | "heartbeat", ms: number): void {
    this.clearTimer(rt);
    rt.timerKind = kind;
    rt.timer = this.deps.timers.set(() => {
      rt.timer = null;
      rt.timerKind = null;
      if (kind === "heartbeat") rt.alive = true;
      this.kick(rt);
    }, ms);
  }

  /** 退避中不提前（连不上时不因为新记录就猛连）；在飞时记一笔，落地后再排 */
  private schedule(rt: LinkRuntime, delayMs?: number): void {
    if (rt.disposed) return;
    if (rt.inFlight !== null) {
      rt.again = true;
      return;
    }
    if (rt.timerKind === "backoff" && delayMs === undefined) return;
    const now = this.deps.now();
    rt.firstDirtyAt ??= now;
    const { debounceMs, maxDelayMs } = this.deps.tuning;
    const due = delayMs ?? Math.min(debounceMs, Math.max(0, rt.firstDirtyAt + maxDelayMs - now));
    this.setTimer(rt, "debounce", due);
  }

  private kick(rt: LinkRuntime): void {
    if (rt.disposed || rt.inFlight !== null) return;
    rt.firstDirtyAt = null;
    rt.inFlight = this.run(rt).finally(() => {
      rt.inFlight = null;
      this.afterRun(rt);
    });
  }

  private async runNow(rt: LinkRuntime): Promise<void> {
    while (rt.inFlight !== null) await rt.inFlight;
    if (rt.disposed) return;
    this.clearTimer(rt);
    this.kick(rt);
    while (rt.inFlight !== null) await rt.inFlight;
  }

  private afterRun(rt: LinkRuntime): void {
    if (rt.disposed) return;
    const { backoffMs, slowRetryMs, heartbeatMs } = this.deps.tuning;
    if (rt.state === "failing" || (rt.link.pendingUnlink && this.runtimes.has(rt.link.localWorkspaceId))) {
      this.setTimer(rt, "backoff", rt.slow ? slowRetryMs : (backoffMs[Math.min(rt.failures, backoffMs.length) - 1] ?? backoffMs.at(-1) ?? 60_000));
      return;
    }
    if (rt.state === "target-missing") {
      // 新记录不提前叫醒
      this.setTimer(rt, "backoff", heartbeatMs);
      return;
    }
    // 这一轮里又有别的改动（again）就照常合并后再跑，否则隔一档最长退避再试
    if (rt.commentsBusy) {
      rt.commentsBusy = false;
      if (!rt.again) {
        this.setTimer(rt, "debounce", backoffMs.at(-1) ?? 60_000);
        return;
      }
    }
    if (rt.again || rt.dirty.size > 0 || rt.staging.size > 0 || rt.filesDirty.size > 0) {
      rt.again = false;
      this.schedule(rt);
      return;
    }
    this.setTimer(rt, "heartbeat", this.deps.tuning.heartbeatMs);
  }

  private async run(rt: LinkRuntime): Promise<void> {
    const pending = [...rt.dirty];
    const rejectedBefore = new Set(rt.rejected.keys());
    let ssh: string | null = null;
    try {
      // 读不出配置（坏了、没权限）是不知道，不是「互联电脑没了」：走 catch 的退避，什么都不传、不删、不收摊
      const read = await readRemoteConfigState(this.deps.configPath);
      this.ensureLive(rt);
      if (read.state === "damaged") {
        const kept = read.unopened !== undefined ? `it can't be opened, ${read.unopened}` : read.keptAs === null ? "it has entries that do not parse" : `a copy is kept at ${read.keptAs}`;
        throw new LocalStateError("config-damaged", `remote.json can't be read (${kept}); nothing is uploaded or deleted until it reads again`);
      }
      // 运行着的时候不见了：同坏了，不当成「互联电脑都移除了」
      if (read.state === "missing") throw new LocalStateError("config-damaged", "remote.json is gone while this link is running; nothing is uploaded or deleted until it is back");
      const config = read.config;
      const host = config.hosts.find((candidate) => candidate.id === rt.link.computerId);
      if (host === undefined || !config.links.some((link) => link.linkId === rt.link.linkId)) {
        // 移除时 setup-service 会通知；这里兜底：本机收摊，互联电脑上不动。这个工作区换了一条关联的：接上新的
        await this.dispose(rt);
        this.emit();
        if (config.links.some((link) => link.localWorkspaceId === rt.link.localWorkspaceId)) void this.start().catch((error: unknown) => console.error("[mirror] 换了关联之后接着上传失败", error));
        return;
      }
      rt.computerName = host.name;
      ssh = host.ssh;
      this.refusePaused(rt);
      await this.recheckHeld(rt);
      if (rt.link.pendingUnlink) {
        const gone = await this.removeTakingBack(rt, host, "mirror-unlink", null);
        rt.unlinked = true;
        this.handParked(rt, gone);
        await this.forgetUnlinked(rt.link);
        await this.dispose(rt);
        // 单独共享的那份删了：同一个共享工作区里由工作区的关联接着放一份
        const single = sessionOfLinkKey(rt.link.localWorkspaceId);
        if (single !== null) this.touch(single, false);
        this.emit();
        return;
      }
      const due = rt.cloud === null || rt.state === "target-missing" || this.deps.now() - rt.reconcileAt >= this.deps.tuning.reconcileMs;
      if (!due || (await this.reconcile(rt, host))) {
        if (rt.dirty.size > 0 || rt.staging.size > 0) {
          rt.state = "syncing";
          this.emit();
        }
        await this.upload(rt, host);
        await this.restoreComments(rt, host);
        await this.uploadFiles(rt, host);
        // 这一轮隔离了会话：心跳必推——它也失败（磁盘满、助手坏了）说明不是那几条的问题，隔离作废
        const isolated = [...rt.rejected.keys()].some((id) => !rejectedBefore.has(id));
        if (rt.alive || isolated) await this.push(rt, host, []);
        rt.state = rt.dirty.size === 0 && rt.staging.size === 0 ? "synced" : "syncing";
        rt.failure = null;
        rt.loggedFailure = null;
        rt.failures = 0;
        rt.slow = false;
        if (rt.state === "synced") rt.syncedAt = this.deps.now();
        await this.finishSweep(rt);
      }
    } catch (error) {
      if (error instanceof RunAborted || rt.disposed) return;
      if (localCauseOf(error) === "config-damaged") {
        rt.underived = true;
        this.retryStartLater();
      }
      this.requeue(rt, pending);
      for (const id of [...rt.rejected.keys()]) {
        if (rejectedBefore.has(id)) continue;
        rt.rejected.delete(id); // 整个关联都出了错，这一轮的隔离不作数
        rt.dirty.add(id);
      }
      await this.abortStaging(rt);
      rt.cloud = null; // 不知道云端落到哪了：下一次先对账
      rt.failures += 1;
      rt.slow = !isTransient(error);
      if (error instanceof HelperCallError && error.code === "target-missing") {
        rt.state = "target-missing";
        rt.failure = null;
      } else {
        rt.state = "failing";
        rt.failure = failureOf(error);
        rt.waiting = error instanceof HelperTransportError || (error instanceof HelperCallError && error.code === "comments-changed");
        this.logLocalFailure(rt, rt.failure, error);
        if (error instanceof HelperCallError && (error.code === "bad-output" || error.code === "bad-exit") && ssh !== null) this.helperPaths.delete(ssh);
      }
    }
    this.emit();
  }

  /** 逐条比对字节数与锚点，没变的不会产生推送。回 false = 目标共享工作区已不在名单里，不上传 */
  private async reconcile(rt: LinkRuntime, host: RemoteHostConfig): Promise<boolean> {
    let data: unknown;
    try {
      data = await this.call(rt, host, "mirror-state", { linkId: rt.link.linkId });
    } catch (error) {
      if (!(error instanceof HelperCallError && error.code === "not-found")) throw error;
      await this.call(rt, host, "mirror-link", {
        linkId: rt.link.linkId,
        cloudWorkspaceId: rt.link.cloudWorkspaceId,
        identityId: rt.link.ownerId,
        client: { name: "orbita", version: this.deps.clientVersion },
      });
      data = { sessions: [], targetMissing: false };
    }
    const rawSessions = typeof data === "object" && data !== null ? Reflect.get(data, "sessions") : null;
    const cloud = new Map<string, CloudCopy>();
    for (const raw of Array.isArray(rawSessions) ? rawSessions : []) {
      const meta = parseMirrorSessionMeta(raw);
      if (meta !== null) cloud.set(meta.sessionId, { generation: meta.generation, bytes: meta.bytes, source: meta.source, title: meta.title, archived: meta.archived, chat: meta.chat, referred: meta.referred });
    }
    rt.cloud = cloud;
    for (const id of [...rt.restored]) if (!cloud.has(id)) rt.restored.delete(id);
    rt.cloudFiles = new Map();
    const rawFiles = typeof data === "object" && data !== null ? Reflect.get(data, "files") : null;
    if (typeof rawFiles === "object" && rawFiles !== null) {
      for (const id of cloud.keys()) {
        const entries: unknown = Reflect.get(rawFiles, id);
        const index = parseMirrorFilesIndex(Array.isArray(entries) ? { v: 1, files: entries } : entries);
        if (index !== null) rt.cloudFiles.set(id, index);
      }
    }
    for (const id of cloud.keys()) rt.filesDirty.add(id);
    rt.reconcileAt = this.deps.now();
    if (typeof data === "object" && data !== null && Reflect.get(data, "targetMissing") === true) {
      rt.state = "target-missing";
      rt.failure = null;
      rt.failures = 0;
      return false;
    }
    for (const id of cloud.keys()) rt.dirty.add(id);
    await this.refreshUnreadable();
    const all = await this.deps.sessions.list();
    for (const meta of all) this.noteRefs(meta.id);
    for (const meta of all) {
      if (this.targetsOf(meta).has(rt)) rt.dirty.add(meta.id);
    }
    if (!rt.swept || rt.unscanned.size > 0) {
      // 只读本机盘，按云端每条副本已覆盖的字节数看那一段（之后的新行本来就按新规则传）
      // 聊天的规则（读附上的文件不传）只能对着盘上的文件夹判，扫不出来：聊天副本一律换一代
      const sweep = new Set<string>();
      const unscanned = new Set<string>();
      for (const [id, copy] of cloud) {
        if (rt.swept && !rt.unscanned.has(id)) continue;
        const reads = copy.chat ? true : await logReadsOtherSession(this.deps.sessions.recordPath(id), copy.source.bytes);
        if (reads === null) unscanned.add(id);
        else if (reads) sweep.add(id);
      }
      this.ensureLive(rt);
      for (const id of sweep) rt.regenerate.add(id);
      rt.sweep = new Set([...(rt.swept ? (rt.sweep ?? []) : []), ...sweep]);
      rt.unscanned = unscanned;
      rt.swept = true;
    }
    return true;
  }

  private async finishSweep(rt: LinkRuntime): Promise<void> {
    const sweep = rt.sweep;
    if (sweep === null || rt.state !== "synced") return;
    // 副本已经不在云端的（这期间删掉、迁出、留在本地了）不用再等它换代，也不用再扫
    if ([...sweep].some((id) => rt.cloud?.has(id) === true && (rt.regenerate.has(id) || rt.staging.has(id)))) return;
    if ([...rt.unscanned].some((id) => rt.cloud?.has(id) === true)) return;
    try {
      await updateRemoteLink(this.deps.configPath, rt.link.linkId, (link) => ({ ...link, transformRev: MIRROR_TRANSFORM_REV }));
    } catch (error) {
      if (error instanceof LinkNotInConfig) return;
      throw error;
    }
    rt.link = { ...rt.link, transformRev: MIRROR_TRANSFORM_REV };
    rt.sweep = null;
    rt.unscanned.clear();
  }

  private async upload(rt: LinkRuntime, host: RemoteHostConfig): Promise<void> {
    const cloud = rt.cloud;
    if (cloud === null) return;
    const stale: string[] = [];
    const leaving: string[] = [];
    const queue: string[] = [];
    const now = this.deps.now();
    for (const id of this.dueAgain(rt.unreadableLogs, now)) rt.dirty.add(id);
    const dirty = [...rt.dirty];
    rt.dirty.clear();
    for (const [index, id] of dirty.entries()) {
      let verdict: "share" | "leave" | "gone" | "keep";
      try {
        verdict = await this.verdictOf(rt, id);
      } catch (error) {
        for (const left of dirty.slice(index)) rt.dirty.add(left);
        for (const id of [...stale, ...leaving, ...queue]) rt.dirty.add(id);
        throw error;
      }
      if (verdict !== "share") rt.unreadableLogs.delete(id);
      if (verdict !== "keep") rt.heldBy.delete(id);
      if (verdict === "share") {
        const until = rt.rejected.get(id);
        if (until !== undefined && now < until) continue;
        rt.rejected.delete(id);
        queue.push(id);
      } else if ((verdict === "leave" || verdict === "gone") && (cloud.has(id) || rt.staging.has(id))) (verdict === "leave" ? leaving : stale).push(id);
      else if (verdict === "keep") await this.dropStaging(rt, id);
    }
    this.ensureLive(rt);
    for (const id of [...stale, ...leaving]) await this.abortOne(rt, id);
    // 删了的会话评论跟着删（删就是删）；还在本机、只是离开了共享的，评论先完整收回本机再删副本
    const batches = [
      ...chunks(stale, REMOVE_BATCH).map((chunk) => ({ chunk, takeBack: false })),
      ...chunks(leaving, REMOVE_BATCH).map((chunk) => ({ chunk, takeBack: true })),
    ];
    for (const [index, { chunk, takeBack }] of batches.entries()) {
      try {
        const removed = takeBack
          ? await this.removeTakingBack(rt, host, "mirror-remove", chunk)
          : await this.call(rt, host, "mirror-remove", { linkId: rt.link.linkId, identityId: rt.link.ownerId, sessionIds: chunk });
        this.handParked(rt, removed);
      } catch (error) {
        if (takeBack && error instanceof HelperCallError && error.code === "comments-changed") {
          for (const id of chunk) rt.dirty.add(id);
          rt.commentsBusy = true;
          continue;
        }
        for (const id of [...batches.slice(index).flatMap((batch) => batch.chunk), ...queue]) rt.dirty.add(id);
        throw error;
      }
      for (const id of chunk) {
        rt.restored.delete(id);
        cloud.delete(id);
        rt.cloudFiles.delete(id);
        rt.filesDirty.delete(id);
        rt.unreadableOutputs.delete(id);
        rt.heldBy.delete(id);
        rt.filesHeld.delete(id);
      }
    }
    for (const id of queue) {
      rt.uploading.add(id);
      rt.filesDirty.add(id);
    }
    try {
      await this.uploadQueue(rt, host, cloud, queue);
    } finally {
      rt.uploading.clear();
    }
  }

  /**
   * 删离开共享的副本（sessionIds 为 null = 整个关联）：先请助手回这些副本上的全部评论，存进本机，再带着存下的 id 删。
   * 助手说这期间又多了评论（comments-changed）就重收一次；收不全、存不下、助手不认 comment-collect，一律抛：什么都不删
   */
  private async removeTakingBack(rt: LinkRuntime, host: RemoteHostConfig, cmd: "mirror-remove" | "mirror-unlink", sessionIds: string[] | null): Promise<unknown> {
    const base = { linkId: rt.link.linkId, identityId: rt.link.ownerId, ...(sessionIds === null ? {} : { sessionIds }) };
    const takeBack = this.deps.takeBack;
    if (takeBack === null) return this.call(rt, host, cmd, base);
    for (let attempt = 1; ; attempt += 1) {
      const data = await this.call(rt, host, "comment-collect", base);
      const notes = typeof data === "object" && data !== null ? Reflect.get(data, "notes") : null;
      const referred = typeof data === "object" && data !== null ? Reflect.get(data, "referred") : null;
      if (!Array.isArray(notes) || !Array.isArray(referred)) throw new HelperCallError("bad-output", "comment-collect returned an unexpected shape");
      const known: string[] = [];
      const own: unknown[] = [];
      const ownIds: string[] = [];
      for (const note of notes) {
        const id = typeof note === "object" && note !== null ? Reflect.get(note, "id") : null;
        const about = typeof note === "object" && note !== null ? Reflect.get(note, "about") : null;
        if (typeof id !== "string") continue;
        if (typeof about === "string" && referred.includes(about)) {
          known.push(id);
          continue;
        }
        const presence = typeof about === "string" ? await this.sessionPresence(about) : "present";
        if (presence === "gone") known.push(id);
        else if (presence === "unreadable") throw new LocalStateError("session-unreadable", `the record of session ${String(about)} can't be read on this computer, so its copy and comments are kept`);
        else {
          own.push(note);
          ownIds.push(id);
        }
      }
      this.ensureLive(rt);
      const kept = await takeBack(rt.link, own);
      const unconfirmed = ownIds.filter((id) => !kept.has(id));
      if (unconfirmed.length > 0) throw new LocalStateError("comments-unsaved", `${String(unconfirmed.length)} comment(s) are not on this computer's disk after taking them back, so nothing is deleted`);
      known.push(...ownIds);
      try {
        return await this.call(rt, host, cmd, { ...base, known });
      } catch (error) {
        if (!(error instanceof HelperCallError && error.code === "comments-changed" && attempt < MAX_CONFLICTS)) throw error;
      }
    }
  }

  /** present = 本机有它；gone = meta 与日志的 lstat 都是 ENOENT（删了）；unreadable = 别的（在却读不出来、看不出在不在） */
  private async sessionPresence(id: string): Promise<"present" | "gone" | "unreadable"> {
    if ((this.deps.sessions.indexedMeta(id) ?? (await this.deps.sessions.readMeta(id))) !== null) return "present";
    return (await this.filesGone(id)) ? "gone" : "unreadable";
  }

  /** 会话目录本身在、读得了，而 meta 与日志的 lstat 都是 ENOENT（断了的软链是在、只是读不到）：整个目录不见了（盘没挂上）时谁都不算删了 */
  private async filesGone(id: string): Promise<boolean> {
    if (!(await isReadableDir(dirname(this.deps.sessions.metaPath(id))))) return false;
    for (const path of [this.deps.sessions.metaPath(id), this.deps.sessions.recordPath(id)]) {
      try {
        await lstat(path);
        return false;
      } catch (error) {
        if (!isNotFound(error)) return false;
      }
    }
    return true;
  }

  private logLocalFailure(rt: LinkRuntime, failure: CloudLinkFailure, error: unknown): void {
    if (failure.reason !== "local") return;
    const key = `${failure.cause}\0${failure.detail}`;
    if (rt.loggedFailure === key) return;
    rt.loggedFailure = key;
    const doing = rt.link.pendingUnlink ? "停止共享还没删成互联电脑上的副本" : "同步共享副本";
    console.error(`[mirror] ${doing}（${rt.link.localWorkspaceId}）：本机这边出错，会自动重试`, error);
  }

  private handParked(rt: LinkRuntime, data: unknown): void {
    const parked = typeof data === "object" && data !== null ? Reflect.get(data, "parked") : undefined;
    if (Array.isArray(parked) && parked.length > 0) this.deps.comments?.parked(rt.link, parked);
  }

  /** 助手确定地拒了（旧助手不认这条命令、关联不是我的）也记作请过，否则每轮都会再请；那边文件坏了（unreadable）不算，修好后再请 */
  private async restoreComments(rt: LinkRuntime, host: RemoteHostConfig): Promise<void> {
    const comments = this.deps.comments;
    const cloud = rt.cloud;
    if (comments === null || cloud === null) return;
    const ids = [...cloud].filter(([id, copy]) => copy.referred && !rt.restored.has(id)).map(([id]) => id);
    let restored = 0;
    for (let start = 0; start < ids.length; start += REMOVE_BATCH) {
      const chunk = ids.slice(start, start + REMOVE_BATCH);
      // 本机记的状态读不出来就这一批先不请：拿空的去请，主人不在期间改过的状态会被旧状态盖掉，且之后不会再请
      const states = await comments.states(rt.link, chunk).catch((error: unknown) => {
        if (ioErrorCode(error) === null) throw error;
        console.warn(`[mirror] 本机评论的状态读不出来，这一批副本上的评论先不放回，下一轮再试`, error);
        return null;
      });
      this.ensureLive(rt);
      if (states === null) continue;
      try {
        const data = await this.call(rt, host, "comment-restore", { linkId: rt.link.linkId, identityId: rt.link.ownerId, sessionIds: chunk, states });
        const count = typeof data === "object" && data !== null ? Reflect.get(data, "restored") : 0;
        if (typeof count === "number" && count > 0) restored += count;
      } catch (error) {
        if (!(error instanceof HelperCallError) || TRANSIENT_CODES.has(error.code) || unreadableRecordOf(error) !== null) throw error;
      }
      for (const id of chunk) rt.restored.add(id);
    }
    if (restored > 0) comments.restored();
  }

  /**
   * 这条会话的本机日志此刻给不出可信的答案：关于它的什么都不发——不传副本、不换代、不写它的产出清单。
   * 已记在 unreadableLogs 里的照记着；这一轮 plan 还没看过它的，现在就看（openLog，与 plan 同一处判），
   * 看出不可信就记进 unreadableLogs，同 plan 看出来的一样点名、到点再试
   */
  private async logUntrusted(rt: LinkRuntime, id: string, copy: CloudCopy | undefined): Promise<boolean> {
    if (rt.unreadableLogs.has(id)) return true;
    try {
      await (await this.openLog(id, copy))?.handle.close();
      return false;
    } catch (error) {
      if (!isUnreadable(error)) throw error;
      await this.logUnreadable(rt, id, error);
      return true;
    }
  }

  /** 本机日志读不出来：丢掉暂存着的那一份、记进 unreadableLogs（点名、到点再试），只在这里记 */
  private async logUnreadable(rt: LinkRuntime, id: string, error: unknown): Promise<void> {
    await this.dropStaging(rt, id);
    if (this.retryLater(rt.unreadableLogs, id)) console.warn(`[mirror] ${id} 的本机日志读不出来，这一条先不传，别的照传；过一会儿再试`, error);
  }

  /**
   * 打开本机日志并判它此刻可不可信，plan 与 logUntrusted 只经这里。null = 还没有日志（ENOENT）。
   * 不是普通文件、打不开、0 字节而那边的副本有内容（isEmptiedLog）：照抛，isUnreadable 认得
   */
  private async openLog(id: string, copy: CloudCopy | undefined): Promise<RegularFile | null> {
    const path = this.deps.sessions.recordPath(id);
    let file: RegularFile;
    try {
      file = await openRegularFile(path);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    if (copy !== undefined && isEmptiedLog(file.size, copy.source.bytes)) {
      await file.handle.close();
      throw emptiedLog(path, copy.source.bytes);
    }
    return file;
  }

  /** 那边的副本有内容（copied 字节），本机这份日志却一条完整的记录都没有：不拿它换掉那边的副本（换代开始前、提交前各问一次）；rewritten 见 MirrorServiceDeps.logBlank */
  private async copyBlank(id: string, copied: number, rewritten: boolean): Promise<boolean> {
    return copied > 0 && this.deps.logBlank !== null && (await this.deps.logBlank(id, rewritten));
  }

  /** 读不出来、这一轮先不传的（会话日志、会话的产出）：最长一档退避之后再试，只在这里定。true = 刚记上（之前不在里面） */
  private retryLater(retry: Map<string, number>, id: string): boolean {
    const fresh = !retry.has(id);
    retry.set(id, this.deps.now() + (this.deps.tuning.backoffMs.at(-1) ?? 60_000));
    return fresh;
  }

  /** 到点的拿出来再试一次；拿出来之后、试完之前记 Infinity（不再到点，也不再记日志） */
  private dueAgain(retry: Map<string, number>, now: number): string[] {
    const due: string[] = [];
    for (const [id, at] of retry) {
      if (now < at) continue;
      retry.set(id, Number.POSITIVE_INFINITY);
      due.push(id);
    }
    return due;
  }

  /** 整轮出错时放回 dirty；这一轮因日志读不出来跳过、正等着到点再试的不放（不算待同步，到点由 upload 放回） */
  private requeue(rt: LinkRuntime, ids: Iterable<string>): void {
    for (const id of ids) {
      const at = rt.unreadableLogs.get(id);
      if (at === undefined || at === Number.POSITIVE_INFINITY) rt.dirty.add(id);
    }
  }

  private async uploadQueue(rt: LinkRuntime, host: RemoteHostConfig, cloud: Map<string, CloudCopy>, queue: string[]): Promise<void> {
    const conflicts = new Map<string, number>();
    let active = queue;
    for (let round = 0; active.length > 0; round += 1) {
      if (round >= this.deps.tuning.maxPushesPerRun) {
        for (const id of active) rt.dirty.add(id);
        return;
      }
      const steps: Step[] = [];
      let bytes = 0;
      const next: string[] = [];
      try {
        for (const id of active) {
          if (steps.length >= 100 || bytes >= this.deps.tuning.pushBytes) {
            next.push(id);
            continue;
          }
          let step: Step | null;
          try {
            step = await this.plan(rt, id, cloud.get(id));
          } catch (error) {
            if (!isUnreadable(error)) throw error;
            await this.logUnreadable(rt, id, error);
            continue;
          }
          rt.unreadableLogs.delete(id);
          if (step === null) {
            await this.dropStaging(rt, id);
            continue;
          }
          steps.push(step);
          bytes += step.data.length;
          next.push(id);
        }
      } catch (error) {
        for (const step of steps) await step.discard();
        this.requeue(rt, active);
        throw error;
      }
      if (steps.length === 0) return;
      let results: (PushResult | null)[];
      try {
        results = await this.pushIsolating(rt, host, steps);
      } catch (error) {
        for (const step of steps) await step.discard();
        this.requeue(rt, active);
        throw error;
      }
      for (const [index, step] of steps.entries()) {
        const result = results[index];
        const id = step.item.sessionId;
        if (result === null) {
          await step.discard();
          await this.dropStaging(rt, id);
          rt.rejected.set(id, this.deps.now() + this.deps.tuning.rejectRetryMs);
          continue;
        }
        if (result !== undefined && result.ok) {
          await step.commit(result);
          continue;
        }
        await step.discard();
        // conflict：上一次提交了、回执丢了，或换代暂存对不上 → 采用回执里的现状重算
        if (result?.meta === null) cloud.delete(id);
        else if (result !== undefined && result.meta !== null) cloud.set(id, result.meta);
        await this.dropStaging(rt, id);
        const count = (conflicts.get(id) ?? 0) + 1;
        conflicts.set(id, count);
        if (count >= MAX_CONFLICTS) {
          for (const left of next) rt.dirty.add(left);
          throw new HelperCallError("conflict", `session ${id} kept conflicting with the cloud copy`);
        }
      }
      active = next.filter((id) => !rt.rejected.has(id));
    }
  }

  /**
   * 副本已在互联电脑上、还该在这条关联里的会话，对一次产出的账。连不上照抛（整个关联退避）；某一条被助手拒了
   * （副本刚好不在、内容没传齐）只跳过那一条，下一轮再来。一轮的字节数有上限，剩下的留着
   */
  private async uploadFiles(rt: LinkRuntime, host: RemoteHostConfig): Promise<void> {
    const outputs = this.deps.outputs;
    if (outputs === null) {
      rt.filesDirty.clear();
      return;
    }
    if (rt.cloud === null) return;
    for (const id of this.dueAgain(rt.unreadableOutputs, this.deps.now())) rt.filesDirty.add(id);
    if (rt.filesDirty.size === 0) return;
    let budget = this.deps.tuning.filesBytesPerRun;
    for (const id of [...rt.filesDirty]) {
      const meta = this.deps.sessions.indexedMeta(id);
      if (meta === undefined || !rt.cloud.has(id) || !this.targetsOf(meta).has(rt)) {
        rt.filesDirty.delete(id);
        rt.unreadableOutputs.delete(id);
        continue;
      }
      // 读得出来之后 upload 把它排进队列时又放回 filesDirty
      if (await this.logUntrusted(rt, id, rt.cloud.get(id))) {
        rt.filesDirty.delete(id);
        continue;
      }
      const local = await outputs(meta);
      this.ensureLive(rt);
      const call: FilesSyncCall = (cmd: string, args: Record<string, unknown>, body?: string) =>
        this.call(rt, host, cmd, { linkId: rt.link.linkId, identityId: rt.link.ownerId, ...args }, body);
      try {
        const result = await syncSessionFiles({ sessionId: id, local, cloud: rt.cloudFiles.get(id), call, budget });
        budget -= result.uploaded;
        if (result.leftOut > 0) console.warn(`[mirror] ${id} 的产出 index 已满（${String(MIRROR_FILES_MAX)} 项，其中有读不出来而留着的）：${String(result.leftOut)} 份新的这一轮没传，等位置空出来`);
        if ((result.heldBack ?? 0) > 0) await this.hold(rt, id, "outputs");
        else rt.filesHeld.delete(id);
        if (result.index === null) return;
        rt.cloudFiles.set(id, result.index);
        rt.filesDirty.delete(id);
        if ((result.skipped ?? 0) === 0) rt.unreadableOutputs.delete(id);
        else if (this.retryLater(rt.unreadableOutputs, id)) console.warn(`[mirror] ${id} 有 ${String(result.skipped)} 份产出这一轮读不出来或没传成，先不传，别的照传；过一会儿再试`);
      } catch (error) {
        // 不认识产出命令的助手（只有手动换过助手才会遇到：每个客户端带自己那一版）：这一轮不传产出，副本照常
        if (error instanceof HelperCallError && error.code === "unknown-command") {
          rt.filesDirty.clear();
          return;
        }
        if (!isRejection(error)) throw error;
        rt.filesDirty.delete(id);
        if (this.retryLater(rt.unreadableOutputs, id)) console.warn(`[mirror] ${id} 的产出这一轮被 ${rt.computerName} 拒了，先不传，别的照传；过一会儿再试`, error);
      }
      if (budget <= 0) return;
    }
  }

  /** null = 这一步单推也被拒了（调用方隔离那条会话）。别的错照抛 */
  private async pushIsolating(rt: LinkRuntime, host: RemoteHostConfig, steps: readonly Step[]): Promise<(PushResult | null)[]> {
    try {
      return await this.push(rt, host, steps);
    } catch (error) {
      if (!isRejection(error)) throw error;
      if (steps.length === 1) return [null];
      const results: (PushResult | null)[] = [];
      for (const step of steps) results.push(...(await this.pushIsolating(rt, host, [step])));
      return results;
    }
  }

  /** 只读本地，不改任何状态；推成功后由 step.commit 记账。null = 已经追平 */
  private async plan(rt: LinkRuntime, id: string, copy: CloudCopy | undefined): Promise<Step | null> {
    const meta = this.deps.sessions.indexedMeta(id);
    // 判定之后到这里的几次 await 之间，会话可能刚被设成留在本地 / 迁出：那就一个字节都不传
    if (meta === undefined || !this.targetsOf(meta).has(rt)) return null;
    const referred = !this.ownLinks(meta).has(rt);
    const staging = rt.staging.get(id);
    if (staging !== undefined) return this.stageStep(rt, id, meta, staging);
    const file = await this.openLog(id, copy);
    // 还没有日志：等它落了再传。绝不替它建文件
    if (file === null) return null;
    const { handle, size } = file;
    let keep = false;
    try {
      if (copy !== undefined) {
        const rewritten = size < copy.source.bytes || !(await this.anchorMatches(handle, copy.source));
        if (rt.regenerate.has(id) || rewritten) {
          if (await this.copyBlank(id, copy.source.bytes, rewritten)) throw blankLog(this.deps.sessions.recordPath(id), copy.source.bytes);
          keep = true;
          return await this.startStaging(rt, id, meta, file, copy);
        }
      }
      const from = copy?.source.bytes ?? 0;
      const raw = size > from ? await readLines(handle, from, size, this.deps.tuning.pushBytes / 2) : Buffer.alloc(0);
      if (raw.length === 0) {
        // 标题、归档、聊天或经引用标记变了只换云端的 meta（日志一个字节不动）
        if (copy === undefined || (copy.title === meta.title && copy.archived === meta.archived && copy.chat === (meta.kind === "chat") && copy.referred === referred)) return null;
        const item: PushItem = {
          sessionId: id,
          op: "meta",
          expect: { generation: copy.generation, bytes: copy.bytes },
          length: 0,
          sha256: sha256(Buffer.alloc(0)),
          title: meta.title,
          createdAt: meta.createdAt,
          ...marksOf(meta, referred),
        };
        return this.simpleStep(rt, item, Buffer.alloc(0));
      }
      const end = from + raw.length;
      const head = await readAt(handle, 0, Math.min(ANCHOR_WINDOW, end));
      const tail = await readAt(handle, Math.max(0, end - ANCHOR_WINDOW), Math.min(ANCHOR_WINDOW, end));
      const data = transformLines(raw, this.chatOf(id, meta));
      const item: PushItem = {
        sessionId: id,
        op: "append",
        expect: { generation: copy?.generation ?? 0, bytes: copy?.bytes ?? 0 },
        length: data.length,
        sha256: sha256(data),
        source: { bytes: end, anchor: anchorOf(head, tail) },
        title: meta.title,
        createdAt: meta.createdAt,
        ...marksOf(meta, referred),
      };
      return this.simpleStep(rt, item, data);
    } finally {
      if (!keep) await handle.close();
    }
  }

  private async anchorMatches(handle: FileHandle, source: MirrorSource): Promise<boolean> {
    const head = await readAt(handle, 0, Math.min(ANCHOR_WINDOW, source.bytes));
    const tail = await readAt(handle, Math.max(0, source.bytes - ANCHOR_WINDOW), Math.min(ANCHOR_WINDOW, source.bytes));
    return anchorOf(head, tail) === source.anchor;
  }

  private simpleStep(rt: LinkRuntime, item: PushItem, data: Buffer): Step {
    return {
      item,
      data,
      commit: async (result) => {
        if (result.meta !== null) rt.cloud?.set(item.sessionId, result.meta);
      },
      discard: async () => undefined,
    };
  }

  /** 句柄留着（同一个 inode），登记与拿到句柄之间没有 await：之后哪一步失败都由 dropStaging 关掉它 */
  private async startStaging(rt: LinkRuntime, id: string, meta: SessionMeta, file: RegularFile, copy: CloudCopy): Promise<Step> {
    const staging: Staging = {
      handle: file.handle,
      size: file.size,
      offset: 0,
      partBytes: 0,
      head: Buffer.alloc(0),
      tail: Buffer.alloc(0),
      generation: copy.generation,
      copied: copy.source.bytes,
      started: false,
    };
    rt.staging.set(id, staging);
    rt.regenerate.delete(id); // 换代途中再来一次整份替换会重新标上，换完再换一次
    return this.stageStep(rt, id, meta, staging);
  }

  private chatOf(id: string, meta: SessionMeta): { folder: string | null } | undefined {
    if (meta.kind !== "chat") return undefined;
    try {
      return { folder: this.deps.sessions.workbenchPath?.(id) ?? null };
    } catch {
      return { folder: null };
    }
  }

  private async stageStep(rt: LinkRuntime, id: string, meta: SessionMeta, staging: Staging): Promise<Step> {
    const raw = staging.offset < staging.size ? await readLines(staging.handle, staging.offset, staging.size, this.deps.tuning.pushBytes / 2) : Buffer.alloc(0);
    if (raw.length === 0 && staging.started) {
      const now = (await staging.handle.stat()).size;
      if (now < staging.size) throw truncatedWhileStaging(this.deps.sessions.recordPath(id), now, staging.size);
      if (await this.copyBlank(id, staging.copied, true)) throw blankLog(this.deps.sessions.recordPath(id), staging.copied);
      const item: PushItem = {
        sessionId: id,
        op: "commit",
        expect: { generation: staging.generation, partBytes: staging.partBytes },
        length: 0,
        sha256: sha256(Buffer.alloc(0)),
        source: { bytes: staging.offset, anchor: anchorOf(staging.head, staging.tail) },
        title: meta.title,
        createdAt: meta.createdAt,
        ...marksOf(meta, !this.ownLinks(meta).has(rt)),
      };
      return {
        item,
        data: Buffer.alloc(0),
        commit: async (result) => {
          await this.abortOne(rt, id);
          if (result.meta !== null) rt.cloud?.set(id, result.meta);
        },
        discard: async () => undefined,
      };
    }
    const data = transformLines(raw, this.chatOf(id, meta));
    const item: PushItem = {
      sessionId: id,
      op: "stage",
      expect: { generation: staging.generation, partBytes: staging.partBytes },
      length: data.length,
      sha256: sha256(data),
    };
    return {
      item,
      data,
      commit: async (result) => {
        if (staging.head.length < ANCHOR_WINDOW) staging.head = Buffer.concat([staging.head, raw.subarray(0, ANCHOR_WINDOW - staging.head.length)]);
        staging.tail = lastBytes(staging.tail, raw, ANCHOR_WINDOW);
        staging.offset += raw.length;
        staging.partBytes = result.partBytes;
        staging.started = true;
      },
      discard: async () => undefined,
    };
  }

  private async abortOne(rt: LinkRuntime, id: string): Promise<void> {
    const staging = rt.staging.get(id);
    if (staging === undefined) return;
    rt.staging.delete(id);
    await staging.handle.close().catch(() => undefined);
  }

  /** 这一轮不再接着换代（跳过、被拒、冲突、不再是它该传的）：关掉句柄、撤掉 staging；换代没完成，锚点对得上时只有 regenerate 记得它该换 */
  private async dropStaging(rt: LinkRuntime, id: string): Promise<void> {
    if (!rt.staging.has(id)) return;
    rt.regenerate.add(id);
    await this.abortOne(rt, id);
  }

  private async abortStaging(rt: LinkRuntime): Promise<void> {
    for (const id of [...rt.staging.keys()]) await this.dropStaging(rt, id);
  }

  private async push(rt: LinkRuntime, host: RemoteHostConfig, steps: readonly Step[]): Promise<PushResult[]> {
    const running = this.deps.running().filter((id) => this.targetsOf(this.deps.sessions.indexedMeta(id)).has(rt));
    const data = await this.call(
      rt,
      host,
      "mirror-push",
      { linkId: rt.link.linkId, identityId: rt.link.ownerId, running, items: steps.map((step) => step.item) },
      Buffer.concat(steps.map((step) => step.data)).toString("utf8"),
    );
    rt.alive = false;
    const raw = typeof data === "object" && data !== null ? Reflect.get(data, "results") : null;
    const results = (Array.isArray(raw) ? raw : []).map(parsePushResult);
    return steps.map((step, index) => {
      const result = results[index];
      return result !== null && result !== undefined && result.sessionId === step.item.sessionId
        ? result
        : { sessionId: step.item.sessionId, ok: false, code: "bad-output", meta: null, partBytes: 0 };
    });
  }

  /** 每次发起助手调用前查一次（call 里），await 之后要据此做决定的地方也查 */
  private ensureLive(rt: LinkRuntime): void {
    if (rt.disposed || this.runtimes.get(rt.link.localWorkspaceId) !== rt) throw new RunAborted("link runtime was disposed");
  }

  /**
   * leave = 会话还在本机、不再该在这条关联里（迁出、留在本地、拿出共享……）；gone = 本机删了。
   * keep = 说不准（索引里没有、盘上的 meta 读不出来但日志还在……），云端副本原样留着
   */
  private async verdictOf(rt: LinkRuntime, id: string): Promise<"share" | "leave" | "gone" | "keep"> {
    const meta = this.deps.sessions.indexedMeta(id) ?? (await this.deps.sessions.readMeta(id)) ?? undefined;
    if (meta !== undefined) {
      if (rt.link.pendingUnlink) return "keep"; // 停止共享中：整个关联一起删，不逐条动
      if (this.targetsOf(meta).has(rt)) return "share";
      return (await this.guardUnsure(rt, meta)) ? "keep" : "leave";
    }
    // 读不出 meta：只有会话目录读得了、meta 文件与日志都不在了才算删了（store.remove 删的就是这两样）
    return (await this.filesGone(id)) ? "gone" : "keep";
  }

  /**
   * 重读读不出来的 meta；刚修好回到索引里的，按它盘上的 openedRefs 重记引用。这一组变了记一行日志（每次变一次，不是每轮）；
   * 有修好（或移走）的：因为它们才留着的副本与产出各关联标脏，下一轮照常收回、清掉
   */
  private async refreshUnreadable(): Promise<ReadonlySet<string>> {
    const unreadable = (await this.deps.sessions.unreadableMetas?.()) ?? new Set<string>();
    const healed = [...this.lastUnreadable].filter((id) => !unreadable.has(id));
    const changed = healed.length > 0 || [...unreadable].some((id) => !this.lastUnreadable.has(id));
    for (const id of healed) this.noteRefs(id);
    this.lastUnreadable = new Set(unreadable);
    if (changed && unreadable.size > 0) {
      const files = [...unreadable].sort().map((id) => this.deps.sessions.metaPath(id));
      console.warn(`[mirror] 本机这几份会话记录读不出来：${files.join("、")}。可能还用得着的副本与产出先留在互联电脑上，修好或移走它们就接着清理`);
    }
    if (healed.length > 0) {
      for (const rt of this.runtimes.values()) {
        let touched = false;
        for (const [id, by] of rt.heldBy) {
          if (!healed.some((gone) => by.has(gone))) continue;
          rt.heldBy.delete(id);
          rt.dirty.add(id);
          touched = true;
        }
        for (const id of healed) {
          if (!this.hasCopyOn(rt, id)) continue;
          rt.dirty.add(id);
          touched = true;
        }
        for (const id of rt.filesHeld) rt.filesDirty.add(id);
        if (rt.filesHeld.size > 0) touched = true;
        if (touched) this.schedule(rt);
      }
    }
    return unreadable;
  }

  /** 这条关联上有因读不出来的 meta 而留着的东西：每一轮（心跳那一轮也算）先重读一次，修好了不用等十分钟的对账 */
  private async recheckHeld(rt: LinkRuntime): Promise<void> {
    if (rt.heldBy.size === 0 && rt.filesHeld.size === 0) return;
    await this.refreshUnreadable();
    this.ensureLive(rt);
  }

  /** 这条会话在这条关联上有过副本（或正在传）：读不出它的 meta 时，它可能就是这条关联上引用了谁的那一条 */
  private hasCopyOn(rt: LinkRuntime, id: string): boolean {
    return rt.cloud?.has(id) === true || rt.staging.has(id) || rt.uploading.has(id) || rt.rejected.has(id);
  }

  /**
   * 它的「留在本地」只是 guard 读不出来时猜的；或它是经引用传的、此刻仍可被引用的副本，而有哪条会话的 guard 或 meta 读不出来
   * （引用它的那条可能就是，openedRefs 看不全；meta 读不出来的那几条只算这条关联上有过副本的，或坏了的字节里还提到它的）。先重读读不出来的那几份：刚修好的回到索引里，若它又要这份副本就留着
   */
  private async guardUnsure(rt: LinkRuntime, meta: SessionMeta): Promise<boolean> {
    await this.refreshUnreadable();
    rt.heldBy.delete(meta.id);
    if (this.targetsOf(meta).has(rt)) return true;
    const unknown = this.deps.sessions.unknownGuards?.() ?? new Set<string>();
    const assumed = this.deps.sessions.assumedLocal?.() ?? unknown;
    if (assumed.has(meta.id)) return true;
    if (rt.cloud?.get(meta.id)?.referred !== true || !isReferableSession(meta, this.referenceLinks())) return false;
    if (unknown.size > 0) return true;
    // 读不出来的那几条里，可能是它的引用者的：这条关联上有自己副本的，或副本还没传上来、盘上那份坏了的 meta 里还写着它（或一个字都看不出）的
    return this.hold(rt, meta.id, async (now) => {
      const out: string[] = [];
      for (const id of now) if (id !== meta.id && (this.hasCopyOn(rt, id) || (await this.mayMention(id, meta.id)))) out.push(id);
      return out;
    });
  }

  /** 读不出来的那份 meta 的原样字节里有没有提到 target；字节本身读不了、或是空的：说不准，算提到 */
  private async mayMention(id: string, target: string): Promise<boolean> {
    try {
      const text = (await readRegularFile(this.deps.sessions.metaPath(id))).toString("utf8");
      return text.trim() === "" || text.includes(target);
    } catch (error) {
      return !isNotFound(error);
    }
  }

  /**
   * heldBy 与 filesHeld 只经这里加：扣下的同一刻重读读不出来的那几份，视图点名用的 lastUnreadable 与这次扣下出自同一次读。
   * outputs = 这条会话的产出 index 里有项因说不出是谁的子会话而留着；否则 by 从这一次读出的那几份里挑引用者可能是谁
   */
  private async hold(rt: LinkRuntime, id: string, by: "outputs" | ((unreadable: ReadonlySet<string>) => Promise<string[]>)): Promise<boolean> {
    const unreadable = await this.refreshUnreadable();
    if (by === "outputs") {
      rt.filesHeld.add(id);
      return true;
    }
    const ids = await by(unreadable);
    if (ids.length === 0) return false;
    rt.heldBy.set(id, new Set(ids));
    return true;
  }

  /** 暂停着的关联（停止共享的记录读不出来）在调助手之前停下；在等删的照常删（停止共享就是它的出路） */
  private refusePaused(rt: LinkRuntime): void {
    if (rt.underived) throw new LocalStateError("config-damaged", "remote.json was unreadable; waiting for it to be read again before calling the helper");
    if (rt.paused && !rt.link.pendingUnlink) {
      throw new LocalStateError("intents-unreadable", `${this.intentsPath()} can't be read, so it is unknown whether sharing was stopped here; nothing is uploaded until it is confirmed`);
    }
  }

  private async call(rt: LinkRuntime | null, host: RemoteHostConfig, cmd: string, args: Record<string, unknown>, body?: string): Promise<unknown> {
    if (rt !== null) this.ensureLive(rt);
    if (rt !== null) this.refusePaused(rt);
    let helperPath = this.helperPaths.get(host.ssh);
    if (helperPath === undefined) {
      helperPath = await ensureHelper(this.deps.exec, host.ssh);
      this.helperPaths.set(host.ssh, helperPath);
    }
    if (rt !== null) this.ensureLive(rt);
    if (rt !== null) this.refusePaused(rt);
    return callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd, args }, this.deps.tuning.pushTimeoutMs, body);
  }

  private views(): CloudLinkView[] {
    return [...this.runtimes.values()].map((rt) => ({
      localWorkspaceId: rt.link.localWorkspaceId,
      linkId: rt.link.linkId,
      computerId: rt.link.computerId,
      computerName: rt.computerName,
      cloudWorkspaceId: rt.link.cloudWorkspaceId,
      cloudWorkspaceName: rt.link.cloudWorkspaceName,
      state: rt.link.pendingUnlink ? "pending-unlink" : rt.state,
      syncedAt: rt.syncedAt,
      // 留在本地的、没放进来的聊天不算「待同步」：数字里带上它，等于在状态里透露它存在过
      pendingSessions: rt.link.pendingUnlink
        ? 0
        : [...new Set([...rt.dirty, ...rt.staging.keys()])].filter((id) => !this.hiddenFrom(rt, this.deps.sessions.indexedMeta(id))).length,
      rejectedSessions: rt.link.pendingUnlink ? 0 : [...rt.rejected.keys()].filter((id) => this.targetsOf(this.deps.sessions.indexedMeta(id)).has(rt)).length,
      failure: rt.state !== "failing" || (rt.link.pendingUnlink && rt.waiting) ? null : rt.failure,
      ...this.heldView(rt),
      ...this.skippedView(rt),
    }));
  }

  /** 因读不出来的 meta 才留着的：引用者可能是谁记在 heldBy；产出说不出是谁的子会话，读不出来的全算 */
  private heldView(rt: LinkRuntime): { heldBy?: string[] } {
    if (rt.link.pendingUnlink) return {};
    const ids = new Set<string>();
    for (const by of rt.heldBy.values()) for (const id of by) if (this.lastUnreadable.has(id)) ids.add(id);
    if (rt.filesHeld.size > 0) for (const id of this.lastUnreadable) ids.add(id);
    return ids.size === 0 ? {} : { heldBy: [...ids].sort() };
  }

  /** 本机日志读不出来、先不传的会话：rt.unreadableLogs 是唯一的来源（正在重试的那一轮也算还没传上） */
  private skippedView(rt: LinkRuntime): { unreadableLogs?: string[] } {
    if (rt.link.pendingUnlink || rt.unreadableLogs.size === 0) return {};
    return { unreadableLogs: [...rt.unreadableLogs.keys()].sort() };
  }

  private hiddenFrom(rt: LinkRuntime, meta: SessionMeta | undefined): boolean {
    if (meta === undefined) return false;
    if (meta.kind === "chat") return !this.targetsOf(meta).has(rt);
    return meta.keepLocal === true;
  }

  private emit(): void {
    const views = this.views();
    const key = JSON.stringify(views);
    if (key === this.lastViewsKey) return;
    this.lastViewsKey = key;
    this.deps.onChange(views);
  }
}
