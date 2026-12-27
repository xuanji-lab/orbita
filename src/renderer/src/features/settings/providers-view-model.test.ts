import { readFileSync } from "node:fs";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { ModelDefaults } from "../../../../shared/model-defaults.ts";
import type { ProviderDto } from "../../../../shared/provider.ts";
import {
  cardAddress,
  compactTokens,
  connectionDirty,
  closedProvidersSummary,
  customThinkingSeed,
  enabledProviders,
  isPairOnClosedProvider,
  declaredThinkingLevels,
  hasCredentials,
  mergeModelCost,
  modelAcceptsImage,
  modelIdIssue,
  modelContextText,
  kindOf,
  nextCopyId,
  nextFreeId,
  oauthInfoText,
  oauthLoginErrorText,
  MODEL_SCOPE_ALL,
  openingModelScope,
  parseRateInput,
  parseTokenInput,
  providerCards,
  railVendorCell,
  reorderIds,
  toggleThinkingLevel,
  urlSuffix,
} from "./providers-view-model.ts";
import { KNOWN_MODELS } from "../../../../shared/known-models.ts";
import { KNOWN_PROVIDERS } from "../../../../shared/known-providers.ts";
import { en } from "../../messages-en.ts";

describe("OAuth 登录错误：原因码在 renderer 本地化", () => {
  test("Google client 未配置显示明确说明，其余错误仍走 IPC 原文", () => {
    assert.equal(
      oauthLoginErrorText(new Error("GOOGLE_AI_ULTRA_CLIENT_NOT_CONFIGURED"), en),
      en.providers.googleAiUltraClientMissing,
    );
    assert.equal(oauthLoginErrorText(new Error("HTTP 403"), en), "HTTP 403");
  });

  test("Google 服务条款提示在 renderer 本地化，其它 info 保持原文", () => {
    const message =
      "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.";
    assert.equal(oauthInfoText(message, en), en.providers.oauthGoogleTerms);
    assert.equal(oauthInfoText("Another provider notice", en), "Another provider notice");
  });
});

describe("parseTokenInput", () => {
  test("裸数字 / k / M 后缀都认；空串 = 继承", () => {
    assert.equal(parseTokenInput("128000"), 128_000);
    assert.equal(parseTokenInput(" 128k "), 128_000);
    assert.equal(parseTokenInput("1M"), 1_000_000);
    assert.equal(parseTokenInput("0.5m"), 500_000);
    assert.equal(parseTokenInput(""), undefined);
    assert.equal(parseTokenInput("   "), undefined);
  });

  test("负号 / 杂字符 / NaN 都拒成 invalid，不静默当 0", () => {
    for (const bad of ["-128k", "abc", "12x", "1 000", "."]) {
      assert.equal(parseTokenInput(bad), "invalid", `应拒绝 ${bad}`);
    }
  });
});

describe("parseRateInput", () => {
  test("非负数放行；空 = 继承；负数 / 杂字符 = invalid", () => {
    assert.equal(parseRateInput("0.28"), 0.28);
    assert.equal(parseRateInput("0"), 0);
    assert.equal(parseRateInput(""), undefined);
    assert.equal(parseRateInput("-1"), "invalid");
    assert.equal(parseRateInput("$0.28"), "invalid");
  });
});

describe("mergeModelCost", () => {
  const meta = {
    id: "m",
    contextWindow: 204_800,
    maxTokens: 8192,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0.2 },
  };

  test("两档都留空 = 纯继承，整份删掉", () => {
    assert.equal(mergeModelCost(undefined, meta, { input: undefined, output: undefined }), undefined);
  });

  test("只填 input：output 与 cache 两档按 现值 → 目录 → 0 兜住", () => {
    assert.deepEqual(mergeModelCost(undefined, meta, { input: 1.2, output: undefined }), {
      input: 1.2,
      output: 1.5,
      cacheRead: 0.1,
      cacheWrite: 0.2,
    });
  });

  test("已有现值优先于目录；都没有的档落 0（四档齐全才合法）", () => {
    assert.deepEqual(mergeModelCost({ input: 9, output: 8, cacheRead: 7, cacheWrite: 6 }, meta, {
      output: 3,
      input: undefined,
    }), { input: 9, output: 3, cacheRead: 7, cacheWrite: 6 });
    assert.deepEqual(mergeModelCost(undefined, undefined, { input: 0.5, output: undefined }), {
      input: 0.5,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });
});

describe("nextCopyId", () => {
  test("无冲突接 -copy；冲突递增 -copy2 / -copy3", () => {
    assert.equal(nextCopyId(["a", "b"], "deepseek"), "deepseek-copy");
    assert.equal(nextCopyId(["deepseek-copy"], "deepseek"), "deepseek-copy2");
    assert.equal(nextCopyId(["deepseek-copy", "deepseek-copy2"], "deepseek"), "deepseek-copy3");
  });
});

describe("nextFreeId —— 同一目录条目加第二次不撞 id", () => {
  test("没占用用条目 id 本身；占用了依次 -2 / -3", () => {
    assert.equal(nextFreeId(["deepseek"], "anthropic-compatible"), "anthropic-compatible");
    assert.equal(nextFreeId(["anthropic-compatible"], "anthropic-compatible"), "anthropic-compatible-2");
    assert.equal(
      nextFreeId(["anthropic-compatible", "anthropic-compatible-2"], "anthropic-compatible"),
      "anthropic-compatible-3",
    );
  });

  test("带序号的 id 仍按协议认回兼容条目", () => {
    const dto: ProviderDto = {
      id: "anthropic-compatible-2",
      displayName: "Anthropic Compatible",
      endpoint: { baseUrl: "https://gateway.example.com", api: "anthropic-messages" },
      models: { declared: [] },
      auth: { scheme: "none" },
    };
    assert.equal(kindOf(dto), "anthropic-compatible");
  });
});

describe("providerCards —— 模型服务的卡片墙", () => {
  const dto = (id: string, extra: Partial<ProviderDto> = {}): ProviderDto => ({
    id,
    displayName: id,
    endpoint: { baseUrl: "https://example.com", api: "openai-completions" },
    models: { declared: [] },
    auth: { scheme: "none" },
    ...extra,
  });
  const text = (known: { label: string; note: string }) => `${known.label} ${known.note}`;
  const cardOf = (groups: ReturnType<typeof providerCards>, id: string) =>
    groups.flatMap((entry) => entry.cards).find((card) => card.known.id === id);

  test("同一家的多个实例都归到它的卡上（含没有 kind 的老数据 deepseek-2）", () => {
    const groups = providerCards([dto("deepseek"), dto("deepseek-2"), dto("work", { kind: "deepseek" })], {
      query: "",
      onlyAdded: false,
      textOf: text,
    });
    assert.deepEqual(cardOf(groups, "deepseek")?.instances.map((p) => p.id), ["deepseek", "deepseek-2", "work"]);
    assert.equal(cardOf(groups, "openai-compatible")?.instances.length, 0);
  });

  test("分区顺序固定 API → 套餐 → 浏览器登录 → 自定义；仅显示已添加时空区整个不返回", () => {
    assert.deepEqual(
      providerCards([], { query: "", onlyAdded: false, textOf: text }).map((entry) => entry.group),
      ["api", "plan", "oauth", "custom"],
    );
    const onlyAdded = providerCards([dto("proma")], { query: "", onlyAdded: true, textOf: text });
    assert.deepEqual(onlyAdded.map((entry) => entry.group), ["custom"]);
    assert.deepEqual(onlyAdded[0]?.cards.map((card) => card.known.id), ["openai-compatible"]);
  });

  test("搜索命中卡片文字、预填地址、以及用户给实例起的名字", () => {
    const ids = (query: string) =>
      providerCards([dto("openai-compatible", { displayName: "Proma" })], { query, onlyAdded: false, textOf: text })
        .flatMap((entry) => entry.cards)
        .map((card) => card.known.id);
    assert.deepEqual(ids("PROMA"), ["openai-compatible"]);
    assert.deepEqual(ids("api.kimi.com"), ["kimi-coding"]);
    assert.deepEqual(ids("没有这一家"), []);
  });
});

describe("modelContextText —— 生效值 = 用户覆盖 > 推断出的基线", () => {
  /** 推断基线的替身：真实排序由 shared/model-defaults 自己的测试盯 */
  const defaults = (contextWindow: number, source: ModelDefaults["source"]): ModelDefaults => ({
    contextWindow,
    maxTokens: 8192,
    input: ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    source,
  });

  test("用户填了就用用户的，没填用基线", () => {
    assert.equal(
      modelContextText({ id: "m", contextWindow: 1_000_000 }, defaults(204_800, "catalog")).text,
      "1M",
    );
    assert.equal(modelContextText(undefined, defaults(204_800, "catalog")).text, "205k");
    assert.equal(modelContextText(undefined, defaults(256_000, "known")).text, "256k");
  });

  test("fallback 只在真的没人说话时为真——用户填过就不该再报兜底", () => {
    assert.deepEqual(modelContextText(undefined, defaults(128_000, "fallback")), {
      text: "128k",
      fallback: true,
    });
    assert.equal(
      modelContextText({ id: "m", contextWindow: 300_000 }, defaults(128_000, "fallback")).fallback,
      false,
    );
    assert.equal(modelContextText(undefined, defaults(1_000_000, "catalog-family")).fallback, false);
  });
});

describe("modelAcceptsImage —— 图片徽标与弹窗 Inherit 共用一个答案", () => {
  const withInput = (input: ("text" | "image")[]): ModelDefaults => ({
    contextWindow: 128_000,
    maxTokens: 8192,
    input,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    source: "catalog",
  });

  test("用户开关优先；没填时看推断出的模态", () => {
    assert.equal(modelAcceptsImage({ id: "m" }, withInput(["text", "image"])), true);
    assert.equal(modelAcceptsImage({ id: "m" }, withInput(["text"])), false);
    // 用户明确关掉：目录说能看图也不显示（他的网关可能真不支持）
    assert.equal(modelAcceptsImage({ id: "m", vision: false }, withInput(["text", "image"])), false);
    assert.equal(modelAcceptsImage({ id: "m", vision: true }, withInput(["text"])), true);
  });
});

describe("hasCredentials —— nav 状态点与模型菜单共用同一个判定", () => {
  test("api_key 且已存密钥 = true；已存字段为 false 时不能显示已配置", () => {
    assert.equal(hasCredentials({ scheme: "api_key", hasSecret: true, masked: "sk-***" }), true);
    assert.equal(hasCredentials({ scheme: "api_key", hasSecret: false, masked: null }), false);
  });
  test("oauth 档看 loggedIn：有凭据才算配好，令牌失效时不假装能用", () => {
    assert.equal(hasCredentials({ scheme: "oauth", loggedIn: true, account: "a@b.c" }), true);
    assert.equal(hasCredentials({ scheme: "oauth", loggedIn: false, account: null }), false);
  });
  test("env 档声明了变量名才算配好；变量名为空时主进程无从取密钥，不能放进菜单", () => {
    assert.equal(hasCredentials({ scheme: "env", envKeys: ["OPENAI_API_KEY"] }), true);
    assert.equal(hasCredentials({ scheme: "env", envKeys: [] }), false);
  });
  test("none 恒为 false", () => {
    assert.equal(hasCredentials({ scheme: "none" }), false);
  });
});

describe("reorderIds —— 拖拽排序：落到目标行的位置，其余行顺移补位", () => {
  test("a 拖到 c 上：a 占 c 的位置，中间行顺移", () => {
    assert.deepEqual(reorderIds(["a", "b", "c", "d"], "a", "c"), ["b", "c", "a", "d"]);
  });
  test("d 拖到 b 上：d 占 b 的位置，b 挤后一位", () => {
    assert.deepEqual(reorderIds(["a", "b", "c", "d"], "d", "b"), ["a", "d", "b", "c"]);
  });
  test("相邻拖动一次到位", () => {
    assert.deepEqual(reorderIds(["a", "b", "c"], "a", "b"), ["b", "a", "c"]);
    assert.deepEqual(reorderIds(["a", "b", "c"], "b", "a"), ["b", "a", "c"]);
  });
  test("from = to 或 id 不在表里：原样返回，不动", () => {
    assert.deepEqual(reorderIds(["a", "b"], "a", "a"), ["a", "b"]);
    assert.deepEqual(reorderIds(["a", "b"], "x", "a"), ["a", "b"]);
    assert.deepEqual(reorderIds(["a", "b"], "a", "x"), ["a", "b"]);
  });
});

describe("modelIdIssue —— 手填模型 id 的形状", () => {
  test("内置目录的每个模型 id 都必须过——校验不能拒绝自家目录的格式", () => {
    for (const id of Object.keys(KNOWN_MODELS)) {
      assert.equal(modelIdIssue(id, en), null, `${id} 被拦`);
    }
  });

  test("带点号的真实 id 过：glm-5.3、gpt-4.1、claude-3.5-sonnet", () => {
    assert.equal(modelIdIssue("glm-5.3", en), null);
    assert.equal(modelIdIssue("gpt-4.1", en), null);
    assert.equal(modelIdIssue("claude-3.5-sonnet", en), null);
  });

  test("不过：空、大写、以点/短横开头、超长、非法字符", () => {
    assert.notEqual(modelIdIssue("", en), null);
    assert.notEqual(modelIdIssue("GLM-5", en), null);
    assert.notEqual(modelIdIssue(".hidden", en), null);
    assert.notEqual(modelIdIssue("-x", en), null);
    assert.notEqual(modelIdIssue("a".repeat(65), en), null);
    assert.notEqual(modelIdIssue("a b", en), null);
    assert.notEqual(modelIdIssue("a_b", en), null);
  });
});

describe("compactTokens", () => {
  test("整数档抹掉 .0：128000 → 128k，1000000 → 1M，且能原样填回输入框", () => {
    assert.equal(compactTokens(128_000), "128k");
    assert.equal(compactTokens(1_000_000), "1M");
    assert.equal(parseTokenInput(compactTokens(200_000)), 200_000);
  });
});

describe("urlSuffix", () => {
  test("anthropic 协议接 /v1/messages，其余接 /chat/completions", () => {
    assert.equal(urlSuffix("anthropic-messages"), "/v1/messages");
    assert.equal(urlSuffix("openai-completions"), "/chat/completions");
  });
  test("Responses 协议接 /responses，Gemini 原生接 /models（型号随会话变，不写进来）", () => {
    assert.equal(urlSuffix("openai-responses"), "/responses");
    assert.equal(urlSuffix("google-generative-ai"), "/models");
    assert.equal(urlSuffix("google-interactions"), "/interactions:createPerUserQuota");
    assert.equal(urlSuffix("openai-codex-responses"), "/codex/responses");
  });
});

describe("cardAddress —— 卡片底行的预填地址", () => {
  test("去掉协议头与尾斜杠，路径保留：同一主机上的几条接入要分得出来", () => {
    assert.equal(cardAddress("https://ark.cn-beijing.volces.com/api/v3"), "ark.cn-beijing.volces.com/api/v3");
    assert.equal(cardAddress("https://ark.cn-beijing.volces.com/api/plan/"), "ark.cn-beijing.volces.com/api/plan");
    assert.equal(cardAddress("https://api.deepseek.com"), "api.deepseek.com");
  });
  test("不是合法 URL 的原样返回，不抛", () => {
    assert.equal(cardAddress("not a url"), "not a url");
  });
});

describe("connectionDirty", () => {
  const saved = { displayName: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4" };
  const draft = { ...saved, apiKey: "" };

  test("换了接入协议算改动——Kimi 的 Chat 与 Responses 同在 /v1，地址不变也要出 Save 条", () => {
    const kimi = { displayName: "Kimi", baseUrl: "https://api.moonshot.cn/v1", api: "openai-completions" };
    assert.equal(connectionDirty({ ...kimi, apiKey: "" }, kimi, null), false);
    assert.equal(connectionDirty({ ...kimi, api: "openai-responses", apiKey: "" }, kimi, null), true);
  });

  test("原样未动、key 留空：没有改动", () => {
    assert.equal(connectionDirty(draft, saved, null), false);
  });

  test("名称或 URL 改了：有改动", () => {
    assert.equal(connectionDirty({ ...draft, displayName: "GLM" }, saved, null), true);
    assert.equal(connectionDirty({ ...draft, baseUrl: `${saved.baseUrl}/` }, saved, null), true);
  });

  test("粘了新 key：有改动", () => {
    assert.equal(connectionDirty({ ...draft, apiKey: "sk-new" }, saved, null), true);
  });

  test("Show 拉出的已存 key 原样不动不算改动，改一个字才算", () => {
    assert.equal(connectionDirty({ ...draft, apiKey: "sk-old" }, saved, "sk-old"), false);
    assert.equal(connectionDirty({ ...draft, apiKey: "sk-old2" }, saved, "sk-old"), true);
  });
});

describe("railVendorCell —— 模型卡片左栏的厂商格：一律图标", () => {
  const dto = (id: string, displayName: string, extra: Partial<ProviderDto> = {}): ProviderDto => ({
    id,
    displayName,
    endpoint: { baseUrl: "https://example.com", api: "openai-completions" },
    models: { declared: [] },
    auth: { scheme: "none" },
    ...extra,
  });

  test("目录认得的厂商 → 自己的 kindId（与实例名无关）", () => {
    assert.deepEqual(railVendorCell(dto("deepseek", "DeepSeek")), { kindId: "deepseek", label: "DeepSeek" });
    assert.deepEqual(
      railVendorCell(
        dto("zhipu-coding", "智谱 Coding Plan", {
          endpoint: { baseUrl: "https://example.com", api: "anthropic-messages" },
        }),
      ),
      { kindId: "zhipu-coding", label: "智谱 Coding Plan" },
    );
  });

  test("自建兼容网关 → 协议的标（用户 2026-10-19：叫 proma 也要 openai 的 logo）", () => {
    assert.deepEqual(railVendorCell(dto("my-gateway", "proma", { kind: "openai-compatible" })), {
      kindId: "openai-compatible",
      label: "proma",
    });
    assert.deepEqual(
      railVendorCell(
        dto("gw", "Anthropic 兼容", {
          kind: "anthropic-compatible",
          endpoint: { baseUrl: "https://example.com", api: "anthropic-messages" },
        }),
      ),
      { kindId: "anthropic-compatible", label: "Anthropic 兼容" },
    );
  });

  test("没有 kind、id 也认不出：按协议落兼容入口，仍是协议的标", () => {
    assert.deepEqual(
      railVendorCell(
        dto("my-gateway", "公司网关", { endpoint: { baseUrl: "https://example.com", api: "anthropic-messages" } }),
      ),
      { kindId: "anthropic-compatible", label: "公司网关" },
    );
  });

  test("Claude 官方 OAuth → kindId claude（VendorLogo 给它橙色 Claude 标，与 Anthropic 兼容区分）", () => {
    assert.deepEqual(
      railVendorCell(
        dto("claude", "Claude", { endpoint: { baseUrl: "https://api.anthropic.com", api: "anthropic-messages" } }),
      ),
      { kindId: "claude", label: "Claude" },
    );
  });

  test("同一家两个实例：同 kindId、label 各自的实例名（悬停 / 读屏靠它区分）", () => {
    assert.deepEqual(railVendorCell(dto("deepseek-2", "DeepSeek 2")), { kindId: "deepseek", label: "DeepSeek 2" });
  });
});

describe("VendorLogo 的标映射：Claude OAuth 与 Anthropic 兼容不共用一枚", () => {
  const src = readFileSync(new URL("./VendorLogo.tsx", import.meta.url), "utf8");
  test("每个目录条目都配了标（没配的会退成名字首字，新加条目时容易漏）", () => {
    const block = /const LOGOS[^{]*\{([\s\S]*?)\n\};/.exec(src)?.[1] ?? "";
    const keys = new Set([...block.matchAll(/^\s*"?([a-z0-9-]+)"?\s*[:,]/gm)].map((m) => m[1]));
    assert.ok(keys.size >= 10, "没解析出 LOGOS 的键");
    for (const provider of KNOWN_PROVIDERS) {
      assert.ok(keys.has(provider.id), `${provider.id} 没有 logo`);
    }
  });
  test("家族图标的键不被服务商那一行盖掉（LOGOS 先展开 FAMILY_LOGOS，同名键后写的赢）", () => {
    // 2026-10-24：家族键 doubao 撞上火山方舟服务商的 id doubao，seed-* 型号显示成火山引擎的标
    const family = /const FAMILY_LOGOS[^{]*\{([\s\S]*?)\n\};/.exec(src)?.[1] ?? "";
    const familyKeys = [...family.matchAll(/^\s*"?([a-z0-9-]+)"?\s*[:,]/gm)].map((m) => m[1]);
    assert.ok(familyKeys.length >= 10, "没解析出 FAMILY_LOGOS 的键");
    const block = /const LOGOS[^{]*\{([\s\S]*?)\n\};/.exec(src)?.[1] ?? "";
    for (const [, key, value] of block.matchAll(/^\s*"?([a-z0-9-]+)"?\s*:\s*([A-Za-z0-9_]+),/gm)) {
      if (!familyKeys.includes(key ?? "")) continue;
      const own = new RegExp(`^\\s*"?${key}"?\\s*(?::\\s*([A-Za-z0-9_]+))?,`, "m").exec(family);
      assert.equal(value, own?.[1] ?? key, `LOGOS 里的 ${key} 盖掉了同名家族图标`);
    }
  });
  test("claude 映射到 claude.svg（橙色），anthropic-compatible 仍是 anthropic.svg", () => {
    assert.match(src, /import claude from "[^"]*vendor-logos\/claude\.svg\?raw"/);
    assert.match(src, /^\s*claude,\s*$/m);
    assert.match(src, /"anthropic-compatible": anthropic,/);
    assert.match(src, /"openai-compatible": openai,/);
  });
  test("claude.svg 是彩色标（自带 Claude 品牌橙），不是 currentColor 单色", () => {
    const svg = readFileSync(new URL("../../../../../design-system/assets/vendor-logos/claude.svg", import.meta.url), "utf8");
    // 断言「自带实色」而不写出色值（design-tokens 守卫禁 src 里出现裸 hex）
    assert.match(svg, /fill="#[0-9a-f]{6}"/i);
    assert.doesNotMatch(svg, /currentColor/);
  });
});

describe("openingModelScope —— 模型卡片每次打开时左栏落在哪一格", () => {
  const dto = (id: string, models: string[]): ProviderDto => ({
    id,
    displayName: id,
    endpoint: { baseUrl: "https://example.com", api: "openai-completions" },
    models: { declared: models.map((m) => ({ id: m })) },
    auth: { scheme: "none" },
  });
  // 同一个型号挂在两家：芯片只写型号名，卡片得替用户说清是哪一家
  const providers = [dto("kimi-code", ["kimi-k3"]), dto("opencode-go", ["kimi-k3", "glm-5"])];

  test("当前型号所属的那家 → 落在那家（同型号挂两家时按 providerId 认，不按型号认）", () => {
    assert.deepEqual(openingModelScope(providers, { providerId: "opencode-go" }), {
      kind: "provider",
      id: "opencode-go",
    });
    assert.deepEqual(openingModelScope(providers, { providerId: "kimi-code" }), { kind: "provider", id: "kimi-code" });
  });

  test("还没选型号（新任务） → 全部", () => {
    assert.equal(openingModelScope(providers, null), MODEL_SCOPE_ALL);
  });

  test("那家已被删 / 没 key（不在可用清单里） → 全部", () => {
    assert.equal(openingModelScope(providers, { providerId: "deepseek" }), MODEL_SCOPE_ALL);
    assert.equal(openingModelScope([], { providerId: "kimi-code" }), MODEL_SCOPE_ALL);
  });
});

describe("型号思考档覆盖（弹窗的勾选逻辑与按服务商取声明）", () => {
  test("切到自定义：预勾继承来的那几档；继承也未知就全勾", () => {
    assert.deepEqual(customThinkingSeed(["off", "low", "high"]), ["off", "low", "high"]);
    assert.deepEqual(customThinkingSeed(null), ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  test("勾 / 去勾按词汇表顺序；最后一档去不掉", () => {
    assert.deepEqual(toggleThinkingLevel(["high"], "off"), ["off", "high"]);
    assert.deepEqual(toggleThinkingLevel(["max", "low"], "medium"), ["low", "medium", "max"]);
    assert.deepEqual(toggleThinkingLevel(["off", "high"], "off"), ["high"]);
    assert.deepEqual(toggleThinkingLevel(["high"], "high"), ["high"]);
  });

  test("declaredThinkingLevels：按（服务商，型号）取声明；没写 / 找不到 = 继承", () => {
    const provider = {
      id: "tokenrhythm",
      models: { declared: [{ id: "kimi-k3", thinkingLevels: ["high"] }, { id: "glm-5.3" }] },
    } as unknown as ProviderDto;
    assert.deepEqual(declaredThinkingLevels([provider], "tokenrhythm", "kimi-k3"), ["high"]);
    assert.equal(declaredThinkingLevels([provider], "tokenrhythm", "glm-5.3"), undefined);
    assert.equal(declaredThinkingLevels([provider], "other", "kimi-k3"), undefined);
  });
});

describe("服务商开关的菜单口径", () => {
  const dto = (id: string, models: string[], extra: Partial<ProviderDto> = {}): ProviderDto => ({
    id,
    displayName: id,
    endpoint: { baseUrl: "https://x", api: "openai-completions" },
    auth: { scheme: "api_key", hasSecret: true, masked: "k" },
    models: { declared: models.map((m) => ({ id: m })) },
    ...extra,
  });
  const list = [dto("zai", ["glm-5.3", "glm-5.3-flash"]), dto("pro", ["gpt-6", "claude-opus-5-5", "glm-5.3", "x"], { disabled: true }), dto("kimi", ["k3"])];

  test("enabledProviders：只留开着的，顺序不变；旧数据（无字段）算开着", () => {
    assert.deepEqual(enabledProviders(list).map((p) => p.id), ["zai", "kimi"]);
    assert.deepEqual(enabledProviders([dto("a", ["m"]), dto("b", ["m"], { disabled: false })]).map((p) => p.id), ["a", "b"]);
  });

  test("closedProvidersSummary：菜单底部灰字的家数与模型数；没关就是 null", () => {
    assert.deepEqual(closedProvidersSummary(list), { providers: 1, models: 4 });
    assert.equal(closedProvidersSummary([dto("zai", ["m"])]), null);
  });

  test("isPairOnClosedProvider：设置里的模型选择指向关着的服务商才提示；删了的 / 没选的不算", () => {
    assert.equal(isPairOnClosedProvider(list, { providerId: "pro" }), true);
    assert.equal(isPairOnClosedProvider(list, { providerId: "zai" }), false);
    assert.equal(isPairOnClosedProvider(list, { providerId: "gone" }), false);
    assert.equal(isPairOnClosedProvider(list, undefined), false);
  });
});
