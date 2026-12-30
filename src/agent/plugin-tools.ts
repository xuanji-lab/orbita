import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { RequestBroker } from "./request-broker.ts";
import { oneLineName, oneLinePath } from "../shared/name-chars.ts";
import type { PluginAgentInstallOutcome, PluginAgentListOutcome, PluginAgentPreviewOutcome, PluginInstallRow } from "../shared/plugin.ts";
import type { BoardSkippedCard, PluginBoardOutcome, PluginBoardResult } from "../shared/plugin-board.ts";

/** 四个插件工具的名字：runtime 的提示词稳定性指纹与测试都认这一份。 */
export const PLUGIN_TOOL_NAMES = ["install_plugin", "preview_plugin", "list_plugins", "show_plugin_board"] as const;

/**
 * agent 的插件工具：install_plugin / preview_plugin / list_plugins / show_plugin_board。
 *
 * 与 create_skill / add_mcp_server 同一条路（broker，见 request-broker.ts）：这一层**只是翻译**——
 * 参数 → pluginInstallRequest / pluginPreviewRequest / pluginListRequest → 等回执 → 工具结果。预览、路径校验、
 * 安装全在主进程（main/plugin/agent-requests.ts），agent 进程不碰 userData。
 *
 * **三个工具都立即返回，不等用户**（以前 install_plugin 挂起等用户点确认卡、超时 15 分钟，已删）。
 * install_plugin 要不要让用户点一下由主进程定：低风险直接装并在对话里留「已装上」一行；带 MCP / 范围是所有工作区
 * 则不装，留一行带「安装」的行并让这一轮结束。那一行的数据放进工具结果的 `details.pluginInstall`
 * （随会话落盘，渲染层据此画出那一行）。
 */

/** 讲给模型听的工具说明（字段说明在参数 schema 里，这里讲语义与会发生什么）。 */
const INSTALL_DESCRIPTION =
  "Install a plugin folder you have written (it must contain .claude-plugin/plugin.json and/or skills/<slug>/SKILL.md) " +
  "so its skills become available. The folder must be inside this session's workspace — put plugins you create at " +
  "<workspace>/plugins/<name>/. The install is a LINK: Orbita records the folder's path and re-reads it every turn, so " +
  "later edits to the folder take effect without installing again. " +
  "FIRST ask the user, in one plain sentence in their language, whether you may install it now, and call this tool only after they agree. " +
  "The call returns immediately; it never waits for the user. Two outcomes: " +
  '(1) "Installed": Orbita installed it and left a line "Installed <name> · [Uninstall]" in the conversation — do not repeat what the line says. ' +
  '(2) "Not installed yet": the plugin starts an MCP server, or is enabled for all workspaces, so ' +
  'Orbita did NOT install it and left a line with [Install] and [Details] in the conversation. End your turn right away: say in one short sentence that ' +
  "the line is waiting for the user's click (they can click it any time, also in a later session); do not repeat the command or the reason, the line already shows them. " +
  "Do not call this tool again for the same folder, do not poll, do not ask the same question in prose. " +
  "Problems in the folder (invalid manifest, a SKILL.md without description, a workflow step naming a skill that " +
  "does not exist, a name clash) are returned as an error: fix them and call again. " +
  'scope "workspace" (default inside a workspace) enables it only for this workspace; "global" for all workspaces (the user then always gets the line to click).';

const PREVIEW_DESCRIPTION =
  "Show the user the plugin folder you are drafting in the right pane of the app, WITHOUT installing it. " +
  "Call it once, right after you have written the manifest skeleton (.claude-plugin/plugin.json with at least the name and the description): the pane then shows the plugin being made — " +
  "its detail page, with a dashed 'not discussed yet' placeholder for each manifest section you have not filled in. " +
  "As you fill in sections (description, workflow, io, external, board), the pane grows them by itself within a few seconds, so do NOT call it again after each edit; " +
  "call it again only if the user says they cannot see it. The folder must be inside this session's workspace. " +
  "Returns immediately with what Orbita found (skills, workflow steps, board files, problems to fix before install_plugin). " +
  "Problems are normal while the draft is unfinished; they do not stop the pane from showing.";

const BOARD_DESCRIPTION =
  "Show a plugin's board cards to the user, as the result in this conversation. Call it at the END of running a plugin " +
  "(after its scripts have written the data the cards read), and when the user asks to see the board. " +
  "Orbita reads each card's template and its current data (or the sample data when the data file is still empty) and freezes them " +
  "into this conversation, so the cards keep looking like this even if the plugin changes later. " +
  "`plugin` is an installed plugin's name (enabled in this workspace), or the path of a plugin folder you are drafting inside the workspace " +
  "(a bare name also finds the draft at <workspace>/plugins/<name>/). `cards` optionally limits it to some card ids; default all cards. " +
  "If no card can be drawn the call fails; if some cards fail (template or data cannot be read, or an unknown card id) the reply lists them and you must fix them and call again. " +
  "Returns immediately. The reply tells you how much to say afterwards (the plugin's `tuned` flag): follow it.";

type Outcome = PluginAgentInstallOutcome | PluginAgentListOutcome | PluginAgentPreviewOutcome | PluginBoardOutcome;

/** 铸工具对。broker 由 runtime 持有并接回执。 */
export function createPluginTools(broker: RequestBroker, sessionId: string): ToolDefinition[] {
  /** 发请求并等回执；这一轮被停掉（signal abort）就放手（terminal-tools.ts 同款）。 */
  const call = async <T extends Outcome>(event: Record<string, unknown>, signal: AbortSignal | undefined): Promise<T> => {
    if (signal?.aborted === true) throw new Error("Stopped");
    const pending = broker.request<T>(event);
    if (signal === undefined) return pending;
    return Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true })),
    ]);
  };

  /** 路径参数：非空字符串，否则抛给模型一句能照着改的话。 */
  const pathOf = (params: unknown, tool: string): string => {
    const args = (params ?? {}) as Record<string, unknown>;
    const path = typeof args["path"] === "string" ? args["path"].trim() : "";
    if (path === "") throw new Error(`${tool} needs a non-empty path to the plugin folder`);
    return path;
  };

  const installPlugin: ToolDefinition = {
    name: "install_plugin",
    label: "install_plugin",
    description: INSTALL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path (or relative to the working directory) of the plugin folder, inside the workspace." },
        scope: { type: "string", enum: ["workspace", "global"], description: 'Where to enable it. Default: "workspace" inside a workspace session, otherwise "global".' },
      },
      required: ["path"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const path = pathOf(params, "install_plugin");
      const rawScope = ((params ?? {}) as Record<string, unknown>)["scope"];
      if (rawScope !== undefined && rawScope !== "workspace" && rawScope !== "global") {
        throw new Error(`scope must be "workspace" or "global", got ${JSON.stringify(rawScope)}`);
      }
      const result = await call<PluginAgentInstallOutcome>(
        { type: "pluginInstallRequest", sessionId, path, scope: rawScope ?? null },
        signal,
      );
      if (!result.ok) throw new Error(result.error);
      return {
        content: [{ type: "text", text: describeInstalled(result) }],
        // 对话里那一行的数据：随工具结果落盘，渲染层靠它画「已装上 / 安装」（already 没有行）
        details: result.row === null ? undefined : { pluginInstall: result.row },
      };
    },
  };

  const previewPlugin: ToolDefinition = {
    name: "preview_plugin",
    label: "preview_plugin",
    description: PREVIEW_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path (or relative to the working directory) of the plugin folder, inside the workspace." },
      },
      required: ["path"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const result = await call<PluginAgentPreviewOutcome>({ type: "pluginPreviewRequest", sessionId, path: pathOf(params, "preview_plugin") }, signal);
      if (!result.ok) throw new Error(result.error);
      return { content: [{ type: "text", text: describePreview(result) }], details: undefined };
    },
  };

  const listPlugins: ToolDefinition = {
    name: "list_plugins",
    label: "list_plugins",
    description:
      "List the plugins already available in this session's workspace (name, what it is for, its skills, the steps of its workflow, " +
      "where its folder is). Call it before creating a plugin, to reuse or extend one instead of duplicating it.",
    parameters: { type: "object", properties: {} } as never,
    async execute(_toolCallId, _params, signal) {
      const result = await call<PluginAgentListOutcome>({ type: "pluginListRequest", sessionId }, signal);
      if (!result.ok) throw new Error(result.error);
      return { content: [{ type: "text", text: describePlugins(result) }], details: undefined };
    },
  };

  const showBoard: ToolDefinition = {
    name: "show_plugin_board",
    label: "show_plugin_board",
    description: BOARD_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        plugin: { type: "string", description: "Installed plugin name, or the path of the draft plugin folder inside the workspace." },
        cards: { type: "array", items: { type: "string" }, description: "Optional card ids to show (from orbita.board.cards[].id). Default: all cards." },
      },
      required: ["plugin"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const plugin = typeof args["plugin"] === "string" ? args["plugin"].trim() : "";
      if (plugin === "") throw new Error("show_plugin_board needs a non-empty plugin name or folder path");
      const rawCards = args["cards"];
      if (rawCards !== undefined && (!Array.isArray(rawCards) || rawCards.some((id) => typeof id !== "string"))) {
        throw new Error("cards must be an array of card ids (strings)");
      }
      const cards = rawCards === undefined || rawCards.length === 0 ? null : (rawCards as string[]);
      const result = await call<PluginBoardOutcome>({ type: "pluginBoardRequest", sessionId, plugin, cards }, signal);
      if (!result.ok) throw new Error(result.error);
      // 一张卡都没画出来 = 工具没做成：抛错让模型看到 isError、自己去改模板 / 数据再调一次（不再「成功」返回一句「cards are shown」）
      const failure = boardFailure(result.board);
      if (failure !== null) throw new Error(failure);
      // 卡快照随工具结果落盘（details.pluginBoard），会话结果行与全局周看板都按它画
      return { content: [{ type: "text", text: describeBoard(result.board) }], details: { pluginBoard: result.board } };
    },
  };

  return [installPlugin, previewPlugin, listPlugins, showBoard];
}

/** 模型能自己修的没画出原因：模板读不出来 / 数据读不出来 / 卡 id 不在清单里。超上限（too-large / budget / repeat）不算，那是量的问题 */
const FIXABLE_SKIPS: ReadonlySet<BoardSkippedCard["reason"]> = new Set(["unknown-card", "template", "data"]);

function skipLines(skipped: readonly BoardSkippedCard[]): string {
  return skipped.map((skip) => `${skip.id}: ${skip.reason}${skip.detail === "" ? "" : ` (${oneLineName(skip.detail)})`}`).join("\n- ");
}

/**
 * 一张卡都没画出来（cards.length === 0）→ 错误文本（工具抛错，模型看到 isError）；画出来了返回 null。
 * 文本列出每张没画出的卡与原因（template / data 的 detail 原样带上），并写下一步。
 */
export function boardFailure(board: PluginBoardResult): string | null {
  if (board.cards.length > 0) return null;
  const head = `show_plugin_board drew no cards for "${oneLineName(board.displayName)}" (${oneLineName(board.plugin)}${board.source === "draft" ? ", draft" : ""}).`;
  if (board.skipped.length === 0) {
    return `${head} The plugin declares no board cards. Add cards under orbita.board.cards in its manifest (id, title, size, template, data), then call show_plugin_board again.`;
  }
  return (
    `${head} Nothing could be drawn:\n- ${skipLines(board.skipped)}\n` +
    "Fix the template or data file and call show_plugin_board again; if a card id is wrong, use the ids from the plugin's board manifest (orbita.board.cards[].id)."
  );
}

/**
 * show_plugin_board 回给模型的话（纯函数，带测试）。话术按清单 tuned 分两种：
 * 没磨合好 → 一两句说做了什么、请用户挑错；磨合好了 → 不再解释，除非用户问。
 * 画出了一部分、但有卡因 template / data / unknown-card 没画出：成功返回（画出来的照样给用户看），但不再说「The cards are shown」——
 * 先说哪几张没画出来、为什么，再要求模型在结束这一轮前改好并重调。
 */
export function describeBoard(board: PluginBoardResult): string {
  const lines: string[] = [];
  const n = board.cards.length;
  lines.push(
    `Shown ${n} card${n === 1 ? "" : "s"} of "${oneLineName(board.displayName)}" (${oneLineName(board.plugin)}${board.source === "draft" ? ", draft" : ""}) in the conversation; tuned=${board.tuned}.`,
  );
  const samples = [...new Set(board.cards.filter((card) => card.usingSample).map((card) => card.id))];
  if (samples.length > 0) lines.push(`Showing SAMPLE data (the data file is missing or empty): ${samples.join(", ")}.`);
  if (board.skipped.length > 0) lines.push(`Not shown:\n- ${skipLines(board.skipped)}`);
  const broken = board.skipped.filter((skip) => FIXABLE_SKIPS.has(skip.reason));
  if (broken.length > 0) {
    const ids = [...new Set(broken.map((skip) => skip.id))];
    lines.push(
      `These cards were NOT drawn and can be fixed: ${ids.join(", ")}. ` +
        `Fix them (template file, data file, or the card id) and call show_plugin_board again for those cards (cards: ${JSON.stringify(ids)}) before you finish this turn.`,
    );
    return lines.join("\n");
  }
  lines.push(
    board.tuned
      ? "The cards are shown. Do not explain them again unless the user asks."
      : "The cards are shown. In one or two sentences say what you did, and ask the user to point out anything wrong.",
  );
  return lines.join("\n");
}

/** 为什么没直接装（给模型的话）。 */
function pendingReason(reason: PluginInstallRow["reason"]): string {
  if (reason === "mcp") return "it starts an MCP server on the user's machine, so the user has to see the exact command first";
  if (reason === "global") return "it is enabled for all workspaces, so the user has to look first";
  // 旧行（档位删掉之前）才有 manual；新的安装结果走不到这里
  return "this session was in Manual permission mode, where every action needed the user's click";
}

/** 安装结果回给模型的话（纯函数，带测试）。 */
export function describeInstalled(outcome: Extract<PluginAgentInstallOutcome, { ok: true }>): string {
  const where = outcome.scope === "global" ? "all workspaces" : "this workspace";
  const parts = [
    outcome.skills.length > 0 ? `skills: ${outcome.skills.join(", ")}` : null,
    outcome.mcp.length > 0 ? `MCP servers: ${outcome.mcp.join(", ")}` : null,
  ].filter((part): part is string => part !== null);
  const brings = parts.length > 0 ? ` (${parts.join("; ")})` : "";
  if (outcome.kind === "pending") {
    return (
      `Not installed yet: "${oneLineName(outcome.name)}"${brings} was NOT installed because ${pendingReason(outcome.row.reason)}. ` +
      `A line with [Install] and [Details] is now in the conversation for ${where}. ` +
      "End your turn now: tell the user in one short sentence that the line is waiting for their click (they can click it any time, also later). " +
      "Do not repeat the command or the reason (the line already shows them), do not call install_plugin again for this folder unless you changed it, " +
      "and do not ask the same question in prose."
    );
  }
  const data = outcome.dataDir === "" ? "" : ` Plugin data folder: ${oneLinePath(outcome.dataDir)} (actions the user triggers in the plugin's board are appended to actions.jsonl there).`;
  if (outcome.kind === "already") {
    return (
      `Plugin "${oneLineName(outcome.name)}" is already installed from this folder${brings}; nothing new was shown. ` +
      `Your edits take effect on the next turn.${data}`
    );
  }
  return (
    `Installed plugin "${oneLineName(outcome.name)}" for ${where}${brings}. A line "Installed ${oneLineName(outcome.name)}" with [Uninstall] is now in the conversation; do not repeat what it says. ` +
    `It is linked to its folder, so later edits take effect on the next turn; its skills are loaded from the next turn on, not in this one.${data}`
  );
}

/** preview_plugin 回给模型的话（纯函数，带测试）。 */
export function describePreview(outcome: Extract<PluginAgentPreviewOutcome, { ok: true }>): string {
  const lines = [
    `The right pane now shows the draft "${oneLineName(outcome.name)}" (${oneLinePath(outcome.path)}). It re-reads the files by itself every few seconds; you do not need to call preview_plugin again after each edit.`,
    outcome.skills.length > 0 ? `skills: ${outcome.skills.join(", ")}` : "skills: none yet",
    outcome.workflow.length > 0 ? `workflow: ${outcome.workflow.map((title, index) => `${index + 1}. ${title}`).join(" → ")}` : "workflow: not written yet",
    outcome.boardFiles.length > 0
      ? `board files: ${outcome.boardFiles.map((file) => `${file.card === null ? "" : `${file.card}.`}${file.key} ${oneLinePath(file.path)}${file.exists ? "" : " (MISSING)"}`).join("; ")}`
      : "board files: none declared",
  ];
  if (outcome.installed) lines.push("A plugin with this name is already installed (you are editing it; the pane shows the draft folder).");
  if (outcome.issues.length > 0) lines.push(`Things to fix (before install_plugin; none of them stops the pane from showing):\n- ${outcome.issues.join("\n- ")}`);
  return lines.join("\n");
}

/** list_plugins 回给模型的话（纯函数，带测试）。 */
export function describePlugins(outcome: Extract<PluginAgentListOutcome, { ok: true }>): string {
  if (outcome.plugins.length === 0) return "No plugins are enabled in this workspace.";
  return outcome.plugins
    .map((plugin) => {
      const lines = [`- ${oneLineName(plugin.name)}${plugin.origin === "builtin" ? " (built into Orbita)" : ""}: ${oneLineName(plugin.description) || "(no description)"}`];
      if (plugin.skills.length > 0) lines.push(`  skills: ${plugin.skills.join(", ")}`);
      if (plugin.mcp.length > 0) lines.push(`  MCP servers: ${plugin.mcp.join(", ")}`);
      if (plugin.workflow.length > 0) lines.push(`  workflow: ${plugin.workflow.map((title, index) => `${index + 1}. ${title}`).join(" → ")}`);
      lines.push(`  folder: ${oneLinePath(plugin.root)}`);
      if (plugin.dataDir !== "") lines.push(`  data folder: ${oneLinePath(plugin.dataDir)}`);
      return lines.join("\n");
    })
    .join("\n");
}
