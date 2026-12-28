/**
 * 关掉一张功能卡，下一轮的工具清单里就没有它的工具：名单与各工厂真实产出的名字逐组对账，
 * 再用同一个过滤器过一遍一份全开时的清单。真模型请求本机发不出去，这里截的是开轮装配的最后一步。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { FEATURE_IDS, type FeatureId } from "../shared/settings.ts";
import { RequestBroker } from "./request-broker.ts";
import { createAutomationTools } from "./automation-tools.ts";
import { createBrowserTools } from "./browser-tools.ts";
import { createChannelTools } from "./channel-tools.ts";
import { createDocTools } from "./doc-tools.ts";
import { createDocxExportTools } from "./docx-export-tools.ts";
import { createDocxTools } from "./docx-tools.ts";
import { createLatexTools } from "./latex-tools.ts";
import { createMemoryTools } from "./memory-tools.ts";
import { createOfficeTools } from "./office-tools.ts";
import { createSlidesTools } from "./slides-tools.ts";
import { createSubAgentTools } from "./sub-agent-tools.ts";
import { createTerminalTools } from "./terminal-tools.ts";
import { createPreferenceTool, createStoreTools } from "./store-tools.ts";
import { createTaskTools } from "./task-tools.ts";
import { FEATURE_TOOL_NAMES, switchedOffToolNames, withoutSwitchedOff } from "./feature-tools.ts";

const broker = new RequestBroker(() => undefined);
const roots = { cwd: "/w", writeRoots: ["/w"], workspaceId: null, imageReadRoots: [] };

const BY_FEATURE: Record<"memory" | "automation" | "sub-sessions" | "paper" | "docs-slides" | "office" | "terminal" | "browser", ToolDefinition[]> = {
  memory: createMemoryTools(broker, "s", { scope: { workspaceId: null, cwd: "/w" }, turn: () => 1 }),
  automation: createAutomationTools(broker, "s"),
  "sub-sessions": [
    ...createChannelTools(broker, "s", "root"),
    ...createChannelTools(broker, "s", "child"),
    ...createSubAgentTools(broker, "s"),
  ],
  paper: [
    ...createLatexTools(broker, "s", { cwd: "/w", writeRoots: ["/w"] }),
    ...createDocxExportTools(broker, "s", { cwd: "/w" }),
  ],
  "docs-slides": [
    ...createSlidesTools(broker, "s", { ...roots, attachedImages: () => [] }),
    ...createDocTools(broker, "s", roots),
  ],
  office: [...createOfficeTools(broker, "s", { cwd: "/w" }), ...createDocxTools(broker, "s", "/w")],
  terminal: createTerminalTools(broker, "s", { cwd: "/w", authorizedDirs: ["/w"] }),
  browser: createBrowserTools(broker, "s"),
};

const ALWAYS = [
  ...createStoreTools(broker, "s"),
  createPreferenceTool(broker, null, () => undefined),
  ...createTaskTools(broker, "s", true),
];

const fullList = (): ToolDefinition[] => [...ALWAYS, ...Object.values(BY_FEATURE).flat()];
const names = (tools: readonly ToolDefinition[]): string[] => tools.map((tool) => tool.name);

describe("功能开关管的工具名单", () => {
  test("每张做好的卡：名单与工厂产出的名字一字不差", () => {
    for (const [id, tools] of Object.entries(BY_FEATURE)) {
      assert.deepEqual([...(FEATURE_TOOL_NAMES[id as FeatureId] ?? [])].sort(), names(tools).sort(), id);
    }
  });

  test("没做好的卡不管任何工具；各组之间不撞名", () => {
    for (const id of ["skills-plugins", "interconnect", "external-sessions"] as const) assert.equal(FEATURE_TOOL_NAMES[id], undefined);
    const all = Object.values(FEATURE_TOOL_NAMES).flat();
    assert.equal(new Set(all).size, all.length);
  });

  test("关一张：它的工具全不在，别的原样；全开时清单与输入一致", () => {
    assert.deepEqual(names(withoutSwitchedOff(fullList(), (tool) => tool.name, [])), names(fullList()));
    for (const [id, tools] of Object.entries(BY_FEATURE)) {
      const left = names(withoutSwitchedOff(fullList(), (tool) => tool.name, [id as FeatureId]));
      for (const name of names(tools)) assert.ok(!left.includes(name), `${id} 关着时 ${name} 还在`);
      assert.deepEqual(left, names(fullList()).filter((name) => !names(tools).includes(name)), id);
      assert.ok(left.includes("update_preferences") && left.includes("read_task") && left.includes("create_skill"));
    }
  });

  test("全关：只剩不归开关管的工具", () => {
    const left = names(withoutSwitchedOff(fullList(), (tool) => tool.name, [...FEATURE_IDS]));
    assert.deepEqual(left, names(ALWAYS));
    assert.equal(switchedOffToolNames([...FEATURE_IDS]).size, Object.values(BY_FEATURE).flat().length);
  });
});
