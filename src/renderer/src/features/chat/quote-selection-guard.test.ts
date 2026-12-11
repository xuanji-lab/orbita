import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createExcerptGuard } from "./quote-selection-guard.ts";

/** 一个记次数的清选区：每测一次新建，clears = 选区被清的次数（浮条清的、划选层补清的都算） */
function rig() {
  let clears = 0;
  const clearSelection = (): void => {
    clears += 1;
  };
  const guard = createExcerptGuard(clearSelection);
  return {
    guard,
    /** 浮条自己走完收尾（「已摘抄」停一拍半后 / 点了「引用」）：先清选区，再告诉划选层这笔账销掉 */
    toolbarClear(): void {
      clearSelection();
      guard.excerptClearedByToolbar();
    },
    get clears() {
      return clears;
    },
  };
}

describe("createExcerptGuard（浮条收起时替「摘抄」清选区）", () => {
  test("正常路径：摘抄存好、浮条自己清过选区再收起——只清一次，不重复", () => {
    const r = rig();
    r.guard.captured();
    r.guard.excerptStarted();
    r.toolbarClear();
    r.guard.dismissed();
    assert.equal(r.clears, 1, "浮条自己清的那一次；收起时划选层不再补一次");
  });

  test("点了摘抄、请求还没回来浮条就被收起（摘抄后不到一拍半就在别处按下 / 滚动）：收起那一刻补清", () => {
    const r = rig();
    r.guard.captured();
    r.guard.excerptStarted();
    r.guard.dismissed();
    assert.equal(r.clears, 1, "浮条卸载带走了它的定时器，这一步由划选层补上");
  });

  test("浮条收起之后再按下 / 滚动都不清：没有浮条挂着时收起是空操作", () => {
    const r = rig();
    r.guard.captured();
    r.guard.excerptStarted();
    r.guard.dismissed();
    r.guard.dismissed();
    r.guard.dismissed();
    assert.equal(r.clears, 1);
  });

  test("没点过摘抄的划选（只看了一眼 / 点了复制）收起时不清：选区照旧留着", () => {
    const r = rig();
    r.guard.captured();
    r.guard.dismissed();
    assert.equal(r.clears, 0);
  });

  test("上一次的「点过摘抄」不带进新的划选：新的一段没点摘抄就收起，不清", () => {
    const r = rig();
    r.guard.captured();
    r.guard.excerptStarted();
    r.guard.dismissed();
    r.guard.captured();
    r.guard.dismissed();
    assert.equal(r.clears, 1, "只有上一段那一次");
  });

  test("摘抄存好、还没到一拍半就去划下一段：按下的那一刻清掉旧选区，新划选从零开始", () => {
    const r = rig();
    r.guard.captured();
    r.guard.excerptStarted();
    // 在转录文字上按下 = 浮条收起 = 旧选区该清
    r.guard.dismissed();
    assert.equal(r.clears, 1);
    // 新的一段划出来、用户没点摘抄就点了别处
    r.guard.captured();
    r.guard.dismissed();
    assert.equal(r.clears, 1, "新选区没点过摘抄，不能被误清");
  });

  test("摘抄失败后浮条还挂着（可以再点），用户转去点别处：点过摘抄就清", () => {
    const r = rig();
    r.guard.captured();
    r.guard.excerptStarted();
    // 请求失败的收尾不经过这里：浮条留在「没能摘抄」态；用户点别处
    r.guard.dismissed();
    assert.equal(r.clears, 1);
  });

  test("页面从来没出现过浮条时（划选层刚挂载就收到按下 / 滚动）：不清", () => {
    const r = rig();
    r.guard.dismissed();
    r.guard.excerptStarted();
    r.guard.dismissed();
    assert.equal(r.clears, 0);
  });
});
