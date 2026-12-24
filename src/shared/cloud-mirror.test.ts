import { describe, it } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { isMirroredSession, mirrorWorkspaceOf, parseMirrorSessionMeta } from "./cloud-mirror.ts";
import type { SessionMeta } from "./session.ts";

const WS = "ws-local-a";
const LINK = "lk-0123456789abcdef";

function meta(extra: Partial<SessionMeta>): SessionMeta {
  return {
    id: "s1",
    title: "t",
    titleSource: "derived",
    cwd: "/home/someone",
    workspaceId: null,
    piSessionFile: null,
    pinned: false,
    archived: false,
    starred: false,
    unread: null,
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    recentQueries: [],
    stats: null,
    createdAt: 1,
    updatedAt: 2,
    ...extra,
  };
}

describe("isMirroredSession：聊天", () => {
  it("谁都没放进去的聊天不上传，哪怕 workspaceId 被写成了共享着的工作区", () => {
    strictEqual(isMirroredSession(meta({ kind: "chat" }), WS, LINK), false);
    strictEqual(isMirroredSession(meta({ kind: "chat", workspaceId: WS }), WS, LINK), false);
    strictEqual(mirrorWorkspaceOf(meta({ kind: "chat", workspaceId: WS })), null);
  });

  it("放进来的聊天只在同一个工作区、同一次共享关联下上传", () => {
    const shared = meta({ kind: "chat", sharedTo: { workspaceId: WS, linkId: LINK } });
    strictEqual(isMirroredSession(shared, WS, LINK), true);
    strictEqual(mirrorWorkspaceOf(shared), WS);
    strictEqual(isMirroredSession(shared, "ws-other", LINK), false);
    strictEqual(isMirroredSession(shared, WS, "lk-fedcba9876543210"), false, "停止共享后再共享是新的关联：旧的放进不作数");
    strictEqual(isMirroredSession(shared, WS, null), false, "还没共享（共享前数「将上传多少条」）不算");
  });

  it("从聊天分出来的子会话、后台会话不上传", () => {
    const sharedTo = { workspaceId: WS, linkId: LINK };
    strictEqual(isMirroredSession(meta({ kind: "chat", sharedTo, parentId: "p" }), WS, LINK), false);
    strictEqual(isMirroredSession(meta({ kind: "chat", sharedTo, backstage: "avatar" }), WS, LINK), false);
  });

  it("智能体会话照旧：看所在工作区与留在本地，不看 linkId", () => {
    strictEqual(isMirroredSession(meta({ workspaceId: WS }), WS, null), true);
    strictEqual(isMirroredSession(meta({ workspaceId: WS }), WS, LINK), true);
    strictEqual(isMirroredSession(meta({ workspaceId: WS, keepLocal: true }), WS, LINK), false);
    strictEqual(isMirroredSession(meta({ workspaceId: "ws-other" }), WS, LINK), false);
  });
});

describe("parseMirrorSessionMeta：kind", () => {
  const base = {
    sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    format: { name: "orbita.session-jsonl", version: 1 },
    title: "t",
    createdAt: 1,
    generation: 1,
    bytes: 0,
    source: { bytes: 0, anchor: "0".repeat(64) },
    changedAt: 1,
    syncedAt: 1,
  };

  it("只有 kind = \"chat\" 才是聊天；缺席与别的值都是智能体会话", () => {
    strictEqual(parseMirrorSessionMeta({ ...base, kind: "chat" })?.chat, true);
    for (const other of [undefined, "agent", "Chat", true, 1]) strictEqual(parseMirrorSessionMeta({ ...base, kind: other })?.chat, false);
    deepStrictEqual(parseMirrorSessionMeta(base)?.archived, false);
  });
});
