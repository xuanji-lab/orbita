/**
 * 聊天探索（meta.kind = "chat"）那一轮的工具面：读用户给的文件、写进这条聊天自己的文件夹、用内置浏览器。
 *
 * 三道闸叠在一起，任何一道单独都能挡住越界：
 * 1. 名单：`CHAT_TOOL_NAMES` 减去关着的功能（`chatToolNames`）交给 pi 的 `tools`（全局白名单，内建与自定义同一个判定），
 *    智能体那一轮以后新加的工具不在名单里就到不了聊天；
 * 2. 装配：聊天的自定义工具由 `createChatCustomTools` 单独造，根目录只给聊天自己的文件夹与用户给的文件；
 * 3. 路径闸：`createChatPathGate` 挂在 tool_call 上，按 `CHAT_PATH_POLICY` 取出每个工具入参里的路径，
 *    symlink 与 `..` 解析后判读写边界。名单里的工具在策略表里查不到就拒——不会有没登记读写面的工具漏过去。
 */
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveToCwd, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isInside } from "../main/path-boundary.ts";
import type { TurnDirectories } from "../shared/agent-ipc.ts";
import type { ToolCallGateResult, ToolCallLike } from "./permission.ts";
import type { FeatureId } from "../shared/settings.ts";
import type { RequestBroker } from "./request-broker.ts";
import { withoutSwitchedOff } from "./feature-tools.ts";
import { createBrowserTools } from "./browser-tools.ts";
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

/** 这一轮聊天真正给模型的名单：白名单减去关着的功能 */
export function chatToolNames(featuresOff: readonly FeatureId[]): string[] {
  return withoutSwitchedOff(CHAT_TOOL_NAMES, (name) => name, featuresOff);
}

/** 一条聊天能碰的盘：own 可读可写；readable 只读（附件副本目录 + 用户附上的文件与文件夹） */
export interface ChatFolders {
  own: string;
  readable: readonly string[];
}

type PathUse = { role: "read" | "write"; raw: string | undefined; base?: string };

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const read = (raw: unknown): PathUse => ({ role: "read", raw: str(raw) });
const write = (raw: unknown): PathUse => ({ role: "write", raw: str(raw) });

/**
 * 导出类工具（doc_export / slides_export）的产物默认落在源文件旁边，out 相对源文件所在目录：
 * 判的是产物落点，不是源文件本身。
 */
function exportTarget(input: Record<string, unknown>, cwd: string): PathUse[] {
  const source = str(input["path"]);
  if (source === undefined) return [read(undefined)];
  const folder = dirname(resolve(cwd, source));
  return [read(source), { role: "write", raw: str(input["out"]) ?? basename(source), base: folder }];
}

/** 本地网页：绝对路径、file:// 与 ~ 开头的都算盘上的文件；网址与搜索词不过路径闸 */
function localPage(raw: unknown): PathUse[] {
  const value = str(raw);
  if (value === undefined) return [];
  if (/^file:/i.test(value) || value.startsWith("/") || value.startsWith("~") || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("\\\\")) {
    return [read(value)];
  }
  return [];
}

/**
 * 每个聊天工具入参里的路径与读写面。缺省路径的工具（ls / find / grep）按 cwd 判——聊天的 cwd 就是它自己的文件夹。
 * slides_write / slides_edit 里槽位的图片路径由工具自己的读根（装配时只给聊天能读的地方）判。
 */
export const CHAT_PATH_POLICY: Record<string, (input: Record<string, unknown>, cwd: string) => PathUse[]> = {
  read: (input) => [read(input["path"])],
  ls: (input) => [{ role: "read", raw: str(input["path"]) ?? "." }],
  find: (input) => [{ role: "read", raw: str(input["path"]) ?? "." }],
  grep: (input) => [{ role: "read", raw: str(input["path"]) ?? "." }],
  write: (input) => [write(input["path"])],
  edit: (input) => [write(input["path"])],
  read_pdf: (input) => [read(input["path"])],
  cite_pdf: (input) => [read(input["path"])],
  read_docx: (input) => [read(input["path"])],
  edit_docx: (input) => [write(input["path"])],
  show_image: (input) => (Array.isArray(input["paths"]) ? input["paths"] : [undefined]).map(read),
  copy_file: (input) => [read(input["from"]), write(input["to"])],
  read_office: (input) => [read(input["path"])],
  edit_office: (input) => [write(input["path"])],
  doc_open: (input) => [write(input["path"])],
  doc_insert_image: (input) => [write(input["path"]), read(input["image_path"])],
  doc_export: exportTarget,
  slides_create: (input) => [{ role: "write", raw: str(input["path"]) ?? "." }],
  slides_read: (input) => [read(input["path"])],
  slides_write: (input) => [write(input["path"])],
  slides_edit: (input) => [write(input["path"])],
  slides_insert_image: (input) => {
    const image = str(input["image_path"]);
    return [write(input["path"]), ...(image === undefined || /^attached(?::\d+)?$/i.test(image) ? [] : [read(image)])];
  },
  slides_export: exportTarget,
  export_docx: (input) => [
    read(input["source"]),
    write(input["out"]),
    ...(str(input["template"]) === undefined ? [] : [read(input["template"])]),
  ],
  browser_navigate: (input) => localPage(input["url"]),
  browser_observe: () => [],
  browser_extract: () => [],
  browser_wait_for: () => [],
  browser_console_messages: () => [],
  browser_network_requests: () => [],
  browser_screenshot: () => [],
  browser_tabs: () => [],
  browser_scroll: () => [],
  browser_click: () => [],
  browser_type: () => [],
  browser_press: () => [],
  request_user_action: () => [],
};

/**
 * 一条模型给的路径可能被几种方式解读：pi 内建认 `~`、`@` 前缀与 file:// 网址，自定义工具多是 resolve(cwd, raw)。
 * 每种解读都要落在边界内才放——取并集里最坏的那个。
 */
function interpretations(raw: string, base: string): string[] {
  const out = new Set<string>([resolve(base, raw), resolveToCwd(raw, base)]);
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) out.add(join(homedir(), raw.slice(1)));
  if (/^file:/i.test(raw)) {
    try {
      out.add(fileURLToPath(raw));
    } catch {
      out.add(resolve(base, raw));
    }
  }
  return [...out];
}

/** 还不存在的路径：找到最近一个存在的祖先，realpath 它，再接上剩下的段（resolve 过，剩下的段里没有 `..`） */
async function canonical(path: string): Promise<string> {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.push(basename(current));
      current = parent;
    }
  }
}

async function insideAny(path: string, roots: readonly string[]): Promise<boolean> {
  const real = await canonical(path);
  for (const root of roots) {
    if (root === "") continue;
    if (isInside(await canonical(root), real)) return true;
  }
  return false;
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
export function createChatPathGate(folders: ChatFolders, cwd: string, featuresOff: readonly FeatureId[]) {
  const allowed = chatToolNames(featuresOff);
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
      for (const path of interpretations(use.raw, base)) {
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
      const from = str(args["from"]);
      const to = str(args["to"]);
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
      return { content: [{ type: "text", text: `Copied to ${target}` }], details: undefined };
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
  ];
  const allowed = chatToolNames(context.featuresOff);
  return tools.filter((tool) => allowed.includes(tool.name)).map(forChat);
}

/**
 * 聊天这一轮交给 pi 的工具装配：自定义工具 + `tools` 白名单。runtime 原样摊进 createAgentSessionFromServices，
 * 白名单同时管内建与自定义（pi 的 isAllowedTool），所以别处多注册一个工具也进不了聊天。
 */
export function chatSessionTools(context: ChatToolContext): { customTools: ToolDefinition[]; tools: string[] } {
  return { customTools: createChatCustomTools(context), tools: chatToolNames(context.featuresOff) };
}

/** 开轮命令 → 这条聊天能碰的盘：工作台可写；附件副本目录与按原位置附上的文件只读 */
export function chatFoldersOf(command: { attachmentsDir: string; directories?: TurnDirectories }): ChatFolders {
  const own = command.directories?.workbench ?? "";
  if (own === "") throw new Error("a chat turn needs its own folder (directories.workbench)");
  return { own, readable: [command.attachmentsDir, ...(command.directories?.granted ?? [])].filter((path) => path !== "") };
}
