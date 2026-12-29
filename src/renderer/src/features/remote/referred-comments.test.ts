import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { KeptComment } from "@shared/kept-comments";
import type { NoteAnchor, RemoteNote } from "@shared/remote-notes";
import type { CloudLinkView } from "@shared/remote-setup";
import type { RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import type { SessionMeta } from "@shared/session";
import { sessionLinkKey } from "../../../../shared/cloud-mirror.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { keptThreadsOf, localThreadPlan, mirrorTargetsOf, referredTargetsOf, threadAffordances } from "./comments.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const JORDAN = "c".repeat(32);
const SHARED_WS = "local-ws-shared";
const PRIVATE_WS = "local-ws-private";
const REFERRER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const REFERRED = "1f8fad5b-d9cb-469f-a165-70867728950e";
const LINK = "lk-0123456789abcdef";
const OTHER_LINK = "lk-fedcba9876543210";
const CLOUD_WS = "ws-0123456789ab";
const ANCHOR: NoteAnchor = { turn: 1, role: "assistant", text: "eta 调到 0.2 时 FID 反而涨了 0.4", before: "", after: "" };

const meta = (id: string, over: Partial<SessionMeta> = {}): SessionMeta =>
  ({ id, title: "t", workspaceId: PRIVATE_WS, createdAt: 1, updatedAt: 1, archived: false, ...over }) as SessionMeta;
const referrer = (over: Partial<SessionMeta> = {}): SessionMeta => meta(REFERRER, { workspaceId: SHARED_WS, openedRefs: [REFERRED], ...over });

const link = (over: Partial<CloudLinkView> = {}): CloudLinkView => ({
  localWorkspaceId: SHARED_WS,
  linkId: LINK,
  computerId: "h1",
  computerName: "gpubox",
  cloudWorkspaceId: CLOUD_WS,
  cloudWorkspaceName: "生成模型",
  state: "synced",
  syncedAt: 1,
  pendingSessions: 0,
  rejectedSessions: 0,
  failure: null,
  ...over,
});

const note = (over: Partial<RemoteNote>): RemoteNote => ({
  id: "00000000000000a1",
  from: { id: SAM, name: "Sam Lee" },
  to: { id: ME, name: "Alex Lin" },
  text: "eta 0.2 那组用的是哪个 checkpoint？",
  at: 10,
  about: REFERRED,
  state: "open",
  doneBy: null,
  doneAt: null,
  seen: true,
  anchor: ANCHOR,
  link: LINK,
  ...over,
});

const workspaceWith = (items: RemoteNote[]): RemoteWorkspace =>
  ({ id: CLOUD_WS, host: "gpubox", me: ME, notes: { items, truncated: false, people: [] }, sessions: [], connection: { status: "online", syncedAt: 1 } }) as unknown as RemoteWorkspace;

const kept = (over: Partial<Omit<KeptComment, "note">> & { note?: Partial<RemoteNote> }): KeptComment => {
  const { note: noteOver, ...rest } = over;
  return { computerId: "h1", cloudWorkspaceId: CLOUD_WS, linkId: LINK, owner: ME, attached: true, ...rest, note: note(noteOver ?? {}) };
};

describe("经引用开给队友的会话：主人本机原会话旁边的评论", () => {
  it("被共享着的会话引用着：有一处去向（不是它自己的副本，mirrorTargetsOf 照旧没有）；引用它的留在本地 / 停止共享中：没有", () => {
    const workspace = workspaceWith([]);
    const snapshot: RemoteSnapshot = { workspaces: [workspace] };
    const metas = [referrer(), meta(REFERRED)];
    strictEqual(mirrorTargetsOf(meta(REFERRED), [link()], snapshot).length, 0);
    deepStrictEqual(referredTargetsOf(meta(REFERRED), metas, [link()], snapshot).map((t) => t.workspace), [workspace]);
    strictEqual(referredTargetsOf(meta(REFERRED), [referrer({ keepLocal: true }), meta(REFERRED)], [link()], snapshot).length, 0);
    strictEqual(referredTargetsOf(meta(REFERRED), metas, [link({ state: "pending-unlink" })], snapshot).length, 0);
    strictEqual(referredTargetsOf(meta(REFERRED, { keepLocal: true }), [referrer(), meta(REFERRED, { keepLocal: true })], [link()], snapshot).length, 0);
    strictEqual(referredTargetsOf(meta(REFERRED), metas, [link()], "loading").length, 0);
  });

  it("副本在：队友的串与回复出在页边、是互联电脑上的（回复写回那份副本）；新开的串也写到那份副本，看得到的人说清", () => {
    const items = [note({}), note({ id: "00000000000000a2", from: { id: JORDAN, name: "jordan" }, thread: "00000000000000a1", at: 20 })];
    const workspace = workspaceWith(items);
    const plan = localThreadPlan({
      sessionId: REFERRED,
      localThreads: [],
      targets: [],
      referred: [{ link: link(), workspace }],
      kept: [kept({}), kept({ note: { id: "00000000000000a2", thread: "00000000000000a1", at: 20 } })],
    });
    strictEqual(plan.threads.length, 1, "本机留着的那份与快照里同一串，不出两份");
    strictEqual(plan.threads[0]?.origin, "cloud");
    strictEqual(plan.threads[0]?.link, LINK);
    deepStrictEqual(plan.threads[0]?.entries.map((n) => n.from.name), ["Sam Lee", "jordan"]);
    strictEqual(plan.threads[0]?.canMark, true);
    strictEqual(plan.writeTo?.link.linkId, LINK);
    deepStrictEqual(threadAffordances(plan.threads[0] as never), { reply: true, retract: true, mark: true, keptNote: false });
  });

  it("开给了两处：两处的串都出，新开的串只留在本机", () => {
    const second = { link: link({ linkId: OTHER_LINK, localWorkspaceId: "local-ws-other", cloudWorkspaceId: "ws-ffffffffffff" }), workspace: { ...workspaceWith([note({ id: "00000000000000c1", link: OTHER_LINK })]), id: "ws-ffffffffffff" } };
    const plan = localThreadPlan({ sessionId: REFERRED, localThreads: [], targets: [], referred: [{ link: link(), workspace: workspaceWith([note({})]) }, second], kept: [] });
    deepStrictEqual(plan.threads.map((t) => t.link).sort(), [LINK, OTHER_LINK].sort());
    strictEqual(plan.writeTo, null);
  });

  it("副本删了：本机留着的串照样出，标成 kept（队友已看不到），回复、撤回都没有，标完成有", () => {
    const plan = localThreadPlan({
      sessionId: REFERRED,
      localThreads: [],
      targets: [],
      referred: [],
      kept: [kept({ attached: false }), kept({ attached: false, note: { id: "00000000000000a2", from: { id: ME, name: "Alex Lin" }, thread: "00000000000000a1", at: 20 } })],
    });
    strictEqual(plan.threads.length, 1);
    const thread = plan.threads[0];
    strictEqual(thread?.origin, "kept");
    strictEqual(thread?.me, ME);
    deepStrictEqual(thread?.entries.map((n) => n.id), ["00000000000000a1", "00000000000000a2"]);
    deepStrictEqual(threadAffordances(thread as never), { reply: false, retract: false, mark: true, keptNote: true });
    deepStrictEqual(threadAffordances({ origin: "kept", state: "done", canMark: true }).mark, true);
    strictEqual(plan.writeTo, null);
  });

  it("记着还挂着、可那份副本此刻不该在（引用它的刚留在本地，还没对过账）：也算 kept", () => {
    const { kept: away, cloud } = keptThreadsOf([kept({ attached: true })], REFERRED, [], []);
    strictEqual(away.length, 1);
    strictEqual(cloud.length, 0);
  });

  it("又传上来、还没放回（快照里没有、本机记着没挂着）：kept；副本在、只是这一刻快照里没有（连不上）：按互联电脑上的串出", () => {
    const target = [{ link: link() }];
    strictEqual(keptThreadsOf([kept({ attached: false })], REFERRED, target, []).kept.length, 1);
    const lastSeen = keptThreadsOf([kept({ attached: true })], REFERRED, target, []);
    strictEqual(lastSeen.cloud.length, 1);
    strictEqual(lastSeen.cloud[0]?.link, LINK);
    strictEqual(keptThreadsOf([kept({ attached: true, linkId: OTHER_LINK })], REFERRED, target, []).kept.length, 1, "挂在旧关联下的不算这份副本的");
  });

  it("别的会话的不出", () => {
    strictEqual(keptThreadsOf([kept({ note: { about: REFERRER } })], REFERRED, [], []).kept.length, 0);
  });

  it("本机留着的那份里混进别的会话、串号相同的一条：不跟这条会话的串算在一起，不把还挂着的串拖成 kept", () => {
    const stray = kept({ attached: false, note: { id: "00000000000000a9", about: REFERRER, thread: "00000000000000a1", at: 30 } });
    const result = keptThreadsOf([kept({ attached: true }), stray], REFERRED, [{ link: link() }], []);
    strictEqual(result.kept.length, 0);
    deepStrictEqual(result.cloud.map((t) => t.entries.map((n) => n.id)), [["00000000000000a1"]]);
  });

  it("同一个本地工作区，旧关联停止共享中、新关联已共享：只算新关联那一处", () => {
    const fresh = link({ linkId: OTHER_LINK, computerId: "h2", computerName: "cpubox", cloudWorkspaceId: "ws-ffffffffffff" });
    const snapshot: RemoteSnapshot = { workspaces: [workspaceWith([]), { ...workspaceWith([]), id: "ws-ffffffffffff", host: "cpubox" } as RemoteWorkspace] };
    const targets = referredTargetsOf(meta(REFERRED), [referrer(), meta(REFERRED)], [link({ state: "pending-unlink" }), fresh], snapshot);
    deepStrictEqual(targets.map((t) => t.link.linkId), [OTHER_LINK]);
  });

  it("副本删了的串，主人总能标完成：哪怕串里看不出他是收件人", () => {
    const { kept: away } = keptThreadsOf([kept({ attached: false, note: { to: { id: JORDAN, name: "jordan" } } })], REFERRED, [], []);
    strictEqual(away[0]?.origin, "kept");
    strictEqual(away[0]?.canMark, true);
  });

  it("那一句很短，中英都有，叫队友 / teammates", () => {
    strictEqual(zh.comments.keptHidden.includes("队友"), true);
    strictEqual(en.comments.keptHidden.toLowerCase().includes("teammate"), true);
    strictEqual(zh.comments.keptNoReply.includes("队友"), true);
    strictEqual(en.comments.keptNoReply.toLowerCase().includes("teammate"), true);
    strictEqual(Array.from(zh.comments.keptHidden).length <= 12, true);
  });
});

describe("一条会话同时单独共享、又在共享着的工作区里（副本在哪与上传侧同一条）", () => {
  const S = REFERRER;
  const task = (over: Partial<SessionMeta> = {}) => meta(S, { workspaceId: SHARED_WS, ...over });
  const single = (over: Partial<CloudLinkView> = {}) => link({ localWorkspaceId: sessionLinkKey(S), linkId: OTHER_LINK, ...over });
  const items = [note({ about: S, link: OTHER_LINK }), note({ id: "00000000000000b2", about: S, link: LINK })];
  const snapshot = { workspaces: [workspaceWith(items)] } as RemoteSnapshot;

  it("两条通往同一个共享工作区：只有一处（单独共享的那份），评论写到它、算共享着；先后顺序不论", () => {
    for (const links of [[link(), single()], [single(), link()]]) {
      const targets = mirrorTargetsOf(task(), links, snapshot);
      deepStrictEqual(targets.map((target) => target.link.linkId), [OTHER_LINK]);
      const plan = localThreadPlan({ sessionId: S, localThreads: [], targets, referred: [], kept: [] });
      strictEqual(plan.writeTo?.link.linkId, OTHER_LINK);
      deepStrictEqual(plan.threads.map((thread) => thread.link), [OTHER_LINK]);
    }
  });

  it("单独共享的那条正在停止共享：哪处都不算（同一处的工作区副本要等它删完）", () => {
    strictEqual(mirrorTargetsOf(task(), [link(), single({ state: "pending-unlink" })], snapshot).length, 0);
  });

  it("单独共享之后又设成留在本地：不算共享着，评论只有我看得到", () => {
    strictEqual(mirrorTargetsOf(task({ keepLocal: true }), [single()], snapshot).length, 0);
  });

  it("通往两处：两处的串都出，新开的串只留在本机", () => {
    const elsewhere = { ...workspaceWith(items), id: "ws-ffffffffffff" } as RemoteWorkspace;
    const targets = mirrorTargetsOf(task(), [link(), single({ cloudWorkspaceId: "ws-ffffffffffff" })], { workspaces: [workspaceWith(items), elsewhere] } as RemoteSnapshot);
    deepStrictEqual(targets.map((target) => target.link.linkId).sort(), [LINK, OTHER_LINK].sort());
    const plan = localThreadPlan({ sessionId: S, localThreads: [], targets, referred: [], kept: [] });
    strictEqual(plan.writeTo, null);
    deepStrictEqual(plan.threads.map((thread) => thread.link).sort(), [LINK, OTHER_LINK].sort());
  });
});

describe("被引用的会话：引用者同时单独共享、又在共享着的工作区里（随引用者的副本走，同上传侧）", () => {
  const single = (over: Partial<CloudLinkView> = {}) => link({ localWorkspaceId: sessionLinkKey(REFERRER), linkId: OTHER_LINK, ...over });
  const items = [note({ link: OTHER_LINK })];
  const snapshot = { workspaces: [workspaceWith(items)] } as RemoteSnapshot;
  const metas = [referrer(), meta(REFERRED)];

  it("两条通往同一处：只有一处去向（引用者单独共享的那条），新开的串写到那里；先后顺序不论", () => {
    for (const links of [[link(), single()], [single(), link()]]) {
      const referred = referredTargetsOf(meta(REFERRED), metas, links, snapshot);
      deepStrictEqual(referred.map((target) => target.link.linkId), [OTHER_LINK]);
      const plan = localThreadPlan({ sessionId: REFERRED, localThreads: [], targets: [], referred, kept: [] });
      strictEqual(plan.writeTo?.link.linkId, OTHER_LINK, "新评论写到互联电脑上，不落成只有我看得到");
      deepStrictEqual(plan.threads.map((thread) => thread.link), [OTHER_LINK]);
    }
  });

  it("通往两处：两处都算，新开的串只留在本机（不替主人挑）", () => {
    const elsewhere = { ...workspaceWith([]), id: "ws-ffffffffffff" } as RemoteWorkspace;
    const referred = referredTargetsOf(meta(REFERRED), metas, [link(), single({ cloudWorkspaceId: "ws-ffffffffffff" })], { workspaces: [workspaceWith(items), elsewhere] } as RemoteSnapshot);
    deepStrictEqual(referred.map((target) => target.link.linkId).sort(), [LINK, OTHER_LINK].sort());
    strictEqual(localThreadPlan({ sessionId: REFERRED, localThreads: [], targets: [], referred, kept: [] }).writeTo, null);
  });

  it("引用者单独共享的那条停止共享中（同一处）：哪处都不算，与上传侧此刻一份都没有对得上", () => {
    strictEqual(referredTargetsOf(meta(REFERRED), metas, [link(), single({ state: "pending-unlink" })], snapshot).length, 0);
  });
});
