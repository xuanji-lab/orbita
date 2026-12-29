import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { readSource } from "../../../shared/source-text.test-util.ts";
import type { RemoteNote } from "@shared/remote-notes";
import type { RemoteSessionState, RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import {
  activeKeyOf,
  activeSideOf,
  followedSide,
  linkedMarks,
  claimReveal,
  nextOpened,
  openedSince,
  sideChangeOrigin,
  localMarks,
  looseCardKey,
  looseCards,
  myRunStates,
  parseSide,
  parseTeamFolds,
  setTeamFolded,
  shownSide,
  teamCardKey,
  teamCardsOn,
  TEAM_FOLDS_LIMIT,
} from "./sidebar-interconnect.ts";

const ME = "me";

let seq = 0;
function s(author: string | null, state: RemoteSessionState, extra: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  seq += 1;
  return { host: "gpubox", dir: "/srv/p", id: `s${seq}`, title: `t${seq}`, author: author === null ? null : { id: author, name: author }, state, lastActiveAt: seq, ...extra };
}

function note(to: string, seen = false): RemoteNote {
  seq += 1;
  return { id: seq.toString(16).padStart(16, "0"), text: "x", at: seq, about: null, state: "open", doneBy: null, doneAt: null, seen, from: { id: "sam", name: "Sam" }, to: { id: to, name: to } };
}

function ws(id: string, sessions: RemoteSessionSummary[], notes: RemoteNote[] = [], me: string | null = ME, host = "gpubox"): RemoteWorkspace {
  return { id, host, dir: `/srv/${id}`, name: id, me, connection: { status: "online", syncedAt: 1 }, sessions, notes: { items: notes, truncated: false, people: [] } };
}

const never = (): boolean => false;

describe("teamCardsOn：互联关着或没有团队时什么都不变", () => {
  it("开着且至少一个团队才有卡片与切换", () => {
    strictEqual(teamCardsOn({ interconnectOn: true, teamCount: 1 }), true);
    strictEqual(teamCardsOn({ interconnectOn: true, teamCount: 3 }), true);
  });
  it("没有团队 / 互联关着：都没有", () => {
    strictEqual(teamCardsOn({ interconnectOn: true, teamCount: 0 }), false);
    strictEqual(teamCardsOn({ interconnectOn: false, teamCount: 2 }), false);
  });
});

describe("shownSide：分开看时显示哪一边", () => {
  it("排在一起：不分边", () => {
    strictEqual(shownSide({ layout: "together", cardsOn: true, stored: "linked", active: "linked" }), null);
  });
  it("没有团队或互联关着：分开看也不分边", () => {
    strictEqual(shownSide({ layout: "apart", cardsOn: false, stored: "linked", active: "linked" }), null);
  });
  it("记着的一边优先，不看主区开着什么", () => {
    strictEqual(shownSide({ layout: "apart", cardsOn: true, stored: "linked", active: "local" }), "linked");
    strictEqual(shownSide({ layout: "apart", cardsOn: true, stored: "local", active: "linked" }), "local");
  });
  it("没记过：主区开着的那条在哪一边就显示哪一边", () => {
    strictEqual(shownSide({ layout: "apart", cardsOn: true, stored: null, active: "linked" }), "linked");
    strictEqual(shownSide({ layout: "apart", cardsOn: true, stored: null, active: "local" }), "local");
  });
  it("没记过、什么都没开：本机", () => {
    strictEqual(shownSide({ layout: "apart", cardsOn: true, stored: null, active: null }), "local");
  });
});

describe("activeSideOf / activeKeyOf：主区放着的会话在哪一边", () => {
  it("远程会话在互联；本地会话在本机；什么都没开是 null", () => {
    strictEqual(activeSideOf({ remote: "r1", local: null }), "linked");
    strictEqual(activeSideOf({ remote: null, local: "l1" }), "local");
    strictEqual(activeSideOf({ remote: null, local: null }), null);
  });
  it("主区开着远程会话时它说了算（本地那条只是记着）", () => {
    strictEqual(activeSideOf({ remote: "r1", local: "l1" }), "linked");
  });
  it("身份按种类分开：同一个 id 的远程与本地不算同一条", () => {
    strictEqual(activeKeyOf({ remote: "x", local: null }), "remote:x");
    strictEqual(activeKeyOf({ remote: null, local: "x" }), "local:x");
    strictEqual(activeKeyOf({ remote: null, local: null }), null);
  });
});

describe("followedSide：主区换到另一边的一条时跟过去", () => {
  it("换到另一边的一条：切过去", () => {
    strictEqual(followedSide("local:a", "remote:b", "linked", "local", "list"), "linked");
    strictEqual(followedSide("remote:b", "local:a", "local", "linked", "list"), "local");
    strictEqual(followedSide(null, "remote:b", "linked", "local", "list"), "linked");
  });
  it("同一边的、没换的、换到什么都没开：不动", () => {
    strictEqual(followedSide("local:a", "local:c", "local", "local", "list"), null);
    strictEqual(followedSide("remote:b", "remote:b", "linked", "local", "list"), null);
    strictEqual(followedSide("remote:b", null, null, "linked", "list"), null);
  });
  it("第一次看到（启动）不盖掉记着的一边；不分边时不动", () => {
    strictEqual(followedSide(undefined, "local:a", "local", "linked", "list"), null);
    strictEqual(followedSide("local:a", "remote:b", "linked", null, "list"), null);
  });
  it("别的页签换的条（聊天页签开聊天、编排页签开会话、设置盖着）：记着的一边不动；聊天里点链接要一条任务：照样跟", () => {
    strictEqual(followedSide("remote:b", "local:a", "local", "linked", "elsewhere"), null);
    strictEqual(followedSide("remote:b", "local:a", "local", "linked", "link"), "local");
    strictEqual(sideChangeOrigin({ overlay: false, appMode: "chat", openedKind: "chat" }), "elsewhere");
    strictEqual(sideChangeOrigin({ overlay: false, appMode: "orchestrate", openedKind: "task" }), "elsewhere");
    strictEqual(sideChangeOrigin({ overlay: false, appMode: "chat", openedKind: "task" }), "link");
    strictEqual(sideChangeOrigin({ overlay: false, appMode: "chat", openedKind: null }), "link");
    strictEqual(sideChangeOrigin({ overlay: false, appMode: "agent", openedKind: "task" }), "list");
    strictEqual(sideChangeOrigin({ overlay: true, appMode: "agent", openedKind: "task" }), "elsewhere");
  });
});

describe("claimReveal：卡片与共享节问「此刻替人展开吗」的同一处", () => {
  it("卡片重挂（进设置再回、切边）：号没变，装着那条、收着，也不展开", () => {
    const book = new Map<string, number>();
    strictEqual(claimReveal(book, "team:a", { opened: 2, firstMount: "keep", needed: true }), true);
    strictEqual(claimReveal(book, "team:a", { opened: 2, firstMount: "keep", needed: true }), false);
    strictEqual(claimReveal(book, "team:a", { opened: 2, firstMount: "keep", needed: true }), false);
  });
  it("启动时恢复的那条（号 0）不展开落盘收着的卡片；共享节第一次挂上照办", () => {
    strictEqual(claimReveal(new Map(), "team:a", { opened: 0, firstMount: "keep", needed: true }), false);
    strictEqual(claimReveal(new Map(), "shared-section", { opened: 0, firstMount: "reveal", needed: true }), true);
  });
  it("真打开了一条：这里装着且收着才展开；不装着、已展开的不动，但号照样认领掉", () => {
    const book = new Map<string, number>([["team:a", 1]]);
    strictEqual(claimReveal(book, "team:a", { opened: 2, firstMount: "keep", needed: false }), false);
    strictEqual(book.get("team:a"), 2);
    strictEqual(claimReveal(book, "team:a", { opened: 2, firstMount: "keep", needed: true }), false, "认领过的号不再补展开");
    strictEqual(claimReveal(book, "team:a", { opened: 3, firstMount: "keep", needed: true }), true);
  });
  it("各处各记各的号：一张卡片认领了，另一张、共享节照样能展开", () => {
    const book = new Map<string, number>();
    claimReveal(book, "team:a", { opened: 1, firstMount: "keep", needed: true });
    strictEqual(claimReveal(book, "team:b", { opened: 1, firstMount: "keep", needed: true }), true);
    strictEqual(claimReveal(book, "shared-section", { opened: 1, firstMount: "reveal", needed: true }), true);
  });
});

describe("openedSince / nextOpened：重挂不算打开，收起的卡片与节照旧收着", () => {
  it("换到另一条才记一个号；换成「没开」、原样不变都不记", () => {
    const start = { id: null, opened: 0 };
    const a = nextOpened(start, "a");
    deepStrictEqual(a, { id: "a", opened: 1 });
    strictEqual(nextOpened(a, "a"), a);
    deepStrictEqual(nextOpened(a, null), { id: null, opened: 1 });
    deepStrictEqual(nextOpened(nextOpened(a, null), "a"), { id: "a", opened: 2 });
  });
  it("认领过的号没变（进设置再回、切边重挂）：不展开", () => {
    strictEqual(openedSince(3, 3, "keep"), false);
    strictEqual(openedSince(3, 3, "reveal"), false);
  });
  it("号比认领过的新：展开", () => {
    strictEqual(openedSince(3, 4, "keep"), true);
  });
  it("没认领过：落盘的卡片只认本次启动后真打开过的；不落盘的节第一次挂上就照办", () => {
    strictEqual(openedSince(undefined, 0, "keep"), false);
    strictEqual(openedSince(undefined, 2, "keep"), true);
    strictEqual(openedSince(undefined, 0, "reveal"), true);
  });
});

describe("parseSide", () => {
  it("只认两个值", () => {
    strictEqual(parseSide("local"), "local");
    strictEqual(parseSide("linked"), "linked");
    strictEqual(parseSide(null), null);
    strictEqual(parseSide("both"), null);
  });
});

describe("myRunStates / linkedMarks：收起的卡片与「互联」一段汇总什么", () => {
  it("只数我的、不数我归档了的副本；别人在跑的不进", () => {
    const w = ws("w1", [s(ME, "running"), s("sam", "running"), s(ME, "running", { origin: { linkId: "l", archived: true } } as Partial<RemoteSessionSummary>), s(ME, "idle")]);
    deepStrictEqual(myRunStates(w, never), ["running", null]);
  });
  it("还没起名的工作区什么都不数", () => {
    deepStrictEqual(myRunStates(ws("w1", [s(ME, "running")], [], null), never), []);
  });
  it("跨工作区按同一个顺序合计；跑完没看的算进去；留言数相加", () => {
    const a = ws("a", [s(ME, "running"), s(ME, "failed")], [note(ME), note(ME, true)]);
    const b = ws("b", [s(ME, "running"), s(ME, "waiting")], [note(ME), note("sam")]);
    const marks = linkedMarks([a, b], () => true);
    deepStrictEqual(marks.runs, [
      { state: "failed", count: 1 },
      { state: "running", count: 2 },
      { state: "done", count: 1 },
    ]);
    strictEqual(marks.notes, 2);
  });
  it("看过的不亮：只剩在跑", () => {
    const a = ws("a", [s(ME, "running"), s(ME, "failed"), s(ME, "waiting")]);
    deepStrictEqual(linkedMarks([a], never).runs, [{ state: "running", count: 1 }]);
  });
  it("没有动静：空，留言 0", () => {
    deepStrictEqual(linkedMarks([ws("a", [s(ME, "idle")])], never), { runs: [], notes: 0 });
  });
  it("本机一段：同收起的工作区组头", () => {
    deepStrictEqual(localMarks(["running", null, "waiting", "running"]), [
      { state: "waiting", count: 1 },
      { state: "running", count: 2 },
    ]);
    deepStrictEqual(localMarks([null, null]), []);
  });
});

describe("looseCards：不属于任何团队的互联电脑每台一张卡片", () => {
  it("按主机分，先后照快照", () => {
    const cards = looseCards([ws("a", [], [], ME, "labbox"), ws("b", [], [], ME, "gpubox"), ws("c", [], [], ME, "labbox")]);
    deepStrictEqual(
      cards.map((card) => [card.host, card.workspaces.map((w) => w.id)]),
      [
        ["labbox", ["a", "c"]],
        ["gpubox", ["b"]],
      ],
    );
  });
});

describe("团队卡片的开合记忆", () => {
  it("每个团队各记各的：收一个不影响另一个", () => {
    const one = setTeamFolded([], teamCardKey("tm-a"), true);
    const two = setTeamFolded(one, teamCardKey("tm-b"), true);
    deepStrictEqual(two, ["team:tm-a", "team:tm-b"]);
    deepStrictEqual(setTeamFolded(two, teamCardKey("tm-a"), false), ["team:tm-b"]);
  });
  it("写出去再读回来是同一份（重启之后还记得）", () => {
    const folds = setTeamFolded(setTeamFolded([], teamCardKey("tm-a"), true), looseCardKey("labbox"), true);
    deepStrictEqual(parseTeamFolds(JSON.stringify(folds)), ["team:tm-a", "host:labbox"]);
  });
  it("重复收起不重复记", () => {
    deepStrictEqual(setTeamFolded(["team:tm-a"], "team:tm-a", true), ["team:tm-a"]);
  });
  it("坏的读成空；只留字符串", () => {
    deepStrictEqual(parseTeamFolds(null), []);
    deepStrictEqual(parseTeamFolds("{"), []);
    deepStrictEqual(parseTeamFolds('{"a":1}'), []);
    deepStrictEqual(parseTeamFolds('["team:x", 3, "", null]'), ["team:x"]);
  });
  it("有上限：丢最早收的", () => {
    let folds: string[] = [];
    for (let i = 0; i < TEAM_FOLDS_LIMIT + 5; i += 1) folds = setTeamFolded(folds, `team:${i}`, true);
    strictEqual(folds.length, TEAM_FOLDS_LIMIT);
    strictEqual(folds[0], "team:5");
  });
});

describe("侧栏接线（读源码）：收起的记忆、记着的一边、多选", () => {
  const sidebar = readSource(new URL("./Sidebar.tsx", import.meta.url));
  const between = (from: string, to: string): string => sidebar.slice(sidebar.indexOf(from), sidebar.indexOf(to, sidebar.indexOf(from)));
  it("团队卡片：展开只认打开号（openedSince，keep），认领号记在组件外，重挂不算打开", () => {
    const card = between("function LinkedCard(", "\n}\n");
    ok(card.includes('if (claimReveal(revealedOpen, props.cardKey, { opened: props.opened, firstMount: "keep", needed: holdsActive && folded })) setFolded(false);'));
    strictEqual([...card.matchAll(/setFolded\(false\)/g)].length, 1, "卡片里又多了一处不问 claimReveal 的展开");
    ok(card.includes("}, [props.opened]);"));
    ok(!card.includes("}, [props.activeRemote]);"), "又按「打开的是哪条」在挂上时展开");
    ok(sidebar.includes("const revealedOpen = new Map<string, number>();"));
    ok(!/function LinkedCard[\s\S]*?useRef<.*revealed/.test(card));
  });
  it("共享节：同一套打开号（reveal），重挂不再把用户折上的节与组打开", () => {
    const section = between("function SharedSection(", "\nfunction ");
    ok(section.includes('claimReveal(revealedOpen, SHARED_SECTION_FOLD_KEY, { opened: props.opened, firstMount: "reveal", needed: workspace !== undefined })'));
    ok(section.includes("if (!reveal || workspace === undefined || activeId === null) return undefined;"));
    ok(section.includes("}, [activeId, props.opened]);"), "共享节的展开不再跟着打开号");
    const effect = section.slice(section.indexOf("const workspace = snapshot ==="), section.indexOf("}, [activeId, props.opened]);"));
    ok(effect.indexOf("if (!reveal") < effect.indexOf("onGroups("), "展开要排在 claimReveal 的判定之后");
  });
  it("本机工作区组：认主区真正放着的那条，不认被设置盖住时清空的高亮", () => {
    ok(sidebar.includes("const openedLocal = session.sessionId ?? session.opened?.id ?? null;"));
    ok(sidebar.includes("const openedLocalWorkspace = session.sessions.find((m) => m.id === openedLocal)?.workspaceId ?? null;"));
    ok(
      sidebar.includes(`  useEffect(() => {
    if (openedLocalWorkspace === null) return;
    setGroups((current) => unfoldGroup(current, foldKeyForWorkspace(openedLocalWorkspace)));
  }, [openedLocal, openedLocalWorkspace]);`),
      "本机工作区组的展开又认回了高亮（openId / openWorkspaceId）",
    );
    strictEqual([...sidebar.matchAll(/unfoldGroup\(current, foldKeyForWorkspace\(openWorkspaceId\)\)/g)].length, 0);
    ok(!sidebar.includes("}, [openId, openWorkspaceId]);"));
  });
  it("打开号由一直挂着的 Sidebar 记（nextOpened），传给共享节与每张卡片", () => {
    ok(sidebar.includes("if (remoteOpened.id !== props.remoteChat.activeId) setRemoteOpened(nextOpened(remoteOpened, props.remoteChat.activeId));"));
    ok(sidebar.includes("opened={remoteOpened.opened}"));
    strictEqual([...sidebar.matchAll(/opened=\{props\.opened\}/g)].length, 3);
  });
  it("记着的一边只有两处写：切换上的点击（onSide），与跟着主区换条（followedSide，带上换条从哪儿来）", () => {
    strictEqual([...sidebar.matchAll(/setStoredSide\b/g)].length, 3, "多了一处写记着的一边的地方");
    ok(sidebar.includes("onSide={setStoredSide}"));
    ok(sidebar.includes("followedSide(seenActiveKey.current, activeKey, activeSide, side, sideOrigin)"));
    ok(sidebar.includes("const sideOrigin = sideChangeOrigin({"));
    ok(sidebar.includes("appMode: props.appMode,"));
    ok(sidebar.includes("overlay: overlayOpen,"));
  });
  it("切到另一边：多选与勾选态结束", () => {
    const block = between("const [selectionSide, setSelectionSide] = useState(side);", "\n  }\n");
    for (const line of ["setSelection(EMPTY_SELECTION);", "setMoveNote(null);", "setCheckFor(null);", "setSelectionSide(side);"]) ok(block.includes(line), line);
    ok(block.includes("if (selectionSide !== side) {"));
  });
});
