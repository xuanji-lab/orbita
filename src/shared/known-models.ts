import type { ModelCostDecl } from "./provider.ts";
import type { ThinkingLevel } from "./thinking.ts";

/**
 * 型号白名单 —— **按模型 id 记官方口径**，与它从哪家服务商接进来无关。
 *
 * 为什么按 id 而不是挂在服务商条目下：型号 id 是型号的身份。智谱的 glm-5.3-flash 从
 * 智谱 Coding Plan 接进来、从 Anthropic 兼容网关接进来，窗口都是 1M——按服务商查的
 * 老做法让自建网关吃不到任何补丁（wafo 2026-09-21 实测显示 128k）。这张表以前散在
 * `KNOWN_PROVIDERS[].modelParams` 里，查找时又跨全部条目扫，挂在哪只是代码组织；
 * 同一个 id 写在两个条目下时先到先得、没有任何提示。拆成一张按 id 的表之后，一个 id
 * 只能有一份口径，字面上就写不出两份。
 *
 * **快速适配通道**：pi 的目录只收录它已知的型号，厂商刚上线、或只在官方 `/models`
 * 里拉得到的型号，目录里没有——而用户已经能用了。没这条通道的后果是一个 1M 窗口的
 * 型号被当成 128k，压缩会提前很多轮触发。
 *
 * **优先于 pi 目录**（设置页、底栏菜单与会话三处同一个判定，见 model-defaults 与
 * model-registration）：它存在的意义就是赶在目录前面，顺带纠目录的错。代价是会陈旧——
 * **pi 目录收录且数值正确之后，应当把对应条目删掉**。唯一的例外是「目录说了算」的
 * 服务商（`KnownProvider.catalogAuthoritative`）：本家目录收录了的型号，白名单不覆盖。
 *
 * 只写**确知**的字段（官方口径或实测），其余仍由目录 / 兜底补。
 * 编一个数进去，就是把「1M 显示成 128k」换成「128k 显示成 1M」，更坏。
 */
export interface ModelParams {
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  /**
   * 这个型号收不收图片输入（pi 只有 text / image 两档）。
   *
   * **只在一个方向上写才有意义：知道它是纯文本时写 `["text"]`。** 不写落兜底的
   * `["text","image"]`——那是给「不知道」的型号下的赌注（见 model-defaults 的
   * FALLBACK_MODEL）；能收图的型号不用写（兜底本来就是 image），写了只是多一份会
   * 与兜底漂移的重复声明。step-3.5-flash 系就是必须写的那类：它是纯文本，不写就
   * 会把每一次附图都送上去换一个网关 400。
   */
  input?: ("text" | "image")[];
  /**
   * 这个型号真实支持的思考档。设置页 / 底栏菜单按它显示，会话注册时按它生成 pi 的
   * thinkingLevelMap（不在表里的档标 null，pi 发送前夹走；xhigh / max 映射成同名值）——
   * 菜单里能选的档就是真能发出去的档。
   */
  thinkingLevels?: ThinkingLevel[];
  /**
   * 这个型号的**默认思考档**：新任务、换模型、派子会话时，用户没手选（或手选的档
   * 这个型号不支持）就从这一档起。pi 目录没有这个概念（pi 只有一个全局默认
   * medium），所以它只能住在白名单里。只填官方口径（厂商文档写明的 API 默认 /
   * 自家 CLI 默认）；没填的型号退 medium，再按支持集夹取（见 `defaultThinkingLevel`）。
   * 同时填了 thinkingLevels 时必须落在其中（测试守着）。
   */
  defaultThinkingLevel?: ThinkingLevel;
  /**
   * 这个型号**只收 adaptive 思考**（`thinking: adaptive` + `output_config.effort`，不认
   * budget_tokens）——新 Claude 都是。目录收录的型号，注册链从目录条目的
   * `compat.forceAdaptiveThinking` 借；**目录没收录**（也借不到家族参数）的型号只能在
   * 这里声明，否则 pi 按老规矩发 budget_tokens，官方 API 不接受。只对 anthropic-messages
   * 协议的接入有意义；同时要写 thinkingLevels（注册链据此生成档位表，xhigh / max 才能
   * 作为 effort 原样送到）。
   */
  adaptiveThinking?: boolean;
  /**
   * 厂商的**官方按量单价**（美元 / 百万 token）。只给用量侧查「官方单价」用（价格 · 能力图的横轴、
   * 套餐折算、基元律动的官方价，见 main/usage/task-cost 的 officialRates），**不进会话注册**——
   * 套餐与网关的真实计费不是它。
   *
   * 与其余字段相反，它**排在目录里同 id 的价之后**：价格会变，pi 目录联网刷新跟得上，白名单跟不上；
   * 这里只补「没有任何目录给出这个 id 的非零单价」的型号（厂商改了型号 id、目录快照还没收录）。
   * 但它排在 Claude 家族借价之前——借来的是同家族另一个型号的价（见 task-cost 的 officialRates）。
   * 目录收录之后删掉。
   * 有峰谷价的厂商记峰时价（宁可估高，不把花费藏起来），注释里写明。
   */
  officialCost?: ModelCostDecl;
}

/** DeepSeek 的档位口径：none / low / high / max（none 即 off，没有 medium） */
const DEEPSEEK_THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "high", "max"];

/** deepseek-flash 与聚合网关写法 deepseek-v4.1-flash 共用（见 DeepSeek 一节的注释） */
const DEEPSEEK_FLASH: ModelParams = {
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  reasoning: true,
  thinkingLevels: DEEPSEEK_THINKING_LEVELS,
  defaultThinkingLevel: "high",
  /*
   * 出处：https://api-docs.deepseek.com/quick_start/pricing（2026-10-25 查证）——deepseek-flash
   * （DeepSeek-V4.1-Flash-1017）峰时：缓存命中 $0.006、未命中 $0.3、输出 $1.2；谷时减半。峰时是
   * UTC 周一至周五 01:00–04:00 与 06:00–10:00（北京 / 新加坡 9–12 点、14–18 点，正好是工作时间），
   * 记峰时价。pi.dev 在线目录的 deepseek 条目同为这一组数；随应用分发的目录快照还没有 deepseek-flash
   * 这个 id（只有退役的 deepseek-v4-flash 与旧价），没添加 DeepSeek 服务商、目录不联网刷新时就缺价。
   */
  officialCost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
};

/**
 * Step 5 正式版（2026-12-05 核对官方型号页与推理指南）：1M / 64k、收图，五档思考、
 * 默认 medium，不能关。与 Preview 同价（platform.stepfun.ai 定价页，USD / 百万 token）：
 * 未命中 1.00 / 命中 0.10 / 输出 2.70；缓存写入含在未命中价里。
 */
const STEP_5: ModelParams = {
  contextWindow: 1_000_000,
  maxTokens: 65_536,
  reasoning: true,
  thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
  defaultThinkingLevel: "medium",
  officialCost: { input: 1, output: 2.7, cacheRead: 0.1, cacheWrite: 0 },
};

/**
 * Step 5 Preview：阶跃官方的 `step-5-preview` 与 OpenCode Go 的免费档
 * `step-5-preview-free` 是同一个模型（后者的模型页写的也是「同一模型的限时免费」），
 * 口径一份。
 */
const STEP_5_PREVIEW: ModelParams = {
  contextWindow: 1_000_000,
  maxTokens: 65_536,
  reasoning: true,
  thinkingLevels: ["low", "medium", "high"],
  defaultThinkingLevel: "medium",
  // 官方价（platform.stepfun.ai/docs/en/pricing/details，2026-11-12，USD）：未命中 1.00 / 命中 0.10 /
  // 输出 2.70；写入缓存含在未命中的输入价里，不另计。免费档 step-5-preview-free 是同一个模型，按它折算
  officialCost: { input: 1, output: 2.7, cacheRead: 0.1, cacheWrite: 0 },
};

/** 能关思考的 claude：off + low→max（没有 minimal），API 与 Claude Code 默认都是 high */
const CLAUDE_WITH_OFF: ModelParams = {
  thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
  defaultThinkingLevel: "high",
};

/** 思考恒开的 claude（fable 系）：low→max，没有 off，默认 high */
const CLAUDE_ALWAYS_THINKING: ModelParams = {
  thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
  defaultThinkingLevel: "high",
};

/** Kimi 的思考档：恒开，只认 low / high / max（Kimi Code 与开放平台同一口径） */
const KIMI_THINKING_LEVELS: ThinkingLevel[] = ["low", "high", "max"];

/**
 * Kimi K3.1 Pro（含 Highspeed）：Kimi Code 的 k3.1-pro* 与开放平台的 kimi-k3.1-pro* 同一个模型，
 * 口径一份。1M 窗口、输出默认 131072（上限 1048576，我们按默认值记——会话真要的就是
 * 默认上限）、思考恒开、默认 max。
 * 目录还没收录（pi.dev 的 kimi-coding / moonshotai 都没有），所以 adaptive 只能在这里声明：
 * Kimi 的 Anthropic 协议端点只认 `output_config.effort`，不认 budget_tokens——不声明的话
 * pi 发 budget_tokens，选的档被无视，永远按默认 max 跑。
 */
const KIMI_K31_PRO: ModelParams = {
  contextWindow: 1_048_576,
  maxTokens: 131_072,
  reasoning: true,
  thinkingLevels: KIMI_THINKING_LEVELS,
  defaultThinkingLevel: "max",
  adaptiveThinking: true,
  /*
   * 官方按量价（platform.kimi.ai/docs/pricing/chat 的 K3 Series 表，2026-11-12 核对，美元 / 百万 token）：
   * 输入 2、输出 10、缓存命中 0.2、缓存写入记默认 TTL 5m 的 2（1h 是 4）。目录没收录，不写就「缺官方单价」，
   * 价格 · 能力图上画不出点。Kimi Code 的 k3.1-pro 是套餐，折算同样按这份官方价。
   */
  officialCost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
};

/** Highspeed 与 Pro 只差单价：同一张表里输入 4、输出 20、缓存命中 0.2、5m 写入 4（1h 是 8） */
const KIMI_K31_PRO_HIGHSPEED: ModelParams = {
  ...KIMI_K31_PRO,
  officialCost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
};

/** Google AI Studio 的 Gemini 4 档位：Neon / Hydrogen 有 xhigh，Carbon 只到 high，Helium 另有 minimal */
const GEMINI_4_XHIGH_LEVELS: ThinkingLevel[] = ["low", "medium", "high", "xhigh"];
const GEMINI_4_CARBON_LEVELS: ThinkingLevel[] = ["low", "medium", "high"];
const GEMINI_HELIUM_LEVELS: ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh"];

/** Google AI Ultra 第三方 coding-agent 试点的固定目录（官方无 models list endpoint）。
 * 出处（2026-12-27）：aistudio.google.com/docs/google-ai-plan-in-other-apps 的 Available models。
 * 同时被 discoverModels 与 runtime factory 消费；不要把它当成 Google AI Studio 的全量目录。
 */
export const GOOGLE_AI_ULTRA_MODEL_IDS = [
  "gemini-helium",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
] as const;

export const KNOWN_MODELS: Readonly<Record<string, ModelParams>> = {
  // ── DeepSeek ──
  /*
   * 快速适配通道（2026-09-03，wafo 指出遗漏）：pi 的 deepseek 目录条目只有 v4-flash /
   * v4-pro 两个，**vision-exp 没收**——但它是官方三模型之一（Models & Pricing 页三模型
   * 共用同一行规格：1M / 384K），且 /models 拉得回。参数另有交叉印证：pi 的 opencode-go
   * 目录收录了同名模型，同为 1M/384K。pi 的 deepseek 条目补上它之后，这条可删。
   *
   * 思考档口径（2026-09-23，源：api-docs.deepseek.com 的 Thinking Mode 指南与 Models &
   * Pricing）：`reasoning_effort` 只认 none / low / high / max（没有 medium），none 即关；
   * 「Thinking mode is enabled by default」，省略时默认 high——全系同一口径。
   *
   * deepseek-flash（2026-09-10 起的官方 id，指向 V4.1-Flash）：1M 上下文、输出上限 384K、
   * 可读图。`deepseek-v4.1-flash` 是聚合网关（OpenRouter 等）对同一型号的写法，官方文档
   * 里没有这个 id——两个键共用一份参数。旧 id deepseek-v4-flash / -vision-exp 已退役但
   * 仍被接受，请求由 V4.1-Flash 承接，所以思考档口径与它相同。
   */
  "deepseek-flash": DEEPSEEK_FLASH,
  "deepseek-v4.1-flash": DEEPSEEK_FLASH,
  "deepseek-v4-flash-vision-exp": {
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    thinkingLevels: DEEPSEEK_THINKING_LEVELS,
    defaultThinkingLevel: "high",
  },
  // 这两个 pi 目录已收录（窗口 / 档位表走目录），白名单只补目录没有的默认档
  "deepseek-v4-flash": { defaultThinkingLevel: "high" },
  "deepseek-v4-pro": { defaultThinkingLevel: "high" },

  // ── 智谱 ──
  /*
   * GLM-5.4（2026-11-23 上线，目前只在 GLM Coding Plan 里开放；API 等安全评估后才开，定价页还没有它，
   * 所以不写单价）。源：docs.bigmodel.cn/cn/coding-plan/latest-model.md「如何切换模型」与
   * overview.md「可用模型」（2026-11-23 核对；docs.z.ai/devpack/latest-model.md 同口径）：
   * - 型号 id glm-5.4；1M 上下文（Claude Code 里写 glm-5.4[1m]，Cline 里 Context Window 填 1000000）。
   * - 思考关不掉：thinking 关掉会折成 low「仍会轻量思考」；档位只有 low / high / max
   *   （minimal / light / low → low，medium / high → high，xhigh / max / ultra → max），省略时默认 max。
   * - 收图：官方写明「GLM-5.4 与 GLM-5.3-Flash 均为多模态模型」（GLM-5.3 本体只收文本）；
   *   不写 input（兜底本来带 image）。
   * 目录（pi 0.84.3 快照与 pi.dev 的 zai-coding-cn / zai 都到 glm-5.3）没收录，全靠这一条：
   * 不写就落 128k / 8192 兜底，且被当成不能思考。目录收录且数值正确之后，参数字段可删。
   */
  "glm-5.4": {
    contextWindow: 1_000_000,
    /*
     * 输出上限官方文档没写（API 还没开，没有型号页）。实测（2026-11-23，Coding Plan 的 Anthropic 端点，
     * POST open.bigmodel.cn/api/anthropic/v1/messages）：max_tokens 传 131072 返回 200，传 131073 与
     * 200000 都 400「[1210] max_tokens参数非法：限制数值范围[1,131072]」——上限就是 131072，与 5.3 系相同。
     * 不写会落 8192 兜底，pi 原样发出去，长思考在 8 千 token 处被截断。
     */
    maxTokens: 131_072,
    reasoning: true,
    thinkingLevels: ["low", "high", "max"],
    defaultThinkingLevel: "max",
    /*
     * Anthropic 兼容端点只读 output_config.effort（官方：「Claude Code 使用 thinking.type、
     * output_config.effort」；按官方的换算表，只传 thinking.type 不传档位就落默认 max）。
     * 不声明的话 pi 按老规矩发 budget_tokens，选的档到不了端点——与 Kimi K3.1 Pro 同一个坑
     * （那一条实测过，这一条是照官方表推的，没单独实测）。
     * 实测（2026-11-23）：声明后 low / high / max 三档经这个端点各真发一条，都正常收尾
     * （上线当天偶发 529「访问量过大」，pi 自动重试后成功）。
     */
    adaptiveThinking: true,
  },
  /**
   * pi 的 `zai-coding-cn` 目录里没有 flash（只到 glm-5.3），而官方 `/models` 接口
   * fetch 得到。参数向 glm-5.3 看齐：同代同系，官方口径都是 1M 上下文。
   */
  "glm-5.3-flash": {
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    reasoning: true,
    // 目录查不到这个 id（快速通道）：抄 glm-5.3 家族口径，支持集里连 medium 都没有
    thinkingLevels: ["low", "high", "max"],
    defaultThinkingLevel: "max",
    // 官方价（docs.z.ai/guides/overview/pricing，2026-11-12，USD）：输入 0.15 / 缓存 0.03 / 输出 0.50；
    // 缓存存储限时免费。zai-coding-cn 是套餐目录，联网缓存里的价不一定拉得到
    officialCost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
  },
  /*
   * 默认档（2026-09-23，源：docs.z.ai 的 GLM-5.3 页与 Coding Plan 的 Claude Code 接入页）：
   * 5.3 全系思考强制开启、只认 low / high / max，省略时默认 max；Anthropic 兼容端点把
   * medium 折成 high、xhigh 折成 max。glm-5.3 本体走目录，这里只补默认档。
   */
  "glm-5.3": { defaultThinkingLevel: "max" },

  // ── 阶跃星辰 ──
  /*
   * 快速适配通道（2026-10-10 按官方文档核对，源：platform.stepfun.com 的
   * guides/models/* 模型页、step-plan/integrations/reasoning-api 与
   * api-reference/chat/chat-completion-create）：
   *   step-5                1M / 最大输出 64k（正式版，2026-12-05 补）
   *   step-5-preview        1M / 最大输出 64k（模型页的「规格速览」两行：
   *                          最大输入 1M、最大输出 64k——输入与输出共用 1M 窗口）
   *   step-3.7-flash        256K（198B MoE 旗舰多模态推理）
   *   step-3.5-flash        256K（196B MoE 旗舰语言推理）
   *   step-3.5-flash-2603   256K（3.5 的 Agent 优化变体，官方变体页写明
   *                          「基于 step-3.5-flash」，上下文随基型）
   * 只有 5 与 5-preview 的模型页写了输出上限；3.7 / 3.5 三者的输出侧是「`max_tokens` 默认 INF，
   * 由上下文封顶」——没有可写的数字，maxTokens 留空（落 8192 兜底，见 FALLBACK_MODEL）。
   * pi 目录收录 stepfun 之后本块整个可删（目录优先级本来就高于白名单）。
   *
   * 思考档（同上）：5 支持 low / medium / high / xhigh / max 五档，5-preview 与 3.7-flash
   * 支持 low / medium / high 三档（官方写明 medium 是「默认推荐」），3.5-flash-2603 只兼容
   * low / high；**五者都关不掉思考**（没有 off 档），
   * 所以补 reasoning: true——目录没有它们，不补就落兜底的 false，一档思考都不发。
   * 3.5-flash（基型）的默认档官方没写，不填，退 medium（在支持集内）；2603 的默认 high
   * 出自 StepFun 工程师的发布文，不是文档页，半官方。
   *
   * 识图（官方模型页的「输入类型」逐字）：5 与 5-preview 是文本 / 图片 / 视频，3.7-flash 是
   * 图片 / 视频，**3.5-flash 与 2603 是纯文本**——后两者写 ["text"] 纠掉兜底的 image，
   * 否则每一次附图都会被网关 400；前三者收图，不写（兜底就是 image）。
   *
   * （step-5-preview 与 input 字段由 @XIAOZF99 在 #180 补，移植到本表。）
   */
  "step-5": STEP_5,
  "step-5-preview": STEP_5_PREVIEW,
  // 三条的单价同 STEP_5_PREVIEW 的出处（stepfun 英文定价页，2026-11-12）
  "step-3.7-flash": {
    contextWindow: 256_000,
    reasoning: true,
    thinkingLevels: ["low", "medium", "high"],
    defaultThinkingLevel: "medium",
    officialCost: { input: 0.2, output: 1.15, cacheRead: 0.04, cacheWrite: 0 },
  },
  "step-3.5-flash": {
    contextWindow: 256_000,
    reasoning: true,
    input: ["text"],
    thinkingLevels: ["low", "medium", "high"],
    officialCost: { input: 0.1, output: 0.3, cacheRead: 0.02, cacheWrite: 0 },
  },
  "step-3.5-flash-2603": {
    contextWindow: 256_000,
    reasoning: true,
    input: ["text"],
    thinkingLevels: ["low", "high"],
    defaultThinkingLevel: "high",
    officialCost: { input: 0.1, output: 0.3, cacheRead: 0.02, cacheWrite: 0 },
  },

  // ── OpenCode Go 网关上、pi 目录还没收录的型号 ──
  /*
   * 快速适配通道（2026-10-10，@XIAOZF99 在 #180 补，移植到本表）：网关自己的模型清单是
   * `GET https://opencode.ai/zen/go/v1/models`（当日 45 条，不需要 key），pi 目录只收
   * 到其中一部分——这里补目录没有、且**走 /chat/completions**（OpenCode Go 条目声明的协议）
   * 的那几条。数字的源是 models.dev 的 opencode-go 元数据（OpenCode 团队自己维护的
   * 注册表），**不是各家厂商的官方页**——比 stepfun 那块弱一档，但窗口写偏的代价
   * 只是压缩时机，不写就是 128k 兜底（对 1M 的型号提前 8 倍触发压缩）。
   *
   * OpenCode Go 是「目录说了算」的服务商（KnownProvider.catalogAuthoritative）：pi 目录
   * 收录了的型号以目录为准，这几条自动失效；收录之后逐条可删。
   *
   * **档位只写有把握的**：声明了 `reasoning: true` 而没写档位时，默认档会落 medium
   * 并**真的把 reasoning_effort=medium 发出去**——对只认 none / high 之类的模型就是
   * 400。所以拿不准的宁可只写窗口 / 输出（模型按自己的默认档跑，思考菜单不谎报支持集）。
   *
   * 2026-10-10 当日 #180 在 Windows 用 Go 订阅真打过：space-bunny 的 medium / xhigh / max、
   * longcat / mimo×2 / hy4 的默认档均 200；step-5-preview-free 撞免费档容量 429（同一模型
   * 的官方付费档三档全过）。
   */
  // 与 stepfun 的 step-5-preview 同一条（同一个模型的免费档，见 STEP_5_PREVIEW 的注释）
  "step-5-preview-free": STEP_5_PREVIEW,
  "space-bunny": {
    contextWindow: 1_048_576,
    maxTokens: 524_288,
    reasoning: true,
    // models.dev 的档位表就是 low → max 五档，medium 在集内（默认档落它，安全）
    thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
    // OpenCode 自家的型号，只有它报价：models.dev opencode-go 条目（2026-11-12）
    officialCost: { input: 0.15, output: 0.6, cacheRead: 0.03, cacheWrite: 0 },
  },
  // 单价（mimo / hy4）：没找到能直接读的厂商定价页，取 models.dev 里厂商本家条目（xiaomi、
  // tencent-tokenhub，2026-11-12），十几家网关报价与之一致。longcat-2.5-preview-free 只有免费档、
  // 没有按量价，不写（图上列「缺官方单价」就是实情）。
  // 这四条 models.dev 没给档位：只写数字，不碰思考（档位只写有把握的，见上）。
  // longcat 与 mimo 收图（兜底 image 正好），不用写模态；hy4-preview 是**纯文本**
  // （models.dev 上 4 家 provider 的输入类型一致），写 ["text"] 纠掉兜底的 image——
  // 不写的话每一次附图都会被网关 400
  "longcat-2.5-preview-free": { contextWindow: 1_000_000, maxTokens: 131_072 },
  "mimo-v2.6-flash": {
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    officialCost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
  },
  "mimo-v2.6-pro": {
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    officialCost: { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 },
  },
  "hy4-preview": {
    contextWindow: 1_024_000,
    maxTokens: 64_000,
    input: ["text"],
    officialCost: { input: 0.834, output: 2.501, cacheRead: 0.042, cacheWrite: 0 },
  },

  // ── Google AI Studio（Gemini API） ──
  /*
   * 2026-12-27 核对官方 AI Studio 型号页与 thinking 指南：四款都是 1,048,576 统一上下文、
   * 默认同步输出 65,536（long decode 是另一条后台执行链，不写进 pi 的默认 maxTokens）。
   * 当前 pi 0.84.3 的 google 目录没有这四条，窗口 / 输出 / 默认档 / 单价都要在这里补。
   * 出处（2026-12-27）：aistudio.google.com/docs/models/<型号 id> 的 Token limits / Pricing；
   * aistudio.google.com/docs/thinking 的 Controlling thinking 型号表。用户当次拍板：所有
   * 默认值以 Google AI Studio 为准，Antigravity 的 Medium / High 差异不覆盖这里。
   * 四款都只支持隐式缓存，不能显式创建缓存；cacheRead 是缓存命中输入价，cacheWrite 记 0。
   * 官方价格页另列未来生效项（2026-12-27 查证）：2027-01-12 起 Gemini 4 缓存写入按输入价 1.25x
   * 计费，届时再更新，不提前把未来价格算进当前成本。Carbon 的非流式单 hop 上限是 32,768；
   * 这里的 65,536 只对应本实现使用的流式默认输出，不把两种执行方式混写。
   * 官方还能读音频 / 视频 / 文档，但 ModelParams.input 只有 text/image，不写进去冒充 Orbita 已接入。
   */
  "gemini-4-neon": {
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    thinkingLevels: GEMINI_4_XHIGH_LEVELS,
    defaultThinkingLevel: "high",
    officialCost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
  },
  "gemini-4-carbon": {
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    thinkingLevels: GEMINI_4_CARBON_LEVELS,
    defaultThinkingLevel: "medium",
    officialCost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
  },
  "gemini-4-hydrogen": {
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    thinkingLevels: GEMINI_4_XHIGH_LEVELS,
    defaultThinkingLevel: "high",
    officialCost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  },
  "gemini-helium": {
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    thinkingLevels: GEMINI_HELIUM_LEVELS,
    defaultThinkingLevel: "high",
    officialCost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  },

  // ── Claude ──
  // claude 的思考档**按型号**，不按家族一刀切（wafo 2026-09-23；推翻 09-22「claude
  // 没有 off」——那条对 fable 成立，对其余型号不成立）。源：platform.claude.com 的
  // thinking / effort 文档与各型号页（2026-09-23 核对）：
  // - 没有 minimal；xhigh 的显示名叫 Extra。目录按「非显式 null 即支持」会多算出
  //   minimal——这里按官方档位表纠回来。
  // - off：sonnet-5 / opus-5 / opus-4-8 / opus-4-6 能关思考；fable-5 / fable-5-1 /
  //   opus-5-5 思考恒开，关思考的请求被拒。
  // - opus-4-6 没有 xhigh（官方档位表只到 low / medium / high / max）。
  // - 默认档：省略 effort 时 API 默认 high，Claude Code 对这几个型号也落 high；
  //   例外是 opus-5-5（官方默认 medium，2026-09-23 核对）。
  // 2026-10-10 补（#180）：effort 文档写的是「多数型号默认 high，**opus-5-5 与 haiku-5-5**
  // 默认 medium」——新加的两条照此，其余不动。
  "claude-sonnet-5": CLAUDE_WITH_OFF,
  "claude-opus-5": CLAUDE_WITH_OFF,
  "claude-opus-4-8": CLAUDE_WITH_OFF,
  "claude-opus-4-6": {
    thinkingLevels: ["off", "low", "medium", "high", "max"],
    defaultThinkingLevel: "high",
  },
  "claude-fable-5": CLAUDE_ALWAYS_THINKING,
  "claude-fable-5-1": CLAUDE_ALWAYS_THINKING,
  // 2026-11-12 补（源：platform.claude.com models/fable-5-2/overview 与 build-with-claude/effort）：
  // 「Adaptive (always on)」、五档 low→max、API 默认 high，与 fable-5-1 同一口径。
  // 窗口 1M / 输出 128K / 收图与只收 adaptive（forceAdaptiveThinking）由 Claude 家族兜底从
  // 目录的 fable 条目借到，数值与官方一致，不重复声明；pi 0.84.3 快照与 pi.dev 都还没收录它。
  // 单价不同于家族：官方 about-claude/pricing（2026-11-12）输入 $8、5 分钟缓存写入 $10、
  // 缓存命中 $0.20（0.025x）、输出 $40；不写就借到 fable-5 的 $10 / $50。
  "claude-fable-5-2": {
    ...CLAUDE_ALWAYS_THINKING,
    officialCost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  },
  /*
   * pi 目录还没收录 opus-5-5（也借不到家族参数：opus-5-5 ≠ opus-5），不补就落
   * 128k 兜底、且被当成不能思考。窗口 / 输出上限取官方型号总览（1M / 128K）。
   */
  "claude-opus-5-5": {
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    reasoning: true,
    thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
    defaultThinkingLevel: "medium",
    // 只收 adaptive + effort（官方：extended / budget 思考在 4.6 之后的型号上不被接受）；
    // 目录没它，借不到 compat.forceAdaptiveThinking，只能在这里声明
    adaptiveThinking: true,
    // claude 5.5 三条的单价：platform.claude.com about-claude/pricing（2026-11-12）。pi.dev 的
    // anthropic 目录已有它们，但只有添加了 Anthropic 服务商才会拉到（只用兼容网关的拿不到）；
    // 目录价在时以目录为准（officialRates 的顺序）。缓存写入记 5m 档
    officialCost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  },
  /*
   * claude 5.5 两兄弟（2026-10-10，@XIAOZF99 在 #180 补，源：platform.claude.com 的
   * build-with-claude/effort 与 thinking 文档、models/sonnet-5-5 与 haiku-5-5 页；
   * pi 目录（0.84.3）只到 claude-sonnet-5，两条都得自己声明——窗口 / 输出 / 档位
   * 也就都写在这里）：
   * - 都是 1M 窗口 / 单请求最大 128k 输出、都吃图（图随兜底，不重复声明）；
   *   effort 五档 low → max，没有 minimal（与其余 claude 同）。
   * - 都是 adaptive 专用：`thinking: enabled` 带 budget_tokens 直接 400，所以带
   *   adaptiveThinking（目录没它们，借不到 compat.forceAdaptiveThinking）。
   * - off：haiku-5-5 能关（官方：`disabled` 在 effort high 及以下有效，xhigh / max
   *   搭配会 400）；sonnet-5-5 关不掉（`disabled` 400，官方给的最低档是
   *   `between_tools`「不做前置思考」）——所以前者 off + low→max，后者 low→max。
   *   pi 的 agent 在 off 时不传 reasoning，请求体是 `thinking: disabled`、不带 effort，
   *   不会组合出 disabled + xhigh。
   * - 默认档：sonnet-5-5 是 high（官方：high 是 Claude API 的默认），
   *   haiku-5-5 是 medium（官方 effort 文档写明）。
   */
  "claude-sonnet-5-5": {
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    reasoning: true,
    thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
    defaultThinkingLevel: "high",
    adaptiveThinking: true,
    officialCost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  },
  "claude-haiku-5-5": {
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    reasoning: true,
    thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
    defaultThinkingLevel: "medium",
    adaptiveThinking: true,
    // 官方按提示长度分两档：≤ 10 万 token 0.1 / 0.5，超过 0.5 / 2.5。这个字段没有分档，按「宁可估高」
    // 记高档（智能体会话带上工具与历史，提示常常超过 10 万）。目录拉到时以目录价为准，这条不生效
    officialCost: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },

  // ── Kimi ──
  /*
   * 源（2026-10-24 核对）：
   * - 开放平台：platform.kimi.ai 的 K3 / K3.1 Pro quickstart（「Important limits」一节）——
   *   思考恒开，reasoning_effort 只认 low / high / max，默认 max；max_completion_tokens 默认
   *   131072、上限 1048576；1M 窗口。
   * - Kimi Code 会员：kimi.com/en/help/kimi-code/models 的型号表与「Effort mapping」——
   *   k3 / k3-256k 默认 **high**，kimi-for-coding（K2.8 Preview）默认 max、1M 窗口。
   * 同一个 K3，两处默认档不同：Kimi Code 用 k3 这个 id，开放平台用 kimi-k3，正好按 id 分开记。
   * K3 的窗口走目录（kimi-coding 收录了 k3 = 1M、k3-256k = 256K）。注意 Kimi Code 的 Plus
   * 会员 k3 实际只给 256K（1M 要 Pro 及以上），这是账号层面的限制，型号口径仍记 1M。
   */
  k3: { thinkingLevels: KIMI_THINKING_LEVELS, defaultThinkingLevel: "high" },
  "k3-256k": { thinkingLevels: KIMI_THINKING_LEVELS, defaultThinkingLevel: "high" },
  "kimi-k3": { thinkingLevels: KIMI_THINKING_LEVELS, defaultThinkingLevel: "max" },
  "k3.1-pro": KIMI_K31_PRO,
  "k3.1-pro-highspeed": KIMI_K31_PRO_HIGHSPEED,
  "kimi-k3.1-pro": KIMI_K31_PRO,
  "kimi-k3.1-pro-highspeed": KIMI_K31_PRO_HIGHSPEED,
  /*
   * K2.8 Preview（Kimi Code 里原地升级了 kimi-for-coding 这个 id）：1M、三档、默认 max。
   * pi 0.84.3 的内建目录还是 256K、没有档位表——目录联网刷新之前，白名单先纠过来。
   * 输出上限官方没写（pi.dev 目录记 32768），不确知就不写，交给目录。
   */
  "kimi-for-coding": {
    contextWindow: 1_048_576,
    thinkingLevels: KIMI_THINKING_LEVELS,
    defaultThinkingLevel: "max",
  },
};

// ── 显示名与头像（2026-10-24，原型 4「显示名与头像」）──────────────────────────────
// 与上面的参数表分开放：参数口径在目录跟上之后要删（见文件头），名字和头像是我们自己定的，
// 不随目录删；放在一张表里，「该删的」和「该留的」就分不开了。

/**
 * 型号显示名：模型菜单与设置页模型列表的主文字（id 降到次行）。生效顺序见 model-defaults 的
 * `modelDisplayName`：声明里的名字 > 这里 > 目录名 > id。
 * **只写目录给不了、或目录写错的**：K3.1 目录还没收录；kimi-for-coding 在 Kimi Code 里早已
 * 原地升级成 K2.8 Preview，目录还叫它「Kimi K2.7 Code」/ 直接写 id；deepseek-flash 与
 * step-5 / step-5-preview 是厂商官方 id，目录只收了网关的写法。
 */
const MODEL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  "k3.1-pro": "Kimi K3.1 Pro",
  "k3.1-pro-highspeed": "Kimi K3.1 Pro Highspeed",
  "kimi-k3.1-pro": "Kimi K3.1 Pro",
  "kimi-k3.1-pro-highspeed": "Kimi K3.1 Pro Highspeed",
  "kimi-for-coding": "Kimi K2.8 Preview",
  "kimi-for-coding-highspeed": "Kimi K2.7 Code HighSpeed",
  "deepseek-flash": "DeepSeek V4.1 Flash",
  "step-5": "Step 5",
  "step-5-preview": "Step 5 Preview",
  // pi 0.84.3 快照与 pi.dev 都没收录（家族兜底借得到参数、借不到名字），不写就显示成小写 id；
  // 名字取官方型号总览（2026-11-12）。目录收录后可删
  "claude-fable-5-2": "Claude Fable 5.2",
  // 同上：GLM 没有家族兜底，目录没收就只剩小写 id；名字取 Coding Plan 文档的写法（2026-11-23）。目录收录后可删
  "glm-5.4": "GLM-5.4",
  // 当前 pi 的 google 目录没有这四款；名字取 AI Studio 型号页（2026-12-27）。目录收录后可删
  "gemini-4-neon": "Gemini Neon",
  "gemini-4-carbon": "Gemini Carbon",
  "gemini-4-hydrogen": "Gemini Hydrogen",
  "gemini-helium": "Gemini Helium",
};

/** 这个型号 id 在白名单里的显示名；没写返回 undefined（调用方接着查目录） */
export function knownDisplayName(modelId: string): string | undefined {
  return Object.hasOwn(MODEL_DISPLAY_NAMES, modelId) ? MODEL_DISPLAY_NAMES[modelId] : undefined;
}

/**
 * 型号专属头像的素材键。素材本身在 renderer（design-system/assets/model-avatars/，
 * ModelAvatar.tsx 登记）——shared 不碰图片文件，这里只说「哪个型号用哪一枚」。
 * 来源与拍板记录在本地的头像登记页（docs/model-avatars/registry.json，不进仓）。
 */
export type ModelAvatarKey =
  | "kimi-k3.1"
  | "kimi-k3"
  | "glm-5.4"
  | "glm-5.3"
  | "glm-5.3-flash"
  | "deepseek-v4-pro"
  | "deepseek-v4.1-flash"
  | "step-5-preview"
  | "gemini-neon"
  | "gemini-carbon"
  | "gemini-hydrogen"
  | "gemini-helium"
  | "claude-fable"
  | "claude-opus"
  | "claude-sonnet"
  | "claude-haiku"
  | "mimo-v2.6-pro"
  | "mimo-v2.6-flash"
  | "gpt-astra"
  | "gpt-sol"
  | "gpt-luna"
  | "qwen3.8-max"
  | "qwen3.8-flash"
  | "qwen3.8-27b"
  | "minimax-m3.1-flash";

/** 第一级 · 型号专属头像，按精确 id。按 id 生效、不看服务商：OpenCode Go 上的 kimi-k3.1-pro 一样是它 */
const MODEL_AVATAR_IDS: Readonly<Record<string, ModelAvatarKey>> = {
  "k3.1-pro": "kimi-k3.1",
  "k3.1-pro-highspeed": "kimi-k3.1",
  "kimi-k3.1-pro": "kimi-k3.1",
  "kimi-k3.1-pro-highspeed": "kimi-k3.1",
  // 以下取自各家公众号发布推文的封面（2026-10-24 用户：「从封面里面截图对应模型的背景」）
  k3: "kimi-k3",
  "k3-256k": "kimi-k3",
  "kimi-k3": "kimi-k3",
  "glm-5.4": "glm-5.4",
  "glm-5.3": "glm-5.3",
  "glm-5.3-flash": "glm-5.3-flash",
  "deepseek-v4-pro": "deepseek-v4-pro",
  "deepseek-v4.1-flash": "deepseek-v4.1-flash",
  "deepseek-flash": "deepseek-v4.1-flash",
  "step-5-preview": "step-5-preview",
  "step-5-preview-free": "step-5-preview",
  // Google 官方发布素材（2026-12-27 用户允许采用；主会话按已展示的 a 候选落地）
  "gemini-4-neon": "gemini-neon",
  "gemini-4-carbon": "gemini-carbon",
  "gemini-4-hydrogen": "gemini-hydrogen",
  "gemini-helium": "gemini-helium",
  "mimo-v2.6-pro": "mimo-v2.6-pro",
  "mimo-v2.6-pro-ultraspeed": "mimo-v2.6-pro",
  "mimo-v2.6-flash": "mimo-v2.6-flash",
  // 千问 AI 平台模型市场（qianwenai.com/models）顶部轮播里两个型号各自的封面
  "qwen3.8-max": "qwen3.8-max",
  "qwen3.8-flash": "qwen3.8-flash",
  // 公众号推文封面：千问「Qwen3.8-27B 开源」、MiniMax「M3.1 Flash 开源」（M3 用户不要专属头像，落家族标）
  "qwen3.8-27b": "qwen3.8-27b",
  "minimax-m3.1-flash": "minimax-m3.1-flash",
};

/**
 * 第一级（续）· 按产品线各一枚：新出的版本不用逐个登记。
 * - Claude 认前缀（claude-opus-*）。
 * - GPT 的产品线写在版本号后面（gpt-6-luna、gpt-5.6-luna、gpt-6.1-sol），按「gpt-版本-产品线」整段认；
 *   产品线后面只许跟连字符或结尾——gpt-6-solar 这类不会被认成 Sol。Terra 官方只有带字的小图标、
 *   没有无字原图（2026-10-24），不做专属头像，落到 OpenAI 家族标。
 */
const MODEL_AVATAR_LINES: readonly (readonly [pattern: RegExp, avatar: ModelAvatarKey])[] = [
  [/^claude-fable-/, "claude-fable"],
  [/^claude-opus-/, "claude-opus"],
  [/^claude-sonnet-/, "claude-sonnet"],
  [/^claude-haiku-/, "claude-haiku"],
  [/^gpt-\d+(?:\.\d+)?-astra(?:-|$)/, "gpt-astra"],
  [/^gpt-\d+(?:\.\d+)?-sol(?:-|$)/, "gpt-sol"],
  [/^gpt-\d+(?:\.\d+)?-luna(?:-|$)/, "gpt-luna"],
];

/** 家族图标的厂商标键（renderer 的 VendorLogo 按它取 svg，类型保证一个都不缺） */
export type ModelFamilyLogo =
  | "kimi"
  | "zai"
  | "deepseek"
  | "qwen"
  | "minimax"
  | "stepfun"
  | "claude"
  | "openai"
  | "xiaomimimo"
  // 不叫 doubao：2026-10-24 它撞上过火山方舟服务商条目的 id（VendorLogo 的 LOGOS 里服务商那一行
  // 盖掉同名家族键，seed-* 型号显示成火山引擎的山形标）。条目 2026-10-25 下架后键名照旧不改回去：
  // 家族键与服务商 id 共用一张 LOGOS 表，doubao 这种厂商名随时可能再被服务商条目占用
  | "doubao-seed"
  | "longcat"
  | "grok";

/**
 * 第二级 · 家族图标，按 id 前缀（小写比）。聚合网关与自建网关里最有用的一级：一家网关里的
 * 多家型号各用各的标。GLM 用 Z.ai 的标——那是现在 GLM 系列的标，lobe-icons 的 chatglm 是
 * ChatGLM 时代的旧标（2026-10-24 用户指出）。
 */
const MODEL_FAMILY_PREFIXES: readonly (readonly [pattern: RegExp, logo: ModelFamilyLogo])[] = [
  [/^(kimi-|k\d)/, "kimi"],
  [/^glm-/, "zai"],
  [/^deepseek-/, "deepseek"],
  [/^qwen/, "qwen"],
  [/^minimax-/, "minimax"],
  [/^step-/, "stepfun"],
  [/^claude-/, "claude"],
  [/^(gpt-|o\d)/, "openai"],
  [/^mimo-/, "xiaomimimo"],
  // 豆包的模型 id 前缀是 seed（火山方舟的 Seed 系列），龙猫用自家名
  [/^seed-/, "doubao-seed"],
  [/^longcat-/, "longcat"],
  // Grok 用 xAI 的斜线标（与 xAI 服务商同一枚）
  [/^grok-/, "grok"],
];

export type ModelAvatarRef = { kind: "own"; key: ModelAvatarKey } | { kind: "family"; logo: ModelFamilyLogo };

/**
 * 头像三级规则的前两级，先到先得：专属头像 > 家族图标。认不出返回 undefined——第三级是
 * 服务商图标，要看服务商条目，由界面层给（每个服务商都有图标，所以第三级必有结果）。
 * 只看型号 id，不联网。
 *
 * 专属那一层多试一次「去掉末尾 `-\d{4}` 日期后缀」：聚合网关常在 id 尾巴上带快照日期
 * （基元律动的 deepseek-v4.1-flash-1017、qwen-token-plan 目录里的 deepseek-v4-flash-0731），
 * 型号还是那个型号，头像不该因为后缀丢了。只对精确表生效——后缀剥掉后仍要恰好命中表里的
 * 键才算（qwen3.8-27b、seed-2.1-pro 这类尾段不是日期的不受影响）。
 */
export function modelAvatarOf(modelId: string): ModelAvatarRef | undefined {
  const exact = Object.hasOwn(MODEL_AVATAR_IDS, modelId) ? MODEL_AVATAR_IDS[modelId] : undefined;
  if (exact !== undefined) return { kind: "own", key: exact };
  const stripped = /-\d{4}$/.test(modelId) ? modelId.replace(/-\d{4}$/, "") : modelId;
  const dated = Object.hasOwn(MODEL_AVATAR_IDS, stripped) ? MODEL_AVATAR_IDS[stripped] : undefined;
  if (stripped !== modelId && dated !== undefined) {
    return { kind: "own", key: dated };
  }
  const id = modelId.toLowerCase();
  const line = MODEL_AVATAR_LINES.find(([pattern]) => pattern.test(id));
  if (line !== undefined) return { kind: "own", key: line[1] };
  const family = MODEL_FAMILY_PREFIXES.find(([pattern]) => pattern.test(id));
  return family === undefined ? undefined : { kind: "family", logo: family[1] };
}

/**
 * 这个型号 id 的白名单口径。**只按模型 id 查**：这张表记的是「这个型号的官方口径」，
 * 与它从哪家网关接进来无关。认不得的 id 返回空对象——调用方据此原样走目录 / 兜底。
 * 「目录说了算」的例外不在这里判（要看本家目录），见 model-defaults 的 `knownParamsFor`。
 */
export function knownModelParams(modelId: string): ModelParams {
  return Object.hasOwn(KNOWN_MODELS, modelId) ? (KNOWN_MODELS[modelId] ?? {}) : {};
}
