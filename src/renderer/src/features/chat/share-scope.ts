/**
 * 在共享着的会话里写引用时，输入框上方那几行「同伴能不能打开」：哪条引用会随这条消息开给同伴、哪条只给名字。
 *
 * 判定与上传侧同一套（shared/cloud-mirror.ts 的 referenceVerdict / referredByLink）：这里说「会开」，发出去主进程就真的
 * 上传那条会话的只读副本；说「只给名字」，那条会话就不动。正在写的会话自己不共享（不在共享着的工作区里、留在本地、
 * 子会话、关联正在停止共享）时整个不出现，发出去的标签也不带 share。
 * 引用卡出自我本机的另一条会话（quote.task）也是对那条会话的引用，与拖进来的胶囊同一行（按会话去重）；
 * 出自同伴的会话、或我在互联电脑上的会话的引用卡不出行：那里没有要上传的东西。
 */
import { isMirroredSession, referenceVerdict, type ReferenceVerdict } from "../../../../shared/cloud-mirror.ts";
import type { TextQuote } from "../../../../shared/quote.ts";
import type { CloudLinkView } from "../../../../shared/remote-setup.ts";
import type { SessionMeta } from "../../../../shared/session.ts";
import type { Messages } from "../../messages-en.ts";
import { resolveLinkedTokens, resolveTaskTokens, type LinkedSessionRef, type RefShare, type RefShareOf } from "../../../../shared/task-ref.ts";

/** 可选的那两种引用（会开 / 留在本地）上，用户选的是开还是只给名字 */
export type ShareChoice = "open" | "name";

export interface ShareScopeLine {
  /** task:<本机会话 id>（胶囊或引用卡）或 linked:<cloud: 引用> */
  key: string;
  title: string;
  verdict: ReferenceVerdict;
  /** null = 没有可选的（已经能打开、在另一台、子会话） */
  choice: ShareChoice | null;
  /** 发出去写进标签的 */
  share: RefShare;
  /** 互联会话的输入框里留在本地、不开的那条：那边的智能体也只拿到名字（不写副本） */
  agentNameOnly?: true;
}

export interface ShareScope {
  computerName: string;
  lines: ShareScopeLine[];
}

/** 正在写的这条会话上传到哪条关联；不上传是 null */
export function writingLink(input: {
  writing: SessionMeta | null;
  /** 新会话（还没有 meta）要落进的本地工作区 */
  workspaceId: string | null;
  /** 新会话的「这条先不共享」 */
  keepLocalNext: boolean;
  links: readonly CloudLinkView[];
}): CloudLinkView | null {
  const live = input.links.filter((link) => link.state !== "pending-unlink");
  if (input.writing !== null) {
    const writing = input.writing;
    return live.find((link) => isMirroredSession(writing, link.localWorkspaceId, link.linkId)) ?? null;
  }
  if (input.keepLocalNext || input.workspaceId === null) return null;
  return live.find((link) => link.localWorkspaceId === input.workspaceId) ?? null;
}

/** cloud:<host>/<工作区>/… 里的 host */
export function cloudRefHost(ref: string): string | null {
  const match = /^cloud:([^/]+)\//.exec(ref);
  return match === null ? null : (match[1] ?? null);
}

export function defaultChoice(verdict: ReferenceVerdict): ShareChoice | null {
  if (verdict === "opens") return "open";
  if (verdict === "kept-local") return "name";
  return null;
}

export function shareOfLine(verdict: ReferenceVerdict, choice: ShareChoice | null): RefShare {
  if (verdict === "elsewhere") return "elsewhere";
  if (verdict === "already") return "open";
  if (verdict === "unavailable") return "name";
  return choice ?? "name";
}

export function shareScope(input: {
  draft: string;
  metas: readonly SessionMeta[];
  linked: readonly LinkedSessionRef[];
  /** 输入框里待发的引用：出自我本机另一条会话的（quote.task 是本机会话 id）算对那条会话的引用 */
  quotes?: readonly TextQuote[];
  writing: SessionMeta | null;
  workspaceId: string | null;
  keepLocalNext: boolean;
  links: readonly CloudLinkView[];
  choices: ReadonlyMap<string, ShareChoice>;
}): ShareScope | null {
  const link = writingLink(input);
  if (link === null) return null;
  const links = input.links.map((entry) => ({
    localWorkspaceId: entry.localWorkspaceId,
    linkId: entry.linkId,
    computerId: entry.computerId,
    pendingUnlink: entry.state === "pending-unlink",
  }));
  const lines: ShareScopeLine[] = [];
  const seen = new Set<string>();
  const localIds = [
    ...(input.quotes ?? []).flatMap((quote) => (quote.task === undefined ? [] : [quote.task.id])),
    ...resolveTaskTokens(input.draft, input.metas).map((hit) => hit.task.id),
  ];
  for (const id of localIds) {
    const key = `task:${id}`;
    if (seen.has(key) || id === input.writing?.id) continue;
    seen.add(key);
    const target = input.metas.find((meta) => meta.id === id);
    if (target === undefined) continue;
    const verdict = referenceVerdict({ target, computerId: link.computerId, links, metas: input.metas });
    const fallback = defaultChoice(verdict);
    const choice = fallback === null ? null : (input.choices.get(key) ?? fallback);
    lines.push({ key, title: target.title, verdict, choice, share: shareOfLine(verdict, choice) });
  }
  for (const hit of resolveLinkedTokens(input.draft, input.linked)) {
    const key = `linked:${hit.linked.ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 同一台上的本来就在那里，谁能看由那台的工作区成员说了算，这里不多说
    if (cloudRefHost(hit.linked.ref) === link.computerName) continue;
    lines.push({ key, title: hit.linked.title, verdict: "elsewhere", choice: null, share: "elsewhere" });
  }
  return { computerName: link.computerName, lines };
}

/** 发送时写进每个标签的 share；不在共享着的会话里（scope 为 null）什么都不写 */
export function shareOfScope(scope: ShareScope | null): RefShareOf {
  if (scope === null) return () => undefined;
  const byKey = new Map(scope.lines.map((line) => [line.key, line.share]));
  return (target) => byKey.get(target.kind === "task" ? `task:${target.id}` : `linked:${target.ref}`);
}

/**
 * 发送请求里带给主进程的 openRefs：留着「开给队友」的本机会话。share 为 open 的只有 task: 行
 * （会开的、已经开着的、特意打开的留在本地的）。主进程只认这份清单、并再判一次；消息正文里的 share 不算数
 */
export function openedOnSend(scope: ShareScope | null): string[] {
  if (scope === null) return [];
  return scope.lines.filter((line) => line.share === "open").map((line) => line.key.slice("task:".length));
}

/** 输入框上方那一行的话 */
export function shareLineSentence(line: ShareScopeLine, t: Messages): string {
  const title = line.title === "" ? t.common.newTask : line.title;
  if (line.agentNameOnly === true) return t.shareScope.keptLocalAgent(title);
  switch (line.verdict) {
    case "opens":
      return line.choice === "name" ? t.shareScope.nameOnly(title) : t.shareScope.opens(title);
    case "kept-local":
      return line.choice === "open" ? t.shareScope.keptLocalOpens(title) : t.shareScope.keptLocal(title);
    case "already":
      return t.shareScope.already(title);
    case "elsewhere":
      return t.shareScope.elsewhere(title);
    case "unavailable":
      return t.shareScope.unavailable(title);
  }
}
