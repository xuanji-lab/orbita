import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { chatShareMainItems, chatSharedIn, chatShareStepItems, chatShareTargets, type ChatShareActions, type ChatShareStep } from "./chat-share.ts";

const LINK_A = "lk-000000000000000a";
const LINK_B = "lk-000000000000000b";

function link(localWorkspaceId: string, linkId: string, state: CloudLinkView["state"] = "synced"): CloudLinkView {
  return {
    localWorkspaceId,
    linkId,
    computerId: "c1",
    computerName: "Lab box",
    cloudWorkspaceId: "ws-0123456789ab",
    cloudWorkspaceName: "generative",
    state,
    syncedAt: 1,
    pendingSessions: 0,
    rejectedSessions: 0,
    failure: null,
  };
}

const workspaces = [
  { id: "w-a", name: "论文", path: "/home/someone/paper" },
  { id: "w-b", name: "游戏", path: "/home/someone/game" },
  { id: "w-c", name: "私人", path: "/home/someone/private" },
] as unknown as Workspace[];

function chat(patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: "c1",
    title: "聊天",
    titleSource: "derived",
    cwd: "/home/someone",
    workspaceId: null,
    piSessionFile: null,
    pinned: false,
    archived: false,
    starred: false,
    unread: null,
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    recentQueries: [],
    stats: null,
    createdAt: 1,
    updatedAt: 2,
    kind: "chat",
    ...patch,
  };
}

function recorder(): { actions: ChatShareActions; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    actions: {
      setStep: (step: ChatShareStep | "main") => calls.push(`step:${step}`),
      share: (workspaceId) => calls.push(`share:${workspaceId ?? "null"}`),
      toTask: (workspaceId) => calls.push(`task:${workspaceId}`),
    },
  };
}

describe("聊天能放进哪些工作区", () => {
  it("只列共享着的（正在停止共享的不算）、本机还在的工作区", () => {
    const targets = chatShareTargets([link("w-a", LINK_A), link("w-b", LINK_B, "pending-unlink"), link("w-gone", LINK_B)], workspaces);
    deepStrictEqual(targets, [{ workspaceId: "w-a", name: "论文", linkId: LINK_A }]);
  });

  it("记号只在放进来的那一次关联还在时成立：停止共享再共享（换了 linkId）就不算共享着", () => {
    const targets = chatShareTargets([link("w-a", LINK_A)], workspaces);
    strictEqual(chatSharedIn(chat({ sharedTo: { workspaceId: "w-a", linkId: LINK_A } }), targets)?.name, "论文");
    strictEqual(chatSharedIn(chat({ sharedTo: { workspaceId: "w-a", linkId: LINK_B } }), targets), null);
    strictEqual(chatSharedIn(chat(), targets), null);
    strictEqual(chatSharedIn(chat({ kind: undefined, sharedTo: { workspaceId: "w-a", linkId: LINK_A } }), targets), null);
  });
});

describe("聊天行菜单", () => {
  const one = chatShareTargets([link("w-a", LINK_A)], workspaces);
  const two = chatShareTargets([link("w-a", LINK_A), link("w-b", LINK_B)], workspaces);

  it("没有共享着的工作区、或不是聊天：一项都不出", () => {
    deepStrictEqual(chatShareMainItems(chat(), [], zh, recorder().actions), []);
    deepStrictEqual(chatShareMainItems(chat({ kind: undefined }), one, zh, recorder().actions), []);
  });

  it("一个共享工作区：两项分开写——「放进 <名> 并共享…」进确认步，「转成任务接着做」直接转交到那里", () => {
    const { actions, calls } = recorder();
    const items = chatShareMainItems(chat(), one, zh, actions);
    deepStrictEqual(
      items.map((item) => [item.id, item.label, item.hint ?? null]),
      [
        ["chat-share", "放进 论文 并共享…", null],
        ["chat-to-task", "转成任务接着做", "论文"],
      ],
    );
    for (const item of items) item.onSelect?.();
    deepStrictEqual(calls, ["step:chat-share", "task:w-a"]);
    strictEqual(chatShareMainItems(chat(), one, en, actions)[0]?.label, "Share in 论文…");
  });

  it("几个共享工作区：两项都先进选择步，每个工作区一项", () => {
    const { actions, calls } = recorder();
    const items = chatShareMainItems(chat(), two, zh, actions);
    deepStrictEqual(items.map((item) => item.label), ["放进共享工作区并共享…", "转成任务接着做…"]);
    for (const item of items) item.onSelect?.();
    deepStrictEqual(calls, ["step:chat-share", "step:chat-to-task"]);
    const share = chatShareStepItems("chat-share", two, zh, actions);
    deepStrictEqual(share.map((item) => item.label).slice(2), ["放进 论文 并共享", "放进 游戏 并共享"]);
    strictEqual(share[0]?.fact, true);
    share[3]?.onSelect?.();
    const toTask = chatShareStepItems("chat-to-task", two, zh, actions);
    toTask[2]?.onSelect?.();
    toTask[3]?.onSelect?.();
    deepStrictEqual(calls.slice(2), ["share:w-b", "task:w-a", "task:w-b"]);
  });

  it("共享着：只剩「留在本地…」，确认后收回（share(null)）；放进的是已失效的关联时照没共享处理", () => {
    const { actions, calls } = recorder();
    const shared = chat({ sharedTo: { workspaceId: "w-a", linkId: LINK_A } });
    const items = chatShareMainItems(shared, one, zh, actions);
    deepStrictEqual(items.map((item) => item.label), ["留在本地…"]);
    items[0]?.onSelect?.();
    const confirm = chatShareStepItems("chat-keep-local", one, zh, actions);
    strictEqual(confirm[0]?.label, "队友将看不到这条聊天。他们已经看到的内容收不回来。");
    confirm.find((item) => item.id === "confirm")?.onSelect?.();
    deepStrictEqual(calls, ["step:chat-keep-local", "share:null"]);
    const stale = chat({ sharedTo: { workspaceId: "w-a", linkId: LINK_B } });
    deepStrictEqual(chatShareMainItems(stale, one, zh, actions).map((item) => item.id), ["chat-share", "chat-to-task"]);
  });
});
