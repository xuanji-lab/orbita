import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteChatTarget } from "./remote-chat.ts";
import { reviewPanelTargetOf } from "../review/remote-review-panel.ts";
import { NO_PANEL_CLAIM, claimOf, nextPanelClaim, releasePanelClaim, remoteTurnEnded, showsBackToLocal, type ClaimablePanel, type PanelClaimState } from "./panel-claim.ts";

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

type Step = readonly [string | null, RemoteChatTarget | null] | "release" | readonly ["main", string];

function walk(steps: readonly Step[]): PanelClaimState {
  let state: PanelClaimState = NO_PANEL_CLAIM;
  let main = LOCAL;
  let panel: string | null = null;
  for (const step of steps) {
    if (step === "release") state = releasePanelClaim(state);
    else if (step[0] === "main") {
      main = step[1] as string;
      state = nextPanelClaim(state, panel, main, null);
    } else {
      panel = step[0];
      state = nextPanelClaim(state, panel, main, step[1] as RemoteChatTarget | null);
    }
  }
  return state;
}

for (const panel of ["review", "files"] as const satisfies readonly ClaimablePanel[]) {
  const other: ClaimablePanel = panel === "review" ? "files" : "review";

  describe(`队友的标签借走「${panel}」`, () => {
    test("从队友的标签直接点：借走，记着是哪块面板、哪条会话", () => {
      const state = walk([[panel, null], ["drawer", sam], [panel, sam]]);
      assert.deepEqual(state.claim, { panel, target: sam });
      assert.equal(claimOf(state, panel), sam);
      assert.equal(claimOf(state, other), null);
    });

    test("换到别的面板（包括另一块能借的）、收起右栏、主对话区换会话：借期结束", () => {
      for (const end of [[other, null], ["teammates", null], [null, null], ["main", "another-session"]] as const) {
        const state = walk([["drawer", sam], [panel, sam], end, ...(end[0] === "main" ? [] : [[panel, sam] as const])]);
        assert.equal(state.claim, null, String(end[0]));
        assert.equal(claimOf(state, panel), null);
      }
    });

    test("面板一直显示着：借期持续，同一个对象；回到标签再点：重新借，换了标签借的是新那条", () => {
      const same = walk([["drawer", sam], [panel, sam]]);
      assert.equal(nextPanelClaim(same, panel, LOCAL, null), same);
      assert.equal(nextPanelClaim(same, panel, LOCAL, kai), same);
      assert.equal(claimOf(walk([["drawer", sam], [panel, sam], ["teammates", null], ["drawer", sam], [panel, sam]]), panel), sam);
      assert.equal(claimOf(walk([["drawer", sam], [panel, sam], ["drawer", kai], [panel, kai]]), panel), kai);
    });

    test("不是从标签直接点来的、标签前面是选择器、那条是副本、同一步主对话区也换了：不借", () => {
      assert.equal(walk([["teammates", null], [panel, sam]]).claim, null);
      assert.equal(walk([["drawer", null], [panel, null]]).claim, null);
      assert.equal(walk([["drawer", samMirror], [panel, samMirror]]).claim, null);
      const before = walk([["drawer", sam]]);
      assert.equal(nextPanelClaim(before, panel, "another-session", sam).claim, null);
    });

    test("主对话区刚换了会话、右栏前面仍是那条标签：这时点就借它；换会话之前借着的照样结束", () => {
      assert.equal(claimOf(walk([["drawer", sam], ["main", "another-session"], [panel, sam]]), panel), sam);
      assert.equal(walk([["drawer", sam], [panel, sam], ["main", "another-session"]]).claim, null);
    });

    test("「看本机的…」立刻结束借期，面板不变；没借时原样返回", () => {
      const released = releasePanelClaim(walk([["drawer", sam], [panel, sam]]));
      assert.equal(released.claim, null);
      assert.equal(released.panel, panel);
      assert.equal(releasePanelClaim(released), released);
    });
  });
}

describe("别的面板借不走", () => {
  test("从标签点到终端、文档：不借", () => {
    for (const panel of ["terminal", "docs", "drawer"]) assert.equal(walk([["drawer", sam], [panel, sam]]).claim, null, panel);
  });
});

describe("主对话区的互联会话永远赢", () => {
  test("审查改动：主对话区是我的互联会话时看它，不看借着的", () => {
    const state = walk([["drawer", sam], ["review", sam]]);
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
