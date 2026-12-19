import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { RemoteNotesFixture, remoteFixture } from "./fixture.ts";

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
  assert.equal(notes.length, 6);
  const toMe = notes.find((n) => n.from.name === "Sam Lee" && n.to !== "everyone" && n.to.id === me && n.state === "open");
  const about = ws.sessions.find((s) => s.id === toMe?.about);
  assert.equal(about?.author?.name, "Sam Lee");
  assert.ok(notes.some((n) => n.from.id === me && n.to !== "everyone" && n.to.name === "Sam Lee"));
  assert.ok(notes.some((n) => n.to === "everyone" && n.from.name === "jordan"));
  assert.ok(notes.some((n) => n.state === "done" && n.doneBy?.id === me));
  // 被移除的人：名字查不到（界面写「未署名」），不是 id
  const removed = notes.find((n) => n.from.name === null);
  assert.ok(removed !== undefined && removed.to === "everyone");
  assert.ok(notes.some((n) => n.from.name === "Sam Lee" && n.to !== "everyone" && n.to.name === "jordan"));
  // 新 → 旧
  assert.deepEqual(
    notes.map((n) => n.at),
    [...notes.map((n) => n.at)].sort((a, b) => b - a),
  );
  // 选收件人的名册
  assert.deepEqual(ws.notes.people.map((p) => p.name).sort(), ["Alex Lin", "jordan", "Sam Lee"].sort());
  // 别的工作区没有留言
  assert.ok(remoteFixture("full", Date.now()).workspaces.filter((w) => w.name !== "生成模型").every((w) => w.notes.items.length === 0));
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
  const toMe = generative().notes.items.find((n) => n.to !== "everyone" && n.to.id === me && n.state === "open");
  assert.ok(toMe !== undefined);
  assert.equal(update(toMe.id, "retract"), "not-allowed");
  assert.equal(update(toMe.id, "done"), "ok");
  assert.equal(generative().notes.items.find((n) => n.id === toMe.id)?.doneBy?.id, me);
  assert.equal(update(toMe.id, "reopen"), "ok");
  assert.equal(update(mine.id, "retract"), "ok");
  assert.equal(generative().notes.items.some((n) => n.id === mine.id), false);
  assert.equal(update(mine.id, "done"), "not-found");

  // 看过：打开留言视图记成看过，之后不算新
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
