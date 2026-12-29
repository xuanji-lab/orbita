import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SIDEBAR_INTERCONNECT_LAYOUTS } from "../../../../shared/settings.ts";
import type { Messages } from "../../messages-en.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  CHAT_STATUS_CHOICES,
  chatStatusChoiceOf,
  layoutChosen,
  layoutGroups,
  PROCESS_VIEW_CHOICES,
  sampleTurn,
  SIDEBAR_INTERCONNECT_CHOICES,
  type ThumbPart,
  type ThumbSidePart,
  type ThumbSpec,
} from "./layout-choices.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const read = (path: string): string => readSource(new URL(path, import.meta.url));
const settingsView = read("./SettingsView.tsx");
const layoutView = read("./LayoutSettings.tsx");
const settingsCss = read("./settings-view.css");
const pickCss = read("./pictured-choice.css");

const valuesOf = <V extends string>(choices: readonly { value: V }[]): V[] => choices.map((choice) => choice.value);
const kinds = (parts: readonly (ThumbPart | ThumbSidePart)[]): string[] => parts.map((part) => part.kind);
const boxOf = (spec: ThumbSpec) => spec.main.find((part): part is Extract<ThumbPart, { kind: "box" }> => part.kind === "box");
const thumbOf = <V extends string>(choices: readonly { value: V; thumb: (t: Messages) => ThumbSpec }[], value: V, t: Messages = zh): ThumbSpec => {
  const found = choices.find((choice) => choice.value === value);
  assert.ok(found, `没有 ${value} 的卡`);
  return found.thumb(t);
};

/** 一张图的「结构」：每一块的种类与它里面的行的种类 / 图标 / 位置，不含字 */
function structure(spec: ThumbSpec): string {
  const main = spec.main.map((part) => {
    if (part.kind === "box") return `box[${part.rows.map((row) => (row.kind === "chapter" ? `chapter+${row.chips.length}` : `step:${row.icon}`)).join(",")}]`;
    if (part.kind === "head") return `head:${part.folded ? "folded" : "open"}`;
    return part.kind;
  });
  const side = spec.side === null ? "none" : spec.side.map((part) => (part.kind === "team" ? `team${part.rows.length}` : part.kind)).join(",");
  return JSON.stringify({ main, side, column: spec.column, card: spec.statusCard !== null });
}

/** 一张图里出现的全部字 */
function textsOf(spec: ThumbSpec): string[] {
  const out: string[] = [];
  for (const part of spec.main) {
    if (part.kind === "box") {
      for (const row of part.rows) out.push(row.text, ...(row.kind === "chapter" ? [row.tail, ...row.chips] : row.arg === null ? [] : [row.arg]));
    } else out.push(part.text);
  }
  for (const part of spec.side ?? []) {
    if (part.kind === "segments") out.push(...part.items);
    else if (part.kind === "label") out.push(part.text);
    else if (part.kind === "team") out.push(...part.rows.map((row) => row.text));
    else out.push(part.row.text);
  }
  if (spec.statusCard !== null) {
    out.push(...spec.statusCard.toggles.map((toggle) => toggle.text), spec.statusCard.progress.label, ...spec.statusCard.progress.steps);
  }
  return out;
}

describe("布局页签：三行、分组与显隐", () => {
  test("互联开着、在团队里：对话组（过程显示、状态卡）在前，侧栏组（互联在侧栏里）在后", () => {
    assert.deepEqual(layoutGroups({ interconnectOn: true, teamCount: 1 }), [
      { id: "chat", rows: ["processView", "chatStatus"] },
      { id: "sidebar", rows: ["sidebarInterconnect"] },
    ]);
  });

  test("互联关着（有团队也一样）、开着但不在任何团队里、团队名单还没读到：侧栏那组整个不出现，另两行照旧", () => {
    const chatOnly = [{ id: "chat", rows: ["processView", "chatStatus"] }];
    assert.deepEqual(layoutGroups({ interconnectOn: false, teamCount: 2 }), chatOnly);
    assert.deepEqual(layoutGroups({ interconnectOn: true, teamCount: 0 }), chatOnly);
    assert.deepEqual(layoutGroups({ interconnectOn: true, teamCount: null }), chatOnly);
  });

  test("页面按 layoutGroups 铺、按互联开关取值；不写页头说明句", () => {
    assert.match(layoutView, /const teams = useTeams\(\);/);
    assert.match(layoutView, /layoutGroups\(\{ interconnectOn: featureOn\(props\.settings, "interconnect"\), teamCount: teams === null \? null : teams\.teams\.length \}\)/);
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

describe("布局页签：每张图是那种排法下真界面的缩小版（带真字）", () => {
  test("同一行里的几张图结构两两不同（不只是字不同）", () => {
    for (const t of [zh, en]) {
      for (const row of [PROCESS_VIEW_CHOICES, CHAT_STATUS_CHOICES, SIDEBAR_INTERCONNECT_CHOICES] as const) {
        const shapes = row.map((choice: { thumb: (t: Messages) => ThumbSpec }) => structure(choice.thumb(t)));
        assert.equal(new Set(shapes).size, shapes.length, `有两张图结构一样：${shapes.join(" | ")}`);
      }
    }
  });

  test("三张过程图画的是同一轮：同一条用户消息、同两段话、同一句回答；差别只在排法", () => {
    for (const t of [zh, en]) {
      const turn = sampleTurn(t);
      for (const choice of PROCESS_VIEW_CHOICES) {
        const spec = choice.thumb(t);
        const texts = textsOf(spec);
        assert.equal(spec.main[0]?.kind === "bubble" && spec.main[0].text, turn.prompt, `${choice.value} 的气泡不是那条消息`);
        const last = spec.main.at(-1);
        assert.ok(last?.kind === "text" && last.text === turn.answer, `${choice.value} 最后不是那句回答`);
        for (const section of turn.sections) assert.ok(texts.includes(section.say), `${choice.value} 少了「${section.say}」`);
        assert.equal(spec.side, null);
        assert.equal(spec.statusCard, null);
      }
    }
  });

  test("按块：展开的抬头 + 一个框，每段一行、下面挂这段用到的工具小标签", () => {
    const thumb = thumbOf(PROCESS_VIEW_CHOICES, "chapters");
    assert.ok(thumb.main.some((part) => part.kind === "head" && !part.folded));
    const box = boxOf(thumb);
    assert.ok(box !== undefined);
    assert.equal(box.rows.length, sampleTurn(zh).sections.length);
    assert.ok(box.rows.every((row) => row.kind === "chapter" && row.chips.length > 0));
    assert.deepEqual(box.rows.flatMap((row) => (row.kind === "chapter" ? row.chips : [])), ["读文件 train.py", "搜索 warmup", "改文件 train.py", "跑命令 pytest -q"]);
  });

  test("铺开：同样的抬头与框，但每一步单占一行（话一行、每次工具一行）", () => {
    const thumb = thumbOf(PROCESS_VIEW_CHOICES, "flat");
    const box = boxOf(thumb);
    assert.ok(box !== undefined);
    assert.ok(box.rows.every((row) => row.kind === "step"));
    assert.deepEqual(
      box.rows.map((row) => (row.kind === "step" ? row.icon : "")),
      ["message-square", "file-text", "search", "message-square", "pencil-line", "terminal"],
    );
  });

  test("逐步铺开：没有抬头、没有框，每段话下面一行淡色的计数", () => {
    const thumb = thumbOf(PROCESS_VIEW_CHOICES, "steps");
    assert.deepEqual(kinds(thumb.main), ["bubble", "text", "meta", "text", "meta", "text"]);
    const metas = thumb.main.flatMap((part) => (part.kind === "meta" ? [part.text] : []));
    assert.deepEqual(metas, ["用时 9.0 秒 · 工具 2 · 读取 1 · grep 1", "用时 10.0 秒 · 工具 2 · 编辑 1 · bash 1"]);
  });

  test("和本机排在一起：侧栏先是「互联」与团队卡（团队、共享工作区、会话、队友），下面是本机的「任务」；没有两段切换", () => {
    const side = thumbOf(SIDEBAR_INTERCONNECT_CHOICES, "together").side;
    assert.ok(side !== null);
    assert.deepEqual(kinds(side), ["label", "team", "label", "row", "row"]);
    assert.equal(side[0]?.kind === "label" && side[0].text, zh.sidebar.sideLinked);
    const team = side[1];
    assert.ok(team?.kind === "team");
    assert.deepEqual(team.rows.map((row) => row.icon), ["layers", "folder", "dot", "users"]);
    assert.equal(team.rows[3]?.text, "队友 · 2 人，1 条在跑");
  });

  test("分开看：侧栏最上面是「本机 | 互联」两段切换，下面只有本机这一边的列表；没有团队卡", () => {
    const side = thumbOf(SIDEBAR_INTERCONNECT_CHOICES, "apart").side;
    assert.ok(side !== null);
    assert.deepEqual(side[0], { kind: "segments", items: ["本机", "互联"] });
    assert.ok(!kinds(side).includes("team"));
    assert.equal(side.filter((part) => part.kind === "row").length, 3);
  });

  test("状态卡：显示 = 对话区右上角有卡（不打岔、评论、进度 3/3）、对话列靠左让位；不显示 = 没有卡、对话列居中", () => {
    const shown = thumbOf(CHAT_STATUS_CHOICES, "shown");
    const hidden = thumbOf(CHAT_STATUS_CHOICES, "hidden");
    assert.ok(shown.statusCard !== null);
    assert.deepEqual(shown.statusCard.toggles.map((toggle) => toggle.text), [zh.channelHold.toggleName, zh.comments.status.name]);
    assert.equal(shown.statusCard.progress.label, zh.chatStatus.progress);
    assert.equal(shown.statusCard.progress.count, "3/3");
    assert.equal(shown.column, "start");
    assert.equal(hidden.statusCard, null);
    assert.equal(hidden.column, "center");
    assert.deepEqual(shown.main, hidden.main);
  });

  test("字跟界面语言走：英文界面下图里没有一个汉字", () => {
    for (const choice of [...PROCESS_VIEW_CHOICES, ...SIDEBAR_INTERCONNECT_CHOICES, ...CHAT_STATUS_CHOICES]) {
      const texts = textsOf((choice.thumb as (t: Messages) => ThumbSpec)(en));
      assert.ok(texts.length > 3);
      for (const text of texts) assert.doesNotMatch(text, /[\u4e00-\u9fff]/, `${choice.value}：「${text}」`);
    }
  });

  test("画法只用当前主题的 token：不挂 data-theme-preview、不放图片；图里的字只有一档字号", () => {
    assert.doesNotMatch(layoutView, /data-theme-preview|<img|url\(/);
    const block = settingsCss.slice(settingsCss.indexOf(".layout-thumb {"));
    assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|url\(/);
    assert.deepEqual([...block.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]), ["var(--font-size-xs)"]);
  });
});

describe("布局页签：用图选版式", () => {
  test("三行都是 PicturedQuestion，选项名是卡名、图是 LayoutThumb；不再用行（SettingRow）与主题卡的卡壳", () => {
    assert.equal([...layoutView.matchAll(/<ChoiceQuestion\b/g)].length, 3);
    assert.match(layoutView, /<PicturedQuestion\b/);
    assert.match(layoutView, /name: choice\.name\(t\),\s*picture: <LayoutThumb spec=\{choice\.thumb\(t\)\} \/>/);
    assert.doesNotMatch(layoutView, /<SettingRow\b|<PictureCard\b|theme-card/);
    assert.doesNotMatch(layoutView, /<SettingGroup /);
  });

  test("过程显示三列、状态卡与互联在侧栏里各两列：列数就是选项数", () => {
    assert.equal(PROCESS_VIEW_CHOICES.length, 3);
    assert.equal(CHAT_STATUS_CHOICES.length, 2);
    assert.equal(SIDEBAR_INTERCONNECT_CHOICES.length, 2);
  });
});
