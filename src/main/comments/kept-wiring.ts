import { referredByLink } from "../../shared/cloud-mirror.ts";
import type { RemoteNoteState } from "../../shared/remote-notes.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { SessionMeta } from "../../shared/session.ts";
import type { RemoteConfig, RemoteLinkConfig } from "../remote/config.ts";
import { fixtureMeOn, fixtureReferredLive, remoteFixture, type RemoteFixtureScene } from "../remote/fixture.ts";
import type { MirrorComments } from "../remote/mirror.ts";
import { parseParkedNotes, workspaceNotes } from "../remote/notes.ts";
import type { KeptCommentStore, KeptLink } from "./kept-store.ts";

export function keptLinksOf(config: RemoteConfig | null): KeptLink[] {
  if (config === null) return [];
  return config.links.flatMap((link) => {
    const host = config.hosts.find((candidate) => candidate.id === link.computerId);
    return host === undefined
      ? []
      : [
          {
            localWorkspaceId: link.localWorkspaceId,
            linkId: link.linkId,
            computerId: link.computerId,
            host: host.name,
            cloudWorkspaceId: link.cloudWorkspaceId,
            owner: link.ownerId,
            pendingUnlink: link.pendingUnlink,
          },
        ];
  });
}

export function observeKept(deps: {
  store: KeptCommentStore;
  loadConfig: () => Promise<RemoteConfig | null>;
  metas: () => Promise<SessionMeta[]>;
}): (snapshot: RemoteSnapshot | null) => void {
  let chain: Promise<unknown> = Promise.resolve();
  return (snapshot) => {
    chain = chain
      .then(async () => deps.store.observe({ snapshot, links: keptLinksOf(await deps.loadConfig()), metas: await deps.metas() }))
      .catch((error: unknown) => console.warn(`[comments] 记经引用会话的评论失败：${error instanceof Error ? error.message : String(error)}`));
  };
}

/** 钟差不计：主人本机只拿时间排先后 */
export function mirrorComments(deps: { store: KeptCommentStore; snapshot: () => RemoteSnapshot | null; sync: () => void }): MirrorComments {
  return {
    parked: (link: RemoteLinkConfig, raw: unknown) => {
      const workspace = deps.snapshot()?.workspaces.find((candidate) => candidate.id === link.cloudWorkspaceId);
      const notes = workspaceNotes(parseParkedNotes(raw), link.cloudWorkspaceId, workspace?.notes.people ?? [], 0).items;
      void deps.store
        .parked({ computerId: link.computerId, cloudWorkspaceId: link.cloudWorkspaceId, linkId: link.linkId, owner: link.ownerId }, notes)
        .catch(() => undefined);
    },
    states: (link, sessionIds) => deps.store.restoreStates({ computerId: link.computerId, cloudWorkspaceId: link.cloudWorkspaceId }, sessionIds),
    restored: () => deps.sync(),
  };
}

const FIXTURE_TICK_MS = 1500;

interface FixtureKeptDeps {
  scene: RemoteFixtureScene;
  store: KeptCommentStore;
  links: () => CloudLinkView[];
  metas: () => Promise<SessionMeta[]>;
  broadcast: (snapshot: RemoteSnapshot) => void;
}

export function startFixtureKept(deps: FixtureKeptDeps): void {
  const tick = fixtureKeptTick(deps);
  setInterval(() => void tick(), FIXTURE_TICK_MS).unref();
  void tick();
}

export function fixtureKeptTick(deps: FixtureKeptDeps): () => Promise<void> {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const views = deps.links();
      const links: KeptLink[] = views.flatMap((view) => {
        const owner = fixtureMeOn(view.computerName);
        return owner === null
          ? []
          : [
              {
                localWorkspaceId: view.localWorkspaceId,
                linkId: view.linkId,
                computerId: view.computerId,
                host: view.computerName,
                cloudWorkspaceId: view.cloudWorkspaceId,
                owner,
                pendingUnlink: view.state === "pending-unlink",
              },
            ];
      });
      const metas = await deps.metas();
      const live = new Map<string, string>();
      for (const [localWorkspaceId, ids] of referredByLink(metas, links)) {
        const link = links.find((candidate) => candidate.localWorkspaceId === localWorkspaceId);
        if (link !== undefined) for (const id of ids) live.set(id, link.cloudWorkspaceId);
      }
      const states = new Map<string, RemoteNoteState>();
      for (const link of links) {
        const ids = [...live].filter(([, ws]) => ws === link.cloudWorkspaceId).map(([id]) => id);
        if (ids.length === 0) continue;
        for (const { thread, state } of await deps.store.restoreStates(link, ids)) states.set(thread, state);
      }
      const now = Date.now();
      const result = fixtureReferredLive(deps.scene, live, now, states);
      for (const group of result.parked) {
        const view = links.find((link) => link.cloudWorkspaceId === group.cloudWorkspaceId) ?? null;
        const linkId = group.notes[0]?.link;
        const computerId = view?.computerId ?? views.find((candidate) => candidate.cloudWorkspaceId === group.cloudWorkspaceId)?.computerId;
        const owner = view?.owner ?? null;
        if (linkId !== undefined && computerId !== undefined && owner !== null) {
          await deps.store.parked({ computerId, cloudWorkspaceId: group.cloudWorkspaceId, linkId, owner }, group.notes);
        }
      }
      const snapshot = remoteFixture(deps.scene, now);
      if (result.changed) deps.broadcast(snapshot);
      await deps.store.observe({ snapshot, links, metas });
    } catch (error) {
      console.warn(`[comments] fixture：经引用会话的评论没演成：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  };
  return tick;
}
