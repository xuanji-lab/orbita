import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { GOOGLE_AI_ULTRA_MODEL_IDS } from "../../shared/known-models.ts";
import { parseModelsBody, resolveModelsUrl, discoverModels, modelsAuthHeaders } from "./discover.ts";

/**
 * 两组用例锁的都是**实测出来的真实行为**（2026-08-25 探测智谱 Coding Plan）：
 * 模型端点的路径按协议走，且有的网关一律返回 HTTP 200、真实状态藏在 body 里。
 */
describe("resolveModelsUrl", () => {
  test("anthropic 兼容：模型端点与对话端点同级，在 /v1 下", () => {
    assert.equal(
      resolveModelsUrl("https://open.bigmodel.cn/api/anthropic", "anthropic-messages"),
      "https://open.bigmodel.cn/api/anthropic/v1/models",
    );
    // 实测：少了 /v1 拿到的是 404 —— 这条用例就是防止再退回去
    assert.notEqual(
      resolveModelsUrl("https://open.bigmodel.cn/api/anthropic", "anthropic-messages"),
      "https://open.bigmodel.cn/api/anthropic/models",
    );
  });

  test("openai 兼容：baseUrl 已含版本段，直接接 /models", () => {
    assert.equal(
      resolveModelsUrl("https://api.deepseek.com", "openai-completions"),
      "https://api.deepseek.com/models",
    );
    assert.equal(
      resolveModelsUrl("https://open.bigmodel.cn/api/paas/v4/", "openai-completions"),
      "https://open.bigmodel.cn/api/paas/v4/models",
    );
  });

  test("用户填了完整对话端点：同级替换成 /models", () => {
    assert.equal(
      resolveModelsUrl("https://gateway.example.com/v1/messages", "anthropic-messages"),
      "https://gateway.example.com/v1/models",
    );
  });
});

describe("parseModelsBody", () => {
  test("「200 包错误」的网关：认 body 里的 code，不认 HTTP 状态", () => {
    // 实测智谱返回的原样形状
    const result = parseModelsBody(
      { code: 401, msg: "令牌已过期或验证不正确", success: false },
      true,
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /令牌已过期/);
    assert.match(result.message, /401/);
  });

  test("404 也被包在 200 里——不能当成「成功但没有模型」", () => {
    const result = parseModelsBody({ code: 500, msg: "404 NOT_FOUND", success: false }, true);
    assert.equal(result.ok, false);
    assert.match(result.message, /404 NOT_FOUND/);
  });

  test("正常响应：从 data[] 取 id", () => {
    const result = parseModelsBody({ data: [{ id: "glm-5.3" }, { id: "glm-4.7" }] }, true);
    assert.deepEqual(result.models, ["glm-5.3", "glm-4.7"]);
    assert.equal(result.ok, true);
  });

  test("兼容 models[] 与字符串数组两种形状", () => {
    assert.deepEqual(parseModelsBody({ models: [{ id: "a" }] }, true).models, ["a"]);
    assert.deepEqual(parseModelsBody({ models: ["a", "b"] }, true).models, ["a", "b"]);
  });

  test("空列表不是成功——让用户知道要手填", () => {
    const result = parseModelsBody({ data: [] }, true);
    assert.equal(result.ok, false);
    assert.match(result.message, /empty/i);
  });

  test("没有 code 字段的正常响应不会被误判为失败", () => {
    assert.equal(parseModelsBody({ data: [{ id: "x" }] }, true).ok, true);
    assert.equal(parseModelsBody({ code: 200, data: [{ id: "x" }] }, true).ok, true);
  });

  test("脏条目被跳过，不产生空 id", () => {
    const result = parseModelsBody({ data: [{ id: "a" }, { id: "" }, { id: 42 }, {}] }, true);
    assert.deepEqual(result.models, ["a"]);
  });
});

describe("discoverModels 的鉴权头口径（Claude OAuth 令牌不是 api key）", () => {
  test("oauth 令牌：Bearer + oauth beta，不再带 x-api-key（上游会判非 Claude Code 请求）", async () => {
    const original = globalThis.fetch;
    let saw: Record<string, string> | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      saw = init?.headers as Record<string, string>;
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-5" }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await discoverModels({
        baseUrl: "https://api.anthropic.com",
        api: "anthropic-messages",
        apiKey: "sk-ant-oat-A",
      });
      assert.equal(result.ok, true);
      assert.ok(saw !== undefined);
      assert.equal(saw.Authorization, "Bearer sk-ant-oat-A");
      assert.match(saw["anthropic-beta"] ?? "", /oauth-2025-04-20/);
      assert.equal("x-api-key" in saw, false);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("普通 api key：仍是双鉴权头（不同网关认不同的那一个）", async () => {
    const original = globalThis.fetch;
    let saw: Record<string, string> | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      saw = init?.headers as Record<string, string>;
      return new Response(JSON.stringify({ data: [{ id: "glm-5.3" }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await discoverModels({
        baseUrl: "https://open.bigmodel.cn/api/anthropic",
        api: "anthropic-messages",
        apiKey: "sk-id.key",
      });
      assert.equal(result.ok, true);
      assert.ok(saw !== undefined);
      assert.equal(saw["x-api-key"], "sk-id.key");
      assert.equal(saw.Authorization, "Bearer sk-id.key");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("Gemini 原生协议（google-generative-ai）", () => {
  test("清单地址一次要够一页；鉴权只带 x-goog-api-key——带 Bearer 会被当 OAuth 令牌拒掉", () => {
    assert.equal(
      resolveModelsUrl("https://generativelanguage.googleapis.com/v1beta", "google-generative-ai"),
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    );
    assert.deepEqual(modelsAuthHeaders("google-generative-ai", "AIza-k"), { "x-goog-api-key": "AIza-k" });
  });

  test("清单条目只有 name: models/<id>：去前缀当 id", () => {
    const result = parseModelsBody(
      { models: [{ name: "models/gemini-2.5-pro" }, { name: "models/gemini-2.5-flash" }] },
      true,
    );
    assert.deepEqual(result.models, ["gemini-2.5-pro", "gemini-2.5-flash"]);
  });

  test("其它协议的鉴权头不变", () => {
    assert.equal(modelsAuthHeaders("openai-responses", "sk-x").Authorization, "Bearer sk-x");
  });
});

describe("Google AI Ultra（官方固定目录，无 models list endpoint）", () => {
  test("返回文档里的五个型号，不发 HTTP 请求", async () => {
    const original = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      throw new Error("Google AI Ultra 不该去猜 /models");
    }) as typeof fetch;
    try {
      const result = await discoverModels({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        api: "google-interactions",
        apiKey: "oauth-access-token",
      });
      assert.equal(result.ok, true);
      assert.deepEqual(result.models, [...GOOGLE_AI_ULTRA_MODEL_IDS]);
      assert.equal(called, false);
    } finally {
      globalThis.fetch = original;
    }
  });
});
