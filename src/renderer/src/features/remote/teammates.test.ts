import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteNote } from "@shared/remote-notes";
import type { RemoteSessionState, RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { noteSections, notesToMarkSeen } from "./remote-notes.ts";
import { archivedSections, isSharedChat, mateMarks, matesGroups, matesNotesAboutEntry, matesOpenTarget, matesTabs, matesTabSessions, myRows, pageOf, resolveMatesTab, teammatesRowText, teammatesStaleLine, teammatesSummary } from "./teammates.ts";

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
  it("前三条按出错 > 在跑 > 跑完没看 > 其余（新→旧）；跑完没看的不会藏进「全部」，看过的按最后活动排", () => {
    const idleNew = session(ME, "idle", 100);
    const idleOld = session(ME, "idle", 50);
    const waiting = session(ME, "waiting", 1);
    const running = session(ME, "running", 2);
    const failed = session(ME, "failed", 3);
    const others = [session(SAM, "running", 200), session(null, "running", 300)];
    const all = [idleNew, idleOld, waiting, running, failed, ...others];
    const unread = myRows(all, ME, (s) => s.id === waiting.id || s.id === failed.id);
    deepStrictEqual(unread.shown.map((s) => s.id), [failed.id, running.id, waiting.id]);
    deepStrictEqual(unread.rest.map((s) => s.id), [idleNew.id, idleOld.id]);
    strictEqual(unread.total, 5);
    const seen = myRows(all, ME);
    deepStrictEqual(seen.shown.map((s) => s.id), [running.id, idleNew.id, idleOld.id]);
    deepStrictEqual(seen.rest.map((s) => s.id), [failed.id, waiting.id]);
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

describe("teammatesSummary / teammatesRowText（侧栏「队友」一行）", () => {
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
    strictEqual(
      matesTabs(ws, ME).filter((tab) => tab.kind === "person").length,
      summary.people,
      "与同伴面板里的人页签一样多",
    );
    strictEqual(summary.running, 3);
    strictEqual(summary.sessions, 5);
    strictEqual(teammatesRowText(summary, en).text, "Teammates · 2 people, 3 running");
    strictEqual(teammatesRowText(summary, zh).text, "队友 · 2 人，3 条在跑");
    strictEqual(teammatesRowText(summary, en).quiet, false);
  });

  it("一个人、没在跑：不写在跑；这里只有我：安静的「还没有别人」；只有未署名的会话：说几条未署名", () => {
    const one = teammatesSummary(workspace([session(SAM, "idle", 1)]), ME);
    strictEqual(teammatesRowText(one, en).text, "Teammates · 1 person");
    strictEqual(teammatesRowText(one, zh).text, "队友 · 1 人");
    const alone = teammatesSummary(workspace([session(ME, "running", 1)]), ME);
    deepStrictEqual(teammatesRowText(alone, en), { text: "Teammates · no one else yet", quiet: true });
    deepStrictEqual(teammatesRowText(alone, zh), { text: "队友 · 还没有别人", quiet: true });
    const unsigned = teammatesSummary(workspace([session(null, "idle", 1)]), ME);
    strictEqual(teammatesRowText(unsigned, en).text, "Teammates · 1 unsigned session");
  });

  it("名册里有人、但别人在这里一条会话都没有：仍是安静的「还没有别人」；只有未署名的：仍说未署名", () => {
    const roster = { items: [], truncated: false, people: [{ id: ME, name: "我" }, { id: SAM, name: "Sam Lee" }] };
    const quiet = teammatesSummary(workspace([session(ME, "idle", 1)], { notes: roster }), ME);
    deepStrictEqual(teammatesRowText(quiet, zh), { text: "队友 · 还没有别人", quiet: true });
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

const KAI = "e".repeat(32);
NAMES.set(KAI, "Kai");
const chat = (author: string, at: number): RemoteSessionSummary =>
  session(author, "idle", at, { origin: { kind: "mirror", linkId: "lk-0000000000000001", syncedAt: at, ownerOnline: true, readable: true, chat: true } });

describe("matesTabs（同伴面板的页签：留言、每人一个、未署名、归档）", () => {
  it("留言最前；人按最近动静排（归档副本也算）；我不在里面；只在名册里的人没有页签；未署名、归档排在人后面", () => {
    const ws = workspace(
      [session(ME, "running", 500), session(SAM, "idle", 10), session(JORDAN, "idle", 90), session(null, "idle", 300), archivedCopy(KAI, 200), archivedCopy(SAM, 5)],
      { notes: { items: [], truncated: false, people: [{ id: ME, name: "我" }, { id: ROSTER_ONLY, name: "只在名册" }] } },
    );
    deepStrictEqual(
      matesTabs(ws, ME).map((tab) => tab.key),
      ["notes", `person:${KAI}`, `person:${JORDAN}`, `person:${SAM}`, "unsigned", "archived"],
    );
    const archived = matesTabs(ws, ME).find((tab) => tab.kind === "archived");
    strictEqual(archived?.kind === "archived" ? archived.count : 0, 2);
  });

  it("未署名的只剩归档副本：没有未署名页签（它们在归档里）；没人归档：没有归档页签", () => {
    const onlyArchived = workspace([session(SAM, "idle", 1), { ...archivedCopy(SAM, 2), author: null }]);
    deepStrictEqual(matesTabs(onlyArchived, ME).map((tab) => tab.key), ["notes", `person:${SAM}`, "archived"]);
    deepStrictEqual(matesTabs(workspace([session(SAM, "idle", 1)]), ME).map((tab) => tab.key), ["notes", `person:${SAM}`]);
    deepStrictEqual(matesTabs(workspace([session(ME, "idle", 1)]), ME).map((tab) => tab.key), ["notes"]);
  });

  it("我自己的会话与归档副本都不算进来：没有我的页签；只有我归档过时没有归档页签；归档数只数别人的", () => {
    deepStrictEqual(matesTabs(workspace([session(ME, "idle", 9), archivedCopy(ME, 8), session(SAM, "idle", 1)]), ME).map((tab) => tab.key), ["notes", `person:${SAM}`]);
    const tabs = matesTabs(workspace([archivedCopy(ME, 8), archivedCopy(ME, 7), archivedCopy(SAM, 1)]), ME);
    deepStrictEqual(tabs.map((tab) => tab.key), ["notes", `person:${SAM}`, "archived"]);
    const archived = tabs.find((tab) => tab.kind === "archived");
    strictEqual(archived?.kind === "archived" ? archived.count : 0, 1);
  });

  it("页签上的「在跑」：这个人有还在用的会话在跑才亮；归档副本里的不算；连不上时一律不亮", () => {
    const running = (ws: RemoteWorkspace): Record<string, boolean> =>
      Object.fromEntries(matesTabs(ws, ME).flatMap((tab) => (tab.kind === "person" || tab.kind === "unsigned" ? [[tab.key, tab.running]] : [])));
    const sessions = [session(SAM, "running", 1), session(JORDAN, "idle", 2), archivedCopy(JORDAN, 3, "running"), session(null, "running", 4)];
    deepStrictEqual(running(workspace(sessions)), { [`person:${SAM}`]: true, [`person:${JORDAN}`]: false, unsigned: true });
    deepStrictEqual(
      running(workspace(sessions, { connection: { status: "offline", triedAt: 2, reason: "timeout", syncedAt: 1 } })),
      { [`person:${SAM}`]: false, [`person:${JORDAN}`]: false, unsigned: false },
    );
  });

  it("留言页签带给我的新留言数", () => {
    const ws = workspace([], { notes: { items: [note(SAM, ME), note(SAM, ME, { seen: true }), note(SAM, JORDAN)], truncated: false, people: [] } });
    const first = matesTabs(ws, ME)[0];
    strictEqual(first?.kind === "notes" ? first.newNotes : -1, 1);
  });
});

describe("resolveMatesTab（打开时停在哪个页签）", () => {
  const ws = workspace([session(SAM, "idle", 2), session(JORDAN, "idle", 1), session(null, "idle", 0), archivedCopy(SAM, 0)]);
  const tabs = matesTabs(ws, ME);
  it("要的那个在：就是它（留言、某个人、归档）", () => {
    strictEqual(resolveMatesTab(tabs, `person:${JORDAN}`), `person:${JORDAN}`);
    strictEqual(resolveMatesTab(tabs, "notes"), "notes");
    strictEqual(resolveMatesTab(tabs, "archived"), "archived");
  });
  it("没说要哪个，或要的人不在了：最近有动静的那个人", () => {
    strictEqual(resolveMatesTab(tabs, null), `person:${SAM}`);
    strictEqual(resolveMatesTab(tabs, `person:${KAI}`), `person:${SAM}`);
  });
  it("一个人都没有：未署名，再没有就归档，最后才是留言", () => {
    strictEqual(resolveMatesTab(matesTabs(workspace([session(null, "idle", 1), archivedCopy(SAM, 0)]), ME), null), `person:${SAM}`);
    strictEqual(resolveMatesTab(matesTabs(workspace([session(null, "idle", 1)]), ME), null), "unsigned");
    strictEqual(resolveMatesTab(matesTabs(workspace([{ ...archivedCopy(SAM, 0), author: null }]), ME), null), "archived");
    strictEqual(resolveMatesTab(matesTabs(workspace([]), ME), null), "notes");
  });
});

describe("matesOpenTarget / matesNotesAboutEntry（各个入口打开同伴面板）", () => {
  const row = { host: "gpubox", workspaceId: "ws-000000000001" };
  it("侧栏那一行（不点名页签）：回到这个工作区上次停的页签；从没开过交给面板挑；不带过滤", () => {
    deepStrictEqual(matesOpenTarget(row, `person:${JORDAN}`, 3), { ...row, tab: `person:${JORDAN}`, about: null, compose: null, nonce: 4 });
    strictEqual(matesOpenTarget(row, undefined, 0).tab, null);
  });
  it("入口点名了页签（收起时的留言角标）：停在点名的那个，不管上次停在哪", () => {
    strictEqual(matesOpenTarget({ ...row, tab: "notes" }, `person:${SAM}`, 0).tab, "notes");
  });
  it("会话里「关于这条的留言」：这个工作区的留言页签，只看关于这条会话的", () => {
    const entry = matesNotesAboutEntry({ host: "gpubox", id: "ws-000000000001" }, "s-about");
    deepStrictEqual(matesOpenTarget(entry, `person:${SAM}`, 0), { ...row, tab: "notes", about: "s-about", compose: null, nonce: 1 });
  });
  it("每次打开都换一个 nonce：同一个面板里再点一次入口也会重新落到入口要的地方", () => {
    strictEqual(matesOpenTarget(row, null, 7).nonce, 8);
  });
});

describe("matesGroups / isSharedChat（一个人的页签里：智能体任务、聊天）", () => {
  it("新的在前，不按状态排（在跑的也照最后活动排）", () => {
    const old = session(SAM, "running", 10);
    const fresh = session(SAM, "idle", 30);
    const mid = session(SAM, "failed", 20);
    deepStrictEqual(matesGroups([old, fresh, mid]).tasks.map((s) => s.id), [fresh.id, mid.id, old.id]);
  });
  it("镜像来源上标着 chat 的进「聊天」，其余（含不带 chat 的镜像）进「智能体任务」；没有聊天时聊天组是空的", () => {
    const task = session(SAM, "idle", 1, { origin: { kind: "mirror", linkId: "lk-0000000000000001", syncedAt: 1, ownerOnline: true, readable: true } });
    const talk = chat(SAM, 2);
    strictEqual(isSharedChat(talk), true);
    strictEqual(isSharedChat(task), false);
    strictEqual(isSharedChat(session(SAM, "idle", 3)), false);
    deepStrictEqual(matesGroups([task, talk]), { tasks: [task], chats: [talk] });
    deepStrictEqual(matesGroups([task]).chats, []);
  });
  it("经引用开给同伴的副本照常列在主人页签里：聊天进「聊天」、智能体会话进「智能体任务」，行上先挂「经引用」", () => {
    const origin = { kind: "mirror" as const, linkId: "lk-0000000000000001", syncedAt: 1, ownerOnline: true, readable: true, referred: true as const };
    const referredTask = session(SAM, "idle", 1, { origin });
    const referredChat = session(SAM, "idle", 2, { origin: { ...origin, chat: true } });
    const plain = session(SAM, "idle", 3, { origin: { ...origin, referred: undefined } });
    deepStrictEqual(matesGroups([referredTask, referredChat, plain]), { tasks: [plain, referredTask], chats: [referredChat] });
    deepStrictEqual(mateMarks(referredTask), ["referred"]);
    deepStrictEqual(mateMarks(referredChat), ["referred", "chat"]);
    deepStrictEqual(mateMarks({ ...referredChat, byAgent: true }), ["referred", "chat", "byAgent"]);
    deepStrictEqual(mateMarks(plain), []);
    const ws = workspace([referredTask, referredChat, plain]);
    deepStrictEqual(matesTabSessions(ws, ME, matesTabs(ws, ME).find((tab) => tab.key !== "notes" && tab.key !== "archived")?.key ?? "notes").map((s) => s.id).sort(), [referredTask.id, referredChat.id, plain.id].sort());
  });
});

describe("matesTabSessions / archivedSections（页签里列哪些会话）", () => {
  const samLive = session(SAM, "idle", 5);
  const samArchived = archivedCopy(SAM, 4);
  const jordanArchived = archivedCopy(JORDAN, 9);
  const anonArchived = { ...archivedCopy(SAM, 20), author: null };
  const ws = workspace([session(ME, "idle", 50), samLive, samArchived, jordanArchived, anonArchived, session(null, "idle", 1)]);
  it("人的页签只列他还在用的会话；归档副本不在里面", () => {
    deepStrictEqual(matesTabSessions(ws, ME, `person:${SAM}`).map((s) => s.id), [samLive.id]);
    deepStrictEqual(matesTabSessions(ws, ME, `person:${JORDAN}`), []);
    strictEqual(matesTabSessions(ws, ME, "unsigned").length, 1);
    deepStrictEqual(matesTabSessions(ws, ME, "archived"), []);
  });
  it("归档页签按人分节，节序同页签的人序，未署名垫底；我的不在里面", () => {
    deepStrictEqual(
      archivedSections(ws, ME).map((section) => [section.person?.name ?? null, section.sessions.map((s) => s.id)]),
      [
        ["jordan", [jordanArchived.id]],
        ["Sam Lee", [samArchived.id]],
        [null, [anonArchived.id]],
      ],
    );
  });
  it("我归档的副本不进归档页签；没有归档副本的人不占一节（连节头都没有）", () => {
    const mineArchived = archivedCopy(ME, 30);
    const kaiLive = session(KAI, "running", 40);
    const withMine = workspace([mineArchived, session(ME, "idle", 31), kaiLive, samArchived]);
    deepStrictEqual(
      archivedSections(withMine, ME).map((section) => [section.key, section.sessions.map((s) => s.id)]),
      [[`person:${SAM}`, [samArchived.id]]],
    );
    deepStrictEqual(archivedSections(workspace([mineArchived, kaiLive, session(null, "idle", 2)]), ME), []);
  });
});

describe("pageOf（「再显示 N 条」）", () => {
  const list = [1, 2, 3, 4, 5, 6, 7];
  it("收着：前 5 条，还有 2 条；展开：全部；5 条以内不给这一行", () => {
    deepStrictEqual(pageOf(list, false), { shown: [1, 2, 3, 4, 5], hidden: 2, toggle: true });
    deepStrictEqual(pageOf(list, true), { shown: list, hidden: 0, toggle: true });
    deepStrictEqual(pageOf(list.slice(0, 5), false), { shown: [1, 2, 3, 4, 5], hidden: 0, toggle: false });
  });
});

describe("notesToMarkSeen（同伴面板：留言只在留言页签显示着时才记看过）", () => {
  const unseenToMe = note(SAM, ME);
  const seen = note(JORDAN, "everyone", { seen: true });
  const doneUnseen = note(SAM, ME, { state: "done", doneBy: { id: ME, name: "我" }, doneAt: 2 });
  const sections = noteSections([unseenToMe, seen, doneUnseen], ME, null);
  it("停在某个人的页签：一条都不记", () => {
    deepStrictEqual(notesToMarkSeen(false, sections, true), []);
  });
  it("留言页签显示着：记看得见的、没看过的；已完成那节收着时不算它里面的", () => {
    deepStrictEqual(notesToMarkSeen(true, sections, false), [unseenToMe.id]);
    deepStrictEqual(notesToMarkSeen(true, sections, true), [unseenToMe.id, doneUnseen.id]);
  });
});

describe("连不上的互联电脑（2026-12-20：同伴一行、同伴面板带上旧名单的规矩）", () => {
  const HOUR = 3_600_000;
  const offline = (syncedAt: number | null): RemoteWorkspace["connection"] => ({ status: "offline", triedAt: Date.now(), reason: "timeout", syncedAt });
  const roster = { items: [note(SAM, ME)], truncated: false, people: [{ id: ME, name: "我" }, { id: SAM, name: "Sam Lee" }] };

  it("「队友」一行只说人数，不说几条在跑（哪怕快照里写着在跑）；角标照旧", () => {
    const ws = workspace([session(SAM, "running", 1), session(SAM, "running", 2), session(JORDAN, "idle", 3)], {
      connection: offline(Date.now() - 2 * HOUR),
      notes: roster,
    });
    const summary = teammatesSummary(ws, ME);
    strictEqual(summary.running, 0);
    strictEqual(summary.newNotes, 1);
    deepStrictEqual(teammatesRowText(summary, en), { text: "Teammates · 2 people", quiet: false });
    strictEqual(teammatesRowText(summary, zh).text, "队友 · 2 人");
  });

  it("没有别人的会话时照旧是安静的「还没有别人」；只有未署名的照旧说未署名", () => {
    const quiet = teammatesSummary(workspace([session(ME, "idle", 1)], { connection: offline(1), notes: roster }), ME);
    deepStrictEqual(teammatesRowText(quiet, en), { text: "Teammates · no one else yet", quiet: true });
    const unsigned = teammatesSummary(workspace([session(null, "idle", 1)], { connection: offline(1) }), ME);
    strictEqual(teammatesRowText(unsigned, zh).text, "队友 · 1 条未署名的会话");
  });

  it("同伴面板顶上那一句：为什么连不上、会话与留言是多久前同步到的（与侧栏同一个「多久前」），不写是哪台；从没同步过另说；在线回 null", () => {
    const stale = workspace([], { connection: offline(Date.now() - 2 * HOUR) });
    strictEqual(teammatesStaleLine(stale, en), "Can't reach the linked computer: connection timed out. These are the sessions and notes as last synced 2h ago.");
    strictEqual(teammatesStaleLine(stale, zh), "连不上互联电脑：连接超时。这里是上次同步到的会话与留言，同步于 2 小时前。");
    strictEqual(teammatesStaleLine(workspace([], { connection: offline(null) }), en), "Can't reach the linked computer: connection timed out. Never synced.");
    strictEqual(teammatesStaleLine(workspace([]), en), null);
  });
});
