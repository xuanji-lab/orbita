/**
 * provider 注册的纯装配层 —— 从 runtime 抽出来只为可测（runtime 本体被 parentPort
 * 守卫钉死在 utility 进程里，node --test 加载即退出）。
 *
 * 背景语义（pi provider-composer 的 applyExtension）：注册时的 models 数组是
 * **整体替换**——带上它就会把内建目录里的官方参数（上下文窗口 / 单价）盖掉。
 * 所以注册分两步：先只给 auth（目录元数据存活），目录里解析不到选中 id、**或任一
 * 声明模型带了用户覆盖字段**时才补注册 models。补注册做**保留合并 + 用户字段覆盖**：
 * 已认识的目录条目原样带回，用户声明的字段逐个盖上（用户 > 目录 > 兜底）。
 *
 * 型号白名单（known-models.ts）也在这一层落地：用户 > 白名单 > 目录 > 兜底，逐字段。
 * 设置页与底栏菜单走 model-defaults 的同一个判定（knownParamsFor），三处对同一个
 * 型号说同一句话——以前白名单的思考档只进菜单、不进会话，菜单里选 max 实际被 pi
 * 夹成 high（2026-10-24 实测：kimi-for-coding、OpenCode Go 的 deepseek-v4.1-flash）。
 */
import { getSupportedThinkingLevels, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import type { ModelCatalog, ModelDefinition, ProviderRegistration } from "./model-catalog.ts";
import type { BuiltinModel, BuiltinProvider } from "../shared/agent-ipc.ts";
import type { ModelParams } from "../shared/known-models.ts";
import {
  knownParamsFor,
  lookupCatalogSource,
  resolveModelDefaults,
  type CatalogPreference,
} from "../shared/model-defaults.ts";
import type { ModelDecl } from "../shared/provider.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "../shared/thinking.ts";

/** 目录里的对话模型（pi-ai 的 Model） */
export type PiModel = Model<Api>;

/**
 * compat 里属于「模型怎么思考」而不是「网关怎么认字」的两项。
 * 其余 compat 是端点怪癖（supportsStore / supportsDeveloperRole …），不跨条目借。
 */
type ThinkingReplayCompat = {
  requiresReasoningContentOnAssistantMessages?: boolean;
  thinkingFormat?: string;
};

/**
 * 型号家族键：取 id 最后一段的字母前缀。`deepseek-v4.1-flash` 与
 * `deepseek-ai/DeepSeek-V4-Flash` 都归到 `deepseek`。
 *
 * 聚合网关给同一型号换写法（deepseek-v4.1-flash 之于 opencode-go 目录里的
 * deepseek-v4-flash）时，精确 id 查不到目录条目——这就是家族键存在的理由。
 */
function modelFamily(id: string): string {
  const last = id.split(/[\\/]/).filter(Boolean).pop() ?? id;
  return /^[a-z]+/.exec(last.toLowerCase())?.[0] ?? last.toLowerCase();
}

/**
 * 从**同一家目录**里同家族的条目借思考回传协议。
 *
 * 背景（2026-10-21 实测）：openai-completions 上声明 `deepseek-v4.1-flash`，
 * 目录只收录了 `deepseek-v4-flash` / `deepseek-v4-pro`，精确命中落空 → compat 整份缺省
 * → pi 按标准 OpenAI 发：不回传 `reasoning_content`、思考参数用 `reasoning_effort`。
 * 只要历史里有一条 assistant 没带 reasoning_content（上游偶尔不回思考），DeepSeek 的
 * thinking 上游就 400「The reasoning_content in the thinking mode must be passed back」。
 *
 * 两项协议跟**网关**走（opencode-go 是 deepseek 形状、openrouter 是 openrouter 形状），
 * 所以只从同一家的条目借，不按 id 跨家猜。
 */
function borrowedThinkingReplay(
  models: readonly PiModel[],
  modelId: string,
  api: string | undefined,
): ThinkingReplayCompat | undefined {
  if (api !== "openai-completions") return undefined;
  const family = modelFamily(modelId);
  for (const model of models) {
    if (model.api !== "openai-completions" || model.compat === undefined) continue;
    if (modelFamily(model.id) !== family) continue;
    const compat = model.compat as ThinkingReplayCompat;
    if (
      compat.requiresReasoningContentOnAssistantMessages === undefined &&
      compat.thinkingFormat === undefined
    ) {
      continue;
    }
    return {
      ...(compat.requiresReasoningContentOnAssistantMessages === undefined
        ? {}
        : { requiresReasoningContentOnAssistantMessages: compat.requiresReasoningContentOnAssistantMessages }),
      ...(compat.thinkingFormat === undefined ? {} : { thinkingFormat: compat.thinkingFormat }),
    };
  }
  return undefined;
}
/** 目录里的服务商（pi-ai 的 Provider） */
export type PiProvider = Provider;
/** registerProvider 第二参的完整形状（model-catalog） */
export type PiProviderRegistration = ProviderRegistration;

/** 注册的 auth 面：**不带 models**——带了会把目录的官方窗口 / 单价盖成兜底值 */
export function toAuthConfig(provider: {
  apiKey: string;
  baseUrl: string;
  api: string;
  headers?: Record<string, string>;
}) {
  return {
    apiKey: provider.apiKey,
    baseUrl: provider.baseUrl,
    api: provider.api,
    ...(provider.headers ? { headers: provider.headers } : {}),
  };
}

/**
 * 补注册的 models：**保留合并 + 用户字段覆盖**——注册表里已认识的 id（目录条目，带官方
 * 窗口 / 单价）原样带回，目录没有的 id 落兜底默认；之后用户声明的字段逐个盖上
 * （pi modelOverrides 同款 `??` 语义：目录会过时或零价——实测 glm-5.3 目录定价全零——
 * 用户填了的才算数）。不做保留的话，补一个新 id 会把同 provider 其它目录模型的
 * 官方参数一并砸掉（models 是整体替换，已验证）。
 *
 * 用户字段之下是型号白名单，再之下才是目录（knownParamsFor；「目录说了算」的服务商
 * 在本家目录命中时不吃白名单）。
 */
export function toFallbackModels(
  current: readonly PiModel[],
  declared: readonly ModelDecl[],
  /**
   * 全目录（`runtime.getProviders()` 的全部条目）。本家 `current` 里没有的 id 到这里
   * 按**模型 id** 借官方参数——自建网关声明的 claude-opus-5 / k3 挂在别家名下，
   * 不跨家借就只能落 128k 兜底（wafo 2026-09-21 实测）。
   */
  catalog: readonly BuiltinProvider[] = [],
  prefer: CatalogPreference = {},
  /**
   * 目录的**原始**模型（未瘦身，带 thinkingLevelMap / compat）。借参时从**借参数的
   * 那一条**（精确 id，否则 Claude 家族：claude-fable-5-1 借 claude-fable-5）抄档位表——
   * 档位是模型能力（跟 id 走：glm 的 high / claude 的 xhigh），不是协议开关；
   * 不抄的话 pi 对借参模型按「无表」规则算出伪支持集（minimal→high 五档），
   * 档位菜单跟着撒谎。
   *
   * compat 只抄 `forceAdaptiveThinking` 一项，其余仍然不抄：那是接入端点的协议怪癖，
   * 跟网关走（sendSessionAffinityHeaders 只有 cloudflare 有、supportsStrictTools /
   * allowedFallbackModels 只有 anthropic 官方有）。这一项不同，它是**模型**接受的思考
   * 格式：新 Claude 只收 `thinking: adaptive` + `output_config.effort`，不认
   * budget_tokens；pi 目录里 claude-opus-5 在 anthropic / opencode / cloudflare /
   * copilot / vercel 五家 anthropic-messages 条目上一律带它。且档位表的 xhigh / max
   * 本身就是 effort 值，只在 adaptive 下被读——只抄表不抄它，用户选的档会被 pi 换算成
   * budget_tokens 发出去，effort 一个都送不到（2026-09-23 实测）。
   *
   * 目录没收录、家族也借不到的型号（claude-opus-5-5）没有条目可借：由白名单
   * `adaptiveThinking` 声明，档位表按白名单 thinkingLevels 生成（见 whitelistLevelMap）。
   */
  catalogModels: readonly PiModel[] = [],
  /**
   * 这家服务商条目配的端点（多协议网关还带着各协议的地址）。给了才做协议判定（见
   * withKnownParams）；缺席时（老调用方、单测）按 `prefer.api` 当条目协议、型号不各走各的协议。
   */
  endpoint?: ProviderEndpoint,
): RegisteredModel[] {
  const sameEndpoint = prefer.catalogId !== undefined && endpoint !== undefined && modelsPickProtocol(endpoint);
  const entryApi = endpoint?.api ?? prefer.api;
  return declared.map((decl) => {
    const known = current.find((model) => model.id === decl.id);
    // 白名单口径（「目录说了算」的服务商在本家目录命中时为空，理由见 knownParamsFor）
    const patch = knownParamsFor(catalog, decl.id, prefer);
    // 目录没收录、也借不到家族参数的新 Claude（claude-opus-5-5）：白名单声明它只收
    // adaptive。只对 anthropic-messages 协议的接入生效
    const declaredAdaptive = prefer.api === "anthropic-messages" && patch.adaptiveThinking === true;
    const base =
      known === undefined
        ? borrowedModel(decl.id, patch, declaredAdaptive, current, catalog, prefer, catalogModels)
        : withKnownParams(known, patch, declaredAdaptive, sameEndpoint || entryApi === undefined ? known.api : entryApi);
    // 多协议网关里协议与条目不同的型号，地址换成该协议的（见 protocolAddress）
    const address =
      endpoint === undefined || base.api === undefined ? undefined : protocolAddress(endpoint, base.api);
    return {
      ...base,
      ...(address === undefined ? {} : { baseUrl: address }),
      name: decl.name ?? base.name,
      contextWindow: decl.contextWindow ?? base.contextWindow,
      maxTokens: decl.maxTokens ?? base.maxTokens,
      // cost 是整份替换（校验保证四档齐全）：用户明确报价，连目录的 tiers 一起作废
      ...(decl.cost === undefined ? {} : { cost: { ...decl.cost } }),
      // vision 是覆盖声明：填了才动 input 模态（目录怎么说就怎么的留空不动）
      ...(decl.vision === undefined ? {} : { input: decl.vision ? ["text", "image"] : ["text"] }),
      ...declaredThinking(base, decl.thinkingLevels),
    };
  });
}

/** 补注册时一条模型的形状（registerProvider 的 models 元素；Orbita 只注册对话模型） */
type RegisteredModel = ModelDefinition;

/**
 * 本家目录认识的型号：目录条目带回**参数**，白名单逐字段盖上。
 *
 * 白名单优先于目录（它存在的意义就是赶在目录前面纠错）。以前这里不看白名单——窗口与
 * 输出由主进程当成用户覆盖塞进声明才生效，思考档则根本到不了会话。
 *
 * **地址永远不从目录带，协议看情况**（2026-10-24）：目录条目自带 `api` / `baseUrl`，pi 合并
 * 注册时是「型号上的 ?? 服务商上的」（provider-composer 的 modelFromJson），原样带回就等于
 * 用目录的端点盖掉用户配的端点。我们的 zhipu-coding 配的是 Anthropic 协议 /api/anthropic，
 * 它借参数的目录（zai-coding-cn）是 OpenAI 协议 /api/coding/paas/v4——会话一直悄悄发到后者
 * （用户真实会话 10-11 起记的都是 `"api":"openai-completions"`）；按量的 zhipu 也被带进了
 * Coding Plan 端点。
 * - 地址：一律用服务商条目的（pi 自己给内建服务商合并用户配置时也是 `config.baseUrl ?? model.baseUrl`）。
 * - 协议：`api` 参数由调用方定（见 toFallbackModels 的 `endpoint`）。多协议网关（OpenCode Go：
 *   minimax-m3 走 Anthropic 协议，其余走 OpenAI）用型号自己的；其余（zai-coding-cn 之于
 *   zhipu-coding）用条目的。
 *
 * 最终协议与目录条目不同时 `compat` 也不带：那是那个端点的协议怪癖（openai 端点的
 * thinkingFormat、supportsStrictMode……），换了协议就不适用——与 borrowedModel「只认同协议
 * 的条目」同一条规矩。档位表照带：它是型号能力，跟 id 走。
 */
function withKnownParams(known: PiModel, patch: ModelParams, declaredAdaptive: boolean, api: string): RegisteredModel {
  const { api: knownApi, baseUrl: _knownBaseUrl, compat: knownCompat, ...params } = known;
  const compat = knownApi === api ? knownCompat : undefined;
  return {
    ...params,
    api,
    ...(compat === undefined ? {} : { compat }),
    ...(patch.contextWindow === undefined ? {} : { contextWindow: patch.contextWindow }),
    ...(patch.maxTokens === undefined ? {} : { maxTokens: patch.maxTokens }),
    ...(patch.reasoning === undefined ? {} : { reasoning: patch.reasoning }),
    ...(patch.input === undefined ? {} : { input: [...patch.input] }),
    ...(patch.thinkingLevels === undefined
      ? {}
      : { thinkingLevelMap: whitelistLevelMap(known.thinkingLevelMap, patch.thinkingLevels) }),
    ...(declaredAdaptive ? { compat: { ...(compat ?? {}), forceAdaptiveThinking: true } } : {}),
  } as RegisteredModel;
}

/**
 * 服务商条目配的端点。多协议网关带着 `protocolPerModel` 与实例所在那一组官方端点的 `access`
 * （主进程按 known-providers 的 endpointHintsOf 装配，地址认不出时两个都不带）。
 */
interface ProviderEndpoint {
  api: string;
  baseUrl: string;
  protocolPerModel?: boolean;
  access?: readonly { api: string; baseUrl: string }[];
}

/**
 * 本家目录收录的型号各走各的协议吗（多协议网关）。**只看条目声明，不看目录里型号的地址**。
 *
 * 以前的判定是「目录里有一条型号的协议与地址和条目逐字相等」。pi.dev 在线目录 2026-10 把
 * opencode-go 的型号地址整体换成 inference/go，那个判定只靠内建快照里 8 条已下架的旧型号（还写着
 * zen/go）撑着为真；pi 升级快照后就变假，minimax-m3 / claude-haiku-5-5 会被套上条目的 openai-completions
 * 打到 /v1/chat/completions（审核 F-2）。目录地址会漂，条目的声明不会。
 */
function modelsPickProtocol(endpoint: ProviderEndpoint): boolean {
  return endpoint.protocolPerModel === true && endpoint.access !== undefined;
}

/**
 * 多协议网关上「另一种协议」的地址。OpenCode Go 一个网关几种协议：OpenAI 协议在
 * `…/inference/go/v1`，Anthropic 协议在 `…/inference/go`——Anthropic 客户端自己会接 `/v1/messages`。
 * 条目只能填一个地址（OpenAI 那个），所以 minimax-m3 / claude-* 这些 Anthropic 协议的型号要换成
 * 该协议的地址，否则请求打到 `/v1/v1/messages` → 404（2026-10-24 实测）。
 *
 * 地址取自载荷里的 `access`：服务商条目（known-providers）里实例地址所在的那一组——存的是旧写法
 * zen/go 就给 zen/go 那组的。实例地址认不出（镜像 / 自建）时载荷不带 access，原样不动。
 * 这家没声明这个协议（Copilot 只声明了默认一种，各协议共用一个主机）也原样不动。
 */
export function protocolAddress(endpoint: ProviderEndpoint, api: string): string | undefined {
  if (!modelsPickProtocol(endpoint) || api === endpoint.api) return undefined;
  return endpoint.access?.find((method) => method.api === api)?.baseUrl;
}

/**
 * 本家目录不认识的型号：按 id 跨目录借参数（白名单 > 目录 > 兜底，见 resolveModelDefaults），
 * 档位表与思考协议从借参数的那一条抄。
 */
function borrowedModel(
  modelId: string,
  patch: ModelParams,
  declaredAdaptive: boolean,
  current: readonly PiModel[],
  catalog: readonly BuiltinProvider[],
  prefer: CatalogPreference,
  catalogModels: readonly PiModel[],
): RegisteredModel {
  const borrowed = resolveModelDefaults(catalog, modelId, prefer);
  // 借参来源的原始目录条目（理由见 toFallbackModels 的参数注释）。目录缺席时退回精确 id。
  // **与设置页挑同一家的那一条**（lookupCatalogSource）：同 id 在不同网关上档位不同，
  // 只按 id 抄第一条的话，菜单（同协议优先）与会话（排第一的那家）各拿各的
  const source = lookupCatalogSource(catalog, modelId, prefer);
  const sameId = catalogModels.filter((model) => model.id === (source?.model.id ?? modelId));
  const fromSource = source === undefined ? [] : sameId.filter((model) => model.provider === source.provider.id);
  const sources = fromSource.length > 0 ? fromSource : sameId;
  const borrowedMap = sources[0]?.thinkingLevelMap;
  // 只认同协议的条目：copilot 的 openai-completions 版 claude-fable-5 就不带这一项
  const adaptive =
    declaredAdaptive ||
    sources.some(
      (model) =>
        model.api === prefer.api &&
        model.compat !== undefined &&
        "forceAdaptiveThinking" in model.compat &&
        model.compat.forceAdaptiveThinking === true,
    );
  // 档位表：白名单写了档位就以白名单为准（在借来的表上改），没写才原样用借来的表
  const levelMap =
    patch.thinkingLevels === undefined ? borrowedMap : whitelistLevelMap(borrowedMap, patch.thinkingLevels);
  // 目录没收录精确 id 时（聚合网关换写法），思考回传协议从同家同家族的条目借；
  // 借不到就不带——不按 id 猜协议，猜错比不带更糟（发错字段当场 400）
  const replay = borrowedThinkingReplay(current, modelId, prefer.api);
  const compat =
    adaptive || replay !== undefined
      ? {
          ...(adaptive ? { forceAdaptiveThinking: true } : {}),
          ...(replay ?? {}),
        }
      : undefined;
  return {
    id: modelId,
    name: modelId,
    // 跨目录借参的第五件：reasoning。借不到才落 false——「不确定就不发」
    // （发不支持的档位当场 400）；借得到（如 glm-5.3-flash 在白名单）就是真值
    reasoning: borrowed.reasoning,
    input: borrowed.input,
    cost: borrowed.cost,
    contextWindow: borrowed.contextWindow,
    maxTokens: borrowed.maxTokens,
    ...(levelMap === undefined ? {} : { thinkingLevelMap: { ...levelMap } }),
    ...(compat === undefined ? {} : { compat }),
  };
}

/**
 * 白名单档位 → pi 的 thinkingLevelMap，在已有的表（目录条目 / 借来的条目）上改：
 * - 不在白名单档位里的档标 null（pi 视为不支持，发送前夹走——opus-5-5 关不掉思考，
 *   off 就是 null；DeepSeek 没有 medium，medium 就是 null）；
 * - 在档位里、原表给了字符串的保留原值（那是网关认的取值，如 hy3 的 off → "none"）；
 * - 在档位里的 xhigh / max 映射成同名值：pi 只在表里有字符串时才把这两档原样送出，
 *   否则按「无表」规则直接不认，用户选的 max 被夹成 high；
 * - 其余档（off / minimal / low / medium / high）留空 = pi 的默认映射（同名）。
 */
function whitelistLevelMap(
  base: PiModel["thinkingLevelMap"] | undefined,
  levels: readonly ThinkingLevel[],
): NonNullable<PiModel["thinkingLevelMap"]> {
  const map: NonNullable<PiModel["thinkingLevelMap"]> = {};
  for (const level of THINKING_LEVELS) {
    if (!levels.includes(level)) {
      map[level] = null;
      continue;
    }
    const mapped = base?.[level];
    if (typeof mapped === "string") map[level] = mapped;
    else if (level === "xhigh" || level === "max") map[level] = level;
  }
  return map;
}

/**
 * 用户在型号弹窗里勾的思考档（ModelDecl.thinkingLevels）→ 盖在白名单 / 目录之上的档位表。
 * 与菜单（shared modelThinkingLevels 的 `override`）同一份覆盖：不勾的档标 null，pi 发送前
 * 夹进勾选集——菜单只剩「高」而会话照目录发「关」的分裂就是这么防的。
 *
 * reasoning 跟着勾选走：pi 对 reasoning:false 的型号只认 off（getSupportedThinkingLevels），
 * 用户勾了 off 以外的档（目录没收录、借参落兜底 false 的型号）不翻成 true，勾了也发不出去；
 * 只勾 off = 「这个型号在这家关不掉也开不了」，按不思考注册。
 */
function declaredThinking(
  base: RegisteredModel,
  levels: readonly ThinkingLevel[] | undefined,
): Partial<RegisteredModel> {
  if (levels === undefined || levels.length === 0) return {};
  return {
    reasoning: levels.some((level) => level !== "off"),
    thinkingLevelMap: whitelistLevelMap(base.thinkingLevelMap, levels),
  };
}

/** 白名单这一条会不会改变会话里的模型（默认思考档只是偏好，不进 pi 的模型对象） */
function touchesRuntime(patch: ModelParams): boolean {
  return (
    patch.contextWindow !== undefined ||
    patch.maxTokens !== undefined ||
    patch.reasoning !== undefined ||
    patch.input !== undefined ||
    patch.thinkingLevels !== undefined ||
    patch.adaptiveThinking === true
  );
}

/**
 * 任一声明模型带了用户覆盖字段吗。**带覆盖时即使目录认识选中 id 也必须补注册**——
 * 不重注册的话 getModel 返回的是目录原值，用户填的窗口 / 费率 / 图片能力永远不生效。
 */
export function hasModelOverrides(models: readonly ModelDecl[]): boolean {
  return models.some(
    (model) =>
      model.contextWindow !== undefined ||
      model.maxTokens !== undefined ||
      model.cost !== undefined ||
      model.vision !== undefined ||
      model.thinkingLevels !== undefined,
  );
}

/**
 * pi 的 provider 对象 → 我们的 BuiltinProvider。**两个消费者共用**：设置面的内建目录
 * （runtime 的 listBuiltins）与注册时的跨目录推断——两边必须看到同一份目录快照，
 * 否则设置页显示 1M、真正建会话时按 128k 压缩。
 *
 * api / baseUrl 长在 Model 上而非 Provider 上，取第一条模型的值当这家的代表。
 */
export function toBuiltinProvider(provider: PiProvider): BuiltinProvider {
  const models = provider.getModels();
  const first = models[0];
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl ?? first?.baseUrl ?? "",
    api: String(first?.api ?? "openai-completions"),
    models: models.map(toBuiltinModel),
  };
}

/** 目录模型 → 设置面展示的瘦身形状：只留 id 与三组参数，剥掉 pi 的 tiers 等无消费者字段 */
export function toBuiltinModel(model: PiModel): BuiltinModel {
  return {
    id: model.id,
    // 目录名就是 id 本身时不带（pi.dev 的 kimi-for-coding 就是）：那不是名字
    ...(model.name !== "" && model.name !== model.id ? { name: model.name } : {}),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    // 图片能力跟着参数一起过 IPC：设置页要拿它下图片徽标与「Inherit」的实际含义
    input: [...model.input],
    // 思考能力同批过 IPC：跨目录借参（resolveModelDefaults）要读它，
    // renderer 的思考档芯片也要靠它判断「这个模型只有 off」
    reasoning: model.reasoning,
    // 支持档在 pi 旁边算好再过线：不透出去 thinkingLevelMap 本身（它一进
    // shared，就会有人在拿不到 pi 的进程里拿它再算一遍支持集——第二份真源）。
    // 借参路径（无 map）也能算：pi 的规则是 reasoning:true 且非显式 null 即支持
    supportedThinkingLevels: getSupportedThinkingLevels(model),
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
    },
  };
}

/** 与 runtime 的 create 命令里 provider 载荷同形（结构匹配，不引 AgentCommand 耦合） */
interface ProviderWire {
  apiKey: string;
  baseUrl: string;
  api: string;
  headers?: Record<string, string>;
  models: ModelDecl[];
  /**
   * pi 目录里这家叫什么（`KNOWN_PROVIDERS.catalogId`）。**官方参数按它去查。**
   * 缺席 = 目录里没这家（自建网关）。
   */
  catalogId?: string;
  /** 这家的目录说了算（`KnownProvider.catalogAuthoritative`）：本家目录收录的型号不吃白名单 */
  catalogAuthoritative?: boolean;
  /** 多协议网关：型号各走各的协议（见 ProviderEndpoint） */
  protocolPerModel?: boolean;
  /** 实例地址所在那一组官方端点（见 ProviderEndpoint） */
  access?: readonly { api: string; baseUrl: string }[];
}

/** 载荷 → 查目录的偏好（与 renderer 的 catalogPreferenceOf 同形，三处同一个判定） */
function preferenceOf(provider: ProviderWire): CatalogPreference {
  return {
    api: provider.api,
    ...(provider.catalogId === undefined ? {} : { catalogId: provider.catalogId }),
    ...(provider.catalogAuthoritative === true ? { catalogAuthoritative: true } : {}),
  };
}

/**
 * 补注册的完整载荷：**必须带上整个 auth 面**，不只是 models。pi 的 registerProvider
 * 校验跑在合并之前——只传 `{models}` 的话，`api` 只能从目录 defaults 借，自建网关
 * 没有目录条目可借，当场抛「no "api" specified」（真实事故：openai-compatible 网关
 * 上创建会话失败）。
 */
export function toFallbackRegistration(
  provider: ProviderWire,
  current: readonly PiModel[],
  catalog: readonly BuiltinProvider[] = [],
  catalogModels: readonly PiModel[] = [],
): PiProviderRegistration & { models: RegisteredModel[] } {
  return {
    ...toAuthConfig(provider),
    models: toFallbackModels(current, provider.models, catalog, preferenceOf(provider), catalogModels, {
      api: provider.api,
      baseUrl: provider.baseUrl,
      ...(provider.protocolPerModel === undefined ? {} : { protocolPerModel: provider.protocolPerModel }),
      ...(provider.access === undefined ? {} : { access: provider.access }),
    }),
  };
}

/**
 * 注册（先 auth 面；目录 miss、用户覆盖、或白名单要改模型时补注册）并解析选中模型。
 * create 与会话内换模型（C-4）共用同一条装配路径——解析规则必须一致，
 * 否则「建会话能用的模型」和「切过去能用的模型」是两套真相。
 */
export function registerAndResolveModel(
  runtime: Pick<ModelCatalog, "registerProvider" | "getModel" | "getProviders">,
  provider: ProviderWire & { id: string },
  modelId: string,
): PiModel | undefined {
  runtime.registerProvider(provider.id, toAuthConfig(provider));
  let model: PiModel | undefined = runtime.getModel(provider.id, modelId);
  const providers = runtime.getProviders();
  /**
   * 本家查不到时还有第二跳：**按模型 id 跨整个目录借**（见 shared/model-defaults）。
   * 自建网关本来就不属于哪一家，但它跑的 claude-opus-5 / k3 / glm-5.3 都是有官方
   * 口径的型号——不借就全落 128k，1M 模型会提前 8 倍触发压缩，图片还会被 pi 剥掉。
   */
  const catalog = providers.map(toBuiltinProvider);
  const prefer = preferenceOf(provider);
  // 白名单要改动的型号（窗口 / 输出 / 能否思考 / 档位）也得补注册：只注 auth 面的话
  // getModel 返回目录原值，白名单在设置页里显示、到会话里不生效
  const whitelisted = provider.models.some((decl) => touchesRuntime(knownParamsFor(catalog, decl.id, prefer)));
  // 多协议网关里有型号要换地址（OpenCode Go 的 Anthropic 协议型号）：只注 auth 面的话 pi 会把
  // 条目地址盖到每个型号上，必须带 models 补注册，型号上的地址才算数（见 protocolAddress）
  const readdressed = provider.models.some((decl) => {
    const registered = runtime.getModel(provider.id, decl.id);
    return registered !== undefined && protocolAddress(provider, registered.api) !== undefined;
  });
  /**
   * 我们的 id 与 pi 内建 id 同名（deepseek / zai / kimi-coding / minimax）、而用户选了**另一种**
   * 协议时：只注 auth 面，pi 只把条目地址盖到内建型号上、协议仍是内建的——会话拿
   * openai-completions 去打 `api.deepseek.com/anthropic`（2026-10-24 接入方式选择器的一致性
   * 测试拦下）。不是多协议网关时，必须补注册，让协议听条目的。
   */
  const reprotocoled =
    provider.models.some((decl) => {
      const registered = runtime.getModel(provider.id, decl.id);
      return registered !== undefined && registered.api !== provider.api;
    }) && !modelsPickProtocol(provider);
  if (model === undefined || hasModelOverrides(provider.models) || whitelisted || readdressed || reprotocoled) {
    /**
     * **拿哪家的目录条目去保留合并：按 catalogId，不是按我们自己的 id。**
     *
     * 同一厂商的不同套餐是不同的接入方式，所以我们的 `zhipu-coding` 在 pi 目录里
     * 叫 `zai-coding-cn`。拿 `zhipu-coding` 去查一无所获 → `known` 为空 →
     * `toFallbackModels` 全落 FALLBACK_MODEL → **官方的 1M 窗口被拍成 128k**
     * （wafo 2026-09-03 实测）。
     *
     * 这与上面「先只注 auth 面」是**两个正交的 bug**，症状都是 128k：
     * 前者防的是「models 整体替换盖掉目录」，本处防的是「压根就没查到目录」。
     * 只修一个都还是 128k。
     *
     * 注册仍然用我们自己的 id：会话里 `model.provider` 要与 meta 对得上。
     */
    const source = provider.catalogId ?? provider.id;
    const known = providers.find((p) => p.id === source);
    runtime.registerProvider(
      provider.id,
      toFallbackRegistration(provider, known?.getModels() ?? [], catalog, providers.flatMap((item) => item.getModels())),
    );
    model = runtime.getModel(provider.id, modelId);
  }
  return model;
}

/**
 * Anthropic 协议的第三方网关（地址不是 api.anthropic.com）：去掉 pi-ai 1.5.2 目录给 Claude 5 系型号开的三项「对话中途」能力。
 * 它们让请求带上旧内核（0.84.3）从不发的形状——messages 里夹 role=system 的消息、工具表末尾的
 * `__pi_deferred_placeholder__`（defer_loading）、thinking 的 `block_binding` 与每轮的 effort 标记、相应的 beta 头。
 * 这些是 Anthropic 官方端点 2026 年才有的接口；网关按 Claude 型号 id 借了目录的 compat 也会照发，只转发不翻译的网关
 * 没事（验收时用户自己的 anthropic-compatible 网关能聊），会翻译协议或校验字段的网关会 400。去掉之后网关上的请求回到旧内核的
 * 形状（系统提示在顶层 system、工具表就是全部工具、adaptive thinking 不带 block_binding）。官方端点与显式写了 false 的原样。
 */
export function withGatewayAnthropicCompat<M extends PiModel>(model: M): M {
  if (model.api !== "anthropic-messages") return model;
  let host = "";
  try {
    host = new URL(model.baseUrl).hostname;
  } catch {
    host = "";
  }
  if (host === "api.anthropic.com") return model;
  const compat = (model.compat ?? {}) as { supportsMidConvoSystemMessages?: boolean; supportsMidConvoToolChanges?: boolean; supportsMidConvoEffort?: boolean };
  if (compat.supportsMidConvoSystemMessages !== true && compat.supportsMidConvoToolChanges !== true && compat.supportsMidConvoEffort !== true) return model;
  return { ...model, compat: { ...compat, supportsMidConvoSystemMessages: false, supportsMidConvoToolChanges: false, supportsMidConvoEffort: false } } as M;
}

/**
 * OpenAI 兼容（openai-completions）端点的两项缺省按旧内核（pi-ai 0.84.3 的 detectCompat）补上，发给模型的请求才与换内核
 * 之前逐字节相同（parity 台子对着 main 217aa326c 比出来的）：
 * - supportsStrictMode：0.84.3 对除 Moonshot / Together / Cloudflare AI Gateway / NVIDIA 外的端点默认支持，每个工具声明带
 *   `strict: false`；1.5.2 改成未知端点一律不带。
 * - sendSessionAffinityHeaders：0.84.3 一律不发会话亲和头；1.5.2 对 OpenRouter 默认发。
 * 目录或用户条目里显式写了的照旧（只补缺省），其余 compat 两版相同。
 */
export function withLegacyCompletionsCompat<M extends PiModel>(model: M): M {
  if (model.api !== "openai-completions") return model;
  const compat = (model.compat ?? {}) as { supportsStrictMode?: boolean; sendSessionAffinityHeaders?: boolean };
  const provider = model.provider;
  const baseUrl = model.baseUrl;
  const isTogether = provider === "together" || baseUrl.includes("api.together.ai") || baseUrl.includes("api.together.xyz");
  const isMoonshot = provider === "moonshotai" || provider === "moonshotai-cn" || baseUrl.includes("api.moonshot.") || baseUrl.includes("api.kimi.com");
  const isCloudflareAiGateway = provider === "cloudflare-ai-gateway" || baseUrl.includes("gateway.ai.cloudflare.com");
  const isNvidia = provider === "nvidia" || baseUrl.includes("integrate.api.nvidia.com");
  const legacy = {
    ...(compat.supportsStrictMode === undefined ? { supportsStrictMode: !isMoonshot && !isTogether && !isCloudflareAiGateway && !isNvidia } : {}),
    ...(compat.sendSessionAffinityHeaders === undefined ? { sendSessionAffinityHeaders: false } : {}),
  };
  return Object.keys(legacy).length === 0 ? model : ({ ...model, compat: { ...compat, ...legacy } } as M);
}
