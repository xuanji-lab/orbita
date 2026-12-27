import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { cardTabOf, flipOf, openCellOf, openRowsOf, revealOnEvent, revealScrollOf, resizedOf, scrollKeyIsHand, WALL_MIN_COLUMN, wallColumnsFor, wallMotionMs, WALL_MOTION_MS, wallTemplateRowsOf, type RevealEvent, type RevealMemory } from "./card-wall.ts";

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
    deepStrictEqual(openCellOf(at, wallColumnsFor(1022, 8)), { column: 3, columnSpan: 2, row: 2, rowSpan: 1 });
    deepStrictEqual(openCellOf(at, wallColumnsFor(662, 8)), { column: 1, columnSpan: 2, row: 4, rowSpan: 1 });
    deepStrictEqual(openCellOf(at, wallColumnsFor(362, 8)), { column: 1, columnSpan: 1, row: 7, rowSpan: 1 });
    deepStrictEqual(openCellOf(at, wallColumnsFor(1022, 8)), { column: 3, columnSpan: 2, row: 2, rowSpan: 1 });
  });

  it("两列宽；留在原来那一行；在最后一列的往左借一列", () => {
    deepStrictEqual(openCellOf(0, 3), { column: 1, columnSpan: 2, row: 1, rowSpan: 1 });
    deepStrictEqual(openCellOf(1, 3), { column: 2, columnSpan: 2, row: 1, rowSpan: 1 });
    deepStrictEqual(openCellOf(2, 3), { column: 2, columnSpan: 2, row: 1, rowSpan: 1 });
    deepStrictEqual(openCellOf(5, 3), { column: 2, columnSpan: 2, row: 2, rowSpan: 1 });
    deepStrictEqual(openCellOf(3, 2), { column: 1, columnSpan: 2, row: 2, rowSpan: 1 });
  });

  it("一列宽的墙：不借列", () => {
    deepStrictEqual(openCellOf(4, 1), { column: 1, columnSpan: 1, row: 5, rowSpan: 1 });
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
    strictEqual(cardTabOf(null), "details");
  });
});

describe("点开的卡长到内容那么高，不在卡里滚", () => {
  it("卡多高占的几行就多高：前几行一行高，最后一行补齐；不到两行高就占一行", () => {
    deepStrictEqual(openRowsOf(400, 164, 8), { span: 2, last: 228 });
    deepStrictEqual(openRowsOf(336, 164, 8), { span: 2, last: 164 });
    deepStrictEqual(openRowsOf(335, 164, 8), { span: 1, last: 335 });
    deepStrictEqual(openRowsOf(700, 164, 8), { span: 4, last: 184 });
    deepStrictEqual(openRowsOf(399.2, 164, 8), { span: 2, last: 228 });
  });
  it("内容再少也不比一张没点开的卡矮", () => {
    deepStrictEqual(openRowsOf(100, 164, 8), { span: 1, last: 164 });
    deepStrictEqual(openRowsOf(0, 164, 8), { span: 1, last: 164 });
  });
  it("占的几行加起来正好是内容的高度，最后一行永远放得下一张没点开的卡、又不到两张", () => {
    for (let content = 0; content < 1500; content += 7) {
      const rows = openRowsOf(content, 164, 8);
      strictEqual((rows.span - 1) * (164 + 8) + rows.last, Math.max(164, content));
      strictEqual(rows.last >= 164 && rows.last < 2 * 164 + 8, true, String(content));
    }
  });
  it("墙的显式行：点开的卡上面的行和它的前几行一行高，最后一行是内容补齐的那么高", () => {
    strictEqual(wallTemplateRowsOf(1, { span: 1, last: 300 }, "var(--cl-row-height)"), "300px");
    strictEqual(wallTemplateRowsOf(1, { span: 3, last: 200 }, "var(--cl-row-height)"), "repeat(2, var(--cl-row-height)) 200px");
    strictEqual(wallTemplateRowsOf(3, { span: 2, last: 250 }, "var(--cl-row-height)"), "repeat(3, var(--cl-row-height)) 250px");
  });
  it("占的行数交给格子；少于一行按一行", () => {
    deepStrictEqual(openCellOf(1, 4, 5), { column: 2, columnSpan: 2, row: 1, rowSpan: 5 });
    strictEqual(openCellOf(1, 4, 0).rowSpan, 1);
  });
  it("没点开的卡一行高、贴着行顶，最后一行高出来也不被拉长；点开的卡上下内边距一样", () => {
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    const closed = css.slice(css.indexOf(".cl-cell:not([data-open]) {"));
    const rule = closed.slice(0, closed.indexOf("}"));
    strictEqual(/align-self:\s*start/.test(rule) && /height:\s*var\(--cl-row-height\)/.test(rule), true);
    const open = css.slice(css.indexOf(".pv-cards.large .cl-card[data-open] {"));
    strictEqual(/padding:\s*var\(--space-3\);/.test(open.slice(0, open.indexOf("}"))), true);
  });
  it("点开的卡最下面只有卡自己的内边距：卡身不留底边距，最后一行不留下边距、不撑最小高", () => {
    const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");
    const body = css.slice(css.indexOf(".cl-body {"));
    strictEqual(/padding:\s*var\(--space-1\) 0 0;/.test(body.slice(0, body.indexOf("}"))), true);
    const lastRow = css.slice(css.indexOf(".cl-rows > .cl-row:last-child,\n.cl-details > .cl-row:last-child,\n.cl-body > .cl-row:last-child {"));
    const rule = lastRow.slice(0, lastRow.indexOf("}"));
    strictEqual(/min-height:\s*0;/.test(rule) && /padding-bottom:\s*0;/.test(rule), true);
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

describe("轮到的那一步后来长高、换成下一步：照点开的规矩再滚；人自己滚过就不拽回去", () => {
  const fresh: RevealMemory = { step: null, height: 0, hand: false };
  const run = (events: RevealEvent[]): boolean[] => {
    let memory = fresh;
    return events.map((event) => {
      const next = revealOnEvent(memory, event);
      memory = next.memory;
      return next.reveal;
    });
  };

  it("点开就滚一次（同重排后的规矩），人滚过的记号清掉", () => {
    deepStrictEqual(revealOnEvent({ step: "name", height: 40, hand: true }, { kind: "open", step: "name", height: 40 }), { memory: { step: "name", height: 40, hand: false }, reveal: true });
    deepStrictEqual(revealOnEvent(fresh, { kind: "open", step: null, height: 0 }).reveal, true);
  });

  it("同一步长高（量完线路、名单出来）：再滚", () => {
    deepStrictEqual(run([{ kind: "open", step: "name", height: 40 }, { kind: "grow", step: "name", height: 220 }]), [true, true]);
  });

  it("变矮也照规矩看一眼（报错的那句没了）", () => {
    deepStrictEqual(run([{ kind: "open", step: "name", height: 220 }, { kind: "grow", step: "name", height: 120 }]), [true, true]);
  });

  it("同一步长了几个像素、长了一行字（框下冒出一句报错）：没自己滚过就滚；不到 1px 不滚", () => {
    for (const grown of [3, 20, 26]) {
      deepStrictEqual(revealOnEvent({ step: "name", height: 263, hand: false }, { kind: "grow", step: "name", height: 263 + grown }).reveal, true, String(grown));
      deepStrictEqual(revealOnEvent({ step: "name", height: 263, hand: false }, { kind: "grow", step: "name", height: 263 - grown }).reveal, true, `-${String(grown)}`);
    }
    strictEqual(revealOnEvent({ step: "name", height: 263, hand: false }, { kind: "grow", step: "name", height: 264 }).reveal, true);
    strictEqual(revealOnEvent({ step: "name", height: 263, hand: false }, { kind: "grow", step: "name", height: 263.9 }).reveal, false);
    strictEqual(revealOnEvent({ step: "name", height: 263, hand: false }, { kind: "grow", step: "name", height: 262.2 }).reveal, false);
  });

  it("高度没变（重量、悬停、打字）不滚；差不到 1px 也算没变", () => {
    deepStrictEqual(run([{ kind: "open", step: "name", height: 220 }, { kind: "grow", step: "name", height: 220 }, { kind: "grow", step: "name", height: 220.6 }]), [true, false, false]);
  });

  it("人自己滚过以后，同一步再长高不拽回去；记号一直留着", () => {
    deepStrictEqual(
      run([{ kind: "open", step: "name", height: 40 }, { kind: "hand" }, { kind: "grow", step: "name", height: 220 }, { kind: "grow", step: "name", height: 260 }]),
      [true, false, false, false],
    );
  });

  it("换成下一步：滚，人滚过的记号清掉，之后长高又照常滚", () => {
    deepStrictEqual(
      run([{ kind: "open", step: "name", height: 40 }, { kind: "hand" }, { kind: "grow", step: "agent", height: 80 }, { kind: "grow", step: "agent", height: 160 }]),
      [true, false, true, true],
    );
  });

  it("没有轮到的步骤（配好的卡、换页签、步骤收起）：不滚；之后又出现步骤（加中转站）算换了一步", () => {
    deepStrictEqual(
      run([{ kind: "open", step: null, height: 0 }, { kind: "grow", step: null, height: 0 }, { kind: "grow", step: "password", height: 90 }, { kind: "grow", step: null, height: 0 }]),
      [true, false, true, false],
    );
    deepStrictEqual(revealOnEvent({ step: "x", height: 50, hand: false }, { kind: "grow", step: null, height: 0 }).memory, { step: null, height: 0, hand: false });
  });

  it("人自己滚只记下，不滚，别的不动", () => {
    deepStrictEqual(revealOnEvent({ step: "name", height: 40, hand: false }, { kind: "hand" }), { memory: { step: "name", height: 40, hand: true }, reveal: false });
  });

  it("哪些按键算人自己滚：翻页、首尾、上下、空格；框里打字、按钮上按空格不算", () => {
    for (const key of ["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "]) strictEqual(scrollKeyIsHand(key, "other"), true, key);
    for (const key of ["PageDown", "ArrowDown", " ", "End"]) strictEqual(scrollKeyIsHand(key, "editable"), false, key);
    strictEqual(scrollKeyIsHand(" ", "button"), false);
    strictEqual(scrollKeyIsHand("ArrowDown", "button"), true);
    for (const key of ["Enter", "Tab", "ArrowLeft", "a", "Escape"]) strictEqual(scrollKeyIsHand(key, "other"), false, key);
  });

  it("墙里接上：一个 effect 看轮到的那一步，滚的量只由 revealScrollOf 定；人自己滚的几种都接上了", () => {
    const wall = readFileSync(new URL("./CardWall.tsx", import.meta.url), "utf8");
    match(wall, /apply\(\{ kind: opened \? "grow" : "open", \.\.\.currentStepOf\(list, openKey\) \}\)/);
    match(wall, /if \(next\.reveal\) revealOpenCard\(list, openKey\);/);
    for (const event of ['"wheel", hand', '"touchmove", hand', '"pointerdown", onPointer']) ok(wall.includes(`scroller.addEventListener(${event}`), event);
    match(wall, /if \(event\.target === scroller\) hand\(\);/);
    match(wall, /window\.addEventListener\("keydown", onKey, true\)/);
    strictEqual(wall.match(/revealScrollOf\(/g)?.length, 1);
    match(wall, /attributeFilter: \["aria-current"\]/);
  });
});
