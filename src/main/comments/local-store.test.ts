import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NoteAnchor } from "../../shared/remote-notes.ts";
import type { LocalComment } from "../../shared/local-comments.ts";
import { LocalCommentStore } from "./local-store.ts";

const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER = "1f8fad5b-d9cb-469f-a165-70867728950e";
const ANCHOR: NoteAnchor = { turn: 2, role: "assistant", text: "去掉 time embedding 那组 FID 涨得最多", before: "", after: "" };

async function withStore(run: (store: LocalCommentStore, path: string, changed: string[]) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-local-comments-"));
  const path = join(dir, "local-comments.json");
  const changed: string[] = [];
  let clock = 100;
  try {
    await run(new LocalCommentStore(path, (id) => changed.push(id), () => (clock += 10)), path, changed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const copy = (over: Partial<LocalComment>): LocalComment => ({
  id: "00000000000000aa",
  sessionId: SESSION,
  by: { name: "Sam Lee" },
  text: "抄来的",
  at: 5,
  anchor: ANCHOR,
  state: "open",
  doneAt: null,
  ...over,
});

describe("只有我看得到的评论：存在这台电脑上", () => {
  test("写了就在，文件 0600；重开读得回来；改了通知那条会话", async () => {
    await withStore(async (store, path, changed) => {
      assert.deepEqual(await store.post({ sessionId: SESSION, text: "  先记一笔  ", anchor: ANCHOR }), { ok: true });
      const [first] = await store.list(SESSION);
      assert.equal(first?.text, "先记一笔");
      assert.equal(first?.by, null);
      assert.match(first?.id ?? "", /^[0-9a-f]{16}$/);
      if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.deepEqual(changed, [SESSION]);
      const reopened = new LocalCommentStore(path);
      assert.deepEqual(await reopened.list(SESSION), [first]);
      assert.deepEqual(await reopened.list(OTHER), []);
    });
  });

  test("回复：抄第一条的锚；串不在、已完成、re 不是这一串的都拒", async () => {
    await withStore(async (store) => {
      await store.post({ sessionId: SESSION, text: "第一条", anchor: ANCHOR });
      const [root] = await store.list(SESSION);
      const thread = root?.id ?? "";
      assert.deepEqual(await store.post({ sessionId: SESSION, text: "回复", thread, re: thread }), { ok: true });
      const reply = (await store.list(SESSION))[1];
      assert.equal(reply?.thread, thread);
      assert.equal(reply?.re, thread);
      assert.deepEqual(reply?.anchor, ANCHOR);
      assert.deepEqual(await store.post({ sessionId: SESSION, text: "x", thread: "ffffffffffffffff" }), { ok: false, failure: "thread-gone" });
      assert.deepEqual(await store.post({ sessionId: OTHER, text: "x", thread }), { ok: false, failure: "thread-gone" });
      assert.deepEqual(await store.post({ sessionId: SESSION, text: "x", thread, re: "ffffffffffffffff" }), { ok: false, failure: "not-found" });
      await store.mark({ sessionId: SESSION, thread, state: "done" });
      assert.deepEqual(await store.post({ sessionId: SESSION, text: "x", thread }), { ok: false, failure: "thread-done" });
    });
  });

  test("标完成 / 重新打开整串一起变；撤回只撤我写的，抄来的别人那条不能撤", async () => {
    await withStore(async (store) => {
      await store.post({ sessionId: SESSION, text: "第一条", anchor: ANCHOR });
      const thread = (await store.list(SESSION))[0]?.id ?? "";
      await store.post({ sessionId: SESSION, text: "回复", thread });
      await store.mark({ sessionId: SESSION, thread, state: "done" });
      assert.deepEqual((await store.list(SESSION)).map((item) => item.state), ["done", "done"]);
      await store.mark({ sessionId: SESSION, thread, state: "open" });
      assert.deepEqual((await store.list(SESSION)).map((item) => [item.state, item.doneAt]), [
        ["open", null],
        ["open", null],
      ]);
      assert.deepEqual(await store.mark({ sessionId: SESSION, thread: "ffffffffffffffff", state: "done" }), { ok: false, failure: "not-found" });
      await store.keep([copy({})]);
      assert.deepEqual(await store.retract({ sessionId: SESSION, id: "00000000000000aa" }), { ok: false, failure: "not-allowed" });
      assert.deepEqual(await store.retract({ sessionId: SESSION, id: thread }), { ok: true });
      assert.deepEqual((await store.list(SESSION)).map((item) => item.text), ["抄来的", "回复"]);
    });
  });

  test("共享时传上去的：我开的串里我写的；别人开的串（抄来的）连我的回复都留在本机", async () => {
    await withStore(async (store) => {
      await store.post({ sessionId: SESSION, text: "我开的", anchor: ANCHOR });
      const mine = (await store.list(SESSION))[0]?.id ?? "";
      await store.post({ sessionId: SESSION, text: "我回我自己", thread: mine });
      await store.keep([copy({ id: "00000000000000bb", at: 1 })]);
      await store.post({ sessionId: SESSION, text: "我回 Sam", thread: "00000000000000bb" });
      await store.post({ sessionId: OTHER, text: "另一条会话", anchor: ANCHOR });
      const up = await store.uploadable(new Set([SESSION]));
      assert.deepEqual(up.map((item) => item.text), ["我开的", "我回我自己"]);
      assert.equal(await store.count(new Set([SESSION, OTHER])), 3);
      await store.remove(new Set(up.map((item) => item.id)));
      assert.deepEqual((await store.list(SESSION)).map((item) => item.text), ["抄来的", "我回 Sam"]);
    });
  });

  test("我开的串里抄回来的队友回复：不当成我的再传上去", async () => {
    await withStore(async (store) => {
      await store.post({ sessionId: SESSION, text: "我开的", anchor: ANCHOR });
      const mine = (await store.list(SESSION))[0]?.id ?? "";
      await store.keep([copy({ id: "00000000000000dd", thread: mine, re: mine, text: "Sam 的回复", at: 500 })]);
      assert.deepEqual((await store.uploadable(new Set([SESSION]))).map((item) => item.text), ["我开的"]);
      assert.equal(await store.count(new Set([SESSION])), 1);
    });
  });

  test("每条会话到上限就不收新的，别的会话照收", async () => {
    await withStore(async (store, path) => {
      const items = Array.from({ length: 2000 }, (_, index) => copy({ id: index.toString(16).padStart(16, "0"), by: null, at: index }));
      await writeFile(path, JSON.stringify({ version: 1, items }));
      const full = new LocalCommentStore(path);
      assert.equal((await full.list(SESSION)).length, 2000);
      assert.deepEqual(await full.post({ sessionId: SESSION, text: "第 2001 条", anchor: ANCHOR }), { ok: false, failure: "not-allowed" });
      assert.equal((await full.list(SESSION)).length, 2000);
      assert.deepEqual(await full.post({ sessionId: OTHER, text: "别的会话", anchor: ANCHOR }), { ok: true });
    });
  });

  test("写盘失败：内存照旧是盘上那一份、回的确认里没有它；再收一次照样去写，写成了才确认", async () => {
    await withStore(async (store, path) => {
      assert.deepEqual([...(await store.keep([copy({ id: "00000000000000a1" })]))], ["00000000000000a1"]);
      await rm(path);
      await mkdir(path);
      await assert.rejects(store.keep([copy({})]));
      assert.deepEqual((await store.list(SESSION)).map((item) => item.id), ["00000000000000a1"], "写不成的那条不在内存里");
      await assert.rejects(store.keep([copy({})]), "内存里没有它：重试照样去写，不当成已经收下");
      await assert.rejects(store.post({ sessionId: SESSION, text: "写不进去", anchor: ANCHOR }));
      assert.equal((await store.list(SESSION)).length, 1);
      await rm(path, { recursive: true });
      const kept = await store.keep([copy({}), copy({ id: "00000000000000a1" })]);
      assert.deepEqual([...kept].sort(), ["00000000000000a1", "00000000000000aa"]);
      assert.deepEqual((await new LocalCommentStore(path).list(SESSION)).map((item) => item.id).sort(), ["00000000000000a1", "00000000000000aa"]);
    });
  });

  test("内存里有、盘上没有（文件被换掉、删掉、坏了）：再收一次就写回去，写成了才确认，不用重启", async () => {
    await withStore(async (store, path) => {
      await store.keep([copy({})]);
      await writeFile(path, JSON.stringify({ version: 1, items: [] }));
      assert.deepEqual([...(await store.keep([copy({})]))], ["00000000000000aa"], "盘上那份被换掉了：照内存写回");
      assert.deepEqual((await new LocalCommentStore(path).list(SESSION)).map((item) => item.id), ["00000000000000aa"]);
      await rm(path);
      assert.deepEqual([...(await store.keep([copy({})]))], ["00000000000000aa"], "文件没了：写回");
      await writeFile(path, "{坏了");
      assert.deepEqual([...(await store.keep([copy({})]))], ["00000000000000aa"], "坏了：原件留在旁边，照内存写回");
      assert.deepEqual((await new LocalCommentStore(path).list(SESSION)).map((item) => item.id), ["00000000000000aa"]);
    });
  });

  test("盘上缺、这次又写不进去：不确认；写得进去的那一次才确认", async () => {
    await withStore(async (store, path) => {
      await store.keep([copy({})]);
      await rm(path);
      await mkdir(path);
      await assert.rejects(store.keep([copy({})]), "读不出盘上那份：不写、不确认");
      await rm(path, { recursive: true });
      assert.deepEqual([...(await store.keep([copy({})]))], ["00000000000000aa"]);
    });
  });

  test("写下去、读回来没有的（这份读不回来）不确认", async () => {
    await withStore(async (store) => {
      assert.deepEqual([...(await store.keep([copy({ id: "00000000000000bb", text: "\u0000" }), copy({})]))], ["00000000000000aa"]);
      assert.deepEqual([...(await store.keep([copy({ id: "00000000000000bb", text: "\u0000" })]))], []);
    });
  });

  test("盘上都在：不重写", async () => {
    await withStore(async (store, _path, changed) => {
      await store.keep([copy({})]);
      changed.length = 0;
      assert.deepEqual([...(await store.keep([copy({})]))], ["00000000000000aa"]);
      assert.deepEqual(changed, [], "没写就不通知");
    });
  });

  test("并发的几次改动不互相盖掉", async () => {
    await withStore(async (store, path) => {
      await Promise.all([
        store.post({ sessionId: SESSION, text: "一", anchor: ANCHOR }),
        store.keep([copy({})]),
        store.post({ sessionId: SESSION, text: "二", anchor: ANCHOR }),
      ]);
      assert.equal((await new LocalCommentStore(path).list(SESSION)).length, 3);
    });
  });

  test("抄回来的同一条不收两遍；文件坏了当空的，不抛", async () => {
    await withStore(async (store, path) => {
      await store.keep([copy({}), copy({})]);
      await store.keep([copy({ text: "又一遍" })]);
      assert.deepEqual((await store.list(SESSION)).map((item) => item.text), ["抄来的"]);
      await writeFile(path, "{坏了");
      assert.deepEqual(await new LocalCommentStore(path).list(SESSION), []);
      await writeFile(path, JSON.stringify({ items: [copy({ id: "x" }), copy({ text: "\u0000" }), copy({ id: "00000000000000cc" })] }));
      assert.deepEqual((await new LocalCommentStore(path).list(SESSION)).map((item) => item.id), ["00000000000000cc"]);
      assert.equal(JSON.parse(await readFile(path, "utf8")).items.length, 3);
    });
  });
});
