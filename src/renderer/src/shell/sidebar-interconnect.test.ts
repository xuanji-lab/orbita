import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteNote } from "@shared/remote-notes";
import type { RemoteSessionState, RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import {
  activeKeyOf,
  activeSideOf,
  followedSide,
  linkedMarks,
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
    strictEqual(followedSide("local:a", "remote:b", "linked", "local"), "linked");
    strictEqual(followedSide("remote:b", "local:a", "local", "linked"), "local");
    strictEqual(followedSide(null, "remote:b", "linked", "local"), "linked");
  });
  it("同一边的、没换的、换到什么都没开：不动", () => {
    strictEqual(followedSide("local:a", "local:c", "local", "local"), null);
    strictEqual(followedSide("remote:b", "remote:b", "linked", "local"), null);
    strictEqual(followedSide("remote:b", null, null, "linked"), null);
  });
  it("第一次看到（启动）不盖掉记着的一边；不分边时不动", () => {
    strictEqual(followedSide(undefined, "local:a", "local", "linked"), null);
    strictEqual(followedSide("local:a", "remote:b", "linked", null), null);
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
