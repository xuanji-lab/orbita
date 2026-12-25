import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta } from "../../shared/session.ts";
import { setChatShare } from "./chat-share.ts";
import { SessionStore } from "./store.ts";

const CHAT = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const WS = "0a0a0a0a-0000-4000-8000-000000000001";
const LINK = "lk-0123456789abcdef";

function meta(id: string, patch: Partial<SessionMeta>): SessionMeta {
  return {
    id,
    title: "",
    titleSource: "derived",
    stats: null,
    cwd: "/home/someone",
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId: null,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  };
}

let dir = "";
let store: SessionStore;
const linkOf = async (workspaceId: string): Promise<string | null> => (workspaceId === WS ? LINK : null);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-chat-share-"));
  store = new SessionStore(join(dir, "sessions"));
  await store.ensureSession(meta(CHAT, { kind: "chat" }));
  await store.ensureSession(meta(TASK, { workspaceId: WS }));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("session:set-chat-share", () => {
  test("放进共享着的工作区：记下那一刻的关联；收回（null）删掉这个键；聊天的 workspaceId 一直是 null", async () => {
    await setChatShare(store, linkOf, CHAT, WS);
    assert.deepEqual((await store.readMeta(CHAT))?.sharedTo, { workspaceId: WS, linkId: LINK });
    assert.equal((await store.readMeta(CHAT))?.workspaceId, null);
    await setChatShare(store, linkOf, CHAT, null);
    const after = await store.readMeta(CHAT);
    assert.ok(after !== null && !("sharedTo" in after));
  });

  test("工作区没在共享、不是聊天、坏载荷：都拒，meta 不动", async () => {
    await assert.rejects(setChatShare(store, linkOf, CHAT, "some-other-workspace"), /not shared/);
    assert.equal((await store.readMeta(CHAT))?.sharedTo, undefined);
    await assert.rejects(setChatShare(store, linkOf, TASK, WS), /not a chat/);
    assert.equal((await store.readMeta(TASK))?.sharedTo, undefined);
    for (const [id, workspaceId] of [[CHAT, ""], ["", WS], [CHAT, 3], [7, WS]] as const) {
      await assert.rejects(setChatShare(store, linkOf, id, workspaceId), /expects/);
    }
    assert.equal((await store.readMeta(CHAT))?.sharedTo, undefined);
  });
});
