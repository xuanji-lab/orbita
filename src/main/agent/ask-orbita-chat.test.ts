/**
 * 「问璇玑」开的聊天才带 linked_*：标记由应用在开它时填进首轮载荷，落进 meta，之后只看 meta。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { askOrbitaMark, isAskOrbitaChat } from "./ask-orbita-chat.ts";
import { parseSessionMeta, type SessionMeta } from "../../shared/session.ts";
import { chatSystemPrompt } from "../../agent/chat-prompt.ts";
import { chatSessionTools } from "../../agent/chat-tools.ts";
import { RequestBroker } from "../../agent/request-broker.ts";
import { LINKED_TOOL_NAMES } from "../../shared/linked-computer.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");

function meta(extra: Record<string, unknown>): SessionMeta {
  const parsed = parseSessionMeta({
    id: "c1",
    title: "",
    titleSource: "derived",
    cwd: "/w",
    workspaceId: null,
    piSessionFile: "/p.jsonl",
    pinned: false,
    archived: false,
    recentQueries: [],
    stats: null,
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  });
  assert.ok(parsed !== null);
  return parsed;
}

describe("「问璇玑」的聊天：整个生命里都带 linked_*", () => {
  test("首轮：聊天且载荷带着标记 → 落进 meta、这一轮就带", () => {
    assert.deepEqual(askOrbitaMark({ kind: "chat", askOrbita: true }), { askOrbita: true });
    assert.equal(isAskOrbitaChat(null, { kind: "chat", askOrbita: true }), true);
  });

  test("之后的轮次与重启之后：只看盘上的 meta（读回来还在），载荷里不带也照样有", () => {
    const stored = meta({ kind: "chat", askOrbita: true });
    const reread = parseSessionMeta(JSON.parse(JSON.stringify(stored)));
    assert.equal(reread?.askOrbita, true);
    assert.equal(isAskOrbitaChat(reread, {}), true);
    assert.equal(isAskOrbitaChat(reread, { kind: "chat" }), true);
  });
});

describe("别的聊天一件都没有，系统提示里也不提", () => {
  test("普通聊天：首轮没有标记、已有的 meta 没有标记 → 不带", () => {
    assert.deepEqual(askOrbitaMark({ kind: "chat" }), {});
    assert.equal(isAskOrbitaChat(null, { kind: "chat" }), false);
    assert.equal(isAskOrbitaChat(meta({ kind: "chat" }), { kind: "chat" }), false);
  });

  test("没有 linked 时：工具名单与注册都没有 linked_*，系统提示里不出现它们；有 linked 时提示里讲怎么用", () => {
    const plain = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "c1", folders: { own: "/w", readable: [] }, attachedImages: () => [], featuresOff: [] });
    for (const name of LINKED_TOOL_NAMES) {
      assert.ok(!plain.tools.includes(name));
      assert.ok(!plain.customTools.some((tool) => tool.name === name));
    }
    assert.doesNotMatch(chatSystemPrompt("/w", [], false), /linked_(computers|run|read_file|write_file)|互联电脑|team account/);
    const ask = chatSystemPrompt("/w", [], true);
    for (const name of LINKED_TOOL_NAMES) assert.ok(ask.includes(name), name);
  });
});

describe("标记由应用设，不由谁写的字决定", () => {
  test("已有的聊天：载荷后来带上标记也不算；只有 meta 说了才算", () => {
    assert.equal(isAskOrbitaChat(meta({ kind: "chat" }), { kind: "chat", askOrbita: true }), false);
  });

  test("meta 里的标记只认布尔 true，且只在聊天上；坏值丢掉", () => {
    assert.equal(meta({ kind: "chat", askOrbita: "yes" }).askOrbita, undefined);
    assert.equal(meta({ askOrbita: true }).askOrbita, undefined);
  });

  test("首轮的标记只从「问璇玑」那条路来：抽屉的新聊天传 askOrbita，发送时带进载荷；主进程建 meta 时落、开轮时按 meta 判", async () => {
    const drawer = await readFile(join(REPO, "src/renderer/src/shell/Drawer.tsx"), "utf8");
    assert.match(drawer, /askOrbita=\{activeTab === NEW_TASK_TAB && newChat\}/);
    const app = await readFile(join(REPO, "src/renderer/src/App.tsx"), "utf8");
    // 抽屉的新格只有「问璇玑」把它开成聊天
    assert.equal((app.match(/setDrawerFocus\(\{[^}]*chat: true/g) ?? []).length, 1);
    assert.match(app, /const askOrbita = \(\): void => \{[\s\S]{0,1600}setDrawerFocus\(\{ tab: NEW_TASK_TAB, token: drawerFocusTokenRef\.current, chat: true \}\)/);
    const ipc = await readFile(join(REPO, "src/main/agent/ipc.ts"), "utf8");
    assert.match(ipc, /\.\.\.askOrbitaMark\(input\),/);
    assert.match(ipc, /cloudSessions: await readAskOrbitaLinked\(input\),/);
  });
});

describe("转交给智能体与别的不变", () => {
  test("智能体会话（包括从聊天转交出来的）不落标记、不按它判", () => {
    assert.deepEqual(askOrbitaMark({ askOrbita: true }), {});
    assert.equal(isAskOrbitaChat(null, { askOrbita: true }), false);
    assert.equal(isAskOrbitaChat(meta({ askOrbita: true, fromChat: { chatId: "c1", afterItemId: "a1" } }), { askOrbita: true }), false);
  });
});
