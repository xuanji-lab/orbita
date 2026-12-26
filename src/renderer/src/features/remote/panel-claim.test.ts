import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteChatTarget } from "./remote-chat.ts";
import { reviewPanelTargetOf } from "../review/remote-review-panel.ts";
import { NO_PANEL_CLAIM, claimOf, nextPanelClaim, releasePanelClaim, remoteTurnEnded, showsBackToLocal, startPanelClaim, type ClaimablePanel, type ClaimStart, type PanelClaimState } from "./panel-claim.ts";

const chat = (over: Partial<RemoteChatTarget> = {}): RemoteChatTarget => ({
  host: "gpubox",
  dir: "/srv/gen",
  sessionId: "11111111-1111-4111-8111-111111111111",
  isNew: false,
  title: "t",
  workspaceName: "生成模型",
  me: "me",
  fixture: false,
  ...over,
});

const sam = chat({ sessionId: "22222222-2222-4222-8222-222222222222", notMine: { kind: "person", name: "Sam" } });
const kai = chat({ sessionId: "44444444-4444-4444-8444-444444444444", notMine: { kind: "person", name: "Kai" } });
const samMirror = chat({ sessionId: "33333333-3333-4333-8333-333333333333", mirror: { linkId: "lk-0123456789abcdef", owner: "Sam", mine: false, readable: true, ownerOnline: true, syncedAt: 1 } });
const LOCAL = "local-session";

/**
 * 一步一步走：show = 面板因为别的原因换了（按会话记着的、程序打开的、收起）；press = 人在右栏点了审查改动或文件；
 * front = 右栏前面那条换了；main = 主对话区换了会话（linked = 换成互联电脑上的会话）；release = 按了「看本机的…」
 */
type Step =
  | readonly ["show", string | null]
  | readonly ["press", ClaimablePanel]
  | readonly ["front", RemoteChatTarget | null]
  | readonly ["main", string, boolean?]
  | "release";

function walk(steps: readonly Step[]): PanelClaimState {
  let state: PanelClaimState = NO_PANEL_CLAIM;
  let main = LOCAL;
  let linked = false;
  let panel: string | null = null;
  let front: RemoteChatTarget | null = null;
  const render = (): void => {
    state = nextPanelClaim(state, panel, main);
  };
  for (const step of steps) {
    if (step === "release") state = releasePanelClaim(state);
    else if (step[0] === "show") panel = step[1];
    else if (step[0] === "front") front = step[1];
    else if (step[0] === "main") {
      main = step[1];
      linked = step[2] === true;
    } else {
      state = startPanelClaim(state, step[1], { shown: panel, main, mainLinked: linked, front });
      panel = step[1];
    }
    render();
  }
  return state;
}

describe("startPanelClaim：只有人的动作才开始借", () => {
  const at = (over: Partial<ClaimStart> = {}): ClaimStart => ({ shown: "drawer", main: LOCAL, mainLinked: false, front: sam, ...over });
  test("右栏显示着、前面是队友的会话、主对话区不是互联会话：借，记着面板与那条会话", () => {
    for (const panel of ["review", "files"] as const) {
      assert.deepEqual(startPanelClaim(NO_PANEL_CLAIM, panel, at()), { panel: "drawer", main: LOCAL, claim: { panel, target: sam } });
    }
  });
  test("前面是副本、没有前面那条、显示的不是右栏、主对话区是互联会话：不借，原样返回", () => {
    for (const refused of [at({ front: samMirror }), at({ front: null }), at({ shown: "terminal" }), at({ shown: null }), at({ mainLinked: true })]) {
      assert.equal(startPanelClaim(NO_PANEL_CLAIM, "files", refused), NO_PANEL_CLAIM);
    }
  });
});

for (const panel of ["review", "files"] as const satisfies readonly ClaimablePanel[]) {
  const other: ClaimablePanel = panel === "review" ? "files" : "review";

  describe(`队友的标签借走「${panel}」`, () => {
    test("从队友的标签按下：借走，记着是哪块面板、哪条会话", () => {
      const state = walk([["show", "drawer"], ["front", sam], ["press", panel]]);
      assert.deepEqual(state.claim, { panel, target: sam });
      assert.equal(claimOf(state, panel), sam);
      assert.equal(claimOf(state, other), null);
    });

    test("换到别的面板（包括另一块能借的）、收起右栏、主对话区换会话、按「看本机的…」：借期结束", () => {
      const claimed: Step[] = [["show", "drawer"], ["front", sam], ["press", panel]];
      for (const end of [["show", other], ["show", "teammates"], ["show", null], ["main", "another-session"], "release"] as const) {
        assert.equal(walk([...claimed, end]).claim, null, String(end));
      }
      assert.equal(walk([...claimed, ["show", "drawer"], ["show", panel]]).claim, null, "回到面板但没按：不借");
      const released = walk([...claimed, "release"]);
      assert.equal(released.panel, panel);
      assert.equal(releasePanelClaim(released), released);
    });

    test("面板一直显示着：借期持续、同一个对象；回到标签再按：重新借，换了标签借的是新那条", () => {
      const same = walk([["show", "drawer"], ["front", sam], ["press", panel]]);
      assert.equal(nextPanelClaim(same, panel, LOCAL), same);
      assert.equal(claimOf(walk([["show", "drawer"], ["front", sam], ["press", panel], ["show", "drawer"], ["press", panel]]), panel), sam);
      assert.equal(claimOf(walk([["show", "drawer"], ["front", sam], ["press", panel], ["show", "drawer"], ["front", kai], ["press", panel]]), panel), kai);
    });

    test("主对话区换到另一条本机会话、右栏仍是那条标签：这时按就借它", () => {
      assert.equal(claimOf(walk([["show", "drawer"], ["front", sam], ["main", "session-a"], ["press", panel]]), panel), sam);
    });

    test("主对话区换到另一条本机会话、那条会话记着的面板就是它：本机的，不借", () => {
      assert.equal(walk([["show", "drawer"], ["front", sam], ["main", "session-a"], ["show", panel]]).claim, null);
      assert.equal(walk([["show", "drawer"], ["front", sam], ["main", "session-a"]]).claim, null);
    });

    test("借着时换到别的会话再换回来：借期随换会话结束，不会自己回来", () => {
      const back = walk([["show", "drawer"], ["front", sam], ["press", panel], ["main", "session-b"], ["show", "drawer"], ["main", LOCAL], ["show", panel]]);
      assert.equal(back.claim, null);
    });

    test("前面是副本、没有前面那条、主对话区是互联会话：按了也不借", () => {
      assert.equal(walk([["show", "drawer"], ["front", samMirror], ["press", panel]]).claim, null);
      assert.equal(walk([["show", "drawer"], ["press", panel]]).claim, null);
      assert.equal(walk([["show", "drawer"], ["front", sam], ["main", "linked", true], ["press", panel]]).claim, null);
    });
  });
}

describe("主对话区的互联会话永远赢", () => {
  test("审查改动：主对话区是我的互联会话时看它，不看借着的", () => {
    const state = walk([["show", "drawer"], ["front", sam], ["press", "review"]]);
    assert.equal(reviewPanelTargetOf(chat(), claimOf(state, "review")).kind, "remote");
    assert.deepEqual(reviewPanelTargetOf(null, claimOf(state, "review")), {
      kind: "remote",
      target: { host: sam.host, dir: sam.dir, workspaceName: sam.workspaceName, sessionId: sam.sessionId },
    });
  });
});

describe("「看本机的改动 / 文件」", () => {
  test("只在借期里、主对话区是本机会话时出现", () => {
    assert.equal(showsBackToLocal(null, LOCAL, sam), true);
    assert.equal(showsBackToLocal(null, LOCAL, null), false);
    assert.equal(showsBackToLocal(null, null, sam), false);
    assert.equal(showsBackToLocal(chat(), LOCAL, sam), false);
    assert.equal(showsBackToLocal(null, LOCAL, samMirror), false);
  });
});

describe("一轮做完", () => {
  test("跑着 / 等着 → 停下 / 失败才算", () => {
    assert.equal(remoteTurnEnded("running", "idle"), true);
    assert.equal(remoteTurnEnded("waiting", "failed"), true);
    assert.equal(remoteTurnEnded("running", "failed"), true);
    assert.equal(remoteTurnEnded("waiting", "idle"), true);
    assert.equal(remoteTurnEnded("running", "running"), false);
    assert.equal(remoteTurnEnded("running", "waiting"), false);
    assert.equal(remoteTurnEnded("idle", "idle"), false);
    assert.equal(remoteTurnEnded(null, "idle"), false);
    assert.equal(remoteTurnEnded("idle", "running"), false);
    assert.equal(remoteTurnEnded("running", null), false);
  });
});
