import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentThreads } from "../../shared/remote-notes.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { FIXTURE_REFERRED_SESSION, RemoteSetupFixture, fixtureMeOn, remoteFixture } from "../remote/fixture.ts";
import { KeptCommentStore } from "./kept-store.ts";
import { fixtureKeptTick } from "./kept-wiring.ts";

const LOCAL_SHARED = "local-ws-shared";
const REFERRER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const B = FIXTURE_REFERRED_SESSION.id;

const meta = (id: string, workspaceId: string, over: Partial<SessionMeta> = {}): SessionMeta =>
  ({ id, title: "t", workspaceId, createdAt: 1, updatedAt: 1, archived: false, ...over }) as SessionMeta;

function generative() {
  const found = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  assert.ok(found !== undefined && found.me !== null);
  return found;
}

test("fixture：副本不在时主人标完成的串，又传上来时照样是完成的，记在主人名下；没标的那串照旧开着", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbita-fixture-kept-"));
  try {
    const setup = new RemoteSetupFixture("full", "full");
    const ws = generative();
    const computer = setup.get().computers.find((c) => c.name === ws.host);
    assert.ok(computer !== undefined);
    assert.equal(setup.link({ localWorkspaceId: LOCAL_SHARED, computerId: computer.id, cloudWorkspaceId: ws.id }).ok, true);
    const view = setup.links()[0] as CloudLinkView;
    const owner = fixtureMeOn(ws.host);
    assert.ok(owner !== null);
    const quoting = [meta(REFERRER, LOCAL_SHARED, { openedRefs: [B] }), meta(B, "local-ws-private")];
    const notQuoting = [meta(REFERRER, LOCAL_SHARED, { openedRefs: [B], keepLocal: true }), meta(B, "local-ws-private")];
    let metas = quoting;
    const store = new KeptCommentStore(join(dir, "kept.json"));
    const tick = fixtureKeptTick({ scene: "full", store, links: () => setup.links(), metas: async () => metas, broadcast: () => undefined });
    const threadsNow = () => commentThreads(generative().notes.items, B, view.linkId);

    await tick();
    const present = threadsNow();
    assert.equal(present.length, 2);
    assert.equal(present.every((t) => t.state === "open"), true);
    const [first, second] = present.map((t) => t.id);
    assert.ok(first !== undefined && second !== undefined);

    metas = notQuoting;
    await tick();
    assert.equal((await store.list(B)).every((e) => !e.attached), true);
    assert.deepEqual(await store.mark({ sessionId: B, thread: second, state: "done" }), { ok: true });

    metas = quoting;
    await tick();
    const back = new Map(threadsNow().map((t) => [t.id, t]));
    assert.equal(back.get(second)?.state, "done");
    assert.equal(back.get(second)?.doneBy?.id, owner);
    assert.equal(back.get(first)?.state, "open");
    assert.equal(back.size, 2);

    await tick();
    const kept = await store.list(B);
    assert.equal(kept.every((e) => e.attached), true);
    assert.equal(kept.filter((e) => (e.note.thread ?? e.note.id) === second).every((e) => e.note.state === "done"), true);
    assert.deepEqual(await store.restoreStates({ computerId: view.computerId, cloudWorkspaceId: ws.id }, [B]), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
