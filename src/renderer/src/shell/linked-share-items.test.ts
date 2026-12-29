import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import type { CloudLinkView } from "@shared/remote-setup";
import type { CloudTeam, CloudTeams } from "@shared/remote-team";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import { sessionLinkKey } from "../../../shared/cloud-mirror.ts";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import type { Messages } from "../messages-en.ts";
import type { MenuItem } from "./Menu";
import {
  linkedShareOffered,
  linkedShareTargets,
  singleShareLink,
  type LinkedShareActions,
  type LinkedShareState,
  type LinkedShareStep,
  type LinkedShareTarget,
} from "./linked-share-items.ts";
import { sessionMenuItems, type SessionMenuStep } from "./session-menu-items.ts";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const WS: Workspace[] = [{ id: "ws-a", name: "生成模型" } as Workspace];

const meta = (over: Partial<SessionMeta> = {}): SessionMeta =>
  ({ id: ID, title: "整理结论", titleSource: "user", workspaceId: null, updatedAt: 0, ...over }) as SessionMeta;

function cloudWs(over: Partial<RemoteWorkspace>): RemoteWorkspace {
  return {
    id: "ws-000000000001",
    host: "gpubox",
    dir: "/srv/a",
    name: "generative-models",
    sessions: [],
    connection: { status: "ok" },
    me: { id: "aa".repeat(16), name: "Alex" },
    ...over,
  } as RemoteWorkspace;
}

const SNAPSHOT: RemoteSnapshot = {
  workspaces: [
    cloudWs({ id: "ws-000000000001", host: "gpubox", name: "generative-models" }),
    cloudWs({ id: "ws-000000000002", host: "studio", name: "thesis", connection: { status: "offline" } as RemoteWorkspace["connection"] }),
    cloudWs({ id: "ws-000000000003", host: "gpubox", name: "paper-figures" }),
    cloudWs({ id: "ws-000000000004", host: "studio", name: "unnamed-here", me: null }),
  ],
};
const EMPTY: RemoteSnapshot = { workspaces: [] };
const COMPUTERS = [
  { id: "c-gpu", name: "gpubox" },
  { id: "c-studio", name: "studio" },
];

function team(id: string, name: string, localId: string): CloudTeam {
  return { id, name, members: [], computers: [{ id: `tc-${localId}`, name: localId, account: null, addresses: [], localId, contact: { kind: "direct" } }], removals: [], conflicts: [], invites: [], me: "aa".repeat(16), seenAt: 1 } as unknown as CloudTeam;
}
const ONE_TEAM: CloudTeams = { teams: [team("t1", "实验室", "c-gpu")] };
const TWO_TEAMS: CloudTeams = { teams: [team("t1", "实验室", "c-gpu"), team("t2", "写作组", "c-studio")] };

function link(over: Partial<CloudLinkView> = {}): CloudLinkView {
  return {
    localWorkspaceId: sessionLinkKey(ID),
    linkId: "lk-0000000000000001",
    computerId: "c-gpu",
    computerName: "gpubox",
    cloudWorkspaceId: "ws-000000000001",
    cloudWorkspaceName: "generative-models",
    state: "synced",
    syncedAt: 1,
    pendingSessions: 0,
    rejectedSessions: 0,
    failure: null,
    ...over,
  };
}

const calls: string[] = [];
const actions: LinkedShareActions = {
  setStep: (step) => calls.push(`step ${step}`),
  share: (target) => calls.push(`share ${target.computerId ?? "?"} ${target.cloudWorkspaceId}`),
  stop: () => calls.push("stop"),
  resume: () => calls.push("resume"),
  openSettings: () => calls.push("settings"),
};

interface Case {
  meta?: SessionMeta;
  remote?: RemoteSnapshot | null | "loading";
  links?: CloudLinkView[];
  inSharedWorkspace?: boolean;
  chatTargets?: number;
  step?: SessionMenuStep;
  busy?: boolean;
  note?: string | null;
  teams?: CloudTeams | null;
  t?: Messages;
}

/** 与 use-session-menu.ts 同一个口径：先判有没有这一项，再交给 sessionMenuItems */
function menu(c: Case = {}): MenuItem[] {
  const m = c.meta ?? meta();
  const remote = c.remote === undefined ? SNAPSHOT : c.remote;
  const current = singleShareLink(m, c.links ?? []);
  const offered = linkedShareOffered({ meta: m, remote, link: current, inSharedWorkspace: c.inSharedWorkspace === true, chatTargets: c.chatTargets ?? 0 });
  const state: LinkedShareState = {
    link: current,
    targets: remote === null || remote === "loading" ? [] : linkedShareTargets(remote, COMPUTERS, c.teams === undefined ? ONE_TEAM : c.teams),
    busy: c.busy === true,
    note: c.note ?? null,
    now: 10_000,
  };
  return sessionMenuItems({
    meta: m,
    t: c.t ?? zh,
    step: c.step ?? "main",
    setStep: (step) => calls.push(`step ${step}`),
    idCopied: false,
    onCopyId: () => undefined,
    shareable: c.inSharedWorkspace === true,
    referred: false,
    localComments: 0,
    childCount: 0,
    workbenchFiles: null,
    chatTargets: Array.from({ length: c.chatTargets ?? 0 }, (_, i) => ({ workspaceId: `ws-${String(i)}`, name: `W${String(i)}`, linkId: `link-${String(i)}` })),
    chatActions: { setStep: () => undefined, share: () => undefined, toTask: () => undefined },
    linked: offered ? { state, actions } : undefined,
    workspaces: WS,
    moveIds: [m.id],
    onMove: () => undefined,
    ops: { pinSession: () => 0, exportSession: () => 0, removeSession: () => 0, archiveSession: () => 0, setSessionKeepLocal: () => 0 },
    onRename: () => undefined,
    handoff: null,
    enterDeleteStep: () => undefined,
    exitDeleteStep: () => undefined,
  });
}

const ids = (items: MenuItem[]): string[] => items.map((item) => item.id);
const labels = (items: MenuItem[]): string[] => items.map((item) => item.label);

describe("1. 「共享到互联电脑…」出现在哪些行上", () => {
  it("「任务」下的任务：在复制会话 id 之后、归档之前", () => {
    deepStrictEqual(ids(menu()), ["rename", "pin", "move", "export", "copy-id", "linked-share", "archive", "delete"]);
    equal(menu().find((item) => item.id === "linked-share")?.label, "共享到互联电脑…");
    equal(menu({ t: en }).find((item) => item.id === "linked-share")?.label, "Share to a linked computer…");
  });

  it("没共享的本机工作区里的任务、留在本地过的任务、归档的任务、没有共享工作区可放的聊天：都有", () => {
    ok(ids(menu({ meta: meta({ workspaceId: "ws-a" }) })).includes("linked-share"));
    ok(ids(menu({ meta: meta({ keepLocal: true }) })).includes("linked-share"));
    ok(ids(menu({ meta: meta({ archived: true }) })).includes("linked-share"));
    deepStrictEqual(ids(menu({ meta: meta({ kind: "chat" }) })), ["rename", "pin", "export", "copy-id", "linked-share", "archive", "delete"]);
  });

  it("子会话、幕后会话：没有", () => {
    ok(!ids(menu({ meta: meta({ parentId: "p" }) })).includes("linked-share"));
    ok(!ids(menu({ meta: meta({ backstage: "avatar" }) })).includes("linked-share"));
  });

  it("下一步：一句话说传什么、不能做什么，再按互联电脑分组列出全部共享工作区；选中即共享这一条", () => {
    calls.length = 0;
    const items = menu({ step: "linked-share" });
    deepStrictEqual(labels(items).slice(0, 3), [zh.share.action, zh.linkedShare.fact, zh.share.cancel]);
    equal(items.filter((item) => item.fact === true).length, 1, "一句话就够");
    deepStrictEqual(
      items.filter((item) => item.header === true).map((item) => item.label),
      [zh.share.action, zh.share.pick, "gpubox", "studio"],
    );
    deepStrictEqual(
      items.filter((item) => item.id.startsWith("w:")).map((item) => [item.label, item.disabled === true, item.hint ?? null]),
      [
        ["generative-models", false, null],
        ["paper-figures", false, null],
        ["thesis", true, zh.share.offline],
        ["unnamed-here", false, zh.share.needsName],
      ],
    );
    items.find((item) => item.id === "w:ws-000000000003")?.onSelect?.();
    items.find((item) => item.id === "w:ws-000000000004")?.onSelect?.();
    deepStrictEqual(calls, ["share c-gpu ws-000000000003", "settings"]);
  });

  it("我在不止一个团队里：组头带团队名；只在一个团队里：只写电脑名", () => {
    const heads = (teams: CloudTeams) => menu({ step: "linked-share", teams }).filter((item) => item.id.startsWith("h:")).map((item) => item.label);
    deepStrictEqual(heads(TWO_TEAMS), ["gpubox · 实验室", "studio · 写作组"]);
    deepStrictEqual(heads(ONE_TEAM), ["gpubox", "studio"]);
  });

  it("设置还没取到（不知道电脑的 id）：目标灰着，点不了", () => {
    const targets: LinkedShareTarget[] = linkedShareTargets(SNAPSHOT, null, ONE_TEAM);
    ok(targets.every((target) => target.computerId === null));
  });

  it("正在共享：目标灰着，说一句正在共享", () => {
    const items = menu({ step: "linked-share", busy: true, note: zh.share.sharing });
    ok(items.filter((item) => item.id.startsWith("w:")).every((item) => item.disabled === true));
    equal(items.at(-1)?.label, zh.share.sharing);
  });

  it("助手太旧、做不了：那一步里说一句（与工作区共享同一句）", () => {
    const items = menu({ step: "linked-share", note: zh.share.failed.invalid("gpubox") });
    equal(items.at(-1)?.label, zh.share.failed.invalid("gpubox"));
    equal(items.at(-1)?.fact, true);
  });
});

describe("3. 共享之后：「停止共享…」与它的确认", () => {
  it("主列表里换成「停止共享…」，不再有「共享到互联电脑…」", () => {
    const items = menu({ links: [link()] });
    deepStrictEqual(ids(items), ["rename", "pin", "move", "export", "copy-id", "linked-stop", "archive", "delete"]);
    equal(items.find((item) => item.id === "linked-stop")?.label, zh.share.stop);
  });

  it("确认一步：已共享到哪里、状态，再用工作区共享的那几句；确认才停", () => {
    calls.length = 0;
    const items = menu({ links: [link()], step: "linked-stop" });
    deepStrictEqual(labels(items).slice(0, 1), [zh.share.sharedTo("gpubox", "generative-models")]);
    ok(labels(items).includes(zh.share.stopAsk("gpubox")));
    ok(labels(items).includes("这条会话上的评论也会从 gpubox 上删掉，你这里还看得到。"));
    ok(!labels(items).includes(zh.share.commentsBack("gpubox")), "not the workspace step's plural line");
    const inEnglish = labels(menu({ links: [link()], step: "linked-stop", t: en }));
    ok(inEnglish.includes("Comments on this session are removed from gpubox too. You still see them here."));
    ok(!inEnglish.includes(en.share.commentsBack("gpubox")));
    const confirm = items.find((item) => item.id === "confirm");
    equal(confirm?.label, zh.share.stopConfirm);
    equal(confirm?.danger, true);
    confirm?.onSelect?.();
    items.find((item) => item.id === "cancel")?.onSelect?.();
    deepStrictEqual(calls, ["stop", "step main"]);
  });

  it("正在停止：确认那一项灰着、说正在停止，再按不会再停一次", () => {
    calls.length = 0;
    const confirm = menu({ links: [link()], step: "linked-stop", busy: true }).find((item) => item.id === "confirm");
    equal(confirm?.disabled, true);
    equal(confirm?.label, zh.share.stopping);
  });

  it("停止共享时连不上：一行说等连上再删，没有再停一次的按钮", () => {
    const items = menu({ links: [link({ state: "pending-unlink" })] });
    ok(!ids(items).includes("linked-stop") && !ids(items).includes("linked-share"));
    equal(items.find((item) => item.id === "linked-pending")?.label, zh.share.state["pending-unlink"]("gpubox"));
  });

  it("停止共享卡在本机（盘满）：那一行说本机的原因，不说等连上", () => {
    const items = menu({ links: [link({ state: "pending-unlink", failure: { reason: "local", cause: "no-space", detail: "ENOSPC" } })] });
    equal(items.find((item) => item.id === "linked-pending")?.label, zh.share.state.unlinkFailing("gpubox", zh.share.localReason["no-space"]));
  });

  it("停止共享卡在互联电脑那边：助手报错说会再试，那边的副本读不出来说原样留着；都不说等连上", () => {
    const helper = menu({ links: [link({ state: "pending-unlink", failure: { reason: "helper", detail: "internal" } })] });
    equal(helper.find((item) => item.id === "linked-pending")?.label, zh.share.state.unlinkFailing("gpubox", zh.share.reason.helper("gpubox")));
    const damaged = menu({ links: [link({ state: "pending-unlink", failure: { reason: "damaged", detail: "unreadable" } })] });
    equal(damaged.find((item) => item.id === "linked-pending")?.label, zh.share.state.unlinkDamaged("gpubox"));
  });

  it("暂停着（本机记着的停止共享读不出来）：一行说实话，「立即同步」接着共享，也能停止共享", () => {
    const items = menu({ links: [link({ state: "failing", failure: { reason: "local", cause: "intents-unreadable", detail: "x" } })] });
    equal(items.find((item) => item.id === "linked-paused")?.label, zh.share.state.paused);
    ok(ids(items).includes("linked-stop"));
    calls.length = 0;
    items.find((item) => item.id === "linked-resume")?.onSelect?.();
    deepStrictEqual(calls, ["resume"]);
    ok(!ids(menu({ links: [link({ state: "failing", failure: { reason: "local", cause: "no-space", detail: "x" } })] })).includes("linked-resume"));
  });

  it("别的会话的关联、工作区的关联不算这一条的", () => {
    const other = link({ localWorkspaceId: sessionLinkKey("11111111-1111-4111-8111-111111111111") });
    const workspace = link({ localWorkspaceId: "ws-a" });
    ok(ids(menu({ links: [other, workspace] })).includes("linked-share"));
  });

  it("单独共享着的会话，就算互联后来没配了，也照样能停", () => {
    ok(ids(menu({ links: [link()], remote: null })).includes("linked-stop"));
  });
});

describe("4. 已在共享着的本机工作区里 / 聊天已有的共享入口", () => {
  it("所在工作区共享着：只有「留在本地…」（或「共享这条」），没有这一项", () => {
    deepStrictEqual(ids(menu({ meta: meta({ workspaceId: "ws-a" }), inSharedWorkspace: true })), ["rename", "pin", "move", "export", "copy-id", "keep-local", "archive", "delete"]);
    deepStrictEqual(ids(menu({ meta: meta({ workspaceId: "ws-a", keepLocal: true }), inSharedWorkspace: true })), ["rename", "pin", "move", "export", "copy-id", "share-this", "archive", "delete"]);
  });

  it("聊天、有共享着的本机工作区可放：只有「放进…并共享」「转成任务」，没有这一项（一件事不给两条路）", () => {
    deepStrictEqual(ids(menu({ meta: meta({ kind: "chat" }), chatTargets: 1 })), ["rename", "pin", "export", "copy-id", "chat-share", "chat-to-task", "archive", "delete"]);
  });
});

describe("5. 一个共享工作区都没有 / 互联没配", () => {
  it("在团队里、但哪里都没有共享工作区：这一项在，它那一步一句话加去设置的按钮", () => {
    calls.length = 0;
    ok(ids(menu({ remote: EMPTY })).includes("linked-share"));
    const items = menu({ remote: EMPTY, step: "linked-share" });
    deepStrictEqual(ids(items), ["none", "cancel", "settings"]);
    equal(items[0]?.label, zh.share.noTargets);
    equal(items[2]?.label, zh.remoteChat.openCloudSettings);
    items[2]?.onSelect?.();
    deepStrictEqual(calls, ["settings"]);
  });

  it("互联没配（快照 null）、快照还在读：没有这一项", () => {
    ok(!ids(menu({ remote: null })).includes("linked-share"));
    ok(!ids(menu({ remote: "loading" })).includes("linked-share"));
  });
});

describe("这一步的选择都回到主列表", () => {
  it("取消回主列表", () => {
    calls.length = 0;
    const steps: LinkedShareStep[] = ["linked-share"];
    for (const step of steps) menu({ step }).find((item) => item.id === "cancel")?.onSelect?.();
    deepStrictEqual(calls, ["step main"]);
  });
});
