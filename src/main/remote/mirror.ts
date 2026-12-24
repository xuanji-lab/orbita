/**
 * 共享上传（主人侧，2026-12-19）：把共享着的本地工作区里的会话记录传一份只读副本到互联电脑上，并一直追平。
 * 云端布局与读者规矩见 shared/cloud-mirror.ts；助手一侧的命令见 helper.ts 的 mirror-* 一节；逐行改写见 mirror-transform.ts。
 *
 * 传什么：共享着的本地工作区里的根会话（shared/cloud-mirror.ts 的 isMirroredSession：不是子会话、不是幕后会话、
 * 不是没转正的自动化会话；**归档的照传**——2026-12-19 起归档只为侧栏清爽，不影响别人能不能读）的
 * `sessions/<id>.jsonl`，逐行改写后上传。别的文件（附件、快照、工作台、通道账本、pi 本子）从不打开。
 * 归档与否随 meta 一起上去（meta.archived）：归档 / 取消归档只改云端 meta 的这个标记，日志一个字节不动。
 *
 * 怎么追平（每条会话）：
 * - 续传游标不在本机：互联电脑上每条副本的 meta 里记着已覆盖的本地字节数 source.bytes 与锚点 source.anchor
 *   （本地日志头尾各 4KB 的 sha256），与数据同一次提交（helper.ts 的提交协议）。本机只缓存上次看到的。
 * - 本地文件比 source.bytes 短、锚点对不上、或 SessionStore 报了整份替换（onLogReplaced：再次导入的
 *   commitImportUpdate）→ 整份重传成新的一代（stage 分块 + commit 改名，读者看到 generation 变了从头重读）；
 *   否则只传 [source.bytes, 最后一个换行) 的新行（append）。半行不传，等它写完。
 * - 一次读用同一个文件句柄：整份替换走的是 rename，句柄拿着的是旧 inode，读到的恒是同一份文件的一致快照；
 *   替换发生在两次推送之间，下一次锚点必然对不上，再换一代。
 * - 推送带 expect；对不上（上一次在互联电脑上提交了、回执丢了）回 conflict + 现在的 meta，按它重算，所以不会重传、不会乱序。
 *
 * 什么时候传：SessionStore 的钩子只做 O(1) 的标脏（没有共享着的工作区时直接返回：不建定时器、不读文件、不调助手）。
 * 每个关联一个合并定时器（尾随 1.5 秒、最长 5 秒；Windows 没有 ssh 连接复用，取 3 / 8 秒），同一关联同时只有一个推送在飞。
 * 空闲时每 60 秒一次心跳（空推送，盖 link.json 的 aliveAt 与 running）；会话开跑 / 停下时提前补一次。
 * 对账（mirror-state 与本地应传的集合比对：本地有云端无 → 传，云端有本地无 → 删）：共享时、启动时、失败之后、每 10 分钟。
 *
 * 失败从不抛进 record()；本机照常写日志，回来时对账补上的恰好是缺口。按失败的种类重试（2026-12-19 评审后定）：
 * - 传输类（连不上、超时、ssh 断了）、本机读盘出错（配置、会话文件读不出来）与暂态的协议类（关联目录不见了
 *   not-found、连续冲突、助手上传失败）：
 *   退避 5 秒 → 15 秒 → 60 秒，之后一直 60 秒；每次重试先对账（mirror-state），按云端现状重算，不重发旧数据体。
 * - 关联级、换个时间也一样的助手报错（no-identity、refused、助手回不了 JSON、state / remove / unlink 回的 invalid、
 *   心跳也失败的 internal……）：状态 failing，每 10 分钟（slowRetryMs）再试一次；「立即同步」立刻再试。
 * - 某条会话的推送被助手确定性地拒了（invalid、bad-digest、internal 等非传输、非关联级的错）：一批里不止一步就
 *   逐步单推，找出是哪一条；那一条隔离（rejected），这一轮与之后的轮次跳过它，别的会话照传。隔离在这些时候解除：
 *   这条会话被整份替换（onLogReplaced）、用户按「立即同步」、或过了 1 小时（rejectRetryMs，到时随下一次对账重试）。
 *   被隔离的条数进状态（rejectedSessions），界面常显。正常数据走不到这里：超大的行在 mirrorLine 里就换成了占位行。
 * - target-missing（目标共享工作区不在名单里了）：不上传，按心跳的节奏（60 秒）对一次账看它回来没有。
 *
 * 停止共享：先把本机的关联标成 pendingUnlink（原子写 remote.json）并立刻停止上传，再请互联电脑删整个关联目录
 * （先改名进 .trash，对读者立刻消失）；连不上就记着，连上之后删。移除一台互联电脑（设置里）只丢本机的关联，不删副本。
 *
 * 改写规则变了怎么办（2026-12-19，读别的会话的工具结果不再上传）：「副本 = 本地日志逐行过 mirrorLine 的拼接」
 * 只在上传那一刻成立，续传游标不记录是哪一版 mirrorLine 改写的。所以每条关联记一个 transformRev（remote.json）：
 * 低于 MIRROR_TRANSFORM_REV 的关联在第一次对账后清扫一遍——逐条读本机日志里云端已覆盖的那一段（只读本机盘，
 * 不调助手），找带着读别的会话的工具结果 / 调用的行；有的整份换一代（走整份替换的同一条路），没有的不动。
 * 受影响的全部换完、这一轮同步成功了才把 transformRev 记上；中途失败、退出、重启都会从头再扫（换过的那几条
 * 再扫还是「受影响」，会再换一次——多传，不漏）。新建的关联直接记上当前版（云端还什么都没有）。
 *
 * 删副本只认正面证据（2026-12-19 评审后定：删副本是这个服务对别人视图唯一的破坏性动作）。一条副本只在这些时候删：
 * - 本地这条会话的 meta 在（内存索引里，或索引里没有时现读盘），且写着归到了别的工作区 / 不是根会话
 *   （**归档不算**：归档的照传照留）；
 * - 本地这条会话的 meta 与日志都不在盘上了（store.remove 删的就是这两样；索引没建好、meta 坏了而日志还在都不算）；
 * - 用户停止共享（删整个关联）。
 * 「运行时没了 / 换了」「内存索引里没有」「配置读不出来」「正在退出」都不是证据：什么都不删。
 * 运行时一旦作废（stop、移除互联电脑、关联被换掉），它在飞的那一次不再发起任何助手调用（已经在调的让它调完）——
 * 评审时这里出过事：退出时在飞的对账回来，按「已不在 runtimes 里」把这个关联的全部副本当成该删的删光了。
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { createInterface } from "node:readline";
import { isMirroredSession, MIRROR_OWNER_ONLINE_MS, parseMirrorLink, parseMirrorSessionMeta, type MirrorSource } from "../../shared/cloud-mirror.ts";
import type { CloudLinkArgs, CloudLinkFailure, CloudLinkResult, CloudLinkState, CloudLinkView, CloudUnlinkArgs, CloudUnlinkResult } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { isNotFound } from "../fs-errors.ts";
import { loadRemoteConfig, mutateRemoteConfig, type RemoteConfig, type RemoteHostConfig, type RemoteLinkConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { mirrorLine, readsOtherSession } from "./mirror-transform.ts";
import { createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";

/** 上传侧要从会话存储拿的三样（SessionStore 的子集；测试可以直接给真 SessionStore） */
interface MirrorSessionSource {
  list(): Promise<SessionMeta[]>;
  /** 内存索引里的 meta：钩子里 O(1) 判断归属，不读盘 */
  indexedMeta(id: string): SessionMeta | undefined;
  recordPath(id: string): string;
  /** 现读盘上的 meta（null = 不在或读不出来）；内存索引里没有时用它确认，不拿「索引里没有」当证据 */
  readMeta(id: string): Promise<SessionMeta | null>;
}

/** 定时器（测试注入计数用；生产是全局 setTimeout） */
interface MirrorTimers {
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

interface MirrorTuning {
  /** 尾随合并：最后一次标脏之后多久推 */
  debounceMs: number;
  /** 第一次标脏之后最迟多久推（一直在写也不会一直往后拖） */
  maxDelayMs: number;
  /** 空闲时的心跳间隔 */
  heartbeatMs: number;
  /** 定期对账间隔 */
  reconcileMs: number;
  /** 连续失败的退避（最后一档封顶） */
  backoffMs: readonly number[];
  /** 一次推送的数据体上限（stdin）；单条会话一步读的本地字节上限是它的一半 */
  pushBytes: number;
  /** 一次推送的超时 */
  pushTimeoutMs: number;
  /** 一次运行最多推几次（一直在长的会话留到下一轮，别把一个关联占死） */
  maxPushesPerRun: number;
  /** 关联级、换个时间也一样的助手报错之后多久再试（不走传输退避） */
  slowRetryMs: number;
  /** 一条会话的推送被确定性地拒了之后隔离多久 */
  rejectRetryMs: number;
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
  };
}

interface MirrorServiceDeps {
  configPath: string;
  sessions: MirrorSessionSource;
  /** 本地工作区还在不在（共享前校验） */
  hasLocalWorkspace: (id: string) => Promise<boolean>;
  /** 写进 link.json 的 client.version */
  clientVersion: string;
  exec?: SshExecutor;
  /** 此刻在跑的本地会话 id（主进程的 phases 表）；随推送 / 心跳写进 link.json 的 running */
  running?: () => readonly string[];
  /** 共享状态变了（整份）：IPC 层广播给所有窗口 */
  onChange?: (views: CloudLinkView[]) => void;
  now?: () => number;
  timers?: MirrorTimers;
  tuning?: Partial<MirrorTuning>;
}

/** 本机缓存的一条云端副本（meta 里客户端用得着的部分） */
interface CloudCopy {
  generation: number;
  bytes: number;
  source: MirrorSource;
  title: string;
  archived: boolean;
}

/** 换代上传进行中：句柄一直开着（同一个 inode），分块 stage，最后 commit */
interface Staging {
  handle: FileHandle;
  size: number;
  /** 已读并暂存到的本地字节 */
  offset: number;
  /** 互联电脑上暂存文件的字节数 */
  partBytes: number;
  /** 本地日志 [0, 4096) 与已读部分的最后 4096 字节（算锚点） */
  head: Buffer;
  tail: Buffer;
  /** 开始换代时云端的代号（commit 的 expect） */
  generation: number;
  /** 至少 stage 过一次（空日志也要先 stage 一个空的暂存文件，commit 才有东西可改名） */
  started: boolean;
}

interface LinkRuntime {
  link: RemoteLinkConfig;
  computerName: string;
  /** 云端每条副本的现状；null = 不知道（还没对过账 / 上次失败了），下一次运行先 mirror-state */
  cloud: Map<string, CloudCopy> | null;
  reconcileAt: number;
  /** 等着检查的会话（新记录、标题、归属变化、删除都走这里；运行时按「该不该在这个关联里」分成上传或删除） */
  dirty: Set<string>;
  /** 要整份换代的会话（SessionStore 报了整份替换） */
  regenerate: Set<string>;
  /**
   * 这一次运行正在传的会话。它们的副本可能已在互联电脑上提交、回执还没处理（cloud 里还没有）：这时被迁出 / 删掉，
   * 标脏不能只看 cloud，不然这一轮落下的副本要等到下一次对账才删
   */
  uploading: Set<string>;
  staging: Map<string, Staging>;
  /**
   * 改写规则升级后的清扫（见文件头）：null = 这条关联不用扫或已扫完记上了；否则是这次清扫标了要换代的会话，
   * 它们都换完（不在 regenerate、不在 staging）且一轮同步成功，就把 transformRev 记进 remote.json
   */
  sweep: Set<string> | null;
  /** 这个运行时已经扫过一遍了（扫完到记上之间不重复扫；失败重试也不重扫，regenerate 里记着要换的） */
  swept: boolean;
  /** 推送被助手确定性地拒了的会话 → 到什么时候之前不再试（见文件头「失败」） */
  rejected: Map<string, number>;
  state: CloudLinkState;
  failure: CloudLinkFailure | null;
  syncedAt: number | null;
  failures: number;
  /** 上次失败是关联级的确定性报错：按 slowRetryMs 重试，不走传输退避 */
  slow: boolean;
  /** 该补一次心跳（开跑 / 停下、定时） */
  alive: boolean;
  timer: unknown;
  timerKind: "debounce" | "backoff" | "heartbeat" | null;
  firstDirtyAt: number | null;
  inFlight: Promise<void> | null;
  again: boolean;
  disposed: boolean;
}

/**
 * 逐行改写规则的版本：mirrorLine 改了「哪些内容不上传」就加一。
 * 1 = 最早的（图不传、意图召回卡不传、太大的换占位）；2 = 读别的会话的工具结果与调用入参不传
 */
const MIRROR_TRANSFORM_REV = 2;

/** 本机日志的前 bytes 个字节里有没有一行带着读别的会话的工具（老版本改写会原样传上去的那种） */
async function logReadsOtherSession(path: string, bytes: number): Promise<boolean> {
  if (bytes <= 0) return false;
  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream(path, { start: 0, end: bytes - 1, encoding: "utf8" });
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
    if (isNotFound(error)) return false; // 日志不在了：删副本那条路管它
    throw error;
  }
}

/** 推送里的一条（头部进请求（stdin 第一行），数据体按顺序拼在请求行之后） */
interface PushItem {
  sessionId: string;
  op: "append" | "stage" | "commit" | "meta";
  expect: { generation: number; bytes?: number; partBytes?: number };
  length: number;
  sha256: string;
  source?: MirrorSource;
  title?: string;
  createdAt?: number;
  /** append / commit / meta 带：主人本机归档了它（只有 true 才带；缺席 = 没归档） */
  archived?: true;
}

/** 一条会话的下一步：推什么，推成功之后本机记什么 */
interface Step {
  item: PushItem;
  data: Buffer;
  /** 推成功（ok）后调：更新本机缓存 / 暂存进度 */
  commit: (result: PushResult) => Promise<void>;
  /** 这一步没推出去（批次满了、出错了）：释放它占的东西 */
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
/** 一次 mirror-remove 最多删几条（助手的上限是 500） */
const REMOVE_BATCH = 100;
/** stop() 最多等在飞的运行多久 */
const STOP_WAIT_MS = 3000;

/** 运行时已作废（stop / 移除互联电脑 / 关联被换掉）：在飞的这一次就此收手，不再发起任何助手调用 */
class RunAborted extends Error {}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function anchorOf(head: Buffer, tail: Buffer): string {
  return sha256(Buffer.concat([head, tail]));
}

function copyOf(raw: unknown): CloudCopy | null {
  const meta = parseMirrorSessionMeta(raw);
  return meta === null ? null : { generation: meta.generation, bytes: meta.bytes, source: meta.source, title: meta.title, archived: meta.archived };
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
 * 从 position 起读一步：不超过 limit 字节的最长若干整行；第一行就比 limit 长，则恰好这一行（读到它的换行为止）。
 * 回完整行的原始字节（以 \n 结尾）；一个完整行都没有（只剩半行）回空 Buffer。
 * 一步因此要么 ≤ limit，要么是单独一行——一批推送的大小据此有界（见 mirror-transform.ts 文件头）
 */
async function readLines(handle: FileHandle, position: number, size: number, limit: number): Promise<Buffer> {
  const first = await readAt(handle, position, Math.min(limit, size - position));
  const cut = first.lastIndexOf(0x0a);
  if (cut >= 0) return first.subarray(0, cut + 1);
  // 第一行比 limit 长：往后找它的换行，找到了恰好读这一行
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

/** 完整行的原始字节 → 改写后的数据体（逐行 mirrorLine 的拼接） */
function transformLines(raw: Buffer): Buffer {
  const out: string[] = [];
  let start = 0;
  for (;;) {
    const end = raw.indexOf(0x0a, start);
    if (end < 0) break;
    const line = mirrorLine(raw.toString("utf8", start, end));
    if (line !== null) out.push(line);
    start = end + 1;
  }
  return Buffer.from(out.join(""), "utf8");
}

/** 推送条目上的归档标记：只有归档了才带（缺席 = 没归档，与云端 meta 同一口径） */
function archivedOf(meta: SessionMeta): { archived?: true } {
  return meta.archived ? { archived: true } : {};
}

function lastBytes(previous: Buffer, more: Buffer, max: number): Buffer {
  const joined = previous.length === 0 ? more : Buffer.concat([previous, more]);
  return joined.length <= max ? joined : joined.subarray(joined.length - max);
}

/**
 * 关联级的助手报错（不是哪一条会话的问题）：推送遇到它不做逐条隔离，整个关联进 failing。
 * 其中 not-found（关联目录被删，下次对账按同一个 linkId 重建）与 upload-failed（传助手失败，多半是网络）走传输退避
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
const TRANSIENT_CODES = new Set(["not-found", "conflict", "upload-failed"]);

/** 推送被助手确定性地拒了、而且可能只是这一批里某一条的问题 */
function isRejection(error: unknown): error is HelperCallError {
  return error instanceof HelperCallError && !LINK_LEVEL_CODES.has(error.code);
}

/**
 * 这次失败按传输退避重试（true），还是按 slowRetryMs 慢慢重试（false）。只有助手明确回的确定性报错走慢重试；
 * 本机这边的读盘出错（配置、会话文件）按暂时的处理
 */
function isTransient(error: unknown): boolean {
  return !(error instanceof HelperCallError) || TRANSIENT_CODES.has(error.code);
}

function failureOf(error: unknown): CloudLinkFailure {
  if (error instanceof HelperTransportError) return { reason: "offline", unreachable: error.unreachable, detail: error.detail };
  if (error instanceof HelperCallError && error.code === "no-identity") return { reason: "no-name", detail: error.message };
  return { reason: "helper", detail: error instanceof Error ? error.message.slice(0, 300) : String(error) };
}

export class MirrorService {
  private readonly deps: Required<Omit<MirrorServiceDeps, "tuning">> & { tuning: MirrorTuning };
  /** 本地工作区 id → 关联（含 pendingUnlink 的） */
  private readonly runtimes = new Map<string, LinkRuntime>();
  /** ssh 目标 → 助手的远端路径（ensureHelper 每次要一个 test -f 往返，推送频繁，记住它；助手跑不起来时作废） */
  private readonly helperPaths = new Map<string, string>();
  private lastViewsKey = "";
  /** stop() 之后：不再建运行时（在途的 link() 回来也不建） */
  private stopped = false;

  constructor(deps: MirrorServiceDeps) {
    this.deps = {
      ...deps,
      exec: deps.exec ?? createSystemSshExecutor(),
      running: deps.running ?? (() => []),
      onChange: deps.onChange ?? (() => undefined),
      now: deps.now ?? (() => Date.now()),
      timers: deps.timers ?? { set: (run, ms) => setTimeout(run, ms).unref(), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
      tuning: { ...defaultMirrorTuning(), ...deps.tuning },
    };
  }

  /** 启动：读本机的关联，每个排一次对账（有 pendingUnlink 的去删副本）。没有关联什么都不做 */
  async start(): Promise<void> {
    const config = await loadRemoteConfig(this.deps.configPath).catch(() => null);
    if (config === null || this.stopped) return;
    for (const link of config.links) {
      const rt = this.addRuntime(link, config);
      this.schedule(rt, 0);
    }
    this.emit();
  }

  /**
   * 应用退出 / 测试收尾：停掉所有定时器、关掉换代中的文件句柄，再等在飞的那一次落地（最多 3 秒；
   * 卡住的 ssh 不拖住退出——它自己的超时会收掉）
   */
  async stop(): Promise<void> {
    this.stopped = true;
    const inFlight: Promise<void>[] = [];
    for (const rt of [...this.runtimes.values()]) {
      if (rt.inFlight !== null) inFlight.push(rt.inFlight);
      await this.dispose(rt);
    }
    if (inFlight.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled(inFlight), new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS)))]);
    clearTimeout(timer);
  }

  // ---------------------------------------------------------------------------
  // SessionStore 的钩子：同步、O(1)，只标脏
  // ---------------------------------------------------------------------------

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
    this.touch(id, false);
  }

  /** 一条会话开跑 / 停下：它所在的关联提前补一次心跳（running 变了） */
  onPhase(id: string): void {
    if (this.runtimes.size === 0) return;
    const rt = this.linkOf(this.deps.sessions.indexedMeta(id));
    if (rt === null) return;
    rt.alive = true;
    this.schedule(rt);
  }

  /**
   * 标脏：这条会话应该在某个关联里（归属的工作区共享着、是根会话；归档的也算）→ 那个关联标脏；
   * 它曾在别的关联的云端副本里（迁出 / 删了）→ 那个关联也标脏，运行时把副本删掉
   */
  private touch(id: string, replaced: boolean): void {
    if (this.runtimes.size === 0) return; // 没有共享着的工作区：不建定时器、不读文件、不调助手
    const target = this.linkOf(this.deps.sessions.indexedMeta(id));
    for (const rt of this.runtimes.values()) {
      if (rt.link.pendingUnlink) continue;
      if (rt === target || rt.cloud?.has(id) === true || rt.staging.has(id) || rt.uploading.has(id)) {
        rt.dirty.add(id);
        if (replaced && rt === target) {
          rt.regenerate.add(id);
          rt.rejected.delete(id); // 整份换了：被拒的那份内容不在了，再试
        }
        this.schedule(rt);
      }
    }
  }

  /** 这条会话该在哪个关联里（不该共享是 null） */
  private linkOf(meta: SessionMeta | undefined): LinkRuntime | null {
    if (meta === undefined || meta.workspaceId === null) return null;
    const rt = this.runtimes.get(meta.workspaceId);
    if (rt === undefined || rt.link.pendingUnlink) return null;
    return isMirroredSession(meta, rt.link.localWorkspaceId) ? rt : null;
  }

  // ---------------------------------------------------------------------------
  // 共享 / 停止共享 / 立刻同步 / 状态（IPC）
  // ---------------------------------------------------------------------------

  /** 共享状态（整份）；顺手按配置刷新互联电脑的显示名 */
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
    if (!(await this.deps.hasLocalWorkspace(args.localWorkspaceId))) {
      return { ok: false, failure: "not-found", detail: `no local workspace ${args.localWorkspaceId}` };
    }
    const config = await loadRemoteConfig(this.deps.configPath);
    const host = config?.hosts.find((candidate) => candidate.id === args.computerId);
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
    const next = await mutateRemoteConfig(this.deps.configPath, (current) => ({
      ...current,
      links: [...current.links.filter((existing) => existing.localWorkspaceId !== link.localWorkspaceId), link],
    }));
    // 正在退出：关联记下了，下次启动从对账开始；这里不再建运行时、不起定时器
    if (this.stopped) return { ok: true };
    const rt = this.addRuntime(link, next);
    rt.cloud = new Map(); // 刚建的关联：云端什么都没有，不用先对账
    rt.reconcileAt = this.deps.now();
    for (const meta of await this.deps.sessions.list()) {
      if (this.linkOf(meta) === rt) rt.dirty.add(meta.id);
    }
    this.emit();
    this.schedule(rt, 0);
    return { ok: true };
  }

  /**
   * 停止共享：先在本机标 pendingUnlink 并停止上传（原子写），再删互联电脑上的整个关联。
   * deleted = 已经删了；false = 连不上，记着，退避重试（状态 pending-unlink）
   */
  async unlink(args: CloudUnlinkArgs): Promise<CloudUnlinkResult> {
    const rt = this.runtimes.get(args.localWorkspaceId);
    if (rt === undefined) return { ok: true, deleted: true };
    if (!rt.link.pendingUnlink) {
      rt.link = { ...rt.link, pendingUnlink: true };
      rt.dirty.clear();
      rt.regenerate.clear();
      await mutateRemoteConfig(this.deps.configPath, (current) => ({
        ...current,
        links: current.links.map((link) => (link.linkId === rt.link.linkId ? { ...link, pendingUnlink: true } : link)),
      }));
      this.emit();
    }
    // 在飞的推送先让它落完（它落下的东西随整个关联一起删），再删
    await this.runNow(rt);
    return { ok: true, deleted: !this.runtimes.has(args.localWorkspaceId) };
  }

  /** 本地工作区被移除：共享着就停止共享（删互联电脑上的副本，连不上就记着） */
  async onWorkspaceRemoved(localWorkspaceId: string): Promise<void> {
    if (!this.runtimes.has(localWorkspaceId)) return;
    await this.unlink({ localWorkspaceId });
  }

  /** 立刻同步一次（界面的「立即同步」）：退避作废、先对账 */
  async syncNow(args: CloudUnlinkArgs): Promise<void> {
    const rt = this.runtimes.get(args.localWorkspaceId);
    if (rt === undefined) return;
    rt.cloud = null;
    rt.failures = 0;
    rt.slow = false;
    rt.rejected.clear();
    await this.runNow(rt);
  }

  /** 一台互联电脑从配置里移除了（setup-service 已从 remote.json 删掉这些关联）：本机这一侧收摊，互联电脑上不动 */
  async dropComputer(computerId: string): Promise<void> {
    for (const rt of [...this.runtimes.values()]) {
      if (rt.link.computerId === computerId) await this.dispose(rt);
    }
    this.emit();
  }

  // ---------------------------------------------------------------------------
  // 关联的生命周期与调度
  // ---------------------------------------------------------------------------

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
      rejected: new Map(),
      state: link.pendingUnlink ? "pending-unlink" : "syncing",
      failure: null,
      syncedAt: null,
      failures: 0,
      slow: false,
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

  /**
   * 排一次运行（合并）：尾随 debounceMs、最迟 maxDelayMs。退避中不提前（连不上时不因为新记录就猛连）；
   * 在飞时记一笔，落地后再排
   */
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

  /** 现在就跑一次（在飞的先等它落地），等这一次跑完 */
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
      // 目标共享工作区不在名单里：不上传，按心跳的节奏对账看它回来没有（新记录不提前叫醒）
      this.setTimer(rt, "backoff", heartbeatMs);
      return;
    }
    if (rt.again || rt.dirty.size > 0 || rt.staging.size > 0) {
      rt.again = false;
      this.schedule(rt);
      return;
    }
    this.setTimer(rt, "heartbeat", this.deps.tuning.heartbeatMs);
  }

  // ---------------------------------------------------------------------------
  // 一次运行：删副本（停止共享）/ 对账 / 删多余的 / 上传 / 心跳
  // ---------------------------------------------------------------------------

  private async run(rt: LinkRuntime): Promise<void> {
    const pending = [...rt.dirty];
    const rejectedBefore = new Set(rt.rejected.keys());
    let ssh: string | null = null;
    try {
      // 读不出配置（读盘出错）是暂时的失败，不是「互联电脑没了」：走 catch 的退避，什么都不删、不收摊
      const config = await loadRemoteConfig(this.deps.configPath);
      this.ensureLive(rt);
      const host = config?.hosts.find((candidate) => candidate.id === rt.link.computerId);
      if (config === null || host === undefined || !config.links.some((link) => link.linkId === rt.link.linkId)) {
        // 互联电脑或这条关联已经不在配置里了（移除时 setup-service 会通知；这里兜底）：本机收摊，互联电脑上不动
        await this.dispose(rt);
        this.emit();
        return;
      }
      rt.computerName = host.name;
      ssh = host.ssh;
      if (rt.link.pendingUnlink) {
        await this.call(rt, host, "mirror-unlink", { linkId: rt.link.linkId, identityId: rt.link.ownerId });
        await mutateRemoteConfig(this.deps.configPath, (current) => ({
          ...current,
          links: current.links.filter((link) => link.linkId !== rt.link.linkId),
        }));
        await this.dispose(rt);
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
        // 这一轮隔离了会话：心跳必推——它也失败（磁盘满、助手坏了）说明不是那几条的问题，隔离作废（见 catch）
        const isolated = [...rt.rejected.keys()].some((id) => !rejectedBefore.has(id));
        if (rt.alive || isolated) await this.push(rt, host, []);
        rt.state = rt.dirty.size === 0 && rt.staging.size === 0 ? "synced" : "syncing";
        rt.failure = null;
        rt.failures = 0;
        rt.slow = false;
        if (rt.state === "synced") rt.syncedAt = this.deps.now();
        await this.finishSweep(rt);
      }
    } catch (error) {
      // 作废了：这一次就此收手，状态也不动（运行时已经不在了，没人看）
      if (error instanceof RunAborted || rt.disposed) return;
      for (const id of pending) rt.dirty.add(id);
      for (const id of [...rt.rejected.keys()]) {
        if (rejectedBefore.has(id)) continue;
        rt.rejected.delete(id); // 这一轮的隔离不作数：整个关联都出了错，下次连同它们一起再试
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
        if (error instanceof HelperCallError && (error.code === "bad-output" || error.code === "bad-exit") && ssh !== null) this.helperPaths.delete(ssh);
      }
    }
    this.emit();
  }

  /**
   * 对账：读云端现状（关联目录被人删了就按同一个 linkId 重建），云端有、本地不该有的删掉，本地该有的全部标脏
   * （逐条比对字节数与锚点，没变的不会产生推送）。回 false = 目标共享工作区已不在名单里，不上传
   */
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
      if (meta !== null) cloud.set(meta.sessionId, { generation: meta.generation, bytes: meta.bytes, source: meta.source, title: meta.title, archived: meta.archived });
    }
    rt.cloud = cloud;
    rt.reconcileAt = this.deps.now();
    if (typeof data === "object" && data !== null && Reflect.get(data, "targetMissing") === true) {
      rt.state = "target-missing";
      rt.failure = null;
      rt.failures = 0;
      return false;
    }
    for (const id of cloud.keys()) rt.dirty.add(id);
    for (const meta of await this.deps.sessions.list()) {
      if (this.linkOf(meta) === rt) rt.dirty.add(meta.id);
    }
    if (!rt.swept) {
      // 改写规则升级后的清扫：只读本机盘，按云端每条副本已覆盖的字节数看那一段（之后的新行本来就按新规则传）
      const sweep = new Set<string>();
      for (const [id, copy] of cloud) {
        if (await logReadsOtherSession(this.deps.sessions.recordPath(id), copy.source.bytes)) sweep.add(id);
      }
      this.ensureLive(rt);
      for (const id of sweep) rt.regenerate.add(id);
      rt.sweep = sweep;
      rt.swept = true;
    }
    return true;
  }

  /** 清扫标的都换完了、这一轮同步成功了：把 transformRev 记进 remote.json（原子写），之后不再扫 */
  private async finishSweep(rt: LinkRuntime): Promise<void> {
    const sweep = rt.sweep;
    if (sweep === null || rt.state !== "synced") return;
    // 副本已经不在云端的（这期间删掉、迁出、留在本地了）不用再等它换代
    if ([...sweep].some((id) => rt.cloud?.has(id) === true && (rt.regenerate.has(id) || rt.staging.has(id)))) return;
    await mutateRemoteConfig(this.deps.configPath, (current) => ({
      ...current,
      links: current.links.map((link) => (link.linkId === rt.link.linkId ? { ...link, transformRev: MIRROR_TRANSFORM_REV } : link)),
    }));
    rt.link = { ...rt.link, transformRev: MIRROR_TRANSFORM_REV };
    rt.sweep = null;
  }

  private async upload(rt: LinkRuntime, host: RemoteHostConfig): Promise<void> {
    const cloud = rt.cloud;
    if (cloud === null) return;
    // 先删：有正面证据不该在这个关联里的（迁出、删掉、变成子会话……；归档不在其列。见文件头「删副本只认正面证据」）
    const stale: string[] = [];
    const queue: string[] = [];
    const now = this.deps.now();
    const dirty = [...rt.dirty];
    rt.dirty.clear();
    for (const [index, id] of dirty.entries()) {
      let verdict: "share" | "remove" | "keep";
      try {
        verdict = await this.verdictOf(rt, id);
      } catch (error) {
        for (const left of dirty.slice(index)) rt.dirty.add(left);
        for (const id of [...stale, ...queue]) rt.dirty.add(id);
        throw error;
      }
      if (verdict === "share") {
        const until = rt.rejected.get(id);
        if (until !== undefined && now < until) continue; // 隔离中：跳过（到期后随对账重试）
        rt.rejected.delete(id);
        queue.push(id);
      } else if (verdict === "remove" && (cloud.has(id) || rt.staging.has(id))) stale.push(id);
    }
    this.ensureLive(rt);
    for (const id of stale) await this.abortOne(rt, id);
    for (let start = 0; start < stale.length; start += REMOVE_BATCH) {
      const chunk = stale.slice(start, start + REMOVE_BATCH);
      try {
        await this.call(rt, host, "mirror-remove", { linkId: rt.link.linkId, identityId: rt.link.ownerId, sessionIds: chunk });
      } catch (error) {
        for (const id of [...stale.slice(start), ...queue]) rt.dirty.add(id);
        throw error;
      }
      for (const id of chunk) cloud.delete(id);
    }
    // 再传：一批里每条会话至多一步，推完按回执更新，直到都追平
    for (const id of queue) rt.uploading.add(id);
    try {
      await this.uploadQueue(rt, host, cloud, queue);
    } finally {
      rt.uploading.clear();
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
          const step = await this.plan(rt, id, cloud.get(id));
          if (step === null) continue;
          steps.push(step);
          bytes += step.data.length;
          next.push(id);
        }
      } catch (error) {
        for (const step of steps) await step.discard();
        for (const id of active) rt.dirty.add(id);
        throw error;
      }
      if (steps.length === 0) return;
      let results: (PushResult | null)[];
      try {
        results = await this.pushIsolating(rt, host, steps);
      } catch (error) {
        for (const step of steps) await step.discard();
        for (const id of active) rt.dirty.add(id);
        throw error;
      }
      for (const [index, step] of steps.entries()) {
        const result = results[index];
        const id = step.item.sessionId;
        if (result === null) {
          // 助手确定性地拒了这一条：隔离，别的照传（见文件头「失败」）
          await step.discard();
          if (rt.staging.has(id)) rt.regenerate.add(id);
          await this.abortOne(rt, id);
          rt.rejected.set(id, this.deps.now() + this.deps.tuning.rejectRetryMs);
          continue;
        }
        if (result !== undefined && result.ok) {
          await step.commit(result);
          continue;
        }
        await step.discard();
        // conflict：云端不是我以为的样子（上一次提交了、回执丢了；或换代暂存对不上）→ 采用回执里的现状重算
        if (result?.meta === null) cloud.delete(id);
        else if (result !== undefined && result.meta !== null) cloud.set(id, result.meta);
        // 换代途中撞上冲突：照样要换（锚点对得上时只有这个标记记得——改写规则升级后的清扫就是这种）
        if (rt.staging.has(id)) rt.regenerate.add(id);
        await this.abortOne(rt, id);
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
   * 推一批；助手确定性地拒了整批（不是传输错、不是关联级的错）就逐步单推，找出是哪一条。
   * 回与 steps 同序的结果，null = 这一步单推也被拒了（调用方隔离那条会话）。别的错照抛
   */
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

  /**
   * 一条会话的下一步（只读本地，不改任何状态；推成功后由 step.commit 记账）。null = 已经追平
   */
  private async plan(rt: LinkRuntime, id: string, copy: CloudCopy | undefined): Promise<Step | null> {
    const meta = this.deps.sessions.indexedMeta(id);
    // 推之前按此刻的 meta 再判一次：判定之后到这里的几次 await 之间，会话可能刚被设成留在本地 / 迁出——
    // 那就一个字节都不传（副本由它触发的下一轮删）
    if (meta === undefined || this.linkOf(meta) !== rt) return null;
    const staging = rt.staging.get(id);
    if (staging !== undefined) return this.stageStep(rt, id, meta, staging);
    let handle: FileHandle;
    try {
      handle = await open(this.deps.sessions.recordPath(id), "r");
    } catch (error) {
      // 还没有日志（新会话第一条记录还没落）：等它落了再传。绝不替它建文件
      if (isNotFound(error)) return null;
      throw error;
    }
    let keep = false;
    try {
      const size = (await handle.stat()).size;
      if (copy !== undefined) {
        const replaced = rt.regenerate.has(id) || size < copy.source.bytes || !(await this.anchorMatches(handle, copy.source));
        if (replaced) {
          keep = true;
          return await this.startStaging(rt, id, meta, handle, copy);
        }
      }
      const from = copy?.source.bytes ?? 0;
      const raw = size > from ? await readLines(handle, from, size, this.deps.tuning.pushBytes / 2) : Buffer.alloc(0);
      if (raw.length === 0) {
        // 没有新字节：标题或归档变了只换云端的 meta（日志一个字节不动）
        if (copy === undefined || (copy.title === meta.title && copy.archived === meta.archived)) return null;
        const item: PushItem = {
          sessionId: id,
          op: "meta",
          expect: { generation: copy.generation, bytes: copy.bytes },
          length: 0,
          sha256: sha256(Buffer.alloc(0)),
          title: meta.title,
          createdAt: meta.createdAt,
          ...archivedOf(meta),
        };
        return this.simpleStep(rt, item, Buffer.alloc(0));
      }
      const end = from + raw.length;
      const head = await readAt(handle, 0, Math.min(ANCHOR_WINDOW, end));
      const tail = await readAt(handle, Math.max(0, end - ANCHOR_WINDOW), Math.min(ANCHOR_WINDOW, end));
      const data = transformLines(raw);
      const item: PushItem = {
        sessionId: id,
        op: "append",
        expect: { generation: copy?.generation ?? 0, bytes: copy?.bytes ?? 0 },
        length: data.length,
        sha256: sha256(data),
        source: { bytes: end, anchor: anchorOf(head, tail) },
        title: meta.title,
        createdAt: meta.createdAt,
        ...archivedOf(meta),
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

  /** append / meta：推成功后本机缓存换成回执里的 meta */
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

  /** 开始换代：句柄留着（同一个 inode），第一步是从 0 开始暂存 */
  private async startStaging(rt: LinkRuntime, id: string, meta: SessionMeta, handle: FileHandle, copy: CloudCopy): Promise<Step> {
    const staging: Staging = {
      handle,
      size: (await handle.stat()).size,
      offset: 0,
      partBytes: 0,
      head: Buffer.alloc(0),
      tail: Buffer.alloc(0),
      generation: copy.generation,
      started: false,
    };
    rt.staging.set(id, staging);
    rt.regenerate.delete(id); // 换代途中再来一次整份替换会重新标上，换完再换一次
    return this.stageStep(rt, id, meta, staging);
  }

  /** 换代的下一步：还有完整行就 stage 一块，读完了就 commit */
  private async stageStep(rt: LinkRuntime, id: string, meta: SessionMeta, staging: Staging): Promise<Step> {
    const raw = staging.offset < staging.size ? await readLines(staging.handle, staging.offset, staging.size, this.deps.tuning.pushBytes / 2) : Buffer.alloc(0);
    if (raw.length === 0 && staging.started) {
      const item: PushItem = {
        sessionId: id,
        op: "commit",
        expect: { generation: staging.generation, partBytes: staging.partBytes },
        length: 0,
        sha256: sha256(Buffer.alloc(0)),
        source: { bytes: staging.offset, anchor: anchorOf(staging.head, staging.tail) },
        title: meta.title,
        createdAt: meta.createdAt,
        ...archivedOf(meta),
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
    const data = transformLines(raw);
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

  /** 放弃一条的换代（关句柄）；被放弃的换代下次从头来 */
  private async abortOne(rt: LinkRuntime, id: string): Promise<void> {
    const staging = rt.staging.get(id);
    if (staging === undefined) return;
    rt.staging.delete(id);
    await staging.handle.close().catch(() => undefined);
  }

  private async abortStaging(rt: LinkRuntime): Promise<void> {
    for (const id of [...rt.staging.keys()]) {
      // 换代没做完：下次还要换（锚点对得上的情况下只有这个标记记得它该换）
      rt.regenerate.add(id);
      await this.abortOne(rt, id);
    }
  }

  /** 一次 mirror-push：steps 为空 = 心跳。回每一步的结果（与 steps 同序） */
  private async push(rt: LinkRuntime, host: RemoteHostConfig, steps: readonly Step[]): Promise<PushResult[]> {
    const running = this.deps.running().filter((id) => this.linkOf(this.deps.sessions.indexedMeta(id)) === rt);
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

  /**
   * 这次运行的运行时还作数吗：作废（stop / 移除互联电脑 / 停止共享删完）或被同一个工作区的新关联换掉了 → 抛 RunAborted。
   * 每次发起助手调用前查一次（call 里），await 之后要据此做决定的地方也查
   */
  private ensureLive(rt: LinkRuntime): void {
    if (rt.disposed || this.runtimes.get(rt.link.localWorkspaceId) !== rt) throw new RunAborted("link runtime was disposed");
  }

  /**
   * 一条标脏的会话该怎么办（只读本地，不看云端）：share = 该在这个关联里；remove = 有正面证据它不该在了；
   * keep = 说不准（索引里没有、盘上的 meta 读不出来但日志还在……），云端副本原样留着
   */
  private async verdictOf(rt: LinkRuntime, id: string): Promise<"share" | "remove" | "keep"> {
    const meta = this.deps.sessions.indexedMeta(id) ?? (await this.deps.sessions.readMeta(id)) ?? undefined;
    if (meta !== undefined) {
      if (rt.link.pendingUnlink) return "keep"; // 停止共享中：整个关联一起删，不逐条动
      return isMirroredSession(meta, rt.link.localWorkspaceId) ? "share" : "remove";
    }
    // meta 不在：只有日志也不在了才算删了（store.remove 删的就是这两样）
    try {
      await stat(this.deps.sessions.recordPath(id));
      return "keep";
    } catch (error) {
      if (isNotFound(error)) return "remove";
      throw error;
    }
  }

  private async call(rt: LinkRuntime | null, host: RemoteHostConfig, cmd: string, args: Record<string, unknown>, body?: string): Promise<unknown> {
    if (rt !== null) this.ensureLive(rt);
    let helperPath = this.helperPaths.get(host.ssh);
    if (helperPath === undefined) {
      helperPath = await ensureHelper(this.deps.exec, host.ssh);
      this.helperPaths.set(host.ssh, helperPath);
    }
    if (rt !== null) this.ensureLive(rt);
    return callHelper<unknown>(this.deps.exec, host.ssh, helperPath, { cmd, args }, this.deps.tuning.pushTimeoutMs, body);
  }

  // ---------------------------------------------------------------------------
  // 状态
  // ---------------------------------------------------------------------------

  private views(): CloudLinkView[] {
    return [...this.runtimes.values()].map((rt) => ({
      localWorkspaceId: rt.link.localWorkspaceId,
      computerId: rt.link.computerId,
      computerName: rt.computerName,
      cloudWorkspaceId: rt.link.cloudWorkspaceId,
      cloudWorkspaceName: rt.link.cloudWorkspaceName,
      state: rt.link.pendingUnlink ? "pending-unlink" : rt.state,
      syncedAt: rt.syncedAt,
      // 留在本地的不算「待同步」（它在等的只是删副本；数字里带上它，等于在状态里透露它存在过）
      pendingSessions: rt.link.pendingUnlink
        ? 0
        : [...new Set([...rt.dirty, ...rt.staging.keys()])].filter((id) => this.deps.sessions.indexedMeta(id)?.keepLocal !== true).length,
      rejectedSessions: rt.link.pendingUnlink ? 0 : [...rt.rejected.keys()].filter((id) => this.linkOf(this.deps.sessions.indexedMeta(id)) === rt).length,
      failure: rt.link.pendingUnlink || rt.state !== "failing" ? null : rt.failure,
    }));
  }

  /** 变了才推（同一份状态不重复广播） */
  private emit(): void {
    const views = this.views();
    const key = JSON.stringify(views);
    if (key === this.lastViewsKey) return;
    this.lastViewsKey = key;
    this.deps.onChange(views);
  }
}
