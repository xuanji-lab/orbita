import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { InMemoryModelsStore, type Api, type AssistantMessageEvent, type Context, type Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createModelRuntime } from "./model-catalog.ts";
import { registerAndResolveModel } from "./model-registration.ts";
import {
  GOOGLE_AI_ULTRA_CLIENT_ID_ENV,
  GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV,
} from "../main/provider/google-ai-ultra.ts";
import type { ThinkingLevel } from "../shared/thinking.ts";

const CLIENT_ENV = {
  [GOOGLE_AI_ULTRA_CLIENT_ID_ENV]: "orbita-offline-client",
  [GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV]: "orbita-offline-secret",
};
const CONTEXT: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
type RequestReasoning = Exclude<ThinkingLevel, "off">;
const ULTRA_URL = "https://generativelanguage.googleapis.com/v1beta";

async function withClientEnv<T>(run: () => Promise<T>): Promise<T> {
  const beforeId = process.env[GOOGLE_AI_ULTRA_CLIENT_ID_ENV];
  const beforeSecret = process.env[GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV];
  process.env[GOOGLE_AI_ULTRA_CLIENT_ID_ENV] = CLIENT_ENV[GOOGLE_AI_ULTRA_CLIENT_ID_ENV];
  process.env[GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV] = CLIENT_ENV[GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV];
  try {
    return await run();
  } finally {
    if (beforeId === undefined) delete process.env[GOOGLE_AI_ULTRA_CLIENT_ID_ENV];
    else process.env[GOOGLE_AI_ULTRA_CLIENT_ID_ENV] = beforeId;
    if (beforeSecret === undefined) delete process.env[GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV];
    else process.env[GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV] = beforeSecret;
  }
}

function interactionsResponse(): Response {
  const completed = {
    event_type: "interaction.completed",
    interaction: {
      id: "runtime-registration-test",
      status: "completed",
      usage: {
        total_input_tokens: 1,
        total_output_tokens: 1,
        total_tokens: 2,
      },
    },
  };
  return new Response(`data: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("审核回归：完整 ModelRuntime 注册后的真实发送链", () => {
  test("Ultra：createModelRuntime → registerAndResolveModel → runtime.streamSimple 能到 Interactions", async () => {
    await withClientEnv(async () => {
      const originalFetch = globalThis.fetch;
      const calls: { url: string; body: Record<string, unknown> }[] = [];
      globalThis.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return interactionsResponse();
      };
      try {
        const runtime = await createModelRuntime(new InMemoryModelsStore());
        const model = registerAndResolveModel(
          runtime,
          {
            id: "google-ai-ultra",
            apiKey: "offline-oauth-access-token",
            baseUrl: ULTRA_URL,
            api: "google-interactions",
            models: [{ id: "gemini-4-neon" }],
          },
          "gemini-4-neon",
        );
        assert(model);
        const events: AssistantMessageEvent[] = [];
        for await (const event of runtime.streamSimple(model, CONTEXT, { reasoning: "xhigh" })) {
          events.push(event);
        }
        assert.equal(events.at(-1)?.type, "done", JSON.stringify(events.at(-1)));
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.url, `${ULTRA_URL}/interactions:createPerUserQuota`);
        assert.deepEqual(calls[0]?.body["generation_config"], {
          thinking_level: "xhigh",
          thinking_summaries: "auto",
          max_output_tokens: 65536,
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  test("Gemini API：四款模型的每一档都发 thinkingLevel，不再发 thinkingBudget: -1", async () => {
    await withClientEnv(async () => {
      const cases: ReadonlyArray<readonly [string, readonly RequestReasoning[]]> = [
        ["gemini-4-neon", ["low", "medium", "high", "xhigh"]],
        ["gemini-4-carbon", ["low", "medium", "high"]],
        ["gemini-4-hydrogen", ["low", "medium", "high", "xhigh"]],
        ["gemini-helium", ["minimal", "low", "medium", "high", "xhigh"]],
      ];
      for (const [modelId, levels] of cases) {
        const runtime = await createModelRuntime(new InMemoryModelsStore());
        const model = registerAndResolveModel(
          runtime,
          {
            id: "google",
            apiKey: "sk-offline-test",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            api: "google-generative-ai",
            models: [{ id: modelId }],
          },
          modelId,
        );
        assert(model);
        for (const level of levels) {
          const payload = await captureGooglePayload(runtime, model, level);
          const config = payload["config"] as Record<string, unknown> | undefined;
          const thinking = config?.["thinkingConfig"] as Record<string, unknown> | undefined;
          assert.deepEqual(thinking, {
            includeThoughts: true,
            thinkingLevel: level.toUpperCase(),
          }, `${modelId}/${level}: ${JSON.stringify(payload)}`);
        }
      }
    });
  });
});

async function captureGooglePayload(
  runtime: ModelRuntime,
  model: Model<Api>,
  level: RequestReasoning,
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const events = runtime.streamSimple(model, CONTEXT, {
    reasoning: level,
    onPayload: (payload) => {
      captured = payload as Record<string, unknown>;
      throw new Error("stop before network");
    },
  });
  for await (const _event of events) {
    // onPayload 已截获真实请求体；排干 error 事件即可，不发网络请求。
  }
  assert(captured, `${model.id}/${level} 没有走到构造请求体`);
  return captured;
}
