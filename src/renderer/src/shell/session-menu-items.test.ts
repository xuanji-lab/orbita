import { deepStrictEqual, equal, match, doesNotMatch, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import type { Messages } from "../messages-en.ts";
import {
  remoteSessionMenuItems,
  remoteTitleOf,
  sessionKindLabel,
  sessionKindOf,
  sessionMenuItems,
  sessionMenuScope,
  type SessionMenuOps,
  type SessionMenuScope,
} from "./session-menu-items.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): string => readFileSync(join(HERE, name), "utf8");

const WS: Workspace[] = [
  { id: "ws-a", name: "生成模型" } as Workspace,
  { id: "ws-b", name: "论文写作" } as Workspace,
];
const LINK = { localWorkspaceId: "ws-a", linkId: "link-1", state: "synced" } as CloudLinkView;

const meta = (over: Partial<SessionMeta>): SessionMeta =>
  ({ id: "s-1", title: "整理结论", titleSource: "user", workspaceId: "ws-a", updatedAt: 0, ...over }) as SessionMeta;

const calls: string[] = [];
const ops: SessionMenuOps = {
  pinSession: (id, pinned) => calls.push(`pin ${id} ${pinned}`),
  exportSession: (id) => calls.push(`export ${id}`),
  removeSession: (id) => calls.push(`remove ${id}`),
  archiveSession: (id, archived) => calls.push(`archive ${id} ${archived}`),
  setSessionKeepLocal: (id, keep) => calls.push(`keep-local ${id} ${keep}`),
};

/** 与 useSessionMenu 同一个口径拼主列表：顶栏与侧栏都走它 */
function mainIds(m: SessionMeta, scope: SessionMenuScope, opts: { renamable?: boolean; t?: Messages } = {}): string[] {
  return sessionMenuItems({
    meta: m,
    t: opts.t ?? zh,
    step: "main",
    setStep: () => undefined,
    idCopied: false,
    onCopyId: (id) => calls.push(`copy ${id}`),
    shareable: scope.shared === true && m.parentId === undefined,
    referred: scope.referred === true,
    localComments: 0,
    childCount: 0,
    workbenchFiles: null,
    chatTargets: scope.chatShare?.targets ?? [],
    chatActions: { setStep: () => undefined, share: () => undefined, toTask: () => undefined },
    workspaces: WS,
    moveIds: [m.id],
    onMove: () => undefined,
    ops,
    onRename: opts.renamable === false ? null : () => calls.push("rename"),
    enterDeleteStep: () => undefined,
    exitDeleteStep: () => undefined,
  }).map((item) => item.id);
}

const toTask = (): void => undefined;

describe("标题下拉与侧栏行菜单是同一份菜单", () => {
  it("我自己的智能体任务（工作区没共享）：改名、置顶、移到、导出、复制 id、归档、删除", () => {
    const m = meta({ workspaceId: "ws-b" });
    deepStrictEqual(mainIds(m, sessionMenuScope(m, [LINK], WS, toTask, [m])), ["rename", "pin", "move", "export", "copy-id", "archive", "delete"]);
  });

  it("我自己的智能体任务（工作区共享着）：多一项「留在本地」，排在复制 id 之后、归档之前", () => {
    const m = meta({ workspaceId: "ws-a" });
    deepStrictEqual(mainIds(m, sessionMenuScope(m, [LINK], WS, toTask, [m])), ["rename", "pin", "move", "export", "copy-id", "keep-local", "archive", "delete"]);
  });

  it("我自己的聊天：没有「移到」；有共享工作区时多「放进…并共享」「转成任务」", () => {
    const m = meta({ kind: "chat", workspaceId: null });
    deepStrictEqual(mainIds(m, sessionMenuScope(m, [], WS, toTask, [m])), ["rename", "pin", "export", "copy-id", "archive", "delete"]);
    deepStrictEqual(mainIds(m, sessionMenuScope(m, [LINK], WS, toTask, [m])), ["rename", "pin", "export", "copy-id", "chat-share", "chat-to-task", "archive", "delete"]);
  });

  it("右栏的辅助对话（一条本机聊天）：与它在侧栏那一行的菜单一模一样", () => {
    const m = meta({ id: "side-1", kind: "chat", workspaceId: null, pinned: true });
    const sidebarScope: SessionMenuScope = { chatShare: { targets: [{ workspaceId: "ws-a", name: "生成模型", linkId: "link-1" }], onToTask: toTask } };
    deepStrictEqual(mainIds(m, sessionMenuScope(m, [LINK], WS, toTask, [m])), mainIds(m, sidebarScope));
    deepStrictEqual(mainIds(m, sidebarScope), ["rename", "pin", "export", "copy-id", "chat-share", "chat-to-task", "archive", "delete"]);
  });

  it("经引用开给同伴的会话：顶栏与侧栏都多「留在本地」；引用它的会话一停止共享就没有了", () => {
    const referrer = meta({ id: "s-ref", workspaceId: "ws-a", openedRefs: ["s-2"] });
    const target = meta({ id: "s-2", workspaceId: "ws-b" });
    const sessions = [referrer, target];
    const scope = sessionMenuScope(target, [LINK], WS, toTask, sessions);
    equal(scope.referred, true);
    const sidebarScope: SessionMenuScope = { shared: false, referred: true };
    deepStrictEqual(mainIds(target, scope), ["rename", "pin", "move", "export", "copy-id", "keep-local", "archive", "delete"]);
    deepStrictEqual(mainIds(target, scope), mainIds(target, sidebarScope));
    equal(sessionMenuScope(target, [{ ...LINK, state: "pending-unlink" } as CloudLinkView], WS, toTask, sessions).referred, false);
    equal(sessionMenuScope(target, [LINK], WS, toTask, [target]).referred, false);
    equal(sessionMenuScope(referrer, [LINK], WS, toTask, sessions).referred, false);
  });

  it("队友的会话（只读）：只有复制 id；还没发第一句的没有 id，不挂下拉", () => {
    deepStrictEqual(remoteSessionMenuItems("r-1", false, zh, () => undefined).map((item) => item.id), ["copy-id"]);
    const mate = remoteTitleOf({ sessionId: "r-1", isNew: false, mirror: { linkId: "l", owner: "o", mine: false, readable: true, ownerOnline: true, syncedAt: 0 } });
    deepStrictEqual(mate.menu, { kind: "remote", sessionId: "r-1" });
    equal(remoteTitleOf({ sessionId: "r-2", isNew: true }).menu, undefined);
  });

  it("标题不能改（编排主智能体的常驻对话）：只少「重命名」，其余不变", () => {
    const m = meta({ workspaceId: "ws-b" });
    deepStrictEqual(mainIds(m, {}, { renamable: false }), ["pin", "move", "export", "copy-id", "archive", "delete"]);
  });

  it("选了就是那条会话的处理：重命名就地改、复制的是整串 id", () => {
    calls.length = 0;
    const m = meta({ id: "7d1e0c4a-1111" });
    const items = sessionMenuItems({
      meta: m, t: en, step: "main", setStep: () => undefined, idCopied: false, onCopyId: (id) => calls.push(`copy ${id}`),
      shareable: false, referred: false, localComments: 0, childCount: 0, workbenchFiles: null, chatTargets: [],
      chatActions: { setStep: () => undefined, share: () => undefined, toTask: () => undefined },
      workspaces: WS, moveIds: [m.id], onMove: () => undefined, ops, onRename: () => calls.push("rename"),
      enterDeleteStep: () => undefined, exitDeleteStep: () => undefined,
    });
    for (const id of ["rename", "copy-id", "pin", "export"]) items.find((item) => item.id === id)?.onSelect?.();
    deepStrictEqual(calls, ["rename", "copy 7d1e0c4a-1111", "pin 7d1e0c4a-1111 true", "export 7d1e0c4a-1111"]);
  });

  it("只有一份定义：侧栏那一行与顶栏都经 useSessionMenu，侧栏里不再自己拼菜单项", () => {
    const sidebar = read("Sidebar.tsx");
    match(sidebar, /useSessionMenu\(/);
    doesNotMatch(sidebar, /id: "rename"|copySessionIdItem|id: "keep-local"/, "Sidebar.tsx 又自己拼了一份会话菜单");
    match(read("TitleMenu.tsx"), /useSessionMenu\(/);
  });
});

describe("标题后的类别标签", () => {
  it("聊天 / 智能体用模式切换上的同一组词（中英）", () => {
    equal(sessionKindLabel("chat", zh), zh.sidebar.chatMode);
    equal(sessionKindLabel("agent", zh), zh.sidebar.agentMode);
    equal(sessionKindLabel("chat", en), "Chat");
    equal(sessionKindLabel("agent", en), "Agent");
  });

  it("本机会话按 kind 分；队友的按镜像上的 chat 记号分", () => {
    equal(sessionKindOf({ kind: "chat" }), "chat");
    equal(sessionKindOf({}), "agent");
    equal(remoteTitleOf({ sessionId: "r", isNew: false, mirror: { linkId: "l", owner: "o", mine: false, readable: true, ownerOnline: true, syncedAt: 0, chat: true } }).kind, "chat");
    equal(remoteTitleOf({ sessionId: "r", isNew: false }).kind, "agent");
  });

  it("编排（bot）没有类别标签：页头已有主智能体头像", () => {
    equal(sessionKindLabel(null, zh), null);
    const capsule = read("WorkspaceCapsule.tsx");
    const title = capsule.match(/<CapTitle\b[^>]*\/>/)?.[0] ?? "";
    ok(title !== "", "WorkspaceCapsule 里找不到 CapTitle");
    doesNotMatch(title, /\bkind=/, "编排页头的会话标题挂了类别标签");
    match(capsule, /<StarFigure\b/, "编排页头的主智能体头像不见了");
  });

  it("类别是标签不是控件：不接悬停、不画框、默认指针、次级墨、不另立字号", () => {
    const css = read("toolbar.css");
    const rule = css.match(/\.cap-kind \{([^}]*)\}/)?.[1] ?? "";
    match(rule, /cursor:\s*default/);
    match(rule, /color:\s*var\(--color-text-secondary\)/);
    match(rule, /font-size:\s*var\(--font-size-titlebar\)/);
    match(rule, /font-weight:\s*var\(--weight-regular\)/);
    doesNotMatch(rule, /border|box-shadow|background/);
    doesNotMatch(css, /\.cap-kind[^{]*:hover/);
    match(read("TitleMenu.tsx"), /<span className="cap-kind"/, "类别标签不是一个 span");
  });
});
