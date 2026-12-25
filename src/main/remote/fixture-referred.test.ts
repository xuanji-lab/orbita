import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentThreads } from "../../shared/remote-notes.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { KeptCommentStore, type KeptLink } from "../comments/kept-store.ts";
import { FIXTURE_REFERRED_SESSION, RemoteNotesFixture, RemoteSetupFixture, fixtureMeOn, fixtureReferredLive, remoteFixture } from "./fixture.ts";

// 单独一个文件（单独一个进程）：fixture 改的是模块里那一份

const LOCAL_SHARED = "local-ws-shared";
const REFERRER = "0f8fad5b-d9cb-469f-a165-70867728950e";

function generative() {
  const found = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  assert.ok(found !== undefined && found.me !== null);
  return found;
}

const meta = (id: string, workspaceId: string, over: Partial<SessionMeta> = {}): SessionMeta =>
  ({ id, title: "t", workspaceId, createdAt: 1, updatedAt: 1, archived: false, ...over }) as SessionMeta;

test("fixture 演得出一条经引用会话的三种样子：副本在（队友两串）、副本删了（本机留着、标着没挂着）、又传上来（放回，同样的 id，不出两份）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbita-fixture-referred-"));
  try {
    const setup = new RemoteSetupFixture("full", "full");
    const ws = generative();
    const computer = setup.get().computers.find((c) => c.name === ws.host);
    assert.ok(computer !== undefined);
    assert.equal(setup.link({ localWorkspaceId: LOCAL_SHARED, computerId: computer.id, cloudWorkspaceId: ws.id }).ok, true);
    const view = setup.links()[0] as CloudLinkView;
    const owner = fixtureMeOn(ws.host);
    assert.ok(owner !== null);
    const links: KeptLink[] = [{ localWorkspaceId: LOCAL_SHARED, linkId: view.linkId, computerId: view.computerId, host: ws.host, cloudWorkspaceId: ws.id, owner, pendingUnlink: false }];
    const quoting = [meta(REFERRER, LOCAL_SHARED, { openedRefs: [FIXTURE_REFERRED_SESSION.id] }), meta(FIXTURE_REFERRED_SESSION.id, "local-ws-private")];
    const notQuoting = [meta(REFERRER, LOCAL_SHARED, { openedRefs: [FIXTURE_REFERRED_SESSION.id], keepLocal: true }), quoting[1] as SessionMeta];
    const store = new KeptCommentStore(join(dir, "kept.json"));
    const live = new Map([[FIXTURE_REFERRED_SESSION.id, ws.id]]);
    const threadsNow = () => commentThreads(generative().notes.items, FIXTURE_REFERRED_SESSION.id, view.linkId);

    assert.equal(threadsNow().length, 0, "还没引用：副本不在，评论不给人看");
    assert.equal(fixtureReferredLive("full", live, Date.now()).changed, true);
    const present = threadsNow();
    assert.deepEqual(present.map((t) => t.entries.map((n) => n.from.name)), [["Sam Lee", "jordan"], ["jordan"]]);
    assert.equal(present.every((t) => t.root?.to !== "everyone" && t.root?.to.id === owner), true, "写给主人");
    await store.observe({ snapshot: remoteFixture("full", Date.now()), links, metas: quoting });
    assert.equal((await store.list(FIXTURE_REFERRED_SESSION.id)).every((e) => e.attached), true);

    const gone = fixtureReferredLive("full", new Map(), Date.now());
    assert.equal(gone.changed, true);
    assert.deepEqual(gone.parked.map((g) => [g.cloudWorkspaceId, g.notes.length]), [[ws.id, 3]]);
    assert.equal(gone.parked[0]?.notes.every((n) => n.link === view.linkId), true);
    assert.equal(threadsNow().length, 0, "队友那边看不到了");
    await store.parked({ computerId: view.computerId, cloudWorkspaceId: ws.id, linkId: view.linkId, owner }, gone.parked[0]?.notes ?? []);
    await store.observe({ snapshot: remoteFixture("full", Date.now()), links, metas: notQuoting });
    const kept = await store.list(FIXTURE_REFERRED_SESSION.id);
    assert.equal(kept.length, 3);
    assert.equal(kept.every((e) => !e.attached), true);

    // 留言 fixture 的「副本删了评论跟着删」不碰经引用的这几条（同助手：挪开，不删）
    new RemoteNotesFixture("full", () => undefined).dropLinkComments(view.linkId, null);

    assert.equal(fixtureReferredLive("full", live, Date.now()).changed, true);
    const again = threadsNow();
    assert.deepEqual(
      again.map((t) => t.id),
      present.map((t) => t.id),
    );
    await store.observe({ snapshot: remoteFixture("full", Date.now()), links, metas: quoting });
    assert.equal((await store.list(FIXTURE_REFERRED_SESSION.id)).every((e) => e.attached), true);
    assert.equal(fixtureReferredLive("full", live, Date.now()).changed, false, "没变不推");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
