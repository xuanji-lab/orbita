import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteAuthor, RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import { collapseTaskTags, expandTaskTokens, linkedRefToken, resolveLinkedTokens } from "../../../../shared/task-ref.ts";
import { cloudRefOf } from "../../../../shared/remote-sessions.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { linkedDrag } from "../../shell/ref-drop.ts";
import { linkedChipName, linkedRefOf, linkedRefOfTarget, linkedSessionStore, linkedSessionsOf, linkedTargetOf, withCloudRef } from "./linked-sessions.ts";
import { remoteChatTarget, remoteOpenPlace, remoteTargetOfCloudCard } from "./remote-chat.ts";

const ME: RemoteAuthor = { id: "a".repeat(32), name: "我" };
const SAM: RemoteAuthor = { id: "b".repeat(32), name: "Sam Lee" };

const summary = (id: string, author: RemoteAuthor | null, extra: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary => ({
  host: "gpubox",
  dir: "/srv/gen",
  id,
  title: `title ${id}`,
  author,
  state: "idle",
  lastActiveAt: 1,
  ...extra,
});

const workspace = (host: string, sessions: RemoteSessionSummary[], me: string | null = ME.id): RemoteWorkspace => ({
  id: "ws-000000000001",
  host,
  dir: "/srv/gen",
  name: "生成模型",
  me,
  connection: { status: "online", syncedAt: 1 },
  sessions,
  notes: { items: [], truncated: false, people: [] },
});

const snapshot = (workspaces: RemoteWorkspace[]): RemoteSnapshot => ({ workspaces });

describe("linkedRefOf：一条会话的胶囊事实", () => {
  it("我的：cloud: 引用、标题，不写是谁的", () => {
    deepStrictEqual(linkedRefOf(workspace("gpubox", []), summary("s-1", ME)), {
      ref: "cloud:gpubox/ws-000000000001/s-1",
      title: "title s-1",
      owner: null,
      mine: true,
    });
  });
  it("队友的写他的名字；未署名的 owner 是 null；队友共享来的副本带上链路", () => {
    const ws = workspace("gpubox", []);
    deepStrictEqual(linkedRefOf(ws, summary("s-2", SAM)), { ref: "cloud:gpubox/ws-000000000001/s-2", title: "title s-2", owner: "Sam Lee", mine: false });
    deepStrictEqual(linkedRefOf(ws, summary("s-3", null)), { ref: "cloud:gpubox/ws-000000000001/s-3", title: "title s-3", owner: null, mine: false });
    const copy = summary("s-4", SAM, { origin: { kind: "mirror", linkId: "lk", syncedAt: 1, ownerOnline: true, readable: true } });
    strictEqual(linkedRefOf(ws, copy).ref, "cloud:gpubox/ws-000000000001/lk/s-4");
  });
  it("我还没起名（me 为 null）：我署名的也不算我的", () => {
    strictEqual(linkedRefOf(workspace("gpubox", [], null), summary("s-1", ME)).mine, false);
  });
});

describe("linkedSessionsOf / linkedTargetOf：快照里查", () => {
  const snap = snapshot([workspace("gpubox", [summary("s-1", ME), summary("s-2", SAM)]), workspace("gpubox2", [summary("s-1", SAM)])]);
  it("每台互联电脑的每一条都列出来；没快照是空的", () => {
    deepStrictEqual(
      linkedSessionsOf(snap).map((entry) => entry.ref),
      ["cloud:gpubox/ws-000000000001/s-1", "cloud:gpubox/ws-000000000001/s-2", "cloud:gpubox2/ws-000000000001/s-1"],
    );
    deepStrictEqual(linkedSessionsOf(null), []);
    deepStrictEqual(linkedSessionsOf("loading"), []);
  });
  it("按 ref 找回打开目标：我的去主对话区，队友的去右栏；两台名字相近的电脑上同 id 的会话不串", () => {
    const mine = linkedTargetOf(snap, "cloud:gpubox/ws-000000000001/s-1");
    const theirs = linkedTargetOf(snap, "cloud:gpubox2/ws-000000000001/s-1");
    strictEqual(mine?.host, "gpubox");
    strictEqual(theirs?.host, "gpubox2");
    strictEqual(mine === null ? null : remoteOpenPlace(mine), "main");
    strictEqual(theirs === null ? null : remoteOpenPlace(theirs), "panel");
  });
  it("快照里已经没有了：null（气泡里的胶囊只剩文字）", () => {
    strictEqual(linkedTargetOf(snap, "cloud:gpubox/ws-000000000001/gone"), null);
    strictEqual(linkedTargetOf(null, "cloud:gpubox/ws-000000000001/s-1"), null);
  });
  it("发送时按快照展开：我的 → referenced_task，队友的 → referenced_session；折回后还是同一颗 token", () => {
    const listed = linkedSessionsOf(snap);
    const draft = `看 ${linkedRefToken("cloud:gpubox/ws-000000000001/s-1")} 和 ${linkedRefToken("cloud:gpubox2/ws-000000000001/s-1")}`;
    const sent = expandTaskTokens(draft, [], listed);
    strictEqual(
      sent,
      '看 <referenced_task id="cloud:gpubox/ws-000000000001/s-1" title="title s-1" /> 和 <referenced_session ref="cloud:gpubox2/ws-000000000001/s-1" owner="Sam Lee" title="title s-1" />',
    );
    strictEqual(collapseTaskTags(sent).text, draft);
    strictEqual(resolveLinkedTokens(draft, listed).length, 2);
  });
});

describe("标题拖出去与侧栏那一行拖出去是同一份（每一种会话）", () => {
  const copy = (author: RemoteAuthor) =>
    summary(`m-${author.name}`, author, { origin: { kind: "mirror", linkId: "lk", syncedAt: 1, ownerOnline: true, readable: true } });
  const sessions = [summary("s-1", ME), summary("s-2", SAM), summary("s-3", null), copy(SAM), copy(ME)];
  const ws = workspace("gpubox", sessions);
  for (const session of sessions) {
    it(`${session.id}：顶栏 / 右栏标题与行的 payload 相同`, () => {
      const target = remoteChatTarget(ws, false, session);
      const fromTitle = linkedRefOfTarget(target);
      strictEqual(fromTitle === null, false);
      if (fromTitle === null) return;
      deepStrictEqual(linkedDrag(fromTitle), linkedDrag(linkedRefOf(ws, session)));
    });
  }
  it("新开的还拖不动", () => {
    strictEqual(linkedRefOfTarget(remoteChatTarget(ws, false, null)), null);
  });
  it("read_others 卡打开的目标没带引用：按快照补上之后同样拖得动，且与行一致", () => {
    const card = { host: "gpubox", dir: "/srv/gen", sessionId: "s-2", workspaceName: "生成模型", title: "title s-2", author: "Sam Lee", mine: false, me: ME.id, mode: "briefing" as const, roundCount: 1 };
    const bare = remoteTargetOfCloudCard(card);
    strictEqual(linkedRefOfTarget(bare), null);
    const filled = withCloudRef(snapshot([ws]), bare);
    const linked = linkedRefOfTarget(filled);
    deepStrictEqual(linked === null ? null : linkedDrag(linked), linkedDrag(linkedRefOf(ws, summary("s-2", SAM))));
    strictEqual(withCloudRef(null, bare), bare);
  });
  it("同一个会话 id 在工作区里出现几次（在这台跑的一条、两份不同链路的副本）：补上的是对得上的那一份的引用", () => {
    const ran = summary("s-9", SAM);
    const copyA = summary("s-9", SAM, { origin: { kind: "mirror", linkId: "lk-a", syncedAt: 1, ownerOnline: true, readable: true } });
    const copyB = summary("s-9", SAM, { origin: { kind: "mirror", linkId: "lk-b", syncedAt: 1, ownerOnline: true, readable: true } });
    const twins = workspace("gpubox", [ran, copyA, copyB]);
    for (const session of [copyB, copyA, ran]) {
      const target = { ...remoteChatTarget(twins, false, session) };
      delete target.cloudRef;
      strictEqual(withCloudRef(snapshot([twins]), target).cloudRef, cloudRefOf(twins, session));
    }
    strictEqual(cloudRefOf(twins, copyB), "cloud:gpubox/ws-000000000001/lk-b/s-9");
  });
});

describe("linkedChipName：胶囊上的名字（中英）", () => {
  it("我的只写标题；队友的写「谁 · 标题」；未署名写「未署名」；没标题写新会话", () => {
    strictEqual(linkedChipName({ ref: "cloud:h/w/s", title: "推第 3 节", owner: null, mine: true }, zh), "推第 3 节");
    strictEqual(linkedChipName({ ref: "cloud:h/w/s", title: "推第 3 节", owner: "Sam Lee", mine: false }, zh), "Sam Lee · 推第 3 节");
    strictEqual(linkedChipName({ ref: "cloud:h/w/s", title: "Fix the loader", owner: "Sam Lee", mine: false }, en), "Sam Lee · Fix the loader");
    strictEqual(linkedChipName({ ref: "cloud:h/w/s", title: "x", owner: null, mine: false }, zh), `${zh.remote.unsigned} · x`);
    strictEqual(linkedChipName({ ref: "cloud:h/w/s", title: "x", owner: null, mine: false }, en), `${en.remote.unsigned} · x`);
    strictEqual(linkedChipName({ ref: "cloud:h/w/s", title: "", owner: null, mine: true }, en), en.remoteChat.newTitle);
  });
});

describe("linkedSessionStore", () => {
  it("内容没变不换数组、不通知；变了才通知", () => {
    let calls = 0;
    const off = linkedSessionStore.subscribe(() => {
      calls += 1;
    });
    const entry = { ref: "cloud:h/w/s", title: "a", owner: null, mine: true };
    linkedSessionStore.set([entry]);
    const first = linkedSessionStore.get();
    linkedSessionStore.set([{ ...entry }]);
    strictEqual(linkedSessionStore.get(), first);
    strictEqual(calls, 1);
    linkedSessionStore.set([{ ...entry, title: "b" }]);
    strictEqual(calls, 2);
    off();
    linkedSessionStore.set([]);
  });
});
