/**
 * 手机端的契约 —— 手机「看与回」的第一刀（2026-11-25）。
 *
 * 两件事放在这里，都是 IPC 四层契约的第 1 层：
 *
 * 1. **设置**（主进程 ↔ renderer）：设置里「手机」页的类型与通道名。
 * 2. **线上协议**（手机 ↔ 电脑）：WebSocket 上跑的帧、请求、应答、通知的形状，以及电脑这头
 *    配对与加密信道的**约定**。安卓端（下一条 PR）照这一份实现，所以凡是两端要对上的常量、
 *    字节序、拼接顺序都写死在这里，不在别处另立一份。
 *
 * 为什么线上类型要自己持有：手机的协议是 Orbita 的对外契约，不该跟着 agent 内核走。内核迁移
 * 之后命令与事件的形状不变、只是类型来源换掉；主进程从会话记录映射成这里的类型，手机永远
 * 只见 `SessionSummary` / `TailEntry` 这些，不见内核的类型。
 *
 * **安全边界**：现有 IPC 通道没有调用方鉴权，其中一条能取回明文密钥——手机的连接不桥接它们，
 * 只开下面列出的二十个方法。所有从网络进来的对象都要过 `mobile-wire.ts` 的手写校验。
 *
 * **协议版本**：加法不抬版本——新增方法、可选字段、能力位（`MOBILE_FEATURES`）都留在 1 上。
 * 但新增方法 / 新增可选字段必须同时有对应的能力位把关：旧 host 的 `mobile-wire.ts` 逐字段校验，
 * 多一个字段就拒，手机要先看 `HostInfo.features` 再决定发不发。改义、删字段、改已有字段的类型、
 * 改通知形状才抬 `MOBILE_PROTOCOL_VERSION`（抬版本仍是「握手不相等就失败」，不做区间协商）。
 *
 * 配对与信道的形状按 2026-11-25 的安全审查改过（原规格的初稿在 git 历史里）：设备的长期私钥
 * 不再从配对码加密的种子里派生、配对要双向确认、每条连接一把信道密钥。理由见第五节。
 *
 * 纯模块：不 import electron / node，preload 与 renderer 也能引。
 */

// ————————————————————————————————————————————————————————————————
// 一、设置（主进程 ↔ renderer）
// ————————————————————————————————————————————————————————————————

/** 监听的默认端口 */
export const MOBILE_DEFAULT_PORT = 47620;

/** WebSocket 的路径；别的路径不握手 */
export const MOBILE_PATH = "/orbita";

/**
 * 设置页「手机」的七条通道。`offerCreate` 是用户点「生成配对码」；`devices` 列已配对设备；
 * `revoke` 忘掉一台设备（之后它再也算不出信道密钥）。每条都回最新的设置 / 列表，页面不必重拉。
 */
export const mobileChannels = {
  get: "mobile:get",
  setEnabled: "mobile:set-enabled",
  setBind: "mobile:set-bind",
  offerCreate: "mobile:offer-create",
  offerCancel: "mobile:offer-cancel",
  devices: "mobile:devices",
  revoke: "mobile:revoke",
} as const;

/**
 * 可绑地址的类别。Tailscale 的排最前，其后是私网地址，最后是回环（只用于开发）。
 * 公网地址不列、也不许设：这个服务只给用户自己的手机用，不该暴露在公网上。
 */
export type MobileBindKind = "tailscale" | "private" | "loopback";

export interface MobileBindCandidate {
  /** IPv4 地址 */
  address: string;
  kind: MobileBindKind;
  /** 这张网卡叫什么（`en0`、`utun5`…），设置页并排显示两列时好认 */
  interfaceName: string;
}

export interface MobileSettings {
  /** 开关。关着时不监听，已配对的设备也连不上 */
  enabled: boolean;
  /** 绑在哪；null = 还没选（第一次启用前） */
  bind: { address: string; port: number } | null;
  /** 此刻本机上可绑的地址（主进程现算），按 kind 排好序 */
  candidates: MobileBindCandidate[];
  /** 监听的真实状态；与 enabled 分开，地址失效 / 私钥不可用时要能如实显示 */
  listening: boolean;
  /** 没能启用 / 没能监听时给人看的一句原因；正常是 null */
  message: string | null;
  /**
   * 主机私钥丢过的告示（换机 / 重装系统后从系统密钥库读不回）：设备已清空、钥匙已重铸，
   * 等用户重新配对，配上第一台后清掉。与 message 分开：那条说「监听怎么了」，这条说「设备怎么了」
   */
  hostKeyNotice: string | null;
}

/** 「生成配对码」的结果。code 是 6 位数字；expiresAt 是 Unix 毫秒 */
export interface MobileOffer {
  code: string;
  expiresAt: number;
  address: string;
  port: number;
}

export interface MobileDevice {
  id: string;
  name: string;
  /** Unix 毫秒 */
  pairedAt: number;
  /** 从没连上过是 null */
  lastSeenAt: number | null;
  /** 此刻在线 */
  connected: boolean;
}

/**
 * 一个 IPv4 地址属于哪一类可绑地址；不可绑（公网、链路本地、组播、写法不对）返回 null。
 *
 * - Tailscale：`100.64.0.0/10`（运营商级 NAT 段，Tailscale 的地址从这里分）；
 * - 私网：`10/8`、`172.16/12`、`192.168/16`；
 * - 回环：`127/8`。
 *
 * 只认 IPv4：IPv6 的链路本地地址要带网卡序号才连得上、唯一本地地址各家前缀不一，第一版不列。
 * `::ffff:a.b.c.d`（有些系统把 IPv4 写成 IPv4 映射的 IPv6）按里面的 IPv4 判。
 */
export function classifyBindAddress(address: string): MobileBindKind | null {
  const octets = ipv4Octets(address) ?? ipv4Octets(address.replace(/^::ffff:/i, ""));
  if (octets === null) return null;
  const [a = -1, b = -1] = octets;
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 127) return "loopback";
  return null;
}

function ipv4Octets(address: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (match === null) return null;
  const octets = match.slice(1).map((part) => Number(part));
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

const BIND_KIND_ORDER: Readonly<Record<MobileBindKind, number>> = { tailscale: 0, private: 1, loopback: 2 };

/** 可绑地址的排序：Tailscale → 私网 → 回环；同一类里保持网卡给出的顺序 */
export function sortBindCandidates<T extends MobileBindCandidate>(candidates: readonly T[]): T[] {
  return [...candidates].sort((x, y) => BIND_KIND_ORDER[x.kind] - BIND_KIND_ORDER[y.kind]);
}

/** 一个 IPv4 地址此刻能不能绑（与 candidates 同一口径） */
export function isBindableAddress(address: string): boolean {
  return classifyBindAddress(address) !== null;
}

/** 端口合法：1–65535 的整数 */
export function isMobilePort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

// ————————————————————————————————————————————————————————————————
// 二、数据形状（手机见到的）
// ————————————————————————————————————————————————————————————————

/**
 * 一条会话在手机上的状态。顺序（前者压过后者）：等你 → 在跑 → 没看成 → 跑完没看 → 空闲。
 * 与桌面侧栏的状态饼同一套词，推导在 `deriveMobileSessionState`。
 */
export type MobileSessionState = "waiting" | "running" | "done" | "failed" | "idle";

export interface SessionSummary {
  id: string;
  title: string;
  /** null = 不属于任何工作区（桌面侧栏的「任务」组） */
  workspaceId: string | null;
  /** 工作区此刻的名字；工作区没了或没有工作区是 null */
  workspaceName: string | null;
  state: MobileSessionState;
  /** agent 最近一句的首行，最多 120 个字符；还没说过是 null */
  lastLine: string | null;
  /** Unix 毫秒 */
  updatedAt: number;
  /** 派出去的子会话里有几个还在跑 */
  childrenRunning: number;
  /**
   * 这条会话此刻用的模型 id（`SessionMeta.modelId`）；能力位 `summary.model`。
   * 只是型号名，不带密钥、不带 provider 配置。旧 host 不带这个字段。
   */
  model?: string;
  /**
   * 服务商 id（`SessionMeta.providerId`）；与 `model` 同进同出。导入的会话还没选渠道时
   * 是占位 id，不给这个字段（手机只显示「没有模型」）。
   */
  provider?: string;
  /** 最近一份用量快照；能力位 `summary.usage`。没有账本（还没跑过 / 旧会话）就不带这个字段，不伪造 0 */
  usage?: SessionUsage;
}

/**
 * 一条会话的用量快照（从主进程缓存的 `AgentStats` 映射）。**缺数据就不给**：
 * 整份 `usage` 不带，而不是填 0——0 在这里会被读成「真的没花」。
 */
export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** 累计花费（美元）。provider 没有价目表时是 0——0 不是免费，是不知道 */
  cost: number;
  /** 上下文已用 token；压缩后到下一次模型响应之前是 null */
  contextTokens: number | null;
  /** 上下文窗口；0 = 不知道（别拿它算百分比） */
  contextWindow: number;
  /** 上下文占用百分比；null = 不知道 */
  contextPercent: number | null;
}

/** 「agent 最近一句」的首行上限（字符） */
export const MOBILE_LAST_LINE_MAX = 120;

/** 尾部的一条：一条用户消息、一段 agent 说的话，或一轮里连着的一串工具调用 */
export interface TailEntry {
  id: string;
  /** Unix 毫秒 */
  at: number;
  kind: "user" | "assistant" | "process";
  /** user / assistant 的文字 */
  text?: string;
  /** user：这条带了几张图（第一版不传图，只告诉有几张） */
  images?: number;
  /** process：这一串做了几步 */
  steps?: number;
  /** process：其中几步没成 */
  failed?: number;
  /** process：这一串里跑过的工具（短摘要，见 `TailToolSummary`）；能力位 `process.tools` */
  tools?: TailToolSummary[];
  /** process：这一串里最近一次 `update_plan` 的清单；能力位 `tail.plan` */
  plan?: TailPlan;
}

/**
 * 过程条目里一个工具的只读摘要。**绝不下发原始 input / result**：`summary` 只取结果的首行短句，
 * 含路径、URL、密钥字样、@、环境变量赋值之类的一律不给（只有 name / status）。
 */
export interface TailToolSummary {
  /** 工具名（截到 48 个字符） */
  name: string;
  /** `done`（跑完）/ `failed`（报错）/ `running`（还没落终态） */
  status: string;
  /** 首行短摘要，最多 60 个字符；没有安全摘要时缺席 */
  summary?: string;
}

/** 过程条目上挂着的一张计划（只读；与桌面的计划面板同一份判据，不改 `steps` / `failed` 的语义） */
export interface TailPlan {
  items: { text: string; status: string; waitingFor?: string }[];
  /** 有哪一步卡在「等」上时，它就是那一步等的短语（第一个 waiting 的项） */
  waitingFor?: string;
}

/**
 * 一条会话的附件（`attachments.list` 的条目）。
 *
 * `name` 是附件目录内的相对路径、统一用 `/`（外部文件的副本是 `<uuid>/原文件名`），
 * **不下发绝对路径、会话目录或任何盘上位置**。`kind` 只看扩展名能不能认出四种图片
 * （`image/png|jpeg|gif|webp`）；认不出的都算 `file`，这版不读。
 */
export interface AttachmentInfo {
  name: string;
  displayName: string;
  kind: "image" | "file";
  mime: string | null;
  size: number;
  /** Unix 毫秒 */
  modifiedAt: number;
}

/** `attachments.list` 的结果。`truncated` = 文件数 / 目录层数到上限，列表不完整 */
export interface AttachmentListResult {
  attachments: AttachmentInfo[];
  truncated: boolean;
}

/** `attachments.chunk` 的参数：从 `name` 的第 `offset` 字节起读 `length` 字节（最多 `MOBILE_ATTACHMENT.chunkBytes`） */
export interface AttachmentChunkParams {
  sessionId: string;
  name: string;
  offset: number;
  length: number;
}

/** `attachments.chunk` 的结果。`bytes` 是标准 base64（不带 `data:` 前缀），单帧远低于明文上限 */
export interface AttachmentChunkResult {
  name: string;
  mime: string;
  size: number;
  /** 实际开始读的位置（越界时夹到文件末尾） */
  offset: number;
  bytes: string;
  /** 这一片读到了文件末尾 */
  eof: boolean;
}

/**
 * 一条**会话工作台产物**（`artifacts.list` 的条目）。
 *
 * 产物指会话工作台（`<userData>/workbenches/<sessionId>/`）里的文件：agent 自己写出的 plan /
 * 草稿 / 报告。**不列工作区、不列附件目录、不列任意路径。**
 *
 * `name` 是工作台内的相对路径、统一用 `/`；`displayName` 是末段；**不下发绝对路径**。
 * `kind` 按扩展名分：四种图片是 `image`，认得出的文本是 `text`，其余是 `file`（这版也能分片读）。
 */
export interface ArtifactInfo {
  name: string;
  displayName: string;
  kind: "text" | "image" | "file";
  mime: string | null;
  size: number;
  /** Unix 毫秒 */
  modifiedAt: number;
}

/** `artifacts.list` 的结果。`truncated` = 文件数 / 目录层数到上限，列表不完整 */
export interface ArtifactListResult {
  artifacts: ArtifactInfo[];
  truncated: boolean;
}

/** `artifacts.chunk` 的参数：从 `name` 的第 `offset` 字节起读 `length` 字节（最多 `MOBILE_ARTIFACT.chunkBytes`） */
export interface ArtifactChunkParams {
  sessionId: string;
  name: string;
  offset: number;
  length: number;
}

/** `artifacts.chunk` 的结果。`bytes` 是标准 base64（不带 `data:` 前缀），单帧远低于明文上限 */
export interface ArtifactChunkResult {
  name: string;
  mime: string;
  size: number;
  /** 实际开始读的位置（越界时夹到文件末尾） */
  offset: number;
  bytes: string;
  /** 这一片读到了文件末尾 */
  eof: boolean;
}

export interface HostInfo {
  /** 电脑的名字 */
  name: string;
  protocol: number;
  /**
   * 这台电脑支持的可选能力（`MOBILE_FEATURES` 里的名字）。旧电脑不带这个字段，新手机按空数组处理。
   * 它不是协议版本：同一个 `protocol` 之下，能力只会越加越多。
   */
  features?: readonly string[];
}

/**
 * 能力位——只有真的实现了才列进来，host 在 `pair.prove` / `hello` 里 advertise 的就是这一份。
 * 手机据此决定入口出不出现、新方法发不发；旧手机不认识的多余字段直接忽略。
 */
export const MOBILE_FEATURES = {
  /** `reply.cancel` 方法：撤回一条还没开始的排队回复 */
  replyCancel: "reply.cancel",
  /** `tail.load` 的 `anchor` 参数：从搜索结果定位到那条消息 */
  tailAnchor: "tail.anchor",
  /** `sessions.search` 方法：在清单窗口内按标题与消息正文全文搜索 */
  sessionsSearch: "sessions.search",
  /** `workspaces.list` 方法：手机「新建任务」时列出可选的工作区 */
  workspacesList: "workspaces.list",
  /** `sessions.start` 方法：手机新建一条根会话并开第一轮 */
  sessionsStart: "sessions.start",
  /** `SessionSummary.model` / `provider`：这条会话用的型号 */
  summaryModel: "summary.model",
  /** `SessionSummary.usage`：用量快照 */
  summaryUsage: "summary.usage",
  /** `TailEntry.plan`：过程条目上的计划清单 */
  tailPlan: "tail.plan",
  /** `assistant.delta` 通知：正在流式输出的回答增量 */
  tailStream: "tail.stream",
  /** `TailEntry.tools`：过程条目里每个工具的短摘要 */
  processTools: "process.tools",
  /** `attachments.list` / `attachments.chunk`：列出会话附件并分片读图片 */
  sessionAttachments: "session.attachments",
  /** `uploads.create` / `uploads.chunk` + `sessions.start` 的 `uploadIds`：新会话首轮带图片 / 文件 */
  attachmentsUpload: "attachments.upload",
  /** `artifacts.list` / `artifacts.chunk`：列出会话工作台的产物并分片下载 */
  sessionArtifacts: "session.artifacts",
} as const;

export type MobileFeature = (typeof MOBILE_FEATURES)[keyof typeof MOBILE_FEATURES];

/** host advertise 的能力位（与 `MOBILE_FEATURES` 同一个名单，顺序固定便于两端比对） */
export const MOBILE_HOST_FEATURES: readonly MobileFeature[] = Object.values(MOBILE_FEATURES);

/** 协议版本。两边对不上就握手失败——形状变了抬这个数，不在线上兼容旧形状 */
export const MOBILE_PROTOCOL_VERSION = 1;

/** 请求 id 是 0 到这个数的整数，两端一样（帧、请求、应答的 `id` 都按它校验） */
export const MOBILE_REQUEST_ID_MAX = 0x7fffffff;

/**
 * 单帧上限。先说清两个词（2026-11-25 审查 N8）：**线上字节**是整帧 JSON 的 UTF-8 字节数——加密帧里是
 * base64 之后的密文，比明文长 4/3；**明文字节**是密封之前那段 JSON 的 UTF-8 字节数。
 *
 * **手机 → 电脑**：电脑入站按**线上字节**卡 `MOBILE_FRAME_MAX_BYTES` = 64 KB（`ws` 的 `maxPayload` 与
 * `parseInboundFrame` 两道都按它；未认证的连接也发不了大帧）。折成明文约 48 KB。合法请求里最大的是一条
 * 4000 字的回复（`MOBILE_LIMITS.replyText`），每字 4 个字节写满，线上也才 21 KB 左右——手机端按 64 KB
 * 设发出上限就够，别硬凑更大的帧。
 *
 * **电脑 → 手机**：电脑保证**明文字节**不超过 `MOBILE_OUTBOUND_PLAINTEXT_MAX_BYTES` = 256 KB（超了那一帧
 * 就不发）。**线上字节**最多 `MOBILE_OUTBOUND_WIRE_MAX_BYTES` = 384 KB：明文加 16 字节 tag、按 base64
 * 膨胀 4/3、再加帧外壳，向上留了余量。**手机端的入站上限（WebSocket 客户端的单帧上限、自己的缓冲区）
 * 必须不小于这个数**；按 256 KB 设的话，电脑发得出、手机收不下。
 */
export const MOBILE_FRAME_MAX_BYTES = 64 * 1024;
export const MOBILE_OUTBOUND_PLAINTEXT_MAX_BYTES = 256 * 1024;
export const MOBILE_OUTBOUND_WIRE_MAX_BYTES = 384 * 1024;

/** 一页尾部最多给几条 */
export const MOBILE_TAIL_PAGE = 60;
/** 一页尾部的 JSON 不超过多少字节 */
export const MOBILE_TAIL_PAGE_MAX_BYTES = 128 * 1024;

export type MobileErrorCode =
  /** 帧或参数的形状不对（未知字段、类型错） */
  | "bad_request"
  /** 没认出设备：配对码不对、设备被忘掉、还没握手就想调方法 */
  | "unauthorized"
  /** 会话不存在，或翻页的锚点找不到 */
  | "not_found"
  /** 这条会话的待发队列排满了 */
  | "busy"
  /** 太长：帧超了上限，或某个字符串超了上限 */
  | "too_large"
  /** 这会儿做不了：服务关着、会话续不了、回复被停止清掉 */
  | "unavailable"
  /**
   * 目标已经被别的动作占住 / 已经开始，不能再改：撤回一条已经交给 agent 的回复，或用已经撤回的
   * requestId 再发一次 `reply`。手机按终态处理，不重试同一个动作
   */
  | "conflict"
  /** 电脑这边出错 */
  | "internal";

export interface MobileError {
  code: MobileErrorCode;
  message: string;
}

/** 线上各处的长度上限。超了一律拒（`too_large`）——手机不该发这么长，发了也是客户端的 bug */
export const MOBILE_LIMITS = {
  /** 配对时手机自报的名字 */
  deviceName: 80,
  /** 提议的 id：32 个小写十六进制字符 */
  offerId: 32,
  /** 手机给一次「回一句」铸的 id，用来对 `reply.sent` / `reply.failed` */
  requestId: 64,
  /**
   * `reply` 的正文 / `sessions.start` 的首句（字符）。四个字节一个的 emoji 写满也才 16 KB，
   * 加 base64 的膨胀与外壳远不到单帧上限。手机是回一句 / 开一条任务，不是写文章。
   */
  replyText: 4000,
  /** 记录 id（翻页的 `before` 锚点） */
  recordId: 128,
  /** `sessions.search` 的查询词（字符 / 码点；trim 后 2–64） */
  searchQuery: 64,
  /** `sessions.search` 的不透明游标 */
  searchCursor: 512,
  /** 工作区 id（本机的 randomUUID，导入的工作区原样保留来源 id，留宽一点） */
  workspaceId: 128,
} as const;

/**
 * 附件（`attachments.list` / `attachments.chunk`）的限额。
 *
 * - `maxFiles` / `maxDepth`：一次最多列 200 个文件、目录最多三层；到上限就把 `truncated`
 *   置真，**不静默假装完整**。外部文件的副本是 `<uuid>/<原文件名>`，两层就够。
 * - `nameMax`：附件相对路径的字符上限（含 `/`），挡住把整段奇怪字符串当路径的请求。
 * - `chunkBytes`：一次分片最多 64 KiB；base64 后约 87 KiB，仍低于 256 KB 的**出站**明文上限，
 *   按 5 次/秒限速也不会把 512 KB/s 的出站打满。这是电脑→手机的方向，与上传的 32 KiB 不同。
 * - `imageMaxBytes`：能预览的图片上限 10 MB（与用户确认的图片限额一致）；更大的图片
 *   这版不读，回 `too_large`。单文件 50 MB / 单次 100 MB 是上传与产物的配额，读取这刀用不到。
 */
export const MOBILE_ATTACHMENT = {
  maxFiles: 200,
  maxDepth: 3,
  nameMax: 512,
  chunkBytes: 64 * 1024,
  imageMaxBytes: 10 * 1024 * 1024,
} as const;

/**
 * 会话工作台产物（`artifacts.list` / `artifacts.chunk`）的限额。
 *
 * - `maxFiles` / `maxDepth`：一次最多列 200 个文件、目录最多下探四层；到上限就把 `truncated`
 *   置真，**不静默假装完整**。工作台里 agent 会按 `plans/` / `shots/` 这类子目录铺开，比附件深一层。
 * - `nameMax`：产物相对路径的字符上限（含 `/`），与附件同一个值。
 * - `chunkBytes`：一次分片最多 64 KiB，base64 后约 87 KiB，仍低于 256 KB 的**出站**明文上限。
 *   这是电脑→手机方向；与上传的 32 KiB（手机→电脑，受 64 KB 入站帧限制）不同，也与附件读取的
 *   64 KiB 是同向同值的两套配额（附件只读图片，产物任意文件都能读）。
 * - `maxFileBytes`：单个产物 50 MB（用户确认的文件限额）。更大的不读，回 `too_large`；
 *   附件读取的 10 MB 是「能预览的图片」上限，不是这条。
 */
export const MOBILE_ARTIFACT = {
  maxFiles: 200,
  maxDepth: 4,
  nameMax: 512,
  chunkBytes: 64 * 1024,
  maxFileBytes: 50 * 1024 * 1024,
} as const;

/**
 * 手机 → 电脑的上传（`uploads.create` / `uploads.chunk`，能力位 `attachments.upload`）。
 *
 * 手机先 `create` 占到一块暂存，再按 offset 顺序 `chunk` 把字节推上来，最后在
 * `sessions.start` 里带 `uploadIds` 让电脑把它们装配成新会话的第一轮附件。
 *
 * - `nameMax` / `mimeMax`：文件名与 MIME 的字符上限。`name` 会作为暂存文件名
 *   （`<uploadId>/<name>`），所以按文件名规则拒掉路径分隔符与控制字符；目录 id 隔离同名。
 * - `maxBytes`：单个上传的总字节上限（100 MB），与外部文件复制上限同一口径。
 * - `chunkBytes`：一片解码后的字节上限 32 KiB。手机→电脑的单帧上限是 64 KB（明文约 48 KB），
 *   32 KiB base64 后约 43.7 KB，加 JSON 外壳与密封仍在这一帧之内；64 KiB 会放大到约 87 KB，
 *   根本发不出去，所以这里直接把上限定在 32 KiB。
 * - `maxPendingPerDevice`：同一台设备同时最多 10 个未完成的上传，超出回 `busy`。
 * - `maxIdsPerStart`：一条 `sessions.start` 最多带 10 个 `uploadIds`。
 * - `imageMaxBytes`：图片超过 10 MB 在 claim 时回 `too_large`（与读取上限一致）；
 *   文件不设这条，仍受 `maxBytes` 约束。
 * - `idPattern`：`uploadId` 是 UUID 去掉连字符后的 32 个小写十六进制。
 */
export const MOBILE_UPLOAD = {
  nameMax: 255,
  mimeMax: 128,
  maxBytes: 100 * 1024 * 1024,
  chunkBytes: 32 * 1024,
  maxPendingPerDevice: 10,
  maxIdsPerStart: 10,
  imageMaxBytes: 10 * 1024 * 1024,
  idPattern: /^[0-9a-f]{32}$/,
} as const;

/**
 * 上传的文件名是否合法：1–255 个字符、只是一个文件名——不含 `/` / `\` / NUL / 其它控制字符，
 * 不是 `.` / `..`、不是绝对路径、不带盘符。入站校验与 `MobileUploads` 共用这一份。
 */
export function isSafeUploadName(name: string): boolean {
  if (name.length === 0 || name.length > MOBILE_UPLOAD.nameMax) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  if (/[\u0000-\u001f\u007f]/u.test(name)) return false;
  if (name === "." || name === "..") return false;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  return true;
}

/**
 * 附件相对路径的合法形状：非空、不超过 `nameMax`、只用 `/` 分段、没有空段 / `.` / `..`、
 * 不是绝对路径（不以 `/` 起、不以盘符起，也不带 `\` 或 NUL——Windows 上 `\` 是分隔符，
 * 一律不接受）。`mobile-wire.ts` 的入参校验与附件的实现共用这一份，别在别处再写一条。
 */
export function isSafeAttachmentName(name: string): boolean {
  if (name.length === 0 || name.length > MOBILE_ATTACHMENT.nameMax) return false;
  if (name.includes("\\") || name.includes("\0")) return false;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  for (const segment of name.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}

/**
 * `sessions.search` 的预算与上限。为什么这些数是这些数，见设计文档 4.2 / 4.3：
 * 一页最多 10 条会话命中、每条最多 3 段片段、最多倒读 10 条会话 / 4MB / 8 秒；
 * 一条会话最多倒读 8 个窗口（默认 256KB），更早的没扫到就用 `partial` 如实标出。
 * `countMax` 是 `moreMatches` 的计数上限（到顶按 `countMax - 1` 显示成 99+）。
 */
export const MOBILE_SEARCH = {
  /** 手机默认 `limit` */
  pageHitsDefault: 6,
  /** 一次最多回几条会话命中（也是 `limit` 的上限） */
  pageHitsMax: 10,
  /** 每条会话最多几段片段 */
  matchesPerSession: 3,
  /** 一页最多扫描几条会话 */
  sessionsPerRequest: 10,
  /** 每条会话最多倒读几个窗口 */
  windowsPerSession: 8,
  /** 一个窗口默认多少字节（`tailWindow` 的 `maxBytes`） */
  windowBytes: 256 * 1024,
  /** 一页读盘总量预算 */
  bytesPerRequest: 4 * 1024 * 1024,
  /** 一页的墙钟预算（毫秒）；到点返回已有结果 + 游标 */
  deadlineMs: 8_000,
  /** 片段上限（码点） */
  snippetChars: 160,
  /** `moreMatches` 的计数上限 */
  countMax: 100,
} as const;

/**
 * 一条会话在手机上的状态。与桌面 `sessionRunState`（renderer）同一个顺序：
 * 计划待确认 → 在跑 → 没看成 → 跑完没看 → 空闲。（工具审批已随「权限只留放行」删掉，
 * 「等你」只剩计划待确认一种。）
 *
 * - `planAwaiting`：停在「计划等你确认」上（`planAwaitingIn`，读转录尾部）；
 * - `phase`：这条会话（或它的直接子会话）在主进程运行态表里的档；没记录 / `idle` = 空闲；
 * - `unread`：meta 上的未读标记，`failed` 说明那一轮以失败收尾；
 * - `settledRecently`：这次运行里刚从在跑变成空闲、还没人在手机上打开过——renderer 把未读标上盘
 *   要晚几拍，这几拍里靠它把刚跑完的会话显示成「跑完没看」而不是「空闲」。
 */
export function deriveMobileSessionState(input: {
  phase: string | undefined;
  planAwaiting: boolean;
  unread: { failed: boolean } | null;
  settledRecently: boolean;
}): MobileSessionState {
  if (input.planAwaiting) return "waiting";
  if (input.phase !== undefined && input.phase !== "idle") return "running";
  if (input.unread !== null && input.unread.failed) return "failed";
  if (input.unread !== null || input.settledRecently) return "done";
  return "idle";
}

// ————————————————————————————————————————————————————————————————
// 三、线上协议：帧
// ————————————————————————————————————————————————————————————————

/**
 * 一条连接分三段。
 *
 * **明文段（一）**：刚连上，电脑先发 `host.hello`。手机要配对就发 `pair.start` / `pair.prove`，
 * 这两帧必须在同一条连接上先后发出（不然旁听的第三方可以抢在手机前面把同一个证明再发一遍，
 * 电脑会登记一台谁也没有私钥的孤儿设备）。
 * 明文段只认 `pair.start`、`pair.prove`、`hello` 三种帧，别的一来就断开。电脑的应答是
 * `{ v, id, ok, result | error }`。
 *
 * **握手**：已配对的手机发 `hello`（它的第一个加密帧，seq = 1），用握手密钥 Kh 密封；电脑的
 * 应答也是密封帧（同一个 Kh，电脑方向 seq = 1）。握手之前手机并没有验证对面是电脑，所以电脑
 * 这头的应答不能明文发。
 *
 * **`hello` 发出之后，要等到握手应答再发第一个数据帧**（2026-11-25 审查 N2）。电脑处理 `hello`
 * 中间要让出一次（查设备表），那一拍里这条连接还没被标成「已认出」，紧跟而来的加密帧会被当成
 * 「没认出设备就发密文」，整条连接断开。实测同一拍发出必断，隔几毫秒多半没事——但那是赌时序，
 * 以收到握手应答为准。应答一直不来就按超时重连，别在旧连接上接着发。
 *
 * **加密段**：之后每一帧都是 `{ v, n, ct }`，用信道密钥 K（每条连接一把）。里面是请求 / 应答 /
 * 通知。两个方向各自的 seq 从 1 起严格递增，**必须恰好加 1**——跳号、重号都断开。
 */
/** 连上之后电脑发的第一帧（明文）：这一条连接的新鲜数 */
export interface HostHelloFrame {
  v: typeof MOBILE_PROTOCOL_VERSION;
  type: "host.hello";
  /** base64：32 字节随机 */
  nonce: string;
}

/** 手机 → 电脑：要一份配对提议 */
export interface PairStartFrame {
  v: typeof MOBILE_PROTOCOL_VERSION;
  type: "pair.start";
  id: number;
  /** 没有参数（缺席或空对象） */
  params?: Record<string, never>;
}

/**
 * 手机 → 电脑：证明自己拿到了种子 S，并登记自己的加密公钥（手机用安全随机数自己生成的 X25519）。
 * 同一条连接上必须先发过 `pair.start`。
 */
export interface PairProveFrame {
  v: typeof MOBILE_PROTOCOL_VERSION;
  type: "pair.prove";
  id: number;
  params: {
    offerId: string;
    /** base64：手机的 X25519 公钥，32 字节 */
    deviceBoxPublic: string;
    deviceName: string;
    /** base64：`HMAC-SHA256(Kp, M)`，32 字节（见 MOBILE_CRYPTO.pairProof） */
    proof: string;
  };
}

/** 回来认设备：`d` 是设备 id，密文里有手机这一条连接的新鲜数。这是手机方向的第一个加密帧（n = 1） */
export interface HelloFrame {
  v: typeof MOBILE_PROTOCOL_VERSION;
  type: "hello";
  id: number;
  /** 设备 id（32 个小写十六进制字符） */
  d: string;
  n: 1;
  /** base64：AES-256-GCM 的密文 ‖ 16 字节 tag */
  ct: string;
}

/** `hello` 的密文里的东西 */
export interface HelloBody {
  /** base64：手机这一条连接的新鲜数，32 字节随机，每条连接现生成、不重用 */
  pn: string;
  /** 手机此刻的名字（想改名才带） */
  name?: string;
}

/**
 * 握手应答（电脑 → 手机）：带 `d`，让手机确认电脑认出的正是自己这台设备。用 Kh、电脑方向 seq = 1。
 * 明文是 `{ id, ok: true, result: { host, protocol } }` 或 `{ id, ok: false, error }`。
 */
export interface HandshakeReplyFrame {
  v: typeof MOBILE_PROTOCOL_VERSION;
  d: string;
  n: 1;
  ct: string;
}

/** 加密段的一帧（两个方向同一个形状）。线路上不再带设备 id：一条连接在握手时已经绑定了设备 */
export interface SealedFrame {
  v: typeof MOBILE_PROTOCOL_VERSION;
  /** 这个方向的序号，从 1 起严格递增 */
  n: number;
  /** base64：AES-256-GCM 的密文 ‖ 16 字节 tag */
  ct: string;
}

/** 明文段电脑 → 手机的应答 */
export type ClearReply<T> =
  | { v: typeof MOBILE_PROTOCOL_VERSION; id: number; ok: true; result: T }
  | { v: typeof MOBILE_PROTOCOL_VERSION; id: number; ok: false; error: MobileError };

export interface PairStartResult {
  /** 32 个小写十六进制字符 */
  offerId: string;
  /** Unix 毫秒 */
  expiresAt: number;
  kdf: { name: "scrypt"; N: number; r: number; p: number };
  salt: string;
  iv: string;
  /** base64：被配对码包起来的一次性种子，32 字节密文 ‖ 16 字节 tag */
  box: string;
  /** base64：电脑的 X25519 公钥，32 字节 */
  hostBoxPublic: string;
}

export interface PairProveResult {
  /** 电脑铸的设备 id（32 个小写十六进制字符） */
  deviceId: string;
  /** base64：`HMAC-SHA256(Kc, M ‖ utf8(deviceId))`——手机验不过就丢掉刚生成的私钥（见 MOBILE_CRYPTO） */
  hostProof: string;
  host: HostInfo;
}

export interface HelloResult {
  host: HostInfo;
  protocol: number;
}

// ————————————————————————————————————————————————————————————————
// 四、线上协议：加密段里的请求 / 应答 / 通知
// ————————————————————————————————————————————————————————————————

export interface TailLoadParams {
  sessionId: string;
  /** 上一页第一条的 id；不给 = 从尾部开始。与 `anchor` 互斥 */
  before?: string;
  /**
   * 要定位到的条目 id（搜索片段里的 `entryId`）；返回以它开头的一页。与 `before` 互斥。
   * 只有 `tail.anchor` 能力位在场时手机才发；旧 host 会当成未知字段拒掉。
   */
  anchor?: string;
}

/** `sessions.search` 的参数 */
export interface SearchParams {
  /** 查询词（trim 后 2–64 个码点） */
  query: string;
  /** 上一页的 `cursor` 原样回传；首屏不带。换查询词必须丢弃旧游标 */
  cursor?: string;
  /** 这一页最多几条会话命中，1–10；缺席按 `pageHitsDefault` */
  limit?: number;
}

/** 一条命中消息的片段 */
export interface SearchMatch {
  /** 转录记录 id，可直接当 `tail.load` 的 `anchor` */
  entryId: string;
  /** Unix 毫秒 */
  at: number;
  kind: "user" | "assistant";
  /** 纯文本、单行、最多 `MOBILE_SEARCH.snippetChars` 个码点，两端可能带 `…` */
  snippet: string;
}

/** 一条命中的会话 */
export interface SearchHit {
  sessionId: string;
  title: string;
  workspaceId: string | null;
  workspaceName: string | null;
  /** Unix 毫秒 */
  updatedAt: number;
  /** 标题命中（大小写不敏感）。标题命中但正文没命中时 `matches` 是空数组 */
  titleMatch: boolean;
  /** 命中的消息片段，按时间倒序，最多 `matchesPerSession` 条 */
  matches: SearchMatch[];
  /** 已扫描范围里还有多少条匹配消息没列出来（按记录数，上限 99） */
  moreMatches: number;
  /** 这条会话只扫了最近 `windowsPerSession` 个窗口，更早的没扫 */
  partial: boolean;
}

/** `sessions.search` 的结果 */
export interface SearchResult {
  /** 按会话最近活动时间倒序；同一条会话只出现一次 */
  hits: SearchHit[];
  /** 下一页的游标；null = 没有下一页 */
  cursor: string | null;
  /** 清单窗口本身被截断（超过 200 条 / 30 天外没搜） */
  truncated: boolean;
  /** 本页命中里有几条会话只扫到了最近 `windowsPerSession` 个窗口 */
  partialSessions: number;
}

/** 一个可选的工作区（`workspaces.list` 的条目）：只有 id 与显示名，不下发路径 */
export interface WorkspaceOption {
  id: string;
  /** 用户起的名字；没起过就是路径的最后一段 */
  name: string;
}

/** `sessions.start` 的参数 */
export interface StartTaskParams {
  /**
   * 第一条消息的正文（trim 后 1–4000 个码点，多行允许）。**带 `uploadIds` 时允许空串**——
   * 只发一张图 / 一个文件也是一句完整的话；两者都空是 `bad_request`。
   */
  text: string;
  /** 在哪个工作区里开；缺席按「最近一条根会话」的工作区，再没有就是 Home */
  workspaceId?: string;
  /**
   * 新会话首轮要带的暂存上传（`uploads.create` 铸的 id），0–10 个、不能重复。
   * 只有能力位 `attachments.upload` 在场时手机才发；旧 host 会当成未知字段拒掉。
   */
  uploadIds?: string[];
  /** 手机给这次新建铸的 id：10 分钟内同一个 id 只建一条（断线重发不会开两条） */
  requestId: string;
}

/** `uploads.create` 的参数：先声明名字 / MIME / 总字节数，拿到一个暂存 id */
export interface UploadCreateParams {
  /** 文件名（1–255 个字符，只是一个名字：不含路径分隔符、不是绝对路径） */
  name: string;
  /** MIME（0–128 个字符）；只有 `image/png|jpeg|gif|webp` 会被当成图片 */
  mime: string;
  /** 总字节数（1–100 MB） */
  size: number;
}

/** `uploads.create` 的结果 */
export interface UploadCreateResult {
  /** 32 个小写十六进制字符 */
  uploadId: string;
}

/** `uploads.chunk` 的参数：从 `offset` 起按顺序追加一片 */
export interface UploadChunkParams {
  uploadId: string;
  /** 必须是已收字节数（顺序上传；不接受乱序 / 空洞） */
  offset: number;
  /** 标准 base64；解码后 1–32 KiB */
  bytes: string;
}

/** `uploads.chunk` 的结果 */
export interface UploadChunkResult {
  /** 到现在为止已经收下的总字节数 */
  received: number;
}

/** 每个方法的参数。无参的方法 params 缺席或空对象 */
export interface MobileMethodParams {
  "sessions.list": Record<string, never>;
  "sessions.watch": Record<string, never>;
  "sessions.unwatch": Record<string, never>;
  "tail.load": TailLoadParams;
  "tail.watch": { sessionId: string };
  "tail.unwatch": { sessionId: string };
  "reply": { sessionId: string; text: string; requestId: string };
  /** 撤回一条还没开始的排队回复；`requestId` 就是当初 `reply` 带的那个（没有单独的撤回 id） */
  "reply.cancel": { sessionId: string; requestId: string };
  "sessions.search": SearchParams;
  "workspaces.list": Record<string, never>;
  "sessions.start": StartTaskParams;
  "uploads.create": UploadCreateParams;
  "uploads.chunk": UploadChunkParams;
  "attachments.list": { sessionId: string };
  "attachments.chunk": AttachmentChunkParams;
  "artifacts.list": { sessionId: string };
  "artifacts.chunk": ArtifactChunkParams;
  "stop": { sessionId: string };
  "unread.clear": { sessionId: string };
  "ping": Record<string, never>;
}

/** 每个方法的结果。`null` = 没有结果（应答里写 `"result": null`） */
export interface MobileMethodResults {
  "sessions.list": { sessions: SessionSummary[]; truncated: boolean };
  "sessions.watch": null;
  "sessions.unwatch": null;
  "tail.load": { entries: TailEntry[]; hasMore: boolean; rev: number };
  "tail.watch": null;
  "tail.unwatch": null;
  "reply": { queued: boolean; position: number };
  /** `cancelled: false` 不是错误：这条现在不在队列里了（已发出 / 已被 stop 清掉 / 从没排上） */
  "reply.cancel": { cancelled: boolean };
  "sessions.search": SearchResult;
  "workspaces.list": { workspaces: WorkspaceOption[] };
  "sessions.start": { sessionId: string };
  "uploads.create": UploadCreateResult;
  "uploads.chunk": UploadChunkResult;
  "attachments.list": AttachmentListResult;
  "attachments.chunk": AttachmentChunkResult;
  "artifacts.list": ArtifactListResult;
  "artifacts.chunk": ArtifactChunkResult;
  "stop": null;
  "unread.clear": null;
  "ping": { now: number };
}

/** 手机能调的方法——只有这些。列出来是为了校验与分发共用同一份名单 */
export const MOBILE_METHODS = [
  "sessions.list",
  "sessions.watch",
  "sessions.unwatch",
  "tail.load",
  "tail.watch",
  "tail.unwatch",
  "reply",
  "reply.cancel",
  "sessions.search",
  "workspaces.list",
  "sessions.start",
  "uploads.create",
  "uploads.chunk",
  "attachments.list",
  "attachments.chunk",
  "artifacts.list",
  "artifacts.chunk",
  "stop",
  "unread.clear",
  "ping",
] as const;

export type MobileMethod = keyof MobileMethodParams & (typeof MOBILE_METHODS)[number];

export type MobileRequest = {
  [M in MobileMethod]: { id: number; method: M; params: MobileMethodParams[M] };
}[MobileMethod];

/**
 * 电脑 → 手机的应答（在密文里）；`result` 的形状按方法见 `MobileMethodResults`。
 *
 * `id` 带的是请求自己的 id，**形状不对的请求也一样**（空文本、超长、多带字段……只要那一帧的 JSON 里读得出
 * 合法的 id）；读不出（不是 JSON、不是对象、`id` 不是合法整数）才是 0。所以手机别拿 0 当请求 id
 * （2026-11-25 审查 N1）。
 */
export type MobileReply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: MobileError };

/**
 * 电脑 → 手机的通知（在密文里）。
 *
 * `reply.failed` 是一条回复的**终态**：它可能在 `reply.sent` **之后**到——话发出去了、agent 那头这一轮
 * 却没跑成。手机按到达顺序处理：sent 之后来的 failed 也要显示。sent 之前来的 failed 说明根本没发出去。
 * 手机断线期间错过的回执不补发（`reply` 的应答只说排没排上）。
 */
export interface MobileNotifications {
  /** 只带变过的会话；`removed` 是从列表里消失的 id */
  "sessions.changed": { sessions: SessionSummary[]; removed: string[] };
  /** 这条会话的转录变了，手机该重拉尾部 */
  "tail.changed": { sessionId: string; rev: number };
  /** 排队的回复发出去了 */
  "reply.sent": { requestId: string };
  /** 回复没发出去，或者 agent 那头这一轮没跑成 */
  "reply.failed": { requestId: string; error: MobileError };
  /**
   * 正在流式输出的回答增量（能力位 `tail.stream`），只发给 `tail.watch` 了这条会话的连接。
   *
   * `messageId` 是同一条回答的 id，`seq` 在一条回答内从 1 严格加 1，换一条回答（messageId 变了）
   * 就重新从 1 起。增量按 50ms 合并，**可能丢帧的是中间过程，不是终态**：回答落定后照旧以
   * `tail.changed` + 重新拉的 tail 为准，手机不该把增量缓冲区当成事实。
   */
  "assistant.delta": { sessionId: string; messageId: string; seq: number; delta: string };
  /** 电脑要退出了，别再重连 */
  "host.shutdown": Record<string, never>;
}

export type MobileNotification = {
  [E in keyof MobileNotifications]: { event: E; params: MobileNotifications[E] };
}[keyof MobileNotifications];

export function okReply(id: number, result: unknown): MobileReply {
  return { id, ok: true, result };
}

export function errorReply(id: number, code: MobileErrorCode, message: string): MobileReply {
  return { id, ok: false, error: { code, message } };
}

export function mobileNotification<E extends keyof MobileNotifications>(
  event: E,
  params: MobileNotifications[E],
): MobileNotification {
  return { event, params } as MobileNotification;
}

// ————————————————————————————————————————————————————————————————
// 五、配对与信道的约定（两端照此算；全部用标准原语，不自家发明）
// ————————————————————————————————————————————————————————————————

/**
 * 通用约定：字符串都是 UTF-8；`b64` 是标准 base64（带填充，RFC 4648 §4）；多字节整数是大端；
 * `x ‖ y` 是字节串拼接；「盐空」按 RFC 5869 的意思——空盐等于 HashLen 个零字节。
 *
 * 2026-11-25 的安全审查推翻了原规格的三处，这一版是改过之后的：
 *
 * 1. **设备的长期私钥不从种子派生。** 原设计让手机从 S 派生自己的两对密钥——于是抓到一次配对流量
 *    就得到一道可以永远慢慢验的题（GCM 的 tag 对上就是猜中了），猜中即永久冒充这台手机。现在手机用
 *    安全随机数自己生成 X25519 密钥对，S 只当「这一次配对的确认密钥」；提议过期 S 就作废，猜中也没用。
 *    Ed25519 的两对钥匙因此都不需要。
 * 2. **配对双向确认。** 原设计手机靠「电脑回的公钥和我自己算的一致」识破冒充者，第 1 条改完这个
 *    检查就没有了。现在电脑的成功应答带 `hostProof`，手机验不过就丢掉刚生成的私钥。
 * 3. **每条连接一把信道密钥。** 原设计的 K 永不变、seq 每条连接从 1 起——同一把钥匙反复配同一个 IV，
 *    录一次就能原样重放让 agent 再干一遍。现在电脑每条连接给一个新鲜数，K 由它派生；电脑的握手
 *    应答也是密的。
 *
 * **配对的流程**（电脑是权威，手机只存自己的私钥）：
 *
 * 1. 用户在电脑的设置页点「生成配对码」：电脑生成一次性种子 S（32 字节随机）、6 位配对码
 *    （`100000–999999`，`crypto.randomInt` 铸、不许用户自定）、盐（16）、IV（12）。S 用配对码派生的
 *    密钥 AES-256-GCM 包起来得到 `box`。提议 3 分钟过期，同一时刻只有一个，过期或用掉后立刻丢弃 S。
 * 2. 手机 `pair.start` 拿到提议，自己算 `keyPin`、解开 `box` 得到 S——解不开就是配对码不对，别往下发。
 * 3. 手机生成自己的 X25519 密钥对，对 M 算证明，`pair.prove`。
 * 4. 电脑用同一个 S 重算证明并 `timingSafeEqual` 比对；验过就登记设备、铸设备 id、回 `hostProof`。
 *    手机验 `hostProof`：验不过就丢掉刚生成的私钥，报「没连上你的电脑，地址可能被劫持」。
 * 5. 之后手机每次连上先走握手：电脑给新鲜数，手机回自己的新鲜数，两边各自派生这条连接的 K。
 *    **没有令牌**——电脑存的只有设备的公钥，忘掉设备就是删掉这条记录，之后它再也算不出 K。
 *
 * **手机侧要守的**：`kdf` 只接受 `N = 2^17, r = 8, p = 1`；每条连接的 `pn` 现生成、不重用；
 * `@noble/*` 精确锁版本；定值向量见 `src/main/mobile/crypto.test.ts`。
 */
export const MOBILE_CRYPTO = {
  /** 配对码：6 位十进制，取值 100000–999999（首位不为 0，免得看着像 5 位） */
  codeDigits: 6,
  /** 提议多久过期（毫秒）。原规格写 5 分钟；离线猜码堵住之后这是在线猜中的窗口，短一点好 */
  offerTtlMs: 3 * 60_000,
  /** 一次性种子 S 的字节数 */
  seedBytes: 32,
  /** `keyPin = scrypt(utf8(code), salt, N, r, p, 32 字节)` */
  kdf: { name: "scrypt", N: 131072, r: 8, p: 1 } as const,
  saltBytes: 16,
  ivBytes: 12,
  /** AES-256-GCM 的 tag 长度（只认 16） */
  tagBytes: 16,
  /** 新鲜数：`host.hello` 的 nonce 与手机的 pn，各 32 字节 */
  nonceBytes: 32,
  /** 公钥 / 私钥的长度（X25519 原始形） */
  keyBytes: 32,

  /** 提议 id：16 字节随机写成 32 个小写十六进制字符（定长，拼接才无歧义） */
  offerIdPattern: /^[0-9a-f]{32}$/,
  /** 设备 id：16 字节随机写成 32 个小写十六进制字符 */
  deviceIdPattern: /^[0-9a-f]{32}$/,

  /** 配对的证明：`proof = HMAC-SHA256(Kp, M)`，`Kp = HKDF-SHA256(ikm = S, 盐空, info = "orbita-pair-proof", 32)` */
  pairProofInfo: "orbita-pair-proof",
  /** 配对的确认：`hostProof = HMAC-SHA256(Kc, M ‖ utf8(deviceId))`，`Kc = HKDF-SHA256(S, 盐空, "orbita-pair-confirm", 32)` */
  pairConfirmInfo: "orbita-pair-confirm",
  /**
   * 配对时双方算的消息：`M = utf8("orbita-pair-v1") ‖ utf8(offerId) ‖ salt ‖ iv ‖ box ‖ hostBoxPublic
   * ‖ deviceBoxPublic ‖ utf8(deviceName)`。定长字段在前、名字在最后，拼接无歧义。
   */
  pairProofLabel: "orbita-pair-v1",

  /** 握手密钥：`Kh = HKDF-SHA256(ikm = DH, 盐 = nonce, info = "orbita-hello-v1", 32)` */
  helloInfo: "orbita-hello-v1",
  /**
   * 信道密钥：`K = HKDF-SHA256(ikm = DH, 盐 = nonce ‖ pn ‖ utf8(deviceId), info = "orbita-channel-v1", 32)`。
   * `DH = X25519(自己的加密私钥, 对方的加密公钥)`（原始输出，不再哈希）；`nonce` 是电脑给的新鲜数，
   * `pn` 是手机的，都是解码后的 32 字节。
   */
  channelInfo: "orbita-channel-v1",

  /** 加密帧的 IV = 方向前缀（4 字节 ASCII）‖ seq（8 字节大端）；AAD = utf8(deviceId) */
  ivDeviceToHost: "D2H>",
  ivHostToDevice: "H2D>",

  /**
   * 限速与上限（电脑侧执行）
   */
  maxProveAttemptsPerOffer: 5,
  pairStartPerMinutePerAddress: 10,
  maxOnlineDevices: 8,
  /** 还没认出设备的连接同时最多几条 */
  maxUnauthenticatedConnections: 8,
  /** 其中同一个来源地址最多占几条：不分来源的话，一台主机开 8 条空连接就能把真手机挡在外面 */
  maxUnauthenticatedConnectionsPerAddress: 2,
  /** 所有连接（含未认证的）同时最多几条 */
  maxConnections: 16,
  /** 连上之后多久没过握手就断（毫秒） */
  handshakeTimeoutMs: 10_000,
  /** 每条连接每秒最多收几帧 */
  maxFramesPerSecond: 20,
  /** 多久发一次心跳（WebSocket 协议级 ping 帧，手机端库会自动回 pong） */
  heartbeatMs: 30_000,
  /** 多久没收到任何帧（含 pong）就断开 */
  idleTimeoutMs: 90_000,
  /** 同一台设备重复发同一个 `reply` / `sessions.start` 的 `requestId`：这段时间内回上次的结果，不再开一轮 */
  replyDedupMs: 10 * 60_000,
  /** 每台设备各方法的重活限速：`[次数, 窗口毫秒]` */
  methodLimits: {
    "sessions.list": [1, 2_000],
    "tail.load": [2, 1_000],
    "tail.watch": [5, Number.POSITIVE_INFINITY],
    reply: [10, 60_000],
    "reply.cancel": [20, 60_000],
    "sessions.search": [6, 60_000],
    "workspaces.list": [6, 60_000],
    /** 新建任务是重活（真起一轮）：一分钟六条，手机上连点也不会灌爆电脑 */
    "sessions.start": [6, 60_000],
    /** 开始一次上传：一分钟十次，够手机一次挑十张图 */
    "uploads.create": [10, 60_000],
    /** 推一片：每秒十二次（每连接每秒最多二十帧，留出应答与其它请求的余量） */
    "uploads.chunk": [12, 1_000],
    /** 列附件要递归 stat 目录：一分钟六次，够手机进会话时拉一次 */
    "attachments.list": [6, 60_000],
    /** 分片：64 KiB × 5/秒 ≈ 320 KiB/s，加 base64 后仍在 512 KB/s 出站上限内 */
    "attachments.chunk": [5, 1_000],
    /** 列产物要递归 stat 工作台：一分钟六次，够手机进会话时拉一次 */
    "artifacts.list": [6, 60_000],
    /** 分片下载：与附件读取同一口径（64 KiB × 5/秒 ≈ 320 KiB/s，出站上限 512 KB/s） */
    "artifacts.chunk": [5, 1_000],
  } as const,
  /** 每台设备的出站上限（字节 / 秒），超出先攒着，超太久就断 */
  outboundBytesPerSecond: 512 * 1024,
} as const;

// ————————————————————————————————————————————————————————————————
// 六、给设置 IPC 的入参形状（主进程 handler 校验后的值）
// ————————————————————————————————————————————————————————————————

export interface MobileSetBindInput {
  address: string;
  port: number;
}
