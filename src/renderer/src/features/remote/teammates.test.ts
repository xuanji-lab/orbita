import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteNote } from "@shared/remote-notes";
import type { RemoteSessionState, RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import type { RemoteChatTarget } from "./remote-chat.ts";
import { noteSections, notesToMarkSeen } from "./remote-notes.ts";
import { myRows, teammateGroups, teammatesRowText, teammatesSelection, teammatesStaleLine, teammatesSummary, teammateStateText } from "./teammates.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const JORDAN = "c".repeat(32);
const ROSTER_ONLY = "d".repeat(32);
const NAMES = new Map([
  [ME, "我"],
  [SAM, "Sam Lee"],
  [JORDAN, "jordan"],
]);

let seq = 0;
function session(author: string | null, state: RemoteSessionState, at: number, extra: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  seq += 1;
  return {
    host: "gpubox",
    dir: "/srv/gen",
    id: `s${seq}`,
    title: `t${seq}`,
    author: author === null ? null : { id: author, name: NAMES.get(author) ?? author },
    state,
    lastActiveAt: at,
    ...extra,
  };
}
const archivedCopy = (author: string, at: number, state: RemoteSessionState = "idle"): RemoteSessionSummary =>
  session(author, state, at, { origin: { kind: "mirror", linkId: "lk-0000000000000001", syncedAt: at, ownerOnline: true, readable: true, archived: true } });

let noteSeq = 0;
const note = (from: string, to: string | "everyone", over: Partial<RemoteNote> = {}): RemoteNote => ({
  id: (noteSeq++).toString(16).padStart(16, "0"),
  from: { id: from, name: NAMES.get(from) ?? null },
  to: to === "everyone" ? "everyone" : { id: to, name: NAMES.get(to) ?? null },
  text: "x",
  at: 1,
  about: null,
  state: "open",
  doneBy: null,
  doneAt: null,
  seen: false,
  ...over,
});

function workspace(sessions: RemoteSessionSummary[], extra: Partial<RemoteWorkspace> = {}): RemoteWorkspace {
  return {
    id: "ws-000000000001",
    host: "gpubox",
    dir: "/srv/gen",
    name: "生成模型",
    me: ME,
    connection: { status: "online", syncedAt: 1 },
    sessions,
    notes: { items: [], truncated: false, people: [] },
    ...extra,
  };
}

describe("myRows（侧栏里我的三条与「我的全部 N 条」）", () => {
  it("前三条按等我 > 出错 > 在跑 > 其余（新→旧）；在等我的不会藏进「全部」", () => {
    const idleNew = session(ME, "idle", 100);
    const idleOld = session(ME, "idle", 50);
    const waiting = session(ME, "waiting", 1);
    const running = session(ME, "running", 2);
    const failed = session(ME, "failed", 3);
    const others = [session(SAM, "running", 200), session(null, "running", 300)];
    const rows = myRows([idleNew, idleOld, waiting, running, failed, ...others], ME);
    deepStrictEqual(rows.shown.map((s) => s.id), [waiting.id, failed.id, running.id]);
    deepStrictEqual(rows.rest.map((s) => s.id), [idleNew.id, idleOld.id]);
    strictEqual(rows.total, 5);
  });

  it("我归档了的副本不进前三，接在「全部」的最后（新→旧），算进 N", () => {
    const live = session(ME, "idle", 10);
    const oldArchived = archivedCopy(ME, 5);
    const newArchived = archivedCopy(ME, 8, "running");
    const rows = myRows([oldArchived, live, newArchived], ME);
    deepStrictEqual(rows.shown.map((s) => s.id), [live.id]);
    deepStrictEqual(rows.rest.map((s) => s.id), [newArchived.id, oldArchived.id]);
    strictEqual(rows.total, 3);
  });

  it("三条以内没有「全部」；一条都没有就是空的", () => {
    const rows = myRows([session(ME, "idle", 1), session(ME, "idle", 2)], ME);
    strictEqual(rows.shown.length, 2);
    strictEqual(rows.rest.length, 0);
    deepStrictEqual(myRows([session(SAM, "idle", 1)], ME), { shown: [], rest: [], total: 0 });
  });
});

describe("teammatesSummary / teammatesRowText（侧栏「同伴」一行）", () => {
  it("人数 = 在这里有会话（含归档副本）的、除我以外的署名人，不看名册；在跑只数别人的（含未署名，不含归档副本）", () => {
    const ws = workspace(
      [
        session(ME, "running", 1),
        session(SAM, "running", 2),
        session(SAM, "running", 3),
        session(SAM, "failed", 4),
        session(null, "running", 5),
        archivedCopy(JORDAN, 6, "running"),
      ],
      { notes: { items: [], truncated: false, people: [{ id: ME, name: "我" }, { id: SAM, name: "Sam Lee" }, { id: ROSTER_ONLY, name: "只在名册" }] } },
    );
    const summary = teammatesSummary(ws, ME);
    strictEqual(summary.people, 2, "Sam Lee + jordan（只有归档副本也算）；只在名册里的不算");
    deepStrictEqual(
      teammateGroups(ws.sessions, ME).filter((group) => group.who.kind === "person").length,
      summary.people,
      "与同伴页列出的人数一致",
    );
    strictEqual(summary.running, 3);
    strictEqual(summary.sessions, 5);
    strictEqual(teammatesRowText(summary, en).text, "Teammates · 2 people, 3 running");
    strictEqual(teammatesRowText(summary, zh).text, "同伴 · 2 人，3 条在跑");
    strictEqual(teammatesRowText(summary, en).quiet, false);
  });

  it("一个人、没在跑：不写在跑；这里只有我：安静的「还没有别人」；只有未署名的会话：说几条未署名", () => {
    const one = teammatesSummary(workspace([session(SAM, "idle", 1)]), ME);
    strictEqual(teammatesRowText(one, en).text, "Teammates · 1 person");
    strictEqual(teammatesRowText(one, zh).text, "同伴 · 1 人");
    const alone = teammatesSummary(workspace([session(ME, "running", 1)]), ME);
    deepStrictEqual(teammatesRowText(alone, en), { text: "Teammates · no one else yet", quiet: true });
    deepStrictEqual(teammatesRowText(alone, zh), { text: "同伴 · 还没有别人", quiet: true });
    const unsigned = teammatesSummary(workspace([session(null, "idle", 1)]), ME);
    strictEqual(teammatesRowText(unsigned, en).text, "Teammates · 1 unsigned session");
  });

  it("名册里有人、但别人在这里一条会话都没有：仍是安静的「还没有别人」；只有未署名的：仍说未署名", () => {
    const roster = { items: [], truncated: false, people: [{ id: ME, name: "我" }, { id: SAM, name: "Sam Lee" }] };
    const quiet = teammatesSummary(workspace([session(ME, "idle", 1)], { notes: roster }), ME);
    deepStrictEqual(teammatesRowText(quiet, zh), { text: "同伴 · 还没有别人", quiet: true });
    const unsigned = teammatesSummary(workspace([session(null, "running", 1)], { notes: roster }), ME);
    strictEqual(teammatesRowText(unsigned, en).text, "Teammates · 1 unsigned session");
  });

  it("角标 = 给我（或所有人）的、没看过的 open 留言；我自己写的、看过的、完成了的都不算", () => {
    const ws = workspace([], {
      notes: {
        items: [
          note(SAM, ME),
          note(JORDAN, "everyone"),
          note(ME, "everyone"),
          note(SAM, ME, { seen: true }),
          note(SAM, ME, { state: "done", doneBy: { id: ME, name: "我" }, doneAt: 2 }),
          note(SAM, JORDAN),
        ],
        truncated: false,
        people: [],
      },
    });
    strictEqual(teammatesSummary(ws, ME).newNotes, 2);
  });
});

describe("teammateGroups / teammateStateText（同伴页「会话」页签）", () => {
  it("去掉我的那组；别人按最近动静排，未署名垫底；归档副本收在每人的 archived 里", () => {
    const samOld = session(SAM, "idle", 10);
    const jordanNew = session(JORDAN, "idle", 90);
    const unsigned = session(null, "running", 100);
    const samArchived = archivedCopy(SAM, 5);
    const groups = teammateGroups([session(ME, "running", 200), samOld, jordanNew, unsigned, samArchived], ME);
    deepStrictEqual(groups.map((g) => g.key), [`person:${JORDAN}`, `person:${SAM}`, "unsigned"]);
    deepStrictEqual(groups[1]?.archived.map((s) => s.id), [samArchived.id]);
  });

  it("节头摘要：出错 · 在跑（别人停下了的不算）；全空闲是空串", () => {
    const [sam] = teammateGroups(
      [session(SAM, "running", 1), session(SAM, "running", 2), session(SAM, "failed", 3), session(SAM, "waiting", 4), session(SAM, "idle", 5)],
      ME,
    );
    strictEqual(sam === undefined ? "" : teammateStateText(sam, ME, true, en), "1 failed · 2 running");
    strictEqual(sam === undefined ? "" : teammateStateText(sam, ME, true, zh), "1 条出错 · 2 条在跑");
    const [idle] = teammateGroups([session(SAM, "idle", 1)], ME);
    strictEqual(idle === undefined ? "x" : teammateStateText(idle, ME, true, en), "");
  });

  it("连不上（live = false）：节头不说状态（空串，调用方写最近一条多久前）——哪怕快照里写着在跑、出错", () => {
    const [sam] = teammateGroups([session(SAM, "running", 1), session(SAM, "failed", 2)], ME);
    strictEqual(sam === undefined ? "x" : teammateStateText(sam, ME, false, en), "");
    strictEqual(sam === undefined ? "x" : teammateStateText(sam, ME, false, zh), "");
  });
});

describe("teammatesSelection（侧栏哪一行「同伴」是选中的）", () => {
  const gen = workspace([]);
  const game = workspace([], { id: "ws-000000000002", dir: "/srv/game", name: "游戏开发" });
  const target = (over: Partial<RemoteChatTarget>): RemoteChatTarget => ({
    host: "gpubox",
    dir: "/srv/game",
    sessionId: "x",
    isNew: false,
    title: "t",
    workspaceName: "游戏开发",
    me: ME,
    fixture: true,
    ...over,
  });
  it("同伴页开着：就是那一页的工作区（不管主对话区之前开过什么）", () => {
    deepStrictEqual(teammatesSelection({ host: "gpubox", workspaceId: gen.id }, null, [gen, game]), { host: "gpubox", workspaceId: gen.id });
  });
  it("开着的是别人的、未署名的、别人的副本（含归档了的）：选中它所在工作区的「同伴」", () => {
    const expected = { host: "gpubox", workspaceId: game.id };
    deepStrictEqual(teammatesSelection(null, target({ notMine: { kind: "person", name: "jordan" } }), [gen, game]), expected);
    deepStrictEqual(teammatesSelection(null, target({ notMine: { kind: "unsigned" } }), [gen, game]), expected);
    const mirror = { linkId: "lk-1", owner: "jordan", mine: false, readable: true, ownerOnline: false, syncedAt: 1 };
    deepStrictEqual(teammatesSelection(null, target({ mirror }), [gen, game]), expected);
  });
  it("我的会话、我另一台电脑的副本、新开的、都没开：没有选中的「同伴」", () => {
    strictEqual(teammatesSelection(null, target({}), [gen, game]), null);
    const mine = { linkId: "lk-1", owner: "我", mine: true, readable: true, ownerOnline: true, syncedAt: 1 };
    strictEqual(teammatesSelection(null, target({ mirror: mine }), [gen, game]), null);
    strictEqual(teammatesSelection(null, target({ isNew: true }), [gen, game]), null);
    strictEqual(teammatesSelection(null, null, [gen, game]), null);
  });
  it("别人的会话所在的工作区快照里没有（被移除了）：不选", () => {
    strictEqual(teammatesSelection(null, target({ dir: "/gone", notMine: { kind: "unsigned" } }), [gen, game]), null);
  });
});

describe("notesToMarkSeen（同伴页：留言只在留言页签显示着时才记看过）", () => {
  const unseenToMe = note(SAM, ME);
  const seen = note(JORDAN, "everyone", { seen: true });
  const doneUnseen = note(SAM, ME, { state: "done", doneBy: { id: ME, name: "我" }, doneAt: 2 });
  const sections = noteSections([unseenToMe, seen, doneUnseen], ME, null);
  it("停在「会话」页签：一条都不记", () => {
    deepStrictEqual(notesToMarkSeen(false, sections, true), []);
  });
  it("留言页签显示着：记看得见的、没看过的；已完成那节收着时不算它里面的", () => {
    deepStrictEqual(notesToMarkSeen(true, sections, false), [unseenToMe.id]);
    deepStrictEqual(notesToMarkSeen(true, sections, true), [unseenToMe.id, doneUnseen.id]);
  });
});

describe("连不上的云电脑（2026-12-20：同伴一行、同伴页带上旧名单的规矩）", () => {
  const HOUR = 3_600_000;
  const offline = (syncedAt: number | null): RemoteWorkspace["connection"] => ({ status: "offline", triedAt: Date.now(), reason: "timeout", syncedAt });
  const roster = { items: [note(SAM, ME)], truncated: false, people: [{ id: ME, name: "我" }, { id: SAM, name: "Sam Lee" }] };

  it("「同伴」一行只说人数，不说几条在跑（哪怕快照里写着在跑）；角标照旧", () => {
    const ws = workspace([session(SAM, "running", 1), session(SAM, "running", 2), session(JORDAN, "idle", 3)], {
      connection: offline(Date.now() - 2 * HOUR),
      notes: roster,
    });
    const summary = teammatesSummary(ws, ME);
    strictEqual(summary.running, 0);
    strictEqual(summary.newNotes, 1);
    deepStrictEqual(teammatesRowText(summary, en), { text: "Teammates · 2 people", quiet: false });
    strictEqual(teammatesRowText(summary, zh).text, "同伴 · 2 人");
  });

  it("没有别人的会话时照旧是安静的「还没有别人」；只有未署名的照旧说未署名", () => {
    const quiet = teammatesSummary(workspace([session(ME, "idle", 1)], { connection: offline(1), notes: roster }), ME);
    deepStrictEqual(teammatesRowText(quiet, en), { text: "Teammates · no one else yet", quiet: true });
    const unsigned = teammatesSummary(workspace([session(null, "idle", 1)], { connection: offline(1) }), ME);
    strictEqual(teammatesRowText(unsigned, zh).text, "同伴 · 1 条未署名的会话");
  });

  it("同伴页页顶那一句：连不上哪台、为什么、会话与留言是多久前同步到的（与侧栏同一个「多久前」）；从没同步过另说；在线回 null", () => {
    const stale = workspace([], { connection: offline(Date.now() - 2 * HOUR) });
    strictEqual(teammatesStaleLine(stale, en), "Can't reach cloud computer gpubox: connection timed out. These are the sessions and notes as last synced 2h ago.");
    strictEqual(teammatesStaleLine(stale, zh), "连不上云电脑 gpubox：连接超时。这里是上次同步到的会话与留言，同步于 2 小时前。");
    strictEqual(teammatesStaleLine(workspace([], { connection: offline(null) }), en), "Can't reach cloud computer gpubox: connection timed out. Never synced.");
    strictEqual(teammatesStaleLine(workspace([]), en), null);
  });
});
