/**
 * 会话菜单按人点的样子走一遍：主列表里点一项，看它是要了哪一步、有没有直接动手；
 * 再在那一步里点确认 / 取消，看到底调了哪个操作、带的是哪条会话。
 * 侧栏那一行与顶栏标题的下拉是同一份菜单，「删除先问」这类承诺钉在这里。
 */
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import type { Messages } from "../messages-en.ts";
import type { MenuItem } from "./Menu";
import { sessionMenuItems, type SessionMenuOps, type SessionMenuStep } from "./session-menu-items.ts";

const WS: Workspace[] = [{ id: "ws-a", name: "生成模型" } as Workspace];

const meta = (over: Partial<SessionMeta>): SessionMeta =>
  ({ id: "s-1", title: "整理结论", titleSource: "user", workspaceId: "ws-a", updatedAt: 0, ...over }) as SessionMeta;

/** 一个人点菜单：记下要过的步、动过的操作；菜单项每次按当前这一步重新拼，和界面一样 */
function harness(m: SessionMeta, opts: { shareable?: boolean; t?: Messages } = {}) {
  let step: SessionMenuStep = "main";
  const steps: SessionMenuStep[] = [];
  const ops: string[] = [];
  const recorder: SessionMenuOps = {
    pinSession: (id, pinned) => ops.push(`pin ${id} ${pinned}`),
    exportSession: (id) => ops.push(`export ${id}`),
    removeSession: (id) => ops.push(`remove ${id}`),
    archiveSession: (id, archived) => ops.push(`archive ${id} ${archived}`),
    setSessionKeepLocal: (id, keep) => ops.push(`keep-local ${id} ${keep}`),
  };
  const setStep = (next: SessionMenuStep): void => {
    step = next;
    steps.push(next);
  };
  const items = (): MenuItem[] =>
    sessionMenuItems({
      meta: m,
      t: opts.t ?? zh,
      step,
      setStep,
      idCopied: false,
      onCopyId: (id) => ops.push(`copy ${id}`),
      shareable: opts.shareable ?? false,
      localComments: 0,
      childCount: 0,
      workbenchFiles: null,
      chatTargets: [],
      chatActions: { setStep, share: () => ops.push("chat-share"), toTask: () => ops.push("chat-to-task") },
      workspaces: WS,
      moveIds: [m.id],
      onMove: () => ops.push("move"),
      ops: recorder,
      onRename: () => ops.push("rename"),
      enterDeleteStep: () => setStep("delete"),
      exitDeleteStep: () => setStep("main"),
    });
  const item = (id: string): MenuItem => {
    const hit = items().find((entry) => entry.id === id);
    ok(hit !== undefined, `「${step}」这一步里没有 ${id}`);
    return hit;
  };
  /** 点一下：返回菜单是否留着（keepOpen） */
  const press = (id: string): boolean => {
    const hit = item(id);
    hit.onSelect?.();
    return hit.keepOpen === true;
  };
  return { item, press, ops, steps, step: () => step };
}

const KINDS = [
  { name: "智能体任务", meta: meta({}), deleteLabel: zh.sidebar.deleteTask, archiveConfirm: zh.sidebar.archiveTask },
  { name: "聊天", meta: meta({ id: "c-1", kind: "chat", workspaceId: null }), deleteLabel: zh.sidebar.deleteChat, archiveConfirm: zh.sidebar.archiveChat },
] as const;

for (const kind of KINDS) {
  describe(`${kind.name}的会话菜单`, () => {
    const id = kind.meta.id;

    it("删除先问：主列表里点「删除」只换到确认步、菜单不关，什么都没删", () => {
      const h = harness(kind.meta);
      equal(h.item("delete").label, kind.deleteLabel);
      equal(h.item("delete").danger, true);
      ok(h.press("delete"), "点了删除菜单就关了——确认步没机会出来");
      equal(h.step(), "delete");
      deepStrictEqual(h.ops, []);
    });

    it("删除确认步：确认只删这一条，取消退回主列表且什么都没动", () => {
      const yes = harness(kind.meta);
      yes.press("delete");
      equal(yes.item("confirm").label, zh.sidebar.deletePermanently);
      ok(!yes.press("confirm"), "确认之后菜单应当关上");
      deepStrictEqual(yes.ops, [`remove ${id}`]);

      const no = harness(kind.meta);
      no.press("delete");
      ok(no.press("cancel"));
      equal(no.step(), "main");
      deepStrictEqual(no.ops, []);
    });

    it("归档先问：主列表里点「归档」只换到确认步，没归档", () => {
      const h = harness(kind.meta);
      equal(h.item("archive").label, zh.sidebar.archive);
      ok(h.press("archive"));
      equal(h.step(), "archive");
      deepStrictEqual(h.ops, []);
    });

    it("归档确认步：确认归档这一条（措辞随类别），取消退回且什么都没动", () => {
      const yes = harness(kind.meta);
      yes.press("archive");
      equal(yes.item("confirm").label, kind.archiveConfirm);
      ok(!yes.press("confirm"));
      deepStrictEqual(yes.ops, [`archive ${id} true`]);

      const no = harness(kind.meta);
      no.press("archive");
      ok(no.press("cancel"));
      equal(no.step(), "main");
      deepStrictEqual(no.ops, []);
    });

    it("取消归档一步到位：不进确认步", () => {
      const h = harness({ ...kind.meta, archived: true });
      equal(h.item("archive").label, zh.sidebar.unarchive);
      ok(!h.press("archive"));
      deepStrictEqual(h.steps, []);
      deepStrictEqual(h.ops, [`archive ${id} false`]);
    });

    it("置顶 / 取消置顶：字随当前状态换，传下去的是反过来的那个布尔", () => {
      const off = harness(kind.meta);
      equal(off.item("pin").label, zh.sidebar.pin);
      off.press("pin");
      deepStrictEqual(off.ops, [`pin ${id} true`]);

      const on = harness({ ...kind.meta, pinned: true });
      equal(on.item("pin").label, zh.sidebar.unpin);
      equal(on.item("pin").icon, "pin-off");
      on.press("pin");
      deepStrictEqual(on.ops, [`pin ${id} false`]);
      equal(harness({ ...kind.meta, pinned: true }, { t: en }).item("pin").label, en.sidebar.unpin);
    });
  });
}

describe("共享工作区里的任务：留在本地两步、共享这条一步", () => {
  const task = meta({ id: "t-9" });

  it("留在本地先说后果：主列表里点它只换到那一步，没改", () => {
    const h = harness(task, { shareable: true });
    equal(h.item("keep-local").label, zh.sidebar.keepLocal);
    ok(h.press("keep-local"));
    equal(h.step(), "keep-local");
    deepStrictEqual(h.ops, []);
  });

  it("留在本地那一步：确认把这一条设为留在本地，取消退回且什么都没动", () => {
    const yes = harness(task, { shareable: true });
    yes.press("keep-local");
    equal(yes.item("confirm").label, zh.sidebar.keepLocalConfirm);
    ok(!yes.press("confirm"));
    deepStrictEqual(yes.ops, ["keep-local t-9 true"]);

    const no = harness(task, { shareable: true });
    no.press("keep-local");
    ok(no.press("cancel"));
    equal(no.step(), "main");
    deepStrictEqual(no.ops, []);
  });

  it("已留在本地的：「共享这条」一步到位，不进确认步", () => {
    const h = harness({ ...task, keepLocal: true }, { shareable: true });
    equal(h.item("share-this").label, zh.sidebar.shareThis);
    ok(!h.press("share-this"));
    deepStrictEqual(h.steps, []);
    deepStrictEqual(h.ops, ["keep-local t-9 false"]);
  });
});
