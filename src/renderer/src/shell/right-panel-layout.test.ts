import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { docPanelLayout } from "../features/doc-panel/doc-panel-width.ts";
import { CHAT_COLUMN_ABS_MIN, CHAT_COLUMN_MIN, RIGHT_PANEL_WIDTH_FLOOR } from "../../../shared/settings.ts";
import { rightPanelLayout, SIDEBAR_GAP, SIDEBAR_RESTORE_SLACK, sidebarFitsBack } from "./right-panel-layout.ts";


/**
 * pane 与窗口的换算（2026-12-02 Mac 实测）：pane = 窗口 − 60（左右留白 + 右图标条），
 * 侧栏展开时再减「侧栏宽 + 12 的缝」。
 */
const paneOf = (windowWidth: number, sidebar: number | null): number =>
  windowWidth - 60 - (sidebar === null ? 0 : sidebar + SIDEBAR_GAP);

describe("rightPanelLayout —— 对话列留底线，右栏先让、侧栏再让、最后覆盖层", () => {
  it("D6 现场：1200 窗口、侧栏展开、记住的宽度 1387：右栏让到 360，对话列 480（旧规则 280）", () => {
    const pane = paneOf(1200, 288);
    strictEqual(pane, 840);
    deepStrictEqual(rightPanelLayout(pane, 1387, 1200), { overlay: false, width: 360 });
  });

  it("窗口够宽时用户记住的宽度原样生效（只受 1/3–2/3 约束）", () => {
    deepStrictEqual(rightPanelLayout(paneOf(1900, null), 700, 1900), { overlay: false, width: 700 });
    // 1900 收起侧栏：2P/3 = 1227，P − 480 = 1360 → 2/3 是上限
    deepStrictEqual(rightPanelLayout(paneOf(1900, null), 1387, 1900), { overlay: false, width: 1227 });
  });

  it("没记过宽度按默认 320", () => {
    deepStrictEqual(rightPanelLayout(paneOf(1440, 288), null, 1440), { overlay: false, width: 360 });
    deepStrictEqual(rightPanelLayout(1500, null, 1560), { overlay: false, width: 500 });
  });

  it("右栏到地板还放不下 480：并排但报 tight（请 App 收侧栏），对话列让到 pane − 260", () => {
    // 1000 窗口、侧栏展开：pane 640 → 右栏 260、对话列 380
    const pane = paneOf(1000, 288);
    deepStrictEqual(rightPanelLayout(pane, 1387, 1000), { overlay: false, width: RIGHT_PANEL_WIDTH_FLOOR, tight: true });
    strictEqual(pane - RIGHT_PANEL_WIDTH_FLOOR >= CHAT_COLUMN_ABS_MIN, true);
  });

  it("tight 的边界正好在 pane = 260 + 480", () => {
    strictEqual(rightPanelLayout(RIGHT_PANEL_WIDTH_FLOOR + CHAT_COLUMN_MIN, 1387, 1200).tight, undefined);
    strictEqual(rightPanelLayout(RIGHT_PANEL_WIDTH_FLOOR + CHAT_COLUMN_MIN - 1, 1387, 1200).tight, true);
  });

  it("连「右栏 260 + 对话 330」都放不下才转覆盖层；覆盖层宽不超过 320、给输入框露出 410", () => {
    strictEqual(rightPanelLayout(RIGHT_PANEL_WIDTH_FLOOR + CHAT_COLUMN_ABS_MIN, 320, 900).overlay, false);
    const narrow = rightPanelLayout(RIGHT_PANEL_WIDTH_FLOOR + CHAT_COLUMN_ABS_MIN - 1, 320, 900);
    strictEqual(narrow.overlay, true);
    strictEqual(narrow.width, 320);
    // 应用最小窗口 720、侧栏又被手动展开到 400：覆盖层守 300 的地板
    deepStrictEqual(rightPanelLayout(paneOf(720, 400), 1387, 720), { overlay: true, width: 300 });
  });

  it("窗口 < 960 不再一刀切转覆盖层：900 窗口侧栏收起时并排，对话列 ≥ 480", () => {
    const pane = paneOf(900, null);
    const layout = rightPanelLayout(pane, 1387, 900);
    strictEqual(layout.overlay, false);
    strictEqual(pane - layout.width >= CHAT_COLUMN_MIN, true);
  });

  it("表：记住 1387，900 / 1200 / 1600 × 侧栏收起 / 展开（288 默认、400 上限）", () => {
    // 900 的「侧栏展开」两行只是把规则本身钉住：真实窗口 <960 时侧栏由断点自动收起，
    // pane 走「收起」那一行；1200/1600 的展开行才是用户会看到的并排。
    const cases: Array<{
      window: number;
      sidebar: number | null;
      pane: number;
      width: number;
      chat: number;
      tight?: true;
      overlay?: true;
    }> = [
      { window: 900, sidebar: null, pane: 840, width: 360, chat: 480 },
      { window: 900, sidebar: 288, pane: 540, width: 320, chat: 220, overlay: true },
      { window: 1200, sidebar: null, pane: 1140, width: 660, chat: 480 },
      { window: 1200, sidebar: 288, pane: 840, width: 360, chat: 480 },
      { window: 1200, sidebar: 400, pane: 728, width: 260, chat: 468, tight: true },
      { window: 1600, sidebar: null, pane: 1540, width: 1027, chat: 513 },
      { window: 1600, sidebar: 288, pane: 1240, width: 760, chat: 480 },
      { window: 1600, sidebar: 400, pane: 1128, width: 648, chat: 480 },
    ];
    for (const c of cases) {
      const pane = paneOf(c.window, c.sidebar);
      const layout = rightPanelLayout(pane, 1387, c.window);
      const label = `窗口 ${c.window} 侧栏 ${c.sidebar ?? "收起"}`;
      strictEqual(pane, c.pane, label);
      strictEqual(layout.width, c.width, label);
      strictEqual(layout.overlay === true, c.overlay === true, label);
      strictEqual(layout.tight === true, c.tight === true, label);
      // 并排时对话列守底线：首选的 480，被侧栏挤到地板时也不低于绝对的 330。
      if (c.overlay !== true) strictEqual(pane - layout.width, c.chat, label);
      if (c.overlay !== true) strictEqual(pane - layout.width >= CHAT_COLUMN_ABS_MIN, true, label);
    }
  });

  it("矩阵：任何窗口 × 侧栏开合 × 记住的宽度，并排时对话列 ≥ 330、不报 tight 时 ≥ 480，右栏 ≥ 260", () => {
    for (let windowWidth = 720; windowWidth <= 3000; windowWidth += 20) {
      for (const sidebar of [null, 240, 288, 400]) {
        for (const wanted of [null, 0, 260, 320, 900, 1387, 4096]) {
          const pane = paneOf(windowWidth, sidebar);
          const layout = rightPanelLayout(pane, wanted, windowWidth);
          if (layout.overlay) {
            strictEqual(pane < RIGHT_PANEL_WIDTH_FLOOR + CHAT_COLUMN_ABS_MIN, true);
            continue;
          }
          const label = `窗口 ${windowWidth} 侧栏 ${sidebar} 记住 ${wanted}`;
          strictEqual(layout.width >= RIGHT_PANEL_WIDTH_FLOOR, true, label);
          strictEqual(pane - layout.width >= CHAT_COLUMN_ABS_MIN, true, label);
          if (layout.tight !== true) strictEqual(pane - layout.width >= CHAT_COLUMN_MIN, true, label);
        }
      }
    }
  });

  it("不回写：同一个记住的宽度，窗口变窄被夹、宽回来原样恢复", () => {
    const wanted = 700;
    strictEqual(rightPanelLayout(paneOf(1200, 288), wanted, 1200).width, 360);
    strictEqual(rightPanelLayout(paneOf(1900, 288), wanted, 1900).width, 700);
  });

  it("还没量到 pane：按想要的宽并排，不判覆盖层", () => {
    deepStrictEqual(rightPanelLayout(0, 600, 1200), { overlay: false, width: 600 });
    deepStrictEqual(rightPanelLayout(0, null, 1200), { overlay: false, width: 320 });
  });
});

describe("sidebarFitsBack —— 自动收起的侧栏什么时候还原", () => {
  it("1000 窗口收起后展开还是挤：不还原；拉到 1200 展开也不挤：还原", () => {
    strictEqual(sidebarFitsBack(rightPanelLayout, paneOf(1000, null), 288, 1387, 1000), false);
    strictEqual(sidebarFitsBack(rightPanelLayout, paneOf(1200, null), 288, 1387, 1200), true);
  });

  it("留了余量：贴着边界时不还原（不会展开 → 又挤 → 又收地来回跳）", () => {
    const exact = RIGHT_PANEL_WIDTH_FLOOR + CHAT_COLUMN_MIN + 288 + SIDEBAR_GAP;
    strictEqual(sidebarFitsBack(rightPanelLayout, exact, 288, 1387, 1200), false);
    strictEqual(sidebarFitsBack(rightPanelLayout, exact + SIDEBAR_RESTORE_SLACK, 288, 1387, 1200), true);
  });

  it("文档面板用它自己的规则判（被压窄也算挤）", () => {
    // 1200 窗口：展开侧栏后 pane 840 → 文档面板 squeezed，不还原
    strictEqual(sidebarFitsBack(docPanelLayout, paneOf(1200, null), 288, null, 1200), false);
    strictEqual(sidebarFitsBack(docPanelLayout, paneOf(2200, null), 288, null, 2200), true);
  });

  it("没量到 pane 不还原", () => {
    strictEqual(sidebarFitsBack(rightPanelLayout, 0, 288, 320, 1200), false);
  });
});
