/**
 * 共享工作区（互联电脑上的 Claude Code 会话）的契约。主进程只回摘要，不回对话内容。
 * **只有开会话的人能接着聊**：别人的、未署名的会话谁都只能看。同一个人在几台电脑上用同一个身份 id，几台都算他自己。
 */
import { isLinkId } from "./cloud-mirror.ts";
import { isRemoteAgentChoice, type RemoteAgentChoice, type RemoteAgentInfo, type RunnerInstallFailure } from "./remote-agent.ts";
import type { RemoteWorkspaceNotes } from "./remote-notes.ts";
import type { LinkedSubInfo } from "./linked-sub.ts";
import type { IntentRecallRecord, SessionRecord } from "./session.ts";

/**
 * Claude Code 一侧的口径，不是本地 SessionRunState。
 * - waiting：一轮跑完了（很久没动由数据源降成 idle）。不是「在等人回答」：互联电脑上的智能体没有办法问人。
 *   界面按本机看过没有，把我的画成本地的「跑完、还没看」或不亮，别人的不亮
 * - failed：最近一轮出错收尾；我的同样只在还没看过时亮
 * 主进程会用本机刚知道的回合起止盖住比它旧的同步结果（我发的这一轮），不等下一次同步
 */
export type RemoteSessionState = "running" | "waiting" | "failed" | "idle";

/**
 * 互联电脑上有一份名册（~/.orbita-shared/people.json：id → 现在的名字）。id 是客户端第一次在这台互联电脑上
 * 起名时随机生成的不透明串（不由主机名 / IP / 账号推出来）；账本、回合锁里只记 id，名字读的时候按名册现查。
 * 不在名册里的 id 不署名（null）。给别人看的只有名字：没有设备名、主机名、IP、邮箱。
 */
export interface RemoteAuthor {
  /** 不同互联电脑上的 id 互不相干 */
  id: string;
  name: string;
}

export interface RemoteSessionSummary {
  /** 与所属工作区相同；冗余一份，单条摘要拿出去也能自述来源 */
  host: string;
  /** 绝对路径 */
  dir: string;
  id: string;
  title: string;
  author: RemoteAuthor | null;
  state: RemoteSessionState;
  /** epoch ms */
  lastActiveAt: number;
  /**
   * 在场 = 某人**本机**会话经互联电脑同步来的只读副本（布局见 shared/cloud-mirror.ts）。
   * 看得见取决于记录在哪，能不能动取决于它在哪跑：谁都不能在这里发话或停；author 是主人，
   * state 只会是 running（主人在线且那条在跑）或 idle。
   * 本机自己共享上去的那些不在快照里；author.id 等于 me 的是我**另一台**电脑传的。
   */
  origin?: RemoteMirrorOrigin;
  /**
   * 开它的人的 Orbita 智能体交给互联电脑的（助手账本里它第一轮的 start 带 via=agent）。署名仍是那个人。
   * 缺席 = 人发的（或老账本）
   */
  byAgent?: true;
  /**
   * 在场 = 这条由 Orbita 自己的智能体在互联电脑上跑、用开它的人自己的模型服务（shared/remote-agent.ts）。
   * 缺席 = Claude Code 的会话。老助手从不给这个字段，老客户端用自己的老助手、根本列不出这种会话
   */
  agent?: RemoteAgentInfo;
  /**
   * 在场 = 互联电脑上 Orbita 跑的一条会话把活交给命令行智能体开的子会话（shared/linked-sub.ts）。它不是谁侧栏里的一行、
   * 不进任何计数，只从发起会话右栏的子会话那一栏打开；按 id 打开、读、引用照旧。老助手不回，老客户端按 byAgent 那一行列
   */
  sub?: LinkedSubInfo;
}

export interface RemoteMirrorOrigin {
  kind: "mirror";
  /** 互联电脑上 mirrors/<linkId>/：主人那台电脑上的一条共享关联 */
  linkId: string;
  /** 互联电脑的钟盖的，已按这次同步量到的钟差换算到本机钟 */
  syncedAt: number;
  /** 互联电脑钟：now − link.aliveAt < MIRROR_OWNER_ONLINE_MS */
  ownerOnline: boolean;
  /** isReadableMirrorFormat；false = 照常列出，打开时说这个版本看不了 */
  readable: boolean;
  /** meta.archived；缺席 = 没归档 */
  archived?: true;
  /** 主人那边是一条聊天探索（模型只读给它的文件、上网、写进聊天自己的文件夹）；缺席 = 智能体会话 */
  chat?: true;
  /** 不在共享着的工作区里，是被共享着的会话引用、开给同伴的；缺席 = 工作区里的会话 */
  referred?: true;
}

/** 句子由 renderer 按语言拼，主进程不出界面文案 */
export type RemoteOfflineReason = "timeout" | "refused" | "auth" | "unknown";

/** offline 的 syncedAt 是上一次成功同步的时刻，从没连上过是 null */
export type RemoteConnection =
  | { status: "online"; syncedAt: number }
  | { status: "offline"; triedAt: number; reason: RemoteOfflineReason; syncedAt: number | null };

export interface RemoteWorkspace {
  /**
   * 互联电脑名单（~/.orbita-shared/workspaces.json）里的 id。共享本地工作区时按它指：
   * 目录可能被改名、同名目录可能被重新登记，id 不会
   */
  id: string;
  host: string;
  dir: string;
  name: string;
  /**
   * true = 名单里登记的目录在互联电脑上已经不存在。会话列表恒为空，但工作区照样回、照样显示——
   * 悄悄吞掉会让人以为数据丢了。
   */
  missing?: true;
  /**
   * author.id 等于它的会话归进「我」。null = 我还没在这台互联电脑上起名（或名册里已经没有我的 id），
   * 起名之前不能用这台互联电脑上的共享工作区。连不上时沿用上一次同步到的。
   */
  me: string | null;
  connection: RemoteConnection;
  /** 连不上时是上一次同步到的那份（可能为空） */
  sessions: RemoteSessionSummary[];
  /** 跟着同一次同步带回来，不另轮询；连不上时是上一次同步到的那份 */
  notes: RemoteWorkspaceNotes;
  /**
   * 附加文件夹：属于工作区、全队一份，谁加的都一样列。缺席 = 这一端的助手还不认识附加文件夹（老助手），
   * 界面不显示、也不提供添加；空数组 = 认识、只是一个都没加
   */
  attached?: RemoteAttachedDir[];
  /** 这一端的助手能给我开的会话改名、删除。缺席 = 老助手：菜单里没有这两项 */
  sessionEdits?: true;
  /**
   * 那台上在却读不出的记录（agent/、agent/<id>/subs.json、~/.claude/projects 下的目录、people.json……），已是显示用的
   * ~/ 打头的路径：这台的会话可能没列全。同一台的各个工作区一样；缺席 = 没什么要说的（老助手、老客户端也是缺席）
   */
  recordsUnreadable?: string[];
  /**
   * 这一端的助手能把拖进输入框的会话交给那边的智能体读（ref-put / ref-locate，main/remote/linked-refs.ts）。
   * 缺席 = 老助手：输入框照旧不收会话
   */
  sessionRefs?: true;
}

/**
 * 互联电脑上那个文件夹此刻的毛病：missing = 不在了；not-directory = 那里是个文件；unreadable = 互联电脑上的账号读不了它。
 * 有毛病的只在自己那一行说，开回合时跳过它，别的文件夹照常给
 */
export type RemoteAttachedProblem = "missing" | "not-directory" | "unreadable";

export interface RemoteAttachedDir {
  /** 互联电脑上 realpath 过的绝对路径 */
  dir: string;
  /** 名册里查不到（或老条目没记）为 null */
  addedBy: RemoteAuthor | null;
  /** 互联电脑的钟；没记为 0 */
  addedAt: number;
  problem?: RemoteAttachedProblem;
}

export interface RemoteSnapshot {
  workspaces: RemoteWorkspace[];
  /**
   * 设置里改过名的互联电脑：改名前的名字 → 现在的名字。快照、会话引用、草稿都按名字认电脑，
   * 改名前开着的、记下的据此跟过来。没有改过名的时候不带
   */
  renamed?: Record<string, string>;
  /** 开发用合成数据（ORBITA_REMOTE_FIXTURE）；真实数据源不给这个字段 */
  fixture?: true;
  /** 本机的 remote.json 在却读不出来（不是 JSON，或有读不出来的条目）：列出来的只是读得出的那部分，空着不等于没配 */
  configUnreadable?: true;
}

export const remoteChannels = {
  /** 没开数据源回 null */
  list: "remote:list",
  retry: "remote:retry",
} as const;

/**
 * subscribe：有订阅者时主进程每 5 秒同步一次，没有就不轮询。
 * snapshot：同步结果有变化时推给所有主窗口，载荷是整份 RemoteSnapshot；配置文件被删掉时推 null。
 * fixture 模式下 subscribe 立即给订阅的那个窗口推一份 fixture。
 */
export const remotePushChannels = {
  subscribe: "remote:subscribe",
  unsubscribe: "remote:unsubscribe",
  snapshot: "remote:snapshot",
} as const;

/**
 * `cloud:<互联电脑>/<共享工作区 id>/<会话 id>`，镜像会话在会话 id 前多一段关联 id。
 * 标题在人与人之间不唯一，会话 id 在互联电脑之间也可能重（同一条本机会话共享到两台），所以三段都带上；
 * 匹配按整串比，不解析（互联电脑的名字是人起的，里面可能有 /）
 */
export function cloudRefOf(workspace: Pick<RemoteWorkspace, "host" | "id">, session: Pick<RemoteSessionSummary, "id" | "origin">): string {
  const link = session.origin === undefined ? "" : `${session.origin.linkId}/`;
  return `cloud:${workspace.host}/${workspace.id}/${link}${session.id}`;
}

/** 改名前的名字换成现在的名字；没改过名的原样 */
export function currentHostName(renamed: Readonly<Record<string, string>> | undefined, host: string): string {
  return renamed !== undefined && Object.hasOwn(renamed, host) ? (renamed[host] ?? host) : host;
}

/** 改名前记下的 cloud: 引用换成现在的名字。名字里可能有 /，按最长的旧名先比 */
export function currentCloudRef(renamed: Readonly<Record<string, string>> | undefined, ref: string): string {
  if (renamed === undefined) return ref;
  const former = Object.keys(renamed).sort((a, b) => b.length - a.length);
  for (const name of former) {
    const prefix = `cloud:${name}/`;
    if (ref.startsWith(prefix)) return `cloud:${currentHostName(renamed, name)}/${ref.slice(prefix.length)}`;
  }
  return ref;
}

/** 没起名（me 为 null 或空）时谁的都不是我的 */
export function isMyRemoteSession(workspace: Pick<RemoteWorkspace, "me">, session: Pick<RemoteSessionSummary, "author">): boolean {
  return session.author !== null && workspace.me !== null && workspace.me !== "" && session.author.id === workspace.me;
}

export interface RemoteWorkspaceRef {
  host: string;
  dir: string;
}

export function isRemoteWorkspaceRef(value: unknown): value is RemoteWorkspaceRef {
  if (typeof value !== "object" || value === null) return false;
  const host: unknown = Reflect.get(value, "host");
  const dir: unknown = Reflect.get(value, "dir");
  return typeof host === "string" && host !== "" && typeof dir === "string" && dir !== "";
}

// 在互联电脑上起的 Claude Code 回合是免确认模式：无界面没法弹确认。只有开它的人（author.id === me）能发、能停；
// 主进程按快照里这条的署名拒，互联电脑上的助手按它记着的会话主人再拒一次。
// 一条会话同一时间只跑一轮，后到的吃 busy。

/** 新开时由客户端生成 */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** 互联电脑生成 */
const TURN_ID_RE = /^[0-9a-f]{12}$/;
/** UTF-8 字节；互联电脑端同一个上限 */
export const REMOTE_PROMPT_MAX_BYTES = 64 * 1024;

/** 照原样交给互联电脑上的 `claude -p --model`；不给 = 什么都不传。它最后进 argv：开头不许是「-」，不许有空白。 */
const REMOTE_MODEL_RE = /^[a-z0-9][a-z0-9.\-[\]]{0,63}$/;

export function isRemoteModel(value: unknown): value is string {
  return typeof value === "string" && REMOTE_MODEL_RE.test(value);
}

/**
 * `claude -p --effort` 收的档位。ultracode 不收：它不是档位而是另一套功能，且要较新的 Claude Code。
 * 不给 = 不传，由那边的设置与模型默认档决定。
 */
export const REMOTE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type RemoteEffort = (typeof REMOTE_EFFORTS)[number];

export function isRemoteEffort(value: unknown): value is RemoteEffort {
  return typeof value === "string" && (REMOTE_EFFORTS as readonly string[]).includes(value);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export interface RemoteSessionRef extends RemoteWorkspaceRef {
  /** 镜像会话是主人本机的会话 id（小写 UUID） */
  sessionId: string;
  /**
   * 在场 = 镜像会话：读互联电脑上 mirrors/<linkId>/ 里的副本，不去找 Claude Code 的会话文件。
   * 发话 / 停对镜像会话一律拒——主进程按它、也按快照里这条会话的来历挡，不只靠界面停用。
   */
  mirror?: { linkId: string };
}

export interface RemoteTurn {
  turnId: string;
  /** 经 Orca / 命令行起的没有署名，是 null */
  by: RemoteAuthor | null;
  startedAt: number;
}

/** 键是记录里那条用户消息的 id。经 Orca / 命令行发的没有署名（null），界面上不当成「我」。 */
export interface RemoteUserAuthor {
  recordId: string;
  author: RemoteAuthor | null;
}

export type RemoteReadFailure =
  | "offline"
  /** 会话文件不在了（被删 / 被挪走） */
  | "missing"
  /** 会话文件在，但解析不了（格式不认识 / 写坏了） */
  | "unreadable"
  /** 镜像会话的记录格式本版不认识（别的客户端 / 更新的 Orbita 写的）：不解析内容 */
  | "unsupported-format";

/**
 * 镜像会话里的一条记录（上传时改写过，见 shared/cloud-mirror.ts）。与主人本机的区别，渲染侧据此画占位：
 * - 图片块的 data 是空串、带 `omitted: "not-synced"`；
 * - 太大没有上传的一条：content 为空、顶层带 `omitted: "too-large"` 与 `omittedBytes`（RemoteOmitted）；
 * - 读别的会话的工具结果：content 为空、input 为 {}、没有 details，顶层带 `omitted: "other-session"`（RemoteOtherSession）。
 * Claude Code 会话的记录是它的子集（只有 user / assistant / tool）。
 */
export type RemoteRecord = Exclude<SessionRecord, IntentRecallRecord>;

/** 上传时拿掉了内容——被读的会话不一定共享了。渲染侧不当空结果 */
export interface RemoteOtherSession {
  omitted: "other-session";
}

export interface RemoteOmitted {
  omitted: "too-large";
  /** 改写后它本来要占的字节数 */
  omittedBytes: number;
}

/**
 * - reset：true = records 是从头开始的全量（第一次读、或文件被改写到游标对不上），渲染方整份替换；
 *   false = 只是游标之后新增的。同一个 id 再出现 = 那条更新了，按 id 覆盖。
 * - cursor：不透明，下次读「这之后新增的」时原样带回。
 */
export interface RemoteTranscriptChunk {
  records: RemoteRecord[];
  /** 只列这一批里出现的 */
  authors: RemoteUserAuthor[];
  reset: boolean;
  cursor: string;
  turn: RemoteTurn | null;
  fixture?: true;
  /**
   * 最近一个已结束回合的失败。auth = 互联电脑上的 Claude 登录失效，界面给单独指引。detail 已截断。
   * 新回合起来时数据源会清掉它；一次性的 read 也会带（不依赖赶上「在跑 → 结束」那一下跳变）。
   */
  turnFailure?: { turnId: string; code: "auth" | "failed" | "runner"; detail: string } | null;
  /**
   * 正在写、还没落进 records 的那条回复。只有从 Orbita 发起的回合才有（Claude Code 的会话文件只按整条消息落盘）。
   * 约 100ms 节流推送；text / thinking 都是从头累积的全文，不是增量片段。
   * stopped：回合没写完就结束了——Claude Code 不会把半截回复落盘，数据源把停下那一刻写出来的留着，直到下一轮开始
   */
  partial?: { turnId: string; text: string; thinking: string; stopped?: true } | null;
  /** 镜像会话才有；syncedAt 同 RemoteMirrorOrigin */
  mirror?: { syncedAt: number; ownerOnline: boolean };
  /**
   * 只有「先显示本机缓存」的那一推才有：这份是本机上次看到的内容，confirmedAt 是互联电脑最后一次确认过它的本机时刻。
   * 核对完的下一推不带它，且是整份 reset（被改写过也不会接在缓存后面）；连不上时推 offline 失败，界面留着这份。
   * 界面已经显示着内容时收到它不换——手上的不会比缓存旧。
   */
  cached?: { confirmedAt: number };
}

export type RemoteReadResult =
  | ({ ok: true } & RemoteTranscriptChunk)
  | {
      ok: false;
      failure: RemoteReadFailure;
      /** ssh / 解析器的原话，界面上照原样给人看 */
      detail: string;
      fixture?: true;
    };

/** cursor 缺席 = 从头读全量 */
export interface RemoteReadArgs extends RemoteSessionRef {
  cursor?: string;
}

/** 新开时 sessionId 是客户端生成的 UUID、isNew = true，第一句话发出去才真正在互联电脑上建会话 */
export interface RemoteSendArgs extends RemoteSessionRef {
  isNew: boolean;
  text: string;
  /** Claude Code 的别名或完整型号名；缺席 = 互联电脑的默认 */
  model?: string;
  /** 缺席 = 互联电脑的默认 */
  effort?: RemoteEffort;
  /**
   * 在场 = 这一轮用我自己的模型服务、由 Orbita 的智能体在互联电脑上跑；与 model / effort 互斥（那两个只给 Claude Code）。
   * 会话的引擎在第一句定下：已经是 Claude Code 的会话带它会被拒（engine），反之亦然
   */
  agent?: RemoteAgentChoice;
  /**
   * 正文里那些引用标签（shared/task-ref.ts）各指哪条会话。主进程按它把会话交给那边的智能体：同一台上的就地指给它，
   * 别的写成一份文字副本放进那台的 Orbita 记录里，再把位置写进标签的 file 属性。缺席 = 没有引用
   */
  refs?: RemoteSendRef[];
}

/**
 * - task：我本机的一条会话。open = 输入框上方那一行留着「开给队友」（主进程按此刻的会话与共享关联再判一次，
 *   shared/cloud-mirror.ts 的 linkedOpenOnSend）；
 * - linked：互联电脑上的一条（cloud: 引用），我的或队友的
 */
export type RemoteSendRef = { kind: "task"; id: string; open?: true } | { kind: "linked"; ref: string };

/** 一条消息最多带这么多颗会话引用 */
export const REMOTE_SEND_REFS_MAX = 12;

function isRemoteSendRef(value: unknown): value is RemoteSendRef {
  if (typeof value !== "object" || value === null) return false;
  const kind: unknown = Reflect.get(value, "kind");
  if (kind === "task") {
    const open: unknown = Reflect.get(value, "open");
    return isUuid(Reflect.get(value, "id")) && (open === undefined || open === true);
  }
  if (kind !== "linked") return false;
  const ref: unknown = Reflect.get(value, "ref");
  return typeof ref === "string" && ref.startsWith("cloud:") && ref.length > "cloud:".length && ref.length <= 1024;
}

export type RemoteSendFailure =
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
  | "read-only"
  /** 执行器没能放上互联电脑（install 是哪一种），这一句没发出去 */
  | "runner"
  /** 我的模型服务此刻用不了（删了、关了、没钥匙），detail 是一句能照着做的话 */
  | "provider"
  /** 这条会话的引擎与这次选的不一样（Claude Code 开的不能换成我的模型，反之亦然） */
  | "engine"
  /** 互联电脑上的助手不认识用自己模型跑的命令，或不认识会话引用 */
  | "old-helper"
  /** 拖进来的一条会话读不出来、或交不到那台电脑上（detail 说是哪一条、为什么），这一句没发出去 */
  | "ref";

export type RemoteSendResult =
  | { started: true; turnId: string }
  /** 已有一轮在跑（只有我能发，多半是我在另一台电脑上发的；busy = 锁里记的那个人，查不到是 null），这一句没发出去 */
  | { started: false; busy: RemoteAuthor | null }
  | {
      started: false;
      failure: RemoteSendFailure;
      detail: string;
      install?: RunnerInstallFailure;
      /** 互联电脑上的助手答了话、说这一轮没起（拒在起进程之前）。缺席 = 说不准（没答上话，或起进程之后出的错） */
      notStarted?: true;
    };

/** turnId 对不上就不停，防止停掉别人刚起的新一轮 */
export interface RemoteStopArgs extends RemoteSessionRef {
  turnId: string;
}

/** read-only = 不是我的会话（镜像 / 别人的 / 未署名的） */
export type RemoteStopResult = { stopped: true } | { stopped: false; reason: "not-running" | "offline" | "read-only"; detail: string };

export interface RemoteTranscriptUpdate extends RemoteSessionRef {
  result: RemoteReadResult;
}

/**
 * watch / unwatch：订阅按 webContents 记（页面重载、渲染进程没了自动退订），订阅即推一份全量（reset），
 * 之后有新增才推；没人看就不轮询。一个窗口同时只看一条：watch 新的一条即隐式退订旧的。
 */
export const remoteChatChannels = {
  read: "remote:read",
  send: "remote:send",
  stop: "remote:stop",
  watch: "remote:watch",
  unwatch: "remote:unwatch",
  transcript: "remote:transcript",
  renameSession: "remote:rename-session",
  deleteSession: "remote:delete-session",
} as const;

/** 与互联电脑上助手的 MAX_TITLE 同一条；按码点数 */
export const REMOTE_TITLE_MAX = 300;

/**
 * 改我开的一条互联会话的标题：记在互联电脑上 Orbita 自己的记录里（不动命令行智能体的文件），全队看到的都是它。
 * title 去首尾空白后为空 = 回到自动的标题
 */
export interface RemoteRenameSessionArgs extends RemoteSessionRef {
  title: string;
}

/**
 * read-only = 不是我开的（别人的、未署名的、镜像）；running = 这条正有一轮在跑（只删除会这样）；
 * missing = 互联电脑上已经没有这条；unreadable = 那边一份要据它判断的记录（如 subs.json、这条的会话文件）在却读不出，什么都没动；old-helper = 那边的助手不认识这个命令；invalid = 入参不对
 */
export type RemoteSessionEditFailure = "offline" | "read-only" | "running" | "missing" | "unreadable" | "old-helper" | "invalid";

/** file：unreadable 时那份记录给人看的路径，~/ 打头（~/.orbita-shared/… 或 ~/.claude/projects/…；助手说得出时才有） */
export type RemoteSessionEditResult = { ok: true } | { ok: false; failure: RemoteSessionEditFailure; detail: string; file?: string };

/** 「工作区必须在当前快照里」只有主进程知道，由 handler 再查一遍 */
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

export function isRemoteSendArgs(value: unknown): value is RemoteSendArgs {
  if (!isRemoteSessionRef(value)) return false;
  const isNew: unknown = Reflect.get(value, "isNew");
  const text: unknown = Reflect.get(value, "text");
  if (typeof isNew !== "boolean" || typeof text !== "string" || text.trim() === "") return false;
  const model: unknown = Reflect.get(value, "model");
  const effort: unknown = Reflect.get(value, "effort");
  const agent: unknown = Reflect.get(value, "agent");
  if (model !== undefined && !isRemoteModel(model)) return false;
  if (effort !== undefined && !isRemoteEffort(effort)) return false;
  if (agent !== undefined && (!isRemoteAgentChoice(agent) || model !== undefined || effort !== undefined)) return false;
  const refs: unknown = Reflect.get(value, "refs");
  if (refs !== undefined && (!Array.isArray(refs) || refs.length > REMOTE_SEND_REFS_MAX || !refs.every(isRemoteSendRef))) return false;
  return new TextEncoder().encode(text).length <= REMOTE_PROMPT_MAX_BYTES;
}

export function isRemoteStopArgs(value: unknown): value is RemoteStopArgs {
  if (!isRemoteSessionRef(value)) return false;
  const turnId: unknown = Reflect.get(value, "turnId");
  return typeof turnId === "string" && TURN_ID_RE.test(turnId);
}

/** 镜像会话跟着主人本机的那条走：不在这里改名、删除 */
export function isRemoteDeleteSessionArgs(value: unknown): value is RemoteSessionRef {
  return isRemoteSessionRef(value) && Reflect.get(value, "mirror") === undefined;
}

export function isRemoteRenameSessionArgs(value: unknown): value is RemoteRenameSessionArgs {
  if (!isRemoteDeleteSessionArgs(value)) return false;
  const title: unknown = Reflect.get(value, "title");
  return typeof title === "string" && [...title.trim()].length <= REMOTE_TITLE_MAX;
}
