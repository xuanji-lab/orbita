/**
 * 设置 › 功能的单一表：每个可关的功能一行（图标、中英标题与一句话、属于哪些预设、占着右栏哪些面板）。
 * id 的唯一来源是 `@shared/settings` 的 FEATURE_IDS；`built: false` 的行还没做成开关，
 * 卡片不画、预设不碰它的键。做好一项 = 把它的 built 改成 true，再在各入口挂 `useFeature`。
 *
 * 文案中英内联而不进 messages-*，同 experimental-features.ts：一个功能的卡片文案放在一处。
 */
import { createContext, useContext } from "react";
import { FEATURE_IDS, type FeatureId } from "../../shared/settings.ts";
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
  /** 「全部打开」不列：它开所有项 */
  presets: readonly Exclude<FeaturePreset, "all">[];
  /** 关着时右栏不给开的面板 */
  panels: readonly RightPanelKind[];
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
    built: false,
    presets: ["code"],
    panels: [],
  },
  browser: {
    icon: FEATURE_ICON.browser,
    title: { zh: "浏览器", en: "Browser" },
    line: { zh: "让智能体用内置浏览器查网页、点页面。", en: "Lets the agent search and click through pages in the built-in browser." },
    built: false,
    presets: ["code", "paper", "office"],
    panels: [],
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
    built: false,
    presets: [],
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

/** 预设写进 settings.features 的补丁：做好了的项按成员开 / 关，没做好的键不碰 */
export function presetPatch(preset: FeaturePreset): Partial<Record<FeatureId, boolean>> {
  const patch: Partial<Record<FeatureId, boolean>> = {};
  for (const feature of FEATURE_SWITCHES) {
    if (!feature.built) continue;
    patch[feature.id] = preset === "all" || feature.presets.includes(preset);
  }
  return patch;
}

/** 这块右栏面板（右栏条目的 id 与面板同名）属于某个关着的功能吗 */
export function panelSwitchedOff(panel: string, off: readonly FeatureId[]): boolean {
  return off.some((id) => TABLE[id].panels.some((each) => each === panel));
}

/** settings.features 原值（App 提供）；缺席的项 = 开着 */
export const FeaturesContext = createContext<Readonly<Partial<Record<FeatureId, boolean>>>>({});

export function useFeature(id: FeatureId): boolean {
  return useContext(FeaturesContext)[id] !== false;
}
