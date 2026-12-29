import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NoteAnchor, RemoteNote } from "../../shared/remote-notes.ts";
import type { RemoteSnapshot, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { sessionLinkKey } from "../../shared/cloud-mirror.ts";
import { KeptCommentStore, type KeptLink } from "./kept-store.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const JORDAN = "c".repeat(32);
const SHARED_WS = "local-ws-shared";
const PRIVATE_WS = "local-ws-private";
const REFERRER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const REFERRED = "1f8fad5b-d9cb-469f-a165-70867728950e";
const OWN = "2f8fad5b-d9cb-469f-a165-70867728950e";
const LINK = "lk-0123456789abcdef";
const NEW_LINK = "lk-1111111111111111";
const CLOUD_WS = "ws-0123456789ab";
const ANCHOR: NoteAnchor = { turn: 1, role: "assistant", text: "eta 调到 0.2 时 FID 反而涨了 0.4", before: "", after: "" };

const meta = (id: string, over: Partial<SessionMeta> = {}): SessionMeta =>
  ({ id, title: "t", workspaceId: PRIVATE_WS, createdAt: 1, updatedAt: 1, archived: false, ...over }) as SessionMeta;
const quoting = [meta(REFERRER, { workspaceId: SHARED_WS, openedRefs: [REFERRED] }), meta(REFERRED), meta(OWN, { workspaceId: SHARED_WS })];
const notQuoting = [meta(REFERRER, { workspaceId: SHARED_WS, keepLocal: true, openedRefs: [REFERRED] }), meta(REFERRED), meta(OWN, { workspaceId: SHARED_WS })];

const keptLink = (over: Partial<KeptLink> = {}): KeptLink => ({
  localWorkspaceId: SHARED_WS,
  linkId: LINK,
  computerId: "h1",
  host: "gpubox",
  cloudWorkspaceId: CLOUD_WS,
  owner: ME,
  pendingUnlink: false,
  ...over,
});

const note = (over: Partial<RemoteNote>): RemoteNote => ({
  id: "00000000000000a1",
  from: { id: SAM, name: "Sam Lee" },
  to: { id: ME, name: "Alex Lin" },
  text: "eta 0.2 那组用的是哪个 checkpoint？",
  at: 10,
  about: REFERRED,
  state: "open",
  doneBy: null,
  doneAt: null,
  seen: false,
  anchor: ANCHOR,
  link: LINK,
  ...over,
});
const ROOT = note({});
const REPLY = note({ id: "00000000000000a2", from: { id: JORDAN, name: "jordan" }, thread: ROOT.id, re: ROOT.id, at: 20 });

function snapshotWith(items: RemoteNote[], over: Partial<RemoteWorkspace> = {}): RemoteSnapshot {
  const workspace = {
    id: CLOUD_WS,
    host: "gpubox",
    dir: "/srv/gen",
    name: "生成模型",
    me: ME,
    connection: { status: "online", syncedAt: 1 },
    sessions: [],
    notes: { items, truncated: false, people: [] },
    ...over,
  } as RemoteWorkspace;
  return { workspaces: [workspace] };
}

async function rig() {
  const dir = await mkdtemp(join(tmpdir(), "orbita-kept-"));
  const path = join(dir, "kept.json");
  const changed: string[] = [];
  let now = 1000;
  const store = new KeptCommentStore(path, (id) => changed.push(id), () => now);
  return {
    path,
    store,
    changed,
    tick: (ms: number) => (now += ms),
    reopen: () => new KeptCommentStore(path),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe("经引用会话的评论：主人本机留一份", () => {
  test("副本在时：被引用着的会话上的串记下（挂着）、原子写 0600、推一次改了哪条；工作区自己的会话、别的关联、不带锚的不记", async () => {
    const r = await rig();
    try {
      const items = [ROOT, REPLY, note({ id: "00000000000000b1", about: OWN }), note({ id: "00000000000000b2", link: NEW_LINK }), note({ id: "00000000000000b3", anchor: undefined })];
      await r.store.observe({ snapshot: snapshotWith(items), links: [keptLink()], metas: quoting });
      const list = await r.store.list(REFERRED);
      assert.deepEqual(list.map((e) => e.note.id), [ROOT.id, REPLY.id]);
      assert.equal(list.every((e) => e.attached && e.owner === ME && e.computerId === "h1" && e.linkId === LINK), true);
      assert.deepEqual(await r.store.list(OWN), []);
      assert.deepEqual(r.changed, [REFERRED]);
      if (process.platform !== "win32") assert.equal((await stat(r.path)).mode & 0o777, 0o600);
      assert.deepEqual((await r.reopen().list(REFERRED)).map((e) => e.note.from.name), ["Sam Lee", "jordan"]);
      await r.store.observe({ snapshot: snapshotWith(items), links: [keptLink()], metas: quoting });
      assert.deepEqual(r.changed, [REFERRED], "没变不重写、不再推");
    } finally {
      await r.cleanup();
    }
  });

  test("副本在、队友撤回了：本机这份跟着删；连不上、快照截断时一条不删", async () => {
    const r = await rig();
    try {
      await r.store.observe({ snapshot: snapshotWith([ROOT, REPLY]), links: [keptLink()], metas: quoting });
      await r.store.observe({ snapshot: snapshotWith([ROOT], { connection: { status: "offline", triedAt: 2, reason: "timeout", syncedAt: 1 } }), links: [keptLink()], metas: quoting });
      assert.equal((await r.store.list(REFERRED)).length, 2);
      await r.store.observe({ snapshot: snapshotWith([ROOT], { notes: { items: [ROOT], truncated: true, people: [] } }), links: [keptLink()], metas: quoting });
      assert.equal((await r.store.list(REFERRED)).length, 2);
      await r.store.observe({ snapshot: snapshotWith([ROOT]), links: [keptLink()], metas: quoting });
      assert.deepEqual((await r.store.list(REFERRED)).map((e) => e.note.id), [ROOT.id]);
    } finally {
      await r.cleanup();
    }
  });

  test("引用它的会话留在本地（副本该删了）：一条不删，记成没挂着；之后快照里没有了也不删", async () => {
    const r = await rig();
    try {
      await r.store.observe({ snapshot: snapshotWith([ROOT, REPLY]), links: [keptLink()], metas: quoting });
      await r.store.observe({ snapshot: snapshotWith([ROOT, REPLY]), links: [keptLink()], metas: notQuoting });
      assert.deepEqual((await r.store.list(REFERRED)).map((e) => e.attached), [false, false]);
      await r.store.observe({ snapshot: snapshotWith([]), links: [keptLink()], metas: notQuoting });
      assert.equal((await r.store.list(REFERRED)).length, 2);
      await r.store.observe({ snapshot: snapshotWith([]), links: [keptLink()], metas: quoting });
      assert.equal((await r.store.list(REFERRED)).length, 2, "又引用上、还没放回：等着，不删");
    } finally {
      await r.cleanup();
    }
  });

  test("停止共享（关联在停止共享中 / 已经没了）：记成没挂着，不删", async () => {
    const r = await rig();
    try {
      await r.store.observe({ snapshot: snapshotWith([ROOT]), links: [keptLink()], metas: quoting });
      await r.store.observe({ snapshot: snapshotWith([]), links: [keptLink({ pendingUnlink: true })], metas: quoting });
      assert.deepEqual((await r.store.list(REFERRED)).map((e) => e.attached), [false]);
      await r.store.observe({ snapshot: snapshotWith([]), links: [], metas: quoting });
      assert.equal((await r.store.list(REFERRED)).length, 1);
    } finally {
      await r.cleanup();
    }
  });

  test("删副本的回执带回来、本机从没见过的（主人离线时队友写的）：记下，没挂着；名字没查到的沿用本机记着的", async () => {
    const r = await rig();
    try {
      await r.store.observe({ snapshot: snapshotWith([ROOT]), links: [keptLink()], metas: quoting });
      await r.store.parked({ computerId: "h1", cloudWorkspaceId: CLOUD_WS, linkId: LINK, owner: ME }, [{ ...ROOT, from: { id: SAM, name: null } }, REPLY]);
      const list = await r.store.list(REFERRED);
      assert.deepEqual(list.map((e) => [e.note.id, e.attached, e.note.from.name]), [
        [ROOT.id, false, "Sam Lee"],
        [REPLY.id, false, "jordan"],
      ]);
    } finally {
      await r.cleanup();
    }
  });

  test("没挂着的串在本机标完成：记下谁、何时；放回时带上这个状态；挂着的串本机不改", async () => {
    const r = await rig();
    try {
      await r.store.observe({ snapshot: snapshotWith([ROOT, REPLY]), links: [keptLink()], metas: quoting });
      assert.deepEqual(await r.store.mark({ sessionId: REFERRED, thread: ROOT.id, state: "done" }), { ok: false, failure: "not-found" });
      await r.store.observe({ snapshot: snapshotWith([]), links: [keptLink()], metas: notQuoting });
      r.tick(500);
      assert.deepEqual(await r.store.mark({ sessionId: REFERRED, thread: ROOT.id, state: "done" }), { ok: true });
      const list = await r.store.list(REFERRED);
      assert.deepEqual(list.map((e) => [e.note.state, e.note.doneBy?.id, e.note.doneAt]), [
        ["done", ME, 1500],
        ["done", ME, 1500],
      ]);
      assert.deepEqual(await r.store.restoreStates({ computerId: "h1", cloudWorkspaceId: CLOUD_WS }, [REFERRED]), [{ thread: ROOT.id, state: "done" }]);
      assert.deepEqual(await r.store.restoreStates({ computerId: "h2", cloudWorkspaceId: CLOUD_WS }, [REFERRED]), []);
      assert.deepEqual(await r.reopen().restoreStates({ computerId: "h1", cloudWorkspaceId: CLOUD_WS }, [REFERRED]), [{ thread: ROOT.id, state: "done" }], "重启之后还记得");
    } finally {
      await r.cleanup();
    }
  });

  test("又传上来、助手放回了（快照里又有了，可能挂在新关联下）：记回挂着，本机改过的状态不再带", async () => {
    const r = await rig();
    try {
      await r.store.observe({ snapshot: snapshotWith([ROOT]), links: [keptLink()], metas: quoting });
      await r.store.observe({ snapshot: snapshotWith([]), links: [], metas: quoting });
      await r.store.mark({ sessionId: REFERRED, thread: ROOT.id, state: "done" });
      const back = { ...ROOT, link: NEW_LINK, state: "done" as const, doneBy: { id: ME, name: "Alex Lin" }, doneAt: 5 };
      await r.store.observe({ snapshot: snapshotWith([back]), links: [keptLink({ linkId: NEW_LINK })], metas: quoting });
      const list = await r.store.list(REFERRED);
      assert.deepEqual(list.map((e) => [e.attached, e.linkId]), [[true, NEW_LINK]]);
      assert.deepEqual(await r.store.restoreStates({ computerId: "h1", cloudWorkspaceId: CLOUD_WS }, [REFERRED]), []);
    } finally {
      await r.cleanup();
    }
  });

  test("又引用上、助手还没放回（快照里副本那边还没有这串）：本机标的完成还记着，放回时照样带上", async () => {
    const r = await rig();
    try {
      await r.store.observe({ snapshot: snapshotWith([ROOT, REPLY]), links: [keptLink()], metas: quoting });
      await r.store.observe({ snapshot: snapshotWith([]), links: [keptLink()], metas: notQuoting });
      await r.store.mark({ sessionId: REFERRED, thread: ROOT.id, state: "done" });
      await r.store.observe({ snapshot: snapshotWith([]), links: [keptLink()], metas: quoting });
      await r.store.observe({ snapshot: snapshotWith([note({ id: "00000000000000c1" })]), links: [keptLink()], metas: quoting });
      assert.deepEqual(await r.store.restoreStates({ computerId: "h1", cloudWorkspaceId: CLOUD_WS }, [REFERRED]), [{ thread: ROOT.id, state: "done" }]);
      assert.deepEqual((await r.store.list(REFERRED)).filter((e) => e.note.id !== "00000000000000c1").map((e) => [e.attached, e.note.state]), [
        [false, "done"],
        [false, "done"],
      ]);
    } finally {
      await r.cleanup();
    }
  });

  test("文件坏了：当空的；坏条目丢掉，好的留着", async () => {
    const r = await rig();
    try {
      await writeFile(r.path, "{not json");
      assert.deepEqual(await r.reopen().list(REFERRED), []);
      await r.store.observe({ snapshot: snapshotWith([ROOT]), links: [keptLink()], metas: quoting });
      const raw = JSON.parse(await readFile(r.path, "utf8")) as { entries: unknown[] };
      raw.entries.push({ computerId: "h1", note: { id: "zz" } });
      await writeFile(r.path, JSON.stringify(raw));
      assert.deepEqual((await r.reopen().list(REFERRED)).map((e) => e.note.id), [ROOT.id]);
    } finally {
      await r.cleanup();
    }
  });
});

describe("经引用会话的评论：引用者单独共享 + 所在工作区共享、通往同一处", () => {
  const SINGLE = "lk-2222222222222222";
  const single = keptLink({ localWorkspaceId: sessionLinkKey(REFERRER), linkId: SINGLE });
  const onSingle = (over: Partial<RemoteNote> = {}) => note({ link: SINGLE, ...over });

  test("副本只在单独共享的那条：那里的串记下、挂着，再看一次也不变；队友撤回了才删（两条关联先后不论）", async () => {
    for (const links of [[keptLink(), single], [single, keptLink()]]) {
      const r = await rig();
      try {
        const root = onSingle();
        const reply = onSingle({ id: "00000000000000a2", from: { id: JORDAN, name: "jordan" }, thread: root.id, re: root.id, at: 20 });
        await r.store.observe({ snapshot: snapshotWith([root, reply]), links, metas: quoting });
        await r.store.observe({ snapshot: snapshotWith([root, reply]), links, metas: quoting });
        const list = await r.store.list(REFERRED);
        assert.deepEqual(list.map((entry) => [entry.note.id, entry.linkId, entry.attached]), [[root.id, SINGLE, true], [reply.id, SINGLE, true]]);
        await r.store.observe({ snapshot: snapshotWith([root]), links, metas: quoting });
        assert.deepEqual((await r.store.list(REFERRED)).map((entry) => entry.note.id), [root.id]);
      } finally {
        await r.cleanup();
      }
    }
  });
});
