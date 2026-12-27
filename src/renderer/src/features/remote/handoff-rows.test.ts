import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import { groupByPerson } from "../../shell/remote-groups.ts";
import { isHandoffRow, withoutHandoffRows } from "./handoff-rows.ts";
import { myRows, teammatesSummary } from "./teammates.ts";

const ME = "me-id";
const SAM = { id: "sam-id", name: "Sam" };

function row(id: string, patch: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  return { host: "gpubox", dir: "/w", id, title: id, author: { id: ME, name: "Me" }, state: "running", lastActiveAt: 1, ...patch };
}

function workspace(sessions: RemoteSessionSummary[], me: string | null = ME): RemoteWorkspace {
  return { id: "ws", host: "gpubox", dir: "/w", name: "W", me, connection: { status: "online", syncedAt: 1 }, sessions, notes: { items: [], truncated: false, people: [] } };
}

const plain = row("plain");
const myHandoff = row("my-handoff", { byAgent: true });
const samHandoff = row("sam-handoff", { byAgent: true, author: SAM });
const samPlain = row("sam-plain", { author: SAM });
const PARENT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const mySub = row("my-sub", { byAgent: true, sub: { parent: PARENT, agent: "claude-code", state: "running" } });
const samSub = row("sam-sub", { byAgent: true, author: SAM, sub: { parent: PARENT, agent: "claude-code", state: "done" } });

describe("交接开的会话是不是侧栏的一行", () => {
  const ws = workspace([plain, myHandoff, samHandoff, samPlain]);
  const cases: { name: string; session: RemoteSessionSummary; startedHere: string[]; hidden: boolean }[] = [
    { name: "人开的会话：照常一行", session: plain, startedHere: ["plain"], hidden: false },
    { name: "我的交接、发起会话在这台设备上：不是行", session: myHandoff, startedHere: ["my-handoff"], hidden: true },
    { name: "我的交接、发起会话不在这台设备上（另一台电脑 / 删了）：照常一行", session: myHandoff, startedHere: [], hidden: false },
    { name: "队友的交接：从来不是行", session: samHandoff, startedHere: [], hidden: true },
    { name: "队友的交接、id 碰巧在我这边的名单里：照样不是行", session: samHandoff, startedHere: ["sam-handoff"], hidden: true },
    { name: "队友人开的：照常一行", session: samPlain, startedHere: [], hidden: false },
    { name: "我的子会话（互联电脑上 Orbita 交给 Claude Code 的）：哪台设备上都不是行", session: mySub, startedHere: [], hidden: true },
    { name: "队友的子会话：不是行", session: samSub, startedHere: [], hidden: true },
  ];
  for (const each of cases) {
    it(each.name, () => strictEqual(isHandoffRow(ws, each.session, new Set(each.startedHere)), each.hidden));
  }
  it("我还没在这台电脑上起名：谁的都不是我的，交接开的都不列", () => {
    strictEqual(isHandoffRow(workspace([myHandoff], null), myHandoff, new Set()), true);
  });
});

describe("withoutHandoffRows：侧栏读的那份快照", () => {
  const snapshot: RemoteSnapshot = { workspaces: [workspace([plain, myHandoff, samHandoff, samPlain])] };

  it("拿掉之后我的列表、「我的全部」、队友那一行（几人、几条在跑）都不算它们", () => {
    const listed = withoutHandoffRows(snapshot, new Set(["my-handoff"]));
    const shown = listed.workspaces[0];
    if (shown === undefined) throw new Error("no workspace");
    deepStrictEqual(shown.sessions.map((session) => session.id), ["plain", "sam-plain"]);
    deepStrictEqual(groupByPerson(shown.sessions, ME).map((group) => group.sessions.map((session) => session.id)), [["plain"], ["sam-plain"]]);
    const mine = myRows(shown.sessions, ME);
    deepStrictEqual([...mine.shown, ...mine.rest].map((session) => session.id), ["plain"]);
    strictEqual(mine.total, 1);
    deepStrictEqual({ ...teammatesSummary(shown, ME), newNotes: 0 }, { people: 1, running: 1, sessions: 1, newNotes: 0 });
  });

  it("子会话：不进侧栏、「我的全部」、队友那一行的任何一个数（在跑的也不算）", () => {
    const listed = withoutHandoffRows({ workspaces: [workspace([plain, mySub, samSub, samPlain])] }, new Set());
    const shown = listed.workspaces[0];
    if (shown === undefined) throw new Error("no workspace");
    deepStrictEqual(shown.sessions.map((session) => session.id), ["plain", "sam-plain"]);
    strictEqual(myRows(shown.sessions, ME).total, 1);
    deepStrictEqual({ ...teammatesSummary(shown, ME), newNotes: 0 }, { people: 1, running: 1, sessions: 1, newNotes: 0 });
  });

  it("发起会话不在这台设备上：我的那条留着，队友的照样拿掉", () => {
    const listed = withoutHandoffRows(snapshot, new Set());
    deepStrictEqual(listed.workspaces[0]?.sessions.map((session) => session.id), ["plain", "my-handoff", "sam-plain"]);
  });

  it("没有要拿掉的、读取中、没配：原样回", () => {
    const clean: RemoteSnapshot = { workspaces: [workspace([plain, samPlain])] };
    strictEqual(withoutHandoffRows(clean, new Set()), clean);
    strictEqual(withoutHandoffRows("loading", new Set()), "loading");
    strictEqual(withoutHandoffRows(null, new Set()), null);
  });

  it("原来那份不动（按 id 打开、读、引用的仍是整份）", () => {
    withoutHandoffRows(snapshot, new Set(["my-handoff"]));
    strictEqual(snapshot.workspaces[0]?.sessions.length, 4);
  });
});
