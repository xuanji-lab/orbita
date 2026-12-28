/**
 * `built: false` 的项还没有各处的门：卡片不画，预设也不写它的键（写了就会关掉一个其实关不掉的功能）。
 * `presets: null`：做好了、有卡，但预设不碰它（互联：用哪类活和接没接别的电脑无关，老用户新用户都默认开着）。
 */
import { createContext, useContext } from "react";
import { FEATURE_IDS, featureOn, type AppSettings, type FeatureId } from "../../shared/settings.ts";
import type { LocalizedText } from "./experimental-features.ts";
import type { IconName } from "./shell/Icon.tsx";
import type { RightPanelKind } from "./shell/RightRail.tsx";
import { FEATURE_ICON } from "./shell/feature-icons.ts";

export const FEATURE_PRESETS = ["code", "paper", "office", "all"] as const;
export type FeaturePreset = (typeof FEATURE_PRESETS)[number];

export interface FeatureSwitch {
  icon: IconName;
  title: LocalizedText;
  line: LocalizedText;
  built: boolean;
  presets: readonly Exclude<FeaturePreset, "all">[] | null;
  panels: readonly (RightPanelKind | "browser")[];
}

const TABLE: Record<FeatureId, FeatureSwitch> = {
  memory: {
    icon: FEATURE_ICON.memory,
    title: { zh: "记忆", en: "Memory" },
    line: { zh: "记住你讲过的偏好和决定，下次不用重讲。", en: "Remembers the preferences and decisions you have shared, so you never repeat them." },
    built: true,
    presets: ["code", "paper", "office"],
    panels: [],
  },
  automation: {
    icon: FEATURE_ICON.automation,
    title: { zh: "自动化", en: "Automation" },
    line: { zh: "到点自己回来接着干，长任务不用守着。", en: "Comes back on time to carry on, so long tasks need no babysitting." },
    built: true,
    presets: ["code", "paper"],
    panels: ["automation"],
  },
  "sub-sessions": {
    icon: FEATURE_ICON.subsessions,
    title: { zh: "子会话", en: "Sub-sessions" },
    line: { zh: "把能并行的活分出去，各用各的上下文。", en: "Hands parallel work to sub-sessions, each with its own context." },
    built: true,
    presets: ["code"],
    panels: ["subsessions"],
  },
  paper: {
    icon: FEATURE_ICON.paper,
    title: { zh: "论文工具", en: "Paper tools" },
    line: { zh: "编译 LaTeX、整理参考文献、导出 Word。", en: "Compiles LaTeX, tidies references and exports to Word." },
    built: true,
    presets: ["paper"],
    panels: [],
  },
  "docs-slides": {
    icon: FEATURE_ICON.doc,
    title: { zh: "文档与演示", en: "Docs & slides" },
    line: { zh: "在右侧面板里写文档、做幻灯片。", en: "Writes documents and builds slides in the right panel." },
    built: true,
    presets: ["paper", "office"],
    panels: ["docs", "slides"],
  },
  office: {
    icon: FEATURE_ICON.office,
    title: { zh: "Office 文件", en: "Office files" },
    line: { zh: "读写 Word、Excel、PPT 文件。", en: "Reads and edits Word, Excel and PowerPoint files." },
    built: true,
    presets: ["office"],
    panels: [],
  },
  terminal: {
    icon: FEATURE_ICON.terminal,
    title: { zh: "可见终端", en: "Visible terminal" },
    line: { zh: "智能体跑的命令开在你看得见的终端里。", en: "Commands the agent runs open in a terminal you can watch." },
    built: true,
    presets: ["code"],
    panels: ["terminal"],
  },
  browser: {
    icon: FEATURE_ICON.browser,
    title: { zh: "浏览器", en: "Browser" },
    line: { zh: "让智能体用内置浏览器查网页、点页面。", en: "Lets the agent search and click through pages in the built-in browser." },
    built: true,
    presets: ["code", "paper", "office"],
    panels: ["browser"],
  },
  "skills-plugins": {
    icon: FEATURE_ICON.plugins,
    title: { zh: "技能与插件", en: "Skills & plugins" },
    line: { zh: "装上技能和插件，教智能体新本事。", en: "Adds skills and plugins that teach the agent new abilities." },
    built: false,
    presets: ["code", "paper", "office"],
    panels: [],
  },
  interconnect: {
    icon: FEATURE_ICON.interconnect,
    title: { zh: "互联", en: "Interconnect" },
    line: { zh: "把别的电脑接进来，让智能体在那边干活。", en: "Connects other computers so the agent can work on them." },
    built: true,
    presets: null,
    panels: [],
  },
  "external-sessions": {
    icon: FEATURE_ICON.externalSessions,
    title: { zh: "读别家会话", en: "Other apps' sessions" },
    line: { zh: "读你在别的 AI 工具里的会话。", en: "Reads your sessions from other AI tools." },
    built: false,
    presets: ["code"],
    panels: [],
  },
};

export const FEATURE_SWITCHES: readonly ({ id: FeatureId } & FeatureSwitch)[] = FEATURE_IDS.map((id) => ({ id, ...TABLE[id] }));

export function presetPatch(preset: FeaturePreset): Partial<Record<FeatureId, boolean>> {
  const patch: Partial<Record<FeatureId, boolean>> = {};
  for (const feature of FEATURE_SWITCHES) {
    if (!feature.built || feature.presets === null) continue;
    patch[feature.id] = preset === "all" || feature.presets.includes(preset);
  }
  return patch;
}

/** 做好的几项正好是哪个预设的样子（没有一个对得上 = null）：预设键据此亮起 */
export function matchingPreset(settings: Pick<AppSettings, "features">): FeaturePreset | null {
  return (
    FEATURE_PRESETS.find((preset) => {
      const patch = presetPatch(preset);
      return FEATURE_SWITCHES.every((feature) => !feature.built || feature.presets === null || featureOn(settings, feature.id) === patch[feature.id]);
    }) ?? null
  );
}

/** panel 收的是右栏条目 id：条目与面板同名 */
export function panelSwitchedOff(panel: string, off: readonly FeatureId[]): boolean {
  return off.some((id) => TABLE[id].panels.some((each) => each === panel));
}

export const FeaturesContext = createContext<Readonly<Partial<Record<FeatureId, boolean>>>>({});

export function useFeature(id: FeatureId): boolean {
  return useContext(FeaturesContext)[id] !== false;
}
