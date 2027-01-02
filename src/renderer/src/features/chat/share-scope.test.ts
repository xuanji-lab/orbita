import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { TextQuote } from "../../../../shared/quote.ts";
import type { CloudLinkView } from "../../../../shared/remote-setup.ts";
import type { SessionMeta } from "../../../../shared/session.ts";
import { collapseTaskTags, expandTaskTokens, linkedRefToken, taskRefToken, type LinkedSessionRef } from "../../../../shared/task-ref.ts";
import { copyLinkOfView, openableOnSend, sessionLinkKey } from "../../../../shared/cloud-mirror.ts";
import { cloudRefHost, openedOnSend, shareOfScope, shareScope, writingLink, type ShareChoice } from "./share-scope.ts";

const S = "aaaaaaaa-1111-4111-8111-111111111111";
const OPEN = "bbbbbbbb-2222-4222-8222-222222222222";
const KEPT = "cccccccc-3333-4333-8333-333333333333";
const ELSE = "dddddddd-4444-4444-8444-444444444444";
const SAME = "eeeeeeee-5555-4555-8555-555555555555";
const WS1 = "0a0a0a0a-0000-4000-8000-000000000001";
const WS2 = "0b0b0b0b-0000-4000-8000-000000000002";
const WS3 = "0c0c0c0c-0000-4000-8000-000000000003";

function meta(id: string, workspaceId: string | null, title: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title,
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  };
}

function link(localWorkspaceId: string, computerId: string, computerName: string, state: CloudLinkView["state"] = "synced"): CloudLinkView {
  return {
    localWorkspaceId,
    linkId: `link-${localWorkspaceId.slice(0, 4)}`,
    computerId,
    computerName,
    cloudWorkspaceId: "ws-0123456789ab",
    cloudWorkspaceName: "x",
    state,
    syncedAt: 1,
    pendingSessions: 0,
    rejectedSessions: 0,
    failure: null,
  };
}

const LINKS = [link(WS1, "c-gpu", "gpubox"), link(WS3, "c-lab", "labbox")];
const METAS = [
  meta(S, WS1, "写的这条"),
  meta(OPEN, WS2, "没共享的"),
  meta(KEPT, WS2, "留在本地的", { keepLocal: true }),
  meta(ELSE, WS3, "另一台上的"),
  meta(SAME, WS1, "同一台上的"),
];
const DRAFT = `看 ${taskRefToken(OPEN)} ${taskRefToken(KEPT)} ${taskRefToken(ELSE)} ${taskRefToken(SAME)} ${taskRefToken(S)}`;

function scopeOf(patch: Partial<Parameters<typeof shareScope>[0]> = {}) {
  return shareScope({
    draft: DRAFT,
    metas: METAS,
    linked: [],
    writing: METAS[0] ?? null,
    workspaceId: WS1,
    keepLocalNext: false,
    links: LINKS,
    choices: new Map(),
    ...patch,
  });
}

describe("正在写的会话共不共享（writingLink）", () => {
  test("已有会话：在上传才有；留在本地、子会话、工作区没共享、关联在停止共享都没有", () => {
    assert.equal(writingLink({ writing: meta(S, WS1, ""), workspaceId: null, keepLocalNext: false, links: LINKS })?.computerName, "gpubox");
    assert.equal(writingLink({ writing: meta(S, WS1, "", { keepLocal: true }), workspaceId: null, keepLocalNext: false, links: LINKS }), null);
    assert.equal(writingLink({ writing: meta(S, WS1, "", { parentId: OPEN }), workspaceId: null, keepLocalNext: false, links: LINKS }), null);
    assert.equal(writingLink({ writing: meta(S, WS2, ""), workspaceId: null, keepLocalNext: false, links: LINKS }), null);
    assert.equal(writingLink({ writing: meta(S, WS1, ""), workspaceId: null, keepLocalNext: false, links: [link(WS1, "c-gpu", "gpubox", "pending-unlink")] }), null);
  });
  test("单独共享着的：在上传；之后又设成留在本地：不上传（同上传侧的 copyLinksOf）", () => {
    const single = link(sessionLinkKey(S), "c-gpu", "gpubox");
    assert.equal(writingLink({ writing: meta(S, WS2, ""), workspaceId: null, keepLocalNext: false, links: [single] })?.localWorkspaceId, sessionLinkKey(S));
    assert.equal(writingLink({ writing: meta(S, WS2, "", { keepLocal: true }), workspaceId: null, keepLocalNext: false, links: [single] }), null);
    assert.equal(writingLink({ writing: meta(S, WS1, ""), workspaceId: null, keepLocalNext: false, links: [...LINKS, single] })?.localWorkspaceId, sessionLinkKey(S), "与工作区那条同一处：副本归单独共享的那条");
  });
  test("新会话：按要落进的工作区；开了「这条先不共享」就没有", () => {
    assert.equal(writingLink({ writing: null, workspaceId: WS1, keepLocalNext: false, links: LINKS })?.computerId, "c-gpu");
    assert.equal(writingLink({ writing: null, workspaceId: WS1, keepLocalNext: true, links: LINKS }), null);
    assert.equal(writingLink({ writing: null, workspaceId: null, keepLocalNext: false, links: LINKS }), null);
  });
});

describe("输入框上方的几行（shareScope）", () => {
  test("不共享的会话里什么都没有（null），发出去的标签也不带 share", () => {
    const scope = scopeOf({ writing: meta(S, WS2, "私有") });
    assert.equal(scope, null);
    const sent = expandTaskTokens(DRAFT, METAS, [], shareOfScope(scope));
    assert.equal(sent.includes("share="), false);
    assert.deepEqual(openedOnSend(scope), []);
  });

  test("每条引用一行（自己不算）：会开的默认开、留在本地的默认只给名字、另一台的说在别处、同一台共享着的说已经能开", () => {
    const scope = scopeOf();
    assert.ok(scope !== null);
    assert.deepEqual(
      scope.lines.map((line) => [line.title, line.verdict, line.choice, line.share]),
      [
        ["没共享的", "opens", "open", "open"],
        ["留在本地的", "kept-local", "name", "name"],
        ["另一台上的", "elsewhere", null, "elsewhere"],
        ["同一台上的", "already", null, "open"],
      ],
    );
  });

  test("发出去：默认的那条进 openRefs，其余照实写 share；选了只给名字的不开", () => {
    const sent = expandTaskTokens(DRAFT, METAS, [], shareOfScope(scopeOf()));
    assert.deepEqual(openedOnSend(scopeOf()), [OPEN, SAME]);
    const tasks = collapseTaskTags(sent).tasks;
    assert.equal(tasks.find((task) => task.id === OPEN)?.share, "open");
    assert.equal(tasks.find((task) => task.id === KEPT)?.share, "name");
    assert.equal(tasks.find((task) => task.id === ELSE)?.share, "elsewhere");
    const nameOnly = scopeOf({ choices: new Map<string, ShareChoice>([[`task:${OPEN}`, "name"]]) });
    assert.equal(nameOnly?.lines[0]?.choice, "name");
    assert.deepEqual(openedOnSend(nameOnly), [SAME]);
    assert.equal(collapseTaskTags(expandTaskTokens(DRAFT, METAS, [], shareOfScope(nameOnly))).tasks.find((task) => task.id === OPEN)?.share, "name");
  });

  test("留在本地的特意打开：写 open、进 openRefs；没特意打开的不进", () => {
    const opened = scopeOf({ choices: new Map<string, ShareChoice>([[`task:${KEPT}`, "open"]]) });
    assert.equal(collapseTaskTags(expandTaskTokens(DRAFT, METAS, [], shareOfScope(opened))).tasks.find((task) => task.id === KEPT)?.share, "open");
    assert.deepEqual(openedOnSend(opened), [OPEN, KEPT, SAME]);
    assert.equal(openedOnSend(scopeOf()).includes(KEPT), false);
  });

  test("子会话、所在工作区正在停止共享的：只给名字（share=name），不进 openRefs，也没有开关", () => {
    const CHILD = "ffffffff-6666-4666-8666-666666666666";
    const STOPPING = "abababab-7777-4777-8777-777777777777";
    const WS4 = "0d0d0d0d-0000-4000-8000-000000000004";
    const metas = [...METAS, meta(CHILD, WS2, "子会话", { parentId: OPEN }), meta(STOPPING, WS4, "停止共享中的")];
    const scope = scopeOf({
      draft: `${taskRefToken(CHILD)} ${taskRefToken(STOPPING)}`,
      metas,
      links: [...LINKS, link(WS4, "c-gpu", "gpubox", "pending-unlink")],
      choices: new Map<string, ShareChoice>([[`task:${CHILD}`, "open"], [`task:${STOPPING}`, "open"]]),
    });
    assert.deepEqual(scope?.lines.map((line) => [line.title, line.verdict, line.choice, line.share]), [
      ["子会话", "unavailable", null, "name"],
      ["停止共享中的", "unavailable", null, "name"],
    ]);
    assert.deepEqual(openedOnSend(scope ?? null), []);
    const tasks = collapseTaskTags(expandTaskTokens(`${taskRefToken(CHILD)} ${taskRefToken(STOPPING)}`, metas, [], shareOfScope(scope ?? null))).tasks;
    assert.deepEqual(tasks.map((task) => task.share), ["name", "name"]);
  });

  test("不能选的行上存着的选择不起作用（另一台上的永远是 elsewhere）", () => {
    const scope = scopeOf({ choices: new Map<string, ShareChoice>([[`task:${ELSE}`, "open"]]) });
    assert.equal(scope?.lines.find((line) => line.title === "另一台上的")?.share, "elsewhere");
  });

  test("互联电脑会话的引用：在另一台上的一行 elsewhere，同一台上的不出行、不写 share", () => {
    const far: LinkedSessionRef = { ref: "cloud:labbox/ws-0123456789ab/x", title: "实验室那台的", owner: "Sam Lee", mine: false };
    const near: LinkedSessionRef = { ref: "cloud:gpubox/ws-0123456789ab/y", title: "同一台的", owner: "Sam Lee", mine: false };
    const draft = `${linkedRefToken(far.ref)} ${linkedRefToken(near.ref)}`;
    const scope = scopeOf({ draft, linked: [far, near] });
    assert.deepEqual(scope?.lines.map((line) => [line.title, line.share]), [["实验室那台的", "elsewhere"]]);
    const sent = expandTaskTokens(draft, [], [far, near], shareOfScope(scope));
    assert.equal(collapseTaskTags(sent).linked.find((entry) => entry.ref === far.ref)?.share, "elsewhere");
    assert.equal(collapseTaskTags(sent).linked.find((entry) => entry.ref === near.ref)?.share, undefined);
    assert.equal(cloudRefHost(far.ref), "labbox");
    assert.equal(cloudRefHost("cloud:"), null);
  });

  test("引用卡出自本机另一条会话：与拖进来的胶囊同一行（按会话去重），按同样的规则开；进 openRefs", () => {
    const quotes: TextQuote[] = [
      { text: "一段", messageId: "m", role: "assistant", task: { id: OPEN, title: "没共享的" } },
      { text: "又一段", messageId: "n", role: "assistant", task: { id: KEPT, title: "留在本地的" } },
      { text: "还是那条", messageId: "o", role: "user", task: { id: OPEN, title: "没共享的" } },
    ];
    const scope = scopeOf({ draft: taskRefToken(OPEN), quotes });
    assert.deepEqual(scope?.lines.map((line) => [line.key, line.verdict, line.share]), [
      [`task:${OPEN}`, "opens", "open"],
      [`task:${KEPT}`, "kept-local", "name"],
    ]);
    assert.deepEqual(openedOnSend(scope), [OPEN]);
    const opened = scopeOf({ draft: "", quotes, choices: new Map<string, ShareChoice>([[`task:${KEPT}`, "open"]]) });
    assert.deepEqual(openedOnSend(opened), [OPEN, KEPT]);
    const ordered = scopeOf({ draft: taskRefToken(SAME), quotes: quotes.slice(1, 2) });
    assert.deepEqual(ordered?.lines.map((line) => line.key), [`task:${KEPT}`, `task:${SAME}`], "引用卡在输入框上面，它们的行在前");
  });

  test("引用卡出自同伴的会话、互联电脑上的会话、写的这条自己、本机没有的会话：不出行", () => {
    const GONE = "99999999-9999-4999-8999-999999999999";
    const quotes: TextQuote[] = [
      { text: "同伴的", messageId: "m", role: "assistant", session: { ref: "cloud:gpubox/ws-0123456789ab/x", owner: "Sam Lee", title: "那边的" } },
      { text: "我在那台上的", messageId: "n", role: "assistant", task: { id: "cloud:labbox/ws-0123456789ab/y", title: "我的" } },
      { text: "我在这台上的", messageId: "r", role: "assistant", task: { id: "cloud:gpubox/ws-0123456789ab/z", title: "我的" } },
      { text: "自己的", messageId: "o", role: "user", task: { id: S, title: "写的这条" } },
      { text: "删掉了的", messageId: "p", role: "user", task: { id: GONE, title: "没了" } },
      { text: "本条的", messageId: "q", role: "user" },
    ];
    assert.deepEqual(scopeOf({ draft: "", quotes })?.lines, []);
  });

  test("只给名字和另一台上的不进 openRefs；已经能开的进（发出去也写 open）", () => {
    const scope = scopeOf({ choices: new Map<string, ShareChoice>([[`task:${OPEN}`, "name"]]) });
    assert.deepEqual(
      scope?.lines.filter((line) => line.share !== "open").map((line) => line.key),
      [`task:${OPEN}`, `task:${KEPT}`, `task:${ELSE}`],
    );
    assert.deepEqual(openedOnSend(scope), [SAME]);
  });
});

describe("共享出去的聊天里写", () => {
  const CHAT = "12121212-1212-4121-8121-121212121212";
  const NEVER = "34343434-3434-4343-8343-343434343434";
  const BACK = "56565656-5656-4565-8565-565656565656";
  const shared = meta(CHAT, null, "共享的聊天", { kind: "chat", sharedTo: { workspaceId: WS1, linkId: "link-0a0a" } });

  test("共享着的聊天按它的关联算：出现那几行；关联换过（linkId 不同）或收回了就没有", () => {
    assert.equal(writingLink({ writing: shared, workspaceId: null, keepLocalNext: false, links: LINKS })?.computerName, "gpubox");
    const stale = meta(CHAT, null, "", { kind: "chat", sharedTo: { workspaceId: WS1, linkId: "link-old" } });
    assert.equal(writingLink({ writing: stale, workspaceId: null, keepLocalNext: false, links: LINKS }), null);
    assert.equal(writingLink({ writing: meta(CHAT, null, "", { kind: "chat" }), workspaceId: null, keepLocalNext: false, links: LINKS }), null);
  });

  test("引用的聊天：从没共享过的默认开，收回过的（keepLocal）默认只给名字；进 openRefs 的同任务会话", () => {
    const metas = [
      ...METAS,
      shared,
      meta(NEVER, null, "没共享过的聊天", { kind: "chat" }),
      meta(BACK, null, "收回的聊天", { kind: "chat", keepLocal: true }),
    ];
    const draft = `${taskRefToken(NEVER)} ${taskRefToken(BACK)} ${taskRefToken(OPEN)}`;
    const scope = scopeOf({ draft, metas, writing: shared, workspaceId: null });
    assert.deepEqual(scope?.lines.map((line) => [line.title, line.verdict, line.share]), [
      ["没共享过的聊天", "opens", "open"],
      ["收回的聊天", "kept-local", "name"],
      ["没共享的", "opens", "open"],
    ]);
    assert.deepEqual(openedOnSend(scope), [NEVER, OPEN]);
  });
});

describe("输入框说的与主进程发送时再判的同一个回答（都从写的会话的副本所在看）", () => {
  const single = { ...link(sessionLinkKey(S), "c-lab", "labbox"), linkId: "link-single", cloudWorkspaceId: "ws-ffffffffffff" };
  const cases: { name: string; links: CloudLinkView[] }[] = [
    { name: "只随工作区", links: LINKS },
    { name: "单独共享到另一台、工作区那条排在前面", links: [LINKS[0] as CloudLinkView, single, LINKS[1] as CloudLinkView] },
    { name: "单独共享到另一台、单独那条排在前面", links: [single, ...LINKS] },
    { name: "单独共享的那条停止共享中、同一处", links: [{ ...single, computerId: "c-gpu", computerName: "gpubox", cloudWorkspaceId: "ws-0123456789ab", state: "pending-unlink" }, ...LINKS] },
  ];
  for (const { name, links } of cases) {
    test(name, () => {
      const scope = scopeOf({ links, choices: new Map<string, ShareChoice>([[`task:${KEPT}`, "open"]]) });
      const ids = openedOnSend(scope);
      const main = openableOnSend({ writing: METAS[0] ?? null, ids, links: links.map(copyLinkOfView), metas: METAS });
      assert.deepEqual(main.open, ids, "界面说会开 / 已经能开的，主进程一条不丢；界面不说的，主进程也没得记");
      if (scope === null) assert.deepEqual(main, { open: [], unkeep: [] });
    });
  }
});
