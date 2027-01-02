/**
 * 聊天探索（meta.kind = "chat"）那一轮的工具面：读用户给的文件、写进这条聊天自己的文件夹、用内置浏览器。
 *
 * 三道闸叠在一起，任何一道单独都能挡住越界：
 * 1. 名单：`CHAT_TOOL_NAMES` 减去关着的功能（`chatToolNames`）交给 pi 的 `tools`（全局白名单，内建与自定义同一个判定），
 *    智能体那一轮以后新加的工具不在名单里就到不了聊天；
 * 2. 装配：聊天的自定义工具由 `createChatCustomTools` 单独造，根目录只给聊天自己的文件夹与用户给的文件；
 * 3. 路径闸：`createChatPathGate` 挂在 tool_call 上，按 `CHAT_PATH_POLICY`（chat-paths.ts）取出每个工具入参里的路径，
 *    symlink 与 `..` 解析后判读写边界。名单里的工具在策略表里查不到就拒——不会有没登记读写面的工具漏过去。
 */
import { constants } from "node:fs";
import { copyFile, lstat, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { oneLinePath } from "../shared/name-chars.ts";
import type { TurnDirectories } from "../shared/agent-ipc.ts";
import type { ToolCallGateResult, ToolCallLike } from "./permission.ts";
import type { FeatureId } from "../shared/settings.ts";
import type { RequestBroker } from "./request-broker.ts";
import { withoutSwitchedOff } from "./feature-tools.ts";
import { CHAT_PATH_POLICY, chatPathReadings, insideAny } from "./chat-paths.ts";
import { createBrowserTools } from "./browser-tools.ts";
import { createLinkedTools } from "./linked-tools.ts";
import { LINKED_TOOL_NAMES } from "../shared/linked-computer.ts";
import { createDocTools } from "./doc-tools.ts";
import { createDocxExportTools } from "./docx-export-tools.ts";
import { createDocxTools } from "./docx-tools.ts";
import { createImageTools } from "./image-tools.ts";
import { createOfficeTools } from "./office-tools.ts";
import { createPdfTools } from "./pdf-tools.ts";
import { createSlidesTools } from "./slides-tools.ts";

/** pi 内建里聊天要的：读与列、写与改。没有 bash */
const CHAT_BUILTIN_TOOLS = ["edit", "find", "grep", "ls", "read", "write"] as const;

/**
 * 聊天能用的全部工具名：读用户给的、写进自己的文件夹、内置浏览器。
 * 哪个名字归哪个功能开关只看 FEATURE_TOOL_NAMES（feature-tools.ts）；不归任何开关的常开。
 */
export const CHAT_TOOL_NAMES: readonly string[] = [
  ...CHAT_BUILTIN_TOOLS,
  "read_pdf",
  "cite_pdf",
  "show_image",
  "copy_file",
  "read_docx",
  "edit_docx",
  "read_office",
  "edit_office",
  "doc_open",
  "doc_insert_image",
  "doc_export",
  "slides_create",
  "slides_read",
  "slides_write",
  "slides_edit",
  "slides_insert_image",
  "slides_export",
  "export_docx",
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
];

/**
 * 这一轮聊天真正给模型的名单：白名单减去关着的功能。linked = 配了互联电脑且能力页上「互联」开着：
 * 「问璇玑」开的就是一条聊天，它要能在那台电脑上查、能修的就修（linked_*，不碰本机的盘）
 */
export function chatToolNames(featuresOff: readonly FeatureId[], linked = false): string[] {
  return [...withoutSwitchedOff(CHAT_TOOL_NAMES, (name) => name, featuresOff), ...(linked ? LINKED_TOOL_NAMES : [])];
}

/** 一条聊天能碰的盘：own 可读可写；readable 只读（附件副本目录 + 用户附上的文件与文件夹） */
export interface ChatFolders {
  own: string;
  readable: readonly string[];
}


function writeRefusal(raw: string, own: string): string {
  return (
    `"${raw}" is outside this chat's folder. In this chat you can write only inside ${own}. ` +
    "To change a file the user attached, copy it there with copy_file (or write a new version there) and change the copy."
  );
}

function readRefusal(raw: string, own: string): string {
  return (
    `"${raw}" was not given to this chat. You can read only the files and folders the user attached and this chat's folder ${own}. ` +
    "Ask the user to attach the file if you need it."
  );
}

/** tool_call 上的聊天路径闸；名单外的工具直接拒 */
export function createChatPathGate(folders: ChatFolders, cwd: string, featuresOff: readonly FeatureId[], linked = false) {
  const allowed = chatToolNames(featuresOff, linked);
  const writable = [folders.own];
  const readable = [folders.own, ...folders.readable];
  return async (event: ToolCallLike): Promise<ToolCallGateResult> => {
    const policy = CHAT_PATH_POLICY[event.toolName];
    if (policy === undefined || !allowed.includes(event.toolName)) {
      return { block: true, reason: `${event.toolName} is not available in this chat.` };
    }
    for (const use of policy(event.input, cwd)) {
      if (use.raw === undefined) continue;
      const base = use.base ?? cwd;
      for (const path of chatPathReadings(use.raw, base)) {
        if (use.role === "write" && !(await insideAny(path, writable))) {
          return { block: true, reason: writeRefusal(use.raw, folders.own) };
        }
        if (use.role === "read" && !(await insideAny(path, readable))) {
          return { block: true, reason: readRefusal(use.raw, folders.own) };
        }
      }
    }
    return {};
  };
}

/** 工具描述里「先读某某技能」这类话：聊天没有技能，带着它模型会去找一个不存在的东西 */
function withoutSkillHints(text: string): string {
  return text
    .replace(/\s*\(([^()]*)\)/g, (whole, inner: string) => {
      if (!/skill/i.test(inner)) return whole;
      const kept = inner.split(/;\s*/).filter((part) => !/skill/i.test(part));
      return kept.length === 0 ? "" : ` (${kept.join("; ")})`;
    })
    .split(/(?<=[.!?])\s+(?=[A-Z`"])/)
    .map((sentence) => {
      if (!/skill/i.test(sentence)) return sentence;
      const lead = /^(.*?)\s+—\s+.*$/.exec(sentence);
      return lead !== null && !/skill/i.test(lead[1] as string) ? `${lead[1] as string}.` : "";
    })
    .filter((sentence) => sentence !== "")
    .join(" ")
    .replace(/ \/ (?:shell|bash)\b/g, "")
    .replace(/\bthe workspace\b/g, "this chat's folder")
    .replace(/\b(?:the|your) session (?:working directory|workbench)\b/g, "this chat's folder")
    .replace(/\bthe workbench's\b/g, "the folder's");
}

/** 回执模板里自带技能指路的工具（回执别的部分是工具自己写的话，不是文件内容，可以放心改写） */
const RESULT_TEMPLATES_WITH_HINTS = new Set(["slides_create"]);

function cleanSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanSchema);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = key === "description" && typeof inner === "string" ? withoutSkillHints(inner) : cleanSchema(inner);
  }
  return out;
}

/** 聊天里的工具描述：去掉技能指路，「工作区」改说聊天的文件夹；promptSnippet / promptGuidelines 不进聊天的系统提示词，一并去掉 */
export function forChat(tool: ToolDefinition): ToolDefinition {
  const { promptSnippet: _snippet, promptGuidelines: _guidelines, ...rest } = tool;
  const cleaned: ToolDefinition = {
    ...rest,
    description: withoutSkillHints(tool.description),
    parameters: cleanSchema(tool.parameters) as ToolDefinition["parameters"],
  };
  if (!RESULT_TEMPLATES_WITH_HINTS.has(tool.name)) return cleaned;
  return {
    ...cleaned,
    async execute(...args) {
      const result = await tool.execute(...args);
      return {
        ...result,
        content: result.content.map((block) =>
          block.type === "text" ? { ...block, text: block.text.split("\n").map(withoutSkillHints).join("\n") } : block,
        ),
      };
    },
  };
}

/** 把用户给的文件复制进聊天自己的文件夹：Office / Word 这类二进制文件要改，先有一份自己的副本 */
export function createCopyFileTool(folders: ChatFolders): ToolDefinition {
  return {
    name: "copy_file",
    label: "copy_file",
    description:
      "Copy a file the user attached into this chat's folder, so you can change the copy (the user's original stays as it is). " +
      "to is a path inside the folder (relative paths are relative to it); an existing file is never overwritten.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "The attached file to copy." },
        to: { type: "string", description: "Where the copy goes, inside this chat's folder." },
      },
      required: ["from", "to"],
    } as never,
    async execute(_toolCallId, params) {
      const args = (params ?? {}) as Record<string, unknown>;
      const from = typeof args["from"] === "string" && args["from"].trim() !== "" ? args["from"].trim() : undefined;
      const to = typeof args["to"] === "string" && args["to"].trim() !== "" ? args["to"].trim() : undefined;
      if (from === undefined || to === undefined) throw new Error('"from" and "to" are required');
      const source = resolve(folders.own, from);
      const target = resolve(folders.own, to);
      const info = await lstat(source);
      if (!info.isFile()) throw new Error(`Not a file: ${from}`);
      await mkdir(dirname(target), { recursive: true });
      try {
        await copyFile(source, target, constants.COPYFILE_EXCL);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${to} already exists; pick another name.`);
        throw cause;
      }
      return { content: [{ type: "text", text: `Copied to ${oneLinePath(target)}` }], details: undefined };
    },
  };
}

export interface ChatToolContext {
  broker: RequestBroker;
  sessionId: string;
  folders: ChatFolders;
  /** 用户附在这条聊天里的图（附件副本的绝对路径，最近的在前），slides_insert_image 的 attached:N 用 */
  attachedImages: () => readonly string[];
  /** 设置 › 功能里关着的卡（命令的 featuresOff）：它们的工具不注册、不进名单 */
  featuresOff: readonly FeatureId[];
  /** 「互联」这一组里的 linked_* 进不进聊天（命令的 cloudSessions）；交接与读队友会话不进 */
  linked?: boolean;
}

/** 聊天这一轮注册的自定义工具：各工具自己的读写根也只给聊天能碰的地方（路径闸之外的第二道） */
export function createChatCustomTools(context: ChatToolContext): ToolDefinition[] {
  const { broker, sessionId, folders } = context;
  const own = folders.own;
  const writeRoots = [own];
  const readRoots = [own, ...folders.readable];
  const tools: ToolDefinition[] = [
    ...createPdfTools(own),
    ...createDocxTools(broker, sessionId, own, { writeRoots, workspaceId: null }),
    ...createImageTools(own, { roots: readRoots, workbench: own }),
    createCopyFileTool(folders),
    ...createOfficeTools(broker, sessionId, { cwd: own }),
    ...createDocTools(broker, sessionId, { cwd: own, writeRoots, workspaceId: null, imageReadRoots: readRoots }),
    ...createSlidesTools(broker, sessionId, {
      cwd: own,
      writeRoots,
      workspaceId: null,
      imageReadRoots: readRoots,
      attachedImages: context.attachedImages,
    }),
    ...createDocxExportTools(broker, sessionId, { cwd: own }),
    ...createBrowserTools(broker, sessionId),
    ...(context.linked === true ? createLinkedTools(broker, sessionId) : []),
  ];
  const allowed = chatToolNames(context.featuresOff, context.linked === true);
  return tools.filter((tool) => allowed.includes(tool.name)).map(forChat);
}

/**
 * 聊天这一轮交给 pi 的工具装配：自定义工具 + `tools` 白名单。runtime 原样摊进 createAgentSessionFromServices，
 * 白名单同时管内建与自定义（pi 的 isAllowedTool），所以别处多注册一个工具也进不了聊天。
 */
export function chatSessionTools(context: ChatToolContext): { customTools: ToolDefinition[]; tools: string[] } {
  return { customTools: createChatCustomTools(context), tools: chatToolNames(context.featuresOff, context.linked === true) };
}

/** 开轮命令 → 这条聊天能碰的盘：工作台可写；附件副本目录与按原位置附上的文件只读 */
export function chatFoldersOf(command: { attachmentsDir: string; directories?: TurnDirectories }): ChatFolders {
  const own = command.directories?.workbench ?? "";
  if (own === "") throw new Error("a chat turn needs its own folder (directories.workbench)");
  return { own, readable: [command.attachmentsDir, ...(command.directories?.granted ?? [])].filter((path) => path !== "") };
}
