import { match, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readSource } from "../../../shared/source-text.test-util.ts";
import type { CloudLinkView } from "../../../shared/remote-setup.ts";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import { sessionFailedLine, shareHeldLine, shareStateLine } from "./share-text.ts";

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

  it("停止共享在等：卡在本机就说本机的原因；只有连不上才说等连上", () => {
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: local("no-space") }), NOW, zh), "已停止共享，Lab box 上的副本还没删：本机磁盘满了。会自动重试。");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: local("no-permission") }), NOW, en), "Sharing stopped, but the copy on Lab box isn't deleted yet: this computer won't let Orbita read or write one of its files. It retries by itself.");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: null }), NOW, zh), "已停止共享。Lab box 上的副本等连上就删掉。");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: { reason: "offline", unreachable: "timeout", detail: "x" } }), NOW, en), "Sharing stopped. The copy on Lab box will be deleted as soon as Lab box is reachable.");
  });

  it("停止共享在等、卡在互联电脑那边：说那台回了错、会再试；那边的副本读不出来就说原样留着", () => {
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: { reason: "helper", detail: "x" } }), NOW, zh), "已停止共享，Lab box 上的副本还没删：Lab box 上的助手报错。会自动重试。");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: { reason: "helper", detail: "x" } }), NOW, en), "Sharing stopped, but the copy on Lab box isn't deleted yet: the helper on Lab box reported an error. It retries by itself.");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: { reason: "damaged", detail: "x" } }), NOW, zh), "已停止共享，Lab box 上的副本还没删：那里有一份 Orbita 的记录读不出来。");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: { reason: "damaged", detail: "x" } }), NOW, en), "Sharing stopped, but the copy on Lab box isn't deleted yet: one of Orbita's records there can't be read.");
    strictEqual(shareStateLine(link({ state: "failing", failure: { reason: "damaged", detail: "x" } }), NOW, zh), "传不上去（Lab box 上有一份 Orbita 的记录读不出来，副本原样留着），在自动重试；本机照常干活，不受影响。");
  });

  it("本机这边的几种原因各说各的，中文界面里没有主进程的英文原话", () => {
    const causes = ["no-space", "no-permission", "session-unreadable", "comments-unsaved", "config-damaged", "intents-unreadable", "other"] as const;
    for (const cause of causes) {
      const line = shareStateLine(link({ state: "pending-unlink", failure: { reason: "local", cause, detail: "remote.json does not parse; not writing over it" } }), NOW, zh);
      ok(!/does not parse|not writing/.test(line), line);
      ok(line.includes(zh.share.localReason[cause]), line);
    }
    strictEqual(shareStateLine(link({ state: "failing", failure: { reason: "local", cause: "config-damaged", detail: "x" } }), NOW, zh), "传不上去（本机的互联设置读不出来），在自动重试；本机照常干活，不受影响。");
    strictEqual(shareStateLine(link({ state: "failing", failure: { reason: "local", cause: "intents-unreadable", detail: "x" } }), NOW, zh), zh.share.state.paused, "暂停着不说「在自动重试」");
    strictEqual(new Set(causes.map((cause) => zh.share.localReason[cause])).size, causes.length, "每种原因一句，不混成一句");
  });

  it("同步传不上去、原因在本机：不说「助手报错」", () => {
    strictEqual(shareStateLine(link({ state: "failing", failure: local("other") }), NOW, zh), "传不上去（本机这边出了错），在自动重试；本机照常干活，不受影响。");
    strictEqual(shareStateLine(link({ state: "failing", failure: local("no-space") }), NOW, en), "Not syncing (this computer's disk is full). Work here is unaffected; it retries by itself.");
    match(shareStateLine(link({ state: "failing", failure: { reason: "helper", detail: "x" } }), NOW, zh), /助手报错/);
  });
});

describe("共享 / 停止共享这一步主进程抛了错：菜单里那一行是界面自己的话", () => {
  it("工作区与单独共享两处都不把错误的原话放进 note", () => {
    for (const name of ["WorkspaceShare.tsx", "use-session-menu.ts"]) {
      const source = readSource(fileURLToPath(new URL(name, import.meta.url)));
      ok(!/Note\(\s*cause instanceof Error \? cause\.message/.test(source), name);
      ok(/Note\(t\.share\.callFailed\)/.test(source), name);
    }
    ok(zh.share.callFailed !== en.share.callFailed && !/[A-Za-z]{4,}/.test(zh.share.callFailed));
  });
});

describe("那边一份记录读不出来、说得出是哪份：点名那份文件（相对 ~/.orbita-shared，一行），说去那台电脑上修好或移走", () => {
  const file = "mirrors/lk-0123456789abcdef/link.json";
  const damaged = { reason: "damaged", detail: "x", file } as const;
  it("传不上去", () => {
    strictEqual(shareStateLine(link({ state: "failing", failure: damaged }), NOW, zh), "传不上去：Lab box 上的 ~/.orbita-shared/mirrors/lk-0123456789abcdef/link.json 读不出来，副本原样留着。到那台电脑上修好或移走它。");
    strictEqual(shareStateLine(link({ state: "failing", failure: damaged }), NOW, en), "Not syncing: ~/.orbita-shared/mirrors/lk-0123456789abcdef/link.json on Lab box can't be read, so the copy was left as it is. Fix or move it on that computer.");
  });
  it("停止共享删不掉副本", () => {
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: damaged }), NOW, zh), "已停止共享，Lab box 上的副本还没删：那里的 ~/.orbita-shared/mirrors/lk-0123456789abcdef/link.json 读不出来。到那台电脑上修好或移走它。");
    strictEqual(shareStateLine(link({ state: "pending-unlink", failure: damaged }), NOW, en), "Sharing stopped, but the copy on Lab box isn't deleted yet: ~/.orbita-shared/mirrors/lk-0123456789abcdef/link.json there can't be read. Fix or move it on that computer.");
  });
  it("删互联会话：那边的 unreadable 说得出文件时点名，说不出时照旧一句", () => {
    const failed = { ok: false, failure: "unreadable", detail: "x", file: "sessions.json" } as const;
    strictEqual(sessionFailedLine(failed, "Lab box", zh), "Lab box 上的 ~/.orbita-shared/sessions.json 读不出来，什么都没删；这条会话和它的子会话都还在。到那台电脑上修好或移走它。");
    strictEqual(sessionFailedLine(failed, "Lab box", en), "~/.orbita-shared/sessions.json on Lab box can't be read, so nothing was deleted. The session and its sub-sessions are still there. Fix or move it on that computer.");
    strictEqual(sessionFailedLine({ ok: false, failure: "unreadable", detail: "x" }, "Lab box", zh), zh.linkedEdit.sessionFailed.unreadable("Lab box"));
    strictEqual(sessionFailedLine({ ok: false, failure: "missing", detail: "x" }, "Lab box", en), en.linkedEdit.sessionFailed.missing("Lab box"));
  });
  it("这几句都不说「过一会儿再试」，也不说不会重试", () => {
    for (const line of [zh.share.state.unlinkDamaged("Lab box"), zh.share.state.unlinkDamagedFile("Lab box", "f"), zh.share.state.damagedFile("Lab box", "f"), zh.linkedEdit.sessionFailed.unreadableFile("Lab box", "f")]) {
      ok(!/再试|不会重试|不再重试/.test(line), line);
    }
    for (const line of [en.share.state.unlinkDamaged("Lab box"), en.share.state.unlinkDamagedFile("Lab box", "f"), en.share.state.damagedFile("Lab box", "f"), en.linkedEdit.sessionFailed.unreadableFile("Lab box", "f")]) {
      ok(!/try(ing)? again|later|won't retry|no longer retr/i.test(line), line);
    }
  });
});

describe("本机一份会话记录读不出来而留在那边的东西：那一行点名第一份，几份时带个数；没有就不出这一行", () => {
  it("一份 / 几份 / 没有", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const other = "22222222-2222-4222-8222-222222222222";
    strictEqual(shareHeldLine(link({ heldBy: [id] }), zh), `本机有任务的记录读不出来（${id}.meta.json），它可能还用着的副本和产出先留在 Lab box 上；修好或移走它就接着清理。`);
    strictEqual(shareHeldLine(link({ heldBy: [id, other] }), zh), `本机有任务的记录读不出来（${id}.meta.json 等 2 个），它可能还用着的副本和产出先留在 Lab box 上；修好或移走它就接着清理。`);
    strictEqual(shareHeldLine(link({ heldBy: [id] }), en), `A task record on this computer can't be read (${id}.meta.json), so copies and outputs it may still use stay on Lab box; fix or move it and the cleanup continues.`);
    strictEqual(shareHeldLine(link({ heldBy: [id, other] }), en), `A task record on this computer can't be read (${id}.meta.json and 1 more), so copies and outputs it may still use stay on Lab box; fix or move it and the cleanup continues.`);
    strictEqual(shareHeldLine(link({}), zh), null);
    strictEqual(shareHeldLine(link({ heldBy: [] }), en), null);
  });
  it("工作区菜单与互联会话菜单都经 shareHeldLine 出这一行；删会话的一句两处都经 sessionFailedLine", () => {
    for (const name of ["WorkspaceShare.tsx", "linked-share-items.ts"]) ok(/shareHeldLine\(/.test(readSource(fileURLToPath(new URL(name, import.meta.url)))), name);
    const sidebar = readSource(fileURLToPath(new URL("Sidebar.tsx", import.meta.url)));
    ok(!/sessionFailed\[/.test(sidebar), "Sidebar 不再直接查 sessionFailed 表");
    ok(/sessionFailedLine\(/.test(sidebar));
  });
});

describe("共享这一步：本机 remote.json 读不出来时回 config-damaged，不说「不在了」", () => {
  it("两种语言", () => {
    strictEqual(zh.share.failed["config-damaged"]("Lab box"), "本机的互联设置读不出来，没有共享。");
    strictEqual(en.share.failed["config-damaged"]("Lab box"), "This computer's interconnect settings can't be read; nothing was shared.");
  });
});
