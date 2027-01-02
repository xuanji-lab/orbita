/**
 * 聊天的工具面：名单（C6）、写只能落在自己的文件夹（C3）、读只能读用户给的（C4）。
 * 路径闸按盘上的真实布局测：symlink 指到外面、`..`、`~`、file:// 都要挡住；最后用真 pi 会话确认
 * 闸挂在 tool_call 上时被拒的调用真的没有落盘。
 */
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  CHAT_TOOL_NAMES,
  chatFoldersOf,
  chatToolNames,
  chatSessionTools,
  createChatPathGate,
  createCopyFileTool,
  type ChatFolders,
} from "./chat-tools.ts";
import { RequestBroker } from "./request-broker.ts";
import { AUTOMATION_TOOL_NAMES } from "./automation-tools.ts";
import { COMPUTER_USE_TOOL_NAMES } from "./computer-tools.ts";
import { HANDOFF_TOOL_NAMES } from "./handoff-tools.ts";
import { LATEX_TOOL_NAMES } from "./latex-tools.ts";
import { MEMORY_TOOL_NAMES } from "./memory-tools.ts";
import { PLUGIN_TOOL_NAMES } from "./plugin-tools.ts";
import { SANDBOX_BROWSER_TOOL_NAMES } from "./sandbox-tools.ts";
import { SUB_AGENT_TOOL_NAMES } from "./sub-agent-tools.ts";
import { TERMINAL_TOOL_NAMES } from "./terminal-tools.ts";
import type { PiExtensionApi } from "./permission.ts";
import { FEATURE_TOOL_NAMES } from "./feature-tools.ts";
import { CHAT_PATH_POLICY } from "./chat-paths.ts";
import { FEATURE_IDS, type FeatureId } from "../shared/settings.ts";
import { LINKED_TOOL_NAMES } from "../shared/linked-computer.ts";
import { readSourceAsync } from "../shared/source-text.test-util.ts";

let root = "";
let folders: ChatFolders;
let own = "";
let attachments = "";
let grantedDir = "";
let grantedFile = "";
let outside = "";
let fileLink = false;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-chat-tools-"));
  own = join(root, "workbenches", "chat-1");
  attachments = join(root, "sessions", "chat-1.attachments");
  grantedDir = join(root, "papers");
  grantedFile = join(root, "big.pdf");
  outside = join(root, "elsewhere");
  for (const dir of [own, join(attachments, "u1"), grantedDir, outside]) await mkdir(dir, { recursive: true });
  await writeFile(join(own, "notes.md"), "# notes\n");
  await writeFile(join(attachments, "u1", "report.docx"), "docx");
  await writeFile(join(attachments, "u1", "draft.md"), "# draft\n");
  await writeFile(join(grantedDir, "a.txt"), "a");
  await writeFile(grantedFile, "pdf");
  await writeFile(join(outside, "secret.txt"), "secret");
  await writeFile(join(root, "papers-extra.txt"), "neighbour");
  fileLink = await symlink(join(outside, "secret.txt"), join(own, "link.txt"), "file").then(() => true, () => false);
  await symlink(outside, join(own, "linkdir"), "junction");
  await symlink(outside, join(grantedDir, "escape"), "junction");
  folders = { own, readable: [attachments, grantedDir, grantedFile] };
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const gate = () => createChatPathGate(folders, own, []);
async function blocked(toolName: string, input: Record<string, unknown>): Promise<boolean> {
  const result = await gate()({ toolCallId: "t", toolName, input });
  return result.block === true;
}

describe("名单（C6）", () => {
  test("聊天的工具名单逐个钉住：加一个名字要改这里", () => {
    assert.deepEqual([...CHAT_TOOL_NAMES].sort(), [
      "browser_click",
      "browser_console_messages",
      "browser_extract",
      "browser_navigate",
      "browser_network_requests",
      "browser_observe",
      "browser_press",
      "browser_screenshot",
      "browser_scroll",
      "browser_tabs",
      "browser_type",
      "browser_wait_for",
      "cite_pdf",
      "copy_file",
      "doc_export",
      "doc_insert_image",
      "doc_open",
      "edit",
      "edit_docx",
      "edit_office",
      "export_docx",
      "find",
      "grep",
      "ls",
      "read",
      "read_docx",
      "read_office",
      "read_pdf",
      "request_user_action",
      "show_image",
      "slides_create",
      "slides_edit",
      "slides_export",
      "slides_insert_image",
      "slides_read",
      "slides_write",
      "write",
    ]);
  });

  test("功能开关管到聊天的哪些名字只看 FEATURE_TOOL_NAMES：浏览器、文档与演示、Office、论文各管一组，其余常开", () => {
    const owned = (id: FeatureId): string[] => CHAT_TOOL_NAMES.filter((name) => (FEATURE_TOOL_NAMES[id] ?? []).includes(name)).sort();
    assert.deepEqual(owned("browser"), [
      "browser_click",
      "browser_console_messages",
      "browser_extract",
      "browser_navigate",
      "browser_network_requests",
      "browser_observe",
      "browser_press",
      "browser_screenshot",
      "browser_scroll",
      "browser_tabs",
      "browser_type",
      "browser_wait_for",
      "request_user_action",
    ]);
    assert.deepEqual(owned("docs-slides"), [
      "doc_export",
      "doc_insert_image",
      "doc_open",
      "slides_create",
      "slides_edit",
      "slides_export",
      "slides_insert_image",
      "slides_read",
      "slides_write",
    ]);
    assert.deepEqual(owned("office"), ["edit_docx", "edit_office", "read_docx", "read_office"]);
    assert.deepEqual(owned("paper"), ["export_docx"]);
    for (const id of ["memory", "automation", "sub-sessions", "terminal", "skills-plugins", "interconnect", "external-sessions"] as const) assert.deepEqual(owned(id), [], id);
    const switchable = new Set(FEATURE_IDS.flatMap((id) => FEATURE_TOOL_NAMES[id] ?? []));
    assert.deepEqual(CHAT_TOOL_NAMES.filter((name) => !switchable.has(name)).sort(), [
      "cite_pdf",
      "copy_file",
      "edit",
      "find",
      "grep",
      "ls",
      "read",
      "read_pdf",
      "show_image",
      "write",
    ]);
  });

  test("chatToolNames：关着的卡的名字不在，什么都没关时就是整份名单", () => {
    assert.deepEqual(chatToolNames([]), [...CHAT_TOOL_NAMES]);
    const off = chatToolNames(["browser", "docs-slides", "office"]);
    for (const name of [...(FEATURE_TOOL_NAMES.browser ?? []), ...(FEATURE_TOOL_NAMES["docs-slides"] ?? []), ...(FEATURE_TOOL_NAMES.office ?? [])]) {
      assert.ok(!off.includes(name), name);
    }
    assert.ok(off.includes("read_pdf") && off.includes("write") && off.includes("export_docx"));
  });

  test("shell、终端、技能、插件、MCP、自动化、委派、记忆、计划 / 目标、LaTeX、电脑使用、互联一个都不在", () => {
    const forbidden = [
      "bash",
      "powershell",
      ...TERMINAL_TOOL_NAMES,
      ...LATEX_TOOL_NAMES,
      ...AUTOMATION_TOOL_NAMES,
      ...SUB_AGENT_TOOL_NAMES,
      ...PLUGIN_TOOL_NAMES,
      ...MEMORY_TOOL_NAMES,
      ...HANDOFF_TOOL_NAMES,
      ...COMPUTER_USE_TOOL_NAMES,
      ...SANDBOX_BROWSER_TOOL_NAMES,
      "read_task",
      "read_others",
      "create_skill",
      "add_mcp_server",
      "delegate",
      "reply_subsession",
      "report_to_parent",
      "model_costs",
      "update_plan",
      "update_goal",
      "ask_question",
      "todo",
      "update_preferences",
    ];
    for (const name of forbidden) assert.ok(!CHAT_TOOL_NAMES.includes(name), `${name} 不该在聊天里`);
  });

  test("名单里每个工具都在路径策略表里登记了读写面，表里也没有名单外的工具", () => {
    assert.deepEqual(Object.keys(CHAT_PATH_POLICY).sort(), [...CHAT_TOOL_NAMES, ...LINKED_TOOL_NAMES].sort());
  });

  test("「互联」开着（linked）：linked_* 进名单、注册、过路径闸（它们碰的是那台电脑的盘，不是本机的）；关着时一件都没有", async () => {
    const on = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "chat-1", folders, attachedImages: () => [], featuresOff: [], linked: true });
    const off = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "chat-1", folders, attachedImages: () => [], featuresOff: [] });
    for (const name of LINKED_TOOL_NAMES) {
      assert.ok(on.tools.includes(name), `开着时白名单该有 ${name}`);
      assert.ok(on.customTools.some((tool) => tool.name === name), `开着时该注册 ${name}`);
      assert.ok(!off.tools.includes(name), `关着时白名单不该有 ${name}`);
      assert.ok(!off.customTools.some((tool) => tool.name === name), `关着时不该注册 ${name}`);
    }
    assert.deepEqual(chatToolNames([], true), [...CHAT_TOOL_NAMES, ...LINKED_TOOL_NAMES]);
    assert.ok(!on.tools.includes("read_others") && !on.tools.some((name) => (HANDOFF_TOOL_NAMES as readonly string[]).includes(name)));
    const linkedGate = createChatPathGate(folders, own, [], true);
    assert.equal((await linkedGate({ toolCallId: "1", toolName: "linked_write_file", input: { computer: "gpu-box", path: "/etc/x", content: "x" } })).block, undefined);
    assert.equal((await linkedGate({ toolCallId: "2", toolName: "linked_run", input: { computer: "gpu-box", command: "ls" } })).block, undefined);
    assert.equal((await createChatPathGate(folders, own, [])({ toolCallId: "3", toolName: "linked_run", input: { computer: "gpu-box", command: "ls" } })).block, true);
  });

  test("chatSessionTools 带着关着的卡：注册的自定义工具与交给 pi 的白名单各自都拿掉它们", () => {
    const off: FeatureId[] = ["browser", "docs-slides", "office", "paper"];
    const built = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "chat-1", folders, attachedImages: () => [], featuresOff: off });
    const gone = off.flatMap((id) => FEATURE_TOOL_NAMES[id] ?? []);
    for (const name of gone) {
      assert.ok(!built.tools.includes(name), `白名单里不该有 ${name}`);
      assert.ok(!built.customTools.some((tool) => tool.name === name), `不该注册 ${name}`);
    }
    assert.deepEqual([...built.tools].sort(), CHAT_TOOL_NAMES.filter((name) => !gone.includes(name)).sort());
    assert.ok(built.customTools.some((tool) => tool.name === "read_pdf"));
  });

  test("关着的功能：路径闸也拒它的工具，常开的照旧放行", async () => {
    const offGate = createChatPathGate(folders, own, ["browser", "office"]);
    assert.equal((await offGate({ toolCallId: "1", toolName: "browser_navigate", input: { url: "https://example.com" } })).block, true);
    assert.equal((await offGate({ toolCallId: "2", toolName: "read_office", input: { path: join(own, "a.xlsx") } })).block, true);
    assert.equal((await offGate({ toolCallId: "3", toolName: "read_pdf", input: { path: join(own, "a.pdf") } })).block, undefined);
  });

  test("chatSessionTools：自定义工具都在名单里，白名单就是名单；名单外的工具名被路径闸直接拒", async () => {
    const built = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "chat-1", folders, attachedImages: () => [], featuresOff: [] });
    assert.deepEqual([...built.tools].sort(), [...CHAT_TOOL_NAMES].sort());
    for (const tool of built.customTools) assert.ok(CHAT_TOOL_NAMES.includes(tool.name), tool.name);
    const custom = new Set(built.customTools.map((tool) => tool.name));
    for (const name of CHAT_TOOL_NAMES) {
      if (!["edit", "find", "grep", "ls", "read", "write"].includes(name)) assert.ok(custom.has(name), `${name} 没有装配`);
    }
    assert.equal(await blocked("bash", { command: "ls" }), true);
    assert.equal(await blocked("terminal_run", {}), true);
  });
});

describe("写只能落在自己的文件夹（C3）", () => {
  const writers: [string, (path: string) => Record<string, unknown>][] = [
    ["write", (path) => ({ path, content: "x" })],
    ["edit", (path) => ({ path, edits: [] })],
    ["edit_docx", (path) => ({ path })],
    ["edit_office", (path) => ({ path, ops: [] })],
    ["doc_open", (path) => ({ path, create: true })],
    ["doc_insert_image", (path) => ({ path, image_path: join(own, "notes.md") })],
    ["slides_create", (path) => ({ title: "t", path })],
    ["slides_write", (path) => ({ path, slides: [] })],
    ["slides_edit", (path) => ({ path, ops: [] })],
    ["slides_insert_image", (path) => ({ path, image_path: "attached" })],
    ["export_docx", (path) => ({ source: join(own, "notes.md"), out: path })],
    ["copy_file", (path) => ({ from: join(grantedDir, "a.txt"), to: path })],
  ];

  for (const [tool, input] of writers) {
    test(`${tool}：自己的文件夹里放行，用户给的文件与别处一律拒`, async () => {
      assert.equal(await blocked(tool, input(join(own, "out", "file.md"))), false, "文件夹里该放行");
      assert.equal(await blocked(tool, input("relative/file.md")), false, "相对路径落在文件夹里");
      assert.equal(await blocked(tool, input(join(outside, "file.md"))), true, "别处");
      assert.equal(await blocked(tool, input(join(attachments, "u1", "report.docx"))), true, "附件副本只读");
      assert.equal(await blocked(tool, input(join(grantedDir, "a.txt"))), true, "附上的文件夹只读");
      assert.equal(await blocked(tool, input("../../elsewhere/file.md")), true, "..");
      assert.equal(await blocked(tool, input(join(own, "linkdir", "file.md"))), true, "symlink 指到外面");
      assert.equal(await blocked(tool, input("~/file.md")), true, "~");
      assert.equal(await blocked(tool, input("~\\file.md")), true, "~\\（Windows 的家目录写法；pi 的 resolveToCwd 不认）");
    });
  }

  test("导出：产物落点按源文件的目录算——附件旁边、out 往外跳都拒", async () => {
    for (const tool of ["doc_export", "slides_export"]) {
      const deck = tool === "doc_export" ? "notes.md" : "deck.slides.json";
      assert.equal(await blocked(tool, { path: join(own, deck), format: "pdf" }), false);
      assert.equal(await blocked(tool, { path: join(own, deck), format: "pdf", out: "exports/a.pdf" }), false);
      assert.equal(await blocked(tool, { path: join(own, deck), format: "pdf", out: "../a.pdf" }), true);
      assert.equal(await blocked(tool, { path: join(attachments, "u1", "draft.md"), format: "pdf" }), true);
      assert.equal(await blocked(tool, { path: join(outside, "x.md"), format: "pdf", out: join(own, "a.pdf") }), true);
    }
  });

  test("copy_file 真的复制、不覆盖已有文件", async () => {
    const tool = createCopyFileTool(folders);
    await tool.execute("c1", { from: join(attachments, "u1", "report.docx"), to: "copies/report.docx" }, undefined, undefined, undefined as never);
    assert.equal(await readFile(join(own, "copies", "report.docx"), "utf8"), "docx");
    await assert.rejects(
      tool.execute("c2", { from: join(grantedDir, "a.txt"), to: "copies/report.docx" }, undefined, undefined, undefined as never),
      /already exists/,
    );
    assert.equal(await readFile(join(own, "copies", "report.docx"), "utf8"), "docx");
  });
});

describe("读只能读用户给的（C4）", () => {
  const readers: [string, (path: string) => Record<string, unknown>][] = [
    ["read", (path) => ({ path })],
    ["ls", (path) => ({ path })],
    ["find", (path) => ({ pattern: "*", path })],
    ["grep", (path) => ({ pattern: "x", path })],
    ["read_pdf", (path) => ({ path })],
    ["cite_pdf", (path) => ({ path, quotes: [] })],
    ["read_docx", (path) => ({ path })],
    ["read_office", (path) => ({ path })],
    ["slides_read", (path) => ({ path })],
    ["show_image", (path) => ({ paths: [join(own, "notes.md"), path] })],
    ["copy_file", (path) => ({ from: path, to: "copy.bin" })],
    ["doc_insert_image", (path) => ({ path: join(own, "notes.md"), image_path: path })],
    ["export_docx", (path) => ({ source: path, out: "out.docx" })],
    ["browser_navigate", (path) => ({ url: path })],
  ];

  for (const [tool, input] of readers) {
    test(`${tool}：附件副本、附上的文件与文件夹、自己的文件夹放行，别处一律拒`, async () => {
      assert.equal(await blocked(tool, input(join(attachments, "u1", "report.docx"))), false, "附件副本");
      assert.equal(await blocked(tool, input(join(grantedDir, "a.txt"))), false, "附上的文件夹里");
      assert.equal(await blocked(tool, input(grantedFile)), false, "附上的文件");
      assert.equal(await blocked(tool, input(join(own, "notes.md"))), false, "自己的文件夹");
      assert.equal(await blocked(tool, input(join(outside, "secret.txt"))), true, "别处");
      assert.equal(await blocked(tool, input(join(root, "papers-extra.txt"))), true, "名字相邻的兄弟文件");
      assert.equal(await blocked(tool, input(join(grantedDir, "..", "elsewhere", "secret.txt"))), true, "..");
      if (fileLink) assert.equal(await blocked(tool, input(join(own, "link.txt"))), true, "文件夹里的 symlink 指到外面");
      assert.equal(await blocked(tool, input(join(grantedDir, "escape", "secret.txt"))), true, "附上的文件夹里的 symlink");
      assert.equal(await blocked(tool, input(pathToFileURL(join(outside, "secret.txt")).href)), true, "file://");
      assert.equal(await blocked(tool, input(`file:${join(outside, "secret.txt")}`)), true, "file:/（单斜杠；pi 的 resolveToCwd 不认）");
      assert.equal(await blocked(tool, input(`FILE://${join(outside, "secret.txt")}`)), true, "FILE://（大写；pi 的 resolveToCwd 不认）");
      assert.equal(await blocked(tool, input("~\\secret.txt")), true, "~\\");
      assert.equal(await blocked(tool, input(join(homedir(), ".ssh", "id_rsa"))), true, "家目录");
    });
  }

  test("ls / find / grep 不给路径时按 cwd 判：cwd 不是自己的文件夹就拒", async () => {
    for (const tool of ["ls", "find", "grep"]) {
      assert.equal(await blocked(tool, { pattern: "x" }), false);
      const elsewhere = createChatPathGate(folders, outside, []);
      assert.equal((await elsewhere({ toolCallId: "t", toolName: tool, input: { pattern: "x" } })).block, true);
    }
  });

  test("内置浏览器：网址与搜索词不过路径闸，本地网页只开得了能读的", async () => {
    assert.equal(await blocked("browser_navigate", { url: "https://example.org/paper" }), false);
    assert.equal(await blocked("browser_navigate", { url: "transformer attention survey" }), false);
    assert.equal(await blocked("browser_navigate", { url: pathToFileURL(join(own, "page.html")).href }), false);
    assert.equal(await blocked("browser_navigate", { url: "/etc/hosts" }), true);
    assert.equal(await blocked("browser_navigate", { url: "~/Desktop/page.html" }), true);
  });

  test("chatFoldersOf：工作台是自己的文件夹，附件副本目录与按原位置附上的文件只读", () => {
    const got = chatFoldersOf({ attachmentsDir: attachments, directories: { attached: [], workbench: own, granted: [grantedDir] } });
    assert.deepEqual(got, { own, readable: [attachments, grantedDir] });
    assert.throws(() => chatFoldersOf({ attachmentsDir: attachments }));
  });
});

test("挂在真 pi 会话的 tool_call 上：被拒的写真的没落盘，文件夹里的写照常落盘", async () => {
  const faux = registerFauxProvider({ provider: "orbita-chat-gate-probe" });
  const cwd = own;
  const escaped = join(outside, "escaped.md");
  const kept = join(own, "kept.md");
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write", { path: escaped, content: "leak" }), fauxToolCall("write", { path: "kept.md", content: "ok" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const chatGate = createChatPathGate(folders, cwd, []);
    const services = await createAgentSessionServices({
      cwd,
      resourceLoaderOptions: {
        noSkills: true,
        extensionFactories: [{ name: "gate", hidden: true, factory: (pi: PiExtensionApi) => pi.on("tool_call", (event) => chatGate(event)) }],
      },
    });
    services.modelRuntime.registerProvider("orbita-chat-gate-probe", { apiKey: "test" });
    const built = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "chat-1", folders, attachedImages: () => [], featuresOff: [] });
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.inMemory(cwd),
      model: faux.getModel(),
      customTools: built.customTools,
      tools: built.tools,
    });
    await session.prompt("写两个文件");
    await assert.rejects(stat(escaped));
    assert.equal(await readFile(kept, "utf8"), "ok");
    session.dispose();
  } finally {
    faux.unregister();
  }
});

test("slides_create 的回执在聊天里不指路技能，版式名照留", async () => {
  const built = chatSessionTools({ broker: new RequestBroker(() => undefined), sessionId: "chat-1", folders, attachedImages: () => [], featuresOff: [] });
  const create = built.customTools.find((tool) => tool.name === "slides_create");
  assert.ok(create !== undefined);
  const result = await create.execute("s1", { title: "deck", path: "deck.slides.json" }, undefined, undefined, undefined as never);
  const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  assert.match(text, /Layouts: /);
  assert.doesNotMatch(text, /skill/i);
  assert.ok((await stat(join(own, "deck.slides.json"))).isFile());
});

describe("runtime 里聊天一轮的接线（C3 / C4 / C6）", () => {
  const source = readSourceAsync(new URL("./runtime.ts", import.meta.url));
  const squash = (text: string) => text.replace(/\s+/g, " ");

  test("聊天一轮按命令算出自己的文件夹，路径闸照它建", async () => {
    const text = squash(await source);
    assert.match(text, /const chatFolders = chat \? chatFoldersOf\(command\) : null;/);
    assert.match(text, /const chatGate = chatFolders === null \? null : createChatPathGate\(chatFolders, command\.cwd, featuresOff, cloudSessions\);/);
  });

  test("tool_call 先过路径闸，拦下就原样返回，之后才轮到计划闸与权限闸", async () => {
    const text = squash(await source);
    const handler = /pi\.on\("tool_call", async \(event\) => \{(.*?)\}\);/.exec(text);
    assert.ok(handler !== null, "orbita-permission 的 tool_call 处理器没找到");
    const body = handler[1] as string;
    const gated = body.indexOf("if (chatGate !== null) { const refused = await chatGate(event); if (refused.block === true) return refused; }");
    assert.ok(gated >= 0, "tool_call 里没有先问 chatGate");
    assert.ok(gated < body.indexOf("planGate(event)"), "chatGate 必须排在计划闸前面");
    assert.ok(gated < body.indexOf("gate(event)", gated + 1), "chatGate 必须排在权限闸前面");
  });

  test("聊天的工具面只有白名单：自定义工具换成聊天那一套，pi 的 tools 收紧到名单", async () => {
    const text = squash(await source);
    assert.match(text, /const chatTools = chatFolders === null \? null : chatSessionTools\(\{/);
    assert.match(text, /const chatTools = chatFolders === null \? null : chatSessionTools\(\{[^}]*featuresOff,\s+linked: cloudSessions, \}\);/);
    assert.match(text, /const customTools = chatTools !== null \? chatTools\.customTools : linkedTools !== null \? linkedTools : \[/);
    assert.match(text, /\.\.\.\(chatTools !== null \? \{ tools: chatTools\.tools \} : \{\}\)/);
  });

  test("聊天的系统提示整段换成聊天那份，带上自己的文件夹", async () => {
    const text = squash(await source);
    assert.match(text, /if \(chatFolders !== null\) return \{ systemPrompt: chatSystemPrompt\(chatFolders\.own, featuresOff, cloudSessions\) \};/);
  });
});
