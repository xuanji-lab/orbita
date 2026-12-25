import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createQuoteSelectionGuard, isTranscriptSelection } from "./quote-selection-guard.ts";

const LEFT = 0;
const MIDDLE = 1;
const RIGHT = 2;

/** 记次数的夹具：clears = 选区被清的次数；selected = 转录正文里此刻有没有留着划选 */
function rig(selected = false) {
  const state = { selected, clears: 0 };
  const guard = createQuoteSelectionGuard({
    clearSelection: () => {
      state.clears += 1;
      state.selected = false; // 清掉了，正文里就没有划选了
    },
    hasTranscriptSelection: () => state.selected,
  });
  return { guard, state };
}

describe("isTranscriptSelection（这段选区归不归转录划选管）", () => {
  const pane = (inPane: boolean, editable = false) => ({ inPane, editable });

  test("两端都在对话里：管（单条消息内、跨消息的划选都是）", () => {
    assert.equal(isTranscriptSelection([pane(true), pane(true)]), true);
  });

  test("一端在对话里、一端在外面（拖过头了）：也管——不能给浏览器留下选区", () => {
    assert.equal(isTranscriptSelection([pane(true), pane(false)]), true);
    assert.equal(isTranscriptSelection([pane(false), pane(true)]), true);
  });

  test("牵扯到输入框 / 编辑器里的选区：不管，哪怕另一端在对话里", () => {
    assert.equal(isTranscriptSelection([pane(false, true), pane(false, true)]), false);
    assert.equal(isTranscriptSelection([pane(true, true), pane(false)]), false);
  });

  test("两端都在别处（侧栏、右栏、工具栏）：不管", () => {
    assert.equal(isTranscriptSelection([pane(false), pane(false)]), false);
  });

  test("焦点在输入框里时，页面的选区就是输入框自己的选区：不管", () => {
    assert.equal(isTranscriptSelection([pane(true), pane(true)], true), false);
  });
});

describe("页边里的卡（评论卡、引用卡、页边里的评论框）", () => {
  const pane = (inPane: boolean, editable = false) => ({ inPane, editable });

  test("页边与浮卡都在对话面板里：在卡上划的字归转录划选管，左键在别处按下就清", () => {
    assert.equal(isTranscriptSelection([pane(true), pane(true)]), true);
    const r = rig(true);
    assert.equal(r.guard.pressedElsewhere(LEFT), true);
    assert.equal(r.state.selected, false);
  });

  test("页边里的评论框、引用卡上那一行是输入框：里面的选区不管，焦点在那里时正文的划选也不算", () => {
    assert.equal(isTranscriptSelection([pane(true, true), pane(true, true)]), false);
    assert.equal(isTranscriptSelection([pane(true), pane(true)], true), false);
  });

  test("按「评论」「引用」开页边里的卡：开之前选区已经清了", () => {
    const r = rig(true);
    r.guard.captured();
    let selectedWhenOpened: boolean | null = null;
    r.guard.handOff(() => {
      selectedWhenOpened = r.state.selected;
    });
    assert.equal(selectedWhenOpened, false);
  });
});

describe("createQuoteSelectionGuard（转录划选只在浮条挂着时有效）", () => {
  test("浮条开着，左键在别处按下：当刻收起并清（划选后直接去点右栏页签的那条路）", () => {
    const r = rig(true);
    r.guard.captured();
    assert.equal(r.guard.pressedElsewhere(LEFT), true);
    assert.equal(r.state.clears, 1);
    assert.equal(r.state.selected, false, "松开鼠标之前选区已经没了");
  });

  test("浮条没开着、正文里还留着划选（跨消息划选不出浮条）：左键在别处按下也清", () => {
    const r = rig(true);
    assert.equal(r.guard.pressedElsewhere(LEFT), true);
    assert.equal(r.state.clears, 1);
  });

  test("正文里没有划选（比如选区在输入框里）：按下不清——别处的选区不归这里管", () => {
    const r = rig(false);
    r.guard.captured(); // 浮条曾开过
    r.guard.dismiss();
    assert.equal(r.state.clears, 1);
    assert.equal(r.guard.pressedElsewhere(LEFT), false, "hasTranscriptSelection 为假就不清");
    assert.equal(r.state.clears, 1);
  });

  test("右键 / 中键在别处按下不清：右键菜单里的「复制」还要用这段选区；浮条留到之后再收", () => {
    const r = rig(true);
    r.guard.captured();
    assert.equal(r.guard.pressedElsewhere(RIGHT), false);
    assert.equal(r.guard.pressedElsewhere(MIDDLE), false);
    assert.equal(r.state.clears, 0);
    assert.equal(r.guard.dismiss(), true, "之后滚动 / 复制后收起时才清");
    assert.equal(r.state.clears, 1);
  });

  test("浮条自己收起（复制后约一秒 / 滚动）清一次；之后再收起、再按下都不重复", () => {
    const r = rig(true);
    r.guard.captured();
    assert.equal(r.guard.dismiss(), true);
    assert.equal(r.guard.dismiss(), false, "没浮条挂着时收起是空操作");
    assert.equal(r.guard.pressedElsewhere(LEFT), false);
    assert.equal(r.state.clears, 1);
  });

  test("划了下一段、浮条重新出现：再在别处按下又清一次", () => {
    const r = rig(true);
    r.guard.captured();
    r.guard.pressedElsewhere(LEFT);
    r.state.selected = true; // 用户重新划了一段
    r.guard.captured();
    assert.equal(r.guard.pressedElsewhere(LEFT), true);
    assert.equal(r.state.clears, 2);
  });

  test("这个面板从没出过浮条：收起是空操作；左键按下只看正文里有没有留着划选", () => {
    const none = rig(false);
    assert.equal(none.guard.dismiss(), false);
    assert.equal(none.guard.pressedElsewhere(LEFT), false);
    assert.equal(none.state.clears, 0);
    const leftover = rig(true);
    assert.equal(leftover.guard.pressedElsewhere(LEFT), true);
    assert.equal(leftover.state.clears, 1);
  });

  test("「点没点过摘抄」不再是条件：只划选、没点任何键，按下别处照样清", () => {
    const r = rig(true);
    r.guard.captured();
    // 没有任何「摘抄」相关的调用
    assert.equal(r.guard.pressedElsewhere(LEFT), true);
    assert.equal(r.state.clears, 1);
  });
});

describe("引用卡与评论框：先交出选区，再开界面", () => {
  /** 带一份事件记录的夹具：界面打开那一刻、之后每一下按下，页面上还有没有选区 */
  function handRig() {
    const r = rig(true);
    const log: string[] = [];
    const open = (what: string) => () => log.push(`${what} 打开时选区${r.state.selected ? "还在" : "已清"}`);
    return { ...r, log, open };
  }

  test("划选还在、什么键都没按，左键按在别处：当刻清掉", () => {
    const r = rig(true);
    r.guard.captured();
    assert.equal(r.guard.pressedElsewhere(LEFT), true);
    assert.equal(r.state.selected, false);
    assert.equal(r.state.clears, 1);
  });

  test("按了评论：选区先清、浮条先收，评论框才开；之后按右栏页签不再有选区可清", () => {
    const r = handRig();
    r.guard.captured();
    r.guard.handOff(r.open("评论框"));
    assert.deepEqual(r.log, ["评论框 打开时选区已清"]);
    assert.equal(r.state.clears, 1);
    // 评论框开着（焦点在它的输入框里），左键按在右栏页签上
    assert.equal(r.guard.pressedElsewhere(LEFT), false);
    assert.equal(r.state.selected, false);
    assert.equal(r.state.clears, 1, "浮条已经收了，不会再清一次——也就不会误清评论框里的选区");
    assert.equal(r.guard.dismiss(), false);
  });

  test("按了引用：选区先清、浮条先收，引用卡才开；之后按右栏页签不再有选区可清", () => {
    const r = handRig();
    r.guard.captured();
    r.guard.handOff(r.open("引用卡"));
    assert.deepEqual(r.log, ["引用卡 打开时选区已清"]);
    assert.equal(r.guard.pressedElsewhere(LEFT), false);
    assert.equal(r.state.selected, false);
    assert.equal(r.state.clears, 1);
  });

  test("引用卡开着时又在正文里划了一段、没出浮条（比如跨了消息），再按右栏页签：照样清", () => {
    const r = handRig();
    r.guard.captured();
    r.guard.handOff(r.open("引用卡"));
    r.state.selected = true;
    assert.equal(r.guard.pressedElsewhere(LEFT), true);
    assert.equal(r.state.selected, false);
  });
});
