import { deepStrictEqual, equal, match, doesNotMatch } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import type { Messages } from "../messages-en.ts";
import { referredSessionIds, sessionMenuItems, type SessionMenuOps, type SessionMenuScope } from "./session-menu-items.ts";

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

/** 与 useSessionMenu 同一个口径拼主列表 */
function mainIds(m: SessionMeta, scope: SessionMenuScope, opts: { t?: Messages } = {}): string[] {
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
    enterDeleteStep: () => undefined,
    exitDeleteStep: () => undefined,
  }).map((item) => item.id);
}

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
      workspaces: WS, moveIds: [m.id], onMove: () => undefined, ops, onRename: () => calls.push("rename"),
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
