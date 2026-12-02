import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clampPercent,
  clickToPdfPoint,
  currentPageOf,
  DEFAULT_PDF_PREFS,
  fitPageScale,
  fitScale,
  jumpAction,
  locateCitation,
  locateMatch,
  matchCounts,
  findQueryOnOpen,
  fitTextScale,
  linkedScrollTop,
  textBlockOf,
  nextSyncAnchor,
  scrollCause,
  scrollTopForAnchor,
  mergeLineRects,
  parsePdfPrefs,
  PDF_PAGE_GAP,
  PDF_ZOOM_UNIT,
  percentOfScale,
  scaleOfPercent,
  scrollTopForPage,
  searchPageItems,
  serializePdfPrefs,
  stepMatch,
  stepPercent,
  syncRectStyle,
} from "./pdf-view.ts";
import { findQuote, indexPageText } from "../../../../shared/pdf-quote.ts";

describe("fitScale", () => {
  it("页宽撑满可用宽度（两侧各留间隙），并钳在上下限内", () => {
    assert.equal(fitScale(612 + PDF_PAGE_GAP * 2, 612), 1);
    assert.equal(fitScale(10, 612), 0.25);
    assert.equal(fitScale(100000, 612), 4);
    assert.equal(fitScale(0, 612), 1);
  });
});

describe("locateCitation", () => {
  const items = ["The renderer uses double buf-", "", "fering to avoid tearing."];
  const index = indexPageText(items.map((str) => ({ str })));
  const hit = findQuote([index], "double buffering to avoid tearing");
  if (hit.kind !== "exact") throw new Error("夹具应精确命中");
  const citation = { id: "c4k2", path: "/a.pdf", page: 1, start: hit.start, end: hit.end, text: "double buf-fering to avoid tearing" };

  it("偏移对得上：直接用记录里的区间（跨条目、跳过空条目）", () => {
    assert.deepEqual(locateCitation(items, citation), { startRun: 0, startOffset: 18, endRun: 2, endOffset: 23 });
  });

  it("偏移对不上（文件改过）：在本页按原文重搜", () => {
    const shifted = ["Preface added.", ...items];
    assert.deepEqual(locateCitation(shifted, citation), { startRun: 1, startOffset: 18, endRun: 3, endOffset: 23 });
  });

  it("本页没有这段：null", () => {
    assert.equal(locateCitation(["something else entirely"], citation), null);
  });
});

describe("mergeLineRects", () => {
  it("同一行相接的段合并，换行与远处的另一栏不合并", () => {
    const merged = mergeLineRects([
      { left: 10, top: 100, width: 50, height: 12 },
      { left: 60, top: 101, width: 40, height: 11 },
      { left: 10, top: 116, width: 80, height: 12 },
      { left: 400, top: 100, width: 50, height: 12 },
      { left: 0, top: 0, width: 0, height: 12 },
    ]);
    assert.deepEqual(merged, [
      { left: 10, top: 100, width: 90, height: 12 },
      { left: 400, top: 100, width: 50, height: 12 },
      { left: 10, top: 116, width: 80, height: 12 },
    ]);
  });
});

describe("syncRectStyle", () => {
  it("PDF 点 × 渲染缩放 = 覆盖层 CSS px（scale 1 时数值不变）", () => {
    const rect = { left: 100, top: 200, width: 300, height: 9 };
    assert.deepEqual(syncRectStyle(rect, 1), rect);
    assert.deepEqual(syncRectStyle(rect, 1.5), { left: 150, top: 300, width: 450, height: 13.5 });
  });
});

describe("clickToPdfPoint", () => {
  const page = { left: 40, top: 12, width: 595.28, height: 841.89 };

  it("页内点击：换回 PDF 点（左上原点）", () => {
    assert.deepEqual(clickToPdfPoint(page, 1, 40 + 100, 12 + 200), { x: 100, y: 200 });
  });

  it("缩放为 0.5 时尺寸也要放大回去", () => {
    // 渲染后页是 297.64×420.945，点在 (40+50, 12+100)
    const small = { left: 40, top: 12, width: 297.64, height: 420.945 };
    const point = clickToPdfPoint(small, 0.5, 90, 112);
    assert.deepEqual(point, { x: 100, y: 200 });
  });

  it("页外 / 缩放为 0：null（不拿最近的记录编一个答案）", () => {
    assert.equal(clickToPdfPoint(page, 1, 10, 20), null);
    assert.equal(clickToPdfPoint(page, 0, 40, 12), null);
  });
});

describe("缩放：百分比与适页", () => {
  it("100% = 96dpi（scale 4/3），百分比与比例互相换算", () => {
    assert.equal(scaleOfPercent(100), PDF_ZOOM_UNIT);
    assert.equal(percentOfScale(PDF_ZOOM_UNIT), 100);
    assert.equal(percentOfScale(scaleOfPercent(175)), 175);
  });

  it("百分比夹在 50–400，步进到头就停（不回绕）", () => {
    assert.equal(clampPercent(10), 50);
    assert.equal(clampPercent(900), 400);
    assert.equal(clampPercent(Number.NaN), 100);
    assert.equal(stepPercent(100, 1), 110);
    assert.equal(stepPercent(100, -1), 90);
    assert.equal(stepPercent(395, 1), 400);
    assert.equal(stepPercent(55, -1), 50);
  });

  it("适页按最大页把宽高都塞进可用区域（留两侧间隙），并钳在 0.25–4", () => {
    // 可用 800×1000，页 612×792：宽 (800-24)/612≈1.27，高 (1000-24)/792≈1.23 → 取小
    assert.ok(Math.abs(fitPageScale(800, 1000, 612, 792) - 976 / 792) < 1e-9);
    assert.equal(fitPageScale(0, 0, 612, 792), 1, "没有尺寸时不动缩放");
    assert.equal(fitPageScale(100, 100, 612, 792), 0.25);
  });
});

describe("页几何：当前页 / 跳页（输入是 DOM 实测的页位置）", () => {
  // 第一页顶端为 0；页高 792、间隙 12 → 与 PDF 预览实际排版同构
  const boxes = [
    { top: 0, height: 792 },
    { top: 804, height: 792 },
    { top: 1608, height: 400 },
  ];

  it("当前页取「顶边已越过视口上沿」的那一页", () => {
    assert.equal(currentPageOf(boxes, 0), 1);
    assert.equal(currentPageOf(boxes, 100), 1);
    assert.equal(currentPageOf(boxes, 802), 1, "还差 2px 到第二页");
    assert.equal(currentPageOf(boxes, 804), 2);
    assert.equal(currentPageOf(boxes, 1000), 2);
    assert.equal(currentPageOf(boxes, 99999), 3);
  });

  it("1 像素容差吃掉亚像素滚动位置（触控板 / 高 DPI）", () => {
    assert.equal(currentPageOf(boxes, 803.2), 2);
    assert.equal(currentPageOf([], 10), 1, "没有页时不是 0 页");
  });

  it("参考线（视口 1/4）让「目标页顶端刚进视口一点」也算它当前", () => {
    // 滚到第 2 页页首上方 100px（命中在页首时的高亮滚动就是这样）：
    // 按视口上沿判是第 1 页，按视线落点判是第 2 页
    assert.equal(currentPageOf(boxes, 704), 1);
    assert.equal(currentPageOf(boxes, 704, 114), 2);
  });

  it("跳页 = 目标页顶端（可留 offset），越界夹到首尾", () => {
    assert.equal(scrollTopForPage(boxes, 1), 0);
    assert.equal(scrollTopForPage(boxes, 2), 804);
    assert.equal(scrollTopForPage(boxes, 2, 12), 792);
    assert.equal(scrollTopForPage(boxes, 99), 1608);
    assert.equal(scrollTopForPage(boxes, 0), 0);
  });
});

describe("引用跳转：等排版就绪再滚（jumpAction）", () => {
  it("新跳转在排版没就绪时挂起，就绪后才滚", () => {
    // 从「PDF 没开」点引用：跳转到达的那一拍文档还在解析 / 面板还没量到宽度，
    // 页元素 0 高——这一拍不能算完，要等下一次依赖变化再重试
    assert.equal(jumpAction({ jumpToken: 7, appliedToken: null, ready: false }), "wait");
    assert.equal(jumpAction({ jumpToken: 7, appliedToken: null, ready: true }), "scroll");
  });

  it("落点回报之后就定了：之后改窗口 / 缩放不再把人从原文甩到页首", () => {
    assert.equal(jumpAction({ jumpToken: 7, appliedToken: 7, ready: true }), "idle");
    assert.equal(jumpAction({ jumpToken: 7, appliedToken: 7, ready: false }), "idle");
  });

  it("新一跳（token 变了）照常滚；没有跳转就无事发生", () => {
    assert.equal(jumpAction({ jumpToken: 8, appliedToken: 7, ready: true }), "scroll");
    assert.equal(jumpAction({ jumpToken: 8, appliedToken: 7, ready: false }), "wait");
    assert.equal(jumpAction({ jumpToken: null, appliedToken: 7, ready: true }), "idle");
  });
});

describe("落点锚：只有落点自己记位置，任何导航 / 自滚都作废（nextSyncAnchor）", () => {
  it("落地记下落点页与页内比例：之后的重排停在那一点", () => {
    assert.deepEqual(nextSyncAnchor({ kind: "landed", page: 2, at: 0.4 }), { page: 2, at: 0.4 });
    assert.deepEqual(nextSyncAnchor({ kind: "landed", page: 1, at: 0 }), { page: 1, at: 0 });
  });

  it("页内比例越界 / 不是数时夹进 0–1", () => {
    assert.deepEqual(nextSyncAnchor({ kind: "landed", page: 3, at: 1.7 }), { page: 3, at: 1 });
    assert.deepEqual(nextSyncAnchor({ kind: "landed", page: 3, at: Number.NaN }), { page: 3, at: 0 });
  });

  it("页码输入 / 翻页 / 缩略图 / 搜索 / 引用这类显式跳页让锚作废", () => {
    // 2026-12 独立验收 P3：落点在第 2 页 → 页码输入改 1 → 改窗口，曾被重排拉回第 2 页
    assert.equal(nextSyncAnchor({ kind: "navigated" }), null);
  });

  it("用户自己滚（任何输入方式）也让锚作废：重排停在他最后看的那一页", () => {
    assert.equal(nextSyncAnchor({ kind: "user-scrolled" }), null);
  });
});

describe("重排后把落点那一点摆回视口上部三分之一（scrollTopForAnchor）", () => {
  const boxes = [
    { top: 0, height: 1000 },
    { top: 1010, height: 1000 },
    { top: 2020, height: 1000 },
  ];

  it("记的是点不是页：页内 40% 处在视口 1/3 处，而不是停在页首", () => {
    // 2026-12 Mac 验收：1900×1000 落点后改一次窗口再改回，按页首摆，落点那一行（rel 856）
    // 掉出 827 的视口；按点摆，它回到视口上部三分之一
    assert.equal(scrollTopForAnchor(boxes, { page: 2, at: 0.4 }, 900), 1010 + 400 - 300);
  });

  it("页高随缩放变了，同一个比例还是同一行：按新页高算", () => {
    const zoomed = [
      { top: 0, height: 500 },
      { top: 510, height: 500 },
    ];
    assert.equal(scrollTopForAnchor(zoomed, { page: 2, at: 0.4 }, 300), 510 + 200 - 100);
  });

  it("越界夹住：落点在第一页顶上不会出负数；页号越界夹到首尾；没有页回 0", () => {
    assert.equal(scrollTopForAnchor(boxes, { page: 1, at: 0.05 }, 900), 0);
    assert.equal(scrollTopForAnchor(boxes, { page: 9, at: 0 }, 0), 2020);
    assert.equal(scrollTopForAnchor([], { page: 2, at: 0.5 }, 900), 0);
  });
});

describe("scroll 事件是谁滚的（scrollCause）：程序化 / 尺寸变化 / 用户", () => {
  const at = (top: number, clientHeight = 573, clientWidth = 434, scrollHeight = 9000) => ({
    top,
    scrollHeight,
    clientHeight,
    clientWidth,
  });

  it("落点刚设的位置回来的那次事件：程序化，不作废落点锚", () => {
    assert.equal(scrollCause(at(528), at(528), at(528)), "programmatic");
    // 取整误差 ±1px 也算
    assert.equal(scrollCause(at(528.5), at(528), at(528)), "programmatic");
  });

  it("键盘 PageUp 滚走：尺寸没变、位置不是我们设的——用户，作废落点锚", () => {
    // 2026-12 Mac 验收：落点后按 3 次 PageUp 到第 1 页，改窗口被拉回第 2 页。
    // 以前只在 wheel / pointerdown 上作废，键盘不经过这两个事件
    assert.equal(scrollCause(at(0), null, at(528)), "user");
    // 程序化设置还没被认领时用户就滚走了：位置对不上，同样是用户
    assert.equal(scrollCause(at(100), at(528), at(528)), "user");
  });

  it("改窗口 / 拖分栏：滚动层尺寸变了，浏览器夹紧 scrollTop 发的事件不算用户滚", () => {
    assert.equal(scrollCause(at(400, 827, 750), null, at(528)), "layout");
    assert.equal(scrollCause(at(400, 573, 434, 12000), at(528), at(528)), "layout");
  });

  it("没有任何基准（刚挂载还没滚过、也没设过）：不当成用户", () => {
    assert.equal(scrollCause(at(0), null, null), "layout");
  });
});

describe("SyncTeX 落点：与引用跳转共用同一条裁决（jumpAction）", () => {
  /** 真实 effect 把三个输入算成一个动作：页还没排好 → wait，排好了 → scroll，落地后 → idle */
  const decide = (input: { token: number | null; applied: number | null; laidOut: boolean }): string =>
    jumpAction({ jumpToken: input.token, appliedToken: input.applied, ready: input.laidOut });

  it("目标页还没排好（面板刚建 / 文档还在解析）：挂起，不能算完", () => {
    // 源码右键定位把项目 PDF 标签拉出来的那一拍：status=loading、滚动层 0 高、
    // 页元素 0 宽——算出的比例是 0，不能拿它去滚，也不能把这一跳当成已落地
    assert.equal(decide({ token: 3, applied: null, laidOut: false }), "wait");
  });

  it("页排好之后只滚一次：尺寸 / 缩放变化再来也不重复滚", () => {
    assert.equal(decide({ token: 3, applied: null, laidOut: true }), "scroll");
    // 同一跳落地后，ResizeObserver / 缩放把它重新叫进来：不能再抢滚动条
    assert.equal(decide({ token: 3, applied: 3, laidOut: true }), "idle");
    assert.equal(decide({ token: 3, applied: 3, laidOut: true }), "idle");
  });

  it("新落点（同一行再查一次 / 换一行）照常滚；没发起查找就无事发生", () => {
    assert.equal(decide({ token: 4, applied: 3, laidOut: true }), "scroll");
    assert.equal(decide({ token: null, applied: 3, laidOut: true }), "idle");
  });
});

describe("页内搜索", () => {
  const items = ["The renderer uses double buf-", "", "fering to avoid tearing. DOUBLE buffering!"];

  it("大小写不敏感，跨条目（换行断词）也能命中", () => {
    const hits = searchPageItems(items, "double buffering");
    assert.equal(hits.length, 2);
    assert.ok(hits.every((hit) => hit.end > hit.start));
  });

  it("空白与标点不敏感（归一化后按字母数字比）", () => {
    assert.deepEqual(searchPageItems(items, "  double-buffering ").length, 2);
    assert.deepEqual(searchPageItems(["图 1 结果"], "图1"), [{ start: 0, end: 2 }]);
  });

  it("归一化后为空的查询不匹配一切；没命中就是空数组", () => {
    assert.deepEqual(searchPageItems(items, "  ,.;; "), []);
    assert.deepEqual(searchPageItems(items, "zzz"), []);
  });

  it("命中数按页汇总，全局序号能还原成「第几页第几处」", () => {
    const counts = matchCounts([searchPageItems(items, "double buffering"), searchPageItems(["nothing"], "x")]);
    assert.deepEqual(counts, [2, 0]);
    assert.deepEqual(locateMatch(counts, 0), { page: 1, ordinal: 0 });
    assert.deepEqual(locateMatch(counts, 1), { page: 1, ordinal: 1 });
    assert.equal(locateMatch(counts, 2), null, "越界不猜一页");
  });

  it("n/m 导航：到头折回，未选中时向下取第一处、向上取最后一处", () => {
    assert.equal(stepMatch(-1, 3, 1), 0);
    assert.equal(stepMatch(-1, 3, -1), 2);
    assert.equal(stepMatch(2, 3, 1), 0);
    assert.equal(stepMatch(0, 3, -1), 2);
    assert.equal(stepMatch(0, 0, 1), -1);
  });
});

describe("预览偏好：缩放档与缩略图状态", () => {
  it("往返序列化保持三项", () => {
    const prefs = { zoom: "custom" as const, percent: 175, thumbnails: true };
    assert.deepEqual(parsePdfPrefs(serializePdfPrefs(prefs)), prefs);
  });

  it("缺省、坏 JSON、坏字段逐项退回默认（一个坏值不该让预览打不开）", () => {
    assert.deepEqual(parsePdfPrefs(null), DEFAULT_PDF_PREFS);
    assert.deepEqual(parsePdfPrefs("{not json"), DEFAULT_PDF_PREFS);
    assert.deepEqual(parsePdfPrefs(JSON.stringify({ zoom: "huge", percent: "x", thumbnails: 1 })), DEFAULT_PDF_PREFS);
    assert.deepEqual(parsePdfPrefs(JSON.stringify({ percent: 9999 })), {
      ...DEFAULT_PDF_PREFS,
      percent: 400,
    });
  });
});

describe("带着查询打开的 PDF：查询留在查找框里（findQueryOnOpen）", () => {
  it("改动对照的两版 PDF 带着被改那一句打开：加载后照样去搜它，不被清空", () => {
    // 2026-12 Mac 验收：以前加载时一律清空，两版 PDF 永远停在第 1 页、没有红绿高亮
    assert.equal(findQueryOnOpen("Sentence marker 2: the effect is modest."), "Sentence marker 2: the effect is modest.");
  });

  it("普通打开（没有查询）：查找框是空的", () => {
    assert.equal(findQueryOnOpen(undefined), "");
  });
});

describe("改动对照：按正文版心适宽（textBlockOf / fitTextScale）", () => {
  it("版心 = 文字条目的水平并集；空条目与越界部分不算", () => {
    const items = [
      { x: 126, width: 300 },
      { x: 140, width: 345 },
      { x: 300, width: 0 },
      { x: 600, width: 40 },
    ];
    assert.deepEqual(textBlockOf(items, 612), { left: 126, width: 612 - 126 });
    assert.deepEqual(textBlockOf([{ x: 126, width: 345 }], 612), { left: 126, width: 345 });
  });

  it("一条可用的都没有（扫描件）：null，调用方退回整页适宽", () => {
    assert.equal(textBlockOf([], 612), null);
    assert.equal(textBlockOf([{ x: 10, width: 0 }, { x: Number.NaN, width: 5 }], 612), null);
  });

  it("434px 的右栏里按版心适宽，正文不小于界面 xs（11px）；整页适宽只有 7.6px", () => {
    // 2026-12 Mac 验收：右栏 434px、两版并排各 216px、适页 22%，正文读不了
    const block = { left: 126, width: 345 };
    const byText = fitTextScale(434, block, 612);
    const byPage = fitTextScale(434, null, 612);
    assert.ok(11 * byText >= 11, `版心适宽的 11pt 正文 ${11 * byText}px`);
    assert.ok(11 * byPage < 8, `整页适宽的 11pt 正文 ${11 * byPage}px`);
  });

  it("宽面板里不超过 100%：叠放时正文不被放到 20px 以上", () => {
    assert.equal(fitTextScale(1500, { left: 126, width: 345 }, 612), PDF_ZOOM_UNIT);
  });
});

describe("两版联动滚动（linkedScrollTop）", () => {
  it("一版被滚了多少，另一版跟着滚多少：两句始终停在同一高度", () => {
    assert.equal(linkedScrollTop(1626, 1506, 1480), 1600);
    assert.equal(linkedScrollTop(1426, 1626, 1600), 1400);
  });

  it("不滚到负数", () => {
    assert.equal(linkedScrollTop(0, 300, 100), 0);
  });
});
