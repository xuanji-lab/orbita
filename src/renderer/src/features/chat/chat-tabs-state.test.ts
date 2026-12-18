import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHAT_COLUMN_MIN_WIDTH,
  chatColumnWidth,
  chatTabColumnMarker,
  chatTabOpenChoices,
  chatTabTrackIndex,
  closeChatTab,
  createChatTabOpenGate,
  initialChatTabs,
  moveChatTabToTrack,
  openChatTab,
  revealChatColumn,
  syncChatTabSession,
  visibleChatTabRange,
} from "./chat-tabs-state.ts";
import { ChatTabViewStore } from "./chat-tabs-store.ts";

describe("chat tabs：标签集合与激活归属", () => {
  it("打开已有会话不重复；新任务拿 id 不换 key", () => {
    const initial = initialChatTabs();
    const opened = openChatTab(initial, { key: "tab-2", sessionId: null });
    assert.equal(opened.activeKey, "tab-2");
    const adopted = syncChatTabSession(opened.tabs, "tab-2", "session-b");
    assert.deepEqual(adopted, [
      { key: "main", sessionId: null },
      { key: "tab-2", sessionId: "session-b" },
    ]);
    const again = openChatTab(adopted, { key: "tab-3", sessionId: "session-b" });
    assert.equal(again.activeKey, "tab-2");
    assert.equal(again.tabs.length, 2);
  });

  it("关激活标签右邻优先，否则左邻；关后台标签不抢激活", () => {
    const tabs = [
      { key: "a", sessionId: "A" },
      { key: "b", sessionId: "B" },
      { key: "c", sessionId: "C" },
    ];
    assert.deepEqual(closeChatTab(tabs, "b", "b"), { tabs: [tabs[0], tabs[2]], activeKey: "c", resetKey: null });
    assert.deepEqual(closeChatTab(tabs, "c", "c"), { tabs: [tabs[0], tabs[1]], activeKey: "b", resetKey: null });
    assert.deepEqual(closeChatTab(tabs, "a", "b"), { tabs: [tabs[1], tabs[2]], activeKey: "b", resetKey: null });
  });

  it("打开失败后不在重渲染中重试，用户再点同一标签才重试并成功", async () => {
    const gate = createChatTabOpenGate();
    const outcomes = [false, true];
    let calls = 0;
    const openSession = async (_id: string): Promise<boolean> => outcomes[calls++] ?? false;
    const request = { key: "tab-2", sessionId: "A", viewedId: null, retryToken: 0 };
    assert.equal(await gate(request, openSession), false);
    await gate(request, openSession);
    assert.equal(calls, 1);
    assert.equal(await gate({ ...request, retryToken: 1 }, openSession), true);
    await gate({ ...request, retryToken: 1 }, openSession);
    assert.equal(calls, 2);
  });

  it("最后一枚关闭后留下同 key 的干净新任务", () => {
    const result = closeChatTab([{ key: "main", sessionId: "A" }], "main", "main");
    assert.deepEqual(result, { tabs: [{ key: "main", sessionId: null }], activeKey: "main", resetKey: "main" });
  });
});

describe("chat tabs：可读列宽与离屏窗口", () => {
  it("宽窗平分，窄窗溢出而不是挤窄", () => {
    assert.equal(chatColumnWidth(1200, 2), 600);
    assert.equal(CHAT_COLUMN_MIN_WIDTH, 480);
    assert.equal(chatColumnWidth(700, 2), CHAT_COLUMN_MIN_WIDTH);
    assert.equal(chatColumnWidth(320, 1), CHAT_COLUMN_MIN_WIDTH);
  });

  it("六枚标签只渲染视口内两列，滚到末尾找回第六枚", () => {
    const layout = { count: 6, viewportWidth: 960, columnWidth: 480, columns: 2 as const };
    assert.deepEqual(visibleChatTabRange({ ...layout, scrollLeft: 0 }), { start: 0, end: 2 });
    assert.deepEqual(visibleChatTabRange({ ...layout, scrollLeft: 240 }), { start: 0, end: 2 });
    assert.deepEqual(visibleChatTabRange({ ...layout, scrollLeft: 1920 }), { start: 4, end: 6 });
    assert.equal(revealChatColumn({ index: 5, scrollLeft: 0, viewportWidth: 960, columnWidth: 480 }), 1920);
    assert.equal(revealChatColumn({ index: 0, scrollLeft: 1920, viewportWidth: 960, columnWidth: 480 }), 0);
    assert.deepEqual(visibleChatTabRange({ ...layout, scrollLeft: 0, activeIndex: 5 }), { start: 4, end: 6 });
    assert.deepEqual(visibleChatTabRange({ ...layout, scrollLeft: 1920, activeIndex: 0 }), { start: 0, end: 2 });
    assert.deepEqual(visibleChatTabRange({ ...layout, scrollLeft: 0, viewportWidth: 0, activeIndex: 5 }), { start: 4, end: 6 });
  });
});

describe("chat tabs：顶部轨道归属与列几何", () => {
  it("双列按奇偶分轨，移动后 key 与其它标签相对顺序保留", () => {
    const tabs = ["a", "b", "c", "d"].map((key) => ({ key, sessionId: key.toUpperCase() }));
    assert.deepEqual(tabs.map((_, index) => chatTabTrackIndex(index, 2)), [0, 1, 0, 1]);
    assert.deepEqual(tabs.map((_, index) => chatTabTrackIndex(index, 1)), [0, 0, 0, 0]);
    const moved = moveChatTabToTrack(tabs, "a", 1, 2);
    assert.deepEqual(moved.map((tab) => tab.key), ["b", "c", "d", "a"]);
    assert.equal(chatTabTrackIndex(moved.findIndex((tab) => tab.key === "a"), 2), 1);
    assert.deepEqual(moveChatTabToTrack(tabs, "missing", 1, 2), tabs);
    assert.deepEqual(moveChatTabToTrack(tabs, "a", 1, 1), tabs);
  });

  it("活动列短线跟横滚走，离屏不画，部分可见也不越界", () => {
    assert.deepEqual(chatTabColumnMarker({ index: 0, scrollLeft: 0, viewportWidth: 960, columnWidth: 480 }), { left: 8, width: 32 });
    assert.deepEqual(chatTabColumnMarker({ index: 1, scrollLeft: 240, viewportWidth: 960, columnWidth: 480 }), { left: 248, width: 32 });
    assert.equal(chatTabColumnMarker({ index: 3, scrollLeft: 0, viewportWidth: 960, columnWidth: 480 }), null);
    assert.equal(chatTabColumnMarker({ index: 0, scrollLeft: 960, viewportWidth: 960, columnWidth: 480 }), null);
  });
});

describe("chat tabs：打开已有只渲染最近 / 命中前 50", () => {
  const sessions = Array.from({ length: 2000 }, (_, index) => ({
    id: `id-${index}`,
    title: index === 1999 ? "第 1999 条 Needle 会话" : `旧会话 ${index}`,
  }));

  it("近 2000 条默认只给最近 50，搜索能找到第 1999 条且命中集仍 capped", () => {
    const recent = chatTabOpenChoices(sessions, "");
    assert.equal(recent.length, 50);
    assert.equal(recent[0]?.id, "id-0");
    assert.equal(recent.some((meta) => meta.id === "id-1999"), false);
    assert.deepEqual(chatTabOpenChoices(sessions, "needle").map((meta) => meta.id), ["id-1999"]);
    const broad = chatTabOpenChoices(sessions, "旧会话");
    assert.equal(broad.length, 50);
    assert.equal(broad.some((meta) => meta.id === "id-1999"), false);
  });
});

describe("chat tabs：活动视图发布", () => {
  it("函数闭包换引用不循环通知，草稿变化才通知", () => {
    const store = new ChatTabViewStore<{ draft: string; setDraft: () => void }>();
    let revisions = 0;
    store.subscribe(() => {
      revisions += 1;
    });
    store.publish("tab", { draft: "甲", setDraft: () => undefined });
    store.publish("tab", { draft: "甲", setDraft: () => undefined });
    assert.equal(revisions, 1);
    store.publish("tab", { draft: "乙", setDraft: () => undefined });
    assert.equal(revisions, 2);
    assert.equal(store.get("tab")?.draft, "乙");
  });
});
