import { deepStrictEqual, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  overflowEdges,
  revealScrollLeft,
  scrollBarGeometry,
  scrollLeftForTrackPosition,
  wheelToScrollDelta,
} from "./h-scroll.ts";

const wheel = (deltaX: number, deltaY: number, shiftKey = false, deltaMode = 0) => ({
  deltaX,
  deltaY,
  deltaMode,
  shiftKey,
});

describe("滚轮换算成横向滚动", () => {
  it("普通竖滚轮：放得下横滚的条上换成横向", () => {
    deepStrictEqual(wheelToScrollDelta(wheel(0, 40), true), 40);
    deepStrictEqual(wheelToScrollDelta(wheel(0, -40), true), -40);
  });
  it("Shift+竖滚轮（系统没有换轴）：同样换成横向", () => {
    deepStrictEqual(wheelToScrollDelta(wheel(0, 40, true), true), 40);
  });
  it("Shift+滚轮被系统换成了横向（deltaX 占主导）：原样交还浏览器，不重复滚", () => {
    deepStrictEqual(wheelToScrollDelta(wheel(40, 0, true), true), null);
  });
  it("触控板横划：不接管", () => {
    deepStrictEqual(wheelToScrollDelta(wheel(30, 4), true), null);
  });
  it("这一条放得下（不能横滚）：不接管，竖滚轮继续传给外面的滚动区", () => {
    deepStrictEqual(wheelToScrollDelta(wheel(0, 40), false), null);
    deepStrictEqual(wheelToScrollDelta(wheel(0, 40, true), false), null);
  });
  it("shift 模式：普通竖滚轮交还列内，Shift+竖滚轮才接管", () => {
    deepStrictEqual(wheelToScrollDelta(wheel(0, 40), true, "shift"), null);
    deepStrictEqual(wheelToScrollDelta(wheel(0, 40, true), true, "shift"), 40);
    deepStrictEqual(wheelToScrollDelta(wheel(0, 3, true, 1), true, "shift"), 48);
    deepStrictEqual(wheelToScrollDelta(wheel(0, 2, true, 2), true, "shift"), 640);
  });
  it("shift 模式：mac 已换轴的 Shift+deltaX 不双倍，无溢出不抢事件", () => {
    deepStrictEqual(wheelToScrollDelta(wheel(40, 0, true), true, "shift"), null);
    deepStrictEqual(wheelToScrollDelta(wheel(0, 40, true), false, "shift"), null);
  });
});

describe("底部滑块", () => {
  const view = { scrollLeft: 0, clientWidth: 100, scrollWidth: 300 };
  it("比例、最小宽度与两端夹取", () => {
    const start = scrollBarGeometry(view, 200);
    deepStrictEqual({ ...start, thumbWidth: 0 }, { visible: true, thumbWidth: 0, thumbLeft: 0, maxScrollLeft: 200 });
    ok(Math.abs(start.thumbWidth - 200 / 3) < 0.000001);
    ok(Math.abs(scrollBarGeometry({ ...view, scrollLeft: 100 }, 200).thumbLeft - 200 / 3) < 0.000001);
    ok(Math.abs(scrollBarGeometry({ ...view, scrollLeft: 999 }, 200).thumbLeft - 400 / 3) < 0.000001);
    deepStrictEqual(scrollBarGeometry({ ...view, scrollLeft: -50 }, 200).thumbLeft, 0);
    deepStrictEqual(scrollBarGeometry(view, 10).thumbWidth, 10);
  });
  it("无溢出 / 无轨道：不显示，不制造滚动范围", () => {
    deepStrictEqual(scrollBarGeometry({ ...view, scrollWidth: 100 }, 200).visible, false);
    deepStrictEqual(scrollBarGeometry(view, 0).visible, false);
    deepStrictEqual(scrollLeftForTrackPosition({ ...view, scrollWidth: 100 }, 200, 50), 0);
  });
  it("轨道位置映射回 scrollLeft，夹住越界拖动", () => {
    deepStrictEqual(scrollLeftForTrackPosition(view, 200, -20), 0);
    deepStrictEqual(scrollLeftForTrackPosition(view, 200, 999), 200);
    ok(Math.abs(scrollLeftForTrackPosition(view, 200, 200 / 3) - 100) < 0.000001);
  });
});

describe("滚进视野", () => {
  const view = { scrollLeft: 100, clientWidth: 200 };
  it("已完整可见：不动", () => {
    deepStrictEqual(revealScrollLeft(view, { offsetLeft: 150, offsetWidth: 60 }), null);
  });
  it("在左边被裁：滚到它左缘再留一点呼吸，不滚过头到负数", () => {
    deepStrictEqual(revealScrollLeft(view, { offsetLeft: 60, offsetWidth: 60 }), 52);
    deepStrictEqual(revealScrollLeft(view, { offsetLeft: 4, offsetWidth: 60 }), 0);
  });
  it("在右边被裁：滚到它右缘进来", () => {
    deepStrictEqual(revealScrollLeft(view, { offsetLeft: 280, offsetWidth: 60 }), 148);
  });
});

describe("两端淡出", () => {
  it("贴左没有起端淡出，右边还有就有末端淡出", () => {
    deepStrictEqual(overflowEdges({ scrollLeft: 0, clientWidth: 100, scrollWidth: 300 }), { start: false, end: true });
  });
  it("滚到中间两端都有；滚到最右只剩起端；放得下都没有", () => {
    deepStrictEqual(overflowEdges({ scrollLeft: 80, clientWidth: 100, scrollWidth: 300 }), { start: true, end: true });
    deepStrictEqual(overflowEdges({ scrollLeft: 200, clientWidth: 100, scrollWidth: 300 }), { start: true, end: false });
    deepStrictEqual(overflowEdges({ scrollLeft: 0, clientWidth: 100, scrollWidth: 100 }), { start: false, end: false });
  });
});
