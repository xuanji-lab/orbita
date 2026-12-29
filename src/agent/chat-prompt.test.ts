/**
 * 聊天那一轮发给模型的请求：用真 pi 会话 + faux provider 抓下真正出站的 context，不靠替身猜 pi 怎么拼。
 * 装配与 runtime 的 openTurn 同一个做法：chatSessionTools 的自定义工具与 tools 白名单原样摊进去，
 * 另塞一个只有智能体那一轮才注册的工具当探针；before_agent_start 换掉系统提示词。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { chatSystemPrompt } from "./chat-prompt.ts";
import { CHAT_TOOL_NAMES, chatSessionTools } from "./chat-tools.ts";
import { FEATURE_TOOL_NAMES } from "./feature-tools.ts";
import { RequestBroker } from "./request-broker.ts";
import { QUOTE_FROM_HERE, QUOTE_FROM_MY_OTHER, QUOTE_FROM_TEAMMATE, QUOTE_GUIDELINE, QUOTE_NOTE } from "../shared/quote.ts";
import type { PiExtensionApi } from "./permission.ts";

const FOLDER = "/data/workbenches/chat-1";

const agentOnlyTool: ToolDefinition = {
  name: "terminal_run",
  label: "terminal_run",
  description: "stand-in for a tool only agent turns register",
  parameters: { type: "object", properties: {} } as never,
  execute: () => Promise.resolve({ content: [{ type: "text", text: "unused" }], details: undefined }),
};

interface Captured {
  contexts: Context[];
  piBase: string[];
  activeTools: string[];
}

async function runTurn(chat: boolean): Promise<Captured> {
  const providerId = chat ? "orbita-chat-probe" : "orbita-agent-probe";
  const faux = registerFauxProvider({ provider: providerId });
  const cwd = await mkdtemp(join(tmpdir(), "orbita-chat-prompt-"));
  const captured: Captured = { contexts: [], piBase: [], activeTools: [] };
  try {
    faux.setResponses([
      (context) => {
        captured.contexts.push(context);
        return fauxAssistantMessage("a reply");
      },
    ]);
    const services = await createAgentSessionServices({
      cwd,
      resourceLoaderOptions: {
        noSkills: true,
        extensionFactories: [
          {
            name: "probe",
            hidden: true,
            factory: (pi: PiExtensionApi) => {
              pi.on("before_agent_start", (event) => {
                captured.piBase.push(event.systemPrompt);
                return chat ? { systemPrompt: chatSystemPrompt(FOLDER, []) } : undefined;
              });
            },
          },
        ],
      },
    });
    services.modelRuntime.registerProvider(providerId, { apiKey: "test" });
    const chatTools = chatSessionTools({
      broker: new RequestBroker(() => undefined),
      sessionId: "chat-1",
      folders: { own: FOLDER, readable: [] },
      attachedImages: () => [],
      featuresOff: [],
    });
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.inMemory(cwd),
      model: faux.getModel(),
      customTools: chat ? [...chatTools.customTools, agentOnlyTool] : [agentOnlyTool],
      ...(chat ? { tools: chatTools.tools } : {}),
    });
    captured.activeTools = session.getActiveToolNames();
    await session.prompt("帮我读一下附件里的论文");
    return captured;
  } finally {
    faux.unregister();
    await rm(cwd, { recursive: true, force: true });
  }
}

test("聊天：模型拿到的工具恰好是聊天白名单，系统提示词整份是聊天那份", async () => {
  const { contexts, piBase, activeTools } = await runTurn(true);
  assert.deepEqual([...activeTools].sort(), [...CHAT_TOOL_NAMES].sort());
  assert.equal(contexts.length, 1);
  const context = contexts[0];
  assert.ok(context !== undefined);
  assert.deepEqual((context.tools ?? []).map((tool) => tool.name).sort(), [...CHAT_TOOL_NAMES].sort());
  assert.equal(context.systemPrompt, chatSystemPrompt(FOLDER, []));
  assert.match(piBase[0] ?? "", /Available tools/);
});

test("聊天：别处注册的工具（智能体那一轮才有的）到不了模型，pi 内建的 bash 也没有", async () => {
  const { contexts, activeTools } = await runTurn(true);
  assert.ok(!activeTools.includes(agentOnlyTool.name));
  assert.ok(!activeTools.includes("bash"));
  const names = (contexts[0]?.tools ?? []).map((tool) => tool.name);
  assert.ok(!names.includes(agentOnlyTool.name));
  assert.ok(!names.includes("bash"));
});

test("聊天：出站的工具描述与参数说明里没有「先读某某技能」，也不叫模型去用 shell", async () => {
  const { contexts } = await runTurn(true);
  const tools = contexts[0]?.tools ?? [];
  assert.ok(tools.length > 0);
  for (const tool of tools) {
    const wire = JSON.stringify({ description: tool.description, parameters: tool.parameters });
    assert.doesNotMatch(wire, /skill/i, `${tool.name} 的描述还在指路技能`);
    assert.doesNotMatch(wire, /\bbash\b|\bshell\b/i, `${tool.name} 的描述提到了 shell`);
  }
});

test("对照：同样的装配不带聊天白名单时智能体的工具照常在（否则上面几条什么都没证明）", async () => {
  const { contexts, activeTools } = await runTurn(false);
  assert.ok(activeTools.includes(agentOnlyTool.name));
  assert.ok(activeTools.includes("bash"));
  assert.notEqual(contexts[0]?.systemPrompt, chatSystemPrompt(FOLDER, []));
});

test("聊天提示词：每种附件拿哪个工具读写明，说出自己的文件夹，没有技能、shell 与工作区", () => {
  const prompt = chatSystemPrompt(FOLDER, []);
  assert.match(prompt, /<attached-files>/);
  assert.match(prompt, /PDF with read_pdf/);
  assert.match(prompt, /Word \(\.docx\) with read_docx/);
  assert.match(prompt, /Excel \(\.xlsx\) and PowerPoint \(\.pptx\) with read_office/);
  assert.match(prompt, /images with read/);
  assert.ok(prompt.includes(FOLDER));
  for (const word of [/skill/i, /\bbash\b/i, /\bshell\b/i, /\bterminal\b/i, /workspace/i]) {
    assert.doesNotMatch(prompt, word);
  }
});

test("聊天提示词：关着的功能的工具名一个不提，常开的照旧讲", () => {
  const off = chatSystemPrompt(FOLDER, ["browser", "docs-slides", "office"]);
  for (const name of [...(FEATURE_TOOL_NAMES.browser ?? []), ...(FEATURE_TOOL_NAMES["docs-slides"] ?? []), ...(FEATURE_TOOL_NAMES.office ?? [])]) {
    assert.ok(!off.includes(name), `${name} 不该出现在提示词里`);
  }
  assert.doesNotMatch(off, /built-in browser/);
  assert.match(off, /browser is switched off/);
  assert.match(off, /Word, Excel and PowerPoint files are switched off/);
  assert.match(off, /PDF with read_pdf/);
  assert.match(off, /copy_file/);
  const on = chatSystemPrompt(FOLDER, []);
  for (const name of ["read_docx", "read_office", "request_user_action"]) assert.ok(on.includes(name), `对照：${name} 开着时在`);
  assert.equal(chatSystemPrompt(FOLDER, ["memory", "automation", "sub-sessions", "paper", "terminal"]), on);
});

test("聊天提示词：默认在对话里回答，用户要文件或值得留的文档才写，写了说在哪", () => {
  const prompt = chatSystemPrompt(FOLDER, []);
  assert.match(prompt, /Answer in the conversation by default/);
  assert.match(prompt, /Write a file only when the user asks for one or the result is a document worth keeping/);
  assert.match(prompt, /say in your reply which file you wrote and where it is/);
});

test("聊天提示词讲清引用的三种出处与 note，且说明读不到引用会话的其余部分", () => {
  const prompt = chatSystemPrompt(FOLDER, []);
  assert.doesNotMatch(prompt, /<quoted_context> blocks quote earlier parts of this conversation/);
  assert.match(prompt, /session="cloud:…"/);
  assert.match(prompt, /teammate's session/);
  assert.match(prompt, /task="…"/);
  assert.match(prompt, /another of their own conversations/);
  assert.match(prompt, /note="…"/);
  assert.match(prompt, /answer them one by one, in the order of the blocks/);
  assert.match(prompt, /cannot open the rest of a quoted session/);
  for (const piece of [QUOTE_FROM_HERE, QUOTE_FROM_TEAMMATE, QUOTE_FROM_MY_OTHER, QUOTE_NOTE]) {
    assert.ok(prompt.includes(piece), "与普通智能体的引用说明同一份文字");
    assert.ok(QUOTE_GUIDELINE.includes(piece));
  }
});

test("聊天自己的文件夹带换行或 U+2028：提示词里的那一行不断开", () => {
  const plain = chatSystemPrompt("/w/chat", []);
  const broken = chatSystemPrompt("/w/ch\nat\u2028x", []);
  assert.equal(broken.split(/\r\n|[\n\r\u2028\u2029]/).length, plain.split(/\r\n|[\n\r\u2028\u2029]/).length);
});
