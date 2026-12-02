import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "./agent-shapes.ts";
import type { AgentCommand } from "../shared/agent-ipc.ts";
import { RequestBroker } from "./request-broker.ts";
import { createTurnTools, turnToolFlags, type TurnInput } from "./turn-tools.ts";

type Submit = Extract<AgentCommand, { type: "submit" }>;

function submit(overrides: Partial<Submit> = {}): TurnInput {
  return {
    type: "submit",
    sessionId: "s1",
    text: "hi",
    cwd: "/tmp/ws",
    workspaceId: null,
    provider: { id: "p", api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "k" } as Submit["provider"],
    modelId: "m",
    thinkingLevel: "off",
    piSessionDir: "/tmp/pi",
    attachmentsDir: "/tmp/att",
    protectedPaths: [],
    skillsDirs: [],
    mcpServers: {},
    ...overrides,
  };
}

function names(command: TurnInput): string[] {
  const flags = turnToolFlags(command);
  return createTurnTools({
    command,
    flags,
    broker: new RequestBroker(() => undefined),
    mcpTools: [],
    planOptions: { planFirst: false, branch: () => [], state: { stopping: false } },
    branch: () => [],
    attachedImages: () => [],
    memoryTurn: () => 1,
    replyLang: () => undefined,
  }).map((tool) => tool.name);
}

const CHILD = { workbench: "/tmp/wb", attached: [], related: [{ sessionId: "p", relation: "parent" as const, label: "p", path: "/tmp/p" }] };

describe("turn-tools：两个内核共用的一轮工具装配", () => {
  it("根会话：记忆 / 自动化 / 插件 / 子智能体按命令开关装，子会话一律不装", () => {
    const root = submit({ sessionMemory: true, automationTools: true, pluginTools: true, subAgentTools: true });
    const off = { tools: false, allowNetwork: true, networkControlled: false };
    assert.deepEqual(turnToolFlags(root), { role: "root", memoryTools: true, automationTools: true, pluginTools: true, subAgentTools: true, computerUse: off });
    const child = submit({ sessionMemory: true, automationTools: true, pluginTools: true, subAgentTools: true, directories: CHILD });
    assert.deepEqual(turnToolFlags(child), { role: "child", memoryTools: false, automationTools: false, pluginTools: false, subAgentTools: false, computerUse: off });
  });

  it("工具清单与顺序：根会话有 delegate 一组，子会话换成 report_to_parent；可选组接在最后", () => {
    const root = names(submit({ sessionMemory: true, automationTools: true, pluginTools: true }));
    const child = names(submit({ directories: CHILD }));
    assert.ok(root.includes("delegate") && !root.includes("report_to_parent"));
    assert.ok(child.includes("report_to_parent") && !child.includes("delegate"));
    assert.ok(root.indexOf("memory_search") > root.indexOf("delegate"));
    assert.equal(root.at(-1), "automation_cancel");
    assert.equal(new Set(root).size, root.length, "工具名不重复");
  });
});

/**
 * 工具名的全序是提示缓存前缀的一部分（发给模型的工具数组从这张清单来）：
 * 顺序变了 = 每条会话的缓存从工具清单处失效一次。改顺序必须是有意的，连这张黄金名单一起改。
 * 顺序以换内核之前 main 的旧主循环（runtime.ts openTurn 的 customTools）为准。
 */
const ROOT_ORDER = [
  "read_pdf", "cite_pdf", "read_docx", "edit_docx", "show_image", "update_plan", "update_goal", "create_skill", "add_mcp_server",
  "install_plugin", "preview_plugin", "list_plugins", "show_plugin_board", "read_task",
  "browser_navigate", "browser_observe", "browser_extract", "browser_wait_for", "browser_console_messages",
  "browser_network_requests", "browser_screenshot", "browser_tabs", "browser_scroll", "browser_click", "browser_type",
  "browser_press", "request_user_action",
  "slides_create", "slides_read", "slides_write", "slides_edit", "slides_insert_image", "slides_export",
  "doc_open", "doc_insert_image", "doc_export",
  "terminal_open", "terminal_execute", "terminal_read", "terminal_list", "terminal_interrupt", "terminal_close",
  "compile_latex", "latex_packages", "edit_bib", "read_office", "edit_office", "export_docx",
  "delegate", "reply_subsession", "model_costs", "memory_search", "memory_revise", "memory_retire",
  "automation_create", "automation_list", "automation_cancel",
];

describe("turn-tools：工具名全序（黄金名单）", () => {
  it("根会话（插件 / 记忆 / 自动化全开）", () => {
    assert.deepEqual(names(submit({ sessionMemory: true, automationTools: true, pluginTools: true })), ROOT_ORDER);
  });

  it("电脑使用（实验开关 + Windows 都成立）：像素六件与沙箱浏览器十件接在宿主浏览器之后；只开关不在 Windows 不注册", () => {
    const on = { enabled: true, platformSupported: true, allowNetwork: true, networkControlled: true, uiLanguage: "en" as const };
    const at = ROOT_ORDER.indexOf("request_user_action") + 1;
    assert.deepEqual(names(submit({ sessionMemory: true, automationTools: true, pluginTools: true, computerUse: on })), [
      ...ROOT_ORDER.slice(0, at),
      "computer_screenshot", "computer_click", "computer_type", "computer_key", "computer_scroll", "computer_uia",
      "sandbox_navigate", "sandbox_observe", "sandbox_click", "sandbox_type", "sandbox_extract", "sandbox_wait",
      "sandbox_screenshot", "sandbox_upload", "sandbox_download", "sandbox_tabs",
      ...ROOT_ORDER.slice(at),
    ]);
    assert.deepEqual(names(submit({ sessionMemory: true, automationTools: true, pluginTools: true, computerUse: { ...on, platformSupported: false } })), ROOT_ORDER);
  });

  it("编排形态的主智能体（带 subAgentTools）：子智能体四件接在最后", () => {
    assert.deepEqual(names(submit({ sessionMemory: true, automationTools: true, pluginTools: true, subAgentTools: true })), [
      ...ROOT_ORDER,
      "create_sub_agent", "update_sub_agent", "revise_sub_agent_avatar", "list_sub_agents",
    ]);
  });

  it("子会话：没有插件 / 记忆 / 自动化，通道工具换成 report_to_parent", () => {
    const childOrder = ROOT_ORDER.filter(
      (name) => !/^(install_plugin|preview_plugin|list_plugins|show_plugin_board|delegate|reply_subsession|model_costs|memory_|automation_)/.test(name),
    );
    assert.deepEqual(names(submit({ sessionMemory: true, automationTools: true, pluginTools: true, directories: CHILD })), [...childOrder, "report_to_parent"]);
  });
});

describe("turn-tools：show_image 拿到会话工作台（main 的 251716ab6）", () => {
  it("白名单外的图拷进 <工作台>/shots/，回执给拷过去的路径", async () => {
    const workbench = await mkdtemp(join(tmpdir(), "orbita-tt-wb-"));
    const elsewhere = await mkdtemp(join(tmpdir(), "orbita-tt-src-"));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    await writeFile(join(elsewhere, "fig.png"), png);
    const command = submit({ cwd: "/tmp/ws-none", directories: { workbench, attached: [] } });
    const tools = createTurnTools({
      command,
      flags: turnToolFlags(command),
      broker: new RequestBroker(() => undefined),
      mcpTools: [],
      planOptions: { planFirst: false, branch: () => [], state: { stopping: false } },
      branch: () => [],
      attachedImages: () => [],
      memoryTurn: () => 1,
      replyLang: () => undefined,
    });
    const showImage = tools.find((tool) => tool.name === "show_image");
    assert.ok(showImage !== undefined);
    const result = await showImage.execute("c1", { paths: [join(elsewhere, "fig.png")] }, undefined, undefined, {} as ToolContext);
    assert.deepEqual(await readdir(join(workbench, "shots")), ["fig.png"]);
    // 在回执的正文里找路径（不在 JSON 串里找：Windows 的反斜杠在 JSON 里被转义成 \\\\，原样 includes 对不上）
    const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    assert.ok(text.includes(join(workbench, "shots", "fig.png")), text);
  });
});
