/**
 * 共享工作区（服务器上的 Claude Code 会话）的契约 —— IPC 四层契约的第 1 层。
 *
 * 一台服务器上的一个项目目录 = 侧栏里的一个共享工作区组；组里的会话来自同一台机器，
 * 但可能是不同的人开的（我 / 朋友 / 经 Orca 或命令行开、账本里没有署名的）。
 * 主进程只回**摘要**（标题、状态、最后活动、谁开的），不回对话内容。
 *
 * 规矩（2026-12-19 产品定）：**只有开会话的人能接着聊**。别人的会话、未署名的会话，谁都只能看——
 * 不能发话、不能停、也没有复制 / 分叉的入口。同一个人在几台电脑上用同一个身份 id，几台都算他自己。
 *
 * 现阶段数据源只有 fixture（环境变量 ORBITA_REMOTE_FIXTURE 打开）；没开时 list 回 null，
 * 侧栏不出现共享工作区，行为与没有这个功能时一样。
 */
import { isLinkId } from "./cloud-mirror.ts";
import type { RemoteWorkspaceNotes } from "./remote-notes.ts";
import type { IntentRecallRecord, SessionRecord } from "./session.ts";

/**
 * 远程会话的状态（Claude Code 一侧的口径，不是本地 SessionRunState）：
 * - running：正在跑一轮
 * - waiting：一轮跑完、轮到人说话，还没有人回（只有开它的人能回：author.id === me 才算等我；很久没人回由数据源降成 idle）
 * - failed：最近一轮出错停下
 * - idle：没在跑、也不在等（做完且看过，或很久没动）
 */
export type RemoteSessionState = "running" | "waiting" | "failed" | "idle";

/**
 * 会话的署名（2026-12-18 起：身份是每台互联电脑上各自的一份，人自己起名）。
 *
 * 互联电脑上有一份名册（~/.orbita-shared/people.json：id → 现在的名字）。id 是客户端第一次在这台互联电脑上
 * 起名时随机生成的不透明串（不由主机名 / IP / 账号推出来）；账本、回合锁里只记 id，名字读的时候按名册现查——
 * 所以改名之后，这个人过去的会话全部换成新名字。不在名册里的 id（含改版前的旧账本条目）不署名（null）。
 * 给别人看的只有名字：没有设备名、主机名、IP、邮箱。
 */
export interface RemoteAuthor {
  /** 这台互联电脑名册里的身份 id（不同互联电脑上的 id 互不相干） */
  id: string;
  /** 名册里现在的名字 */
  name: string;
}

export interface RemoteSessionSummary {
  /** 主机名（与所属工作区相同；冗余一份，单条摘要拿出去也能自述来源） */
  host: string;
  /** 服务器上的项目目录（绝对路径） */
  dir: string;
  /** Claude Code 的会话 id */
  id: string;
  title: string;
  author: RemoteAuthor | null;
  state: RemoteSessionState;
  /** 最后活动时间（epoch ms） */
  lastActiveAt: number;
  /**
   * 这条不是互联电脑上的 Claude Code 会话，而是某人**本机**会话经互联电脑同步来的只读副本（2026-12-19，
   * 云端布局见 shared/cloud-mirror.ts）。缺席 = 互联电脑上的 Claude Code 会话。
   * 规矩：看得见取决于记录在哪（互联电脑上有副本），能不能动取决于它在哪跑（主人自己的电脑）——
   * 谁都不能在这里发话或停；author 是主人（id 同他在这台互联电脑上的身份，名字按名册现查），
   * state 只会是 running（主人在线且那条在跑）或 idle。
   * 本机自己共享上去的那些不在快照里（它们已经在本地工作区里了）；author.id 等于 me 的是我**另一台**电脑传的。
   */
  origin?: RemoteMirrorOrigin;
  /**
   * 这条会话是开它的人的 Orbita 智能体交给互联电脑的（交接，shared/handoff.ts）：助手账本里它第一轮的 start 带
   * via=agent。署名仍是那个人（author），界面在旁边标「智能体交来的」，读的人分得清是人发的还是智能体发的。
   * 缺席 = 人发的（或老账本）
   */
  byAgent?: true;
}

/** 镜像会话的来历（RemoteSessionSummary.origin） */
export interface RemoteMirrorOrigin {
  kind: "mirror";
  /** 互联电脑上 mirrors/<linkId>/：主人那台电脑上的一条共享关联 */
  linkId: string;
  /**
   * 最近一次成功同步的时刻。互联电脑的钟盖的（不是主人的钟），按这次同步量到的「互联电脑钟 − 本机钟」换算到本机钟，
   * 界面直接拿它算「多久前同步」
   */
  syncedAt: number;
  /** 主人的 Orbita 此刻在线（互联电脑钟：now − link.aliveAt < MIRROR_OWNER_ONLINE_MS） */
  ownerOnline: boolean;
  /** 本版认得这条副本的记录格式（isReadableMirrorFormat）；false = 照常列出，打开时说这个版本看不了 */
  readable: boolean;
  /**
   * 主人在本机把它归档了（meta.archived，见 shared/cloud-mirror.ts）：侧栏不放进普通行，收进这个人小组末尾的
   * 「已归档 · N」里；打开、只读、在线 / 同步标记都与别的副本一样。缺席 = 没归档
   */
  archived?: true;
}

/**
 * 连不上的原因码（句子由 renderer 按语言拼，主进程不出界面文案）：
 * timeout = 连接超时；refused = 主机拒绝连接；auth = 认证没过；unknown = 其他。
 */
export type RemoteOfflineReason = "timeout" | "refused" | "auth" | "unknown";

/**
 * 与服务器的连接状态。online 带上次同步的时刻；offline 带上次尝试的时刻与原因码，
 * 以及上一次成功同步的时刻（从没连上过是 null）。
 */
export type RemoteConnection =
  | { status: "online"; syncedAt: number }
  | { status: "offline"; triedAt: number; reason: RemoteOfflineReason; syncedAt: number | null };

export interface RemoteWorkspace {
  /**
   * 互联电脑名单（~/.orbita-shared/workspaces.json）里这个共享工作区的 id（`ws-` + 12 位十六进制，助手登记时生成）。
   * 把本地工作区共享到这里时按它指（目录可能被改名、同名目录可能被重新登记，id 不会）
   */
  id: string;
  host: string;
  dir: string;
  /** 工作区的名字：服务器名单（~/.orbita-shared/workspaces.json）里登记的那个，两边的人看到同一个 */
  name: string;
  /**
   * true = 名单里登记的目录在服务器上已经不存在（被删 / 挪走）。会话列表恒为空；
   * 工作区照样回、照样显示——悄悄吞掉会让人以为数据丢了（2026-12-05 主会话定的口径）。
   * 缺席 = 目录在。
   */
  missing?: true;
  /**
   * 我在这台互联电脑上的身份 id（RemoteAuthor.id 的口径）：author.id 等于它的会话归进「我」。
   * null = 我还没在这台互联电脑上起名（或名册里已经没有我的 id）——在起名之前不能用这台互联电脑上的共享工作区，
   * 界面在组里只给起名的入口。连不上时沿用上一次同步到的。
   */
  me: string | null;
  connection: RemoteConnection;
  /** 连不上时是上一次同步到的那份（可能为空） */
  sessions: RemoteSessionSummary[];
  /**
   * 这个共享工作区里的留言（shared/remote-notes.ts）：跟着同一次同步带回来，不另轮询。
   * 没人留过言是空列表；连不上时是上一次同步到的那份
   */
  notes: RemoteWorkspaceNotes;
}

export interface RemoteSnapshot {
  workspaces: RemoteWorkspace[];
  /**
   * true = 开发用合成数据（ORBITA_REMOTE_FIXTURE）。对话区在还没读过任何记录时（新开、第一句还没发）
   * 靠它标出「合成数据」；真实数据源不给这个字段。
   */
  fixture?: true;
}

export const remoteChannels = {
  /** 读一次全部共享工作区的摘要；没开数据源回 null */
  list: "remote:list",
  /** 重新连一次某个共享工作区（host + dir）；回整份新快照 */
  retry: "remote:retry",
} as const;

/**
 * 真实数据源的订阅与推送（fixture 模式不用这两个半）：
 * - subscribe / unsubscribe：renderer 订阅 / 退订。有订阅者时主进程每 5 秒同步一次，没有就不轮询。
 * - snapshot：同步结果有变化时推给所有主窗口，载荷是整份 RemoteSnapshot；配置文件被删掉时推 null。
 *   fixture 模式下 subscribe 立即给订阅的那个窗口推一份 fixture。
 */
export const remotePushChannels = {
  subscribe: "remote:subscribe",
  unsubscribe: "remote:unsubscribe",
  snapshot: "remote:snapshot",
} as const;

/**
 * 一条互联电脑会话的坐标：`cloud:<互联电脑>/<共享工作区 id>/<会话 id>`，镜像会话在会话 id 前多一段关联 id。
 * 标题在人与人之间不唯一，会话 id 在互联电脑之间也可能重（同一条本机会话共享到两台互联电脑），所以三段都带上；
 * 匹配按整串比，不解析（互联电脑的名字是人起的，里面可能有 /）。read_task / read_others 的 ref 与输入框里的会话胶囊共用它
 */
export function cloudRefOf(workspace: Pick<RemoteWorkspace, "host" | "id">, session: Pick<RemoteSessionSummary, "id" | "origin">): string {
  const link = session.origin === undefined ? "" : `${session.origin.linkId}/`;
  return `cloud:${workspace.host}/${workspace.id}/${link}${session.id}`;
}

/** 我的 = 署名的 id 就是这个工作区的 me；没起名（me 为 null 或空）时谁的都不是我的 */
export function isMyRemoteSession(workspace: Pick<RemoteWorkspace, "me">, session: Pick<RemoteSessionSummary, "author">): boolean {
  return session.author !== null && workspace.me !== null && workspace.me !== "" && session.author.id === workspace.me;
}

/** retry 的入参：哪一台主机上的哪个目录 */
export interface RemoteWorkspaceRef {
  host: string;
  dir: string;
}

/** IPC 入参当不可信数据：retry 只认两个非空字符串 */
export function isRemoteWorkspaceRef(value: unknown): value is RemoteWorkspaceRef {
  if (typeof value !== "object" || value === null) return false;
  const host: unknown = Reflect.get(value, "host");
  const dir: unknown = Reflect.get(value, "dir");
  return typeof host === "string" && host !== "" && typeof dir === "string" && dir !== "";
}

// ———————————————————— 对话区：读记录 / 发话 / 停 / 订阅增量（2026-12-05） ————————————————————
//
// 点开一条远程会话 = 在主对话区用本地会话同一套渲染组件看它的记录；在里面发话 = 在互联电脑上起一个
// Claude Code 回合（免确认模式，无界面没法弹确认）。只有开它的人（author.id === me）能发、能停；
// 别人的、未署名的只读（read-only），主进程按快照里这条的署名拒，互联电脑上的助手按它记着的会话主人再拒一次
// （主人一经记下就不会因为账本变长而丢）。
// 同一个人两台电脑同时发：一条会话同一时间只跑一轮，后到的吃 busy。主进程只在有人看着某条会话时轮询它。

/** Claude Code 会话 id 的形状：UUID（新开时由客户端生成） */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** 回合 id 的形状：12 位小写十六进制（服务器生成） */
const TURN_ID_RE = /^[0-9a-f]{12}$/;
/** 一次发话的文本上限（UTF-8 字节；服务器端同一个上限） */
export const REMOTE_PROMPT_MAX_BYTES = 64 * 1024;

/**
 * 发话时可选的模型（2026-12-21）：照原样交给互联电脑上的 `claude -p --model`。不给 = 互联电脑的默认（什么都不传）。
 * 形状只放 Claude Code 的模型别名与完整型号名会用到的字符（小写字母、数字、. - [ ]，字母或数字开头、至多 64 个）：
 * 它最后进 argv，开头不许是「-」，不许有空白。官方说明：code.claude.com/docs/en/cli-reference「CLI flags」的 --model，
 * 别名表见 /model-config「Model aliases」。
 */
const REMOTE_MODEL_RE = /^[a-z0-9][a-z0-9.\-[\]]{0,63}$/;

export function isRemoteModel(value: unknown): value is string {
  return typeof value === "string" && REMOTE_MODEL_RE.test(value);
}

/**
 * 发话时可选的思考档：`claude -p --effort` 收的档位（code.claude.com/docs/en/cli-reference「CLI flags」的 --effort；
 * /model-config「Adjust effort level」）。ultracode 不收：它不是档位而是另一套功能，且要较新的 Claude Code。
 * 不给 = 互联电脑的默认（不传，由那边的设置与模型默认档决定）。
 */
export const REMOTE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type RemoteEffort = (typeof REMOTE_EFFORTS)[number];

export function isRemoteEffort(value: unknown): value is RemoteEffort {
  return typeof value === "string" && (REMOTE_EFFORTS as readonly string[]).includes(value);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** 指到某个共享工作区里的某条会话 */
export interface RemoteSessionRef extends RemoteWorkspaceRef {
  /** Claude Code 会话 id（UUID）；镜像会话是主人本机的会话 id（小写 UUID） */
  sessionId: string;
  /**
   * 在场 = 镜像会话（摘要的 origin.linkId）：读互联电脑上 mirrors/<linkId>/ 里的副本，不去找 Claude Code 的会话文件。
   * 发话 / 停对镜像会话一律拒（read-only）——主进程按它、也按快照里这条会话的来历挡，不只靠界面停用。
   * 不在场的也可能只读：快照里这条的 author 不是我（别人的 / 未署名的），同样拒
   */
  mirror?: { linkId: string };
}

/** 此刻在跑的回合：谁发的、从什么时候 */
export interface RemoteTurn {
  /** 服务器生成的回合 id（停的时候要带上） */
  turnId: string;
  /** 发这一轮的人；经 Orca / 命令行起的没有署名，是 null */
  by: RemoteAuthor | null;
  startedAt: number;
}

/**
 * 一条用户消息的署名。键是记录里那条用户消息的 id。
 * 经 Orbita 发的都有署名；经 Orca / 命令行发的没有（null），界面上不标、也不当成「我」。
 */
export interface RemoteUserAuthor {
  recordId: string;
  author: RemoteAuthor | null;
}

/** 读不出记录的原因码（句子由 renderer 拼） */
export type RemoteReadFailure =
  /** 连不上这台互联电脑 */
  | "offline"
  /** 会话文件不在了（被删 / 被挪走） */
  | "missing"
  /** 会话文件在，但解析不了（格式不认识 / 写坏了） */
  | "unreadable"
  /** 镜像会话的记录格式本版不认识（别的客户端 / 更新的 Orbita 写的）：不解析内容 */
  | "unsupported-format";

/**
 * 镜像会话里的一条记录：主人本地日志里的 `SessionRecord` 经上传改写（main/remote/mirror-transform.ts）、读者校验与
 * 回退折叠之后的样子。意图召回卡不在（上传时整行不传）。与主人本机的区别只在两处，渲染侧据此画占位：
 * - 图片块的 data 是空串、带 `omitted: "not-synced"`（图没有同步）；
 * - 改写后太大没有上传的一条：同 role、content 为空、顶层带 `omitted: "too-large"` 与 `omittedBytes`（见 RemoteOmitted）；
 * - 读别的会话的工具结果（read_task / read_others）：同一条 tool 记录，content 为空、input 为 {}、没有 details，
 *   顶层带 `omitted: "other-session"`（见 RemoteOtherSession）；发起调用的助手记录里那几个 toolCall 块的 input 为 {}。
 * Claude Code 会话的记录是它的子集（只有 user / assistant / tool）。
 */
export type RemoteRecord = Exclude<SessionRecord, IntentRecallRecord>;

/**
 * 读别的会话的工具结果（2026-12-19）：上传时拿掉了内容——被读的会话不一定共享了。渲染侧画「读了另一条会话，
 * 内容没有同步」，不当空结果
 */
export interface RemoteOtherSession {
  omitted: "other-session";
}

/** 太大没有同步的一条（读者把占位行摆回原位时盖在记录上的标记） */
export interface RemoteOmitted {
  omitted: "too-large";
  /** 改写后它本来要占的字节数 */
  omittedBytes: number;
}

/**
 * 一次读到的记录（读一次 / 订阅推送共用这个形状）。
 *
 * - records：可渲染的记录（RemoteRecord）。Claude Code 的 jsonl 由数据源翻成本地会话用的 pi `TranscriptItem`：
 *   用户消息 → user，助手的文字 / 思考 / 工具调用 → assistant 的块，工具结果 → tool（压缩界碑等 Orbita 自己的
 *   记录类型那边没有）；镜像会话的记录本来就是 Orbita 的，压缩界碑、通道标记、文件账三件都在，回退已折叠。
 * - reset：true = records 是从头开始的全量（第一次读、或文件被改写到游标对不上），渲染方整份替换；
 *   false = 只是游标之后新增的，接在后面。同一个 id 再出现 = 那条更新了（如流式中的助手消息补全），按 id 覆盖。
 * - cursor：不透明的游标（数据源自己定含义，比如文件字节偏移），下次读「这之后新增的」时原样带回。
 */
export interface RemoteTranscriptChunk {
  records: RemoteRecord[];
  /** records 里用户消息的署名（只列这一批里出现的） */
  authors: RemoteUserAuthor[];
  reset: boolean;
  cursor: string;
  /** 此刻在跑的回合；null = 没有 */
  turn: RemoteTurn | null;
  /**
   * true = 这是开发用的合成数据（ORBITA_REMOTE_FIXTURE），界面要标出来，不让人以为真的连着互联电脑。
   * 真实数据源不给这个字段。
   */
  fixture?: true;
  /**
   * 最近一个已结束回合的失败；没有或正常结束是 null。auth = 互联电脑上的 Claude 登录失效（没配登录目录 /
   * 登录过期），界面给单独指引；failed = 其他以出错结束的回合。detail 是 Claude Code 给的原话（已截断）。
   * 新回合起来时数据源会清掉它；一次性的 read 也会带（不依赖赶上「在跑 → 结束」那一下跳变）。
   */
  turnFailure?: { turnId: string; code: "auth" | "failed"; detail: string } | null;
  /**
   * 正在写、还没落进 records 的那条回复（逐字增量攒出来的）；没有就是 null。只有从 Orbita 发起的回合才有
   * （经 Orca / 命令行起的回合，Claude Code 的会话文件只按整条消息落盘，没有逐字）。
   * 主进程节流后（约 100ms）推送；整条消息进了 records 之后它被清成 null，或换成下一条的内容。
   * text = 已经写出来的正文，thinking = 已经写出来的思考过程（都是从头累积的全文，不是增量片段）。
   * stopped（2026-12-20）：回合没写完就结束了（被停 / 进程被杀，没有 result）——Claude Code 不会把半截回复落盘，
   * 数据源把停下那一刻写出来的留着给界面画成「已停止」，直到下一轮开始；正常写完的不带它
   */
  partial?: { turnId: string; text: string; thinking: string; stopped?: true } | null;
  /**
   * 镜像会话才有：副本此刻的同步状态。syncedAt 是互联电脑钟换算到本机钟的「最近一次成功同步」（同 RemoteMirrorOrigin），
   * ownerOnline 同侧栏的口径。主人不在线时界面说「这里是 {syncedAt} 同步到的内容」
   */
  mirror?: { syncedAt: number; ownerOnline: boolean };
  /**
   * 只有「先显示本机缓存」的那一推才有（2026-12-19）：这份是本机上次看到的内容，不是互联电脑此刻的；
   * confirmedAt 是互联电脑最后一次确认过它的本机时刻。数据源随后去互联电脑核对：核对完的下一推不带它，且是整份
   * reset（互联电脑上的真内容整份换上，被改写过也不会接在缓存后面）；连不上时推 offline 失败，界面留着这份，
   * 说是多久前看到的。界面已经显示着内容时（重试、发话后重看）收到它不换——手上的不会比缓存旧。
   */
  cached?: { confirmedAt: number };
}

export type RemoteReadResult =
  | ({ ok: true } & RemoteTranscriptChunk)
  | {
      ok: false;
      failure: RemoteReadFailure;
      /** 原话（ssh / 解析器的报错），界面上照原样给人看 */
      detail: string;
      /** 同 RemoteTranscriptChunk.fixture：开发用合成数据时为 true，失败时界面也要标出来 */
      fixture?: true;
    };

/** read 的入参：cursor 缺席 = 从头读全量 */
export interface RemoteReadArgs extends RemoteSessionRef {
  cursor?: string;
}

/** 发话的入参。新开时 sessionId 是客户端生成的 UUID、isNew = true，第一句话发出去才真正在服务器上建会话 */
export interface RemoteSendArgs extends RemoteSessionRef {
  isNew: boolean;
  text: string;
  /** 这一句用哪个模型（Claude Code 的别名或完整型号名）；缺席 = 互联电脑的默认 */
  model?: string;
  /** 这一句的思考档；缺席 = 互联电脑的默认 */
  effort?: RemoteEffort;
}

/** 发话失败的原因码 */
export type RemoteSendFailure =
  /** 连不上互联电脑 */
  | "offline"
  /** 连上了，但回合没起来（claude 不在 / 退出码非 0 / 助手脚本报错），detail 里是原话 */
  | "spawn"
  /** 这个目录不是登记过的共享工作区（名单在互联电脑上，可能刚被删掉） */
  | "unknown-workspace"
  /**
   * 互联电脑上的 Claude Code 登录明确过期了（登录目录设成自动、候选全是 expired；看不出的 unknown 不算）：数据源**不起回合**
   * （硬跑会把凭据文件清空），界面与 turnFailure.code === "auth" 同一处、同一句指引，并带去设置 › 互联的入口。
   */
  | "no-login"
  /** 我还没在这台互联电脑上起名：不起回合，界面带去设置 › 互联起名 */
  | "no-name"
  /**
   * 不是我的会话，只能看：镜像会话（在主人自己的电脑上跑）、别人开的、未署名的。快照里认得出来的主进程不调助手、
   * 直接拒；快照里还没有的由互联电脑上的助手按它记着的会话主人拒（not-owner）
   */
  | "read-only";

export type RemoteSendResult =
  | { started: true; turnId: string }
  /** 已有一轮在跑（只有我能发，多半是我在另一台电脑上发的；busy = 锁里记的那个人，查不到是 null），这一句没发出去 */
  | { started: false; busy: RemoteAuthor | null }
  | { started: false; failure: RemoteSendFailure; detail: string };

/** 停的入参：停哪一个回合（turnId 对不上就不停，防止停掉别人刚起的新一轮） */
export interface RemoteStopArgs extends RemoteSessionRef {
  turnId: string;
}

/** read-only = 不是我的会话（镜像 / 别人的 / 未署名的），只有开它的人能停；口径同 RemoteSendFailure 的 read-only */
export type RemoteStopResult = { stopped: true } | { stopped: false; reason: "not-running" | "offline" | "read-only"; detail: string };

/** 订阅推送的载荷：哪一条会话、读到了什么 */
export interface RemoteTranscriptUpdate extends RemoteSessionRef {
  result: RemoteReadResult;
}

/**
 * 对话区的通道。watch / unwatch 照 remotePushChannels 那一套：订阅按 webContents 记（页面重载、
 * 渲染进程没了自动退订），订阅即推一份当前全量（reset），之后有新增才推；没人看就不轮询。
 * 一个窗口同时只看一条：watch 新的一条即隐式退订旧的。
 */
export const remoteChatChannels = {
  read: "remote:read",
  send: "remote:send",
  stop: "remote:stop",
  watch: "remote:watch",
  unwatch: "remote:unwatch",
  /** 主进程 → renderer：RemoteTranscriptUpdate */
  transcript: "remote:transcript",
} as const;

/**
 * IPC 入参当不可信数据：形状对、会话 id 是 UUID。
 * 「工作区必须在当前快照里」只有主进程知道，由 handler 再查一遍（不在就回 unknown-workspace / 抛）。
 */
export function isRemoteSessionRef(value: unknown): value is RemoteSessionRef {
  if (!isRemoteWorkspaceRef(value) || !isUuid(Reflect.get(value, "sessionId"))) return false;
  const mirror: unknown = Reflect.get(value, "mirror");
  return mirror === undefined || (typeof mirror === "object" && mirror !== null && isLinkId(Reflect.get(mirror, "linkId")));
}

export function isRemoteReadArgs(value: unknown): value is RemoteReadArgs {
  if (!isRemoteSessionRef(value)) return false;
  const cursor: unknown = Reflect.get(value, "cursor");
  return cursor === undefined || (typeof cursor === "string" && cursor.length <= 256);
}

/** 文本非空（去掉首尾空白后）且不超过 REMOTE_PROMPT_MAX_BYTES 字节；模型与思考档缺席或形状对 */
export function isRemoteSendArgs(value: unknown): value is RemoteSendArgs {
  if (!isRemoteSessionRef(value)) return false;
  const isNew: unknown = Reflect.get(value, "isNew");
  const text: unknown = Reflect.get(value, "text");
  if (typeof isNew !== "boolean" || typeof text !== "string" || text.trim() === "") return false;
  const model: unknown = Reflect.get(value, "model");
  const effort: unknown = Reflect.get(value, "effort");
  if (model !== undefined && !isRemoteModel(model)) return false;
  if (effort !== undefined && !isRemoteEffort(effort)) return false;
  return new TextEncoder().encode(text).length <= REMOTE_PROMPT_MAX_BYTES;
}

export function isRemoteStopArgs(value: unknown): value is RemoteStopArgs {
  if (!isRemoteSessionRef(value)) return false;
  const turnId: unknown = Reflect.get(value, "turnId");
  return typeof turnId === "string" && TURN_ID_RE.test(turnId);
}
