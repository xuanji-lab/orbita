import { describe, it } from "node:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { FEATURE_IDS } from "../../shared/settings.ts";
import { fileURLToPath } from "node:url";
import { FEATURE_SWITCHES, matchingPreset, presetPatch, panelSwitchedOff } from "./feature-switches.ts";
import { SETTINGS_TABS, type SettingsTab } from "./features/settings/settings-tabs.ts";
import { FEATURE_ICON } from "./shell/feature-icons.ts";
import { readSource } from "../../shared/source-text.test-util.ts";

const PRESET_KEYS = ["memory", "automation", "sub-sessions", "paper", "docs-slides", "office", "terminal", "browser"];
const BUILT = [...PRESET_KEYS, "interconnect"];

describe("功能表（设置 › 功能）", () => {
  it("一行一个 FEATURE_IDS，顺序相同；做好的是九项（含互联），标题与一句话中英都有", () => {
    deepStrictEqual(
      FEATURE_SWITCHES.map((feature) => feature.id),
      [...FEATURE_IDS],
    );
    deepStrictEqual(
      FEATURE_SWITCHES.filter((feature) => feature.built).map((feature) => feature.id),
      BUILT,
    );
    for (const feature of FEATURE_SWITCHES) {
      for (const text of [feature.title.zh, feature.title.en, feature.line.zh, feature.line.en]) {
        ok(text !== "" && !text.includes("\n"), `${feature.id} 的文案`);
      }
    }
  });

  it("卡片上的句子与拍板的原话一致", () => {
    const line = (id: string): string | undefined => FEATURE_SWITCHES.find((feature) => feature.id === id)?.line.zh;
    strictEqual(line("memory"), "记住你讲过的偏好和决定，下次不用重讲。");
    strictEqual(line("automation"), "到点自己回来接着干，长任务不用守着。");
    strictEqual(line("sub-sessions"), "把能并行的活分出去，各用各的上下文。");
    strictEqual(line("paper"), "编译 LaTeX、整理参考文献、导出 Word。");
    strictEqual(line("docs-slides"), "在右侧面板里写文档、做幻灯片。");
    strictEqual(line("office"), "读写 Word、Excel、PPT 文件。");
    strictEqual(line("terminal"), "智能体跑的命令开在你看得见的终端里。");
    strictEqual(line("browser"), "让智能体用内置浏览器查网页、点页面。");
    strictEqual(line("interconnect"), "把别的电脑接进来，让智能体在那边干活。");
  });
});

describe("presetPatch：预设只写做好了的八项，成员开、其余关", () => {
  it("写代码：记忆、自动化、子会话、可见终端、浏览器", () => {
    deepStrictEqual(presetPatch("code"), {
      memory: true,
      automation: true,
      "sub-sessions": true,
      paper: false,
      "docs-slides": false,
      office: false,
      terminal: true,
      browser: true,
    });
  });
  it("写论文：记忆、自动化、论文工具、文档与演示、浏览器", () => {
    deepStrictEqual(presetPatch("paper"), {
      memory: true,
      automation: true,
      "sub-sessions": false,
      paper: true,
      "docs-slides": true,
      office: false,
      terminal: false,
      browser: true,
    });
  });
  it("办公文档：记忆、文档与演示、Office 文件、浏览器", () => {
    deepStrictEqual(presetPatch("office"), {
      memory: true,
      automation: false,
      "sub-sessions": false,
      paper: false,
      "docs-slides": true,
      office: true,
      terminal: false,
      browser: true,
    });
  });
  it("全部打开：八项都开；没做好的键一个不碰", () => {
    const all = presetPatch("all");
    deepStrictEqual(Object.keys(all), PRESET_KEYS);
    ok(Object.values(all).every((value) => value === true));
    for (const preset of ["code", "paper", "office"] as const) {
      deepStrictEqual(Object.keys(presetPatch(preset)), PRESET_KEYS);
    }
  });
});

describe("panelSwitchedOff：右栏面板跟着所属功能", () => {
  it("自动化 / 子会话 / 文档与演示 / 可见终端各自的面板，浏览器的右栏条目；别的不受影响", () => {
    ok(panelSwitchedOff("automation", ["automation"]));
    ok(panelSwitchedOff("subsessions", ["sub-sessions"]));
    ok(panelSwitchedOff("docs", ["docs-slides"]));
    ok(panelSwitchedOff("slides", ["docs-slides"]));
    ok(panelSwitchedOff("terminal", ["terminal"]));
    ok(panelSwitchedOff("browser", ["browser"]));
    ok(!panelSwitchedOff("terminal", ["browser"]));
    ok(!panelSwitchedOff("browser", ["terminal"]));
    ok(!panelSwitchedOff("automation", ["memory", "paper", "office"]));
    ok(!panelSwitchedOff("files", ["paper", "office", "docs-slides"]));
    ok(!panelSwitchedOff("settings", [...FEATURE_IDS]));
  });
});

describe("matchingPreset：预设键亮哪一个", () => {
  it("缺席（旧设置文件）= 全部打开；写过某个预设就亮那一个；手拨一项后谁也不亮", () => {
    strictEqual(matchingPreset({}), "all");
    for (const preset of ["code", "paper", "office", "all"] as const) strictEqual(matchingPreset({ features: presetPatch(preset) }), preset);
    strictEqual(matchingPreset({ features: { ...presetPatch("code"), browser: false } }), null);
  });

  it("没做好的键与互联都不影响判定：预设不写互联，关了互联预设键照样亮", () => {
    strictEqual(matchingPreset({ features: { ...presetPatch("paper"), interconnect: false, "skills-plugins": false } }), "paper");
    strictEqual(matchingPreset({ features: { interconnect: false } }), "all");
    for (const preset of ["code", "paper", "office", "all"] as const) ok(!("interconnect" in presetPatch(preset)), preset);
  });
});

describe("功能卡的图标 = 这个功能在别处入口的图标", () => {
  const source = (path: string): string => readSource(fileURLToPath(new URL(path, import.meta.url)));
  const rail = source("./shell/RightRail.tsx") + source("./App.tsx");
  /** 右栏入口：id 那一行之后、下一个 id 之前写的 FEATURE_ICON 键 */
  const railIcon = (id: string): string | undefined => {
    const at = rail.search(new RegExp(`id: "${id}"`));
    if (at < 0) return undefined;
    const rest = rail.slice(at + 1);
    const next = rest.search(/id: "/);
    const key = /icon: FEATURE_ICON\.(\w+)/.exec(next < 0 ? rest : rest.slice(0, next))?.[1];
    return key === undefined ? undefined : (FEATURE_ICON as Record<string, string>)[key];
  };
  const tabIcon = (id: SettingsTab): string | undefined => SETTINGS_TABS.find((tab) => tab.id === id)?.icon;
  const card = (id: string): string | undefined => FEATURE_SWITCHES.find((feature) => feature.id === id)?.icon;

  it("设置页签：记忆、浏览器、LaTeX 论文、互联", () => {
    deepStrictEqual(
      [card("memory"), card("browser"), card("paper"), card("interconnect")],
      [tabIcon("memory"), tabIcon("browser"), tabIcon("latex"), tabIcon("cloud")],
    );
    strictEqual(card("interconnect"), "blend");
  });

  it("做好的卡两两不同图标", () => {
    const built = FEATURE_SWITCHES.filter((feature) => feature.built);
    strictEqual(new Set(built.map((feature) => feature.icon)).size, built.length, built.map((feature) => `${feature.id}:${feature.icon}`).join(" "));
  });

  it("右栏入口：自动化、子会话、文档、终端、浏览器", () => {
    deepStrictEqual(
      [card("automation"), card("sub-sessions"), card("docs-slides"), card("terminal"), card("browser")],
      [railIcon("automation"), railIcon("subsessions"), railIcon("docs"), railIcon("terminal"), railIcon("browser")],
    );
  });

  it("功能卡与入口都从 FEATURE_ICON 取；设置页签「互联」读表，不写字面量", () => {
    for (const feature of FEATURE_SWITCHES.filter((each) => each.built)) {
      ok((Object.values(FEATURE_ICON) as string[]).includes(feature.icon), feature.id);
    }
    ok(/\{ id: "cloud", icon: FEATURE_ICON\.interconnect \}/.test(source("./features/settings/settings-tabs.ts")));
  });
});
