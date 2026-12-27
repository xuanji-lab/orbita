/**
 * 互联电脑上的会话（我能发的那条）的输入框里拖进来的会话：输入框上方那几行「队友能打开什么」与发送时交给主进程的 refs。
 *
 * 句子与本机共享着的会话里同一套（share-scope.ts），判定换成从那台互联电脑看（shared/cloud-mirror.ts 的
 * linkedReferenceVerdict）：发在这里的东西，能读这条会话的就是那台的队友。同一台上的会话不出行（本来就在那里），
 * 另一台上的出「在另一台互联电脑上」。主进程据 refs 把每一条交到那台上（main/remote/linked-refs.ts），并再判一次开不开。
 */
import { linkedReferenceVerdict } from "../../../../shared/cloud-mirror.ts";
import type { RemoteSendRef, RemoteSnapshot } from "../../../../shared/remote-sessions.ts";
import type { CloudLinkView } from "../../../../shared/remote-setup.ts";
import type { SessionMeta } from "../../../../shared/session.ts";
import { expandTaskTokens, refKeyOf, resolveLinkedTokens, resolveTaskTokens, type LinkedSessionRef } from "../../../../shared/task-ref.ts";
import { cloudRefHost, defaultChoice, shareOfLine, shareOfScope, type ShareChoice, type ShareScope, type ShareScopeLine } from "../chat/share-scope.ts";

export function linkedShareScope(input: {
  draft: string;
  metas: readonly SessionMeta[];
  linked: readonly LinkedSessionRef[];
  /** 这条会话所在的互联电脑（现在的名字） */
  host: string;
  links: readonly CloudLinkView[];
  choices: ReadonlyMap<string, ShareChoice>;
}): ShareScope {
  const links = input.links.map((link) => ({
    localWorkspaceId: link.localWorkspaceId,
    linkId: link.linkId,
    computerId: link.computerId,
    pendingUnlink: link.state === "pending-unlink",
  }));
  const computerId = input.links.find((link) => link.computerName === input.host)?.computerId ?? "";
  const lines: ShareScopeLine[] = [];
  const seen = new Set<string>();
  for (const hit of resolveTaskTokens(input.draft, input.metas)) {
    const key = refKeyOf({ kind: "task", id: hit.task.id });
    if (seen.has(key)) continue;
    seen.add(key);
    const target = input.metas.find((meta) => meta.id === hit.task.id);
    if (target === undefined) continue;
    const verdict = linkedReferenceVerdict({ target, computerId, links, metas: input.metas });
    const fallback = defaultChoice(verdict);
    const choice = fallback === null ? null : (input.choices.get(key) ?? fallback);
    const share = shareOfLine(verdict, choice);
    lines.push({ key, title: target.title, verdict, choice, share, ...(target.keepLocal === true && share !== "open" ? { agentNameOnly: true as const } : {}) });
  }
  for (const hit of resolveLinkedTokens(input.draft, input.linked)) {
    const key = refKeyOf({ kind: "linked", ref: hit.linked.ref });
    if (seen.has(key)) continue;
    seen.add(key);
    if (cloudRefHost(hit.linked.ref) === input.host) continue;
    lines.push({ key, title: hit.linked.title, verdict: "elsewhere", choice: null, share: "elsewhere" });
  }
  return { computerName: input.host, lines };
}

/**
 * 发送时：正文里的胶囊就地展开成标签（share 按上方那几行），refs 列出每一颗指哪条会话、本机的那几条要不要开给队友。
 * 主进程不信这里的 open，按此刻的会话与关联再判一次
 */
export function linkedSendOf(input: {
  draft: string;
  metas: readonly SessionMeta[];
  linked: readonly LinkedSessionRef[];
  scope: ShareScope | null;
}): { text: string; refs: RemoteSendRef[] } {
  const tasks = input.metas.map((meta) => ({ id: meta.id, title: meta.title }));
  const shareOf = shareOfScope(input.scope);
  const refs: RemoteSendRef[] = [];
  const seen = new Set<string>();
  const hits = [
    ...resolveTaskTokens(input.draft, tasks).map((hit) => ({ start: hit.start, ref: { kind: "task", id: hit.task.id } as const })),
    ...resolveLinkedTokens(input.draft, input.linked).map((hit) => ({ start: hit.start, ref: { kind: "linked", ref: hit.linked.ref } as const })),
  ].sort((a, b) => a.start - b.start);
  for (const hit of hits) {
    const key = refKeyOf(hit.ref);
    if (seen.has(key)) continue;
    seen.add(key);
    if (hit.ref.kind === "task") refs.push(shareOf(hit.ref) === "open" ? { ...hit.ref, open: true } : hit.ref);
    else refs.push(hit.ref);
  }
  return { text: expandTaskTokens(input.draft, tasks, input.linked, shareOf), refs };
}

/** 那台的助手认识会话引用（快照里这个工作区带 sessionRefs）；还没同步过、老助手都是 false */
export function refsAcceptedOn(snapshot: RemoteSnapshot | "loading" | null, host: string, dir: string): boolean {
  if (snapshot === null || snapshot === "loading") return false;
  return snapshot.workspaces.some((workspace) => workspace.host === host && workspace.dir === dir && workspace.sessionRefs === true);
}
