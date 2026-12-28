import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { GUIDE } from "../onboarding/onboarding-pages.ts";
import { officeTabGroups, SETTINGS_TABS, settingsTabShown } from "./settings-tabs.ts";

describe("设置页签：新手引导是「通用」之后的独立一页", () => {
  test("登记在 general 之后第二个位置，图标走 FEATURE_ICON", () => {
    assert.deepEqual(SETTINGS_TABS.slice(0, 2).map((tab) => tab.id), ["general", "guide"]);
    assert.equal(SETTINGS_TABS[1]?.icon, FEATURE_ICON.guide);
  });

  test("每个页签中英都有名字；新手引导 = 「新手引导」/ Guide", () => {
    for (const tab of SETTINGS_TABS) {
      assert.ok(zh.settings.tabs[tab.id] !== "", `zh 缺 ${tab.id}`);
      assert.ok(en.settings.tabs[tab.id] !== "", `en 缺 ${tab.id}`);
    }
    assert.equal(zh.settings.tabs.guide, "新手引导");
    assert.equal(en.settings.tabs.guide, "Guide");
  });

  test("页签文案齐：从头看 / 已看过 · 可随时重看（中英）", () => {
    assert.equal(zh.settings.guideStart, "从头看");
    // 说明一行是「看 Orbita 能帮你做什么 · 已看过，可随时重看」：后半句里不再有 ·，免得一行两个点
    assert.equal(zh.settings.guideSeen, "已看过，可随时重看");
    assert.ok(!en.settings.guideSeen.includes("·"));
    assert.equal(zh.settings.guideTour, "一个课题从头走到尾");
    assert.ok(en.settings.guideStart !== "" && en.settings.guideSeen !== "");
    assert.ok(zh.settings.guideChapterOpen("开始").includes("开始"));
  });

  test("每章都有一句话简介（页签目录用），中英都不空、不换行", () => {
    for (const chapter of GUIDE) {
      for (const [lang, table] of [["zh", zh], ["en", en]] as const) {
        const blurb = table.onboarding.chapters[chapter.id].blurb;
        assert.ok(blurb !== "" && !blurb.includes("\n"), `${lang} ${chapter.id} 简介`);
      }
    }
  });

  test("「通用」里原来那行「再看一遍」已移除：入口只留新页签一处", () => {
    const view = readFileSync(new URL("./SettingsView.tsx", import.meta.url), "utf8");
    assert.ok(!view.includes("onboardingReplay"));
    assert.ok(!view.includes("t.settings.onboarding"));
    assert.ok(view.includes("<GuideSettings"));
    assert.equal(Object.keys(zh.settings).includes("onboardingReplay"), false);
  });
});

describe("设置导航：哪些页签跟开关走", () => {
  test("「功能」常驻在「布局」之后；LaTeX 跟「论文工具」、浏览器跟「浏览器」、电脑使用跟实验开关", () => {
    const ids = SETTINGS_TABS.map((tab) => tab.id);
    assert.equal(ids[ids.indexOf("layout") + 1], "features");
    assert.equal(zh.settings.tabs.features, "功能");
    assert.equal(en.settings.tabs.features, "Features");
    const on = { computerUse: true, paper: true, office: true, browser: true };
    assert.ok(ids.every((id) => settingsTabShown(id, on)));
    assert.equal(settingsTabShown("latex", { ...on, paper: false }), false);
    assert.equal(settingsTabShown("computer-use", { ...on, computerUse: false }), false);
    assert.equal(settingsTabShown("browser", { ...on, browser: false }), false);
    assert.ok(ids.filter((id) => id !== "browser").every((id) => settingsTabShown(id, { ...on, browser: false })));
    assert.equal(settingsTabShown("memory", { computerUse: false, paper: false, office: false, browser: false }), true);
    assert.equal(settingsTabShown("features", { computerUse: false, paper: false, office: false, browser: false }), true);
  });
});

describe("设置导航：「布局」页签", () => {
  test("在「偏好」之后、「功能」之前，常驻", () => {
    const ids = SETTINGS_TABS.map((tab) => tab.id);
    assert.equal(ids[ids.indexOf("preferences") + 1], "layout");
    assert.equal(ids[ids.indexOf("layout") + 1], "features");
    assert.equal(settingsTabShown("layout", { computerUse: false, paper: false, office: false, browser: false }), true);
    assert.equal(zh.settings.tabs.layout, "布局");
    assert.equal(en.settings.tabs.layout, "Layout");
  });

  test("图标是 panels-top-left，别的页签与功能都没用它，Icon.tsx 里登记过", () => {
    const layout = SETTINGS_TABS.find((tab) => tab.id === "layout");
    assert.equal(layout?.icon, "panels-top-left");
    assert.equal(SETTINGS_TABS.filter((tab) => tab.icon === "panels-top-left").length, 1);
    assert.ok(!(Object.values(FEATURE_ICON) as string[]).includes("panels-top-left"));
    const icons = readFileSync(new URL("../../shell/Icon.tsx", import.meta.url), "utf8");
    assert.match(icons, /"panels-top-left": panelsTopLeft,/);
  });

  test("指向这三项设置的地方都说「布局」，不再说「通用」或「外观」", () => {
    const places = [
      "../../App.tsx",
      "../context/chat-status-flag.ts",
      "../chat/process-view-context.ts",
      "../../shell/Sidebar.tsx",
      "../../messages-zh.ts",
      "../../messages-en.ts",
    ].map((path) => readFileSync(new URL(path, import.meta.url), "utf8"));
    const stale = /(通用|外观|General|Appearance)\s*›\s*(过程显示|互联在侧栏里|状态卡|Agent's work|Interconnect in the sidebar|Status card)|「状态」卡（设置 › 外观/;
    for (const text of places) assert.doesNotMatch(text, stale);
    assert.match(places[0] ?? "", /「状态」卡（设置 › 布局里的开关）/);
    assert.match(places[1] ?? "", /设置 › 布局里那一行切它/);
    assert.match(places[2] ?? "", /设置 › 布局 › 过程显示/);
    assert.match(places[3] ?? "", /设置 › 布局 › 互联在侧栏里/);
  });
});

describe("设置导航：「Office 文件」页签", () => {
  const off = { computerUse: false, paper: false, office: false, browser: false };

  test("紧跟在「LaTeX 论文」之后，图标是 FEATURE_ICON.office，中英名字", () => {
    const ids = SETTINGS_TABS.map((tab) => tab.id);
    assert.equal(ids[ids.indexOf("latex") + 1], "office");
    assert.equal(SETTINGS_TABS.find((tab) => tab.id === "office")?.icon, FEATURE_ICON.office);
    assert.equal(zh.settings.tabs.office, "Office 文件");
    assert.equal(en.settings.tabs.office, "Office files");
  });

  test("论文工具或 Office 文件任一开着就出现，两个都关才藏", () => {
    assert.equal(settingsTabShown("office", off), false);
    assert.equal(settingsTabShown("office", { ...off, paper: true }), true);
    assert.equal(settingsTabShown("office", { ...off, office: true }), true);
    assert.equal(settingsTabShown("office", { ...off, paper: true, office: true }), true);
    assert.equal(settingsTabShown("latex", { ...off, office: true }), false);
  });

  test("两组：Word 导出跟论文工具、Office 跟 Office 文件功能，Word 导出在前", () => {
    assert.deepEqual(officeTabGroups({ paper: true, office: true }), ["word", "office"]);
    assert.deepEqual(officeTabGroups({ paper: true, office: false }), ["word"]);
    assert.deepEqual(officeTabGroups({ paper: false, office: true }), ["office"]);
    assert.deepEqual(officeTabGroups({ paper: false, office: false }), []);
  });

  test("页签藏起来时退回通用页（与 LaTeX 论文同一个退法）；导航与内容用同一份开关", () => {
    const view = readFileSync(new URL("./SettingsView.tsx", import.meta.url), "utf8");
    const sidebar = readFileSync(new URL("../../shell/Sidebar.tsx", import.meta.url), "utf8");
    const page = readFileSync(new URL("./OfficeFilesSettings.tsx", import.meta.url), "utf8");
    assert.match(view, /SETTINGS_TABS\.find\(\(tab\) => tab\.id === props\.tab && settingsTabShown\(tab\.id, \{ computerUse, paper: paperOn, office: officeOn, browser: browserOn \}\)\) \?\?\s*SETTINGS_TABS\[0\]/);
    assert.match(view, /props\.tab === "office" && settingsTabShown\("office", \{ computerUse, paper: paperOn, office: officeOn, browser: browserOn \}\) \? \([\s\S]{0,300}<OfficeFilesSettings settings=\{props\.settings\} onChange=\{props\.onSettingsChange\} \/>/);
    assert.match(view, /const officeOn = featureOn\(props\.settings, "office"\);/);
    assert.match(sidebar, /settingsTabShown\(tab\.id, \{ computerUse, paper: paperOn, office: officeOn, browser: browserOn \}\)/);
    assert.match(sidebar, /const officeOn = useFeature\("office"\);/);
    assert.match(page, /officeTabGroups\(\{ paper: featureOn\(props\.settings, "paper"\), office: featureOn\(props\.settings, "office"\) \}\)/);
    assert.match(page, /group === "word" \? \(\s*<WordExportSettings /);
    assert.match(page, /<OfficeCliSection /);
  });

  test("通用页不再有这两组；通用读作 我 · 外观 · 智能体 · 数据 · 软件更新", () => {
    const view = readFileSync(new URL("./SettingsView.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(view, /WordExportSettings|OfficeCliSection|t\.settings\.office\./);
    const general = view.slice(view.indexOf("function General("), view.indexOf("function ExperimentalSettings("));
    const order = [...general.matchAll(/<MeGroup \/>|<SettingGroup label=\{t\.settings\.(\w+)\}>|<UpdateCard \/>/g)].map((m) => m[1] ?? m[0]);
    assert.deepEqual(order, ["<MeGroup />", "appearance", "agent", "data", "<UpdateCard />"]);
  });
});
