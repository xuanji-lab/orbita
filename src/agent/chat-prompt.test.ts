/**
 * 聊天那一轮发给模型的请求：用真 pi 会话 + faux provider 抓下真正出站的 context，不靠替身猜 pi 怎么拼。
 * 装配与 runtime 的 openTurn 同一个做法：自定义工具照给（模拟 MCP / read_pdf 那一长串）、CHAT_NO_TOOLS 摊进去、
 * before_agent_start 换掉系统提示词。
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
import { CHAT_NO_TOOLS, CHAT_SYSTEM_PROMPT } from "./chat-prompt.ts";
import { QUOTE_FROM_HERE, QUOTE_FROM_MY_OTHER, QUOTE_FROM_TEAMMATE, QUOTE_GUIDELINE, QUOTE_NOTE } from "../shared/quote.ts";
import type { PiExtensionApi } from "./permission.ts";

const echoTool: ToolDefinition = {
  name: "read_pdf",
  label: "read_pdf",
  description: "stand-in for the custom tools an agent turn registers",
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
                return chat ? { systemPrompt: CHAT_SYSTEM_PROMPT } : undefined;
              });
            },
          },
        ],
      },
    });
    services.modelRuntime.registerProvider(providerId, { apiKey: "test" });
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.inMemory(cwd),
      model: faux.getModel(),
      customTools: [echoTool],
      ...(chat ? CHAT_NO_TOOLS : {}),
    });
    captured.activeTools = session.getActiveToolNames();
    await session.prompt("我在想要不要把团队的周会改成异步");
    return captured;
  } finally {
    faux.unregister();
    await rm(cwd, { recursive: true, force: true });
  }
}

test("聊天：模型拿到的工具是零个（自定义工具与 pi 内建一并滤掉），系统提示词整份是聊天那份", async () => {
  const { contexts, piBase, activeTools } = await runTurn(true);
  assert.deepEqual(activeTools, []);
  assert.equal(contexts.length, 1);
  const context = contexts[0];
  assert.ok(context !== undefined);
  assert.equal((context.tools ?? []).length, 0);
  assert.equal(context.systemPrompt, CHAT_SYSTEM_PROMPT);
  // 被换掉的 pi 基底确实在讲工具与文件：不换的话这些话会原样发给一个没有工具的模型
  assert.match(piBase[0] ?? "", /Available tools/);
  assert.match(piBase[0] ?? "", /reading files, executing commands/);
});

test("对照：同样的装配不带 CHAT_NO_TOOLS 时工具照常在（否则上一条什么都没证明）", async () => {
  const { contexts, activeTools } = await runTurn(false);
  assert.ok(activeTools.includes("read_pdf"));
  assert.ok(activeTools.includes("read"));
  const names = (contexts[0]?.tools ?? []).map((tool) => tool.name);
  assert.ok(names.includes("read_pdf"));
  assert.notEqual(contexts[0]?.systemPrompt, CHAT_SYSTEM_PROMPT);
});

test("聊天提示词不提工具、文件、工作区（模型手里没有这些）", () => {
  for (const word of [/\btools?\b/i, /\bfiles?\b/i, /workspace/i, /\bbash\b/i, /\bread_/]) {
    assert.doesNotMatch(CHAT_SYSTEM_PROMPT, word);
  }
});

test("聊天提示词讲清引用的三种出处与 note，且说明读不到引用会话的其余部分", () => {
  assert.doesNotMatch(CHAT_SYSTEM_PROMPT, /<quoted_context> blocks quote earlier parts of this conversation/);
  assert.match(CHAT_SYSTEM_PROMPT, /session="cloud:…"/);
  assert.match(CHAT_SYSTEM_PROMPT, /teammate's session/);
  assert.match(CHAT_SYSTEM_PROMPT, /task="…"/);
  assert.match(CHAT_SYSTEM_PROMPT, /another of their own conversations/);
  assert.match(CHAT_SYSTEM_PROMPT, /note="…"/);
  assert.match(CHAT_SYSTEM_PROMPT, /answer them one by one, in the order of the blocks/);
  assert.match(CHAT_SYSTEM_PROMPT, /cannot open the rest of a quoted session/);
  for (const piece of [QUOTE_FROM_HERE, QUOTE_FROM_TEAMMATE, QUOTE_FROM_MY_OTHER, QUOTE_NOTE]) {
    assert.ok(CHAT_SYSTEM_PROMPT.includes(piece), "与普通智能体的引用说明同一份文字");
    assert.ok(QUOTE_GUIDELINE.includes(piece));
  }
});
