import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSessionSummary, RemoteWorkspace } from "../../../shared/remote-sessions.ts";
import type { SessionMeta } from "../../../shared/session.ts";
import { en } from "../messages-en.ts";
import type { Messages } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import { sessionMenuItems } from "./session-menu-items.ts";
import type { MenuItem } from "./Menu";
import { linkedSessionEditable, linkedSessionMenuItems, type LinkedSessionMenuStep } from "./linked-menus.ts";

const ME = "aa".repeat(16);
const SAM = "bb".repeat(16);
const NEW_HELPER: Pick<RemoteWorkspace, "me" | "sessionEdits"> = { me: ME, sessionEdits: true };

type Row = Pick<RemoteSessionSummary, "id" | "author" | "origin" | "state">;
const mine: Row = { id: "11111111-1111-4111-8111-111111111111", author: { id: ME, name: "Alex" }, state: "waiting" };
const sams: Row = { ...mine, author: { id: SAM, name: "Sam" } };
const unsigned: Row = { ...mine, author: null };
const myCopy: Row = { ...mine, origin: { kind: "mirror", linkId: "l".repeat(32), syncedAt: 0, ownerOnline: true, readable: true } };

function items(session: Row, workspace = NEW_HELPER, step: LinkedSessionMenuStep = "main", calls: string[] = [], t: Messages = zh): MenuItem[] {
  return linkedSessionMenuItems({
    workspace,
    session,
    t,
    step,
    idCopied: false,
    onCopyId: (id) => calls.push(`copy ${id}`),
    onRename: () => calls.push("rename"),
    onStep: (next) => calls.push(`step ${next}`),
    onDelete: () => calls.push("delete"),
  });
}

const ids = (list: readonly MenuItem[]): string[] => list.map((item) => item.id);

test("我开的：改名、复制会话 id、删除；别人的、未署名的、镜像只有复制 id", () => {
  assert.deepEqual(ids(items(mine)), ["rename", "copy-id", "delete"]);
  assert.deepEqual(ids(items(sams)), ["copy-id"]);
  assert.deepEqual(ids(items(unsigned)), ["copy-id"]);
  assert.deepEqual(ids(items(myCopy)), ["copy-id"]);
  const main = items(mine);
  assert.equal(main.find((item) => item.id === "rename")?.label, "重命名");
  assert.equal(main.find((item) => item.id === "delete")?.label, "删除任务…");
  assert.equal(main.find((item) => item.id === "delete")?.danger, true);
  assert.equal(main.find((item) => item.id === "delete")?.keepOpen, true);
});

test("助手太旧（快照里没有 sessionEdits）或我还没起名：改名、删除不出（不是灰掉）", () => {
  assert.deepEqual(ids(items(mine, { me: ME })), ["copy-id"]);
  assert.deepEqual(ids(items(mine, { me: null, sessionEdits: true })), ["copy-id"]);
  assert.equal(linkedSessionEditable({ me: ME }, mine), false);
  assert.equal(linkedSessionEditable(NEW_HELPER, mine), true);
});

test("点删除先进第二步；第二步说后果、取消回第一步、确认才删", () => {
  const calls: string[] = [];
  items(mine, NEW_HELPER, "main", calls)
    .find((item) => item.id === "delete")
    ?.onSelect?.();
  assert.deepEqual(calls, ["step delete"]);
  const confirm = items(mine, NEW_HELPER, "delete", calls);
  assert.deepEqual(ids(confirm), ["fact", "cancel", "confirm"]);
  assert.equal(confirm[0]?.fact, true);
  confirm.find((item) => item.id === "cancel")?.onSelect?.();
  assert.deepEqual(calls, ["step delete", "step main"]);
  confirm.find((item) => item.id === "confirm")?.onSelect?.();
  assert.deepEqual(calls, ["step delete", "step main", "delete"]);
});

test("正有一轮在跑：第二步只说先停下，没有确认", () => {
  const running = items({ ...mine, state: "running" }, NEW_HELPER, "delete");
  assert.deepEqual(ids(running), ["running", "cancel"]);
  assert.equal(running[0]?.label, zh.linkedEdit.deleteRunning);
});

test("第二步对不能删的行不出（快照里换成了别人的、助手变旧）", () => {
  assert.deepEqual(ids(items(sams, NEW_HELPER, "delete")), ["copy-id"]);
  assert.deepEqual(ids(items(mine, { me: ME }, "delete")), ["copy-id"]);
});


function localTaskMenu(t: Messages, step: "main" | "delete"): MenuItem[] {
  const meta = { id: mine.id, title: "t", titleSource: "user", workspaceId: null, updatedAt: 0 } as SessionMeta;
  const noop = (): void => undefined;
  return sessionMenuItems({
    meta, t, step, setStep: noop, idCopied: false, onCopyId: noop, shareable: false, referred: false, localComments: 0, childCount: 0,
    workbenchFiles: null, chatTargets: [], chatActions: { setStep: noop, share: noop, toTask: noop }, workspaces: [], moveIds: [mine.id],
    onMove: noop, ops: { pinSession: noop, exportSession: noop, removeSession: noop, archiveSession: noop, setSessionKeepLocal: noop },
    onRename: noop, handoff: null, enterDeleteStep: noop, exitDeleteStep: noop,
  });
}

test("改名、复制会话 id、删除与本地任务菜单的字眼、图标、先后一样（中英文），删除确认的那一项也一样", () => {
  for (const t of [zh, en]) {
    const local = localTaskMenu(t, "main");
    const pick = (list: readonly MenuItem[]) => list.filter((item) => ["rename", "copy-id", "delete"].includes(item.id)).map((item) => [item.id, item.label, item.icon]);
    assert.deepEqual(pick(items(mine, NEW_HELPER, "main", [], t)), pick(local));
    const localConfirm = localTaskMenu(t, "delete").find((item) => item.id === "confirm");
    const confirm = items(mine, NEW_HELPER, "delete", [], t).find((item) => item.id === "confirm");
    assert.deepEqual([confirm?.label, confirm?.icon, confirm?.danger], [localConfirm?.label, localConfirm?.icon, localConfirm?.danger]);
  }
});
