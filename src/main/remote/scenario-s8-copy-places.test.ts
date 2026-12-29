/**
 * 验收矩阵 S8：「这条会话的副本在哪」各处答的是同一组地方。
 * 一边是界面那几处用的（mirrorTargetsOf / referredTargetsOf / localThreadPlan 的 writeTo），一边是上传服务真放到互联电脑上的副本
 * （mirrors/<linkId>/sessions/<id>.meta.json 在哪几条关联下）。自己的关联、经别的会话的关联、两样都有。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { sessionLinkKey } from "../../shared/cloud-mirror.ts";
import type { RemoteSnapshot, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { NO_NOTES } from "./notes.ts";
import { POSIX_ONLY, waitFor } from "./test-rig.ts";
import {
  CLOUD_WS,
  CLOUD_WS_OTHER,
  ME,
  S1,
  S2,
  WS_PRIVATE,
  WS_SHARED,
  linkWorkspace,
  makeScenarioApp,
  meta,
  rendererModule,
  sessionsOnCloud,
  settled,
  userItem,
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
  };
}

async function sameEverywhere(app: ScenarioApp, id: string, what: string): Promise<void> {
  const cloud = await placesOnCloud(app, id);
  const ui = await placesInUi(app, id);
  const uiPlaces = ui.own.length > 0 ? ui.own : ui.referred;
  assert.ok(cloud.length > 0, `${what}: precondition, the copy is on the linked computer`);
  assert.deepEqual(uiPlaces, cloud, `${what}: the places the view shows (${JSON.stringify(ui)}) are where the copy is (${JSON.stringify(cloud)})`);
  assert.equal(ui.writeTo, cloud.length === 1 ? cloud[0] : null, `${what}: a new comment goes to the one place the copy is (${JSON.stringify(ui)})`);
}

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
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).includes(S1), 10_000, "uploaded");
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
      await waitFor(async () => (await sessionsOnCloud(app, linkId)).includes(S2), 10_000, "referred copy uploaded");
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
      await waitFor(async () => (await placesOnCloud(app, S2)).length > 0, 10_000, "referred copy uploaded");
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
      await waitFor(async () => (await sessionsOnCloud(app, own)).includes(S2), 10_000, "own copy uploaded");
      await settled(app, shared, "shared");
      await settled(app, own, "own");
      await sameEverywhere(app, S2, "own link and referred");
    });
  });
});
