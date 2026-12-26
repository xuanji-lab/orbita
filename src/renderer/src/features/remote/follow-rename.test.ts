import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { RemoteSnapshot, RemoteWorkspace } from "../../../../shared/remote-sessions.ts";
import { followRenamedTarget } from "./follow-rename.ts";
import { linkedSessionsOf, linkedTargetOf } from "./linked-sessions.ts";
import { remoteChoiceOf, renameChoiceHosts, setRemoteChoice } from "./remote-choice.ts";
import { hostGone } from "./remote-chat.ts";
import { remoteDraftOf, renameDraftHosts, setRemoteDraft } from "./remote-draft.ts";
import { echoOf, renameEchoHosts, setEchoOf } from "./remote-echo.ts";
import { renameEngineHosts, storedEnginePick, storeEnginePick } from "./remote-engine-pick.ts";

const OLD = "old-box";
const NEW = "lab";
const renamed = { [OLD]: NEW };
const SID = "aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa";

function memoryStorage(): { getItem(key: string): string | null; setItem(key: string, value: string): void } {
  const items = new Map<string, string>();
  return { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value) };
}

const pick = { kind: "orbita" as const, choice: { providerId: "north", modelId: "north-a", thinkingLevel: "high" as const } };

describe("改名之后：本机记着的跟到新名字", () => {
  test("记着的引擎还是记着的那个", () => {
    const storage = memoryStorage();
    storeEnginePick(OLD, "/w", pick, storage);
    storeEnginePick("other", "/w", { kind: "claude-code" }, storage);
    renameEngineHosts(renamed, storage);
    assert.deepEqual(storedEnginePick(NEW, "/w", storage), pick);
    assert.equal(storedEnginePick(OLD, "/w", storage), null);
    assert.deepEqual(storedEnginePick("other", "/w", storage), { kind: "claude-code" });
  });

  test("新名字下已经有一份：留新的那份", () => {
    const storage = memoryStorage();
    storeEnginePick(OLD, "/w", pick, storage);
    storeEnginePick(NEW, "/w", { kind: "claude-code" }, storage);
    renameEngineHosts(renamed, storage);
    assert.deepEqual(storedEnginePick(NEW, "/w", storage), { kind: "claude-code" });
  });

  test("改名前那条会话的草稿、选的模型与思考档", () => {
    const storage = memoryStorage();
    setRemoteDraft({ host: OLD, dir: "/w", sessionId: SID, isNew: false }, "写了一半", storage);
    setRemoteChoice(OLD, "/w", { model: "opus", effort: "high" }, storage);
    renameDraftHosts(renamed, storage);
    renameChoiceHosts(renamed, storage);
    assert.equal(remoteDraftOf({ host: NEW, dir: "/w", sessionId: SID, isNew: false }, storage), "写了一半");
    assert.equal(remoteDraftOf({ host: OLD, dir: "/w", sessionId: SID, isNew: false }, storage), "");
    assert.deepEqual(remoteChoiceOf(NEW, "/w", storage), { model: "opus", effort: "high" });
  });

  test("发出去还没在记录里出现的那句", () => {
    const echo = { turnId: "0123456789ab", text: "你好", sentAt: 1, seenRunning: false };
    setEchoOf({ host: OLD, dir: "/w", sessionId: SID }, echo as Parameters<typeof setEchoOf>[1]);
    renameEchoHosts(renamed);
    assert.equal(echoOf({ host: NEW, dir: "/w", sessionId: SID })?.text, "你好");
    assert.equal(echoOf({ host: OLD, dir: "/w", sessionId: SID }), null);
  });

  test("开着的那条：名字与 cloud: 引用换掉；没要换的原样（同一个对象）", () => {
    const target = { host: OLD, dir: "/w", sessionId: SID, cloudRef: `cloud:${OLD}/ws-1/${SID}` };
    assert.deepEqual(followRenamedTarget(renamed, target), { host: NEW, dir: "/w", sessionId: SID, cloudRef: `cloud:${NEW}/ws-1/${SID}` });
    const other = { host: "other", dir: "/w" };
    assert.equal(followRenamedTarget(renamed, other), other);
    assert.equal(followRenamedTarget(undefined, target), target);
  });
});

describe("改名之后：带旧名字的会话胶囊", () => {
  const workspace: RemoteWorkspace = {
    id: "ws-1",
    host: NEW,
    dir: "/w",
    name: "w",
    me: null,
    connection: { status: "online", syncedAt: 1 },
    sessions: [{ host: NEW, dir: "/w", id: SID, title: "实验记录", author: null, state: "idle", lastActiveAt: 1 }],
    notes: { items: [], truncated: false, people: [] },
  };
  const snapshot: RemoteSnapshot = { workspaces: [workspace], renamed };
  test("旧引用也列着（能点、发送时能展开），点开找到现在那条", () => {
    assert.deepEqual(
      linkedSessionsOf(snapshot).map((entry) => entry.ref),
      [`cloud:${NEW}/ws-1/${SID}`, `cloud:${OLD}/ws-1/${SID}`],
    );
    assert.equal(linkedTargetOf(snapshot, `cloud:${OLD}/ws-1/${SID}`)?.host, NEW);
    assert.deepEqual(linkedSessionsOf({ workspaces: [workspace] }).length, 1);
  });

  test("哪儿都找不到这个名字才说「改了名或移除了」；快照还没到不下结论", () => {
    assert.equal(hostGone(snapshot, NEW), false);
    assert.equal(hostGone(snapshot, OLD), false);
    assert.equal(hostGone(snapshot, "vanished"), true);
    assert.equal(hostGone("loading", "vanished"), false);
    assert.equal(hostGone(null, "vanished"), false);
  });
});

describe("改名之后：开着的会话不重开", () => {
  const app = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
  const chat = readFileSync(new URL("./RemoteChat.tsx", import.meta.url), "utf8");
  test("主对话区那条用开它时的键；先搬本机记着的，再换开着的", () => {
    assert.match(app, /key=\{remoteChatKey\(remoteChat\)\}/);
    assert.match(app, /migrateRenamedStores\(renamedNow\);\s*reportEnginePicks\(\);\s*setRemoteChat\(/);
    assert.match(app, /remoteChatKeyAlias\.current\.set\(remoteChatKeyOf\(next\), remoteChatKeyAlias\.current\.get\(before\) \?\? before\)/);
  });
  test("RemoteChat 里换了电脑名不清掉发出去的那句、这条会话里换过的引擎", () => {
    assert.match(chat, /useEffect\(\(\) => setOutgoing\(null\), \[target\.dir, target\.sessionId\]\);/);
    assert.match(chat, /useEffect\(\(\) => setSessionPick\(null\), \[target\.dir, target\.sessionId\]\);/);
  });
});
