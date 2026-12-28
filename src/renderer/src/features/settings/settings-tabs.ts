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
  | "layout"
  | "features"
  | "providers"
  /** 互联电脑：共享工作区连的那些机器（SSH 目标、登录目录、测试连接）与「我的名字」 */
  | "cloud"
  | "migration"
  | "browser"
  | "voice"
  | "plugins"
  | "memory"
  | "experimental"
  /** LaTeX 论文：环境自检（preflight）面板 */
  | "latex"
  /** Office 文件：Word 导出（论文工具）与 OfficeCLI（Office 文件功能） */
  | "office"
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
  { id: "layout", icon: "panels-top-left" },
  { id: "features", icon: "layout-grid" },
  { id: "providers", icon: "cpu" },
  // 互联电脑（2026-12-05）：共享工作区要用；不用这个功能的人这一页是空态，不影响别的
  { id: "cloud", icon: FEATURE_ICON.interconnect },
  { id: "migration", icon: "download" },
  { id: "browser", icon: FEATURE_ICON.browser },
  { id: "voice", icon: "mic" },
  // 插件页的全屏版（右栏图标条的积木图标开的是右栏单列版，两处是同一个组件）
  { id: "plugins", icon: FEATURE_ICON.plugins },
  // 记忆库（原右侧图标条的入口，2026-11-06 挪进设置）
  { id: "memory", icon: FEATURE_ICON.memory },
  { id: "computer-use", icon: "monitor" },
  // LaTeX 论文：环境自检（preflight）面板
  { id: "latex", icon: FEATURE_ICON.paper },
  { id: "office", icon: FEATURE_ICON.office },
  { id: "experimental", icon: "flask-conical" },
];

export function settingsTabShown(
  id: SettingsTab,
  on: { computerUse: boolean; paper: boolean; office: boolean; browser: boolean },
): boolean {
  if (id === "computer-use") return on.computerUse;
  if (id === "latex") return on.paper;
  if (id === "office") return on.paper || on.office;
  if (id === "browser") return on.browser;
  return true;
}

/** 「Office 文件」页上的组：Word 导出跟论文工具，Office 跟 Office 文件功能；Word 导出在前 */
export function officeTabGroups(on: { paper: boolean; office: boolean }): readonly ("word" | "office")[] {
  return [...(on.paper ? (["word"] as const) : []), ...(on.office ? (["office"] as const) : [])];
}
