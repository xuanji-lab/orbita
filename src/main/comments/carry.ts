/**
 * 评论跟着会话走：谁看得到会话，谁看得到它的评论。
 * - 收回本机（留在本地、停止共享）：先把互联电脑上这几条会话的评论抄进本机（别人写的记下名字），副本删的时候评论一起删；
 * - 共享出去（共享工作区、共享这条）：本机我开的那几串传上去，传上去了本机这份删掉；没传上去的留着，界面照旧标「只有你看得到」。
 */
import type { LocalComment } from "../../shared/local-comments.ts";
import type { RemoteNote } from "../../shared/remote-notes.ts";
import { copyLinksOf, type CopyLink } from "../../shared/cloud-mirror.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { SessionMeta } from "../../shared/session.ts";
import type { RemoteLinkConfig } from "../remote/config.ts";
import { parseParkedNotes, workspaceNotes } from "../remote/notes.ts";
import type { LocalCommentStore } from "./local-store.ts";

export interface CarryRemote {
  /** 这个本地工作区共享到的那条关联上、快照里此刻的评论；没共享或快照里没有那个工作区：null */
  commentsOf: (localWorkspaceId: string, sessionIds: ReadonlySet<string> | null) => Promise<{ me: string; notes: RemoteNote[] } | null>;
  /** false = 没传上去 */
  upload: (localWorkspaceId: string, entries: readonly LocalComment[]) => Promise<boolean>;
  /** 真实一支什么都不做：助手删副本时一起删 */
  dropped: (localWorkspaceId: string, sessionIds: ReadonlySet<string> | null) => void;
  /** 此刻的全部共享关联（含正在停止共享的） */
  links: () => Promise<CopyLink[]>;
}

export interface CommentCarryDeps {
  store: LocalCommentStore;
  remote: CarryRemote;
  sessions: () => Promise<SessionMeta[]>;
  meta: (id: string) => Promise<SessionMeta | null>;
}

export function localCopyOf(note: RemoteNote, me: string): LocalComment | null {
  if (note.about === null || note.anchor === undefined) return null;
  return {
    id: note.id,
    sessionId: note.about,
    by: note.from.id === me ? null : { name: note.from.name },
    text: note.text,
    at: note.at,
    anchor: note.anchor,
    ...(note.thread === undefined ? {} : { thread: note.thread }),
    ...(note.re === undefined ? {} : { re: note.re }),
    state: note.state,
    doneAt: note.doneAt,
  };
}

/**
 * 删副本之前助手回的那几条副本上的全部评论（comment-collect）存进本机。名字按快照里那个共享工作区查（名册，再加上快照里
 * 评论署过的名，被移除的人也认得）；钟差不计。有一条抄不成本机的样子就抛。回重新读盘确认在本机的 id：只有它们能交给助手删
 */
export async function keepTakenBack(
  store: Pick<LocalCommentStore, "keep">,
  raw: readonly unknown[],
  link: Pick<RemoteLinkConfig, "cloudWorkspaceId" | "ownerId">,
  snapshot: RemoteSnapshot | null,
): Promise<Set<string>> {
  const workspace = snapshot?.workspaces.find((candidate) => candidate.id === link.cloudWorkspaceId);
  const names = new Map<string, string>();
  for (const note of workspace?.notes.items ?? []) if (note.from.name !== null) names.set(note.from.id, note.from.name);
  for (const person of workspace?.notes.people ?? []) names.set(person.id, person.name);
  const parsed = parseParkedNotes(raw);
  const host = { ...parsed, items: parsed.items.map((note) => ({ ...note, ws: link.cloudWorkspaceId })) };
  const copies = workspaceNotes(host, link.cloudWorkspaceId, [...names].map(([id, name]) => ({ id, name })), 0).items.flatMap((note) => {
    const copy = localCopyOf(note, link.ownerId);
    return copy === null ? [] : [copy];
  });
  if (copies.length !== raw.length) throw new Error(`${String(raw.length - copies.length)} of ${String(raw.length)} comments could not be copied to this computer`);
  return store.keep(copies);
}

export class CommentCarry {
  private readonly deps: CommentCarryDeps;

  constructor(deps: CommentCarryDeps) {
    this.deps = deps;
  }

  /** sessionIds 为 null = 整个工作区停止共享 */
  async takeBack(localWorkspaceId: string, sessionIds: readonly string[] | null): Promise<number> {
    const wanted = sessionIds === null ? null : new Set(sessionIds);
    const found = await this.deps.remote.commentsOf(localWorkspaceId, wanted);
    if (found === null) return 0;
    // 经引用开给队友的副本不是它自己的：它的评论由 kept-store.ts 留着，抄进来会在原会话旁边出两份
    const metas = new Map((await this.deps.sessions()).map((meta) => [meta.id, meta]));
    const links = await this.deps.remote.links();
    const own = found.notes.filter((note) => {
      const meta = note.about === null ? undefined : metas.get(note.about);
      return meta !== undefined && note.link !== undefined && copyLinksOf(meta, links).some((link) => link.linkId === note.link);
    });
    const copies = own.flatMap((note) => {
      const copy = localCopyOf(note, found.me);
      return copy === null ? [] : [copy];
    });
    await this.deps.store.keep(copies);
    this.deps.remote.dropped(localWorkspaceId, wanted);
    return copies.length;
  }

  /** sessionIds 为 null = 这个工作区里此刻共享着的会话 */
  async share(localWorkspaceId: string, sessionIds: readonly string[] | null): Promise<number> {
    const links = await this.deps.remote.links();
    const linkId = links.find((link) => link.localWorkspaceId === localWorkspaceId && !link.pendingUnlink)?.linkId;
    if (linkId === undefined) return 0;
    const metas = await this.deps.sessions();
    const pending = await this.deps.store.sessionsWithComments();
    const shared = new Set(
      metas
        .filter(
          (meta) =>
            (sessionIds === null || sessionIds.includes(meta.id)) && pending.has(meta.id) && copyLinksOf(meta, links).some((link) => link.linkId === linkId),
        )
        .map((meta) => meta.id),
    );
    if (shared.size === 0) return 0;
    const entries = await this.deps.store.uploadable(shared);
    if (entries.length === 0) return 0;
    if (!(await this.deps.remote.upload(localWorkspaceId, entries))) return 0;
    await this.deps.store.remove(new Set(entries.map((entry) => entry.id)));
    return entries.length;
  }

  /** 副本此刻在哪（copyLinksOf）：只有一处时本机的传上去，几处或没有都留在本机（同界面新开的串） */
  private async shareWherever(meta: SessionMeta): Promise<void> {
    const places = copyLinksOf(meta, await this.deps.remote.links());
    if (places.length === 1 && places[0] !== undefined) await this.share(places[0].localWorkspaceId, [meta.id]);
  }

  /**
   * 改动之前：副本此刻所在（copyLinksOf）、改完就不在的每一处，抄回本机。改完还在的那处不抄：抄了本机与互联电脑上
   * 就各有一份同一串
   */
  private async takeBackLeaving(meta: SessionMeta, after: SessionMeta): Promise<void> {
    const links = await this.deps.remote.links();
    const staying = new Set(copyLinksOf(after, links).map((link) => link.linkId));
    for (const link of copyLinksOf(meta, links)) {
      if (!staying.has(link.linkId)) await this.takeBack(link.localWorkspaceId, [meta.id]);
    }
  }

  /** 改「留在本地」之前 / 之后各调一次：之前把副本所在的每一处抄回本机，之后把本机的传上去 */
  async keepLocalChanging(sessionId: string, keepLocal: boolean, phase: "before" | "after"): Promise<void> {
    const meta = await this.deps.meta(sessionId);
    if (meta === null) return;
    if (keepLocal && phase === "before") await this.takeBackLeaving(meta, { ...meta, keepLocal: true });
    if (!keepLocal && phase === "after") await this.shareWherever(meta);
  }

  /**
   * 聊天放进 / 拿出共享工作区之前 / 之后各调一次：之前把改完不再有副本的那几处抄回本机（拿出 = 记成留在本地，
   * 换到别处 = 放进那里的这一次关联，同 SessionStore.setChatShare），放进之后传上去
   */
  async chatShareChanging(sessionId: string, workspaceId: string | null, phase: "before" | "after"): Promise<void> {
    const meta = await this.deps.meta(sessionId);
    if (meta === null || meta.kind !== "chat") return;
    if (phase === "before") {
      const linkId = workspaceId === null ? undefined : (await this.deps.remote.links()).find((link) => link.localWorkspaceId === workspaceId && !link.pendingUnlink)?.linkId;
      const after: SessionMeta =
        workspaceId === null
          ? { ...meta, sharedTo: undefined, keepLocal: true }
          : { ...meta, sharedTo: linkId === undefined ? undefined : { workspaceId, linkId }, keepLocal: undefined };
      await this.takeBackLeaving(meta, after);
    }
    if (phase === "after" && workspaceId !== null) await this.shareWherever(meta);
  }
}
