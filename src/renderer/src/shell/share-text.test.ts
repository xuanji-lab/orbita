import { match, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudLinkView } from "../../../shared/remote-setup.ts";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import { shareStateLine } from "./share-text.ts";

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

describe("留在本地", () => {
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

describe("本机这边的失败：说本机的原因，不说助手、不当成等连上", () => {
  const local = (cause: "no-space" | "no-permission" | "other"): CloudLinkView["failure"] => ({ reason: "local", cause, detail: "ENOSPC: no space left on device" });

  it("停止共享在等：卡在本机就说本机的原因；连不上、助手的错照旧说等连上", () => {
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: local("no-space") }), NOW, zh), "已停止共享，Lab box 上的副本还没删：本机磁盘满了。会自动重试。");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: local("no-permission") }), NOW, en), "Sharing stopped, but the copy on Lab box isn't deleted yet: this computer won't let Orbita read or write one of its files. It retries by itself.");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: null }), NOW, zh), "已停止共享。Lab box 上的副本等连上就删掉。");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: { reason: "helper", detail: "x" } }), NOW, en), "Sharing stopped. The copy on Lab box will be deleted as soon as Lab box is reachable.");
  });

  it("同步传不上去、原因在本机：不说「助手报错」", () => {
    strictEqual(shareStateLine(link({ state: "failing", failure: local("other") }), NOW, zh), "传不上去（本机这边出了错），在自动重试；本机照常干活，不受影响。");
    strictEqual(shareStateLine(link({ state: "failing", failure: local("no-space") }), NOW, en), "Not syncing (this computer's disk is full). Work here is unaffected; it retries by itself.");
    match(shareStateLine(link({ state: "failing", failure: { reason: "helper", detail: "x" } }), NOW, zh), /助手报错/);
  });
});
