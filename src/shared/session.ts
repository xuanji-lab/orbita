/**
 * 会话契约 —— IPC 四层的第 1 层。
 *
 * **界面上叫 task，代码里叫 session**（`docs/ubiquitous-language.md`）——
 * 两边不互相翻译，这里一律 session。
 *
 * 存储形状（理由见 `docs/plans/2026-08-25-会话存储与命名工作区.md`）：
 *   sessions/<id>.meta.json   本文件的 SessionMeta，可变，原子写
 *   sessions/<id>.jsonl       只追加，一行一个 SessionRecord
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { AgentStats } from "./agent-ipc.ts";
import { parseAutomationRunLabel, type AutomationRunLabel } from "./automation.ts";
import { CHANNEL_MESSAGE_KINDS, type ChannelMessageKind } from "./channel.ts";
import { isThinkingLevel, parseThinkingLevel, type ThinkingLevel } from "./thinking.ts";
import { parseQuotedMessage, withoutQuotes } from "./quote.ts";
import { parseSkillSegments } from "./skill.ts";
import { INVOCATION_OPEN, stripInvocationBlock } from "./invocation.ts";
import { splitUserTextBlocks } from "./prompt-attachments.ts";
import type { FileTurnRecord, FileTurnView, RevertRecord, UndoRecord } from "./revert.ts";
import type { IntentAskView, IntentSelectedView, IntentUsageCount, RecallStageCell } from "./intent-recall.ts";
import type { IntentConfirmAnswer } from "./intent-confirm.ts";
import {
  parseComputerUseConsent,
  parseComputerUseConsentSource,
  type ComputerUseConsent,
  type ComputerUseConsentSource,
} from "./computer-use.ts";

/** 标题上限。超出截断加省略号——标题要在 288px 的侧栏里一行放得下。 */
export const SESSION_TITLE_MAX = 60;

/**
 * 导入会话的 provider 占位（导入与模型解耦，2026-09-28 裁决）：导入时不在 orbita 里
 * 替源模型挑渠道，providerId 一律写这个占位，打开时用户自己选。真实 provider id 只
 * 允许小写字母 / 数字 / 连字符（provider.ts 的 ID_PATTERN），带冒号的占位永远撞不上。
 * meta 解析要求 providerId / modelId 非空，所以不能写空串——必须有个非空占位。
 */
export const UNASSIGNED_PROVIDER_ID = "orbita:unassigned";

/** 导入会话没记录到原模型名时 modelId 的占位（同上：非空是 meta 解析的硬要求）。 */
export const UNASSIGNED_MODEL_ID = "unknown";

/**
 * 压缩边界记录。上下文压缩不是一条消息，是「此前的一切已折叠成摘要」的界碑——
 * 单独一个 role，不塞进 pi 的 TranscriptItem，也不做通用 visibility 包装：
 * 今天唯一的内部记录就是它，等第二个消费者出现再泛化（加字段是加法）。
 */
export interface CompactedRecord {
  role: "compacted";
  id: string;
  /** 压缩生成的摘要全文（markdown） */
  summary: string;
  /** 压缩前上下文的 token 数，折叠行上给人看 */
  tokensBefore: number;
  /** 压缩后上下文的估算 token 数（pi 的 estimate）。旧记录没有，展示时回退 */
  tokensAfter?: number;
  timestamp: number;
}

/**
 * 通道标记（子会话 2026-09-23 裁决）：父子往来的正文在通道账本里（`channel.ts`），
 * 会话的 transcript 只落一条指向它的标记——「这一刻通道里发生了一条 X」，对话流里画成一行
 * 虚线标记，点了跳通道。
 *
 * **为什么不是 `visibility: "internal"` 的消息**：标记不是一条被隐藏的消息，它不带正文——
 * 正文只有一份，在通道里；模型看到的那份在 pi 的本子里（投递时嗂进去），不在这本账。
 * 和 CompactedRecord 同一个做法：单独一个 role，逐字段校验，坏行跳过。
 *
 * **不变量（子会话 2026-09-23 修正）：transcript 里的每一条 `ChannelMarkRecord`
 * 都顶替了 pi 本子里的一条 user 消息**——它落在 recorder 识别信封的那个位置
 * （`session/recorder.ts`），恰好是 pi 那本账原本会收一条 user item_started 的地方；
 * 标记只是接收侧的投影，正文在通道账本里。这个不变量只在**接收侧**成立：发信一方
 * 若是模型经工具发的，发送侧的对话流里已经有那次工具调用（不需要再写一条标记）；
 * 若是用户代父发言（没有工具调用可投影），发送侧的 pi 本子里同样没有多出一条 user
 * 消息，因此也不写标记（`main/channel/requests.ts` 的 `applySpeak`）——**标记只出现
 * 在收到通道消息、真正喂给模型看的那一侧**。
 *
 * 因此它**是轮边界，与 user 同级**：`branchRoles`（分支按位对账）把它计作 `"user"`；
 * renderer 的分组 / 折叠 / 分支锚点判定同样把它当边界处理（见 `tool-results.ts`）。
 * 取代 ea3dcfa 时代「它不是消息也不构成轮边界」的说法——那时通道标记尚未接入
 * 渲染流，穿过不打断候选；接上不变量后才发现它必须与 user 同级，否则带通道投递
 * 的会话按位对账会错位一位，「从这里分支」会被拒绝。
 */
export interface ChannelMarkRecord {
  role: "channel-mark";
  id: string;
  /** 通道的另一头：在父的 transcript 里是 childId，在子的 transcript 里是 parentId */
  peerId: string;
  /** 指向的通道消息 id（`ChannelMessage.id`） */
  messageId: string;
  /** 冷数据，免得画一行标记还要先读通道：谁发的 */
  from: "parent" | "child";
  /** 什么类型。跟着 ChannelMessageKind 走（stop 理论上不出现——标记只落在收到
   * 投递的一侧，而 stop 不投递给任何人；但 parseChannelPrompt 认识它，类型上
   * 诚实比防御性收窄好） */
  kind: ChannelMessageKind;
  timestamp: number;
  /**
   * 合并投递：同一条 user 消息里还带了别的通道信封（几个子会话的回报合成一条，见
   * `composeChannelBatchPrompt`）时，首条信封落在上面的字段，其余按顺序落在这里。
   * 仍是一条记录顶替一条 user 消息——不破坏上面的「轮边界」不变量与分支按位对账。
   * 缺席 = 单条投递（旧记录都是这样）。
   */
  also?: ChannelMarkAlso[];
}

/** 合并投递里首条之外的信封：只留画标记行要的冷数据 */
export interface ChannelMarkAlso {
  peerId: string;
  messageId: string;
  from: "parent" | "child";
  kind: ChannelMessageKind;
}

function isChannelMarkAlso(raw: unknown): raw is ChannelMarkAlso {
  if (typeof raw !== "object" || raw === null) return false;
  const value = raw as Record<string, unknown>;
  return (
    typeof value["peerId"] === "string" &&
    typeof value["messageId"] === "string" &&
    (value["from"] === "parent" || value["from"] === "child") &&
    typeof value["kind"] === "string" &&
    (CHANNEL_MESSAGE_KINDS as readonly string[]).includes(value["kind"])
  );
}

export function isChannelMarkRecord(raw: unknown): raw is ChannelMarkRecord {
  if (typeof raw !== "object" || raw === null) return false;
  const value = raw as Record<string, unknown>;
  return (
    value["role"] === "channel-mark" &&
    typeof value["id"] === "string" &&
    typeof value["peerId"] === "string" &&
    typeof value["messageId"] === "string" &&
    (value["from"] === "parent" || value["from"] === "child") &&
    typeof value["kind"] === "string" &&
    (CHANNEL_MESSAGE_KINDS as readonly string[]).includes(value["kind"]) &&
    typeof value["timestamp"] === "number" &&
    // also 缺席合法（单条投递）；出现了就必须逐条合法——坏条目整行当坏行跳过
    (value["also"] === undefined || (Array.isArray(value["also"]) && value["also"].every(isChannelMarkAlso)))
  );
}

/**
 * 意图召回的终态卡片记录（实验功能 intent-system）：一轮 /recall 的摘要，落在
 * 它服务的那条 user 消息之后、回答之前。与 CompactedRecord / ChannelMarkRecord
 * 同一个做法：单独一个 role、逐字段校验、坏行跳过；不是轮边界，branchRoles
 * 不计它。**injection 永不落盘**（它引用历史 QA 的原文，只活在 pi 本子与模型
 * 上下文里）。usage 落在这里是刻意的：日账本可从会话 JSONL 回填重建，意图
 * 召回花的 token（DeepSeek / Proma 管线，用户自己的钱）不能在重建后丢账。
 */
export interface IntentRecallRecord {
  role: "intent-recall";
  /** 转录记录 id（重跑同一 turn 只留最后一张：renderer 按 turnId 去重取最后一张） */
  id: string;
  /** 本轮回显 user item 的 id（与 /recall 的 turnId 同一个值） */
  turnId: string;
  status: "done" | "error" | "cancelled";
  runId: string | null;
  /** 记录时刻（epoch ms）——与其它记录一样用于混排定序，值 = 召回开始时刻 */
  timestamp: number;
  /** recall 开始与终态落定的时刻（epoch ms；timestamp = startedAt） */
  startedAt: number;
  finishedAt: number;
  /** S1 判定的场景标签 */
  scene: string | null;
  /** /health→accepted 的 qaTotal（历史 QA 总量） */
  qaTotal: number | null;
  /** S3 通过数（最后一帧 progress 的 passed） */
  passed: number | null;
  budgetMs: number | null;
  peak: boolean;
  timings: { totalMs: number; gateMs: number; s1Ms: number; s3Ms: number; s4Ms: number } | null;
  summary: string | null;
  selected: IntentSelectedView[];
  ask: IntentAskView[];
  /** 待问队列里还没问到的条数（本轮之外） */
  askRemaining?: number;
  /** 落卡时刻的阶段条（含每格数字与用时） */
  stages?: RecallStageCell[];
  error: { stage: string; message: string; retryable: boolean } | null;
  /** 门卫跳过（done.skipped="gate"）：why 与 gate 事件同一句；null = 正常走完 */
  skipped: "gate" | null;
  gateWhy: string | null;
  /** 出错停在哪一步（stage + 最后一帧进度）；error 态之外为 null */
  halted: { stage: string; done: number | null; total: number | null } | null;
  /** 回答前确认的用户表态；null = 没弹过卡 */
  confirm?: {
    action: "confirm" | "skip-all";
    answers: IntentConfirmAnswer[];
    note: string;
    /** /feedback 写回的边数 */
    edgesWritten: number | null;
    /** 表态提升为入选的条数（契约 7 增补，可选） */
    promoted?: number;
  } | null;
  /** 契约 7：这一轮召回的 token 用量（DeepSeek / Proma 管线）；服务端没报则缺席 */
  usage?: IntentUsageCount;
}

/** 逐字段校验（宽松版：渲染可用的字段齐就行，畸形字段缺席、不丢整行）。 */
export function isIntentRecallRecord(raw: unknown): raw is IntentRecallRecord {
  if (typeof raw !== "object" || raw === null) return false;
  const value = raw as Record<string, unknown>;
  if (
    value["role"] !== "intent-recall" ||
    typeof value["id"] !== "string" ||
    typeof value["turnId"] !== "string" ||
    (value["status"] !== "done" && value["status"] !== "error" && value["status"] !== "cancelled") ||
    typeof value["timestamp"] !== "number" ||
    typeof value["startedAt"] !== "number" ||
    typeof value["finishedAt"] !== "number" ||
    (value["peak"] !== false && value["peak"] !== true)
  ) {
    return false;
  }
  if (!Array.isArray(value["selected"]) || !Array.isArray(value["ask"])) return false;
  if (value["skipped"] !== null && value["skipped"] !== undefined && value["skipped"] !== "gate") return false;
  if (value["gateWhy"] !== null && value["gateWhy"] !== undefined && typeof value["gateWhy"] !== "string") return false;
  if (value["error"] !== null && typeof value["error"] !== "object") return false;
  if (value["halted"] !== null && value["halted"] !== undefined) {
    const halted = value["halted"];
    if (typeof halted !== "object" || halted === null) return false;
    const h = halted as Record<string, unknown>;
    if (typeof h["stage"] !== "string") return false;
    if (h["done"] !== null && typeof h["done"] !== "number") return false;
    if (h["total"] !== null && typeof h["total"] !== "number") return false;
  }
  if (value["confirm"] !== null && value["confirm"] !== undefined) {
    const confirm = value["confirm"];
    if (typeof confirm !== "object" || confirm === null) return false;
    const c = confirm as Record<string, unknown>;
    if (c["action"] !== "confirm" && c["action"] !== "skip-all") return false;
    if (typeof c["note"] !== "string") return false;
    if (!Array.isArray(c["answers"])) return false;
    for (const answer of c["answers"]) {
      if (typeof answer !== "object" || answer === null) return false;
      const a = answer as Record<string, unknown>;
      if (typeof a["askId"] !== "string") return false;
      if (a["verdict"] !== "yes" && a["verdict"] !== "no" && a["verdict"] !== "skip") return false;
      if (a["edited"] !== undefined && typeof a["edited"] !== "string") return false;
    }
  }
  return true;
}


/**
 * 日志与视图里的一条记录：往来消息（pi 的 TranscriptItem）、压缩界碑、通道标记
 * 或文件账三件（`revert.ts`：轮尾文件账 / 回退界碑 / 单轮撤销标记）。
 */
export type SessionRecord =
  | TranscriptItem
  | StampedAssistantRecord
  | CompactedRecord
  | ChannelMarkRecord
  | FileTurnRecord
  | RevertRecord
  | UndoRecord
  | IntentRecallRecord;

/**
 * 落盘的 assistant 记录多一个 Orbita 自己盖的字段：**这一轮实际生效的思考档**。
 *
 * 为什么要盖：pi 的消息条目不带档位，pi 本子里的 `thinking_level_change` 只在建会话与
 * 手动压缩前后写——续会话时 sdk 见本子里已有一条就不再写，会话中途改档在两本账里都
 * 留不下痕迹（orbita-dev 2026-10-24 实测：137 条原生会话里 23 条 meta 的档与 pi 本子
 * 最后一条对不上）。「价格 · 能力图」按「型号 × 档」算每任务成本，档必须逐轮可考。
 *
 * 值取开轮时 runtime 推的 `thinking` 事件（clamp 之后的真值，不是用户点的意图），
 * 由主进程 recorder 在落盘同一刻盖上。缺席 = 盖章之前的旧记录，读者按 pi 本子的
 * 时间线补（main/usage/task-cost.ts）。协议加字段是加法：不认识它的读者原样忽略。
 */
export type StampedAssistantRecord = Extract<TranscriptItem, { role: "assistant" }> & {
  thinkingLevel?: ThinkingLevel;
};

/** 记录上盖的档（缺席或坏值 = undefined，不兑默认——补不补、拿什么补是读者的事） */
export function stampedThinkingLevel(record: SessionRecord): ThinkingLevel | undefined {
  if (record.role !== "assistant" || !("thinkingLevel" in record)) return undefined;
  const level: unknown = record.thinkingLevel;
  return isThinkingLevel(level) ? level : undefined;
}

/**
 * 渲染层的合并记录：SessionRecord 外加轮尾账的**视图形**（FileTurnView——剥掉快照
 * 引用的路径 + 统计）。renderer 的实时事件（fileTurnView）与盘上种子（FileTurnRecord，
 * 视图的超集）在这里汇流；主进程的读者（load / export / branch）只见 SessionRecord，
 * 不认识视图形。
 */
export type TranscriptRecord = SessionRecord | FileTurnView;

/**
 * 逐字段校验，坏值判 false。readLog 靠它分流：**坏掉的 compacted 行按坏行跳过**，
 * 绝不把半截界碑当消息渲染——用户会把摘要残渣当成 agent 说过的话。
 */
export function isCompactedRecord(raw: unknown): raw is CompactedRecord {
  if (typeof raw !== "object" || raw === null) return false;
  const value = raw as Record<string, unknown>;
  return (
    value["role"] === "compacted" &&
    typeof value["id"] === "string" &&
    typeof value["summary"] === "string" &&
    typeof value["tokensBefore"] === "number" &&
    (value["tokensAfter"] === undefined || typeof value["tokensAfter"] === "number") &&
    typeof value["timestamp"] === "number"
  );
}

/**
 * 标题的来源。三态是 auto-title 的门禁（C-3，`docs/plans/2026-09-02-会话标题模型生成.md`）：
 * `derived` = 首句截断（含从未生成过 / 生成失败），允许模型再试；
 * `auto` = 模型已生成，不再试；`user` = 用户改过名（含改空），模型永不覆盖。
 */
export type TitleSource = "derived" | "auto" | "user";

/** 会话卡上「最近提问」槽位数。规格固定 3（不足留空槽），超出丢最旧的。 */
export const RECENT_QUERIES_MAX = 3;

/**
 * 把一条用户消息记进「最近提问」。**截断与首行规则复用 `deriveSessionTitle`**——
 * 会话卡上的提问行和侧栏标题一样必须一行放得下，两处不各写一套。
 * 空消息（图片消息等没有文本块的）不记；不查重——发三次「继续」就是三条提问。
 */
export function pushRecentQuery(current: readonly string[], text: string): string[] {
  const query = deriveSessionTitle(text);
  if (query === "") return [...current];
  return [query, ...current].slice(0, RECENT_QUERIES_MAX);
}

/** 从一段 transcript 抽「最近提问」（新→旧）——分支的新会话从它的前缀里继承。 */
export function recentQueriesFromRecords(records: readonly SessionRecord[]): string[] {
  let queries: string[] = [];
  for (const record of records) {
    if (record.role !== "user") continue;
    const text = userTextForTitle(record.content.flatMap((block) => (block.type === "text" ? [block.text] : [])));
    if (text !== null) queries = pushRecentQuery(queries, text);
  }
  return queries;
}

/**
 * 批量迁移（`session:move`）的回执。moved 含连带迁过去的子会话；
 * skipped 是没动的根会话及原因——running = 它或它的子会话正在跑（这一轮已拿到旧 cwd），
 * missing = meta 已不在（列表是旧快照），failed = 写 pi 本子的通知失败（这一条整家没动）。
 */
export interface SessionMoveResult {
  moved: string[];
  skipped: { id: string; reason: "running" | "missing" | "failed" }[];
  /**
   * 请求本身不能执行（不是「跳过几条」）：目标工作区在列表里找不到（多半是它刚被删掉，
   * 菜单里那条已经过期）。原因码 + 事实，界面按语言拼——不要把整句话写在主进程
   * （2026-12-02 验收：Sidebar 会原样显示 Error.message）。
   */
  failure?: { code: "workspace-missing"; workspaceId: string };
}

export interface SessionMeta {
  id: string;
  /** 首条用户消息的第一行；模型生成成功后替换为概括（titleSource = auto） */
  title: string;
  titleSource: TitleSource;
  /**
   * 意图召回的会话级开关（实验功能 intent-system，输入框旁的小开关）。
   * 缺席 = 跟随设置里的新会话默认（settings.intent.newSessionOn）；
   * 开着实验功能但某条会话关了召回时，回答照常 /ingest 攒历史。
   */
  intentEnabled?: boolean;
  /**
   * 电脑使用的会话授权（2026-11-27）：`unset` | `allowed` | `denied`，**缺席 = unset**。
   *
   * 「本会话 × 这台沙箱桌面」粒度：用户点一次头，本会话内不再问；拒绝 / 没人回答就一次也
   * 不执行（fail closed）；撤销 = 改回 `unset`，急停也会复位到 `unset`。
   * 它与已删除的 PermissionMode / 审批卡无关——不是逐动作审批，也不参与工具批准；
   * 真正的闸门在主进程（main/computer-use/consent.ts），字段只是持久化的决定。
   */
  computerUseConsent?: ComputerUseConsent;
  /**
   * 这条授权是怎么来的（2026-11-28 验收 P3-2）：`answered`（用户亲手点的）/
   * `timeout`（120s 没人回答）/ `unavailable`（窗口全关、没人可问）。
   * **与 computerUseConsent 同一次原子写**——刷新 / 重开之后记录行还要能分出
   * 「你拒绝了」与「没人回答」，只存 denied 会把后者永久说成前者。
   * 缺省（老会话文件没有这个键）= `answered`：解析时丢键，读的一方按 answered 兜底。
   */
  computerUseConsentSource?: ComputerUseConsentSource;
  /**
   * 这条会话自己的自动压缩开关（2026-11-24）：false = 不自动压缩，只认手动 `/compact`——编排入口页
   * 「新开专门的会话」开出来的会话，要的是一条上下文干净、只装这件事的会话，宁可满了提醒换一条，
   * 也不悄悄把前面的话折成摘要。缺席 = 跟随设置里的全局压缩偏好（sessionCompaction 合并）。
   * 首轮由 submit 载荷的 autoCompact 落盘，之后经 session:set-auto-compact 改。
   */
  autoCompact?: boolean;
  /**
   * 这一单跑在哪儿。**与 workspaceId 同进同出**：迁移到别的工作区时连同 cwd 一起换成
   * 目标工作区的目录（session/move.ts）。换得动的理由：每轮都重开 pi 本子并显式传 cwd
   * （`SessionManager.open(file, dir, cwd)` 覆盖本子头里记的旧 cwd），pi 不在本子上锁目录。
   * 在跑的会话不换——这一轮开机时已经拿到了旧 cwd。
   */
  cwd: string;
  /**
   * 属于哪个工作区；**null = 不属于任何工作区**（侧栏 TASKS 节点下那些）。
   * 按**工作区 id** 而不是按 cwd 归属：用户挪个文件夹或改个名，会话不该成孤儿。
   */
  workspaceId: string | null;
  /**
   * 会话当前用的 provider / 模型。导入的会话没有「当前用的」——providerId 落
   * `UNASSIGNED_PROVIDER_ID` 占位、modelId 落源应用记录的原模型名（缺席 "unknown"），
   * 打开时模型栏显示「没有模型」、由用户自己选（2026-09-28 裁决：导入与模型解耦，
   * 源模型名对到哪个渠道「在我们这里做不出好的设计决策」）。原生会话的 provider
   * 被删后也会短暂处于「无效 provider」态，同一套界面处理。
   */
  providerId: string;
  modelId: string;
  /**
   * 最后一次用的思考档：存下来是为了重开这条会话时不静默换档。**缺省退 "medium"**——
   * 这个字段落地之前存的会话，实际跑的就是 pi 的默认 medium，退 "off" 才是改写历史。
   */
  thinkingLevel: ThinkingLevel;
  /**
   * 只写不读：store 写盘时固定盖 "skip"，只为回滚兼容旧版（旧版缺 mode 会读成只读计划档）。
   * 新版不解析、不依赖它；不再支持回滚到带权限档的版本时可删掉。
   */
  mode?: "skip";
  /**
   * pi 自己那份 session 文件的路径；**null = 这条会话只能读不能续**。
   *
   * 续会话不是我们把历史重讲一遍，而是把 pi 自己的本子还给它
   * （`SessionManager.open`）——理由与被否决的方案见 guideline §四。
   * 本字段落地之前存的会话、或 pi 那份被删了的，都是 null。
   */
  piSessionFile: string | null;
  /** 置顶。列表里排在最前，与 updatedAt 无关 */
  pinned: boolean;
  /** 归档。从主列表里移走，收进侧栏底部的 Archived——**不是删除** */
  archived: boolean;
  /**
   * 留在本地（2026-12-19）：这条会话不往互联电脑传，所在的工作区共享着也不传——还没准备好给人看的探索。
   * **缺席 = 照常**（在共享着的工作区里就共享）。只认 true；磁盘上的值不是布尔（坏了）按 true 读——
   * 读不准的时候宁可不传（fail closed），整份 meta 坏了的会话本来就不在索引里、不传。
   * 子会话跟着根会话走（子会话本来就不传）。新会话在首轮建 meta 时落（输入框旁的开关），之后经 session:set-keep-local 改
   */
  keepLocal?: true;
  /**
   * 从这条会话发消息时，用户在输入框上方留着「开给队友」、主进程再判过的本机会话 id（agent-ipc.ts 的 SubmitAgentInput.openRefs）。
   * 从不从消息正文里解析。只增不减：撤回那条消息不收回，收回走被引用那条的「留在本地」。缺席 = 没有。
   * 只有这条会话本身在上传时才生效（shared/cloud-mirror.ts 的 referredByLink）
   */
  openedRefs?: string[];
  /**
   * 互联电脑上的会话引用了它、发送时留着「开给队友」：经哪条共享关联把只读副本传到那台（linkId），被哪几条引用着
   * （`<互联电脑 id>/<会话 id>`，见 linkedReferrerKey）。被引用的会话自己记，因为引用它的会话不在本机。
   * 只有那条关联还在、它还能单独上传时才生效（shared/cloud-mirror.ts 的 referredByLink）。缺席 = 没有
   */
  openedOnLinks?: OpenedOnLink[];
  /* 星标是**可选**字段：它落地前构造的 meta 字面量不写，落盘即缺席，读回 parse 补默认。 */
  /**
   * 星标：用户的价值标记，**与任务状态正交**——星一个会话说的是「值得回来翻」，
   * 不代表它做完了，也不参与排序（排序只认 pinned）。缺席即 false。
   */
  starred?: boolean;
  /**
   * 未读：这条会话（后台）跑完了、人还没看过——2026-10-10 用户裁决**落盘**：
   * 重启后侧栏竖条与右下角铃铛清单还要指得出「有结果没看」。**null / 缺席即已读**。
   *
   * - `at`：标未读那一刻（Unix ms）。铃铛清单同档排序（新→旧）与家务活模型
   *   以后扫清单都要一个时间。
   * - `failed`：那一轮以失败收尾（重试耗尽等）——竖条画 3/3 红而不是绿，
   *   同样算未读。是**落定那一刻的快照**，不是运行时态。
   *
   * 谁写：renderer 判定（completion-notice 的 planNotice：没在看才标），经
   * session:unread 通道落盘；看过（主槽 / 辅助对话显示了它）即清。新开一轮跑
   * 完会覆盖成新值。
   */
  unread?: { at: number; failed: boolean } | null;
  /**
   * 最近 3 条用户提问（新→旧，每条首行、截断规则同 title）。
   * 首页会话卡的三个提问槽吃它；**旧会话没有这个字段，显示空槽**。
   */
  recentQueries: string[];
  /**
   * 从外部应用导入的会话才有的标记（Proma pi 同构导入，importer.ts）：
   * `importedFrom` = 源 pi session 文件的绝对路径，**幂等键**——重复导入按它判重；
   * `importedModel` = 源应用记录的原始模型 id（渠道名不可信，只有 id 值得留；
   * 映射结果就在 providerId/modelId，miss 兜底时这里保住「原本跑的是谁」）。
   * 非导入会话两个字段都缺省——不加 `imported: false` 这类反字段，缺席即否。
   */
  importedFrom?: string;
  importedModel?: string;
  /**
   * 母会话 id；**缺席 = 根会话**（缺席即否，同 importedFrom 的纪律）。
   *
   * 子会话是母会话的附属物（2026-09-22 裁决）：**永不进左栏**，不参与 pin / 归档，
   * 只从母会话的右栏「Sub-sessions」入口到达；母会话归档与否不影响这条路径；
   * 删母会话级联删子。为什么不挂树在侧栏：子会话的数量级取决于产品给不给
   * agent 一个「保护主上下文的搜索原语」——给了就是 zcode 那样一条会话二十几个，
   * 侧栏挂树不可扩展。契约上允许多层，UI 只做一层。
   *
   * 生产者有两个：导入器（Proma 的 delegation 子会话）与 orbita 自己的 delegate 工具——
   * 主进程派出子会话时标题由模型在派出那一刻给定，`titleSource` 直接是 `"user"`，
   * 不走 auto-title（模型起的名就是最终名，不会被首句截断或后续生成覆盖；
   * 命名只发生在派出那一刻）。
   */
  parentId?: string;
  /**
   * 这条会话归哪个持久子智能体（工作区 planet/agents/<id>/，shared/sub-agent.ts）。**这是编排线第一个归属字段**
   * （AGENTS.md：归属 id 等真开编排时再加——子智能体有了档案、能被指名，就是这时候）。
   * 两种来源，同一个字段（SessionAttribution）：
   * - assigned：主智能体用 delegate 指名派活时主进程记下，确定的（本轮只实现这一种）；
   * - inferred：以后记忆系统总结会话时判定各段问答和哪个子智能体的职能最相关，给出比例 share；
   *   比例够高（≥ ATTRIBUTION_CAPTURE_SHARE）这条会话（碎石）就被它「引力捕获」。用户可以改，改过即 assigned。
   * **读归属一律经 attributionOf(meta)**（侧栏小头像、以后的卫星 / 光环同一个函数），不直接读这个字段——
   * 「推断的比例不够不算」这条规矩只写在那里。缺席 = 不属于任何子智能体。档案被删了也不清它：读的一方查不到就当没有。
   */
  attribution?: SessionAttribution;
  /**
   * 这条会话是哪条自动化**新开**出来的（target = new_session）；
   * **缺席 = 用户自己开的会话**。this_session 的任务是叫醒一条普通会话，不在这条会话上留任何标记。
   *
   * 自动化每次触发开一条新会话（在该自动化所属的工作区里），meta 上记它的 id：
   * - 左栏与所有「根会话」列表都不列它（`rootSessions` 过滤；`promoted` 之后才列），
   *   只从右栏自动化面板里那条任务下面进；
   * - 它自己的 agent 不注册 automation_* 工具（自动化不能再建自动化，防递归）；
   * - 自动化被删时它跑出的会话不删——这个 id 指向不存在的自动化是正常状态，
   *   会话顶部的标注读下面的 `automationRun`，不依赖自动化还在。
   */
  automationId?: string;
  /** 会话顶部「任务名 · 第 n 次 · 时间 · 定时/手动」的素材；与 automationId 同生（缺席 = 没有标注） */
  automationRun?: AutomationRunLabel;
  /**
   * 用户点了「转成普通会话」：这条自动化开出的会话从此进左侧栏（`rootSessions` 认它）。
   * 缺席即否；只对带 automationId 的会话有意义。
   */
  promoted?: boolean;
  /**
   * 幕后会话：界面替用户派的一轮活（这一版只有 "avatar" = 星系设计面板的「生成形象」，shared/planet-avatar.ts）。
   * 不进左栏、首页、编排图，不响完成提示、不写记忆、不起标题、不注册子智能体 / 自动化工具；
   * 结果由发起它的界面自己读（出图读插件账本），会话只留作排查。缺席 = 普通会话。
   */
  backstage?: "avatar";
  /**
   * "chat" = 聊天探索：不给模型任何工具、不属于任何工作区（workspaceId 恒为 null，cwd 是默认目录），
   * 只在侧栏的聊天形态里列出。不进互联电脑，除非用户把它放进了某个共享工作区（sharedTo）。
   * 缺席 = 智能体会话（这个字段之前的会话都是）。
   */
  kind?: "chat";
  /** 这条智能体会话是从哪条聊天的哪一轮回答之后转交出来的；聊天里那一行「已转交 · 打开」按它画 */
  fromChat?: ChatHandoffSource;
  /**
   * 只对聊天有意义：用户把它放进了哪个共享工作区（只读副本传到那个工作区的互联电脑）。
   * 绑的是那一次共享关联的 linkId：工作区停止共享后再共享是新的关联，这里记的随之失效，
   * 聊天不会跟着重新上传。缺席 = 只在本机。
   */
  sharedTo?: ChatShare;
  /**
   * 只对聊天有意义：设置 › 互联的「问璇玑」开的那一段（应用在开它时标上，不看内容）。它整个生命里都带「互联」那几件
   * linked_* 工具（互联这项能力开着、配了互联电脑时），别的聊天一件都没有。缺席 = 普通聊天
   */
  askOrbita?: true;
  /**
   * 上一次跑完时的用量快照（A1-Q1，2026-09-03 裁决）。
   * **null = 没有账本**（本字段之前存的会话，或还没跑过一轮）。
   *
   * **为什么存快照而不是每次重算**：pi 的 `getSessionStats()` 里 token 与花费
   * 确实能从 session 文件重新聚合，但 `contextUsage` 不行——它要模型的
   * contextWindow 加 pi 的 token 估算器跑当前分支的消息，两样都只活在
   * `AgentSession` 上，pi 也没把它们单独导出。而「打开一条会话就建一个
   * AgentSession」太贵——翻记录是最常见的动作。
   *
   * 代价说清楚：pi 那份 session 文件才是原始账本，这里只是我们上次看到的样子。
   * 同一份 pi session 被别的客户端续过的话，这份快照会偏旧，直到它在这里再跑一轮。
   */
  stats: AgentStats | null;
  createdAt: number;
  updatedAt: number;
}

export interface ChatHandoffSource {
  chatId: string;
  /** 转交那一刻聊天里最后一条回答的 id */
  afterItemId: string;
}

export interface ChatShare {
  /** 本机工作区 id */
  workspaceId: string;
  linkId: string;
}

export function parseChatShare(raw: unknown): ChatShare | null {
  if (typeof raw !== "object" || raw === null) return null;
  const workspaceId = str(Reflect.get(raw, "workspaceId"));
  const linkId = str(Reflect.get(raw, "linkId"));
  return workspaceId === null || linkId === null ? null : { workspaceId, linkId };
}

/** 磁盘上 / IPC 载荷里的转交来源：两个 id 都得是非空字符串，否则当没有 */
export function parseChatHandoffSource(raw: unknown): ChatHandoffSource | null {
  if (typeof raw !== "object" || raw === null) return null;
  const chatId = str(Reflect.get(raw, "chatId"));
  const afterItemId = str(Reflect.get(raw, "afterItemId"));
  return chatId === null || afterItemId === null ? null : { chatId, afterItemId };
}

/** 打开一条会话拿到的东西：元数据 + 落盘的 transcript（**生效视图全量**） */
export interface SessionDetail {
  meta: SessionMeta;
  transcript: SessionRecord[];
}

/**
 * **首屏尾窗**的条数（`store.loadWindow` 的默认值：打开会话时一次给多少）。
 *
 * 120 条 ≈ 7–10 轮（一轮 = 一条 user + 回答与工具行若干，平均 12–17 条），
 * 取同类产品尾窗量级的保守值：Proma 首屏 10 条消息、ZCode 冷订阅 60 行、
 * dsh 50 条、codex 5 轮。首屏只要「一眼看到最近发生了什么」，更早的由
 * `loadOlder` 按页补；窗口起点对齐到轮边界（`alignToTurnStart`），实际条数可能略多。
 *
 * 与下面的 `SESSION_PAGE_RECORDS` 分工：这个管**首屏**，那个管**再往前一页**。
 * **只切 IPC 传输量与 renderer 渲染量**：主进程照样全量读盘 + 折叠，窗口是读时投影
 * （见 store.loadWindow）。
 */
export const SESSION_INITIAL_RECORDS = 120;

/**
 * **翻页一页**的条数（`store.loadOlder` 的默认值，也是 renderer 触顶加载时传的值）。
 *
 * 200 条 ≈ 12–16 轮，取 ZCode 单页上限 200 行的量级。比首屏大，是因为翻页是
 * 用户主动要更早的历史，宁可一次多给一点、少触发几次 IPC；与首屏窗口互不影响，
 * 分页语义不变。**只切 IPC 传输量与 renderer 渲染量**：主进程照样全量读盘 + 折叠。
 */
export const SESSION_PAGE_RECORDS = 200;

/** 一条会话的窗口信息：已加载窗口之外还有多少历史 */
export interface SessionWindow {
  /** 生效视图里的记录总条数（主进程全量读 + 折叠后的长度），给排障与将来的进度显示 */
  total: number;
  /** 已加载窗口之前还有记录（滚动触顶要拉的那一页在不在） */
  hasMore: boolean;
  /**
   * 窗口**之前**的生效视图里有几条压缩界碑（`role: "compacted"`）。
   *
   * 用量环要显示「这是第几个上下文窗口」，而压缩过的会话恰恰是长会话——界碑多半落在
   * 尾窗之外，只数已加载窗口会少数。主进程本来就全量读了生效视图，顺手数一遍；
   * renderer 拉更早一页时把那页里的界碑从这个数里挪进已加载的账（总数不变）。
   * 回退折叠后的视图里才数，所以回退掉的压缩不算。
   */
  compactionsBefore: number;
}

/**
 * 打开一条会话的**尾窗**：元数据 + 尾部一段 transcript + 窗口信息。
 * 与 `SessionDetail` 同形（transcript 只是被切过），renderer 的「已加载窗口」就是它。
 * 要全量视图的消费者（导出 / 回退 / intent 归档 / read_task）走 store.load，不走这里。
 */
export interface SessionWindowDetail extends SessionDetail {
  window: SessionWindow;
}

/** `session:loadOlder` 的一页：`before` 那条记录之前的一段 + 还有更早吗 */
export interface SessionOlderPage {
  /** 生效视图里紧挨在 before 之前的一段（起点同样对齐到轮边界） */
  records: SessionRecord[];
  /** 这一段之前还有记录 */
  hasMore: boolean;
}

/**
 * 一条用户消息里该拿去算标题与「最近提问」的文本（入参是它的文本块，按顺序）。
 *
 * 回显按空行把消息拆成多块（splitEchoBlocks），首块通常就够——除了开头的 `/skill:` / `/mcp:`
 * 指令块：它自己含空行，被拆成「开标签 + 说明」「清单 + 闭标签」几块，只看首块得到的是一行
 * 裸的 `<mentioned_tools>`（2026-11-05 插件页「和智能体一起做一个」的首条消息必带 /skill:，
 * 侧栏标题与首页卡的「最近提问」都写成了它，最近提问还一直留着）。这种情况把块接回去、
 * 整体剥掉指令块，剩下的才是用户自己的话。没有指令块时仍取首块（附件块等照旧）。
 * 没有文本块返回 null。
 */
export function userTextForTitle(textBlocks: readonly string[]): string | null {
  const first = textBlocks[0];
  if (first === undefined) return null;
  if (!first.startsWith(INVOCATION_OPEN)) return first;
  return stripInvocationBlock(textBlocks.join("\n\n"));
}

/**
 * 从一段用户输入里取标题。**放在 shared 是为了主进程与渲染层用同一条规则**——
 * 主进程落盘时算一次，渲染层给还没落盘的当前会话算一次，两边必须一致，
 * 否则同一条会话在侧栏和标题栏会显示两个名字。
 */
export function deriveSessionTitle(text: string): string {
  // 引用块不是用户自己说的话：剥掉再取首行，否则标题是一行 `<quoted_context …>`。
  // 附件块同理（粘贴块 / 文件清单）：「只发附件不打字」开会话时，第一条用户消息的
  // 文本块就是它们，不剥的话标题栏与最近提问是一行裸 XML。
  // `/skill:` / `/mcp:` 的指令块同理（转录存的是发给模型的全文，用户自己写的从
  // 指令块之后开始）——剥掉取正文，剥完为空则标题为空，侧栏按「等首条带字消息」
  // 规则处理。
  // 旧格式的 `<skill>` 块（2026-10-02 前句中展开时代的存量）同样全剥，不迁移。
  const invocationStripped = stripInvocationBlock(text);
  const skillStripped = (() => {
    const segments = parseSkillSegments(invocationStripped);
    if (segments === null) return invocationStripped;
    return segments
      .filter((segment): segment is Extract<typeof segment, { kind: "text" }> => segment.kind === "text")
      .map((segment) => segment.text)
      .join("\n\n");
  })();
  // 标题 / 最近提问 / 渲染层给当前会话算标题都走这里，一处剥全处生效
  const body = splitUserTextBlocks([withoutQuotes(skillStripped)]).body;
  const line = body.trim().split("\n")[0]?.trim() ?? "";
  if (line === "") return "";
  return line.length > SESSION_TITLE_MAX ? `${line.slice(0, SESSION_TITLE_MAX)}…` : line;
}

const TITLE_SOURCES: readonly TitleSource[] = ["derived", "auto", "user"];

function isTitleSource(value: unknown): value is TitleSource {
  return (TITLE_SOURCES as readonly unknown[]).includes(value);
}

/** 磁盘上的 recentQueries 只收「字符串数组的前 3 个」，其余全部丢掉，不给坏值过路。 */
function parseRecentQueries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").slice(0, RECENT_QUERIES_MAX);
}

/**
 * 解磁盘上的一份未读标记。**坏了返回 null（当已读）**，不丢整条会话——
 * 未读丢了只是少一个提醒，会话本体还在；同 parse 系列的纪律。
 * 也用在 IPC 入口：renderer 传来的坏载荷当已读写回，不裸存进 meta。
 */
export function parseSessionUnread(raw: unknown): { at: number; failed: boolean } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const at = num(value["at"]);
  if (at === null) return null;
  return { at, failed: value["failed"] === true };
}

/** 有限数字才算数字。NaN / Infinity 进了界面就是一行胡话 */
function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 上下文占用。**没有它不影响剩下的账本**，所以单独解、单独为 null：
 * 压缩刚发生完那一刻存下的快照本来就没有它（`tokens: null`）。
 */
function parseContextUsage(raw: unknown): AgentStats["contextUsage"] {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const contextWindow = num(value["contextWindow"]);
  if (contextWindow === null) return null;
  return { tokens: num(value["tokens"]), contextWindow, percent: num(value["percent"]) };
}

/**
 * 解磁盘上的一份用量快照。**缺一项就整条丢**（返回 null）——
 * 半份账本比没有账本更容易骗人：缺了 cacheRead 的那一行会显示成 0，
 * 而 0 在这个界面上的意思是「真的没用缓存」。
 */
export function parseAgentStats(raw: unknown): AgentStats | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const cost = num(value["cost"]);
  if (cost === null) return null;

  const rawTokens = value["tokens"];
  if (typeof rawTokens !== "object" || rawTokens === null) return null;
  const t = rawTokens as Record<string, unknown>;
  const input = num(t["input"]);
  const output = num(t["output"]);
  const cacheRead = num(t["cacheRead"]);
  const cacheWrite = num(t["cacheWrite"]);
  const total = num(t["total"]);
  if (
    input === null ||
    output === null ||
    cacheRead === null ||
    cacheWrite === null ||
    total === null
  ) {
    return null;
  }

  return {
    tokens: { input, output, cacheRead, cacheWrite, total },
    cost,
    contextUsage: parseContextUsage(value["contextUsage"]),
  };
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** 一条会话最多记这么多条开给同伴的引用；再多的不记（不开） */
export const OPENED_REFS_MAX = 200;

const OPENED_REF_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseOpenedRefs(raw: unknown): { openedRefs?: string[] } {
  if (!Array.isArray(raw)) return {};
  const ids = [...new Set(raw.filter((id): id is string => typeof id === "string" && OPENED_REF_RE.test(id)))].slice(0, OPENED_REFS_MAX);
  return ids.length === 0 ? {} : { openedRefs: ids };
}

export interface OpenedOnLink {
  linkId: string;
  by: string[];
}

/** 一条会话最多被这么多条互联电脑上的会话开给队友；再多的不记（不开） */
export const OPENED_ON_LINKS_MAX = 200;

const OPENED_LINK_RE = /^lk-[0-9a-f]{16}$/;

/** 互联电脑上那条引用者：电脑 id（改名不变）+ 会话 id */
export function linkedReferrerKey(computerId: string, sessionId: string): string {
  return `${computerId}/${sessionId}`;
}

function parseOpenedOnLinks(raw: unknown): { openedOnLinks?: OpenedOnLink[] } {
  if (!Array.isArray(raw)) return {};
  const out: OpenedOnLink[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const linkId: unknown = Reflect.get(entry, "linkId");
    const by: unknown = Reflect.get(entry, "by");
    if (typeof linkId !== "string" || !OPENED_LINK_RE.test(linkId) || !Array.isArray(by) || out.some((seen) => seen.linkId === linkId)) continue;
    const keys = [...new Set(by.filter((key): key is string => typeof key === "string" && key.includes("/") && key.length <= 300))].slice(0, OPENED_ON_LINKS_MAX);
    if (keys.length > 0) out.push({ linkId, by: keys });
  }
  return out.length === 0 ? {} : { openedOnLinks: out };
}

/** 记上一条引用者；已经记着回 null（调用方不写 meta） */
export function withOpenedOnLink(current: readonly OpenedOnLink[] | undefined, linkId: string, referrer: string): OpenedOnLink[] | null {
  if (!OPENED_LINK_RE.test(linkId)) return null;
  const list = current ?? [];
  const entry = list.find((candidate) => candidate.linkId === linkId);
  if (entry?.by.includes(referrer) === true) return null;
  if (entry === undefined) return [...list, { linkId, by: [referrer] }];
  if (entry.by.length >= OPENED_ON_LINKS_MAX) return null;
  return list.map((candidate) => (candidate === entry ? { linkId, by: [...candidate.by, referrer] } : candidate));
}

/** 去掉一条引用者（它被删了）；没记着它回 null。回空数组 = 这个键整个删掉 */
export function withoutLinkedReferrer(current: readonly OpenedOnLink[] | undefined, referrer: string): OpenedOnLink[] | null {
  if (current === undefined || !current.some((entry) => entry.by.includes(referrer))) return null;
  return current.flatMap((entry) => {
    const by = entry.by.filter((key) => key !== referrer);
    return by.length === 0 ? [] : [{ linkId: entry.linkId, by }];
  });
}

/** 已记的加上新的（去重、封顶）；没有新的回 null（调用方不写 meta） */
export function mergeOpenedRefs(current: readonly string[] | undefined, added: readonly string[]): string[] | null {
  const have = new Set(current ?? []);
  const fresh = added.filter((id) => OPENED_REF_RE.test(id) && !have.has(id));
  if (fresh.length === 0) return null;
  const next = [...(current ?? [])];
  for (const id of fresh) {
    if (next.length >= OPENED_REFS_MAX) break;
    if (!next.includes(id)) next.push(id);
  }
  return next.length === (current ?? []).length ? null : next;
}
/**
 * 解析磁盘上的一份 meta。**坏了返回 null，调用方跳过这条**，而不是补一个默认值——
 * 一条 id 是编出来的会话比少列一条更糟：它会指向一个不存在的 transcript，
 * 用户点进去看到空白，还以为记录丢了。
 */
export function parseSessionMeta(raw: unknown): SessionMeta | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const id = str(value["id"]);
  const cwd = str(value["cwd"]);
  const providerId = str(value["providerId"]);
  const modelId = str(value["modelId"]);
  if (id === null || cwd === null || providerId === null || modelId === null) return null;

  const createdAt = typeof value["createdAt"] === "number" ? value["createdAt"] : null;
  if (createdAt === null) return null;
  const importedFrom = str(value["importedFrom"]);
  const importedModel = str(value["importedModel"]);
  const parentId = str(value["parentId"]);
  const automationId = str(value["automationId"]);
  const automationRun = parseAutomationRunLabel(value["automationRun"]);
  const attribution = parseAttribution(value["attribution"]);
  const computerUseConsent = parseComputerUseConsent(value["computerUseConsent"]);
  const computerUseConsentSource = parseComputerUseConsentSource(value["computerUseConsentSource"]);
  const fromChat = parseChatHandoffSource(value["fromChat"]);
  const sharedTo = value["kind"] === "chat" ? parseChatShare(value["sharedTo"]) : null;

  return {
    id,
    // 标题可以为空（会话建了但一条消息都没发过），所以它不是必填
    title: typeof value["title"] === "string" ? value["title"] : "",
    // 缺 titleSource 的是 auto-title 之前存的会话：它们是首句截断，允许模型再试
    titleSource: isTitleSource(value["titleSource"]) ? value["titleSource"] : "derived",
    cwd,
    providerId,
    modelId,
    // 缺 workspaceId 的是刀 B 之前存的会话：它们不属于任何工作区，落到 TASKS 下
    workspaceId: typeof value["workspaceId"] === "string" ? value["workspaceId"] : null,
    // 缺 piSessionFile 的会话只能读不能续——界面要如实说出来
    piSessionFile: typeof value["piSessionFile"] === "string" ? value["piSessionFile"] : null,
    // 两个开关都**默认关**：老会话不该因为加了字段就突然被置顶或藏起来
    pinned: value["pinned"] === true,
    archived: value["archived"] === true,
    // 星标缺省关：老会话不因加字段而变样。磁盘上旧版的 completion / closedAt / resumedCarryovers / wrapups
    // 不再认——读时忽略（会话「完成」与遗留事项已删），下次写 meta 时自然不再带
    starred: value["starred"] === true,
    // 未读标记：缺 at 整条丢（当已读）——见 parseSessionUnread 的纪律
    unread: parseSessionUnread(value["unread"]),
    // 缺 recentQueries 的是会话卡之前存的会话：空槽显示，不补算（读日志太贵）
    recentQueries: parseRecentQueries(value["recentQueries"]),
    // 读不出用量就当没有——一份坏账本不该连带丢掉整条会话
    stats: parseAgentStats(value["stats"]),
    // 旧会话存着的权限档（mode：plan / manual / skip）不再读：存过什么都按放行跑，不提示
    // 思考档坏值退 medium（老会话实际跑的那一档），理由见字段注释
    thinkingLevel: parseThinkingLevel(value["thinkingLevel"]),
    // 导入标记：非导入会话缺席（空串/null 都当没有，str 的规则）
    ...(importedFrom === null ? null : { importedFrom }),
    ...(importedModel === null ? null : { importedModel }),
    // 母会话 id：非字符串 / 空串一律当根会话——一条指向乌有的 parentId 会让会话
    // 从左栏消失又无处可达，比多列一条根会话糟得多
    ...(parentId === null ? null : { parentId }),
    // 子智能体归属：形状不对整份当没有（parseAttribution）
    ...(attribution === null ? null : { attribution }),
    ...(automationId === null ? null : { automationId }),
    ...(automationId === null || automationRun === null ? null : { automationRun }),
    ...(automationId !== null && value["promoted"] === true ? { promoted: true } : null),
    ...(value["backstage"] === "avatar" ? { backstage: "avatar" as const } : null),
    ...(value["kind"] === "chat" ? { kind: "chat" as const } : null),
    ...(fromChat === null ? null : { fromChat }),
    ...(sharedTo === null ? null : { sharedTo }),
    ...(value["kind"] === "chat" && value["askOrbita"] === true ? { askOrbita: true as const } : null),
    // 意图召回的会话级开关（实验功能 intent-system）：缺席 = 跟随设置里的
    // 新会话默认。只认布尔，坏值丢掉
    ...(value["intentEnabled"] === true || value["intentEnabled"] === false
      ? { intentEnabled: value["intentEnabled"] }
      : {}),
    // 会话级自动压缩开关：只认布尔，缺席 = 跟随全局
    ...(value["autoCompact"] === true || value["autoCompact"] === false ? { autoCompact: value["autoCompact"] } : {}),
    // 留在本地：缺席 / false = 照常共享；其余任何值（true 或坏值）都按留在本地——读不准就不上传
    ...(value["keepLocal"] === undefined || value["keepLocal"] === false ? {} : { keepLocal: true as const }),
    ...parseOpenedRefs(value["openedRefs"]),
    ...parseOpenedOnLinks(value["openedOnLinks"]),
    // 电脑使用授权：坏值 / 缺席都当 unset——老会话不会因加字段就凭空获得桌面权限
    ...(computerUseConsent === "unset" ? {} : { computerUseConsent }),
    // 结局原因只随非 unset 的授权保留：unset 时它是上一局的残影，读出来只会误导
    ...(computerUseConsent === "unset" || computerUseConsentSource === null ? {} : { computerUseConsentSource }),
    createdAt,
    updatedAt: typeof value["updatedAt"] === "number" ? value["updatedAt"] : createdAt,
  };
}


/**
 * 会话列表的排序：**置顶的在前，其余按最近活动倒序**。
 *
 * 抽成函数是因为它有两个消费者（主进程的 `list()` 与渲染层重排后的列表），
 * 两处排法不一致会让同一条会话在刷新前后跳位置。
 */
export function sortSessions(sessions: readonly SessionMeta[]): SessionMeta[] {
  return [...sessions].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}


/**
 * 根会话：没有母会话、也不是自动化跑出来（且没被「转成普通会话」）的那些。
 * **左栏、首页最近、辅助对话选择器只列根会话**——三处消费者各自调用同一个函数，不各写一遍
 * `parentId === undefined`。自动化新开的会话（`automationId`）只从右栏自动化面板进，
 * 转成普通会话（`promoted`）之后才进这些列表。聊天（`kind`）也不算：它们只在侧栏的聊天形态里列，
 * 上不上互联电脑另看 sharedTo（shared/cloud-mirror.ts 的 copyLinksOf）。
 */
export function rootSessions(sessions: readonly SessionMeta[]): SessionMeta[] {
  return sessions.filter(
    (meta) =>
      meta.parentId === undefined &&
      meta.backstage === undefined &&
      meta.kind === undefined &&
      (meta.automationId === undefined || meta.promoted === true),
  );
}

/** 聊天探索的会话（kind = "chat"），含归档的；侧栏聊天形态的列表与归档视图都从这里取 */
export function chatSessions(sessions: readonly SessionMeta[]): SessionMeta[] {
  return sessions.filter((meta) => meta.kind === "chat");
}

/**
 * 某条会话的直接子会话，**按创建时间正序**——子会话的自然顺序是派出顺序，
 * 不是活跃倒序（sortSessions 是根列表的排法，不套用）。只取一层：契约允许多层，
 * 但今天没有第二层的生产者。
 */
export function childSessions(sessions: readonly SessionMeta[], parentId: string): SessionMeta[] {
  return sessions
    .filter((meta) => meta.parentId === parentId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** 机器事实用 ISO 8601 UTC：无歧义、可测、与设计系统「mono for machine facts」一致。 */
function iso(timestamp: number): string {
  return new Date(timestamp).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** 工具输出的导出截断上限。一次 grep 可能几千行——导出是给人读的存档，不是磁盘镜像。 */
const TOOL_EXPORT_MAX_LINES = 50;

/** 截断必须标注真实行数——「被截掉了」这件事不能是悄悄的。 */
function clipLines(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= TOOL_EXPORT_MAX_LINES) return text;
  return `${lines.slice(0, TOOL_EXPORT_MAX_LINES).join("\n")}\n… (truncated, ${lines.length} lines in total)`;
}

/**
 * transcript → Markdown。**导出与「复制整条对话」共用它**——
 * 两处各写一份的话，导出的和复制的会长得不一样，而用户以为是同一个东西。
 *
 * 思考与工具调用**保留但标出来**：导出是给人看的存档，把过程抹掉就没法追溯了
 * （设计系统：用户需要的是「知道 agent 在干嘛」与可追溯）。
 */
export function transcriptToMarkdown(
  transcript: readonly SessionRecord[],
  meta?: SessionMeta,
): string {
  const parts: string[] = [];
  if (meta !== undefined) {
    parts.push(`# ${meta.title === "" ? "Untitled task" : meta.title}`);
    parts.push(
      [
        `- Folder: \`${meta.cwd}\``,
        `- Model: \`${meta.providerId} / ${meta.modelId}\``,
        `- Created: \`${iso(meta.createdAt)}\``,
        `- Updated: \`${iso(meta.updatedAt)}\``,
      ].join("\n"),
    );
    parts.push("---");
  }

  for (const item of transcript) {
    if (isCompactedRecord(item)) {
      // 界碑在导出里同样站得住：标记 + 摘要进引用块，读起来是「此前发生过」而不是对话
      parts.push(`**[Compacted]** (earlier context ≈ ${item.tokensBefore.toLocaleString("en-US")} tokens)`);
      parts.push(
        item.summary
          .trim()
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n"),
      );
      continue;
    }
    if (isChannelMarkRecord(item)) {
      // 通道标记暂不渲染（真正的标记 UI 是后续 PR）。正文只有一份、在通道账本里，
      // 导出也不该在这里捏一行假的——要看通道往来，去读那份账本
      continue;
    }
    // 文件账三件（revert.ts）不是对话：轮尾账与撤销标记跳过；回退界碑落一行
    // 「此后已回退」的说明——存档的人要知道再往前的记录是被回退折掉的
    if (item.role === "file-turn" || item.role === "undo") continue;
    if (item.role === "revert") {
      parts.push("---");
      parts.push(
        `**[Reverted]** (${item.restored.length} file(s) restored · conversation below this point was rolled back and re-run)`,
      );
      continue;
    }
    // 意图召回卡（实验功能）：一行过程记录——召回服务过哪一句、结局如何；
    // 注入块永不落盘（见 IntentRecallRecord），导出也不谈
    if (item.role === "intent-recall") {
      parts.push(
        `**Intent recall · ${item.status}** (qa ${item.qaTotal ?? "?"}, selected ${item.selected.length})`,
      );
      continue;
    }
    if (item.role === "tool") {
      // 工具结果自成一块：调用本身（toolName + input）已经在它前面那条 assistant
      // 消息的 toolCall 块里，这里只落结果与成败——导出要的是可追溯，不是重复
      const output = item.content
        .map((block) => (block.type === "text" ? block.text : `[image ${block.mimeType}]`))
        .join("\n")
        .trim();
      parts.push(`**Tool · ${item.toolName}**${item.isError ? " (failed)" : ""}`);
      parts.push(`\`\`\`text\n${output === "" ? "(no output)" : clipLines(output)}\n\`\`\``);
      continue;
    }
    const body: string[] = [];
    for (const block of item.content) {
      if (block.type === "text" && item.role === "user") {
        // 用户消息里的引用块导成引用段落，/skill: / /mcp: 的指令块剥掉：存档给人读，
        // XML 标签是给模型的
        const { quotes, text } = parseQuotedMessage(stripInvocationBlock(block.text));
        for (const quote of quotes) {
          body.push(
            quote.text
              .trim()
              .split("\n")
              .map((line) => `> ${line}`)
              .join("\n"),
          );
        }
        if (text.trim() !== "") body.push(text.trim());
      } else if (block.type === "text") body.push(block.text.trim());
      else if (block.type === "thinking") {
        // 用引用块：读起来是「旁白」，而不是它说出口的话
        body.push(
          block.thinking
            .trim()
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n"),
        );
      } else if (block.type === "toolCall") {
        body.push(`\`\`\`json\n${JSON.stringify({ tool: block.toolName, input: block.input }, null, 2)}\n\`\`\``);
      }
    }
    if (body.length === 0) continue;
    parts.push(`**${item.role === "user" ? "User" : "Assistant"}**`);
    parts.push(body.join("\n\n"));
  }

  return `${parts.join("\n\n")}\n`;
}

// ── 会话归属（编排：这条会话归哪个子智能体）──────────────────────────────

/** 归属从哪来：指名派活（确定）/ 记忆系统推断（带比例，以后做） */
export type AttributionSource = "assigned" | "inferred";

export interface SessionAttribution {
  subAgentId: string;
  source: AttributionSource;
  /** 推断时：这条会话里和该子智能体职能相关的问答占多大比例（0–1）。assigned 不带 */
  share?: number;
}

/** 推断的归属要占到多大比例才算被这个子智能体「引力捕获」（以后记忆系统接上时按真实数据再调） */
export const ATTRIBUTION_CAPTURE_SHARE = 0.5;

export function parseAttribution(raw: unknown): SessionAttribution | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const subAgentId: unknown = Reflect.get(raw, "subAgentId");
  const source: unknown = Reflect.get(raw, "source");
  const share: unknown = Reflect.get(raw, "share");
  if (typeof subAgentId !== "string" || !/^[\w-]{1,64}$/.test(subAgentId)) return null;
  if (source === "assigned") return { subAgentId, source };
  if (source === "inferred" && typeof share === "number" && Number.isFinite(share) && share >= 0 && share <= 1) {
    return { subAgentId, source, share };
  }
  return null;
}

/**
 * 读一条会话归哪个子智能体——侧栏「谁在干活」、以后星系里的卫星 / 光环都只经这一个函数：
 * 指名的一律算；推断的比例够高（≥ ATTRIBUTION_CAPTURE_SHARE）才算被捕获，不够的照旧是主智能体那条碎石带里的一颗。
 * 返回 null = 不归任何子智能体。
 */
export function attributionOf(meta: Pick<SessionMeta, "attribution">): SessionAttribution | null {
  const attribution = meta.attribution;
  if (attribution === undefined) return null;
  if (attribution.source === "assigned") return attribution;
  return (attribution.share ?? 0) >= ATTRIBUTION_CAPTURE_SHARE ? attribution : null;
}
