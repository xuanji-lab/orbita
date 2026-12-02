/**
 * withGatewayAnthropicCompat 的请求形状守卫：Claude 5 系型号经第三方 Anthropic 网关时，发出去的请求回到旧内核的形状——
 * messages 里没有 role=system、工具表里没有 __pi_deferred_placeholder__、thinking 不带 block_binding；官方端点照旧用新能力
 * （同一份上下文对着官方地址确实会带上这些，证明这里的断言能红）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import type { Context, FetchFunction, Model } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { withGatewayAnthropicCompat } from "./model-registration.ts";

/** 与 pi-ai 1.5.2 目录里 claude-opus-5-5 同一组 compat（data/anthropic.json） */
function opus(baseUrl: string): Model<"anthropic-messages"> {
  return {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    provider: "anthropic-compatible",
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    compat: { forceAdaptiveThinking: true, supportsTemperature: false, supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true, supportsStrictTools: true },
  } as Model<"anthropic-messages">;
}

/** durable 的上下文：开头一条带工具声明的系统消息、用户一句、中途又一条系统消息（换了一段提示）、用户再一句 */
const context = {
  messages: [
    { role: "system", content: "", sections: { base: "You are a test." }, toolsAdded: [{ name: "read", description: "read a file", parameters: { type: "object", properties: {} } }], timestamp: 0 },
    { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "ok" }], api: "anthropic-messages", provider: "anthropic-compatible", model: "claude-opus-5-5", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
    { role: "system", content: "", sections: { date: "today" }, timestamp: 3 },
    { role: "user", content: [{ type: "text", text: "again" }], timestamp: 4 },
  ],
} as unknown as Context;

/** 截下请求体后直接报错（不需要回答） */
async function requestBody(model: Model<"anthropic-messages">): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> | undefined;
  const fetch: FetchFunction = async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response("{}", { status: 500 });
  };
  for await (const _event of stream(model, normalizeContext(context), { apiKey: "k", fetch, thinkingEnabled: true, maxRetries: 0 } as Parameters<typeof stream>[2])) {
    // 只要请求发出去
  }
  assert.ok(body !== undefined, "假 fetch 没截到请求体");
  return body;
}

function shape(body: Record<string, unknown>): { systemInMessages: boolean; placeholder: boolean; blockBinding: boolean } {
  const messages = (body["messages"] ?? []) as { role: string }[];
  const tools = (body["tools"] ?? []) as { name: string }[];
  return {
    systemInMessages: messages.some((message) => message.role === "system"),
    placeholder: tools.some((tool) => tool.name === "__pi_deferred_placeholder__"),
    blockBinding: JSON.stringify(body["thinking"] ?? {}).includes("block_binding"),
  };
}

test("第三方网关：请求回到旧内核的形状（无中途 system、无占位工具、无 block_binding）", async () => {
  const body = await requestBody(withGatewayAnthropicCompat(opus("https://rnm.example.fyi")));
  assert.deepEqual(shape(body), { systemInMessages: false, placeholder: false, blockBinding: false });
});

test("官方端点：照旧用新能力（同一份上下文确实会带上这些形状）", async () => {
  const official = opus("https://api.anthropic.com");
  assert.equal(withGatewayAnthropicCompat(official), official);
  const body = await requestBody(official);
  const got = shape(body);
  assert.ok(got.placeholder && got.blockBinding, JSON.stringify(got));
});
