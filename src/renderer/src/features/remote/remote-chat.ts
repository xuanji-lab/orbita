/**
 * 远程会话对话区的纯逻辑（useRemoteChat 用）：读到的增量怎么并进已有记录、输入框此刻能不能用。
 * 和 React 无关，配了测试（remote-chat.test.ts）。
 */
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type {
  RemoteAuthor,
  RemoteReadFailure,
  RemoteReadResult,
  RemoteRecord,
  RemoteSessionSummary,
  RemoteTurn,
  RemoteWorkspace,
} from "@shared/remote-sessions";
import type { ReadOthersCard } from "@shared/agent-ipc";
import { cloudRefOf, isMyRemoteSession } from "../../../../shared/remote-sessions.ts";
import type { Messages } from "../../messages-en.ts";
import { relativeTime } from "../../shell/relative-time.ts";
import type { UnansweredCalls } from "../chat/unanswered-calls.ts";

/**
 * 输入框出不出模型与思考档的选择（2026-12-21）：只有我自己的互联电脑会话（含新开的）——只有它能发话；
 * 别人的、未署名的、副本都只读，不出
 */
export function remoteChoosable(target: Pick<RemoteChatTarget, "mirror" | "notMine">): boolean {
  return target.mirror === undefined && target.notMine === undefined;
}

/**
 * 别人的会话（2026-12-24）：互联电脑上别人开的 / 未署名的，与别人本机会话的副本都算；我自己的（含我另一台电脑上的副本）、新开的不算。
 * person = 写得出是谁的（名字）；unsigned = 没有署名（副本的主人名册里查不到也算）
 */
export type OthersSession = { kind: "person"; name: string } | { kind: "unsigned" };

export function othersSessionOf(target: Pick<RemoteChatTarget, "mirror" | "notMine">): OthersSession | null {
  if (target.mirror !== undefined) {
    if (target.mirror.mine) return null;
    return target.mirror.owner === null ? { kind: "unsigned" } : { kind: "person", name: target.mirror.owner };
  }
  return target.notMine ?? null;
}

/** 「Sam Lee 的会话」/「未署名的会话」：标题的悬停说明里写是谁的；我自己的会话没有（null） */
export function ownerTitleOf(target: Pick<RemoteChatTarget, "mirror" | "notMine">, t: Messages): string | null {
  const others = othersSessionOf(target);
  if (others === null) return null;
  return others.kind === "person" ? t.remoteChat.ownerTitle(others.name) : t.remoteChat.ownerTitleUnsigned;
}

/**
 * 点开一条互联电脑上的会话放在哪：我的（含我另一台电脑的副本、新开的）在主对话区，照旧能接着聊；
 * 别人的（队友的、未署名的、队友共享来的副本、已不在名册里的人的）当一份只读的文件，开在右栏，主对话区原样不动
 */
export function remoteOpenPlace(target: Pick<RemoteChatTarget, "mirror" | "notMine">): "main" | "panel" {
  return othersSessionOf(target) === null ? "main" : "panel";
}

/** 右栏里读这条的标签键：带前缀，不与本机会话 id 撞；同一条（同一台、同一个目录、同一份副本）同一个键 */
export function remoteReadingKey(target: Pick<RemoteChatTarget, "host" | "dir" | "sessionId" | "mirror">): string {
  return `remote:${target.host}:${target.dir}:${target.mirror?.linkId ?? ""}:${target.sessionId}`;
}

/**
 * 会话标题行（顶栏，与右栏里读别人会话的那一格同一套）：只有标题，和本机会话一样；
 * 在哪（共享工作区 · 互联电脑 · 目录）与是谁的只进标题的悬停说明
 */
export function remoteCapsuleOf(
  target: Pick<RemoteChatTarget, "title" | "workspaceName" | "host" | "dir" | "mirror" | "notMine">,
  t: Messages,
): { title: string; tip: string } {
  const owner = ownerTitleOf(target, t);
  const where = t.remoteChat.whereTip(target.workspaceName, target.host, target.dir);
  return {
    title: target.title === "" ? t.remoteChat.newTitle : target.title,
    tip: owner === null ? where : `${where} · ${owner}`,
  };
}

/** 打开的那条远程会话（主对话区里我的，右栏里别人的） */
export interface RemoteChatTarget {
  host: string;
  dir: string;
  sessionId: string;
  /** true = 刚点了「新开」、还没发第一句：服务器上还没有这条会话，不去读 */
  isNew: boolean;
  /** 侧栏那一行的标题（新开时为空） */
  title: string;
  /** 所属共享工作区的显示名（用户起的） */
  workspaceName: string;
  /** 本机用户的身份键（快照的 me）：署名等于它的不标名字 */
  me: string;
  /** 快照是开发用合成数据：还没读过记录（新开）时也要标「合成数据」 */
  fixture: boolean;
  /**
   * 镜像会话（某人本机会话同步来的只读副本，侧栏行的 origin）：读互联电脑上的副本、输入框停用并说明为什么。
   * 缺席 = 互联电脑上的 Claude Code 会话
   */
  mirror?: RemoteChatMirror;
  /**
   * 互联电脑上**不是我开的**会话（只有开它的人能接着聊）：别人的（带他自己起的名字）/ 未署名的。
   * 开在右栏，只读、跟着实时输出，没有输入框（主进程也拒发话 / 停）。缺席 = 我的，或新开的。镜像会话不用它
   */
  notMine?: RemoteNotMine;
  /** 新开时预填进输入框的文字（「从这条留言开个任务」）；不发，发不发由人定 */
  initialDraft?: string;
  /** 这条会话的 cloud: 引用（标题当胶囊拖出去要它）；新开的、快照里找不到的没有 */
  cloudRef?: string;
  /**
   * 打开时停在哪：一条意见的原文（从留言页签点进来），或一段原文（点了引自这条会话的引用）。token 每次点都换，
   * 同一条再点一次也滚过去
   */
  focus?: RemoteChatFocus;
}

export type RemoteChatFocus =
  | { kind: "note"; noteId: string; token: number }
  | { kind: "passage"; turn?: number; role: "user" | "assistant"; text: string; token: number };

export type RemoteNotMine = { kind: "person"; name: string } | { kind: "unsigned" };

/**
 * 打开 / 新开一条远程会话要带的背景（侧栏的行、留言里的「关于」链接、「从这条留言开个任务」共用）：
 * 工作区名、本机身份键；镜像会话带上它的来历；互联电脑上不是我开的带上 notMine（打开是只读的）。
 * session 为 null = 新开（客户端生成 UUID，第一句话发出去才在互联电脑上建）
 */
export function remoteChatTarget(
  workspace: RemoteWorkspace,
  fixture: boolean,
  session: RemoteSessionSummary | null,
  initialDraft?: string,
): RemoteChatTarget {
  const me = workspace.me;
  const author = session?.author ?? null;
  const origin = session?.origin;
  const mine = session !== null && isMyRemoteSession(workspace, session);
  return {
    host: workspace.host,
    dir: workspace.dir,
    sessionId: session?.id ?? crypto.randomUUID(),
    isNew: session === null,
    title: session?.title ?? "",
    workspaceName: workspace.name,
    me: me ?? "",
    fixture,
    ...(session === null || origin !== undefined || mine
      ? {}
      : { notMine: author === null ? { kind: "unsigned" as const } : { kind: "person" as const, name: author.name } }),
    ...(origin === undefined
      ? {}
      : {
          mirror: {
            linkId: origin.linkId,
            owner: author?.name ?? null,
            mine,
            readable: origin.readable,
            ownerOnline: origin.ownerOnline,
            syncedAt: origin.syncedAt,
          },
        }),
    ...(initialDraft === undefined ? {} : { initialDraft }),
    ...(session === null ? {} : { cloudRef: cloudRefOf(workspace, session) }),
  };
}

/**
 * read_others 的卡 → 远程对话区的打开目标（与侧栏点开那一行同一套口径，见 Sidebar 的 openChat）：
 * 镜像会话带来历（主人、是不是我另一台电脑的、格式认不认得、读的那一刻的同步状态）；互联电脑上不是我开的带 notMine。
 * 卡里的同步状态是读的那一刻的，对话区打开后自己刷新
 */
export function remoteTargetOfCloudCard(card: ReadOthersCard): RemoteChatTarget {
  return {
    host: card.host,
    dir: card.dir,
    sessionId: card.sessionId,
    isNew: false,
    title: card.title,
    workspaceName: card.workspaceName,
    me: card.me,
    fixture: card.fixture === true,
    ...(card.mirror !== undefined || card.mine
      ? {}
      : { notMine: card.author === null ? { kind: "unsigned" as const } : { kind: "person" as const, name: card.author } }),
    ...(card.mirror === undefined
      ? {}
      : {
          mirror: {
            linkId: card.mirror.linkId,
            owner: card.author,
            mine: card.mine,
            readable: card.mirror.readable,
            ownerOnline: card.mirror.ownerOnline,
            syncedAt: card.mirror.syncedAt,
          },
        }),
  };
}

export interface RemoteChatMirror {
  linkId: string;
  /** 主人自己起的名字；名册里查不到是 null */
  owner: string | null;
  /** 我另一台电脑上的（同一身份） */
  mine: boolean;
  /** 本版认得它的记录格式 */
  readable: boolean;
  /** 侧栏最近一次同步时的「主人在线」与同步时刻（对话区读到第一份之前先用它） */
  ownerOnline: boolean;
  syncedAt: number;
}

/** 已经读到的样子 */
export interface RemoteChatData {
  records: RemoteRecord[];
  /** 用户消息 id → 署名（null = 经 Orca / 命令行发的，没有署名） */
  authors: ReadonlyMap<string, RemoteAuthor | null>;
  cursor: string | undefined;
  turn: RemoteTurn | null;
  turnFailure: { turnId: string; code: "auth" | "failed"; detail: string } | null;
  /** 最近一次读失败（读成功就清掉）；有它时记录保留上一次读到的 */
  failure: { failure: RemoteReadFailure; detail: string } | null;
  /** 第一份结果还没到 */
  loading: boolean;
  /** 读结果带 fixture 标记：界面标出这是合成数据 */
  fixture: boolean;
  /** 正在写、还没落进 records 的那条回复（契约的 partial）；没有就是 null */
  partial: { turnId: string; text: string; thinking: string; stopped?: true } | null;
  /** 镜像会话的同步状态（契约 chunk.mirror）；读失败时留着上一次的 */
  mirror: { syncedAt: number; ownerOnline: boolean } | null;
  /**
   * 显示着的是本机缓存（契约 chunk.cached）、互联电脑还没确认：它上一次确认的时刻。互联电脑回了真内容就清成 null；
   * 读失败时留着（「连不上互联电脑，这是多久前看到的内容」）
   */
  cachedAt: number | null;
}

export const EMPTY_REMOTE_CHAT: RemoteChatData = {
  records: [],
  authors: new Map(),
  cursor: undefined,
  turn: null,
  turnFailure: null,
  failure: null,
  loading: true,
  fixture: false,
  partial: null,
  mirror: null,
  cachedAt: null,
};

/**
 * 并进一份读结果：reset = 整份替换；否则接在后面，同一个 id 再出现就原地覆盖（流式中的助手消息补全）。
 * 读失败只记下原因，手里的记录不清空（失败不该让已经看到的东西消失）。
 */
export function mergeRemoteRead(current: RemoteChatData, result: RemoteReadResult): RemoteChatData {
  // 本机缓存那一推只在还什么都没显示时用：已经显示着内容（重试、发话后重看）就不换回去——手上的不会比缓存旧
  if (result.ok && result.cached !== undefined && !current.loading) return current;
  if (!result.ok) {
    // 显示着的只是本机缓存（这次打开互联电脑还没确认过）、互联电脑却说副本不在了：缓存那份不再画，
    // 与没有缓存时打开一条不在了的会话一样。确认过的内容照旧留着；连不上 / 格式看不了照旧留着缓存
    const dropCached = result.failure === "missing" && current.cachedAt !== null;
    return {
      ...current,
      ...(dropCached ? { records: [], authors: new Map<string, RemoteAuthor | null>(), cursor: EMPTY_REMOTE_CHAT.cursor, cachedAt: null } : {}),
      failure: { failure: result.failure, detail: result.detail },
      loading: false,
      fixture: current.fixture || result.fixture === true,
      // 读失败时正在写的那段已经无从续上，不再画；停下时留着的那段（stopped）是已经定了的样子，照旧留着
      // （「已停止」那句与「连不上」那句各说各的事，不矛盾；2026-12-20）
      partial: current.partial?.stopped === true ? current.partial : null,
    };
  }
  let records: RemoteRecord[];
  if (result.reset) records = [...result.records];
  else {
    records = [...current.records];
    const index = new Map(records.map((record, i) => [record.id, i]));
    for (const record of result.records) {
      const at = index.get(record.id);
      if (at === undefined) {
        index.set(record.id, records.length);
        records.push(record);
      } else records[at] = record;
    }
  }
  const authors = new Map(result.reset ? [] : current.authors);
  for (const entry of result.authors) authors.set(entry.recordId, entry.author);
  return {
    records,
    authors,
    cursor: result.cursor,
    turn: result.turn,
    turnFailure: result.turnFailure ?? null,
    failure: null,
    loading: false,
    fixture: result.fixture === true,
    partial: result.partial ?? null,
    mirror: result.mirror ?? current.mirror,
    cachedAt: result.cached?.confirmedAt ?? null,
  };
}

/**
 * 远程会话里没等到结果的工具调用怎么说（unanswered-calls.ts）。对话区判「这一步结果不会来了」只看记录里有没有结果帧、
 * 当前轮在不在跑——而轮在不在跑只有互联电脑这次回过话才知道：
 *
 * - 显示着的不是互联电脑这次确认过的内容（第一份还没到、本机缓存那一推、读失败 / 连不上）→ unseen：
 *   缓存里那几步当时多半还在跑，不能说「被你打断」，也不能说「已中断」。
 * - 镜像副本（mirror）：读结果不带运行态（契约只有 ownerOnline，没有「主人那边这一轮还在跑」），
 *   turn 为 null 分不清是做完了、断了还是还在跑 → unseen；turn 不为 null 时之前那几轮的确收场了 → ended（不说是谁打断的）。
 * - 确认过、我自己的会话（owner = mine）→ by-you，与本地会话一样（在这台电脑上停的一轮照旧是「被你打断」）。
 * - 确认过、别人的 / 未署名的会话 → ended：断了，但不是「你」。
 *
 * 互联电脑后来回了话（cachedAt 清成 null、failure 清掉），重算就换成真状态（RemoteChat 每次渲染都算）。
 */
export function remoteUnansweredCalls(data: RemoteChatData, owner: "mine" | "others" | "mirror"): UnansweredCalls {
  const confirmed = !data.loading && data.failure === null && data.cachedAt === null;
  if (!confirmed) return "unseen";
  if (owner === "mirror") return data.turn === null ? "unseen" : "ended";
  return owner === "mine" ? "by-you" : "ended";
}

type AssistantItem = Extract<TranscriptItem, { role: "assistant" }>;

/**
 * 记录 + 正在写的那段 → 交给对话区的往来流。正在写的那段装成一条 status: "streaming" 的 assistant——
 * 本地会话流式输出就是这个形状（最后一条 streaming），于是走同一套渲染：正文逐步变长、思考走「在想…」、
 * 流式帧不排公式不高亮、贴底跟随。
 *
 * id 带上「它之前有几条记录」：一段写完落成记录后，下一段是新的一条（不复用上一段的条目，测速也从头算）。
 * 防重复：契约说整条进 records 时 partial 同一次推送里就清掉；万一数据源慢了一拍，最后一条记录已经是
 * 这段话（正文以它开头）就不再画，同一段话不出现两遍。
 * 没写完就停了的那段（partial.stopped）：装成一条 aborted 的 assistant——不再是流式帧，停在停下时的样子。
 */
const PARTIAL_PREFIX = "partial:";

/** 还在逐字长、没落成记录的那一条（transcriptWithPartial 造的）：它的模型是借上一条的，不算数 */
export function isPartialRecordId(id: string): boolean {
  return id.startsWith(PARTIAL_PREFIX);
}

export function transcriptWithPartial(
  records: readonly TranscriptItem[],
  partial: RemoteChatData["partial"],
  /** 在跑那一轮的开始时刻（turn.startedAt）；没有就是 null */
  turnStartedAt: number | null = null,
): readonly TranscriptItem[] {
  if (partial === null || (partial.text === "" && partial.thinking === "")) return records;
  const last = records.at(-1);
  if (last !== undefined && last.role === "assistant" && partial.text !== "") {
    const landed = last.content.some((block) => block.type === "text" && block.text.startsWith(partial.text));
    if (landed) return records;
  }
  const model = [...records].reverse().find((item): item is AssistantItem => item.role === "assistant")?.model ?? {
    provider: "anthropic",
    id: "claude-code",
  };
  const content: AssistantItem["content"] = [
    ...(partial.thinking === "" ? [] : [{ type: "thinking" as const, thinking: partial.thinking }]),
    ...(partial.text === "" ? [] : [{ type: "text" as const, text: partial.text }]),
  ];
  const id = `${PARTIAL_PREFIX}${partial.turnId}:${records.length}`;
  // 「回应中 / 工作了 N 秒」从这一轮最早的回答时刻算：借上一条记录（通常是这一轮的提问）的时间，
  // 但不早于回合开始——提问那条还没落进记录时，上一条是很久以前的旧回答，借它会算出离谱的计时
  const timestamp = Math.max(last?.timestamp ?? 0, turnStartedAt ?? 0);
  const item: AssistantItem =
    partial.stopped === true
      ? { id, role: "assistant", content, model, timestamp, status: "aborted", stopReason: "aborted" }
      : { id, role: "assistant", content, model, timestamp, status: "streaming" };
  return [...records, item];
}

/** 输入框此刻的样子 */
export type RemoteComposerState =
  /** 能发 */
  | { kind: "ready" }
  /**
   * 我的会话有一轮在跑：运行态 + 停。只有我能在我的会话里发话，所以在跑的这一轮就是我的（可能是我另一台电脑发的，
   * 同一个身份）；万一是老版本客户端替别人起的，我作为主人也能停
   */
  | { kind: "mine"; turn: RemoteTurn }
  /** 连不上 / 读不出来：停用（记录读不到就无从续） */
  | { kind: "blocked" }
  /**
   * 不是我的会话（镜像 / 别人的 / 未署名的）：停用、说明是谁的，没有停（主进程也拒）。turn = 此刻在跑的那一轮，
   * 只用来把运行态画出来（照样跟着看）
   */
  | { kind: "read-only"; turn: RemoteTurn | null };

export function remoteComposerState(data: RemoteChatData, readOnly: boolean): RemoteComposerState {
  if (readOnly) return { kind: "read-only", turn: data.failure === null ? data.turn : null };
  if (data.failure !== null) return { kind: "blocked" };
  if (data.turn !== null) return { kind: "mine", turn: data.turn };
  return { kind: "ready" };
}

/**
 * 一条用户消息要不要在气泡上方写名字：有署名、且不是我。只写名字——没有设备、主机、IP、邮箱
 * （2026-12-18：别人看到的只有这个人自己起的名字）
 */
export function authorLabelOf(author: RemoteAuthor | null | undefined, me: string): string | null {
  if (author === null || author === undefined || author.id === me) return null;
  return author.name;
}

/**
 * 连不上互联电脑时对话区底部那一句：显示着的是本机缓存（互联电脑还没确认过）就说那是多久前看到的；
 * 什么都没有（没缓存、这次也没读到过）就说这条没在这台电脑上打开过、暂时没有内容（2026-12-20，侧栏的旧名单里点开的）；
 * 读到过一些、后来断了，照旧说连不上哪台
 */
export function offlineText(t: Messages, host: string, data: RemoteChatData): string {
  if (data.cachedAt !== null) return t.remoteChat.cachedOffline(host, relativeTime(data.cachedAt, t));
  return data.records.length === 0 ? t.remoteChat.neverOpenedOffline(host) : t.remoteChat.offline(host);
}
