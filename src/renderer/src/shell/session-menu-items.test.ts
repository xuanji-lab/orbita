import { deepStrictEqual, equal, match, doesNotMatch } from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import type { Messages } from "../messages-en.ts";
import type { MenuItem } from "./Menu";
import { referredSessionIds, sessionMenuItems, type SessionMenuInput, type SessionMenuOps, type SessionMenuScope } from "./session-menu-items.ts";
import { readSource } from "../../../shared/source-text.test-util.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): string => readSource(join(HERE, name));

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

/** 与 useSessionMenu 同一个口径拼主列表 */
function mainItems(m: SessionMeta, scope: SessionMenuScope, opts: { t?: Messages; handoff?: SessionMenuInput["handoff"] } = {}): MenuItem[] {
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
    onRename: () => calls.push("rename"),
    handoff: opts.handoff ?? null,
    enterDeleteStep: () => undefined,
    exitDeleteStep: () => undefined,
  });
}

const mainIds = (m: SessionMeta, scope: SessionMenuScope, opts: { t?: Messages; handoff?: SessionMenuInput["handoff"] } = {}): string[] => mainItems(m, scope, opts).map((item) => item.id);

const toTask = (): void => undefined;
const CHAT_TARGETS = [{ workspaceId: "ws-a", name: "生成模型", linkId: "link-1" }];

describe("侧栏那一行的会话菜单", () => {
  it("我自己的智能体任务（工作区没共享）：改名、置顶、移到、导出、复制 id、归档、删除", () => {
    deepStrictEqual(mainIds(meta({ workspaceId: "ws-b" }), { shared: false }), ["rename", "pin", "move", "export", "copy-id", "archive", "delete"]);
  });

  it("我自己的智能体任务（工作区共享着）：多一项「留在本地」，排在复制 id 之后、归档之前", () => {
    deepStrictEqual(mainIds(meta({ workspaceId: "ws-a" }), { shared: true }), ["rename", "pin", "move", "export", "copy-id", "keep-local", "archive", "delete"]);
  });

  it("我自己的聊天：没有「移到」；有共享工作区时多「放进…并共享」「转成任务」", () => {
    const m = meta({ kind: "chat", workspaceId: null });
    deepStrictEqual(mainIds(m, { chatShare: { targets: [], onToTask: toTask } }), ["rename", "pin", "export", "copy-id", "archive", "delete"]);
    deepStrictEqual(mainIds(m, { chatShare: { targets: CHAT_TARGETS, onToTask: toTask } }), ["rename", "pin", "export", "copy-id", "chat-share", "chat-to-task", "archive", "delete"]);
  });

  it("经引用开给同伴的会话：多「留在本地」；引用它的会话一停止共享就不算", () => {
    const referrer = meta({ id: "s-ref", workspaceId: "ws-a", openedRefs: ["s-2"] });
    const target = meta({ id: "s-2", workspaceId: "ws-b" });
    const sessions = [referrer, target];
    equal(referredSessionIds(sessions, [LINK]).has("s-2"), true);
    deepStrictEqual(mainIds(target, { shared: false, referred: true }), ["rename", "pin", "move", "export", "copy-id", "keep-local", "archive", "delete"]);
    equal(referredSessionIds(sessions, [{ ...LINK, state: "pending-unlink" } as CloudLinkView]).has("s-2"), false);
    equal(referredSessionIds([target], [LINK]).has("s-2"), false);
    equal(referredSessionIds(sessions, [LINK]).has("s-ref"), false);
  });

  it("选了就是那条会话的处理：重命名就地改、复制的是整串 id", () => {
    calls.length = 0;
    const m = meta({ id: "7d1e0c4a-1111" });
    const items = sessionMenuItems({
      meta: m, t: en, step: "main", setStep: () => undefined, idCopied: false, onCopyId: (id) => calls.push(`copy ${id}`),
      shareable: false, referred: false, localComments: 0, childCount: 0, workbenchFiles: null, chatTargets: [],
      chatActions: { setStep: () => undefined, share: () => undefined, toTask: () => undefined },
      workspaces: WS, moveIds: [m.id], onMove: () => undefined, ops, onRename: () => calls.push("rename"), handoff: null,
      enterDeleteStep: () => undefined, exitDeleteStep: () => undefined,
    });
    for (const id of ["rename", "copy-id", "pin", "export"]) items.find((item) => item.id === id)?.onSelect?.();
    deepStrictEqual(calls, ["rename", "copy 7d1e0c4a-1111", "pin 7d1e0c4a-1111 true", "export 7d1e0c4a-1111"]);
  });

  it("菜单只挂在侧栏那一行：行上点「重命名」就地改名，顶栏不再有第二个入口", () => {
    const sidebar = read("Sidebar.tsx");
    match(sidebar, /useSessionMenu\(\{[\s\S]*?onRename: \(\) => setEditing\(true\),[\s\S]*?\}\)/);
    doesNotMatch(sidebar, /id: "rename"|copySessionIdItem|id: "keep-local"/, "Sidebar.tsx 又自己拼了一份会话菜单");
    equal(existsSync(join(HERE, "TitleMenu.tsx")), false, "标题下拉的组件又回来了");
    doesNotMatch(sidebar, /moveRef/, "侧栏又给顶栏借出了迁移");
    for (const file of ["SessionCapsule.tsx", "DrawerCap.tsx", "WorkspaceCapsule.tsx", "Drawer.tsx", "../App.tsx"]) {
      doesNotMatch(read(file), /useSessionMenu|sessionMenuItems|TitleMenu|TitleAfter/, `${file} 又在标题上挂了会话菜单`);
    }
  });
});

describe("聊天行菜单的「转交给智能体」", () => {
  const chat = meta({ id: "c-1", kind: "chat", workspaceId: null });
  const started: string[] = [];
  const handoff = (blocked: string | null): SessionMenuInput["handoff"] => ({ blocked, onSelect: () => started.push("c-1") });

  it("聊天行：第一项，在重命名之上，图标与原来顶栏那颗键相同", () => {
    const items = mainItems(chat, {}, { handoff: handoff(null) });
    deepStrictEqual(items.map((item) => item.id).slice(0, 2), ["handoff", "rename"]);
    equal(items[0]?.label, zh.chat.handoff);
    equal(items[0]?.icon, "corner-up-right");
    equal(items[0]?.disabled, false);
    equal(items[0]?.hint, undefined);
    equal(mainItems(chat, {}, { handoff: handoff(null), t: en })[0]?.label, "Hand to agent");
  });

  it("选了就交给调用方开那条聊天与转交小表", () => {
    started.length = 0;
    mainItems(chat, {}, { handoff: handoff(null) })[0]?.onSelect?.();
    deepStrictEqual(started, ["c-1"]);
  });

  it("点不了的时候灰掉，原因写在行右（菜单里其它灰掉的项也是这样说原因）", () => {
    const item = mainItems(chat, {}, { handoff: handoff(zh.chat.handoffWaitReply) })[0];
    equal(item?.id, "handoff");
    equal(item?.disabled, true);
    equal(item?.hint, zh.chat.handoffWaitReply);
  });

  it("智能体任务行没有，即使调用方给了；调用方不给（队友、互联电脑上的行）也没有", () => {
    doesNotMatch(mainIds(meta({ workspaceId: "ws-b" }), {}, { handoff: handoff(null) }).join(" "), /handoff/);
    doesNotMatch(mainIds(chat, {}).join(" "), /handoff/);
  });

  it("侧栏只给聊天行接上它；App 把选中接到「打开这条聊天、开转交小表」", () => {
    const sidebar = read("Sidebar.tsx");
    const rows = [...sidebar.matchAll(/<SessionRow\b[\s\S]*?\/>/g)].map((m) => m[0]);
    const withHandoff = rows.filter((row) => /handoff=\{props\.chatHandoff\}/.test(row));
    equal(withHandoff.length, 2, "存档聊天与聊天列表两处都该有");
    for (const row of withHandoff) match(row, /chatShare=\{chatShare\}/, "转交只挂在聊天行上");
    match(sidebar, /handoff: props\.handoff,/);
    const app = read("../App.tsx");
    match(app, /chatHandoff=\{\{ blockedOf: chatHandoffBlockedOf, start: startChatHandoff \}\}/);
    match(app, /const startChatHandoff = \(chatId: string\): void => \{\s*if \(mainOpenId === chatId\) \{\s*if \(!handoffOpen\) openHandoffSheet\(\);\s*return;\s*\}\s*setPendingHandoff\(\{ chatId, workspaceId: null \}\);\s*void session\.openSession\(chatId\);/);
    match(app, /if \(pendingHandoff\.workspaceId === null\) \{\s*openHandoffSheet\(\);\s*return;\s*\}/, "打开那条聊天之后没开转交小表");
  });
});

describe("删除一条聊天（C10）", () => {
  const deleteStep = (workbenchFiles: number | null, t: Messages = zh): MenuItem[] =>
    sessionMenuItems({
      meta: meta({ id: "c-9", kind: "chat", workspaceId: null }), t, step: "delete", setStep: () => undefined, idCopied: false, onCopyId: () => undefined,
      shareable: false, referred: false, localComments: 0, childCount: 0, workbenchFiles, chatTargets: [],
      chatActions: { setStep: () => undefined, share: () => undefined, toTask: () => undefined },
      workspaces: WS, moveIds: ["c-9"], onMove: () => undefined, ops, onRename: () => undefined, handoff: null,
      enterDeleteStep: () => undefined, exitDeleteStep: () => undefined,
    });

  it("文件夹里有文件：确认那一项说出有几个文件一起删，点了才删", () => {
    calls.length = 0;
    const items = deleteStep(3);
    deepStrictEqual(items.map((item) => item.id), ["cancel", "confirm"]);
    equal(items[1]?.hint, zh.sidebar.deleteHintFiles(3));
    match(items[1]?.hint ?? "", /3/);
    equal(deleteStep(3, en)[1]?.hint, en.sidebar.deleteHintFiles(3));
    deepStrictEqual(calls, []);
    items[1]?.onSelect?.();
    deepStrictEqual(calls, ["remove c-9"]);
  });

  it("文件夹是空的：同样先确认，只是不提文件", () => {
    equal(deleteStep(null)[1]?.hint, undefined);
  });

  it("菜单进删除步时去数这条聊天文件夹里的文件（workbenchStat）", () => {
    match(read("use-session-menu.ts"), /api\.session\s*\.workbenchStat\(meta\.id\)[\s\S]*?stat\.fileCount > 0\) setWorkbenchFiles\(stat\.fileCount\)/);
  });
});
