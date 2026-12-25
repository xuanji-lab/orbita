import { match, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudLinkView } from "../../../shared/remote-setup.ts";
import type { SessionMeta } from "../../../shared/session.ts";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import { sharePreview, shareStateLine } from "./share-text.ts";

const NOW = new Date(2026, 11, 19, 15, 0).getTime();
const HOUR = 3_600_000;

function link(patch: Partial<CloudLinkView>): CloudLinkView {
  return {
    localWorkspaceId: "w1",
    linkId: "lk-0123456789abcdef",
    computerId: "c1",
    computerName: "Lab box",
    cloudWorkspaceId: "ws-0123456789ab",
    cloudWorkspaceName: "game",
    state: "synced",
    syncedAt: NOW - 3 * HOUR,
    pendingSessions: 0,
    rejectedSessions: 0,
    failure: null,
    ...patch,
  };
}

describe("共享状态的一句（主人侧）：「多久前同步」的拼法", () => {
  it("中文：时长补「前」，昨天直接接，日期空一格；永不出「昨天前」「12-10前」", () => {
    strictEqual(shareStateLine(link({}), NOW, zh), "已是最新 · 3 小时前同步");
    strictEqual(shareStateLine(link({ syncedAt: NOW - 20 * 60_000 }), NOW, zh), "已是最新 · 20 分钟前同步");
    strictEqual(shareStateLine(link({ syncedAt: NOW - 10_000 }), NOW, zh), "已是最新 · 刚刚同步");
    const yesterday = new Date(2026, 11, 18, 20, 0).getTime();
    strictEqual(shareStateLine(link({ syncedAt: yesterday }), NOW, zh), "已是最新 · 昨天同步");
    strictEqual(shareStateLine(link({ syncedAt: NOW - 3 * 24 * HOUR }), NOW, zh), "已是最新 · 3 天前同步");
    const longAgo = new Date(2026, 11, 10, 9, 0).getTime();
    strictEqual(shareStateLine(link({ syncedAt: longAgo }), NOW, zh), "已是最新 · 12-10 同步");
    strictEqual(shareStateLine(link({ syncedAt: new Date(2025, 5, 1).getTime() }), NOW, zh), "已是最新 · 2025-06-01 同步");
    strictEqual(shareStateLine(link({ rejectedSessions: 2 }), NOW, zh), "其余任务已是最新 · 3 小时前同步");
    strictEqual(shareStateLine(link({ rejectedSessions: 2, syncedAt: yesterday }), NOW, zh), "其余任务已是最新 · 昨天同步");
    strictEqual(shareStateLine(link({ rejectedSessions: 2, syncedAt: longAgo }), NOW, zh), "其余任务已是最新 · 12-10 同步");
    for (const at of [NOW - 3 * HOUR, yesterday, longAgo, NOW - 3 * 24 * HOUR]) {
      for (const line of [shareStateLine(link({ syncedAt: at }), NOW, zh), shareStateLine(link({ syncedAt: at, rejectedSessions: 1 }), NOW, zh)]) {
        strictEqual(/昨天前|\d-\d+前|\d 小时同步|\d 分钟同步|\d 天同步/.test(line), false, line);
      }
    }
  });

  it("英文同侧栏镜像行的写法", () => {
    strictEqual(shareStateLine(link({}), NOW, en), "Up to date · synced 3h");
    strictEqual(shareStateLine(link({ rejectedSessions: 1 }), NOW, en), "Everything else up to date · synced 3h");
    strictEqual(shareStateLine(link({ syncedAt: null }), NOW, en), "Up to date");
  });
});

describe("共享之前「将上传多少条」：本机按上传侧同一条规矩数", () => {
  const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
    id,
    title: "",
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId: "w1",
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  });

  it("根会话都算（含归档的）；子会话、幕后会话、没转正的自动化会话、别的工作区的不算", () => {
    const sessions = [
      meta("a"),
      meta("b", { archived: true }),
      meta("c", { archived: true }),
      meta("d", { parentId: "a" }),
      meta("e", { backstage: "avatar" }),
      meta("f", { automationId: "x" }),
      meta("g", { automationId: "x", promoted: true, archived: true }),
      meta("h", { workspaceId: "w2" }),
      meta("i", { workspaceId: null }),
    ];
    strictEqual(sharePreview(sessions, "w1", en), "This will upload 4 conversations, 3 of them archived.");
    strictEqual(sharePreview(sessions, "w1", zh), "将上传 4 条对话，其中 3 条已归档。");
    strictEqual(sharePreview([meta("a")], "w1", en), "This will upload 1 conversation.");
    strictEqual(sharePreview([meta("a")], "w1", zh), "将上传 1 条对话。");
    strictEqual(sharePreview([], "w1", en), "Nothing to upload yet; conversations started here later are uploaded as they go.");
    strictEqual(sharePreview([], "w1", zh), "眼下没有要传的对话；之后在这里开的会话会随写随传。");
  });

  it("留在本地的不算（归档的、没归档的都一样）；坏值也按留在本地不算", () => {
    const sessions = [
      meta("a"),
      meta("b", { keepLocal: true }),
      meta("c", { keepLocal: true, archived: true }),
      meta("d", { archived: true }),
    ];
    strictEqual(sharePreview(sessions, "w1", en), "This will upload 2 conversations, 1 of them archived.");
    strictEqual(sharePreview(sessions, "w1", zh), "将上传 2 条对话，其中 1 条已归档。");
    strictEqual(sharePreview([meta("b", { keepLocal: true })], "w1", zh), "眼下没有要传的对话；之后在这里开的会话会随写随传。");
  });

  it("留在本地的界面文字（EN / ZH）", () => {
    strictEqual(en.composer.keepLocalToggle, "Don't share this one yet");
    strictEqual(zh.composer.keepLocalToggle, "这条先不共享");
    strictEqual(en.sidebar.keepLocal, "Keep local…");
    strictEqual(zh.sidebar.keepLocal, "留在本地…");
    strictEqual(en.sidebar.keepLocalConfirm, "Keep local");
    strictEqual(zh.sidebar.keepLocalConfirm, "留在本地");
    strictEqual(en.sidebar.shareThis, "Share this one");
    strictEqual(zh.sidebar.shareThis, "共享这条");
    strictEqual(en.sidebar.localOnly, "Local only");
    strictEqual(zh.sidebar.localOnly, "仅本机");
    match(en.sidebar.keepLocalFact, /already saw can't be taken back/);
    match(zh.sidebar.keepLocalFact, /已经看到的内容收不回来/);
  });
});
