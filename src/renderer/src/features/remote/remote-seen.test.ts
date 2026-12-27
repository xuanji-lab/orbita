import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteMirrorOrigin, RemoteSessionState, RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import {
  activeEntry,
  LEAVE_GRACE_MS,
  parseSeenBook,
  REMOTE_SEEN_LIMIT,
  remoteUnread,
  seenKeyOf,
  seenMarks,
  serializeSeenBook,
  withSeen,
} from "./remote-seen.ts";

const ME = "a".repeat(32);
const MIRROR: RemoteMirrorOrigin = { kind: "mirror", linkId: "l1", syncedAt: 1, ownerOnline: true, readable: true };

function session(id: string, state: RemoteSessionState, lastActiveAt: number, patch: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  return { host: "gpubox", dir: "/home/dev/p", id, title: id, author: { id: ME, name: "Alex" }, state, lastActiveAt, ...patch };
}

function snapshot(sessions: RemoteSessionSummary[]): RemoteSnapshot {
  const workspace: RemoteWorkspace = {
    id: "ws-0123456789ab",
    host: "gpubox",
    dir: "/home/dev/p",
    name: "p",
    me: ME,
    connection: { status: "online", syncedAt: 1 },
    sessions,
    notes: { items: [], truncated: false, people: [] },
    attached: [],
  };
  return { workspaces: [workspace] };
}

describe("remoteUnread：跑完、还没看", () => {
  test("跑完或出错、没看过或看过之后又动过才算；在跑、没动静、开着的都不算", () => {
    assert.equal(remoteUnread(session("a", "waiting", 10), undefined, false), true);
    assert.equal(remoteUnread(session("a", "failed", 10), undefined, false), true);
    assert.equal(remoteUnread(session("a", "waiting", 10), 10, false), false);
    assert.equal(remoteUnread(session("a", "waiting", 11), 10, false), true);
    assert.equal(remoteUnread(session("a", "running", 11), 10, false), false);
    assert.equal(remoteUnread(session("a", "idle", 11), undefined, false), false);
    assert.equal(remoteUnread(session("a", "waiting", 11), undefined, true), false);
  });

  test("键用工作区 id，不用互联电脑的名字；副本另带 linkId", () => {
    const ws = { id: "ws-0123456789ab" };
    assert.equal(seenKeyOf(ws, session("s1", "waiting", 1)), "ws-0123456789ab/s1");
    assert.equal(
      seenKeyOf(ws, session("s1", "idle", 1, { origin: MIRROR })),
      "ws-0123456789ab/l1/s1",
    );
  });
});

describe("账本：存取、只往后记、封顶", () => {
  test("存了能读回来；坏的、版本不对的读成空", () => {
    const book = new Map([["k1", 5], ["k2", 7]]);
    assert.deepEqual([...parseSeenBook(serializeSeenBook(book))], [["k1", 5], ["k2", 7]]);
    assert.equal(parseSeenBook("not json").size, 0);
    assert.equal(parseSeenBook(JSON.stringify({ v: 2, seen: [["k", 1]] })).size, 0);
    assert.equal(parseSeenBook(null).size, 0);
  });

  test("withSeen：更早的不覆盖、没变回 null；记过的挪到最后；超过上限丢最老的", () => {
    const book = new Map([["k1", 5], ["k2", 7]]);
    assert.equal(withSeen(book, [{ key: "k1", at: 4 }, { key: "k2", at: 7 }]), null);
    const next = withSeen(book, [{ key: "k1", at: 9 }]);
    assert.deepEqual([...(next ?? [])], [["k2", 7], ["k1", 9]]);
    const full = new Map(Array.from({ length: REMOTE_SEEN_LIMIT }, (_, i) => [`k${i}`, i] as [string, number]));
    const over = withSeen(full, [{ key: "new", at: 1 }]);
    assert.equal(over?.size, REMOTE_SEEN_LIMIT);
    assert.equal(over?.has("k0"), false);
    assert.equal(over?.has("new"), true);
  });
});

describe("seenMarks：这一份快照里哪些记成看过", () => {
  test("开着的那条照记（在跑也记）；副本不记", () => {
    const snap = snapshot([
      session("open", "running", 20),
      session("other", "waiting", 30),
      session("open", "idle", 40, { origin: MIRROR }),
    ]);
    assert.deepEqual(seenMarks(snap, "open", new Map(), 0), [{ key: "ws-0123456789ab/open", at: 20 }]);
  });

  test("刚离开、离开时已经跑完：宽限期内又往后挪一点照样算看过；过了宽限期、或又跑起来，不再算", () => {
    const key = "ws-0123456789ab/left";
    const left = new Map([[key, 1_000 + LEAVE_GRACE_MS]]);
    assert.deepEqual(seenMarks(snapshot([session("left", "waiting", 55)]), null, left, 1_000), [{ key, at: 55 }]);
    assert.deepEqual(seenMarks(snapshot([session("left", "waiting", 56)]), null, left, 1_000 + LEAVE_GRACE_MS), []);
    assert.deepEqual(seenMarks(snapshot([session("left", "running", 56)]), null, left, 1_001), []);
  });

  test("activeEntry：开着的那条在快照里是不是已经跑完；没有它是 null", () => {
    const snap = snapshot([session("a", "waiting", 1), session("b", "running", 1)]);
    assert.deepEqual(activeEntry(snap, "a"), { key: "ws-0123456789ab/a", finished: true });
    assert.deepEqual(activeEntry(snap, "b"), { key: "ws-0123456789ab/b", finished: false });
    assert.equal(activeEntry(snap, "z"), null);
    assert.equal(activeEntry(snap, null), null);
  });
});
