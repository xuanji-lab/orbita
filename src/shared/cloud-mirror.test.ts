import { describe, it } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { copyLinksOf, isMirroredSession, isReferableSession, isStandaloneSession, linkedReferenceVerdict, mirrorWorkspaceOf, openableOnSend, parseMirrorSessionMeta, referenceVerdict, referredByLink, sessionLinkKey, sessionOfLinkKey } from "./cloud-mirror.ts";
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
    const links = [{ localWorkspaceId: KEY, linkId: LINK, cloudWorkspaceId: "cw-LINK", computerId: "box-a", pendingUnlink: false }];
    strictEqual(isReferableSession(target, links), false);
    strictEqual(referenceVerdict({ target, computerId: "box-b", links, metas: [target] }), "elsewhere");
    strictEqual(referenceVerdict({ target, computerId: "box-a", links, metas: [target] }), "already");
  });

  it("单独共享到一台、所在工作区又共享到另一台：从两台看都是 already，第三台才是 elsewhere；一边停止中不影响另一边", () => {
    const target = meta({ id: ID, workspaceId: WS });
    const single = { localWorkspaceId: KEY, linkId: LINK, cloudWorkspaceId: "cw-LINK", computerId: "box-a", pendingUnlink: false };
    const workspace = { localWorkspaceId: WS, linkId: "lk-fedcba9876543210", cloudWorkspaceId: "cw-lk-fedcba9876543210", computerId: "box-b", pendingUnlink: false };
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
    const links = [{ localWorkspaceId: KEY, linkId: LINK, cloudWorkspaceId: "cw-LINK", computerId: "box-a", pendingUnlink: false }];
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

  it("同一个本机键下旧关联停止共享中、新关联已共享上：算新的那条", () => {
    deepStrictEqual(ids(copyLinksOf(task(), [link(WS, "lk-00000000000000cc", { pendingUnlink: true }), link(WS, OWN)])), [OWN]);
    deepStrictEqual(ids(copyLinksOf(task(), [link(sessionLinkKey(S), "lk-00000000000000cc", { pendingUnlink: true }), link(sessionLinkKey(S), SINGLE)])), [SINGLE]);
  });

  it("单独共享之前问的「能不能单独成一份副本」：根会话与用户开的聊天；子会话、幕后会话、自动化没提升的不行", () => {
    strictEqual(isStandaloneSession(task()), true);
    strictEqual(isStandaloneSession(meta({ id: S, kind: "chat" })), true);
    strictEqual(isStandaloneSession(task({ parentId: "p" })), false);
    strictEqual(isStandaloneSession(task({ backstage: "avatar" })), false);
    strictEqual(isStandaloneSession(meta({ id: S, kind: "chat", parentId: "p" })), false);
    strictEqual(isStandaloneSession(task({ automationId: "a1" })), false);
    for (const one of [task(), task({ parentId: "p" }), task({ automationId: "a1" }), meta({ id: S, kind: "chat" })]) {
      strictEqual(isStandaloneSession(one), isMirroredSession(one, sessionLinkKey(S), null), "与单独共享的那条关联收不收它是同一个回答");
    }
  });

  it("聊天：只认放进的那一次；单独共享的照常", () => {
    const chat = (over: Partial<SessionMeta>) => meta({ id: S, kind: "chat", ...over });
    deepStrictEqual(ids(copyLinksOf(chat({ sharedTo: { workspaceId: WS, linkId: OWN } }), [link(WS, OWN)])), [OWN]);
    deepStrictEqual(ids(copyLinksOf(chat({ sharedTo: { workspaceId: WS, linkId: "lk-00000000000000ff" } }), [link(WS, OWN)])), []);
    deepStrictEqual(ids(copyLinksOf(chat({ sharedTo: { workspaceId: WS, linkId: OWN } }), [link(WS, OWN), link(sessionLinkKey(S), SINGLE)])), [SINGLE]);
  });
});

describe("被引用的会话随引用者的副本走（referredByLink 问 copyLinksOf）", () => {
  const S = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const R = "1f8fad5b-d9cb-469f-a165-70867728950e";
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
  const referrer = (over: Partial<SessionMeta> = {}) => meta({ id: S, workspaceId: WS, openedRefs: [R], ...over });
  const referred = meta({ id: R, workspaceId: "ws-local-private" });
  const where = (out: Map<string, Set<string>>) => [...out].filter(([, set]) => set.has(R)).map(([key]) => key).sort();

  it("引用者单独共享 + 所在工作区共享、通往同一处：被引用的只随单独共享的那条（与上传侧一份对得上），先后顺序不论", () => {
    const single = link(sessionLinkKey(S), SINGLE);
    const own = link(WS, OWN);
    deepStrictEqual(where(referredByLink([referrer(), referred], [own, single])), [sessionLinkKey(S)]);
    deepStrictEqual(where(referredByLink([referrer(), referred], [single, own])), [sessionLinkKey(S)]);
  });

  it("通往两处（另一台，或同一台上另一个共享工作区）：两处都有", () => {
    deepStrictEqual(where(referredByLink([referrer(), referred], [link(sessionLinkKey(S), SINGLE, { computerId: "c-other" }), link(WS, OWN)])), [sessionLinkKey(S), WS].sort());
    deepStrictEqual(where(referredByLink([referrer(), referred], [link(sessionLinkKey(S), SINGLE, { cloudWorkspaceId: "ws-ffffffffffff" }), link(WS, OWN)])), [sessionLinkKey(S), WS].sort());
  });

  it("引用者单独共享的那条停止共享中（同一处）/ 引用者留在本地：哪条都不随（引用者自己此刻也没有副本）", () => {
    deepStrictEqual(where(referredByLink([referrer(), referred], [link(sessionLinkKey(S), SINGLE, { pendingUnlink: true }), link(WS, OWN)])), []);
    deepStrictEqual(where(referredByLink([referrer({ keepLocal: true }), referred], [link(sessionLinkKey(S), SINGLE), link(WS, OWN)])), []);
  });

  it("与 copyLinksOf 逐条对得上：随引用者开出的每一处，正是引用者自己的副本所在", () => {
    const cases = [
      [link(sessionLinkKey(S), SINGLE), link(WS, OWN)],
      [link(sessionLinkKey(S), SINGLE, { computerId: "c-other" }), link(WS, OWN)],
      [link(sessionLinkKey(S), SINGLE, { pendingUnlink: true }), link(WS, OWN)],
      [link(WS, OWN, { pendingUnlink: true })],
      [link(WS, OWN)],
    ];
    for (const links of cases) {
      deepStrictEqual(where(referredByLink([referrer(), referred], links)), copyLinksOf(referrer(), links).map((entry) => entry.localWorkspaceId).sort());
    }
  });
});

describe("发送时主进程再判（openableOnSend）从写的会话的副本所在看，同输入框", () => {
  const S = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const R = "1f8fad5b-d9cb-469f-a165-70867728950e";
  const R_KEY = sessionLinkKey(R);
  const writing = meta({ id: S, workspaceId: WS });
  const target = meta({ id: R, workspaceId: "ws-local-private" });
  const single = { localWorkspaceId: sessionLinkKey(S), linkId: "lk-00000000000000aa", computerId: "box-a", cloudWorkspaceId: "ws-0123456789ab", pendingUnlink: false };
  const own = { localWorkspaceId: WS, linkId: "lk-00000000000000bb", computerId: "box-b", cloudWorkspaceId: "ws-0123456789ab", pendingUnlink: false };
  const targetOwn = { localWorkspaceId: R_KEY, linkId: "lk-00000000000000cc", computerId: "box-a", cloudWorkspaceId: "ws-0123456789ab", pendingUnlink: false };

  it("写的会话单独共享到 a、所在工作区共享到 b，被引用的单独共享在 a：从 a 看已经能打开，记下（关联先后不论）", () => {
    for (const links of [[own, single, targetOwn], [single, own, targetOwn]]) {
      deepStrictEqual(openableOnSend({ writing, ids: [R], links, metas: [writing, target] }), { open: [R], unkeep: [] });
    }
  });

  it("写的会话单独共享的那条停止共享中、工作区的通往同一处：此刻它的副本哪都不在，清单作废", () => {
    const pending = { ...single, pendingUnlink: true, computerId: "box-b" };
    deepStrictEqual(openableOnSend({ writing, ids: [R], links: [own, pending], metas: [writing, target] }), { open: [], unkeep: [] });
  });
});
