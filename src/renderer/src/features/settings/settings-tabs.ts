/**
 * 设置页的页签清单（侧栏设置导航按它铺）。「插件」「记忆库」两个页签 2026-11-06 随功能转正常驻，
 * 不再挂实验开关。
 */
import type { IconName } from "../../shell/Icon";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";

export type SettingsTab =
  | "general"
  | "guide"
  | "preferences"
  /** 功能开关：哪些功能占界面、进提示词 */
  | "features"
  | "providers"
  | "migration"
  | "browser"
  | "voice"
  | "plugins"
  | "memory"
  | "experimental"
  /** LaTeX 论文：环境自检（preflight）面板 */
  | "latex"
  /** 实验功能「电脑使用」：只在 settings.experimentalFeatures["computer-use"] 开着时出现在导航里 */
  | "computer-use";

export interface SettingsTabDef {
  id: SettingsTab;
  icon: IconName;
}

export const SETTINGS_TABS: readonly SettingsTabDef[] = [
  { id: "general", icon: "sliders" },
  // 新手引导：全屏引导的唯一常驻入口（2026-11-07 用户：「应该在设置里有个独立的 tab」）
  { id: "guide", icon: FEATURE_ICON.guide },
  { id: "preferences", icon: "user" },
  { id: "features", icon: "layout-grid" },
  { id: "providers", icon: "cpu" },
  { id: "migration", icon: "download" },
  { id: "browser", icon: FEATURE_ICON.browser },
  { id: "voice", icon: "mic" },
  // 插件页的全屏版（右栏图标条的积木图标开的是右栏单列版，两处是同一个组件）
  { id: "plugins", icon: FEATURE_ICON.plugins },
  // 记忆库（原右侧图标条的入口，2026-11-06 挪进设置）
  { id: "memory", icon: FEATURE_ICON.memory },
  { id: "computer-use", icon: "monitor" },
  // LaTeX 论文：环境自检（preflight）面板
  { id: "latex", icon: FEATURE_ICON.files },
  { id: "experimental", icon: "flask-conical" },
];

/** 导航里列不列这一页：电脑使用跟实验开关走，LaTeX 跟「论文工具」走（侧栏导航与设置页的退回同用这一条） */
export function settingsTabShown(id: SettingsTab, on: { computerUse: boolean; paper: boolean }): boolean {
  if (id === "computer-use") return on.computerUse;
  if (id === "latex") return on.paper;
  return true;
}
