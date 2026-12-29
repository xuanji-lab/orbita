/**
 * 一条会话的评论从哪来、写到哪去（TranscriptComments 的 CommentSource）：
 * - 互联电脑上的会话与别人的副本：跟着侧栏快照走，写经助手；
 * - 我本机的会话：没共享（或留在本地）时评论只在本机；共享着时写在互联电脑上它的副本旁边，队友写在副本上的我也在这里看到。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { commentBlockOf, commentThreads, type RemoteNote, type RemoteNoteState } from "@shared/remote-notes";
import type { RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import type { LocalComment, LocalCommentFailure } from "@shared/local-comments";
import type { KeptComment } from "@shared/kept-comments";
import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import { cloudRefOf, isMyRemoteSession } from "../../../../shared/remote-sessions.ts";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { LOCAL_ME, commentBlockText, localNoteOf, localThreadPlan, mirrorTargetsOf, quoteSessionOf, referredTargetsOf, sourcedThreads } from "./comments.ts";
import type { CommentPost, CommentSource, SourcedThread } from "./TranscriptComments.tsx";

export interface CommentsBinding {
  workspace: RemoteWorkspace;
  session: RemoteSessionSummary;
  /** token 每次点都换 */
  focus: { noteId: string; token: number } | null;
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
      threads: sourcedThreads(commentThreads(workspace.notes.items, session.id, link), "cloud", me),
      blocked: block === null ? null : commentBlockText(block, workspace.host, t),
      visibility: { kind: "shared", host: workspace.host },
      mine: me !== "" && session.author?.id === me && link === undefined,
      origin: { ...quoteSessionOf(workspace, session), mine: isMyRemoteSession(workspace, session) && session.origin === undefined },
      pendingUpload: null,
      ...cloudActions(workspace, session.id, link, t),
    };
  }, [binding, t]);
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

/** null = 还没读回来 */
export function useKeptComments(sessionId: string | null): KeptComment[] | null {
  const [items, setItems] = useState<{ sessionId: string; items: KeptComment[] } | null>(null);
  const reload = useCallback(() => {
    if (sessionId === null) return;
    void api.keptComments
      .list(sessionId)
      .then((list) => setItems({ sessionId, items: list }))
      .catch(() => setItems({ sessionId, items: [] }));
  }, [sessionId]);
  useEffect(() => {
    reload();
    if (sessionId === null) return undefined;
    return api.keptComments.onChanged((changed) => {
      if (changed === sessionId) reload();
    });
  }, [sessionId, reload]);
  return items !== null && items.sessionId === sessionId ? items.items : null;
}

export function useLocalCommentSource(args: {
  meta: SessionMeta | undefined;
  metas: readonly SessionMeta[];
  links: readonly CloudLinkView[];
  snapshot: RemoteSnapshot | null | "loading";
}): CommentSource | null {
  const t = useT();
  const { meta, metas, links, snapshot } = args;
  const sessionId = meta?.id ?? null;
  const local = useLocalComments(sessionId);
  const kept = useKeptComments(sessionId);
  const targets = useMemo(() => mirrorTargetsOf(meta, links, snapshot), [meta, links, snapshot]);
  const referred = useMemo(() => (targets.length === 0 ? referredTargetsOf(meta, metas, links, snapshot) : []), [targets, meta, metas, links, snapshot]);
  return useMemo(() => {
    if (meta === undefined || sessionId === null) return null;
    const ready = local !== null && kept !== null && snapshot !== "loading";
    const localThreads = sourcedThreads(
      commentThreads((local ?? []).map(localNoteOf), sessionId, undefined),
      "local",
      LOCAL_ME,
    );
    const mine = localActions(sessionId, t);
    const markKept = async (thread: SourcedThread, state: RemoteNoteState): Promise<string | null> => {
      const result = await api.keptComments.mark({ sessionId, thread: thread.id, state }).catch(() => ({ ok: false as const, failure: "not-found" as const }));
      return result.ok ? null : localFailure(result.failure, t);
    };
    const { threads, cloudTargets, writeTo } = localThreadPlan({ sessionId, localThreads, targets, referred, kept: kept ?? [] });
    const target = targets.length === 1 ? (targets[0] ?? null) : null;
    const cloudOf = (link: string | undefined) => {
      const found = cloudTargets.find((candidate) => candidate.link.linkId === link) ?? null;
      return found === null ? null : cloudActions(found.workspace, sessionId, found.link.linkId, t);
    };
    const pending =
      target === null
        ? 0
        : localThreads
            .filter((thread) => (thread.root ?? thread.entries[0])?.from.id === LOCAL_ME)
            .reduce((sum, thread) => sum + thread.entries.filter((note) => note.from.id === LOCAL_ME).length, 0);
    const gone = async (): Promise<string | null> => t.comments.keptNoReply;
    return {
      key: `local:${sessionId}`,
      ready,
      threads,
      blocked: null,
      visibility: writeTo === null ? { kind: "private" } : { kind: "shared", host: writeTo.workspace.host },
      mine: true,
      origin: null,
      pendingUpload:
        target === null || pending === 0
          ? null
          : { count: pending, upload: () => void api.localComments.upload({ localWorkspaceId: target.link.localWorkspaceId, sessionId }).catch(() => 0) },
      post: (input, text) => {
        if (input.kind === "reply") {
          if (input.thread.origin === "local") return mine.post(input, text);
          if (input.thread.origin === "kept") return gone();
          return cloudOf(input.thread.link)?.post(input, text) ?? gone();
        }
        return writeTo === null ? mine.post(input, text) : cloudActions(writeTo.workspace, sessionId, writeTo.link.linkId, t).post(input, text);
      },
      mark: (thread, state) => {
        if (thread.origin === "local") return mine.mark(thread, state);
        if (thread.origin === "kept") return markKept(thread, state);
        return cloudOf(thread.link)?.mark(thread, state) ?? markKept(thread, state);
      },
      retract: (thread, note) => {
        if (thread.origin === "local") return mine.retract(thread, note);
        if (thread.origin === "kept") return gone();
        return cloudOf(thread.link)?.retract(thread, note) ?? gone();
      },
      markSeen: (thread, ids) => {
        if (thread.origin === "cloud") cloudOf(thread.link)?.markSeen(thread, ids);
      },
    };
  }, [meta, sessionId, local, kept, targets, referred, t]);
}
