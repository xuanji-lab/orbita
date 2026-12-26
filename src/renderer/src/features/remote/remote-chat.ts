import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type {
  RemoteAuthor,
  RemoteReadFailure,
  RemoteReadResult,
  RemoteRecord,
  RemoteSessionSummary,
  RemoteSnapshot,
  RemoteTurn,
  RemoteWorkspace,
} from "@shared/remote-sessions";
import type { ReadOthersCard } from "@shared/agent-ipc";
import type { RemoteAgentInfo } from "../../../../shared/remote-agent.ts";
import { cloudRefOf, currentHostName, isMyRemoteSession } from "../../../../shared/remote-sessions.ts";
import type { Messages } from "../../messages-en.ts";
import { relativeTime } from "../../shell/relative-time.ts";
import type { UnansweredCalls } from "../chat/unanswered-calls.ts";
import type { IconName } from "../../shell/Icon";

/** 只有我自己的会话能发话，也只有它出模型与思考档 */
export function remoteChoosable(target: Pick<RemoteChatTarget, "mirror" | "notMine">): boolean {
  return target.mirror === undefined && target.notMine === undefined;
}

/** unsigned 包括副本的主人在名册里查不到 */
export type OthersSession = { kind: "person"; name: string } | { kind: "unsigned" };

export function othersSessionOf(target: Pick<RemoteChatTarget, "mirror" | "notMine">): OthersSession | null {
  if (target.mirror !== undefined) {
    if (target.mirror.mine) return null;
    return target.mirror.owner === null ? { kind: "unsigned" } : { kind: "person", name: target.mirror.owner };
  }
  return target.notMine ?? null;
}

/** 我自己的会话没有（null） */
export function ownerTitleOf(target: Pick<RemoteChatTarget, "mirror" | "notMine">, t: Messages): string | null {
  const others = othersSessionOf(target);
  if (others === null) return null;
  return others.kind === "person" ? t.remoteChat.ownerTitle(others.name) : t.remoteChat.ownerTitleUnsigned;
}

export function remoteOpenPlace(target: Pick<RemoteChatTarget, "mirror" | "notMine">): "main" | "panel" {
  return othersSessionOf(target) === null ? "main" : "panel";
}

/** 带前缀，不与本机会话 id 撞 */
export function remoteReadingKey(target: Pick<RemoteChatTarget, "host" | "dir" | "sessionId" | "mirror">): string {
  return `remote:${target.host}:${target.dir}:${target.mirror?.linkId ?? ""}:${target.sessionId}`;
}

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

export interface RemoteChatTarget {
  host: string;
  dir: string;
  sessionId: string;
  /** true = 还没发第一句：服务器上还没有这条会话，不去读 */
  isNew: boolean;
  title: string;
  workspaceName: string;
  /** 署名等于它的不标名字 */
  me: string;
  /** 还没读过记录（新开）时也要标「合成数据」 */
  fixture: boolean;
  /** 缺席 = 互联电脑上的 Claude Code 会话 */
  mirror?: RemoteChatMirror;
  /** 缺席 = 我的，或新开的。镜像会话不用它 */
  notMine?: RemoteNotMine;
  /** 不自动发，发不发由人定 */
  initialDraft?: string;
  /** 新开的、快照里找不到的没有 */
  cloudRef?: string;
  /** token 每次点都换，同一条再点一次也滚过去 */
  focus?: RemoteChatFocus;
  /** 用 Orbita 与开它的人自己的服务跑的；缺席 = Claude Code（或新开的） */
  agent?: RemoteAgentInfo;
}

export type RemoteChatFocus =
  | { kind: "note"; noteId: string; token: number }
  | { kind: "passage"; turn?: number; role: "user" | "assistant"; text: string; token: number };

export type RemoteNotMine = { kind: "person"; name: string } | { kind: "unsigned" };

/** session 为 null = 新开（客户端生成 UUID，第一句话发出去才在互联电脑上建） */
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
            ...(origin.chat === true ? { chat: true as const } : {}),
          },
        }),
    ...(initialDraft === undefined ? {} : { initialDraft }),
    ...(session === null ? {} : { cloudRef: cloudRefOf(workspace, session) }),
    ...(session?.agent === undefined ? {} : { agent: session.agent }),
  };
}

/** 与侧栏点开那一行同一套口径（Sidebar 的 openChat）。卡里的同步状态是读的那一刻的，对话区打开后自己刷新 */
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
  /** 名册里查不到是 null */
  owner: string | null;
  /** 同一身份 */
  mine: boolean;
  readable: boolean;
  /** 对话区读到第一份之前先用侧栏最近一次同步的值 */
  ownerOnline: boolean;
  syncedAt: number;
  /** 主人那边是一条聊天 */
  chat?: true;
}

/** 聊天与智能体任务靠图标分：聊天画这一枚，任务不另画 */
export const CHAT_ICON = "message-circle" satisfies IconName;

export function remoteKindIcon(target: Pick<RemoteChatTarget, "mirror">): IconName | undefined {
  return target.mirror?.chat === true ? CHAT_ICON : undefined;
}

export interface RemoteChatData {
  records: RemoteRecord[];
  /** null = 经 Orca / 命令行发的，没有署名 */
  authors: ReadonlyMap<string, RemoteAuthor | null>;
  cursor: string | undefined;
  turn: RemoteTurn | null;
  turnFailure: { turnId: string; code: "auth" | "failed" | "runner"; detail: string } | null;
  /** 读成功就清掉；有它时记录保留上一次读到的 */
  failure: { failure: RemoteReadFailure; detail: string } | null;
  loading: boolean;
  fixture: boolean;
  partial: { turnId: string; text: string; thinking: string; stopped?: true } | null;
  /** 读失败时留着上一次的 */
  mirror: { syncedAt: number; ownerOnline: boolean } | null;
  /** 显示着的是本机缓存、互联电脑还没确认时，它上一次确认的时刻；读失败时留着 */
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

/** 读失败只记下原因，手里的记录不清空：失败不该让已经看到的东西消失 */
export function mergeRemoteRead(current: RemoteChatData, result: RemoteReadResult): RemoteChatData {
  // 已经显示着内容就不换回缓存：手上的不会比缓存旧
  if (result.ok && result.cached !== undefined && !current.loading) return current;
  if (!result.ok) {
    // 只显示着缓存、互联电脑却说副本不在了：缓存那份不再画，与没有缓存时打开一条不在了的会话一样
    const dropCached = result.failure === "missing" && current.cachedAt !== null;
    return {
      ...current,
      ...(dropCached ? { records: [], authors: new Map<string, RemoteAuthor | null>(), cursor: EMPTY_REMOTE_CHAT.cursor, cachedAt: null } : {}),
      failure: { failure: result.failure, detail: result.detail },
      loading: false,
      fixture: current.fixture || result.fixture === true,
      // 读失败时正在写的那段已经无从续上；停下时留着的那段已经定了，照旧留着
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
 * 轮在不在跑只有互联电脑这次回过话才知道：没确认过的内容里那几步当时多半还在跑，不能说「被你打断」或「已中断」。
 * 镜像副本的读结果不带运行态，turn 为 null 分不清是做完了、断了还是还在跑。
 */
export function remoteUnansweredCalls(data: RemoteChatData, owner: "mine" | "others" | "mirror"): UnansweredCalls {
  const confirmed = !data.loading && data.failure === null && data.cachedAt === null;
  if (!confirmed) return "unseen";
  if (owner === "mirror") return data.turn === null ? "unseen" : "ended";
  return owner === "mine" ? "by-you" : "ended";
}

type AssistantItem = Extract<TranscriptItem, { role: "assistant" }>;

/**
 * 正在写的那段装成最后一条 status: "streaming" 的 assistant，与本地流式输出同一个形状，走同一套渲染。
 * id 带上「它之前有几条记录」：一段写完落成记录后，下一段是新的一条（测速也从头算）。
 * 数据源慢了一拍、最后一条记录已经是这段话（正文以它开头）时不再画，同一段话不出现两遍。
 */
const PARTIAL_PREFIX = "partial:";

/** 它的模型是借上一条的，不算数 */
export function isPartialRecordId(id: string): boolean {
  return id.startsWith(PARTIAL_PREFIX);
}

export function transcriptWithPartial(
  records: readonly TranscriptItem[],
  partial: RemoteChatData["partial"],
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
  // 不早于回合开始：提问那条还没落进记录时，上一条是很久以前的旧回答，借它会算出离谱的计时
  const timestamp = Math.max(last?.timestamp ?? 0, turnStartedAt ?? 0);
  const item: AssistantItem =
    partial.stopped === true
      ? { id, role: "assistant", content, model, timestamp, status: "aborted", stopReason: "aborted" }
      : { id, role: "assistant", content, model, timestamp, status: "streaming" };
  return [...records, item];
}

export type RemoteComposerState =
  | { kind: "ready" }
  /** 只有我能在我的会话里发话，所以在跑的这一轮就是我的；万一是老版本客户端替别人起的，我作为主人也能停 */
  | { kind: "mine"; turn: RemoteTurn }
  | { kind: "blocked" }
  /** turn 只用来把运行态画出来 */
  | { kind: "read-only"; turn: RemoteTurn | null };

export function remoteComposerState(data: RemoteChatData, readOnly: boolean): RemoteComposerState {
  if (readOnly) return { kind: "read-only", turn: data.failure === null ? data.turn : null };
  if (data.failure !== null) return { kind: "blocked" };
  if (data.turn !== null) return { kind: "mine", turn: data.turn };
  return { kind: "ready" };
}

/** 只写名字，没有设备、主机、IP、邮箱 */
export function authorLabelOf(author: RemoteAuthor | null | undefined, me: string): string | null {
  if (author === null || author === undefined || author.id === me) return null;
  return author.name;
}

export function offlineText(t: Messages, host: string, data: RemoteChatData): string {
  if (data.cachedAt !== null) return t.remoteChat.cachedOffline(host, relativeTime(data.cachedAt, t));
  return data.records.length === 0 ? t.remoteChat.neverOpenedOffline(host) : t.remoteChat.offline(host);
}

/**
 * 这台电脑的名字快照里哪儿都没有了（不是现在的名字，也不是改名前的）：连不上说的不对，该说它改了名或被移除了。
 * 快照还没到时不下这个结论
 */
export function hostGone(snapshot: RemoteSnapshot | "loading" | null, host: string): boolean {
  if (snapshot === null || snapshot === "loading") return false;
  return !snapshot.workspaces.some((workspace) => workspace.host === host) && currentHostName(snapshot.renamed, host) === host;
}
