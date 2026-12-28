import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { SIDEBAR_INTERCONNECT_LAYOUTS } from "../../../../shared/settings.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  CHAT_STATUS_CHOICES,
  chatStatusChoiceOf,
  layoutChosen,
  layoutGroups,
  PROCESS_VIEW_CHOICES,
  SIDEBAR_INTERCONNECT_CHOICES,
  type ThumbPart,
  type ThumbSpec,
} from "./layout-choices.ts";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const settingsView = read("./SettingsView.tsx");
const layoutView = read("./LayoutSettings.tsx");
const themeView = read("./ThemeCard.tsx");

const valuesOf = <V extends string>(choices: readonly { value: V }[]): V[] => choices.map((choice) => choice.value);
const kinds = (parts: readonly ThumbPart[]): string[] => parts.map((part) => part.kind);
const boxOf = (spec: ThumbSpec, where: "main" | "side" = "main") => {
  const parts = (where === "main" ? spec.main : spec.side) ?? [];
  return parts.find((part): part is Extract<ThumbPart, { kind: "box" }> => part.kind === "box");
};
const thumbOf = <V extends string>(choices: readonly { value: V; thumb: ThumbSpec }[], value: V): ThumbSpec => {
  const found = choices.find((choice) => choice.value === value);
  assert.ok(found, `没有 ${value} 的卡`);
  return found.thumb;
};

describe("布局页签：三行、分组与显隐", () => {
  test("互联开着：对话组（过程显示、状态卡）在前，侧栏组（互联在侧栏里）在后", () => {
    assert.deepEqual(layoutGroups(true), [
      { id: "chat", rows: ["processView", "chatStatus"] },
      { id: "sidebar", rows: ["sidebarInterconnect"] },
    ]);
  });

  test("互联关着：侧栏那组整个不出现，另两行照旧", () => {
    assert.deepEqual(layoutGroups(false), [{ id: "chat", rows: ["processView", "chatStatus"] }]);
  });

  test("页面按 layoutGroups 铺、按互联开关取值；不写页头说明句", () => {
    assert.match(layoutView, /layoutGroups\(featureOn\(props\.settings, "interconnect"\)\)/);
    assert.doesNotMatch(layoutView, /Lead|lead|Info\b|info=/);
    assert.equal(Object.keys(zh.settings).includes("processViewInfo"), false);
    assert.equal(Object.keys(en.settings).includes("processViewInfo"), false);
    assert.equal(Object.keys(zh.chatStatus).includes("toggleInfo"), false);
    assert.equal(Object.keys(en.chatStatus).includes("toggleInfo"), false);
  });

  test("通用页不再有这三行，也不再用分段控件 / 开关画它们", () => {
    assert.doesNotMatch(settingsView, /processView/);
    assert.doesNotMatch(settingsView, /sidebarInterconnect/);
    assert.doesNotMatch(settingsView, /ChatStatusToggle|useChatStatusFlag|chatStatus\.toggle/);
    assert.match(settingsView, /props\.tab === "layout" \? \([\s\S]{0,300}<LayoutSettings settings=\{props\.settings\} onChange=\{props\.onSettingsChange\} \/>/);
  });
});

describe("布局页签：存的值与默认不变", () => {
  test("缺席 = 按块 / 分开看；旧用户选过的值原样是选中的那张", () => {
    assert.deepEqual(layoutChosen({}), { processView: "chapters", sidebarInterconnect: "apart" });
    assert.deepEqual(layoutChosen({ processView: "steps", sidebarInterconnect: "together" }), {
      processView: "steps",
      sidebarInterconnect: "together",
    });
    assert.equal(layoutChosen({ processView: "flat" }).processView, "flat");
  });

  test("点卡写回同一个设置键，状态卡走原来的 localStorage 钩子", () => {
    assert.match(layoutView, /props\.onChange\(\{ processView \}\)/);
    assert.match(layoutView, /props\.onChange\(\{ sidebarInterconnect \}\)/);
    assert.match(layoutView, /useChatStatusFlag\(\)/);
    assert.match(layoutView, /setOn\(next === "shown"\)/);
    assert.equal(chatStatusChoiceOf(true), "shown");
    assert.equal(chatStatusChoiceOf(false), "hidden");
  });
});

describe("布局页签：每个取值一张卡", () => {
  test("过程显示三张：按块 / 铺开 / 逐步铺开", () => {
    assert.deepEqual(valuesOf(PROCESS_VIEW_CHOICES), ["chapters", "flat", "steps"]);
    assert.deepEqual(PROCESS_VIEW_CHOICES.map((choice) => choice.name(zh)), ["按块", "铺开", "逐步铺开"]);
  });

  test("互联在侧栏里：每个 SidebarInterconnectLayout 都有卡，顺序是和本机排在一起 / 分开看", () => {
    assert.deepEqual(valuesOf(SIDEBAR_INTERCONNECT_CHOICES), [...SIDEBAR_INTERCONNECT_LAYOUTS]);
    assert.deepEqual(SIDEBAR_INTERCONNECT_CHOICES.map((choice) => choice.name(zh)), ["和本机排在一起", "分开看"]);
  });

  test("状态卡两张：不显示 / 显示（Hidden / Shown）", () => {
    assert.deepEqual(valuesOf(CHAT_STATUS_CHOICES), ["hidden", "shown"]);
    assert.deepEqual(CHAT_STATUS_CHOICES.map((choice) => choice.name(zh)), ["不显示", "显示"]);
    assert.deepEqual(CHAT_STATUS_CHOICES.map((choice) => choice.name(en)), ["Hidden", "Shown"]);
  });

  test("每张卡中英都有名字", () => {
    for (const choice of [...PROCESS_VIEW_CHOICES, ...SIDEBAR_INTERCONNECT_CHOICES, ...CHAT_STATUS_CHOICES]) {
      assert.ok(choice.name(zh).trim() !== "", `zh 缺 ${choice.value}`);
      assert.ok(choice.name(en).trim() !== "", `en 缺 ${choice.value}`);
    }
  });

  test("卡的表按取值键控（Record），加一个取值不补卡就过不了类型检查", () => {
    const source = read("./layout-choices.ts");
    assert.match(source, /PROCESS_VIEW_TABLE: Record<ProcessView,/);
    assert.match(source, /SIDEBAR_TABLE: Record<SidebarInterconnectLayout,/);
    assert.match(source, /CHAT_STATUS_TABLE: Record<ChatStatusChoice,/);
  });
});

describe("布局页签：缩略图画的是那种排法", () => {
  test("按块：抬头条 + 一个框，框里每段一行字、下面挂小标签", () => {
    const thumb = thumbOf(PROCESS_VIEW_CHOICES, "chapters");
    assert.ok(kinds(thumb.main).includes("head"));
    const box = boxOf(thumb);
    assert.ok(box !== undefined);
    assert.ok(box.rows.length >= 2);
    assert.ok(box.rows.every((row) => row.chips > 0));
  });

  test("铺开：抬头条 + 一个框，框里每一步单占一行（行比按块多、不挂标签）", () => {
    const thumb = thumbOf(PROCESS_VIEW_CHOICES, "flat");
    assert.ok(kinds(thumb.main).includes("head"));
    const box = boxOf(thumb);
    assert.ok(box !== undefined);
    assert.ok(box.rows.every((row) => row.chips === 0));
    assert.ok(box.rows.length > (boxOf(thumbOf(PROCESS_VIEW_CHOICES, "chapters"))?.rows.length ?? 0));
  });

  test("逐步铺开：没有抬头条、没有框，字与淡色的计数行交替排开", () => {
    const thumb = thumbOf(PROCESS_VIEW_CHOICES, "steps");
    assert.ok(!kinds(thumb.main).includes("head"));
    assert.equal(boxOf(thumb), undefined);
    const tones = thumb.main.flatMap((part) => (part.kind === "line" ? [part.tone] : []));
    assert.ok(tones.filter((tone) => tone === "meta").length >= 2);
  });

  test("三张过程图都只画对话区、都有用户气泡", () => {
    for (const choice of PROCESS_VIEW_CHOICES) {
      assert.equal(choice.thumb.side, null);
      assert.equal(choice.thumb.main[0]?.kind, "bubble");
    }
  });

  test("和本机排在一起：侧栏里先是互联的团队卡（框），下面是本机的列表；没有两段切换", () => {
    const side = thumbOf(SIDEBAR_INTERCONNECT_CHOICES, "together").side;
    assert.ok(side !== null);
    const at = kinds(side);
    assert.ok(at.indexOf("box") >= 0 && at.indexOf("box") < at.lastIndexOf("line"));
    assert.ok(!at.includes("segments"));
  });

  test("分开看：侧栏最上面是两段切换，下面只有一边的列表；没有团队卡", () => {
    const side = thumbOf(SIDEBAR_INTERCONNECT_CHOICES, "apart").side;
    assert.ok(side !== null);
    assert.equal(side[0]?.kind, "segments");
    assert.ok(!kinds(side).includes("box"));
  });

  test("状态卡：显示 = 对话区右上角有卡、对话列靠左让位；不显示 = 没有卡、对话列居中", () => {
    const shown = thumbOf(CHAT_STATUS_CHOICES, "shown");
    const hidden = thumbOf(CHAT_STATUS_CHOICES, "hidden");
    assert.equal(shown.statusCard, true);
    assert.equal(shown.column, "start");
    assert.equal(hidden.statusCard, false);
    assert.equal(hidden.column, "center");
    assert.deepEqual(shown.main, hidden.main);
  });

  test("画法只用当前主题的 token，不挂 data-theme-preview、不放图片与文字", () => {
    assert.doesNotMatch(layoutView, /data-theme-preview|<img|url\(/);
    assert.match(layoutView, /<span className="layout-thumb" aria-hidden="true">/);
    const css = read("./settings-view.css");
    const block = css.slice(css.indexOf(".layout-thumb {"));
    assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|url\(/);
  });
});

describe("布局页签：卡与主题行同一个卡壳", () => {
  test("主题卡与布局卡都用 PictureCard；卡壳给 aria-pressed，组有名字", () => {
    assert.match(themeView, /<PictureCard /);
    assert.match(layoutView, /<PictureCard\b/);
    const shell = read("./PictureCard.tsx");
    assert.match(shell, /<button type="button" className="theme-card" aria-pressed=\{props\.selected\} onClick=\{props\.onSelect\}/);
    assert.match(shell, /role="group" aria-label=\{props\.label\}/);
  });

  test("一行卡不折行，卡与卡之间的空隙比勾的外伸大（勾不碰下一张）", () => {
    const css = read("./settings-view.css");
    const row = /\.picture-card-row\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    assert.match(row, /flex-wrap:\s*nowrap/);
    assert.match(row, /gap:\s*var\(--space-3\)/);
    const check = /\.theme-card-check\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const reach = Number(/right:\s*-(\d+)px/.exec(check)?.[1]);
    const spacing = read("../../../../../design-system/tokens/spacing.css");
    const gap = Number(/--space-3:\s*([\d.]+)px;/.exec(spacing)?.[1]);
    assert.ok(reach > 0 && gap > reach, `勾外伸 ${reach}px，卡间距 ${gap}px`);
  });
});
