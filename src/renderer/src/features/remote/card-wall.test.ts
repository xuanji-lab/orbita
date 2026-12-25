import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { cardTabOf, flipOf, openCellOf, revealScrollOf, rowSpanOf, resizedOf, WALL_MIN_COLUMN, wallColumnsFor, wallMotionMs, WALL_MOTION_MS } from "./card-wall.ts";

describe("卡片墙：点开的那张就地变大", () => {
  it("几列只看墙多宽：1022 四列、662 两列、362 一列；量不出当一列", () => {
    strictEqual(wallColumnsFor(1022, 8), 4);
    strictEqual(wallColumnsFor(662, 8), 2);
    strictEqual(wallColumnsFor(362, 8), 1);
    strictEqual(wallColumnsFor(0, 8), 1);
    strictEqual(wallColumnsFor(Number.NaN, 8), 1);
    strictEqual(wallColumnsFor(100, 8), 1);
  });

  it("边界正好在 n×240 + (n−1)×间距：到了就多一列，差一点不多", () => {
    for (const n of [1, 2, 3, 4, 5]) {
      const edge = n * 240 + (n - 1) * 8;
      strictEqual(wallColumnsFor(edge, 8), n);
      strictEqual(wallColumnsFor(edge - 0.5, 8), Math.max(1, n - 1));
    }
    strictEqual(wallColumnsFor(3 * 240 + 2 * 12, 12), 3);
    strictEqual(wallColumnsFor(3 * 240 + 2 * 12 - 1, 12), 2);
  });

  it("最窄列宽和 card-wall.css 里写的是同一个数", () => {
    match(readFileSync(new URL("../settings/card-wall.css", import.meta.url), "utf8"), new RegExp(`\\.pv-cards\\.large \\{\\s*grid-template-columns: repeat\\(auto-fill, minmax\\(${String(WALL_MIN_COLUMN)}px, 1fr\\)\\);`));
  });

  it("点开的卡在四列的第 3 列，墙窄到两列：放回第 1 列、占两列，不撑出列来", () => {
    const at = 6;
    deepStrictEqual(openCellOf(at, wallColumnsFor(1022, 8)), { column: 3, columnSpan: 2, row: 2, rowSpan: 2 });
    deepStrictEqual(openCellOf(at, wallColumnsFor(662, 8)), { column: 1, columnSpan: 2, row: 4, rowSpan: 2 });
    deepStrictEqual(openCellOf(at, wallColumnsFor(362, 8)), { column: 1, columnSpan: 1, row: 7, rowSpan: 2 });
    deepStrictEqual(openCellOf(at, wallColumnsFor(1022, 8)), { column: 3, columnSpan: 2, row: 2, rowSpan: 2 });
  });

  it("两列两行、四倍大；留在原来那一行；在最后一列的往左借一列", () => {
    deepStrictEqual(openCellOf(0, 3), { column: 1, columnSpan: 2, row: 1, rowSpan: 2 });
    deepStrictEqual(openCellOf(1, 3), { column: 2, columnSpan: 2, row: 1, rowSpan: 2 });
    deepStrictEqual(openCellOf(2, 3), { column: 2, columnSpan: 2, row: 1, rowSpan: 2 });
    deepStrictEqual(openCellOf(5, 3), { column: 2, columnSpan: 2, row: 2, rowSpan: 2 });
    deepStrictEqual(openCellOf(3, 2), { column: 1, columnSpan: 2, row: 2, rowSpan: 2 });
  });

  it("一列宽的墙：占两行，不借列", () => {
    deepStrictEqual(openCellOf(4, 1), { column: 1, columnSpan: 1, row: 5, rowSpan: 2 });
  });

  it("挪动：从新位置倒推回旧位置；没挪、没变大小的不动；变了大小的另记", () => {
    const before = { left: 10, top: 20, width: 100, height: 50 };
    strictEqual(flipOf(before, { ...before, left: 10.4 }), null);
    deepStrictEqual(flipOf(before, { left: 110, top: 20, width: 100, height: 50 }), { dx: -100, dy: 0, sx: 1, sy: 1 });
    const grown = flipOf(before, { left: 10, top: 20, width: 200, height: 100 });
    deepStrictEqual(grown, { dx: 0, dy: 0, sx: 0.5, sy: 0.5 });
    strictEqual(grown !== null && resizedOf(grown), true);
    strictEqual(resizedOf({ dx: 5, dy: 5, sx: 1, sy: 1 }), false);
    strictEqual(flipOf(before, { left: 0, top: 0, width: 0, height: 0 }), null);
  });

  it("动画最长 300 毫秒，减少动态效果时不动", () => {
    strictEqual(WALL_MOTION_MS <= 300, true);
    strictEqual(wallMotionMs(false), WALL_MOTION_MS);
    strictEqual(wallMotionMs(true), 0);
  });

  it("挪动只用 transform：墙的代码里不改 left / top / width / height 来动画", () => {
    const source = readFileSync(new URL("./CardWall.tsx", import.meta.url), "utf8");
    strictEqual(/animate\(\s*\[[^\]]*\b(left|top|width|height)\s*:/.test(source), false);
    strictEqual(source.includes("prefers-reduced-motion"), true);
  });
});

describe("配好的卡点开在哪一页", () => {
  it("五步刚成立那一下开在「线路」接着量；平常开在「成员」", () => {
    strictEqual(cardTabOf("line"), "lines");
    strictEqual(cardTabOf(null), "members");
  });
});

describe("点开的卡长到内容那么高，不在卡里滚", () => {
  it("要几行占几行，至少两行；行与行之间的缝算进去", () => {
    strictEqual(rowSpanOf(100, 164, 8), 2);
    strictEqual(rowSpanOf(336, 164, 8), 2);
    strictEqual(rowSpanOf(337, 164, 8), 3);
    strictEqual(rowSpanOf(700, 164, 8), 5);
    strictEqual(rowSpanOf(500, 0, 8), 2);
  });
  it("占的行数交给格子；少于两行按两行", () => {
    deepStrictEqual(openCellOf(1, 4, 5), { column: 2, columnSpan: 2, row: 1, rowSpan: 5 });
    strictEqual(openCellOf(1, 4, 1).rowSpan, 2);
  });
  it("卡里没有自己的滚动条", () => {
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    const open = css.slice(css.indexOf(".pv-cards.large .cl-card[data-open] {"));
    strictEqual(/overflow:\s*(auto|scroll|hidden)/.test(open.slice(0, open.indexOf("}"))), false);
    strictEqual(/\.cl-body\s*\{[^}]*overflow/.test(css), false);
  });
});

describe("墙重排后点开的卡还在眼前", () => {
  const view = { top: 100, bottom: 900 };
  it("卡头和轮到的那一行都看得见：一点不动", () => {
    strictEqual(revealScrollOf(view, { top: 200, bottom: 250 }, { top: 400, bottom: 600 }), 0);
    strictEqual(revealScrollOf(view, { top: 100, bottom: 150 }, { top: 800, bottom: 900 }), 0);
    strictEqual(revealScrollOf(view, { top: 300, bottom: 350 }, null), 0);
  });

  it("卡挤到视野下面去了（右栏打开、四列变两列）：往下滚到轮到的那一行露出来", () => {
    strictEqual(revealScrollOf(view, { top: 1200, bottom: 1250 }, { top: 1400, bottom: 1500 }), 612);
    strictEqual(revealScrollOf(view, { top: 1200, bottom: 1250 }, null), 362);
  });

  it("卡头在、轮到的那一行在下面：滚到那一行露出来", () => {
    strictEqual(revealScrollOf(view, { top: 300, bottom: 350 }, { top: 850, bottom: 1000 }), 112);
  });

  it("卡头加那一行比视野还高：卡头停在顶上，不为那一行把卡头滚出去", () => {
    strictEqual(revealScrollOf(view, { top: 1200, bottom: 1250 }, { top: 1300, bottom: 2400 }), 1088);
    strictEqual(revealScrollOf(view, { top: 300, bottom: 350 }, { top: 400, bottom: 2000 }), 188);
  });

  it("卡头跑到视野上面（窗口变宽、卡往上挪）：往上滚到卡头露出来", () => {
    strictEqual(revealScrollOf(view, { top: -400, bottom: -350 }, { top: -300, bottom: -100 }), -512);
    strictEqual(revealScrollOf(view, { top: 90, bottom: 140 }, null), -22);
  });
});
