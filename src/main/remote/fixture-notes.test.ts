import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import { commentThreads } from "../../shared/remote-notes.ts";
import { FIXTURE_LOCAL_SESSION, RemoteChatFixture, RemoteNotesFixture, RemoteSetupFixture, remoteFixture } from "./fixture.ts";

// 单独一个文件（单独一个进程）：留言的 fixture 改的是模块里那一份

function generative(): NonNullable<ReturnType<typeof remoteFixture>["workspaces"][number]> {
  const found = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "生成模型");
  assert.ok(found !== undefined && found.me !== null);
  return found;
}

test("满载场景的留言：给我的（关于 Sam Lee 的一条会话）、我给 Sam Lee 的、给所有人的、已完成的、被移除的人写的、别人之间的", () => {
  const ws = generative();
  const me = ws.me;
  const notes = ws.notes.items;
  assert.equal(notes.filter((n) => n.anchor === undefined).length, 6);
  const toMe = notes.find((n) => n.anchor === undefined && n.from.name === "Sam Lee" && n.to !== "everyone" && n.to.id === me && n.state === "open");
  const about = ws.sessions.find((s) => s.id === toMe?.about);
  assert.equal(about?.author?.name, "Sam Lee");
  assert.ok(notes.some((n) => n.from.id === me && n.to !== "everyone" && n.to.name === "Sam Lee"));
  assert.ok(notes.some((n) => n.to === "everyone" && n.from.name === "jordan"));
  assert.ok(notes.some((n) => n.state === "done" && n.doneBy?.id === me));
  // 被移除的人：名字查不到（界面写「未署名」），不是 id
  const removed = notes.find((n) => n.from.name === null);
  assert.ok(removed !== undefined && removed.to === "everyone");
  assert.ok(notes.some((n) => n.from.name === "Sam Lee" && n.to !== "everyone" && n.to.name === "jordan"));
  assert.deepEqual(
    notes.map((n) => n.at),
    [...notes.map((n) => n.at)].sort((a, b) => b - a),
  );
  assert.deepEqual(ws.notes.people.map((p) => p.name).sort(), ["Alex Lin", "jordan", "Sam Lee", "Kai", "Lena", "Theo", "Rui", "阿宁", "一个名字特别长的合成测试队友", "Ines", "Noor"].sort());
  assert.ok(remoteFixture("full", Date.now()).workspaces.filter((w) => w.name !== "生成模型").every((w) => w.notes.items.length === 0));
});

test("满载场景的评论串：两个队友回复的一串、一串已完成、一串原文已不在、Sam Lee 在我会话上开的一串；第一条写给会话主人", () => {
  const ws = generative();
  const me = ws.me;
  const sam = ws.notes.people.find((p) => p.name === "Sam Lee")?.id;
  const nearest = ws.sessions.find((s) => s.author?.id === sam && s.origin === undefined && commentThreads(ws.notes.items, s.id, undefined).length > 0);
  assert.ok(nearest !== undefined);
  const threads = commentThreads(ws.notes.items, nearest.id, undefined);
  assert.equal(threads.length, 3);
  const busy = threads.find((t) => t.entries.length === 4);
  assert.ok(busy !== undefined && busy.root?.from.id === me && busy.root.to !== "everyone" && busy.root.to.id === sam);
  assert.deepEqual(
    busy.entries.map((n) => n.from.name),
    ["Alex Lin", "Sam Lee", "jordan", "Alex Lin"],
  );
  assert.equal(busy.entries.at(-1)?.re, busy.entries[2]?.id, "我那条回复的是 jordan 那一条");
  assert.ok(busy.entries.every((n, i) => i === 0 || n.thread === busy.id));
  const done = threads.find((t) => t.state === "done");
  assert.ok(done !== undefined && done.entries.length === 2 && done.entries.every((n) => n.state === "done"));
  const placed = threads.filter((t) => spoken(ws, nearest.id, t.anchor.turn, t.anchor.role).includes(t.anchor.text));
  assert.equal(placed.length, 2, "两串找得到原文，另一串找不到");
  const mine = ws.sessions.find((s) => s.author?.id === me && s.origin === undefined && commentThreads(ws.notes.items, s.id, undefined).length > 0);
  assert.ok(mine !== undefined);
  const [theirs] = commentThreads(ws.notes.items, mine.id, undefined);
  assert.ok(theirs?.root !== null && theirs?.root.from.name === "Sam Lee" && theirs.root.to !== "everyone" && theirs.root.to.id === me && !theirs.root.seen);
  assert.equal(theirs.entries.length, 2);
  const passage = spoken(ws, mine.id, theirs.anchor.turn, theirs.anchor.role);
  assert.ok(passage.includes(`${theirs.anchor.before}${theirs.anchor.text}${theirs.anchor.after}`));
  assert.equal(ws.notes.items.some((n) => n.about === FIXTURE_LOCAL_SESSION.id), false, "我本机那条没共享：副本上的评论不出现");
});

test("fixture 里发、标、撤回都在内存里改，推一份新快照；拒绝同真实一支", () => {
  const pushed: RemoteSnapshot[] = [];
  const fixture = new RemoteNotesFixture("full", (snapshot) => pushed.push(snapshot));
  const ws = generative();
  const me = ws.me ?? "";
  const sam = ws.notes.people.find((p) => p.name === "Sam Lee")?.id ?? "";
  const jordan = ws.notes.people.find((p) => p.name === "jordan")?.id ?? "";
  const base = { host: ws.host, workspaceId: ws.id, to: sam, text: "新留言", about: null };
  const failure = (r: { ok: boolean; failure?: string }): string => (r.ok ? "ok" : (r.failure ?? ""));

  assert.equal(failure(fixture.post({ ...base, to: me })), "invalid");
  assert.equal(failure(fixture.post({ ...base, to: "f".repeat(32) })), "unknown-recipient");
  assert.equal(failure(fixture.post({ ...base, about: "11111111-1111-4111-8111-111111111111" })), "invalid");
  assert.equal(failure(fixture.post({ ...base, workspaceId: "ws-ffffffffffff" })), "unknown-workspace");
  assert.equal(pushed.length, 0);
  assert.equal(failure(fixture.post(base)), "ok");
  assert.equal(pushed.length, 1);
  const mine = generative().notes.items.find((n) => n.text === "新留言");
  assert.ok(mine !== undefined && mine.from.id === me);

  const between = generative().notes.items.find((n) => n.from.id === sam && n.to !== "everyone" && n.to.id === jordan);
  assert.ok(between !== undefined);
  const update = (noteId: string, action: "done" | "reopen" | "retract"): string => failure(fixture.update({ host: ws.host, workspaceId: ws.id, noteId, action }));
  assert.equal(update(between.id, "done"), "not-allowed");
  assert.equal(update(between.id, "retract"), "not-allowed");
  const toMe = generative().notes.items.find((n) => n.anchor === undefined && n.to !== "everyone" && n.to.id === me && n.state === "open");
  assert.ok(toMe !== undefined);
  assert.equal(update(toMe.id, "retract"), "not-allowed");
  assert.equal(update(toMe.id, "done"), "ok");
  assert.equal(generative().notes.items.find((n) => n.id === toMe.id)?.doneBy?.id, me);
  assert.equal(update(toMe.id, "reopen"), "ok");
  assert.equal(update(mine.id, "retract"), "ok");
  assert.equal(generative().notes.items.some((n) => n.id === mine.id), false);
  assert.equal(update(mine.id, "done"), "not-found");

  const unseen = generative().notes.items.filter((n) => !n.seen).map((n) => n.id);
  assert.ok(unseen.length > 0);
  fixture.markSeen({ host: ws.host, workspaceId: ws.id, noteIds: unseen });
  assert.ok(generative().notes.items.every((n) => n.seen));
});

test("offline 场景：发留言回连不上", () => {
  const offline = remoteFixture("offline", Date.now()).workspaces[0];
  assert.ok(offline !== undefined);
  const fixture = new RemoteNotesFixture("offline", () => undefined);
  const result = fixture.post({ host: offline.host, workspaceId: offline.id, to: "everyone", text: "x", about: null });
  assert.equal(result.ok ? "ok" : result.failure, "offline");
});

function spoken(ws: ReturnType<typeof generative>, sessionId: string, turn: number, role: "user" | "assistant"): string {
  const read = new RemoteChatFixture("full").read({ host: ws.host, dir: ws.dir, sessionId }, undefined);
  assert.ok(read.ok);
  let round = 0;
  const parts: string[] = [];
  for (const record of read.records) {
    if (record.role === "user") round += 1;
    if (round !== turn || record.role !== role) continue;
    for (const block of record.content) if (block.type === "text") parts.push(block.text);
  }
  return parts.join("\n");
}

test("fixture 里写评论：开一串写给主人，回复跟在串里；未署名的、别人的副本回 unaddressable；完成的串回不了；整串一起标", () => {
  const fixture = new RemoteNotesFixture("full", () => undefined);
  const ws = generative();
  const me = ws.me ?? "";
  const sam = ws.notes.people.find((p) => p.name === "Sam Lee")?.id ?? "";
  const samSession = ws.sessions.find((s) => s.author?.id === sam && s.origin === undefined);
  const mySession = ws.sessions.find((s) => s.author?.id === me && s.origin === undefined);
  const unsigned = ws.sessions.find((s) => s.author === null);
  assert.ok(samSession !== undefined && mySession !== undefined && unsigned !== undefined);
  const anchor = { turn: 1, role: "assistant" as const, text: "一段", before: "", after: "" };
  const base = { host: ws.host, workspaceId: ws.id, text: "评论", about: samSession.id, anchor };
  const failure = (r: { ok: boolean; failure?: string }): string => (r.ok ? "ok" : (r.failure ?? ""));
  assert.equal(failure(fixture.postComment({ ...base, about: unsigned.id })), "unaddressable");
  assert.equal(failure(fixture.postComment({ ...base, link: "lk-ffffffffffffffff" })), "unaddressable");
  assert.equal(failure(fixture.postComment({ ...base, about: mySession.id })), "ok", "自己的会话也写得了");
  assert.equal(failure(fixture.postComment(base)), "ok");
  const posted = generative().notes.items.find((n) => n.text === "评论" && n.about === samSession.id);
  assert.ok(posted !== undefined && posted.to !== "everyone" && posted.to.id === sam);
  assert.equal(failure(fixture.postComment({ host: ws.host, workspaceId: ws.id, text: "回复", about: samSession.id, thread: posted.id, re: posted.id })), "ok");
  const reply = generative().notes.items.find((n) => n.text === "回复");
  assert.deepEqual([reply?.thread, reply?.re, reply?.anchor], [posted.id, posted.id, anchor]);
  const mark = (state: "open" | "done"): string => failure(fixture.markThread({ host: ws.host, workspaceId: ws.id, thread: posted.id, state }));
  assert.equal(mark("done"), "ok");
  assert.deepEqual(
    generative().notes.items.filter((n) => n.id === posted.id || n.thread === posted.id).map((n) => n.state),
    ["done", "done"],
  );
  assert.equal(failure(fixture.postComment({ host: ws.host, workspaceId: ws.id, text: "再回", about: samSession.id, thread: posted.id })), "thread-done");
  assert.equal(mark("open"), "ok");
  assert.equal(failure(fixture.update({ host: ws.host, workspaceId: ws.id, noteId: posted.id, action: "retract" })), "ok");
  assert.equal(generative().notes.items.some((n) => n.id === reply?.id), true, "第一条撤回了，回复还在");
});

test("共享我本机那条所在的工作区：队友写在副本上的评论出现；收回时抄得到、副本的评论跟着删", () => {
  const notes = new RemoteNotesFixture("full", () => undefined);
  const setup = new RemoteSetupFixture("full", "full");
  const ws = generative();
  const computer = setup.get().computers.find((c) => c.name === ws.host);
  assert.ok(computer !== undefined);
  const linked = setup.link({ localWorkspaceId: "local-ws-1", computerId: computer.id, cloudWorkspaceId: ws.id });
  assert.equal(linked.ok, true);
  const view = setup.links().find((v) => v.localWorkspaceId === "local-ws-1") as CloudLinkView;
  const threads = commentThreads(generative().notes.items, FIXTURE_LOCAL_SESSION.id, view.linkId);
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0]?.entries.map((n) => n.from.name), ["Sam Lee", "jordan"]);
  assert.equal(threads[0]?.root?.to !== "everyone" && threads[0]?.root?.to.id, ws.me);
  const taken = notes.linkComments(view, new Set([FIXTURE_LOCAL_SESSION.id]));
  assert.equal(taken?.notes.length, 2);
  notes.dropLinkComments(view.linkId, null);
  assert.equal(generative().notes.items.some((n) => n.about === FIXTURE_LOCAL_SESSION.id), false);
  setup.unlink({ localWorkspaceId: "local-ws-1" });
});
