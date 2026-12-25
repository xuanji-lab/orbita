/**
 * 一条会话的评论从哪来、写到哪去（TranscriptComments 的 CommentSource）：
 * - 互联电脑上的会话与别人的副本：跟着侧栏快照走，写经助手；
 * - 我本机的会话：没共享（或留在本地）时评论只在本机；共享着时写在互联电脑上它的副本旁边，队友写在副本上的我也在这里看到。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { commentBlockOf, commentThreads, threadMayMark, type CommentThread, type RemoteNote, type RemoteNoteState } from "@shared/remote-notes";
import type { RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import type { LocalComment, LocalCommentFailure } from "@shared/local-comments";
import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import { isMirroredSession } from "../../../../shared/cloud-mirror.ts";
import { cloudRefOf, isMyRemoteSession } from "../../../../shared/remote-sessions.ts";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { commentBlockText, quoteSessionOf } from "./comments.ts";
import type { CommentPost, CommentSource, SourcedThread } from "./TranscriptComments.tsx";

export interface CommentsBinding {
  workspace: RemoteWorkspace;
  session: RemoteSessionSummary;
  /** token 每次点都换 */
  focus: { noteId: string; token: number } | null;
}

/** 本机评论里「我」的 id：不是哪台互联电脑上的身份 */
export const LOCAL_ME = "local:me";

/** 收回本机时抄下来的别人那条，按条区分，名字是抄的那一刻的 */
export function localNoteOf(comment: LocalComment): RemoteNote {
  const me = { id: LOCAL_ME, name: null };
  return {
    id: comment.id,
    from: comment.by === null ? me : { id: `copy:${comment.id}`, name: comment.by.name },
    to: me,
    text: comment.text,
    at: comment.at,
    about: comment.sessionId,
    state: comment.state,
    doneBy: comment.state === "done" ? me : null,
    doneAt: comment.doneAt,
    seen: true,
    anchor: comment.anchor,
    ...(comment.thread === undefined ? {} : { thread: comment.thread }),
    ...(comment.re === undefined ? {} : { re: comment.re }),
  };
}

function sourced(threads: readonly CommentThread[], origin: "local" | "cloud", me: string): SourcedThread[] {
  return threads.map((thread) => ({ ...thread, origin, me, canMark: origin === "local" || threadMayMark(thread, me) }));
}

function cloudActions(workspace: RemoteWorkspace, about: string, link: string | undefined, t: Messages) {
  const host = workspace.host;
  return {
    post: async (input: CommentPost, text: string): Promise<string | null> => {
      const result = await api.remote
        .postComment({
          host,
          workspaceId: workspace.id,
          about,
          text,
          ...(link === undefined ? {} : { link }),
          ...(input.kind === "new" ? { anchor: input.anchor } : { thread: input.thread.id, ...(input.re === undefined ? {} : { re: input.re }) }),
        })
        .catch(() => ({ ok: false as const, failure: "offline" as const, detail: "" }));
      return result.ok ? null : t.comments.postFailed[result.failure](host);
    },
    mark: async (thread: SourcedThread, state: RemoteNoteState): Promise<string | null> => {
      const result = await api.remote.markThread({ host, workspaceId: workspace.id, thread: thread.id, state });
      return result.ok ? null : t.comments.markFailed[result.failure](host);
    },
    retract: async (_thread: SourcedThread, note: RemoteNote): Promise<string | null> => {
      const result = await api.remote.updateNote({ host, workspaceId: workspace.id, noteId: note.id, action: "retract" });
      return result.ok ? null : t.notes.updateFailed[result.failure](host);
    },
    markSeen: (_thread: SourcedThread, noteIds: readonly string[]): void => {
      void api.remote.markNotesSeen({ host, workspaceId: workspace.id, noteIds: [...noteIds] }).catch(() => undefined);
    },
  };
}

function localFailure(failure: LocalCommentFailure, t: Messages): string {
  return t.comments.localFailed[failure];
}

const localActions = (sessionId: string, t: Messages) => ({
  post: async (input: CommentPost, text: string): Promise<string | null> => {
    const result = await api.localComments.post({
      sessionId,
      text,
      ...(input.kind === "new" ? { anchor: input.anchor } : { thread: input.thread.id, ...(input.re === undefined ? {} : { re: input.re }) }),
    });
    return result.ok ? null : localFailure(result.failure, t);
  },
  mark: async (thread: SourcedThread, state: RemoteNoteState): Promise<string | null> => {
    const result = await api.localComments.mark({ sessionId, thread: thread.id, state });
    return result.ok ? null : localFailure(result.failure, t);
  },
  retract: async (_thread: SourcedThread, note: RemoteNote): Promise<string | null> => {
    const result = await api.localComments.retract({ sessionId, id: note.id });
    return result.ok ? null : localFailure(result.failure, t);
  },
});

/** 互联电脑上的会话，或别人本机会话的副本 */
export function useCloudCommentSource(binding: CommentsBinding | null): CommentSource | null {
  const t = useT();
  return useMemo(() => {
    if (binding === null) return null;
    const { workspace, session } = binding;
    const me = workspace.me ?? "";
    const link = session.origin?.linkId;
    const block = commentBlockOf(workspace, session);
    return {
      key: cloudRefOf(workspace, session),
      ready: true,
      threads: sourced(commentThreads(workspace.notes.items, session.id, link), "cloud", me),
      blocked: block === null ? null : commentBlockText(block, workspace.host, t),
      visibility: { kind: "shared", host: workspace.host },
      mine: me !== "" && session.author?.id === me && link === undefined,
      origin: { ...quoteSessionOf(workspace, session), mine: isMyRemoteSession(workspace, session) && session.origin === undefined },
      pendingUpload: null,
      ...cloudActions(workspace, session.id, link, t),
    };
  }, [binding, t]);
}

/** 本机这条会话此刻在哪个共享工作区里有副本；没有 = 只有我看得到 */
export function mirrorTargetOf(
  meta: SessionMeta | undefined,
  links: readonly CloudLinkView[],
  snapshot: RemoteSnapshot | null | "loading",
): { link: CloudLinkView; workspace: RemoteWorkspace } | null {
  if (meta === undefined || snapshot === null || snapshot === "loading") return null;
  const link = links.find((candidate) => candidate.state !== "pending-unlink" && isMirroredSession(meta, candidate.localWorkspaceId, candidate.linkId));
  if (link === undefined) return null;
  const workspace = snapshot.workspaces.find((candidate) => candidate.host === link.computerName && candidate.id === link.cloudWorkspaceId);
  return workspace === undefined || workspace.me === null ? null : { link, workspace };
}

/** null = 还没读回来 */
export function useLocalComments(sessionId: string | null): LocalComment[] | null {
  const [items, setItems] = useState<{ sessionId: string; items: LocalComment[] } | null>(null);
  const reload = useCallback(() => {
    if (sessionId === null) return;
    void api.localComments
      .list(sessionId)
      .then((list) => setItems({ sessionId, items: list }))
      .catch(() => setItems({ sessionId, items: [] }));
  }, [sessionId]);
  useEffect(() => {
    reload();
    if (sessionId === null) return undefined;
    return api.localComments.onChanged((changed) => {
      if (changed === sessionId) reload();
    });
  }, [sessionId, reload]);
  return items !== null && items.sessionId === sessionId ? items.items : null;
}

/** 我本机的一条会话 */
export function useLocalCommentSource(args: {
  meta: SessionMeta | undefined;
  links: readonly CloudLinkView[];
  snapshot: RemoteSnapshot | null | "loading";
}): CommentSource | null {
  const t = useT();
  const { meta, links, snapshot } = args;
  const sessionId = meta?.id ?? null;
  const local = useLocalComments(sessionId);
  const target = useMemo(() => mirrorTargetOf(meta, links, snapshot), [meta, links, snapshot]);
  return useMemo(() => {
    if (meta === undefined || sessionId === null) return null;
    const ready = local !== null && snapshot !== "loading";
    const localThreads = sourced(
      commentThreads((local ?? []).map(localNoteOf), sessionId, undefined),
      "local",
      LOCAL_ME,
    );
    const mine = localActions(sessionId, t);
    if (target === null) {
      return {
        key: `local:${sessionId}`,
        ready,
        threads: localThreads,
        blocked: null,
        visibility: { kind: "private" },
        mine: true,
        origin: null,
        pendingUpload: null,
        post: mine.post,
        mark: mine.mark,
        retract: mine.retract,
        markSeen: () => undefined,
      };
    }
    const { link, workspace } = target;
    const cloud = cloudActions(workspace, sessionId, link.linkId, t);
    const cloudThreads = sourced(commentThreads(workspace.notes.items, sessionId, link.linkId), "cloud", workspace.me ?? "");
    const pending = localThreads
      .filter((thread) => (thread.root ?? thread.entries[0])?.from.id === LOCAL_ME)
      .reduce((sum, thread) => sum + thread.entries.filter((note) => note.from.id === LOCAL_ME).length, 0);
    return {
      key: `local:${sessionId}`,
      ready,
      threads: [...localThreads, ...cloudThreads].sort((a, b) => (a.entries[0]?.at ?? 0) - (b.entries[0]?.at ?? 0)),
      blocked: null,
      visibility: { kind: "shared", host: workspace.host },
      mine: true,
      origin: null,
      pendingUpload:
        pending === 0
          ? null
          : { count: pending, upload: () => void api.localComments.upload({ localWorkspaceId: link.localWorkspaceId, sessionId }).catch(() => 0) },
      post: (input, text) => (input.kind === "reply" && input.thread.origin === "local" ? mine.post(input, text) : cloud.post(input, text)),
      mark: (thread, state) => (thread.origin === "local" ? mine.mark(thread, state) : cloud.mark(thread, state)),
      retract: (thread, note) => (thread.origin === "local" ? mine.retract(thread, note) : cloud.retract(thread, note)),
      markSeen: (thread, ids) => {
        if (thread.origin === "cloud") cloud.markSeen(thread, ids);
      },
    };
  }, [meta, sessionId, local, target, t]);
}
