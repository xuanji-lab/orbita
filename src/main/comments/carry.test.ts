import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalComment } from "../../shared/local-comments.ts";
import type { NoteAnchor, RemoteNote } from "../../shared/remote-notes.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { sessionLinkKey } from "../../shared/cloud-mirror.ts";
import { CommentCarry, keepTakenBack, localCopyOf, type CarryRemote } from "./carry.ts";
import { LocalCommentStore } from "./local-store.ts";
import { readSourceAsync } from "../../shared/source-text.test-util.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const WS = "local-ws-1";
const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const KEPT = "1f8fad5b-d9cb-469f-a165-70867728950e";
const LINK = "lk-0123456789abcdef";
const ANCHOR: NoteAnchor = { turn: 1, role: "assistant", text: "表放在 tables/ablation.md", before: "", after: "" };

const meta = (id: string, over: Partial<SessionMeta> = {}): SessionMeta =>
  ({ id, title: "t", workspaceId: WS, createdAt: 1, updatedAt: 1, archived: false, ...over }) as SessionMeta;

const note = (over: Partial<RemoteNote>): RemoteNote => ({
  id: "00000000000000a1",
  from: { id: SAM, name: "Sam Lee" },
  to: { id: ME, name: "Alex Lin" },
  text: "去掉自注意力那组也写上",
  at: 10,
  about: SESSION,
  state: "open",
  doneBy: null,
  doneAt: null,
  seen: false,
  anchor: ANCHOR,
  link: "lk-0123456789abcdef",
  ...over,
});

async function rig(remote: Partial<CarryRemote>, metas: SessionMeta[]) {
  const dir = await mkdtemp(join(tmpdir(), "orbita-carry-"));
  const store = new LocalCommentStore(join(dir, "c.json"));
  const uploads: LocalComment[][] = [];
  const dropped: (ReadonlySet<string> | null)[] = [];
  const carry = new CommentCarry({
    store,
    remote: {
      commentsOf: async () => null,
      upload: async (_ws, entries) => {
        uploads.push([...entries]);
        return true;
      },
      dropped: (_ws, sids) => dropped.push(sids),
      links: async () => [{ localWorkspaceId: WS, linkId: LINK, computerId: "c-gpu", cloudWorkspaceId: "ws-0123456789ab", pendingUnlink: false }],
      ...remote,
    },
    sessions: async () => metas,
    meta: async (id) => metas.find((m) => m.id === id) ?? null,
  });
  return { store, carry, uploads, dropped, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe("评论跟着会话走", () => {
  test("localCopyOf：我写的 by 是 null；别人写的记下名字；不带锚的留言不抄", () => {
    assert.equal(localCopyOf(note({ from: { id: ME, name: "Alex Lin" } }), ME)?.by, null);
    assert.deepEqual(localCopyOf(note({}), ME)?.by, { name: "Sam Lee" });
    assert.equal(localCopyOf(note({ anchor: undefined }), ME), null);
    const reply = localCopyOf(note({ id: "00000000000000a2", thread: "00000000000000a1", re: "00000000000000a1", state: "done", doneAt: 20 }), ME);
    assert.deepEqual([reply?.thread, reply?.re, reply?.state, reply?.doneAt], ["00000000000000a1", "00000000000000a1", "done", 20]);
  });

  test("收回本机（留在本地）：先把互联电脑上那条的评论抄回来，之后我还看得到；告诉远端可以删了", async () => {
    let asked: ReadonlySet<string> | null = null;
    const { store, carry, dropped, cleanup } = await rig(
      {
        commentsOf: async (_ws, sids) => {
          asked = sids;
          return { me: ME, notes: [note({}), note({ id: "00000000000000a2", from: { id: ME, name: "Alex Lin" }, thread: "00000000000000a1" })] };
        },
      },
      [meta(SESSION)],
    );
    try {
      await carry.keepLocalChanging(SESSION, true, "before");
      assert.deepEqual([...(asked ?? [])], [SESSION]);
      const kept = await store.list(SESSION);
      assert.deepEqual(kept.map((item) => [item.id, item.by]), [
        ["00000000000000a1", { name: "Sam Lee" }],
        ["00000000000000a2", null],
      ]);
      assert.deepEqual(dropped.map((sids) => [...(sids ?? [])]), [[SESSION]]);
      await carry.keepLocalChanging(SESSION, true, "after");
      assert.equal((await store.list(SESSION)).length, 2, "之后那一拍不再抄");
    } finally {
      await cleanup();
    }
  });

  test("共享这条：本机我开的串传上去，传上去了本机删；留在本地的、没共享的工作区不传", async () => {
    const { store, carry, uploads, cleanup } = await rig({}, [meta(SESSION), meta(KEPT, { keepLocal: true })]);
    try {
      await store.post({ sessionId: SESSION, text: "我的批注", anchor: ANCHOR });
      await store.post({ sessionId: KEPT, text: "留在本地的", anchor: ANCHOR });
      assert.equal(await carry.share(WS, null), 1);
      assert.deepEqual(uploads.map((batch) => batch.map((item) => item.text)), [["我的批注"]]);
      assert.deepEqual(await store.list(SESSION), []);
      assert.equal((await store.list(KEPT)).length, 1);
      assert.equal(await carry.share("another-ws", null), 0);
    } finally {
      await cleanup();
    }
  });

  test("聊天放进共享工作区：之后把本机的传上去；拿出来之前把那边的抄回本机", async () => {
    const CHAT = "3f8fad5b-d9cb-469f-a165-70867728950e";
    const metas = [meta(CHAT, { kind: "chat", workspaceId: null })];
    let asked: string | null = null;
    const { store, carry, uploads, cleanup } = await rig(
      {
        commentsOf: async (ws) => {
          asked = ws;
          return { me: ME, notes: [note({ about: CHAT })] };
        },
      },
      metas,
    );
    try {
      await store.post({ sessionId: CHAT, text: "聊天上的批注", anchor: ANCHOR });
      metas[0] = meta(CHAT, { kind: "chat", workspaceId: null, sharedTo: { workspaceId: WS, linkId: LINK } });
      await carry.chatShareChanging(CHAT, WS, "after");
      assert.deepEqual(uploads.map((batch) => batch.map((item) => item.text)), [["聊天上的批注"]]);
      await carry.chatShareChanging(CHAT, null, "before");
      assert.equal(asked, WS);
      assert.deepEqual((await store.list(CHAT)).map((item) => item.by), [{ name: "Sam Lee" }]);
    } finally {
      await cleanup();
    }
  });

  test("关联换了（不是聊天记下的那一次）：聊天的不传", async () => {
    const CHAT = "3f8fad5b-d9cb-469f-a165-70867728950e";
    const { store, carry, uploads, cleanup } = await rig({}, [meta(CHAT, { kind: "chat", workspaceId: null, sharedTo: { workspaceId: WS, linkId: "lk-ffffffffffffffff" } })]);
    try {
      await store.post({ sessionId: CHAT, text: "聊天上的批注", anchor: ANCHOR });
      assert.equal(await carry.share(WS, null), 0);
      assert.deepEqual(uploads, []);
    } finally {
      await cleanup();
    }
  });

  test("只共享这一条：只传这一条的评论，同工作区别的会话的留在本机", async () => {
    const OTHER = "2f8fad5b-d9cb-469f-a165-70867728950e";
    const { store, carry, uploads, cleanup } = await rig({}, [meta(SESSION), meta(OTHER)]);
    try {
      await store.post({ sessionId: SESSION, text: "这一条的", anchor: ANCHOR });
      await store.post({ sessionId: OTHER, text: "另一条的", anchor: ANCHOR });
      assert.equal(await carry.share(WS, [SESSION]), 1);
      assert.deepEqual(uploads.map((batch) => batch.map((item) => item.sessionId)), [[SESSION]]);
      assert.equal((await store.list(OTHER)).length, 1);
    } finally {
      await cleanup();
    }
  });

  test("单独共享 + 所在工作区共享、通往同一个共享工作区：副本只在单独共享的那条，评论传到那里、从那里抄回", async () => {
    const SINGLE = "lk-00000000000000aa";
    const place = { computerId: "c-gpu", cloudWorkspaceId: "ws-0123456789ab", pendingUnlink: false };
    const links = [
      { localWorkspaceId: WS, linkId: LINK, ...place },
      { localWorkspaceId: sessionLinkKey(SESSION), linkId: SINGLE, ...place },
    ];
    const sent: string[] = [];
    const asked: string[] = [];
    const metas = [meta(SESSION)];
    const { store, carry, cleanup } = await rig(
      {
        links: async () => links,
        upload: async (ws) => {
          sent.push(ws);
          return true;
        },
        commentsOf: async (ws) => {
          asked.push(ws);
          return { me: ME, notes: [note({ link: ws === WS ? LINK : SINGLE })] };
        },
      },
      metas,
    );
    try {
      await store.post({ sessionId: SESSION, text: "我的批注", anchor: ANCHOR });
      assert.equal(await carry.share(WS, [SESSION]), 0, "工作区那条下没有它的副本");
      await carry.keepLocalChanging(SESSION, false, "after");
      assert.deepEqual(sent, [sessionLinkKey(SESSION)]);
      await carry.keepLocalChanging(SESSION, true, "before");
      assert.deepEqual(asked, [sessionLinkKey(SESSION)]);
      assert.deepEqual((await store.list(SESSION)).map((item) => item.id), ["00000000000000a1"]);
    } finally {
      await cleanup();
    }
  });

  test("副本在两处（通往不同的共享工作区）：改回不留在本地时本机的不替主人挑一处传", async () => {
    const links = [
      { localWorkspaceId: WS, linkId: LINK, computerId: "c-gpu", cloudWorkspaceId: "ws-0123456789ab", pendingUnlink: false },
      { localWorkspaceId: sessionLinkKey(SESSION), linkId: "lk-00000000000000aa", computerId: "c-gpu", cloudWorkspaceId: "ws-ffffffffffff", pendingUnlink: false },
    ];
    const { store, carry, uploads, cleanup } = await rig({ links: async () => links }, [meta(SESSION)]);
    try {
      await store.post({ sessionId: SESSION, text: "我的批注", anchor: ANCHOR });
      await carry.keepLocalChanging(SESSION, false, "after");
      assert.deepEqual(uploads, []);
      assert.equal((await store.list(SESSION)).length, 1);
    } finally {
      await cleanup();
    }
  });

  test("传不上去（连不上、助手拒了）：本机那份留着", async () => {
    const { store, carry, cleanup } = await rig({ upload: async () => false }, [meta(SESSION)]);
    try {
      await store.post({ sessionId: SESSION, text: "我的批注", anchor: ANCHOR });
      assert.equal(await carry.share(WS, [SESSION]), 0);
      assert.equal((await store.list(SESSION)).length, 1);
    } finally {
      await cleanup();
    }
  });

  test("没共享（远端没有这个工作区）：收回什么都不做", async () => {
    const { store, carry, dropped, cleanup } = await rig({}, [meta(SESSION)]);
    try {
      assert.equal(await carry.takeBack(WS, null), 0);
      assert.deepEqual(await store.list(SESSION), []);
      assert.deepEqual(dropped, []);
    } finally {
      await cleanup();
    }
  });

  test("停止共享：经引用开给队友的会话（不在这个工作区里）上的评论不抄进本机私人评论，它们由 kept-store 留着", async () => {
    const REFERRED = "2f8fad5b-d9cb-469f-a165-70867728950e";
    const { store, carry, cleanup } = await rig(
      { commentsOf: async () => ({ me: ME, notes: [note({}), note({ id: "00000000000000b1", about: REFERRED })] }) },
      [meta(SESSION), meta(REFERRED, { workspaceId: "local-ws-private" })],
    );
    try {
      assert.equal(await carry.takeBack(WS, null), 1);
      assert.deepEqual((await store.list(SESSION)).map((c) => c.id), ["00000000000000a1"]);
      assert.deepEqual(await store.list(REFERRED), []);
    } finally {
      await cleanup();
    }
  });
});

describe("改动之前从副本真在的每一处抄回（chatShareChanging / keepLocalChanging 都问 copyLinksOf）", () => {
  const CHAT = "3f8fad5b-d9cb-469f-a165-70867728950e";
  const SINGLE = "lk-00000000000000aa";
  const WS2 = "local-ws-2";
  const LINK2 = "lk-00000000000000cc";
  const at = (localWorkspaceId: string, linkId: string, cloudWorkspaceId: string) => ({ localWorkspaceId, linkId, computerId: "c-gpu", cloudWorkspaceId, pendingUnlink: false });
  const linkOfKey = new Map<string, string>([[WS, LINK], [sessionLinkKey(CHAT), SINGLE], [sessionLinkKey(SESSION), SINGLE], [WS2, LINK2]]);

  async function chatRig(links: ReturnType<typeof at>[], metas: SessionMeta[]) {
    const asked: string[] = [];
    const r = await rig(
      {
        links: async () => links,
        commentsOf: async (ws) => {
          asked.push(ws);
          const link = linkOfKey.get(ws);
          return link === undefined ? null : { me: ME, notes: [note({ id: `00000000000000${link.slice(-2)}`, about: metas[0]?.id ?? null, link })] };
        },
      },
      metas,
    );
    return { ...r, asked };
  }

  test("聊天放在 W、又单独共享到同一处（副本只在单独那条）：拿出来之前从单独那条抄回；改之前与改之后都只抄一次", async () => {
    const chat = meta(CHAT, { kind: "chat", workspaceId: null, sharedTo: { workspaceId: WS, linkId: LINK } });
    for (const links of [[at(WS, LINK, "ws-0123456789ab"), at(sessionLinkKey(CHAT), SINGLE, "ws-0123456789ab")], [at(sessionLinkKey(CHAT), SINGLE, "ws-0123456789ab"), at(WS, LINK, "ws-0123456789ab")]]) {
      const { store, carry, asked, cleanup } = await chatRig(links, [chat]);
      try {
        await carry.chatShareChanging(CHAT, null, "before");
        assert.deepEqual(asked, [sessionLinkKey(CHAT)]);
        assert.deepEqual((await store.list(CHAT)).map((item) => item.id), ["00000000000000aa"]);
      } finally {
        await cleanup();
      }
    }
  });

  test("聊天放在 W、又单独共享到另一处（两份）：拿出来之前两处都抄回", async () => {
    const chat = meta(CHAT, { kind: "chat", workspaceId: null, sharedTo: { workspaceId: WS, linkId: LINK } });
    const { store, carry, asked, cleanup } = await chatRig([at(WS, LINK, "ws-0123456789ab"), at(sessionLinkKey(CHAT), SINGLE, "ws-ffffffffffff")], [chat]);
    try {
      await carry.chatShareChanging(CHAT, null, "before");
      assert.deepEqual(asked.sort(), [sessionLinkKey(CHAT), WS].sort());
      assert.deepEqual((await store.list(CHAT)).map((item) => item.id).sort(), ["00000000000000aa", "00000000000000ef"]);
    } finally {
      await cleanup();
    }
  });

  test("聊天从 W 换到 W2、单独共享的那份还在：只从 W 抄回，单独那份不抄（抄了本机与那边各一份）", async () => {
    const chat = meta(CHAT, { kind: "chat", workspaceId: null, sharedTo: { workspaceId: WS, linkId: LINK } });
    const { store, carry, asked, cleanup } = await chatRig(
      [at(WS, LINK, "ws-0123456789ab"), at(sessionLinkKey(CHAT), SINGLE, "ws-ffffffffffff"), at(WS2, LINK2, "ws-eeeeeeeeeeee")],
      [chat],
    );
    try {
      await carry.chatShareChanging(CHAT, WS2, "before");
      assert.deepEqual(asked, [WS]);
      assert.deepEqual((await store.list(CHAT)).map((item) => item.id), ["00000000000000ef"]);
      await carry.chatShareChanging(CHAT, WS, "before");
      assert.deepEqual(asked, [WS], "放回原处什么都不抄");
    } finally {
      await cleanup();
    }
  });

  test("任务单独共享 + 所在工作区共享到两处：留在本地之前两处都抄回", async () => {
    const { store, carry, asked, cleanup } = await chatRig([at(WS, LINK, "ws-0123456789ab"), at(sessionLinkKey(SESSION), SINGLE, "ws-ffffffffffff")], [meta(SESSION)]);
    try {
      await carry.keepLocalChanging(SESSION, true, "before");
      assert.deepEqual(asked.sort(), [sessionLinkKey(SESSION), WS].sort());
      assert.equal((await store.list(SESSION)).length, 2);
    } finally {
      await cleanup();
    }
  });
});

describe("keepTakenBack：删副本前助手回的评论存进本机", () => {
  const CLOUD_WS = "ws-0123456789ab";
  const raw = (over: Record<string, unknown>): Record<string, unknown> => ({
    id: "00000000000000b1",
    ws: CLOUD_WS,
    from: SAM,
    to: ME,
    text: "第三组也跑一下",
    about: SESSION,
    at: 20,
    state: "open",
    doneBy: null,
    doneAt: null,
    anchor: ANCHOR,
    link: LINK,
    ...over,
  });
  const link = { cloudWorkspaceId: CLOUD_WS, ownerId: ME };
  const snapshot = {
    workspaces: [{ id: CLOUD_WS, notes: { items: [note({ id: "00000000000000c1", from: { id: "c".repeat(32), name: "Jordan Wu" } })], truncated: false, people: [{ id: SAM, name: "Sam Lee" }] } }],
  } as unknown as Parameters<typeof keepTakenBack>[3];

  test("我写的存成我的；别人写的记下名字（名册里的，与快照里署过名的已移除的人）；串与完成状态照抄", async () => {
    const { store, cleanup } = await rig({}, [meta(SESSION)]);
    try {
      const notes = [
        raw({}),
        raw({ id: "00000000000000b2", from: ME, to: SAM, thread: "00000000000000b1", re: "00000000000000b1", at: 21 }),
        raw({ id: "00000000000000b3", from: "c".repeat(32), at: 22, state: "done", doneBy: ME, doneAt: 30 }),
      ];
      await keepTakenBack(store, notes, link, snapshot);
      const kept = await store.list(SESSION);
      assert.deepEqual(
        kept.map((entry) => [entry.id, entry.by?.name ?? null, entry.thread ?? null, entry.state]),
        [
          ["00000000000000b1", "Sam Lee", null, "open"],
          ["00000000000000b2", null, "00000000000000b1", "open"],
          ["00000000000000b3", "Jordan Wu", null, "done"],
        ],
      );
      await keepTakenBack(store, notes, link, null);
      assert.equal((await store.list(SESSION)).length, 3, "同一个 id 不重复收");
    } finally {
      await cleanup();
    }
  });

  test("有一条抄不成本机的样子（没有锚 / 坏了）：抛，一条都不存——删副本的那一步因此不做", async () => {
    const { store, cleanup } = await rig({}, [meta(SESSION)]);
    try {
      await assert.rejects(keepTakenBack(store, [raw({}), raw({ id: "00000000000000b2", anchor: undefined })], link, snapshot), /1 of 2 comments/);
      await assert.rejects(keepTakenBack(store, [raw({ id: "nope" })], link, snapshot));
      assert.deepEqual(await store.list(SESSION), []);
    } finally {
      await cleanup();
    }
  });

  test("真的 LocalCommentStore：回的是读盘确认的 id——写不进去就抛；内存里有、盘上那份已经没有它：这次写回去再确认（停止共享重试不用重启）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-carry-disk-"));
    const path = join(dir, "c.json");
    try {
      const store = new LocalCommentStore(path);
      assert.deepEqual(await store.list(SESSION), []);
      await mkdir(path);
      await assert.rejects(keepTakenBack(store, [raw({})], link, null));
      await rm(path, { recursive: true });
      assert.deepEqual([...(await keepTakenBack(store, [raw({})], link, null))], ["00000000000000b1"]);
      await writeFile(path, JSON.stringify({ version: 1, items: [] }));
      for (let round = 1; round <= 3; round += 1) {
        await writeFile(path, JSON.stringify({ version: 1, items: [] }));
        assert.deepEqual([...(await keepTakenBack(store, [raw({})], link, null))], ["00000000000000b1"], `第 ${String(round)} 次：内存里有、盘上没有，写回去了才交给助手删`);
        assert.deepEqual((await new LocalCommentStore(path).list(SESSION)).map((item) => item.id), ["00000000000000b1"]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("本机写不进去：抛", async () => {
    const failing = { keep: async () => Promise.reject(new Error("ENOSPC")) };
    await assert.rejects(keepTakenBack(failing, [raw({})], link, null), /ENOSPC/);
  });
});

describe("改动之前抄回只有一处：takeBackLeaving", () => {
  test("carry.ts 里自己调 takeBack 的只有 takeBackLeaving，且它从 copyLinksOf 的那几处抄；不按 sharedTo 自己找关联", async () => {
    const text = await readSourceAsync(new URL("./carry.ts", import.meta.url));
    const calls = [...text.matchAll(/this\.takeBack\(/g)].map((match) => [...text.slice(0, match.index).matchAll(/\n  (?:private )?(?:async )?(\w+)\(/g)].at(-1)?.[1]);
    assert.deepEqual(calls, ["takeBackLeaving"]);
    assert.match(text, /private async takeBackLeaving\([\s\S]{0,400}copyLinksOf\(after, links\)[\s\S]{0,200}for \(const link of copyLinksOf\(meta, links\)\)/);
    assert.doesNotMatch(text, /sharedTo\?\.workspaceId/);
  });
});
