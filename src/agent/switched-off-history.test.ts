/**
 * 设置 › 功能关掉一组工具后，会话历史里还留着那组工具的调用与结果：下一轮的工具清单里已经没有它，
 * 请求仍要成形——调用与结果成对、工具清单里不出现它、不抛错。这里只能测到 pi 的 provider 层把这样的
 * 历史序列化成什么（假 fetch 截下请求体，不联网）；真服务商收不收这样的请求，本机没有密钥测不了。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Type } from "@earendil-works/pi-ai";
import type { Context, FetchFunction, Model } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as completionsStream } from "@earendil-works/pi-ai/api/openai-completions";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

const SWITCHED_OFF_CALLS = [
  { ask: "做三页幻灯片", name: "slides_create", arguments: { path: "deck.slides.json" }, result: "Created deck.slides.json" },
  { ask: "在终端里跑测试", name: "terminal_execute", arguments: { terminalId: "t1", command: "bun test" }, result: "Sent to terminal t1." },
  { ask: "打开这个网页", name: "browser_navigate", arguments: { url: "https://example.com" }, result: "Loaded https://example.com" },
] as const;

type SwitchedOffCall = (typeof SWITCHED_OFF_CALLS)[number];

function history(api: "anthropic-messages" | "openai-completions", call: SwitchedOffCall): Context {
  return {
    systemPrompt: "You are a test.",
    messages: [
      { role: "user", content: [{ type: "text", text: call.ask }], timestamp: 0 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "toolu_off_1", name: call.name, arguments: { ...call.arguments } }],
        api,
        provider: "test",
        model: "m",
        usage,
        stopReason: "toolUse",
        timestamp: 0,
      },
      {
        role: "toolResult",
        toolCallId: "toolu_off_1",
        toolName: call.name,
        content: [{ type: "text", text: call.result }],
        isError: false,
        timestamp: 0,
      },
      { role: "assistant", content: [{ type: "text", text: "做好了。" }], api, provider: "test", model: "m", usage, stopReason: "stop", timestamp: 0 },
      { role: "user", content: [{ type: "text", text: "接着说说别的" }], timestamp: 0 },
    ],
    tools: [{ name: "read", description: "read a file", parameters: Type.Object({ path: Type.String() }) }],
  };
}

function capturingFetch(captured: { body?: unknown }): FetchFunction {
  return async (_input, init) => {
    captured.body = JSON.parse(String(init?.body));
    throw new Error("offline (test)");
  };
}

const anthropicModel: Model<"anthropic-messages"> = {
  id: "claude-sonnet-5-5",
  name: "claude-sonnet-5-5",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200000,
  maxTokens: 8192,
};

const completionsModel: Model<"openai-completions"> = {
  id: "deepseek-chat",
  name: "deepseek-chat",
  api: "openai-completions",
  provider: "deepseek",
  baseUrl: "https://api.deepseek.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
};

describe("关掉的工具组留在历史里：下一轮请求照样成形", () => {
  for (const call of SWITCHED_OFF_CALLS) {
  test(`anthropic-messages：${call.name} 的 tool_use 与 tool_result 成对留在历史，工具清单里没有它`, async () => {
    const captured: { body?: unknown } = {};
    for await (const _event of anthropicStream(anthropicModel, history("anthropic-messages", call), { apiKey: "k", fetch: capturingFetch(captured) })) {
      // 排空到 error 事件（假 fetch 断网）
    }
    const body = captured.body as {
      tools: { name: string }[];
      messages: { role: string; content: { type: string; id?: string; name?: string; tool_use_id?: string }[] }[];
    };
    assert.deepEqual(body.tools.map((tool) => tool.name), ["read"]);
    const blocks = body.messages.flatMap((message) => message.content.map((block) => ({ role: message.role, ...block })));
    const use = blocks.find((block) => block.type === "tool_use");
    const result = blocks.find((block) => block.type === "tool_result");
    assert.equal(use?.name, call.name);
    assert.equal(use?.role, "assistant");
    assert.equal(result?.role, "user");
    assert.equal(result?.tool_use_id, use?.id);
    assert.equal(body.messages.at(-1)?.role, "user");
  });

  test(`openai-completions：${call.name} 的 tool_calls 与 tool 消息成对，工具清单里没有它`, async () => {
    const captured: { body?: unknown } = {};
    for await (const _event of completionsStream(completionsModel, history("openai-completions", call), { apiKey: "k", fetch: capturingFetch(captured) })) {
      // 同上
    }
    const body = captured.body as {
      tools: { function: { name: string } }[];
      messages: { role: string; tool_calls?: { id: string; function: { name: string } }[]; tool_call_id?: string }[];
    };
    assert.deepEqual(body.tools.map((tool) => tool.function.name), ["read"]);
    const sent = body.messages.find((message) => message.tool_calls !== undefined)?.tool_calls?.[0];
    const result = body.messages.find((message) => message.role === "tool");
    assert.equal(sent?.function.name, call.name);
    assert.equal(result?.tool_call_id, sent?.id);
    assert.equal(body.messages.at(-1)?.role, "user");
  });
  }
});
