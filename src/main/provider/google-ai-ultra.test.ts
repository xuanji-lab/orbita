import assert from "node:assert/strict";
import { createHash, type JsonWebKey } from "node:crypto";
import { get as httpGet } from "node:http";
import { describe, test } from "node:test";
import {
  Type,
  isRetryableAssistantError,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AuthEvent,
  type AuthPrompt,
  type Context,
  type OAuthAuth,
  type OAuthCredential,
  type Provider,
  type Usage,
} from "@earendil-works/pi-ai";
import { classifyGoogleInteractionsError } from "@earendil-works/pi-ai/api/google-interactions-errors";
import {
  GOOGLE_AI_ULTRA_CLIENT_ID_ENV,
  GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV,
  createGoogleAiUltraRuntimeProvider,
  googleAiUltraClientFromEnv,
  registerGoogleAiUltraRuntime,
} from "./google-ai-ultra.ts";

const CLIENT_ID = "orbita-approved-test-client";
const CLIENT_SECRET = "orbita-test-secret";
const CLIENT = {
  [GOOGLE_AI_ULTRA_CLIENT_ID_ENV]: CLIENT_ID,
  [GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV]: CLIENT_SECRET,
};
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const encoder = new TextEncoder();

type FetchCall = { url: string; init: RequestInit | undefined };
type FetchHandler = (url: string, init: RequestInit | undefined, call: number) => Response | Promise<Response>;

/** 所有 HTTP 都必须经过本地 stub；测试没有真实 Google 请求。 */
async function withFetchStub<T>(handler: FetchHandler, run: (calls: FetchCall[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const [input, init] = args;
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function oauthOf(provider: Provider): OAuthAuth {
  assert(provider.auth.oauth);
  return provider.auth.oauth;
}

function jwt(claims: Record<string, unknown>): string {
  return `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test-only`;
}

function decodePart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

interface DpopKey {
  kty: string;
  crv: string;
  x: string;
  y: string;
  d: string;
}

async function makeCredential(): Promise<OAuthCredential> {
  const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const key = (await crypto.subtle.exportKey("jwk", privateKey)) as DpopKey;
  return { type: "oauth", access: "old-access", refresh: "refresh-token", expires: 1, dpopKey: key };
}

function dpopKeyOf(credential: OAuthCredential): DpopKey {
  const key = credential.dpopKey as Partial<DpopKey> | undefined;
  assert(key?.kty && key.crv && key.x && key.y && key.d);
  return key as DpopKey;
}

async function verifyDpop(proof: string): Promise<Record<string, unknown>> {
  const [encodedHeader, encodedPayload, encodedSignature] = proof.split(".");
  assert(encodedHeader && encodedPayload && encodedSignature);
  const header = decodePart(encodedHeader);
  const payload = decodePart(encodedPayload);
  assert.equal(header.typ, "dpop+jwt");
  assert.equal(header.alg, "ES256");
  const jwk = header.jwk as JsonWebKey;
  assert.equal(jwk.kty, "EC");
  assert.equal(jwk.crv, "P-256");
  assert.equal("d" in jwk, false);
  assert.equal("ext" in jwk, false);
  assert.equal("key_ops" in jwk, false);
  const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    Buffer.from(encodedSignature, "base64url"),
    encoder.encode(`${encodedHeader}.${encodedPayload}`),
  );
  assert.equal(valid, true, "DPoP 必须是 WebCrypto raw R||S 的 ES256 签名");
  return payload;
}

function formOf(call: FetchCall | undefined): URLSearchParams {
  assert(call?.init?.body instanceof URLSearchParams);
  return call.init.body;
}

function headerOf(call: FetchCall | undefined, name: string): string {
  const headers = call?.init?.headers as Record<string, string | undefined> | undefined;
  const value = headers?.[name];
  assert(value);
  return value;
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

describe("Orbita 自有 client 配置与 ModelRuntime 注册", () => {
  test("缺任一环境变量都给出未配置错误，且不回显 client 值", () => {
    const missingConfigs: Readonly<Record<string, string | undefined>>[] = [
      {},
      { [GOOGLE_AI_ULTRA_CLIENT_ID_ENV]: CLIENT_ID },
      { [GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV]: CLIENT_SECRET },
    ];
    for (const env of missingConfigs) {
      assert.throws(
        () => googleAiUltraClientFromEnv(env),
        (error: unknown) => {
          assert(error instanceof Error);
          assert.equal(error.message, "GOOGLE_AI_ULTRA_CLIENT_NOT_CONFIGURED");
          assert.equal(error.message.includes(CLIENT_ID), false);
          assert.equal(error.message.includes(CLIENT_SECRET), false);
          return true;
        },
      );
    }
    assert.deepEqual(googleAiUltraClientFromEnv(CLIENT), {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    });
  });

  test("未配置不拖垮 runtime；配置后注册五个固定模型，没有 generateContent 冒充", () => {
    const registered: Provider[] = [];
    const runtime = {
      registerNativeProvider(provider: Provider): void {
        registered.push(provider);
      },
    };
    assert.equal(registerGoogleAiUltraRuntime(runtime, {}), false);
    assert.equal(registered.length, 0);
    assert.equal(registerGoogleAiUltraRuntime(runtime, CLIENT), true);
    const provider = registered[0];
    assert(provider);
    assert.equal(provider.id, "google-ai-ultra");
    assert.deepEqual(
      provider.getModels().map((model) => model.id),
      ["gemini-helium", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"],
    );
    assert(provider.getModels().every((model) => model.api === "google-interactions"));
  });
});

describe("Google 官方 OAuth：PKCE + loopback + DPoP（全离线）", () => {
  test("真实本地回调完成登录；授权 URL、PKCE、ID token 与 DPoP 签名逐项核对", async () => {
    let authorizeUrl = "";
    let finishCallback: () => void = () => undefined;
    const callbackFinished = new Promise<void>((resolve) => {
      finishCallback = resolve;
    });
    await withFetchStub(
      (url, init) => {
        assert.equal(url, TOKEN_URL);
        assert(init?.body instanceof URLSearchParams);
        const form = init.body;
        assert.equal(form.get("grant_type"), "authorization_code");
        assert.equal(form.get("client_id"), CLIENT_ID);
        assert.equal(form.get("client_secret"), CLIENT_SECRET);
        assert.equal(form.get("code"), "single-use-code");
        const auth = new URL(authorizeUrl);
        return Response.json({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3599,
          scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
          id_token: jwt({
            iss: "https://accounts.google.com",
            aud: CLIENT_ID,
            exp: Math.floor(Date.now() / 1000) + 3600,
            nonce: auth.searchParams.get("nonce"),
          }),
        });
      },
      async (calls) => {
        const provider = createGoogleAiUltraRuntimeProvider(CLIENT);
        const oauth = oauthOf(provider);
        let callbackError: Error | undefined;
        let callbackStatus = 0;
        let callbackBody = "";
        const controller = new AbortController();
        const login = oauth.login({
          signal: controller.signal,
          prompt(prompt: AuthPrompt): Promise<string> {
            assert.equal(prompt.type, "manual_code");
            return new Promise<string>((_resolve, reject) => {
              const cancel = () => reject(new Error("manual prompt cancelled"));
              if (prompt.signal?.aborted) cancel();
              else prompt.signal?.addEventListener("abort", cancel, { once: true });
            });
          },
          notify(event: AuthEvent): void {
            if (event.type !== "auth_url") return;
            authorizeUrl = event.url;
            setImmediate(() => {
              try {
                const auth = new URL(event.url);
                const redirect = new URL(auth.searchParams.get("redirect_uri") ?? "");
                assert.equal(redirect.hostname, "127.0.0.1");
                assert.equal(redirect.pathname, "/oauth2callback");
                redirect.searchParams.set("code", "single-use-code");
                redirect.searchParams.set("state", auth.searchParams.get("state") ?? "");
                httpGet(redirect, (response) => {
                  callbackStatus = response.statusCode ?? 0;
                  response.setEncoding("utf8");
                  response.on("data", (chunk: string) => {
                    callbackBody += chunk;
                  });
                  response.once("end", finishCallback);
                }).on("error", (error) => {
                  callbackError = error;
                });
              } catch (error) {
                callbackError = error instanceof Error ? error : new Error(String(error));
              }
            });
          },
        });
        const credential = await login;
        await callbackFinished;
        assert.equal(callbackError, undefined);
        assert.equal(callbackStatus, 200);
        assert.match(callbackBody, /Signed in to Google AI Ultra plan/);
        assert.equal(callbackBody.includes("<svg"), false);
        assert.equal(credential.access, "new-access");
        assert.equal(credential.refresh, "new-refresh");
        assert.equal(credential.type, "oauth");
        const key = dpopKeyOf(credential);
        assert.deepEqual(Object.keys(key).sort(), ["crv", "d", "kty", "x", "y"]);

        assert.equal(calls.length, 1);
        const auth = new URL(authorizeUrl);
        assert.equal(auth.origin + auth.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
        assert.equal(auth.searchParams.get("client_id"), CLIENT_ID);
        assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
        assert.equal(
          auth.searchParams.get("scope"),
          "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
        );
        const form = formOf(calls[0]);
        const verifier = form.get("code_verifier");
        assert(verifier);
        assert.equal(
          auth.searchParams.get("code_challenge"),
          createHash("sha256").update(verifier).digest("base64url"),
        );
        assert.equal(form.get("redirect_uri"), auth.searchParams.get("redirect_uri"));

        const payload = await verifyDpop(headerOf(calls[0], "DPoP"));
        assert.equal(payload.htm, "POST");
        assert.equal(payload.htu, TOKEN_URL);
        assert.equal(payload.jti, createHash("sha256").update("single-use-code").digest("base64url"));
        assert.deepEqual(await oauth.toAuth(credential), { headers: { Authorization: "Bearer new-access" } });
      },
    );
  });

  test("refresh 依次处理 DPoP nonce 与本机时钟偏快，保留 refresh token 和最新 nonce", async () => {
    const credential = await makeCredential();
    credential.dpopNonce = "stale-nonce";
    const oauth = oauthOf(createGoogleAiUltraRuntimeProvider(CLIENT));
    await withFetchStub(
      (_url, _init, call) => {
        if (call === 1) {
          return Response.json(
            { error: "use_dpop_nonce", error_description: "fresh nonce required" },
            { status: 400, headers: { "DPoP-Nonce": "server-nonce" } },
          );
        }
        if (call === 2) {
          return Response.json(
            { error: "invalid_dpop_proof", error_description: "iat is in the future" },
            { status: 400, headers: { Date: new Date(1_800_000_000_000).toUTCString() } },
          );
        }
        assert.equal(call, 3);
        return Response.json(
          { access_token: "refreshed-access", expires_in: 3600 },
          { headers: { "DPoP-Nonce": "next-nonce" } },
        );
      },
      async (calls) => {
        const fresh = await oauth.refresh(credential, AbortSignal.timeout(5000));
        assert.equal(calls.length, 3);
        assert.equal(fresh.access, "refreshed-access");
        assert.equal(fresh.refresh, "refresh-token");
        assert.equal(fresh.dpopNonce, "next-nonce");
        const second = await verifyDpop(headerOf(calls[1], "DPoP"));
        const third = await verifyDpop(headerOf(calls[2], "DPoP"));
        assert.equal(second.nonce, "server-nonce");
        assert.equal(third.nonce, "server-nonce");
        assert.equal(third.iat, 1_800_000_000);
        for (const call of calls) {
          const form = formOf(call);
          assert.equal(form.get("grant_type"), "refresh_token");
          assert.equal(form.get("refresh_token"), "refresh-token");
          assert.equal(form.get("client_id"), CLIENT_ID);
        }
      },
    );
  });

  test("invalid_grant / unauthorized_client 要求七天重连；缺 DPoP key 同样要求重登且不发请求", async () => {
    const oauth = oauthOf(createGoogleAiUltraRuntimeProvider(CLIENT));
    for (const code of ["invalid_grant", "unauthorized_client"]) {
      await withFetchStub(
        () => Response.json({ error: code }, { status: 400 }),
        async (calls) => {
          await assert.rejects(async () => oauth.refresh(await makeCredential(), AbortSignal.timeout(5000)), /sign in again/);
          assert.equal(calls.length, 1);
        },
      );
    }
    await withFetchStub(
      () => {
        throw new Error("不应发请求");
      },
      async (calls) => {
        const broken = await makeCredential();
        delete broken.dpopKey;
        await assert.rejects(() => oauth.refresh(broken, AbortSignal.timeout(5000)), /sign in again/);
        assert.equal(calls.length, 0);
      },
    );
  });
});

function sseResponse(events: Record<string, unknown>[]): Response {
  const text = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
  const bytes = encoder.encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // 故意不按事件边界切片，覆盖增量 SSE 解码。
      for (let offset = 0; offset < bytes.length; offset += 37) controller.enqueue(bytes.slice(offset, offset + 37));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function completed(status = "completed"): Record<string, unknown> {
  return {
    event_type: "interaction.completed",
    interaction: {
      id: "interaction-test",
      status,
      usage: {
        total_input_tokens: 12,
        total_cached_tokens: 2,
        total_output_tokens: 4,
        total_thought_tokens: 3,
        total_tokens: 21,
      },
    },
  };
}

function doneMessage(events: AssistantMessageEvent[]): AssistantMessage {
  const done = events.at(-1);
  assert(done?.type === "done");
  return done.message;
}

function errorMessage(events: AssistantMessageEvent[]): AssistantMessage {
  const error = events.at(-1);
  assert(error?.type === "error");
  return error.error;
}

function replayContext(modelId: string): Context {
  return {
    systemPrompt: "Use the lookup tool.",
    tools: [
      {
        name: "lookup",
        description: "Look up a fact",
        parameters: Type.Object({ q: Type.String() }, { additionalProperties: false }),
      },
    ],
    messages: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "previous thought", thinkingSignature: "signed-thought" },
          { type: "text", text: "I will look it up." },
          { type: "toolCall", id: "call-1", name: "lookup", arguments: { q: "Orbita" } },
        ],
        api: "google-interactions",
        provider: "google-ai-ultra",
        model: modelId,
        usage: emptyUsage(),
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "lookup",
        content: [{ type: "text", text: "local agent" }],
        isError: false,
        timestamp: 2,
      },
      { role: "user", content: "Continue", timestamp: 3 },
    ],
  };
}

interface RequestStep {
  type: string;
  signature?: string;
  id?: string;
  call_id?: string;
  [key: string]: unknown;
}

describe("Interactions:createPerUserQuota 请求、SSE 与工具重放（全离线）", () => {
  test("固定端点收到完整重放；流式 thought / function_call 参数、签名和 usage 正确还原", async () => {
    const provider = createGoogleAiUltraRuntimeProvider(CLIENT);
    const model = provider.getModels().find((item) => item.id === "gemini-4-neon");
    assert(model);
    await withFetchStub(
      () =>
        sseResponse([
          { event_type: "step.start", index: 0, step: { type: "thought", signature: "sig-" } },
          { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "thinking" } } },
          { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "complete" } },
          { event_type: "step.stop", index: 0 },
          { event_type: "step.start", index: 1, step: { type: "function_call", id: "new-call", name: "lookup" } },
          { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: "{\"q\":" } },
          { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: "\"Orbita\"}" } },
          { event_type: "step.stop", index: 1 },
          { event_type: "step.start", index: 2, step: { type: "model_output" } },
          { event_type: "step.delta", index: 2, delta: { type: "text", text: "Done" } },
          { event_type: "step.stop", index: 2 },
          completed("requires_action"),
        ]),
      async (calls) => {
        const events: AssistantMessageEvent[] = [];
        for await (const event of provider.stream(model, replayContext(model.id), {
          headers: { Authorization: "Bearer offline-token" },
        })) {
          events.push(event);
        }
        const output = doneMessage(events);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.url, "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota");
        assert.equal(calls[0]?.url.includes("generateContent"), false);
        const headers = calls[0]?.init?.headers as Record<string, string>;
        assert.equal(headers.Authorization, "Bearer offline-token");
        assert.equal(headers.accept, "text/event-stream");
        assert.equal(headers["user-agent"], "Orbita");
        const payload = JSON.parse(String(calls[0]?.init?.body)) as {
          model: string;
          store: boolean;
          stream: boolean;
          system_instruction: string;
          tools: unknown[];
          input: RequestStep[];
        };
        assert.equal(payload.model, "gemini-4-neon");
        assert.equal(payload.store, false);
        assert.equal(payload.stream, true);
        assert.equal(payload.system_instruction, "Use the lookup tool.");
        assert.equal(payload.tools.length, 1);
        assert.deepEqual(
          payload.input.map((step) => [step.type, step.signature, step.id ?? step.call_id]),
          [
            ["thought", "signed-thought", undefined],
            ["model_output", undefined, undefined],
            ["function_call", undefined, "call-1"],
            ["function_result", undefined, "call-1"],
            ["user_input", undefined, undefined],
          ],
        );
        assert.deepEqual(output.content, [
          { type: "thinking", thinking: "thinking", thinkingSignature: "sig-complete" },
          { type: "toolCall", id: "new-call", name: "lookup", arguments: { q: "Orbita" } },
          { type: "text", text: "Done" },
        ]);
        assert.equal(output.stopReason, "toolUse");
        assert.equal(output.responseId, "interaction-test");
        assert.equal(output.usage.input, 10);
        assert.equal(output.usage.output, 7);
        assert.equal(output.usage.reasoning, 3);
        assert.equal(output.usage.cacheRead, 2);
      },
    );
  });

  test("跨模型未签名 function_call 重放前插官方 sentinel，不带旧模型签名", async () => {
    const provider = createGoogleAiUltraRuntimeProvider(CLIENT);
    const model = provider.getModels().find((item) => item.id === "gemini-4-hydrogen");
    assert(model);
    const context = replayContext("claude-opus-5-5");
    const assistant = context.messages[0];
    assert(assistant?.role === "assistant");
    assistant.api = "anthropic-messages";
    assistant.provider = "claude";
    await withFetchStub(
      () => sseResponse([completed()]),
      async (calls) => {
        for await (const _event of provider.stream(model, context, { headers: { Authorization: "Bearer offline" } })) {
          // 只需让请求完整结束。
        }
        const payload = JSON.parse(String(calls[0]?.init?.body)) as { input: RequestStep[] };
        assert.equal(payload.input.some((step) => step.signature === "signed-thought"), false);
        assert.equal(JSON.stringify(payload.input).includes("previous thought"), false);
        const callIndex = payload.input.findIndex((step) => step.type === "function_call");
        assert(callIndex > 0);
        assert.deepEqual(payload.input[callIndex - 1], { type: "thought", signature: "skip_thought_signature_validator" });
      },
    );
  });

  test("streamSimple 把 xhigh 发到 Interactions generation_config，而非 generateContent 参数", async () => {
    const provider = createGoogleAiUltraRuntimeProvider(CLIENT);
    const model = provider.getModels().find((item) => item.id === "gemini-helium");
    assert(model);
    await withFetchStub(
      () => sseResponse([completed()]),
      async (calls) => {
        for await (const _event of provider.streamSimple(model, { messages: [] }, {
          headers: { Authorization: "Bearer offline" },
          reasoning: "xhigh",
        })) {
          // 请求体在完成后统一核对。
        }
        const payload = JSON.parse(String(calls[0]?.init?.body)) as {
          generation_config: { thinking_level: string; thinking_summaries: string; max_output_tokens: number };
        };
        assert.deepEqual(payload.generation_config, {
          thinking_level: "xhigh",
          thinking_summaries: "auto",
          max_output_tokens: 65536,
        });
      },
    );
  });

  test("分钟级 429 真正重试一次后恢复，不等真实时间也不访问网络", async () => {
    const provider = createGoogleAiUltraRuntimeProvider(CLIENT);
    const model = provider.getModels()[0];
    assert(model);
    await withFetchStub(
      (_url, _init, call) => {
        if (call === 1) {
          return new Response(JSON.stringify({ error: { message: "Too many requests" } }), {
            status: 429,
            headers: { "retry-after": "0" },
          });
        }
        assert.equal(call, 2);
        return sseResponse([completed()]);
      },
      async (calls) => {
        const events: AssistantMessageEvent[] = [];
        for await (const event of provider.stream(model, { messages: [] }, {
          headers: { Authorization: "Bearer offline" },
          maxRetries: 1,
        })) {
          events.push(event);
        }
        assert.equal(calls.length, 2);
        assert.equal(doneMessage(events).stopReason, "stop");
      },
    );
  });

  test("401 进入 error 事件；429 月度额度与不在套餐永久失败，分钟限流仍可重试", async () => {
    const unauthorized = classifyGoogleInteractionsError({
      status: 401,
      headers: new Headers(),
      body: JSON.stringify([{ error: { message: "Request had invalid authentication credentials." } }]),
      modelId: "gemini-4-neon",
    });
    assert.match(unauthorized.message, /Please sign in again/);
    const monthly = classifyGoogleInteractionsError({
      status: 429,
      headers: new Headers({ "retry-after": "3600" }),
      body: JSON.stringify({
        error: {
          message: "Rate limit exceeded for model gemini-4-neon (limit: 100 allowance per month)",
          details: [{
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaId: "GenerativeLanguagePerUserQuotaPerMonth", quotaValue: "100" }],
          }],
        },
      }),
      modelId: "gemini-4-neon",
    });
    assert.equal(monthly.final, true);
    assert.match(monthly.message, /Monthly Google AI Ultra allowance reached/);
    const notOnPlan = classifyGoogleInteractionsError({
      status: 429,
      headers: new Headers(),
      body: JSON.stringify({ error: { message: "Please upgrade your tier to use this model" } }),
      modelId: "gemini-unknown",
    });
    assert.equal(notOnPlan.final, true);
    assert.match(notOnPlan.message, /not available on the Google AI Ultra plan/);
    const perMinute = classifyGoogleInteractionsError({
      status: 429,
      headers: new Headers({ "retry-after": "0" }),
      body: JSON.stringify({ error: { message: "Too many requests" } }),
      modelId: "gemini-4-neon",
    });
    assert.equal(perMinute.final, false);

    const base: AssistantMessage = {
      role: "assistant",
      content: [],
      api: "google-interactions",
      provider: "google-ai-ultra",
      model: "gemini-4-neon",
      usage: emptyUsage(),
      stopReason: "error",
      timestamp: 1,
    };
    assert.equal(isRetryableAssistantError({ ...base, errorMessage: monthly.message }), false);
    assert.equal(isRetryableAssistantError({ ...base, errorMessage: notOnPlan.message }), false);
    assert.equal(isRetryableAssistantError({ ...base, errorMessage: "429 Too many requests" }), true);

    const provider = createGoogleAiUltraRuntimeProvider(CLIENT);
    const model = provider.getModels()[0];
    assert(model);
    await withFetchStub(
      () => new Response(JSON.stringify({ error: { message: "invalid token" } }), { status: 401 }),
      async () => {
        const events: AssistantMessageEvent[] = [];
        for await (const event of provider.stream(model, { messages: [] }, {
          headers: { Authorization: "Bearer expired" },
          maxRetries: 2,
        })) {
          events.push(event);
        }
        assert.match(errorMessage(events).errorMessage ?? "", /Please sign in again/);
      },
    );
  });
});
