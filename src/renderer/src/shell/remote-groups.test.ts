import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteAuthor, RemoteSessionState, RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import { aggregateRunStates } from "../features/notify/completion-notice.ts";
import {
  groupByPerson,
  isArchivedMirror,
  mirrorRowText,
  recordsLine,
  recordsNoticeWorkspaces,
  remotePieState,
  remoteStateLabel,
  sectionNavKey,
  sectionNoteStays,
  sidebarActive,
  staleAge,
  staleLine,
  staleNoticeWorkspaces,
} from "./remote-groups.ts";
import { readSource } from "../../../shared/source-text.test-util.ts";

/** 身份键就用名字本身，显示名另起：证明分组认的是 id 不是名字 */
const who = (id: string): RemoteAuthor => ({ id, name: `显示名-${id}` });

let seq = 0;
function s(author: string | null, state: RemoteSessionState, at: number): RemoteSessionSummary {
  seq += 1;
  return {
    host: "gpubox",
    dir: "/srv/p",
    id: `s${seq}`,
    title: `t${seq}`,
    author: author === null ? null : who(author),
    state,
    lastActiveAt: at,
  };
}

describe("groupByPerson", () => {
  it("我在最前、其他人按最近动静、未署名垫底；空的人不出小组", () => {
    const groups = groupByPerson(
      [s(null, "idle", 900), s("Ann", "idle", 100), s("Me", "idle", 50), s("Sam", "idle", 500)],
      "Me",
    );
    deepStrictEqual(
      groups.map((g) => g.key),
      ["me", "person:Sam", "person:Ann", "unsigned"],
    );
    deepStrictEqual(groupByPerson([s("Sam", "idle", 1)], "Me").map((g) => g.key), ["person:Sam"]);
  });

  it("按身份键分，不按名字：同名不同人分开，小组名取最近一条上的显示名", () => {
    const a = s("a@x", "idle", 10);
    const b = s("b@x", "idle", 20);
    const renamed = { ...s("a@x", "idle", 30), author: { id: "a@x", name: "新名字" } };
    const groups = groupByPerson([a, b, { ...b, id: "b2", author: { ...who("b@x"), name: "显示名-a@x" } }, renamed], "me@x");
    deepStrictEqual(groups.map((g) => g.key), ["person:a@x", "person:b@x"]);
    const first = groups[0]?.who;
    strictEqual(first?.kind === "person" ? first.name : null, "新名字");
  });

  it("小组内（我的）：出错没看 > 在跑 > 跑完没看 > 其余，同档新的在前", () => {
    const unreadIds = new Set<string>();
    const list = [s("Me", "idle", 99), s("Me", "running", 10), s("Me", "failed", 5), s("Me", "waiting", 1), s("Me", "running", 20), s("Me", "waiting", 70)];
    for (const x of list.slice(2, 4)) unreadIds.add(x.id);
    const [group] = groupByPerson(list, "Me", (x) => unreadIds.has(x.id));
    deepStrictEqual(
      group?.sessions.map((x) => `${x.state}@${x.lastActiveAt}`),
      ["failed@5", "running@20", "running@10", "waiting@1", "idle@99", "waiting@70"],
    );
  });
});

const statesOf = (list: readonly RemoteSessionSummary[], me: string, unread: (x: RemoteSessionSummary) => boolean = () => false) =>
  aggregateRunStates(list.map((x) => remotePieState(x, me, unread(x))));

describe("一种颜色一个意思（与本地会话同一套）", () => {
  it("我的：在跑蓝；跑完没看绿、出错没看红；看过的不亮；绝不画橙（在等你）", () => {
    strictEqual(remotePieState(s("Me", "running", 1), "Me", false), "running");
    strictEqual(remotePieState(s("Me", "running", 1), "Me", true), "running");
    strictEqual(remotePieState(s("Me", "waiting", 1), "Me", true), "done");
    strictEqual(remotePieState(s("Me", "waiting", 1), "Me", false), null);
    strictEqual(remotePieState(s("Me", "failed", 1), "Me", true), "failed");
    strictEqual(remotePieState(s("Me", "failed", 1), "Me", false), null);
    strictEqual(remotePieState(s("Me", "idle", 1), "Me", true), null);
    for (const state of ["running", "waiting", "failed", "idle"] as const) {
      for (const unread of [true, false]) {
        for (const author of ["Me", "Sam", null]) notStrictEqual(remotePieState(s(author, state, 1), "Me", unread), "waiting");
      }
    }
  });

  it("别人的、未署名的照旧：在跑蓝、出错红、停下了不亮，没看过也一样", () => {
    for (const unread of [true, false]) {
      strictEqual(remotePieState(s("Sam", "running", 1), "Me", unread), "running");
      strictEqual(remotePieState(s("Sam", "failed", 1), "Me", unread), "failed");
      strictEqual(remotePieState(s("Sam", "waiting", 1), "Me", unread), null);
      strictEqual(remotePieState(s(null, "waiting", 1), "Me", unread), null);
      strictEqual(remotePieState(s(null, "failed", 1), "Me", unread), "failed");
    }
  });

  it("组头计数与行同一套：我的跑完没看进「跑完」档，看过的不进；别人停下了不进", () => {
    const done = s("Me", "waiting", 3);
    const read = s("Me", "waiting", 4);
    const failed = s("Me", "failed", 5);
    deepStrictEqual(statesOf([done, read, failed, s("Me", "running", 6), s("Sam", "waiting", 7)], "Me", (x) => x === done || x === failed), [
      { state: "failed", count: 1 },
      { state: "running", count: 1 },
      { state: "done", count: 1 },
    ]);
  });

  it("状态的说法：我的跑完了与本地同一句（没看 / 看过）；别人开的停下了等的是他；未署名的不说等谁", () => {
    strictEqual(remoteStateLabel(s("Me", "waiting", 1), "Me", en, true), en.rowStatus.unread);
    strictEqual(remoteStateLabel(s("Me", "waiting", 1), "Me", zh, false), zh.remote.stateDone);
    strictEqual(remoteStateLabel(s("Me", "failed", 1), "Me", en, true), en.rowStatus.unreadFailed);
    strictEqual(remoteStateLabel(s("Me", "failed", 1), "Me", en, false), en.remote.stateFailed);
    strictEqual(remoteStateLabel(s("Sam", "waiting", 1), "Me", zh), zh.remote.stateWaitingOther("显示名-Sam"));
    strictEqual(remoteStateLabel(s(null, "waiting", 1), "Me", en), en.remote.stateWaitingAnyone);
    strictEqual(remoteStateLabel(s("Sam", "running", 1), "Me", en), en.remote.stateRunning);
    strictEqual(remoteStateLabel(s("Sam", "failed", 1), "Me", en), en.remote.stateFailed);
    strictEqual(remoteStateLabel(s("Sam", "idle", 1), "Me", en), en.remote.stateIdle);
  });

  it("别人停下了不进计数、不算亮着，排在亮着的后面", () => {
    const list = [s("Sam", "waiting", 50), s("Sam", "running", 10), s("Sam", "failed", 5)];
    deepStrictEqual(statesOf(list, "Me"), [
      { state: "failed", count: 1 },
      { state: "running", count: 1 },
    ]);
    const [group] = groupByPerson(list, "Me");
    deepStrictEqual(group?.sessions.map((x) => x.lastActiveAt), [5, 10, 50]);
  });
});

describe("mirrorRowText：镜像行的标记、悬停提示、行尾时间（中英两份的原样）", () => {
  /** 本地时间构造：与运行机器的时区无关 */
  const at = (y: number, mo: number, d: number, h = 0, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime();
  const NOW = at(2026, 12, 19, 14, 50);
  const SAM: RemoteAuthor = { id: "sam", name: "Sam Lee" };
  const ME: RemoteAuthor = { id: "me", name: "Alex Lin" };
  function mirror(author: RemoteAuthor | null, syncedAt: number, ownerOnline: boolean): RemoteSessionSummary {
    return {
      host: "gpubox",
      dir: "/srv/p",
      id: "m1",
      title: "调参",
      author,
      state: "idle",
      lastActiveAt: at(2026, 12, 19, 14, 40),
      origin: { kind: "mirror", linkId: "lk-0123456789abcdef", syncedAt, ownerOnline, readable: true },
    };
  }

  it("悬停提示用整句的地点：英文有 on，中文是「在…上运行」；行尾标记仍是短的", () => {
    const online = (author: RemoteAuthor | null, t: typeof en) => mirrorRowText(mirror(author, NOW, true), "me", t.remote.stateIdle, NOW, t);
    deepStrictEqual(online(SAM, en), { marker: "Sam Lee's computer", tip: "Runs on Sam Lee's computer · read-only copy · Idle", age: "10m" });
    strictEqual(online(ME, en)?.tip, "Runs on your other computer · read-only copy · Idle");
    strictEqual(online(ME, en)?.marker, "Your other computer");
    strictEqual(online(null, en)?.tip, "Runs on its owner's computer · read-only copy · Idle");
    deepStrictEqual(online(SAM, zh), { marker: "Sam Lee 的电脑", tip: "在 Sam Lee 的电脑上运行 · 只读副本 · 空闲", age: "10 分钟" });
    strictEqual(online(ME, zh)?.tip, "在你的另一台电脑上运行 · 只读副本 · 空闲");
    strictEqual(online(null, zh)?.tip, "在主人自己的电脑上运行 · 只读副本 · 空闲");
  });

  it("主人不在线：sessionAgeLabel 的每种样子接「同步」都通顺（时长加「前」，昨天 / 日期不加）", () => {
    const cases: [number, string, string][] = [
      [NOW - 20_000, "synced now", "刚刚同步"],
      [at(2026, 12, 19, 14, 45), "synced 5m", "5 分钟前同步"],
      [at(2026, 12, 19, 11, 50), "synced 3h", "3 小时前同步"],
      [at(2026, 12, 18, 20, 0), "synced 1d", "昨天同步"],
      [at(2026, 12, 16, 9, 0), "synced 3d", "3 天前同步"],
      [at(2026, 12, 10, 9, 0), "synced 12-10", "12-10 同步"],
      [at(2025, 3, 2, 9, 0), "synced 2025-03-02", "2025-03-02 同步"],
    ];
    for (const [syncedAt, enAge, zhAge] of cases) {
      const e = mirrorRowText(mirror(SAM, syncedAt, false), "me", en.remote.stateIdle, NOW, en);
      const z = mirrorRowText(mirror(SAM, syncedAt, false), "me", zh.remote.stateIdle, NOW, zh);
      strictEqual(e?.age, enAge);
      strictEqual(z?.age, zhAge);
      strictEqual(e?.tip, `Runs on Sam Lee's computer · read-only copy · Idle\nOwner offline · ${enAge}`);
      strictEqual(z?.tip, `在 Sam Lee 的电脑上运行 · 只读副本 · 空闲\n主人不在线 · ${zhAge}`);
    }
  });

  it("不是镜像行回 null", () => {
    strictEqual(mirrorRowText(s("Sam", "idle", 1), "me", "", NOW, en), null);
  });
});

describe("主人归档了的副本（2026-12-19）", () => {
  const mirrorOf = (author: string, state: RemoteSessionState, at: number, archived: boolean, online = true): RemoteSessionSummary => ({
    ...s(author, state, at),
    origin: { kind: "mirror", linkId: "lk-0000000000000001", syncedAt: at, ownerOnline: online, readable: true, ...(archived ? { archived: true as const } : {}) },
  });

  it("不进普通行、不进条数与进度摘要；收在小组的 archived 里（新→旧）；只有归档副本的人照样出小组", () => {
    const live = mirrorOf("Sam", "idle", 50, false);
    const oldArchived = mirrorOf("Sam", "idle", 10, true);
    const newArchived = mirrorOf("Sam", "running", 30, true);
    const onlyArchived = mirrorOf("Ann", "idle", 5, true);
    const groups = groupByPerson([oldArchived, live, newArchived, onlyArchived], "Me");
    deepStrictEqual(groups.map((g) => g.key), ["person:Sam", "person:Ann"]);
    const [sam, ann] = groups;
    deepStrictEqual(sam?.sessions.map((x) => x.id), [live.id]);
    deepStrictEqual(sam?.archived.map((x) => x.id), [newArchived.id, oldArchived.id]);
    deepStrictEqual(ann?.sessions, []);
    deepStrictEqual(ann?.archived.map((x) => x.id), [onlyArchived.id]);
    deepStrictEqual(statesOf(sam?.sessions ?? [], "Me"), []);
    strictEqual(isArchivedMirror(newArchived), true);
    strictEqual(isArchivedMirror(live), false);
    strictEqual(isArchivedMirror(s("Sam", "idle", 1)), false, "互联电脑上的 Claude Code 会话没有归档这回事");
  });

  it("归档副本的行字同普通副本：主人不在线写「多久前同步」（中英）", () => {
    const now = new Date(2026, 11, 19, 15, 0).getTime();
    const row = { ...mirrorOf("Sam", "idle", now - 3 * 3_600_000, true, false), author: { id: "Sam", name: "Sam Lee" } };
    strictEqual(mirrorRowText(row, "Me", "Idle", now, en)?.age, "synced 3h");
    strictEqual(mirrorRowText(row, "Me", "空闲", now, zh)?.age, "3 小时前同步");
    strictEqual(mirrorRowText(row, "Me", "空闲", now, zh)?.marker, "Sam Lee 的电脑");
  });

  it("入口的字：Archived · N / 已归档 · N 条", () => {
    strictEqual(en.remoteMirror.archivedEntry(3), "Archived · 3");
    strictEqual(zh.remoteMirror.archivedEntry(3), "已归档 · 3 条");
    strictEqual(zh.remoteMirror.archivedEntry(1200), "已归档 · 1,200 条");
  });
});

describe("那台上有在却读不出的记录", () => {
  function ws(host: string, dir: string, records?: string[]): RemoteWorkspace {
    return {
      id: `ws-${dir}`,
      host,
      dir,
      name: dir,
      me: "Me",
      connection: { status: "online", syncedAt: 1 },
      sessions: [],
      notes: { items: [], truncated: false, people: [] },
      ...(records === undefined ? {} : { recordsUnreadable: records }),
    };
  }

  it("每台只说一次：说在它第一个带着这一项的工作区；读得出的（不带、或空）不说", () => {
    const a1 = ws("gpubox", "a1", ["~/.orbita-shared/agent/"]);
    const b1 = ws("labbox", "b1");
    const a2 = ws("gpubox", "a2", ["~/.orbita-shared/agent/"]);
    const c1 = ws("render", "c1", []);
    const first = recordsNoticeWorkspaces([a1, b1, a2, c1]);
    deepStrictEqual([a1, b1, a2, c1].map((w) => first.has(w)), [true, false, false, false]);
    strictEqual(recordsNoticeWorkspaces([b1, c1]).size, 0);
  });

  it("那一句：哪台、哪几份（全列，中文用顿号、英文用逗号）；读得出回 null", () => {
    const two = ws("gpubox", "a1", ["~/.claude/projects", "~/.orbita-shared/agent/"]);
    strictEqual(recordsLine(two, zh), "gpubox 上的 ~/.claude/projects、~/.orbita-shared/agent/ 读不出来，这台的会话可能没列全。");
    strictEqual(recordsLine(two, en), "~/.claude/projects, ~/.orbita-shared/agent/ on gpubox can't be read. Its sessions may not all be listed.");
    strictEqual(recordsLine(ws("主机", "a1", ["~/.orbita-shared/people.json"]), zh), "主机上的 ~/.orbita-shared/people.json 读不出来，这台的会话可能没列全。");
    strictEqual(recordsLine(ws("gpubox", "a1"), en), null);
  });

  it("侧栏（读源码）：只给 recordsNoticeWorkspaces 挑出的那个工作区；组头下、提示条的样式，没有按钮；没起名也说", () => {
    const sidebar = readSource(new URL("Sidebar.tsx", import.meta.url));
    ok(sidebar.includes("recordsNotice={snapshot !== \"loading\" && recordsNoticeWorkspaces(snapshot.workspaces).has(shared)}"));
    const at = sidebar.indexOf("{props.recordsNotice && (");
    ok(at > 0);
    const line = sidebar.slice(at, sidebar.indexOf("</p>", at));
    ok(line.includes('<p className="sidebar-move-note" role="status">'));
    ok(line.includes("{recordsLine(workspace, t)}"));
    ok(!line.includes("exit=") && !line.includes("Button") && !line.includes("onClick"));
    ok(sidebar.includes("|| props.staleNotice || props.recordsNotice) && ("), "the line is there even before a name is chosen");
  });
});

describe("连不上的互联电脑：旧名单的说明（2026-12-20）", () => {
  const HOUR = 60 * 60_000;
  function ws(host: string, dir: string, connection: RemoteWorkspace["connection"]): RemoteWorkspace {
    return { id: `ws-${dir}`, host, dir, name: dir, me: "Me", connection, sessions: [], notes: { items: [], truncated: false, people: [] } };
  }
  const offline = (syncedAt: number | null): RemoteWorkspace["connection"] => ({ status: "offline", triedAt: Date.now(), reason: "timeout", syncedAt });

  it("每台连不上的互联电脑只说一次：说在它在快照里的第一个工作区；在线的不说", () => {
    const a1 = ws("gpubox", "a1", offline(Date.now() - 2 * HOUR));
    const b1 = ws("labbox", "b1", { status: "online", syncedAt: Date.now() });
    const a2 = ws("gpubox", "a2", offline(Date.now() - 2 * HOUR));
    const c1 = ws("render", "c1", offline(Date.now() - HOUR));
    const c2 = ws("render", "c2", offline(Date.now() - HOUR));
    const first = staleNoticeWorkspaces([a1, b1, a2, c1, c2]);
    deepStrictEqual([a1, b1, a2, c1, c2].map((w) => first.has(w)), [true, false, false, true, false]);
    strictEqual(staleNoticeWorkspaces([b1]).size, 0);
  });

  it("那一句：连不上哪台、为什么、下面是多久前同步到的名单（EN 两句之间有空格；ZH 纯中文）；从没同步过另说；在线回 null", () => {
    const stale = ws("gpubox", "a1", offline(Date.now() - 2 * HOUR));
    strictEqual(staleLine(stale, en), "Can't reach gpubox: connection timed out. This is the list as last synced 2h ago.");
    strictEqual(staleLine(stale, zh), "连不上 gpubox：连接超时。下面是上次同步到的名单，同步于 2 小时前。");
    strictEqual(staleLine(ws("gpubox", "a1", offline(null)), en), "Can't reach gpubox: connection timed out. Never synced.");
    strictEqual(staleLine(ws("gpubox", "a1", { status: "online", syncedAt: Date.now() }), en), null);
  });

  it("多久前：侧栏与同伴面板同一个说法（都来自 connection.syncedAt，同伴面板那句见 teammates.test.ts）；在线 / 没同步过回 null", () => {
    const stale = ws("gpubox", "a1", offline(Date.now() - 2 * HOUR));
    strictEqual(staleAge(stale, en), "2h ago");
    strictEqual(staleAge(ws("gpubox", "a1", offline(null)), en), null);
    strictEqual(staleAge(ws("gpubox", "a1", { status: "online", syncedAt: 1 }), en), null);
  });
});

describe("sectionNoteStays：节顶那一句只回答一次点击", () => {
  function ws(host: string, status: "online" | "offline"): RemoteWorkspace {
    const connection: RemoteWorkspace["connection"] =
      status === "online" ? { status, syncedAt: 1 } : { status, triedAt: 2, reason: "timeout", syncedAt: 1 };
    return { id: `ws-${host}`, host, dir: `/srv/${host}`, name: host, me: "Me", connection, sessions: [], notes: { items: [], truncated: false, people: [] } };
  }
  const refused = { text: "连不上 gpubox，现在没法在上面新开会话。", host: "gpubox", nav: "nav-1" };

  it("连不上时点了新开：那台还连不上、主区没换 → 留着", () => {
    strictEqual(sectionNoteStays(refused, [ws("gpubox", "offline"), ws("labbox", "online")], "nav-1"), true);
  });
  it("那台连上了 → 收起（别的互联电脑在线不算）", () => {
    strictEqual(sectionNoteStays(refused, [ws("gpubox", "online")], "nav-1"), false);
    strictEqual(sectionNoteStays(refused, [ws("gpubox", "offline"), ws("labbox", "online")], "nav-1"), true);
  });
  it("用户去看别的了（打开会话 / 留言 / 设置：主区指纹变了）→ 收起；不论因不因为连不上", () => {
    strictEqual(sectionNoteStays(refused, [ws("gpubox", "offline")], "nav-2"), false);
    strictEqual(sectionNoteStays({ ...refused, host: null }, [ws("gpubox", "offline")], "nav-2"), false);
  });
  it("不是因为连不上的（新建失败等）：主区没换就留着，不看连接；快照还在读时不凭它收", () => {
    strictEqual(sectionNoteStays({ ...refused, host: null }, [ws("gpubox", "online")], "nav-1"), true);
    strictEqual(sectionNoteStays(refused, null, "nav-1"), true);
  });
});

describe("sectionNavKey：去做别的了（新任务也算）", () => {
  type View = Parameters<typeof sectionNavKey>[0];
  const home: View = { overlay: null, remoteChat: null, teammates: null, local: null, files: null, newTask: 0 };
  const refused = (nav: string) => ({ text: "连不上 gpubox，现在没法在上面新开会话。", host: "gpubox", nav });
  const offline: RemoteWorkspace[] = [
    {
      id: "ws-g",
      host: "gpubox",
      dir: "/srv/g",
      name: "g",
      me: "Me",
      connection: { status: "offline", triedAt: 2, reason: "timeout", syncedAt: 1 },
      sessions: [],
      notes: { items: [], truncated: false, people: [] },
    },
  ];
  const stays = (from: View, to: View): boolean => sectionNoteStays(refused(sectionNavKey(from)), offline, sectionNavKey(to));

  it("什么都没换：留着", () => {
    strictEqual(stays(home, { ...home }), true);
  });
  it("点新任务（哪怕本来就在首页、别的都没变）、从远程会话 / 开着同伴面板时点新任务：收起", () => {
    strictEqual(stays(home, { ...home, newTask: 1 }), false);
    strictEqual(stays({ ...home, remoteChat: "s1" }, { ...home, newTask: 1 }), false);
    strictEqual(stays({ ...home, teammates: { host: "gpubox", workspaceId: "ws-g" } }, { ...home, newTask: 1 }), false);
  });
  it("连不上时点了「+」被拒、接着点侧栏「队友」一行打开同伴面板：那一句收起（同伴面板开着哪个工作区在指纹里）", () => {
    const page = { ...home, teammates: { host: "gpubox", workspaceId: "ws-g" } };
    strictEqual(stays(home, page), false);
    strictEqual(stays(page, { ...page }), true, "同伴面板一直开着、别的没换：留着");
    strictEqual(stays(page, { ...home, teammates: { host: "gpubox", workspaceId: "ws-other" } }), false, "同伴面板换到另一个工作区");
  });
  it("打开会话 / 同伴面板（侧栏「队友」一行）/ 设置 / 文件：收起", () => {
    strictEqual(stays(home, { ...home, remoteChat: "s1" }), false);
    strictEqual(stays(home, { ...home, teammates: { host: "gpubox", workspaceId: "ws-g" } }), false);
    strictEqual(stays(home, { ...home, overlay: "settings" }), false);
    strictEqual(stays(home, { ...home, local: "l1" }), false);
    strictEqual(stays(home, { ...home, files: { mode: "browse", workspaceId: "w" } }), false);
  });
});

describe("sidebarActive：侧栏只亮主区放着的那一行（2026-12-24）", () => {
  type View = Parameters<typeof sidebarActive>[0];
  const lit = (view: View): number => Object.values(sidebarActive(view)).filter((value) => value !== null).length;

  it("开着我的远程会话：只亮那一行", () => {
    deepStrictEqual(sidebarActive({ overlay: null, remoteChat: "s-mine", local: "l1" }), { local: null, remote: "s-mine" });
  });
  it("回到本地会话：亮它，共享工作区节里一行都不亮（同伴面板开在右栏，不占主区，「队友」一行不亮）", () => {
    deepStrictEqual(sidebarActive({ overlay: null, remoteChat: null, local: "l1" }), { local: "l1", remote: null });
    deepStrictEqual(sidebarActive({ overlay: null, remoteChat: null, local: null }), { local: null, remote: null });
  });
  it("盖着设置 / 周看板：谁都不亮", () => {
    for (const overlay of ["settings", "board"]) {
      deepStrictEqual(sidebarActive({ overlay, remoteChat: "s-mine", local: "l1" }), { local: null, remote: null });
    }
  });
  it("任何组合都至多亮一行", () => {
    for (const overlay of [null, "settings"])
      for (const remoteChat of [null, "s1"])
        for (const local of [null, "l1"]) strictEqual(lit({ overlay, remoteChat, local }) <= 1, true, JSON.stringify({ overlay, remoteChat, local }));
  });
});
