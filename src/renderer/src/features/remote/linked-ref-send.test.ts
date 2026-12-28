import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot, RemoteWorkspace } from "../../../../shared/remote-sessions.ts";
import type { CloudLinkView } from "../../../../shared/remote-setup.ts";
import type { SessionMeta } from "../../../../shared/session.ts";
import { collapseTaskTags, linkedRefToken, taskRefToken, type LinkedSessionRef } from "../../../../shared/task-ref.ts";
import { refDropOf } from "../../shell/ref-drop.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { shareLineSentence, shareScope } from "../chat/share-scope.ts";
import { linkedSendOf, linkedShareScope, refsAcceptedOn } from "./linked-ref-send.ts";
import { cloudTaskRefOutcome } from "./mirror-refs.ts";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const WS = "0a0a0a0a-0000-4000-8000-000000000001";
const LINK = "lk-0000000000000001";

function meta(id: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `t-${id.slice(0, 4)}`,
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId: WS,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  };
}

function link(computerName: string, computerId: string): CloudLinkView {
  return {
    localWorkspaceId: WS,
    linkId: LINK,
    computerId,
    computerName,
    cloudWorkspaceId: "ws-000000000009",
    cloudWorkspaceName: "共享",
    state: "synced",
    syncedAt: 1,
    pendingSessions: 0,
    rejectedSessions: 0,
    failure: null,
  };
}

const sameHost: LinkedSessionRef = { ref: "cloud:gpubox/ws-000000000001/cccccccc-3333-4333-8333-333333333333", title: "同一台的", owner: "Sam", mine: false };
const otherHost: LinkedSessionRef = { ref: "cloud:labbox/ws-000000000002/dddddddd-4444-4444-8444-444444444444", title: "另一台的", owner: null, mine: true };

describe("互联电脑会话的输入框：收不收会话引用", () => {
  test("助手认得会话引用（sessionRefs）就收，拖进来的是胶囊；老助手、还没同步过都拒，拒的那一句照旧", () => {
    const snapshot = { workspaces: [{ host: "gpubox", dir: "/srv/a", sessionRefs: true }, { host: "studio", dir: "/srv/b" }] } as unknown as RemoteSnapshot;
    assert.equal(refsAcceptedOn(snapshot, "gpubox", "/srv/a"), true);
    assert.equal(refsAcceptedOn(snapshot, "studio", "/srv/b"), false);
    assert.equal(refsAcceptedOn("loading", "gpubox", "/srv/a"), false);
    assert.equal(refsAcceptedOn(null, "gpubox", "/srv/a"), false);
    const types = ["application/x-orbita-task"];
    assert.equal(refDropOf(types, !refsAcceptedOn(snapshot, "gpubox", "/srv/a")), "task");
    assert.equal(refDropOf(["application/x-orbita-linked-session"], !refsAcceptedOn(snapshot, "gpubox", "/srv/a")), "linked");
    assert.equal(refDropOf(types, !refsAcceptedOn(snapshot, "studio", "/srv/b")), "refuse");
  });
});

describe("输入框上方那几行（linkedShareScope）", () => {
  test("本机会话按从那台看的判定；同一台上的不出行；另一台上的出「在另一台」", () => {
    const metas = [meta(A, { workspaceId: null }), meta(B, { workspaceId: null, keepLocal: true })];
    const draft = `${taskRefToken(A)} ${taskRefToken(B)} ${linkedRefToken(sameHost.ref)} ${linkedRefToken(otherHost.ref)}`;
    const scope = linkedShareScope({ draft, metas, linked: [sameHost, otherHost], host: "gpubox", links: [link("gpubox", "c1")], choices: new Map() });
    assert.deepEqual(
      scope.lines.map((line) => [line.title, line.verdict, line.choice, line.share]),
      [
        ["t-aaaa", "opens", "open", "open"],
        ["t-bbbb", "kept-local", "name", "name"],
        ["另一台的", "elsewhere", null, "elsewhere"],
      ],
    );
    const noLink = linkedShareScope({ draft: taskRefToken(B), metas, linked: [], host: "gpubox", links: [link("labbox", "c2")], choices: new Map() });
    assert.deepEqual(noLink.lines.map((line) => [line.verdict, line.share]), [["unavailable", "name"]]);
  });
});

describe("输入框上方那几行的话：留在本地的那条只说队友（那边的智能体照样拿到全文）", () => {
  const kept = meta(B, { workspaceId: null, keepLocal: true, title: "私下的笔记" });
  const plain = meta(A, { workspaceId: null, title: "对照表" });
  const lineOf = (links: CloudLinkView[], choices: Map<string, "open" | "name"> = new Map()) => {
    const scope = linkedShareScope({ draft: `${taskRefToken(B)} ${taskRefToken(A)}`, metas: [kept, plain], linked: [], host: "gpubox", links, choices });
    return { kept: scope.lines.find((line) => line.key === `task:${B}`), plain: scope.lines.find((line) => line.key === `task:${A}`) };
  };

  test("没有通往那台的共享关联：同普通的那条「队友只看到名字」，没有键，不提智能体", () => {
    const { kept: k, plain: p } = lineOf([link("labbox", "c2")]);
    assert.ok(k !== undefined && p !== undefined);
    assert.equal(shareLineSentence(k, zh), "队友只看到「私下的笔记」这个名字");
    assert.equal(shareLineSentence(k, en), 'Teammates see only the name "私下的笔记"');
    assert.ok(!/智能体|agent/.test(shareLineSentence(k, zh) + shareLineSentence(k, en)));
    assert.equal(k.choice, null);
    assert.equal(shareLineSentence(p, zh), "队友只看到「对照表」这个名字");
  });

  test("有通往那台的关联：同本机共享着的会话里那句「留在本地，队友只看到名字」，带「开给队友」；选了之后是原来那句「发送后队友能打开」", () => {
    const { kept: k, plain: p } = lineOf([link("gpubox", "c1")]);
    assert.ok(k !== undefined && p !== undefined);
    assert.equal(shareLineSentence(k, zh), "「私下的笔记」留在本地，队友只看到名字");
    assert.equal(shareLineSentence(k, en), '"私下的笔记" is kept local, so teammates see only its name');
    assert.equal(k.choice, "name");
    assert.equal(shareLineSentence(p, zh), "发送后队友也能打开「对照表」");
    const opened = lineOf([link("gpubox", "c1")], new Map([[`task:${B}`, "open"]])).kept;
    assert.ok(opened !== undefined);
    assert.equal(shareLineSentence(opened, zh), "发送后队友能打开「私下的笔记」，它不再留在本地");
    assert.equal(opened.share, "open");
  });

  test("本机共享着的会话里那几行不变：留在本地的仍只说队友", () => {
    const writing = meta("cccccccc-3333-4333-8333-333333333333", { title: "写的这条" });
    const scope = shareScope({
      draft: taskRefToken(B),
      metas: [writing, kept],
      linked: [],
      quotes: [],
      writing,
      workspaceId: WS,
      keepLocalNext: false,
      links: [link("gpubox", "c1")],
      choices: new Map(),
    });
    const line = scope?.lines[0];
    assert.ok(line !== undefined);
    assert.equal(shareLineSentence(line, zh), "「私下的笔记」留在本地，队友只看到名字");
  });

  test("同一条会话拖了两次只出一行；自己共享在另一台的本机会话说「在另一台互联电脑上」", () => {
    const twice = linkedShareScope({ draft: `${taskRefToken(A)} 再看 ${taskRefToken(A)}`, metas: [plain], linked: [], host: "gpubox", links: [link("gpubox", "c1")], choices: new Map() });
    assert.equal(twice.lines.length, 1);
    const shared = meta(A, { title: "共享在 labbox 的" });
    const elsewhere = linkedShareScope({ draft: taskRefToken(A), metas: [shared], linked: [], host: "gpubox", links: [link("labbox", "c2")], choices: new Map() });
    assert.deepEqual(elsewhere.lines.map((line) => [line.verdict, line.share]), [["elsewhere", "elsewhere"]]);
  });
});

describe("发送时的正文与 refs（linkedSendOf）", () => {
  test("每颗胶囊一条 ref（重复的只一条），开给队友的本机会话带 open；正文是标签，折回来还是那几颗胶囊", () => {
    const metas = [meta(A, { workspaceId: null }), meta(B, { workspaceId: null, keepLocal: true })];
    const draft = `看 ${taskRefToken(A)} 和 ${taskRefToken(B)} 还有 ${linkedRefToken(sameHost.ref)} ${taskRefToken(A)}`;
    const linked = [sameHost];
    const scope = linkedShareScope({ draft, metas, linked, host: "gpubox", links: [link("gpubox", "c1")], choices: new Map() });
    const sent = linkedSendOf({ draft, metas, linked, scope });
    assert.deepEqual(sent.refs, [{ kind: "task", id: A, open: true }, { kind: "task", id: B }, { kind: "linked", ref: sameHost.ref }]);
    assert.ok(sent.text.includes(`<referenced_task id="${A}"`) && sent.text.includes('share="open"'), sent.text);
    const back = collapseTaskTags(sent.text);
    assert.deepEqual(back.tasks.map((task) => task.id), [A, B, A]);
    assert.deepEqual(back.linked.map((entry) => entry.ref), [sameHost.ref]);
  });

  test("发之前拿掉了胶囊：refs 是空的，主进程什么都不交", () => {
    const sent = linkedSendOf({ draft: "只有字", metas: [meta(A)], linked: [sameHost], scope: null });
    assert.deepEqual(sent.refs, []);
    assert.equal(sent.text, "只有字");
  });
});

describe("互联电脑上的会话里一颗本机会话胶囊点开去哪（cloudTaskRefOutcome）", () => {
  const copy = (id: string): RemoteWorkspace["sessions"][number] => ({
    host: "gpubox",
    dir: "/srv/a",
    id,
    title: "被引用的",
    author: { id: "bb".repeat(16), name: "Sam" },
    state: "idle",
    lastActiveAt: 1,
    origin: { kind: "mirror", linkId: LINK, syncedAt: 1, ownerOnline: true, readable: true },
  });
  const snapshotWith = (sessions: RemoteWorkspace["sessions"]): RemoteSnapshot =>
    ({ workspaces: [{ id: "ws-000000000001", host: "gpubox", dir: "/srv/a", name: "共享", me: "aa".repeat(16), connection: { status: "online", syncedAt: 1 }, sessions, notes: { open: [], done: [], doneTotal: 0 } }] }) as unknown as RemoteSnapshot;

  test("它的只读副本在同一台上列着 → 打开那份；看的人本机的 → 普通胶囊；都不是 → 只剩名字", () => {
    const opened = cloudTaskRefOutcome(snapshotWith([copy(A)]), "gpubox", { id: A, title: "x" }, new Set());
    assert.equal(opened.kind, "open");
    assert.equal(opened.kind === "open" ? opened.target.sessionId : "", A);
    assert.equal(cloudTaskRefOutcome(snapshotWith([copy(A)]), "labbox", { id: A, title: "x" }, new Set()).kind, "name");
    assert.equal(cloudTaskRefOutcome(snapshotWith([]), "gpubox", { id: A, title: "x" }, new Set([A])).kind, "mine");
    assert.equal(cloudTaskRefOutcome(snapshotWith([]), "gpubox", { id: B, title: "x" }, new Set([A])).kind, "name");
  });
});
