/**
 * 设置页 / 底栏菜单看到的型号参数，必须与会话里 pi 真正拿到的一致——用**真的** pi 目录跑。
 *
 * 起因（2026-10-24 审计）：白名单的思考档只进菜单、不进会话。kimi-for-coding 菜单里
 * 有 max、会话里没有；OpenCode Go 的 deepseek-v4.1-flash 选 max 实际发 high；
 * OpenCode Go 的 kimi-k3 菜单给三档、会话只有 max。每一条都是「两边各算各的」，
 * 单测替身发现不了——替身就是照着其中一边写的。这里不造替身：遍历每个服务商条目 ×
 * 它会遇到的型号，两边各算一遍，逐字段比。以后往白名单加型号，这条测试自动把它纳入。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { getSupportedThinkingLevels, InMemoryModelsStore, type Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { KNOWN_MODELS } from "../shared/known-models.ts";
import {
  KNOWN_PROVIDERS,
  accessFamilyOf,
  catalogPreferenceOf,
  endpointHintsOf,
  knownAccessMethods,
  type KnownProvider,
} from "../shared/known-providers.ts";
import { modelThinkingLevels, resolveModelDefaults } from "../shared/model-defaults.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "../shared/thinking.ts";
import { createModelRuntime, type ModelCatalog } from "./model-catalog.ts";
import { registerAndResolveModel, toBuiltinProvider } from "./model-registration.ts";

/** 会话里解析出的模型（registerAndResolveModel 的非空返回） */
type PiModelLike = NonNullable<ReturnType<typeof registerAndResolveModel>>;

/** 真模型目录（不读 ~/.pi/agent，不联网） */
async function freshRuntime(): Promise<ModelCatalog> {
  return createModelRuntime(new InMemoryModelsStore());
}

const ordered = (levels: readonly ThinkingLevel[]) =>
  [...levels].sort((a, b) => THINKING_LEVELS.indexOf(a) - THINKING_LEVELS.indexOf(b));

interface Sides {
  ui: { contextWindow: number; maxTokens: number; image: boolean; levels: readonly ThinkingLevel[] | null };
  runtime:
    | { contextWindow: number; maxTokens: number; image: boolean; levels: ThinkingLevel[]; api: string; baseUrl: string }
    | undefined;
  /** 这家服务商条目配的协议与地址（会话必须照这个发） */
  endpoint: { api: string; baseUrl: string };
}

/** 兼容条目没有预填地址（用户自己填），测试里给一个占位 */
function baseUrlOf(known: KnownProvider): string {
  return known.baseUrl === "" ? "https://gateway.example/v1" : known.baseUrl;
}

/** 一个（服务商条目，型号）在两边各算出什么 */
async function bothSides(
  known: KnownProvider,
  modelId: string,
  /** 用户在型号弹窗里勾的档（ModelDecl.thinkingLevels）；缺省 = 继承 */
  thinkingLevels?: ThinkingLevel[],
): Promise<Sides> {
  // 设置页的目录快照来自一个没注册过任何东西的运行时（runtime.ts 的 listBuiltins 同款）
  const catalog = (await freshRuntime()).getProviders().map(toBuiltinProvider);
  const prefer = catalogPreferenceOf(known);
  const defaults = resolveModelDefaults(catalog, modelId, prefer);
  const runtime = await freshRuntime();
  const model = registerAndResolveModel(
    runtime,
    {
      id: known.id,
      apiKey: "sk-test",
      baseUrl: baseUrlOf(known),
      api: known.api,
      models: [{ id: modelId, ...(thinkingLevels === undefined ? {} : { thinkingLevels }) }],
      // 与主进程装配会话载荷同一个函数（main/agent/ipc 的 resolveProviderSecrets）
      ...endpointHintsOf(known, { api: known.api, baseUrl: baseUrlOf(known) }),
    },
    modelId,
  );
  return {
    ui: {
      contextWindow: defaults.contextWindow,
      maxTokens: defaults.maxTokens,
      image: defaults.input.includes("image"),
      levels: modelThinkingLevels(modelId, catalog, null, prefer, thinkingLevels),
    },
    runtime:
      model === undefined
        ? undefined
        : {
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            image: model.input.includes("image"),
            levels: getSupportedThinkingLevels(model),
            api: model.api,
            baseUrl: model.baseUrl,
          },
    // 期望值按没注册过的目录算：注册之后运行时里的同 id 服务商已被我们的条目替换
    endpoint: expectedEndpoint(known, modelId, await freshRuntime()),
  };
}

/**
 * 会话该用的端点：多协议网关（条目声明 protocolPerModel，且地址属于它某组官方端点）的本家目录
 * 收录了这个型号时，协议听型号自己的（minimax-m3 走 Anthropic 协议），地址取**同一组**里该协议的
 * （inference/go，不是 inference/go/v1；存的是 zen/go 就是 zen/go）；否则协议、地址都听条目的。
 * **不看目录里型号的地址**——那会随上游改名漂移（审核 F-2）。
 */
function expectedEndpoint(known: KnownProvider, modelId: string, runtime: ModelCatalog): { api: string; baseUrl: string } {
  const entry = { api: known.api, baseUrl: baseUrlOf(known) };
  if (known.catalogId === undefined || known.protocolPerModel !== true) return entry;
  const family = accessFamilyOf(known, entry);
  const own = runtime.getModels(known.catalogId).find((model) => model.id === modelId);
  if (family === undefined || own === undefined) return entry;
  return { api: own.api, baseUrl: family.find((method) => method.api === own.api)?.baseUrl ?? entry.baseUrl };
}

function assertAgree(label: string, sides: Sides): void {
  assert.ok(sides.runtime !== undefined, `${label}：会话里解析不出这个型号`);
  // 协议与地址听服务商条目的：目录只借参数。以前目录条目的 api / baseUrl 会盖掉条目配的，
  // zhipu-coding 的会话一直悄悄发到 OpenAI 协议的 Coding Plan 端点（2026-10-24 查出）
  assert.equal(sides.runtime.api, sides.endpoint.api, `${label} 协议`);
  assert.equal(sides.runtime.baseUrl, sides.endpoint.baseUrl, `${label} 地址`);
  assert.equal(sides.runtime.contextWindow, sides.ui.contextWindow, `${label} 窗口`);
  assert.equal(sides.runtime.maxTokens, sides.ui.maxTokens, `${label} 输出上限`);
  // 图片徽标说能看图、会话里却被 pi 当纯文本剥图（或反过来），是同一类两套话
  assert.equal(sides.runtime.image, sides.ui.image, `${label} 收不收图`);
  // 菜单说「未知」（null）时按全量显示、开轮后由 thinking 事件纠真——那不是撒谎，不比
  if (sides.ui.levels !== null) {
    assert.deepEqual(ordered(sides.runtime.levels), ordered(sides.ui.levels), `${label} 思考档`);
  }
}

describe("白名单一致性 —— 菜单里能选的，就是会话里真能发出去的", () => {
  test("每个服务商条目 × 白名单型号与它本家目录的型号：窗口、输出、思考档两边一致", async () => {
    const catalog = (await freshRuntime()).getProviders().map(toBuiltinProvider);
    for (const known of KNOWN_PROVIDERS) {
      const home = catalog.find((provider) => provider.id === known.catalogId)?.models.map((model) => model.id) ?? [];
      const ids = new Set([...Object.keys(KNOWN_MODELS), ...home]);
      for (const modelId of ids) {
        assertAgree(`${known.id}/${modelId}`, await bothSides(known, modelId));
      }
    }
  });

  const entry = (id: string) => {
    const known = KNOWN_PROVIDERS.find((item) => item.id === id);
    assert.ok(known !== undefined, id);
    return known;
  };

  test("用户勾的思考档两边都盖过白名单与目录：菜单只剩勾的，会话的支持集也只剩勾的", async () => {
    const cases: Array<[string, string, ThinkingLevel[]]> = [
      ["opencode-go", "kimi-k3", ["high"]], // 目录说了算的网关（目录给 max）
      ["kimi-coding", "kimi-k3", ["off", "max"]], // 白名单是 low/high/max
      ["claude", "claude-opus-5", ["low", "xhigh"]], // 本家目录 + 白名单 + adaptive
      ["openai-compatible", "glm-5.3", ["low"]], // 自建网关跨目录借参
      ["openai-compatible", "never-heard-of-it", ["medium", "high"]], // 目录与白名单都不认识
    ];
    for (const [providerId, modelId, levels] of cases) {
      const sides = await bothSides(entry(providerId), modelId, levels);
      assert.deepEqual(sides.ui.levels, levels, `${providerId}/${modelId} 菜单`);
      assertAgree(`${providerId}/${modelId}（覆盖）`, sides);
    }
  });

  test("OpenCode Go 的 kimi-k3：目录说了算，两边都只有 max（白名单的三档不适用于这家网关）", async () => {
    const sides = await bothSides(entry("opencode-go"), "kimi-k3");
    assert.deepEqual(sides.ui.levels, ["max"]);
    assert.deepEqual(sides.runtime?.levels, ["max"]);
  });

  test("OpenCode Go 的 deepseek-v4.1-flash：目录收录后目录说了算（这家网关关不掉思考），两边都没有 off", async () => {
    // pi 1.5.2 的 opencode-go 目录收录了它（档位表 off: null）；0.84.3 时没收，靠白名单的四档
    const catalogEntry = (await freshRuntime()).getModel("opencode-go", "deepseek-v4.1-flash");
    assert.ok(catalogEntry !== undefined, "前提：本家目录收录了这个型号");
    const sides = await bothSides(entry("opencode-go"), "deepseek-v4.1-flash");
    assert.deepEqual(sides.ui.levels, ["low", "high", "max"]);
    assert.deepEqual(ordered(sides.runtime?.levels ?? []), ["low", "high", "max"]);
  });

  test("OpenCode Go 是多协议网关：minimax-m3 照目录走 Anthropic 协议，声明里混了白名单型号（走补注册）也不变", async () => {
    for (const declared of [["minimax-m3"], ["minimax-m3", "deepseek-v4.1-flash"]]) {
      const known = entry("opencode-go");
      const model = registerAndResolveModel(
        await freshRuntime(),
        {
          id: known.id,
          apiKey: "sk-test",
          baseUrl: known.baseUrl,
          api: known.api,
          models: declared.map((id) => ({ id })),
          ...endpointHintsOf(known, known),
        },
        "minimax-m3",
      );
      assert.equal(model?.api, "anthropic-messages", declared.join(","));
      // Anthropic 客户端自己接 /v1/messages：地址必须是 /inference/go，带 /v1 会变成 /v1/v1/messages → 404
      assert.equal(model?.baseUrl, "https://opencode.ai/inference/go", declared.join(","));
    }
  });

  test("OpenCode Go 换成镜像地址时不猜另一协议的地址：协议与地址全听条目的（295 的规则）", async () => {
    const known = entry("opencode-go");
    const mirror = { api: known.api, baseUrl: "https://mirror.example/zen/go/v1" };
    const model = registerAndResolveModel(
      await freshRuntime(),
      {
        id: known.id,
        apiKey: "sk-test",
        ...mirror,
        models: [{ id: "minimax-m3" }],
        ...endpointHintsOf(known, mirror),
      },
      "minimax-m3",
    );
    assert.equal(model?.api, "openai-completions");
    assert.equal(model?.baseUrl, "https://mirror.example/zen/go/v1");
  });

  /**
   * 存哪一组的地址，换协议的型号就拿哪一组的地址：已存 zen/go 的老实例不迁移、不坏；照文档填了
   * 按协议分子路径的也一样。每组取本家目录里每种协议的全部型号（Anthropic / Responses / Chat）。
   */
  for (const [label, stored] of [
    ["inference/go（默认）", "https://opencode.ai/inference/go/v1"],
    ["zen/go（旧写法）", "https://opencode.ai/zen/go/v1"],
    ["文档的 /openai/v1 子路径", "https://opencode.ai/inference/go/openai/v1"],
  ] as const) {
    test(`OpenCode Go 存的是 ${label}：三种协议的地址都出自同一组`, async () => {
      const known = entry("opencode-go");
      const endpoint = { api: known.api, baseUrl: stored };
      const family = accessFamilyOf(known, endpoint);
      assert.ok(family !== undefined, label);
      const home = (await freshRuntime()).getModels("opencode-go");
      const seen = new Set<string>();
      // 这一组没声明的协议（zen/go 旧写法没有 Google 路由）：地址退回条目的，请求打不通——
      // 既有限制（main 上联网刷新后的 gemini-*-contributor 同样如此），不在这条里断言，单独列出
      const unsupported: string[] = [];
      for (const own of home) {
        if (family.find((method) => method.api === own.api) === undefined) {
          unsupported.push(`${own.id}[${own.api}]`);
          continue;
        }
        const model = registerAndResolveModel(
          await freshRuntime(),
          { id: known.id, apiKey: "sk-test", ...endpoint, models: [{ id: own.id }], ...endpointHintsOf(known, endpoint) },
          own.id,
        );
        assert.equal(model?.api, own.api, `${label} ${own.id} 协议`);
        assert.equal(model?.baseUrl, family.find((method) => method.api === own.api)?.baseUrl, `${label} ${own.id} 地址`);
        seen.add(own.api);
      }
      // 前提：三种主协议真的都核对到了（pi 1.5.2 的目录多了 Google 协议的 gemini-4-argon：声明了
      // Google 地址的组也核对它）
      for (const api of ["anthropic-messages", "openai-completions", "openai-responses"]) assert.ok(seen.has(api), `${label} 没核对到 ${api}`);
      assert.ok(unsupported.every((item) => item.endsWith("[google-generative-ai]")), `${label} 意外的未声明协议 ${unsupported.join(",")}`);
      const prefix = stored.replace(/\/(?:openai\/)?v1$/, "");
      for (const method of family) assert.ok(method.baseUrl.startsWith(prefix), `${label} 混进了别组地址 ${method.baseUrl}`);
    });
  }

  test("智谱 Coding Plan 的 glm-5.3：本家目录（zai-coding-cn）是 OpenAI 协议，会话仍走条目配的 Anthropic 端点", async () => {
    // 条目默认已跟 pi 改成 OpenAI Chat；这里模拟选了 Anthropic 的实例（含 10-24 之前建的老实例）
    const sides = await bothSides(
      { ...entry("zhipu-coding"), api: "anthropic-messages", baseUrl: "https://open.bigmodel.cn/api/anthropic" },
      "glm-5.3",
    );
    // 前提：目录条目的协议真的不一样，否则这条测的不是「不被目录改道」
    const catalogEntry = (await freshRuntime()).getModel("zai-coding-cn", "glm-5.3");
    assert.equal(catalogEntry?.api, "openai-completions");
    assert.equal(sides.runtime?.api, "anthropic-messages");
    assert.equal(sides.runtime?.baseUrl, "https://open.bigmodel.cn/api/anthropic");
    // 档位表照带（型号能力跟 id 走）
    assert.deepEqual(ordered(sides.runtime?.levels ?? []), ["low", "high", "max"]);
  });

  test("与 pi 内建同名的条目选了另一种协议（DeepSeek 的 Anthropic 端点）：协议听条目的，不留内建的 openai-completions", async () => {
    const sides = await bothSides(
      { ...entry("deepseek"), api: "anthropic-messages", baseUrl: "https://api.deepseek.com/anthropic" },
      "deepseek-flash",
    );
    // 前提：内建条目真的是另一种协议（pi 1.5.2 的 deepseek 目录把 deepseek-v4-flash 换成了官方新 id deepseek-flash）
    assert.equal((await freshRuntime()).getModel("deepseek", "deepseek-flash")?.api, "openai-completions");
    assert.equal(sides.runtime?.api, "anthropic-messages");
    assert.equal(sides.runtime?.baseUrl, "https://api.deepseek.com/anthropic");
  });

  test("按量的智谱：地址是 paas/v4，不被带进 Coding Plan 的 coding/paas/v4", async () => {
    const sides = await bothSides(entry("zhipu"), "glm-5.3");
    assert.equal(sides.runtime?.baseUrl, "https://open.bigmodel.cn/api/paas/v4");
  });

  test("Claude 订阅的 claude-opus-5：本家目录收录，白名单的档位照样进会话（不再多出 minimal）", async () => {
    const sides = await bothSides(entry("claude"), "claude-opus-5");
    assert.deepEqual(sides.runtime?.levels.includes("minimal"), false);
    assert.deepEqual(ordered(sides.runtime?.levels ?? []), ["off", "low", "medium", "high", "xhigh", "max"]);
  });
});

/** pi 真正要发出去的请求体：onPayload 里截下后抛错，请求不出进程 */
async function outgoingPayload(model: Model<"anthropic-messages">, reasoning: "low" | "high" | "max"): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const events = streamSimple(
    model,
    normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
    {
      apiKey: "sk-test",
      reasoning,
      onPayload: (payload) => {
        captured = payload as Record<string, unknown>;
        throw new Error("stop before network");
      },
    },
  );
  for await (const _event of events) {
    // 抛错后流以 error 事件收尾，排干即可
  }
  assert.ok(captured !== undefined, "pi 没有走到构造请求体那一步");
  return captured;
}

describe("Kimi Code 套餐（Anthropic 协议条目）：思考档以 adaptive + effort 原样送到", () => {
  /**
   * pi 1.3 起 kimi-coding 目录改走 OpenAI Chat（/coding/v1），我们的条目仍是 Anthropic 协议——跨协议
   * 不借 compat，所以 adaptive 全靠白名单声明（k3.1-pro* 从来如此；k3 / k3-256k / kimi-for-coding
   * 在 0.84.3 时从目录借，升 1.5.2 后改由白名单声明）。不声明的话 pi 发 budget_tokens，选的档被无视。
   */
  async function kimiCoding(modelId: string): Promise<PiModelLike> {
    const known = KNOWN_PROVIDERS.find((provider) => provider.id === "kimi-coding");
    assert.ok(known !== undefined && known.api === "anthropic-messages");
    const runtime = await freshRuntime();
    // 前提：目录里这个 id 是 OpenAI 协议的条目（同协议的话 compat 就是从目录借来的，测的不是白名单）
    assert.equal(runtime.getModel("kimi-coding", modelId)?.api, "openai-completions", `${modelId} 目录协议`);
    const model = registerAndResolveModel(
      runtime,
      {
        id: known.id,
        apiKey: "sk-test",
        baseUrl: known.baseUrl,
        api: known.api,
        models: [{ id: modelId }],
        ...catalogPreferenceOf(known),
      },
      modelId,
    );
    assert.ok(model !== undefined, modelId);
    return model;
  }

  test("K3.1 Pro：会话里拿到 1M / 131072，三档 adaptive + effort", async () => {
    const model = await kimiCoding("k3.1-pro");
    assert.equal(model.contextWindow, 1_048_576);
    assert.equal(model.maxTokens, 131_072);
    assert.deepEqual(getSupportedThinkingLevels(model), ["low", "high", "max"]);
    await assertAdaptive(model, "k3.1-pro");
  });

  test("k3 / k3-256k / kimi-for-coding：同样 adaptive + effort（升级前从目录借，现在由白名单声明）", async () => {
    for (const modelId of ["k3", "k3-256k", "kimi-for-coding"]) {
      const model = await kimiCoding(modelId);
      assert.deepEqual(getSupportedThinkingLevels(model), ["low", "high", "max"], modelId);
      await assertAdaptive(model, modelId);
    }
  });

  async function assertAdaptive(model: PiModelLike, label: string): Promise<void> {
    const anthropicModel = { ...model, api: "anthropic-messages" } as Model<"anthropic-messages">;
    for (const level of ["low", "high", "max"] as const) {
      const payload = await outgoingPayload(anthropicModel, level);
      assert.deepEqual(payload["output_config"], { effort: level }, `${label} ${level} 档的 effort`);
      assert.equal((payload["thinking"] as { type?: string } | undefined)?.type, "adaptive", `${label} ${level} 档的 thinking`);
    }
  }
});

describe("智谱 GLM-5.4 在 Coding Plan 的 Anthropic 端点上（目录还没收录，全靠白名单）", () => {
  test("会话里拿到 1M / 131072 与三档、收图；选的档以 adaptive + effort 原样送到——不是被端点无视的 budget_tokens", async () => {
    const known = KNOWN_PROVIDERS.find((provider) => provider.id === "zhipu-coding");
    assert.ok(known !== undefined);
    const runtime = await freshRuntime();
    // 前提：目录真的没收录（收录了的话这条测的就是目录，不是白名单）
    assert.equal(runtime.getModel("zai-coding-cn", "glm-5.4"), undefined);
    const model = registerAndResolveModel(
      runtime,
      {
        id: known.id,
        apiKey: "sk-test",
        // 选了 Anthropic 协议的实例（10-24 之前建的老条目都是这个端点）
        baseUrl: "https://open.bigmodel.cn/api/anthropic",
        api: "anthropic-messages",
        models: [{ id: "glm-5.4" }],
        ...catalogPreferenceOf(known, "anthropic-messages"),
      },
      "glm-5.4",
    );
    assert.ok(model !== undefined);
    assert.equal(model.api, "anthropic-messages");
    assert.equal(model.contextWindow, 1_000_000);
    assert.equal(model.maxTokens, 131_072);
    assert.deepEqual(getSupportedThinkingLevels(model), ["low", "high", "max"]);
    assert.deepEqual(model.input, ["text", "image"]);
    const anthropicModel = model as Model<"anthropic-messages">;
    for (const level of ["low", "high", "max"] as const) {
      const payload = await outgoingPayload(anthropicModel, level);
      assert.deepEqual(payload["output_config"], { effort: level }, `${level} 档的 effort`);
      assert.equal((payload["thinking"] as { type?: string } | undefined)?.type, "adaptive", `${level} 档的 thinking`);
      // pi 原样发 max_tokens：白名单不写时这里是 8192 兜底
      assert.equal(payload["max_tokens"], 131_072);
    }
    // 条目的默认协议是 OpenAI Chat：那一侧不吃 adaptive 声明（档位走 reasoning_effort，上面那段逐服务商的
    // 一致性已经核对过两边的档位表），这里只确认声明不会把协议改掉
    const openaiSide = registerAndResolveModel(
      await freshRuntime(),
      {
        id: known.id,
        apiKey: "sk-test",
        baseUrl: known.baseUrl,
        api: known.api,
        models: [{ id: "glm-5.4" }],
        ...catalogPreferenceOf(known),
      },
      "glm-5.4",
    );
    assert.equal(openaiSide?.api, "openai-completions");
    // compat 的类型按协议分开，用 in 判
    assert.equal(openaiSide?.compat !== undefined && "forceAdaptiveThinking" in openaiSide.compat, false);
  });
});

/**
 * 会话里真正发请求的协议与地址，必须就是条目自己声明的那一套。
 *
 * 起因（2026-10-24 服务商对齐）：目录模型带着自己的 api / baseUrl 进注册（保留合并），我们的
 * id 又常与 pi 内建 id 同名——条目挂了一个协议或地址不同的 catalogId、或 id 撞上协议不同的
 * 内建条目时，请求被悄悄改道到目录那边（qwen-token-plan 填 Anthropic 端点时，会话实际拿
 * openai-completions 去打 /apps/anthropic）。每条取两个型号：本家目录里同协议的第一个
 * （走「只注册 auth 面」那条路），与一个白名单型号（走补注册那条路）。
 */
describe("接入方式一致性 —— 会话里的协议与地址就是条目自己的", () => {
  test("每个预填了地址的条目 × 它的每一种接入方式：本家目录型号、同名内建条目的型号与白名单型号都按选中的 api / baseUrl 注册", async () => {
    const piRuntime = await freshRuntime();
    const piModels = (id: string | undefined) =>
      piRuntime.getProviders().find((provider) => provider.id === id)?.getModels() ?? [];
    const checked: string[] = [];
    const checkedUrls = new Set<string>();
    for (const entry of KNOWN_PROVIDERS) {
      if (entry.baseUrl === "") continue;
      // 用户在详情页选了另一种协议：实例落盘的就是那一种的 api + baseUrl（只有默认那一种也照样核对）
      // 别名组（OpenCode Go 的旧写法 zen/go、文档子路径）也照样核对：已存旧地址的实例不能坏
      for (const method of [knownAccessMethods(entry), ...(entry.accessAliases ?? [])].flat()) {
      const known = { ...entry, api: method.api, baseUrl: method.baseUrl };
      // 本家目录（catalogId）的全部型号 + 与我们的 id **同名**的 pi 内建条目的型号（qwen-token-plan 的坑）
      // + 一个白名单型号（走补注册那条路）
      const ids = new Set([...piModels(known.catalogId), ...piModels(known.id)].map((model) => model.id));
      ids.add("glm-5.3");
      for (const modelId of ids) {
        const model = registerAndResolveModel(
          await freshRuntime(),
          {
            id: known.id,
            apiKey: "sk-test",
            baseUrl: known.baseUrl,
            api: known.api,
            models: [{ id: modelId }],
            ...endpointHintsOf(entry, known),
          },
          modelId,
        );
        assert.ok(model !== undefined, `${known.id}/${modelId}：会话里解析不出这个型号`);
        if (model.api === known.api) {
          assert.equal(model.baseUrl, known.baseUrl, `${known.id}/${modelId} 的地址被改道了`);
        } else {
          // 多协议网关（OpenCode Go 的 gpt-5.6-luna 走 Responses、minimax-m3 走 Messages）：协议取本家
          // 目录给这个型号的，地址取实例所在那一组里该协议的——不能协议取目录的、地址却是条目的
          // （/v1/v1/messages 的坑），也不能跳到别的组（存 zen/go 的给了 inference/go）
          assert.equal(entry.protocolPerModel, true, `${known.id}/${modelId} 的协议被改道了（${model.api}）`);
          const own = piModels(known.catalogId).find((item) => item.id === modelId);
          assert.equal(model.api, own?.api, `${known.id}/${modelId} 协议不是目录给它的`);
          const family = accessFamilyOf(entry, known);
          const address = family?.find((item) => item.api === model.api)?.baseUrl ?? known.baseUrl;
          assert.equal(model.baseUrl, address, `${known.id}@${known.baseUrl}/${modelId} 的地址（${model.api}）`);
        }
        checked.push(`${known.id}@${known.api}/${modelId}`);
        checkedUrls.add(known.baseUrl);
      }
      }
    }
    // 前提断言：真的核对过条目（不会因为全被跳过而永远为真），且智谱两条与 minimax-m3 在里面
    assert.ok(checked.length >= 50, `只核对了 ${checked.length} 条`);
    for (const must of [
      "zhipu@openai-completions/glm-5.3",
      "zhipu-coding@anthropic-messages/glm-5.3",
      "zhipu-coding@openai-responses/glm-5.3",
      "kimi-coding@openai-completions/kimi-for-coding",
      "opencode-go@openai-completions/minimax-m3",
      "opencode-go@anthropic-messages/kimi-k3",
    ]) {
      assert.ok(checked.includes(must), `${must} 没被核对`);
    }
    for (const url of ["https://opencode.ai/zen/go/v1", "https://opencode.ai/inference/go/openai/v1"]) {
      assert.ok(checkedUrls.has(url), `${url} 那一组没被核对`);
    }
  });
});
