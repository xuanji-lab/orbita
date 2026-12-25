import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot, RemoteWorkspace } from "../../../../shared/remote-sessions.ts";
import { mirrorRefOutcome } from "./mirror-refs.ts";

const LINK = "lk-0123456789abcdef";
const OTHER_LINK = "lk-fedcba9876543210";
const REF = "bbbbbbbb-2222-4222-8222-222222222222";
const SAM = { id: "bb".repeat(16), name: "Sam Lee" };

function snapshot(sessions: RemoteWorkspace["sessions"]): RemoteSnapshot {
  return {
    workspaces: [
      {
        id: "ws-0123456789ab",
        host: "gpubox",
        dir: "/home/shared/gen",
        name: "生成模型",
        me: "aa".repeat(16),
        connection: { status: "online", syncedAt: 1 },
        sessions,
        notes: { open: [], done: [], doneTotal: 0 },
      },
    ],
  } as unknown as RemoteSnapshot;
}

function copyOf(id: string, linkId: string): RemoteWorkspace["sessions"][number] {
  return {
    host: "gpubox",
    dir: "/home/shared/gen",
    id,
    title: "被引用的",
    author: SAM,
    state: "idle",
    lastActiveAt: 1,
    origin: { kind: "mirror", linkId, syncedAt: 1, ownerOnline: true, readable: true },
  };
}

const COPY = { host: "gpubox", dir: "/home/shared/gen", linkId: LINK };

describe("副本里的任务引用点开去哪（mirrorRefOutcome）", () => {
  test("同一份关联里有它的副本 → 打开那一份（只读，开在右栏：不是我的）", () => {
    const outcome = mirrorRefOutcome(snapshot([copyOf(REF, LINK)]), COPY, { id: REF, title: "被引用的", share: "open" });
    assert.equal(outcome.kind, "open");
    assert.equal(outcome.kind === "open" ? outcome.target.sessionId : "", REF);
    assert.equal(outcome.kind === "open" ? outcome.target.mirror?.linkId : "", LINK);
    assert.equal(outcome.kind === "open" ? outcome.target.mirror?.mine : true, false);
  });

  test("别的关联里同 id 的不算（不跨人、不跨电脑地猜）；说了开但现在没有 → gone", () => {
    const outcome = mirrorRefOutcome(snapshot([copyOf(REF, OTHER_LINK)]), COPY, { id: REF, title: "x", share: "open" });
    assert.deepEqual(outcome, { kind: "why", reason: "gone" });
  });

  test("只给名字 / 老版本发的（没写 share）→ name；在另一台 → elsewhere；快照还没来 → 同样按 share 说", () => {
    assert.deepEqual(mirrorRefOutcome(snapshot([]), COPY, { id: REF, title: "x", share: "name" }), { kind: "why", reason: "name" });
    assert.deepEqual(mirrorRefOutcome(snapshot([]), COPY, { id: REF, title: "x" }), { kind: "why", reason: "name" });
    assert.deepEqual(mirrorRefOutcome(snapshot([]), COPY, { id: REF, title: "x", share: "elsewhere" }), { kind: "why", reason: "elsewhere" });
    assert.deepEqual(mirrorRefOutcome("loading", COPY, { id: REF, title: "x", share: "open" }), { kind: "why", reason: "gone" });
  });

  test("只给了名字、但它自己也共享在同一份关联里 → 照样能开（同伴本来就能在列表里打开它）", () => {
    assert.equal(mirrorRefOutcome(snapshot([copyOf(REF, LINK)]), COPY, { id: REF, title: "x", share: "name" }).kind, "open");
  });
});
