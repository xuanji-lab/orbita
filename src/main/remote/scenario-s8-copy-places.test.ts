/**
 * 验收矩阵 S8：「这条会话的副本在哪」各处答的是同一组地方。
 * 一边是界面那几处用的（mirrorTargetsOf / referredTargetsOf / localThreadPlan 的 writeTo），一边是上传服务真放到互联电脑上的副本
 * （mirrors/<linkId>/sessions/<id>.meta.json 在哪几条关联下）。自己的关联、经别的会话的关联、两样都有。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { copyLinkOfView, copyLinksOf, sessionLinkKey } from "../../shared/cloud-mirror.ts";
import type { LocalComment } from "../../shared/local-comments.ts";
import type { NoteAnchor } from "../../shared/remote-notes.ts";
import { CommentCarry } from "../comments/carry.ts";
import { changeChatShare } from "../session/chat-share.ts";
import { loadRemoteConfig } from "./config.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import type { RemoteSnapshot, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { NO_NOTES } from "./notes.ts";
import { POSIX_ONLY, sleep, waitFor } from "./test-rig.ts";
import {
  HELPER_WAIT_MS,
  CLOUD_WS,
  CLOUD_WS_OTHER,
  HOST,
  ME,
  S1,
  S2,
  S4,
  WS_PRIVATE,
  WS_SHARED,
  linkWorkspace,
  makeScenarioApp,
  meta,
  rendererModule,
  sessionsOnCloud,
  settled,
  userItem,
  viewOf,
  type ScenarioApp,
} from "./scenario-rig.test-util.ts";

const COMPUTER = "Lab box";

type Target = { link: CloudLinkView; workspace: RemoteWorkspace };

interface Comments {
  mirrorTargetsOf: (meta: SessionMeta | undefined, links: readonly CloudLinkView[], snapshot: RemoteSnapshot) => Target[];
  referredTargetsOf: (meta: SessionMeta | undefined, metas: readonly SessionMeta[], links: readonly CloudLinkView[], snapshot: RemoteSnapshot) => Target[];
  localThreadPlan: (input: { sessionId: string; localThreads: readonly never[]; targets: readonly Target[]; referred: readonly Target[]; kept: readonly never[] }) => { writeTo: Target | null };
}

const SNAPSHOT: RemoteSnapshot = {
  workspaces: [CLOUD_WS, CLOUD_WS_OTHER].map((id) => ({
    id,
    host: COMPUTER,
    dir: id === CLOUD_WS ? "/srv/game" : "/srv/notes",
    name: id === CLOUD_WS ? "game" : "notes",
    me: ME,
    connection: { status: "online" as const, syncedAt: 1 },
    sessions: [],
    notes: NO_NOTES,
  })),
};

/** 上传服务真放了这条会话副本的那几条关联（按 linkId） */
async function placesOnCloud(app: ScenarioApp, id: string): Promise<string[]> {
  const out: string[] = [];
  for (const view of app.views) if ((await sessionsOnCloud(app, view.linkId)).includes(id)) out.push(view.linkId);
  return out.sort();
}

interface Answers {
  own: string[];
  referred: string[];
  writeTo: string | null;
  /** 主进程那几处（评论跟着走、kept-store、删副本前收评论）问的 copyLinksOf，关联取自上传服务给界面的视图（生产的接法） */
  carry: string[];
}

/** 界面那几处对这条会话的回答 */
async function placesInUi(app: ScenarioApp, id: string): Promise<Answers> {
  const { mirrorTargetsOf, referredTargetsOf, localThreadPlan } = await rendererModule<Comments>("features/remote/comments.ts");
  const metas = await app.store.list();
  const self = metas.find((each) => each.id === id);
  const targets = mirrorTargetsOf(self, app.views, SNAPSHOT);
  const referred = referredTargetsOf(self, metas, app.views, SNAPSHOT);
  const plan = localThreadPlan({ sessionId: id, localThreads: [], targets, referred, kept: [] });
  return {
    own: targets.map((target) => target.link.linkId).sort(),
    referred: referred.map((target) => target.link.linkId).sort(),
    writeTo: plan.writeTo?.link.linkId ?? null,
    carry: self === undefined ? [] : copyLinksOf(self, app.views.map(copyLinkOfView)).map((link) => link.linkId).sort(),
  };
}

async function sameEverywhere(app: ScenarioApp, id: string, what: string): Promise<void> {
  const cloud = await placesOnCloud(app, id);
  const ui = await placesInUi(app, id);
  const uiPlaces = ui.own.length > 0 ? ui.own : ui.referred;
  assert.ok(cloud.length > 0, `${what}: precondition, the copy is on the linked computer`);
  assert.deepEqual(uiPlaces, cloud, `${what}: the places the view shows (${JSON.stringify(ui)}) are where the copy is (${JSON.stringify(cloud)})`);
  assert.equal(ui.writeTo, cloud.length === 1 ? cloud[0] : null, `${what}: a new comment goes to the one place the copy is (${JSON.stringify(ui)})`);
  assert.deepEqual(ui.carry, ui.own, `${what}: the main-process consumers (copyLinksOf) name the same own places as the view`);
}

/** 哪儿都没有它：互联电脑上没有副本，界面与主进程那几处也一处都不说 */
async function nowhere(app: ScenarioApp, id: string, what: string): Promise<void> {
  assert.deepEqual(await placesOnCloud(app, id), [], `${what}: no copy on the linked computer`);
  const ui = await placesInUi(app, id);
  assert.deepEqual(ui, { own: [], referred: [], writeTo: null, carry: [] }, `${what}: nothing in the view or the main process names a place`);
}

const linksOnCloud = async (app: ScenarioApp): Promise<string[]> =>
  (await readdir(join(app.rig.home, ".orbita-shared", "mirrors")).catch(() => [] as string[])).filter((name) => !name.startsWith(".")).sort();

const ANCHOR: NoteAnchor = { turn: 1, role: "user", text: "评论的锚", before: "", after: "" };

/** 在互联电脑上那份副本上写一条评论（经助手，同网页 / 队友那一侧） */
async function postOnCopy(app: ScenarioApp, linkId: string, cloudWorkspaceId: string, about: string, text: string): Promise<string> {
  const path = await ensureHelper(app.rig.exec, "local");
  return (await callHelper<{ id: string }>(app.rig.exec, "local", path, { cmd: "comment-post", args: { identityId: ME, workspaceId: cloudWorkspaceId, about, link: linkId, text, anchor: ANCHOR } })).id;
}

/** 互联电脑上 notes.jsonl 里挂在这条关联上的评论 id */
async function notesOnCloud(app: ScenarioApp, linkId: string): Promise<string[]> {
  const text = await readFile(join(app.rig.home, ".orbita-shared", "notes.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { kind: string; id: string; link?: string })
    .filter((record) => record.kind === "note" && record.link === linkId)
    .map((record) => record.id)
    .sort();
}

/** 生产的 CommentCarry，关联取自上传服务的视图；只有评论的运输（读那边的评论、传上去）换成记账的 */
function realCarry(app: ScenarioApp): { carry: CommentCarry; askedFrom: string[]; uploadedTo: string[] } {
  const askedFrom: string[] = [];
  const uploadedTo: string[] = [];
  const carry = new CommentCarry({
    store: app.localComments,
    remote: {
      commentsOf: async (localWorkspaceId) => {
        askedFrom.push(localWorkspaceId);
        return { me: ME, notes: [] };
      },
      upload: async (localWorkspaceId, _entries: readonly LocalComment[]) => {
        uploadedTo.push(localWorkspaceId);
        return true;
      },
      dropped: () => undefined,
      links: async () => app.views.map(copyLinkOfView),
    },
    sessions: () => app.store.list(),
    meta: (id) => app.store.readMeta(id).catch(() => null),
  });
  return { carry, askedFrom, uploadedTo };
}

const localKeyOf = (app: ScenarioApp, linkId: string): string | undefined => app.views.find((view) => view.linkId === linkId)?.localWorkspaceId;

async function within(run: (app: ScenarioApp) => Promise<void>): Promise<void> {
  const app = await makeScenarioApp();
  try {
    await run(app);
  } finally {
    await app.cleanup();
  }
}

async function linkSingle(app: ScenarioApp, id: string, cloudWorkspaceId = CLOUD_WS): Promise<string> {
  return linkWorkspace(app, sessionLinkKey(id), cloudWorkspaceId);
}

describe("S8 · 副本在哪：界面各处与互联电脑上的一致", { skip: POSIX_ONLY }, () => {
  test("S8 · 自己的关联（工作区共享）· 界面与互联电脑上的一致", async () => {
    await within(async (app) => {
      await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
      await app.store.record(S1, userItem("共享着的"));
      const linkId = await linkWorkspace(app, WS_SHARED);
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).includes(S1), HELPER_WAIT_MS, "uploaded");
      await settled(app, linkId, "normal");
      await sameEverywhere(app, S1, "own link");
    });
  });

  test("S8 · 经别的会话的关联（引用）· 界面与互联电脑上的一致", async () => {
    await within(async (app) => {
      await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
      await app.store.record(S1, userItem("引用者"));
      await app.store.ensureSession(meta(S2, WS_PRIVATE, app.work));
      await app.store.record(S2, userItem("被引用的"));
      const linkId = await linkWorkspace(app, WS_SHARED);
      assert.deepEqual(await app.mirror.openOnSend(S1, [S2]), [S2]);
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).includes(S2), HELPER_WAIT_MS, "referred copy uploaded");
      await settled(app, linkId, "normal");
      await sameEverywhere(app, S2, "through another session's link");
    });
  });

  test("S8 · 两样都有：引用者既单独共享、所在工作区也共享到同一个互联工作区（C-F1）· 被引用的那条界面只算一处", async () => {
    await within(async (app) => {
      await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
      await app.store.record(S1, userItem("引用者"));
      await app.store.ensureSession(meta(S2, WS_PRIVATE, app.work));
      await app.store.record(S2, userItem("被引用的"));
      const single = await linkSingle(app, S1);
      const workspace = await linkWorkspace(app, WS_SHARED);
      assert.deepEqual(await app.mirror.openOnSend(S1, [S2]), [S2]);
      await waitFor(async () => (await placesOnCloud(app, S2)).length > 0, HELPER_WAIT_MS, "referred copy uploaded");
      await settled(app, single, "single");
      await settled(app, workspace, "workspace");
      await sameEverywhere(app, S1, "the referrer itself");
      await sameEverywhere(app, S2, "the referred session");
    });
  });

  test("S8 · 两样都有：被引用的那条自己也有关联（它的工作区共享到另一个互联工作区）· 界面与互联电脑上的一致", async () => {
    await within(async (app) => {
      await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
      await app.store.record(S1, userItem("引用者"));
      await app.store.ensureSession(meta(S2, WS_PRIVATE, app.work));
      await app.store.record(S2, userItem("被引用的，自己也共享着"));
      const shared = await linkWorkspace(app, WS_SHARED);
      const own = await linkWorkspace(app, WS_PRIVATE, CLOUD_WS_OTHER);
      await app.mirror.openOnSend(S1, [S2]);
      await waitFor(async () => (await sessionsOnCloud(app, own)).includes(S2), HELPER_WAIT_MS, "own copy uploaded");
      await settled(app, shared, "shared");
      await settled(app, own, "own");
      await sameEverywhere(app, S2, "own link and referred");
    });
  });

  test("S8 · 移除：两处都有副本（单独共享到一处、所在工作区共享到另一处），先停单独那份、再停工作区那份 · 每一步界面、主进程与互联电脑上一致，评论从副本真在的那处收回本机", async () => {
    await within(async (app) => {
      await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
      await app.store.record(S1, userItem("两处都有"));
      const single = await linkSingle(app, S1, CLOUD_WS_OTHER);
      const workspace = await linkWorkspace(app, WS_SHARED);
      await waitFor(async () => (await placesOnCloud(app, S1)).length === 2, HELPER_WAIT_MS, "both copies uploaded");
      await settled(app, single, "single");
      await settled(app, workspace, "workspace");
      await sameEverywhere(app, S1, "before removal: two places");
      const onSingle = await postOnCopy(app, single, CLOUD_WS_OTHER, S1, "单独那份上的");
      const onWorkspace = await postOnCopy(app, workspace, CLOUD_WS, S1, "工作区那份上的");

      assert.deepEqual(await app.mirror.unlink({ localWorkspaceId: sessionLinkKey(S1) }), { ok: true, deleted: true });
      await waitFor(async () => viewOf(app, single) === undefined, HELPER_WAIT_MS, "single link gone");
      await sameEverywhere(app, S1, "after stopping the single share");
      assert.deepEqual(await placesOnCloud(app, S1), [workspace]);
      assert.deepEqual((await app.localComments.list(S1)).map((entry) => entry.id), [onSingle], "the comment on the removed copy is on this computer; the other copy's stays there");
      assert.deepEqual(await notesOnCloud(app, workspace), [onWorkspace]);
      assert.deepEqual(await notesOnCloud(app, single), []);

      assert.deepEqual(await app.mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
      await waitFor(async () => app.views.length === 0, HELPER_WAIT_MS, "workspace link gone");
      await nowhere(app, S1, "after stopping the workspace share");
      assert.deepEqual((await app.localComments.list(S1)).map((entry) => entry.id).sort(), [onSingle, onWorkspace].sort(), "both comments home, each once");
      assert.deepEqual(await linksOnCloud(app), []);
    });
  });

  test("S8 · 共享改动：单独共享的聊天放进通往同一处的工作区、再拿出来 · 每一步副本只在界面与主进程说的那处，评论跟着走问的也是那处", async () => {
    await within(async (app) => {
      await app.store.ensureSession(meta(S4, null, app.work, { kind: "chat" }));
      await app.store.record(S4, userItem("聊天"));
      const workspace = await linkWorkspace(app, WS_SHARED);
      await settled(app, workspace, "workspace");
      const single = await linkSingle(app, S4);
      await waitFor(async () => (await sessionsOnCloud(app, single)).includes(S4), HELPER_WAIT_MS, "single copy uploaded");
      await settled(app, single, "single");
      await sameEverywhere(app, S4, "single only");
      await app.localComments.post({ sessionId: S4, text: "只有我看得到的", anchor: ANCHOR });
      const { carry, askedFrom, uploadedTo } = realCarry(app);
      const currentLinkId = async (local: string): Promise<string | null> =>
        (await loadRemoteConfig(app.configPath))?.links.find((link) => link.localWorkspaceId === local && link.pendingUnlink !== true)?.linkId ?? null;
      const onChatShare = (id: string, workspaceId: string | null, phase: "before" | "after"): Promise<void> => carry.chatShareChanging(id, workspaceId, phase);

      await changeChatShare(app.store, currentLinkId, onChatShare, S4, WS_SHARED);
      await settled(app, workspace, "workspace after the chat moved in");
      await settled(app, single, "single after the chat moved in");
      await sleep(200);
      assert.deepEqual(await placesOnCloud(app, S4), [single], "the same place twice holds one copy, under the single share");
      await sameEverywhere(app, S4, "chat in a workspace going to the same place");
      assert.deepEqual(askedFrom, [], "moving in takes nothing back: the copy stays where it was");
      assert.deepEqual(uploadedTo, [localKeyOf(app, single)], "the private comment goes to the one place the copy is");

      await changeChatShare(app.store, currentLinkId, onChatShare, S4, null);
      await waitFor(async () => (await placesOnCloud(app, S4)).length === 0, HELPER_WAIT_MS, "copy removed once taken out (taking out = keep local)");
      await settled(app, workspace, "workspace after the chat moved out");
      await nowhere(app, S4, "chat taken out");
      assert.deepEqual(askedFrom, [localKeyOf(app, single) ?? sessionLinkKey(S4)], "taking out takes back from the place the copy was, once");
    });
  });

  test("S8 · 单独共享没成（改不回不留在本地）、remote.json 又坏、又连不上 · 坏着时哪儿都不说它共享着；修好后下次启动照删那边刚建的关联，副本哪儿都没有", async () => {
    await within(async (app) => {
      await app.store.ensureSession(meta(S1, WS_SHARED, app.work, { keepLocal: true }));
      await app.store.record(S1, userItem("留在本地的"));
      await app.store.ensureSession(meta(S2, WS_SHARED, app.work));
      await app.store.record(S2, userItem("工作区里照常共享的"));
      const workspace = await linkWorkspace(app, WS_SHARED);
      await waitFor(async () => (await sessionsOnCloud(app, workspace)).includes(S2), HELPER_WAIT_MS, "workspace copy uploaded");
      await settled(app, workspace, "workspace");
      await nowhere(app, S1, "kept local, before");
      const before = await readFile(app.configPath, "utf8");
      const original = app.store.setKeepLocal.bind(app.store);
      app.store.setKeepLocal = async () => {
        await writeFile(app.configPath, "{坏了");
        app.offline = true;
        throw new Error("EACCES: permission denied");
      };
      try {
        const result = await app.mirror.link({ localWorkspaceId: sessionLinkKey(S1), computerId: HOST, cloudWorkspaceId: CLOUD_WS_OTHER });
        assert.equal(result.ok, false, "the single share is refused");
      } finally {
        app.store.setKeepLocal = original;
      }
      const left = (await linksOnCloud(app)).filter((linkId) => linkId !== workspace);
      assert.equal(left.length, 1, "offline: the link just made on the linked computer is still there");
      const intents = await readFile(join(dirname(app.configPath), "remote-unlinks.json"), "utf8");
      assert.ok(intents.includes(left[0] ?? "?"), "the abandonment is remembered beside remote.json");
      await sleep(300);
      await nowhere(app, S1, "while remote.json is damaged");
      assert.ok(!app.views.some((view) => view.linkId === left[0]), "no row for the abandoned link");

      await app.mirror.stop();
      await writeFile(app.configPath, before);
      app.offline = false;
      await app.boot();
      await waitFor(async () => !(await linksOnCloud(app)).includes(left[0] ?? "?"), HELPER_WAIT_MS, "the abandoned link is deleted at the next start");
      await waitFor(async () => readFile(join(dirname(app.configPath), "remote-unlinks.json"), "utf8").then(() => false, () => true), HELPER_WAIT_MS, "intent dropped");
      await settled(app, workspace, "workspace after restart");
      await nowhere(app, S1, "after the next start");
      await sameEverywhere(app, S2, "the workspace session is untouched");
      assert.equal((await app.store.readMeta(S1))?.keepLocal, true, "still kept local");
      assert.deepEqual((await loadRemoteConfig(app.configPath))?.links.map((link) => link.linkId), [workspace]);
    });
  });
});
