/**
 * 设置 › 功能里每张卡管的工具名。开轮时各组本来就按开关决定注不注册；这张表是最后一道：
 * 出站的工具清单与权限说明里的名单都过一遍，关着的功能一个名字也留不下。
 * 名单与工厂真实产出的名字对账在 feature-tools.test.ts。
 */
import type { FeatureId } from "../shared/settings.ts";
import { AUTOMATION_TOOL_NAMES } from "./automation-tools.ts";
import { DOCX_EXPORT_TOOL_NAMES } from "./docx-export-tools.ts";
import { LATEX_TOOL_NAMES } from "./latex-tools.ts";
import { MEMORY_TOOL_NAMES } from "./memory-tools.ts";
import { OFFICE_TOOL_NAMES } from "./office-tools.ts";
import { SUB_AGENT_TOOL_NAMES } from "./sub-agent-tools.ts";
import { TERMINAL_TOOL_NAMES } from "./terminal-tools.ts";

export const FEATURE_TOOL_NAMES: Partial<Record<FeatureId, readonly string[]>> = {
  memory: MEMORY_TOOL_NAMES,
  automation: AUTOMATION_TOOL_NAMES,
  "sub-sessions": ["delegate", "reply_subsession", "model_costs", "report_to_parent", ...SUB_AGENT_TOOL_NAMES],
  paper: [...LATEX_TOOL_NAMES, ...DOCX_EXPORT_TOOL_NAMES],
  "docs-slides": [
    "slides_create",
    "slides_read",
    "slides_write",
    "slides_edit",
    "slides_insert_image",
    "slides_export",
    "doc_open",
    "doc_insert_image",
    "doc_export",
  ],
  office: [...OFFICE_TOOL_NAMES, "read_docx", "edit_docx"],
  terminal: TERMINAL_TOOL_NAMES,
  browser: [
    "browser_navigate",
    "browser_observe",
    "browser_extract",
    "browser_wait_for",
    "browser_console_messages",
    "browser_network_requests",
    "browser_screenshot",
    "browser_tabs",
    "browser_scroll",
    "browser_click",
    "browser_type",
    "browser_press",
    "request_user_action",
  ],
};

export function switchedOffToolNames(featuresOff: readonly FeatureId[]): ReadonlySet<string> {
  return new Set(featuresOff.flatMap((id) => FEATURE_TOOL_NAMES[id] ?? []));
}

export function withoutSwitchedOff<T>(items: readonly T[], nameOf: (item: T) => string, featuresOff: readonly FeatureId[]): T[] {
  if (featuresOff.length === 0) return [...items];
  const off = switchedOffToolNames(featuresOff);
  return items.filter((item) => !off.has(nameOf(item)));
}
