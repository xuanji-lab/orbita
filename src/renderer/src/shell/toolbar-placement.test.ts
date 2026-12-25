import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { TOOLBAR_EDGE, toolbarMaxWidth, toolbarPlacement } from "./toolbar-placement.ts";

const bar = { width: 360, height: 64 };
const window1440 = { width: 1440, height: 900 };
const inside = (placed: { left: number; top: number }, size: { width: number; height: number }, viewport: { width: number; height: number }) =>
  placed.left >= TOOLBAR_EDGE &&
  placed.top >= TOOLBAR_EDGE &&
  placed.left + size.width <= viewport.width - TOOLBAR_EDGE &&
  placed.top + size.height <= viewport.height - TOOLBAR_EDGE;

describe("划选浮条整个留在窗口里", () => {
  test("选区在中间：在它上方、水平居中", () => {
    assert.deepEqual(toolbarPlacement({ x: 700, top: 400, bottom: 420 }, bar, window1440), { left: 520, top: 328 });
  });

  test("选区贴着窗口左边（右栏文档面板开着、转录从 x≈12 开始）：浮条左边不出窗口", () => {
    const placed = toolbarPlacement({ x: 40, top: 300, bottom: 320 }, bar, window1440);
    assert.equal(placed.left, TOOLBAR_EDGE);
    assert.ok(inside(placed, bar, window1440));
  });

  test("选区贴着窗口右边：浮条右边不出窗口", () => {
    const placed = toolbarPlacement({ x: 1430, top: 300, bottom: 320 }, bar, window1440);
    assert.equal(placed.left + bar.width, 1440 - TOOLBAR_EDGE);
    assert.ok(inside(placed, bar, window1440));
  });

  test("选区贴着窗口顶：放到选区下方", () => {
    const placed = toolbarPlacement({ x: 700, top: 20, bottom: 40 }, bar, window1440);
    assert.equal(placed.top, 48);
    assert.ok(inside(placed, bar, window1440));
  });

  test("上下都放不下（选区占满整个窗口高）：贴着窗口底，仍在窗口里", () => {
    const placed = toolbarPlacement({ x: 700, top: 30, bottom: 890 }, bar, window1440);
    assert.equal(placed.top, 900 - TOOLBAR_EDGE - bar.height);
  });

  test("应用最窄的窗口（720）：任何位置、浮条换行变高都在窗口里", () => {
    const narrow = { width: 720, height: 500 };
    const tall = { width: toolbarMaxWidth(720), height: 96 };
    for (const x of [0, 12, 200, 360, 600, 719]) {
      for (const [top, bottom] of [[0, 18], [10, 30], [250, 270], [480, 499]] as const) {
        const placed = toolbarPlacement({ x, top, bottom }, tall, narrow);
        assert.ok(inside(placed, tall, narrow), `x=${x} top=${top}`);
      }
    }
  });

  test("窗口比 360 还窄时浮条收窄，两边留出边距", () => {
    assert.equal(toolbarMaxWidth(1440), 360);
    assert.equal(toolbarMaxWidth(300), 300 - 2 * TOOLBAR_EDGE);
  });
});
