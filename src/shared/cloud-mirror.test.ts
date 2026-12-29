import { describe, it } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { copyLinksOf, isMirroredSession, isReferableSession, linkedReferenceVerdict, mirrorWorkspaceOf, parseMirrorSessionMeta, referenceVerdict, referredByLink, sessionLinkKey, sessionOfLinkKey } from "./cloud-mirror.ts";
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

describe("单独共享一条会话的关联（sessionLinkKey）", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const KEY = sessionLinkKey(ID);

  it("键与会话 id 来回对得上；工作区的 id 不是这种键", () => {
    strictEqual(sessionOfLinkKey(KEY), ID);
    strictEqual(sessionOfLinkKey(WS), null);
  });

  it("只上传那一条：任务、聊天（不论在不在工作区、留没留在本地）；它的子会话、幕后会话、别的会话都不随它上传", () => {
    strictEqual(isMirroredSession(meta({ id: ID }), KEY, LINK), true);
    strictEqual(isMirroredSession(meta({ id: ID, workspaceId: WS }), KEY, LINK), true);
    strictEqual(isMirroredSession(meta({ id: ID, kind: "chat" }), KEY, LINK), true);
    strictEqual(isMirroredSession(meta({ id: ID, kind: "chat" }), KEY, null), true);
    strictEqual(isMirroredSession(meta({ id: "other" }), KEY, LINK), false);
    strictEqual(isMirroredSession(meta({ id: "child", parentId: ID }), KEY, LINK), false);
    strictEqual(isMirroredSession(meta({ id: "child", parentId: ID }), sessionLinkKey("child"), LINK), false);
  });

  it("单独共享着的会话归它自己的关联：不再经引用打开给别处，从别的电脑看是 elsewhere", () => {
    const target = meta({ id: ID });
    const links = [{ localWorkspaceId: KEY, linkId: LINK, computerId: "box-a", pendingUnlink: false }];
    strictEqual(isReferableSession(target, links), false);
    strictEqual(referenceVerdict({ target, computerId: "box-b", links, metas: [target] }), "elsewhere");
    strictEqual(referenceVerdict({ target, computerId: "box-a", links, metas: [target] }), "already");
  });

  it("单独共享到一台、所在工作区又共享到另一台：从两台看都是 already，第三台才是 elsewhere；一边停止中不影响另一边", () => {
    const target = meta({ id: ID, workspaceId: WS });
    const single = { localWorkspaceId: KEY, linkId: LINK, computerId: "box-a", pendingUnlink: false };
    const workspace = { localWorkspaceId: WS, linkId: "lk-fedcba9876543210", computerId: "box-b", pendingUnlink: false };
    for (const computerId of ["box-a", "box-b"]) {
      strictEqual(referenceVerdict({ target, computerId, links: [single, workspace], metas: [target] }), "already", computerId);
      strictEqual(linkedReferenceVerdict({ target, computerId, links: [single, workspace], metas: [target] }), "already", computerId);
    }
    strictEqual(referenceVerdict({ target, computerId: "box-c", links: [single, workspace], metas: [target] }), "elsewhere");
    strictEqual(referenceVerdict({ target, computerId: "box-b", links: [{ ...single, pendingUnlink: true }, workspace], metas: [target] }), "already");
    const sameBox = { ...workspace, computerId: "box-a" };
    strictEqual(referenceVerdict({ target, computerId: "box-a", links: [{ ...single, pendingUnlink: true }, sameBox], metas: [target] }), "already");
    strictEqual(referenceVerdict({ target, computerId: "box-a", links: [{ ...single, pendingUnlink: true }, { ...sameBox, pendingUnlink: true }], metas: [target] }), "unavailable");
  });

  it("单独共享着、又被留在本地的引用者：它开给同伴的会话不经它上传（与上传侧一致）", () => {
    const referred = meta({ id: "s-referred" });
    const links = [{ localWorkspaceId: KEY, linkId: LINK, computerId: "box-a", pendingUnlink: false }];
    deepStrictEqual([...(referredByLink([meta({ id: ID, openedRefs: ["s-referred"] }), referred], links).get(KEY) ?? [])], ["s-referred"]);
    strictEqual(referredByLink([meta({ id: ID, openedRefs: ["s-referred"], keepLocal: true }), referred], links).get(KEY), undefined);
  });
});

describe("copyLinksOf：这条会话自己的副本放在哪", () => {
  const S = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const SINGLE = "lk-00000000000000aa";
  const OWN = "lk-00000000000000bb";
  const link = (localWorkspaceId: string, linkId: string, over: Partial<{ computerId: string; cloudWorkspaceId: string; pendingUnlink: boolean }> = {}) => ({
    localWorkspaceId,
    linkId,
    computerId: "c-gpu",
    cloudWorkspaceId: "ws-0123456789ab",
    pendingUnlink: false,
    ...over,
  });
  const task = (over: Partial<SessionMeta> = {}) => meta({ id: S, workspaceId: WS, ...over });
  const ids = (links: readonly { linkId: string }[]) => links.map((entry) => entry.linkId);

  it("单独共享 + 所在工作区共享、通往同一个共享工作区：只有一份，归单独共享的那条（先后顺序不论）", () => {
    const single = link(sessionLinkKey(S), SINGLE);
    const own = link(WS, OWN);
    deepStrictEqual(ids(copyLinksOf(task(), [own, single])), [SINGLE]);
    deepStrictEqual(ids(copyLinksOf(task(), [single, own])), [SINGLE]);
  });

  it("单独共享的那条正在停止共享：同一处哪条都不放（删完了才由工作区的接着放）", () => {
    deepStrictEqual(ids(copyLinksOf(task(), [link(WS, OWN), link(sessionLinkKey(S), SINGLE, { pendingUnlink: true })])), []);
    deepStrictEqual(ids(copyLinksOf(task(), [link(WS, OWN)])), [OWN]);
  });

  it("通往别处（另一台，或同一台上另一个共享工作区）：两份", () => {
    deepStrictEqual(ids(copyLinksOf(task(), [link(sessionLinkKey(S), SINGLE, { computerId: "c-other" }), link(WS, OWN)])), [SINGLE, OWN]);
    deepStrictEqual(ids(copyLinksOf(task(), [link(sessionLinkKey(S), SINGLE, { cloudWorkspaceId: "ws-ffffffffffff" }), link(WS, OWN)])), [SINGLE, OWN]);
  });

  it("留在本地：单独共享的那条也不放", () => {
    deepStrictEqual(ids(copyLinksOf(task({ keepLocal: true }), [link(sessionLinkKey(S), SINGLE)])), []);
    deepStrictEqual(ids(copyLinksOf(task({ keepLocal: true }), [link(sessionLinkKey(S), SINGLE), link(WS, OWN)])), []);
  });

  it("子会话、别的会话的单独共享、工作区停止共享中：不放", () => {
    deepStrictEqual(ids(copyLinksOf(task({ parentId: "p" }), [link(sessionLinkKey(S), SINGLE), link(WS, OWN)])), []);
    deepStrictEqual(ids(copyLinksOf(task(), [link(sessionLinkKey("other"), SINGLE)])), []);
    deepStrictEqual(ids(copyLinksOf(task(), [link(WS, OWN, { pendingUnlink: true })])), []);
  });

  it("聊天：只认放进的那一次；单独共享的照常", () => {
    const chat = (over: Partial<SessionMeta>) => meta({ id: S, kind: "chat", ...over });
    deepStrictEqual(ids(copyLinksOf(chat({ sharedTo: { workspaceId: WS, linkId: OWN } }), [link(WS, OWN)])), [OWN]);
    deepStrictEqual(ids(copyLinksOf(chat({ sharedTo: { workspaceId: WS, linkId: "lk-00000000000000ff" } }), [link(WS, OWN)])), []);
    deepStrictEqual(ids(copyLinksOf(chat({ sharedTo: { workspaceId: WS, linkId: OWN } }), [link(WS, OWN), link(sessionLinkKey(S), SINGLE)])), [SINGLE]);
  });
});
