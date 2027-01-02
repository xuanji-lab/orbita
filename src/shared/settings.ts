/**
 * 应用设置契约 —— IPC 四层的第 1 层。
 *
 * 范围刻意只有主题一项。设置面从极少的 tab 起步、但 UI 第一天就落（guideline §六）；
 * 字段等有真实消费者再加，不提前占位。
 */
import { PRICE_CHART_CATEGORIES, type PriceChartCategory } from "./price-chart.ts";
import { COMPUTER_USE_DEFAULT_ALLOW_NETWORK, COMPUTER_USE_DEFAULT_BROWSER, COMPUTER_USE_BROWSER_CHOICES, COMPUTER_USE_DEFAULT_BACKEND, isComputerUseBackend, isComputerUseBrowser, mergeGuestAllowExe, normalizeGuestAppName, type ComputerUseBackend, type ComputerUseBrowser } from "./computer-use.ts";
import { isThinkingLevel, type ThinkingLevel } from "./thinking.ts";
import { MEMORY_VECTOR_MODELS, type MemoryVectorSettings } from "./memory.ts";
import { isDocxTemplateMode, type DocxTemplateMode } from "./docx-export.ts";
import { isPersonName } from "./remote-setup.ts";

/**
 * 主题偏好。"system" 是真正的默认，不是「light 的别名」：
 * 用户没表态时应用要跟着系统深浅走。system 的深色落点是 **"black"**（玄 Onyx，
 * 2026-09-03 用户指定、2026-09-30 换血后沿用）；两个暗档都是手动档。
 *
 * 暗色两档（2026-09-30 换血，色值取自 DeepSeek Harness 与 ZCode 的安装包实测，
 * 层次与理由见 tokens/colors.css 头注释）：**"graphite"**（黛 Slate，蓝灰、收敛）与
 * **"black"**（玄 Onyx，纯灰、外壳亮堂）。**档位 id 沿用旧名不动**——它们是 settings/IPC
 * 契约，换的只是显示名（`themes` 在 messages-*.ts）。第三档 "dark"（Warm 微暖）
 * 2026-09-27 退役，存量设置迁移到 graphite（`parseTheme`）。
 */
export const THEME_PREFERENCES = ["system", "light", "graphite", "black"] as const;
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

/** 界面语言。缺席 = "en"（语言设置落地之前的默认） */
export const LANGUAGES = ["en", "zh"] as const;
export type Language = (typeof LANGUAGES)[number];

/**
 * 实际生效的语言：跟设置走。**渲染层（文案表、`<html lang>`）与主进程
 * （commit / PR 署名）都走这一条**——两边各判一次的话，界面是中文、署名是英文。
 */
export function effectiveLanguage(language: Language | undefined): Language {
  return language ?? "en";
}

/**
 * 右抽屉的记忆。**开关不记**：每次启动默认收起（2026-09-12 wafo 裁决，
 * 设计系统 closed by default 按字面执行）；只有宽度和停靠的记忆值得跨启动。
 * - `width`：抽屉宽度，px。钳制与重置在渲染层（drawer-state.ts），这里只存干净值。
 * - `docked`：抽屉标签条里开着的 task id，按标签顺序。启动时逐条恢复，
 *   已删除的会话静默丢弃——不弹错、不占位。**没发过首条消息的新任务占位不落盘**
   （它还不是 task，没有 id 可记）。
 */
export interface DrawerSettings {
  width: number;
  docked: string[];
}

/**
 * 自动压缩偏好（A-1）。**剩余百分制**：pi 在「上下文用量 > 窗口 − reserveTokens」
 * 时触发折叠，reserveTokens = contextWindow × reservePercent / 100——不同模型的
 * 窗口差 10 倍，百分比换个模型不失义。pi 出厂的绝对阈值（window − 16384）对
 * ≤16k 窗口的模型是非正数（第一轮聊完就压、保留量又大于整个窗口），百分制顺手
 * 修掉这个退化。换算与钳制在 src/agent（runtime 开轮时按本轮模型的窗口算）。
 *
 * - `enabled: false` = 关闭自动压缩，只认手动 `/compact`（手动压缩不走阈值，不受影响）。
 * - 保留量（pi 的 keepRecentTokens）**不暴露**：它与 reservePercent 耦合（两个旋钮
 *   互相牵制），内部按窗口钳制——min(2 万, 窗口的 25%)。
 */
export interface CompactionSetting {
  /** 触发阈值 = 剩余窗口的百分比；合法区间 [5, 50] 的数，坏值回 20 */
  reservePercent: number;
  /** 自动压缩开关；关闭后只认手动 `/compact` */
  enabled: boolean;
}

export const COMPACTION_DEFAULT: CompactionSetting = { reservePercent: 20, enabled: true };

/** reservePercent 的合法区间（解析钳制与设置面选项共用同一对数字）。 */
export const COMPACTION_PERCENT = { min: 5, max: 50 } as const;

/**
 * 上次使用的模型（A-0 复验 bug A：重启后 composer 忘了上次的选择）。
 * 会话各自的模型记在各条 meta 与内存 Map；这里是新会话槽的启动恢复点。
 * 缺席 = 第一个可用模型。旧版本在这里存过的权限档（mode）不再读。
 */
export interface LastUsedIntent {
  providerId?: string;
  modelId?: string;
  // 思考档**不在这里**（wafo 2026-09-23）：彻底重启才落回模型的默认档，没重启就
  // 记住用户上一次手选——那份记忆只活在 renderer 内存里，跨重启持久化正是要去掉的行为。
  // 默认档见 model-defaults 的 `defaultThinkingLevel`。
}

/**
 * 给家务活用的模型（起名、迁移的随手一句检查……）。这些是一次次的
 * 小调用，用不着主力模型——指一个小而快的，来得更快也更便宜，后面还会让它
 * 承担更多家务。两个 id 必须成对：光有 modelId 无法定位到哪家的密钥。
 */
export interface ModelPair {
  providerId: string;
  modelId: string;
}

/**
 * `lastUsed` 里的两个 id 都在才算一个模型（它逐字段可选，存半截的定位不到哪家的密钥）。
 * 「生成形象」主进程兑底时拿它当会话栏的模型：面板没带型号，主进程读得到的只有这一对。
 */
export function lastUsedPair(settings: Pick<AppSettings, "lastUsed">): ModelPair | undefined {
  const last = settings.lastUsed;
  return last?.providerId !== undefined && last.modelId !== undefined ? { providerId: last.providerId, modelId: last.modelId } : undefined;
}

/**
 * 「生成形象」用哪个模型（星系设计面板 › 形象一节的模型菜单）。三种取法：
 * - **缺席 = 跟会话栏**：用输入框此刻的模型（主进程兑底时读 `lastUsed`）。默认值不是子会话模型——
 *   2026-11-25 用户在会话栏换了两次模型，出图两次都是子会话默认的那一家（「我一开始以为是用 session 栏的模型」）；
 * - `"sub_session"` = 走子会话默认模型那条链路（`subSessionModel`；它被关 / 被删 / 没设时退回会话栏）；
 * - 一对 { providerId, modelId } = 面板里挑定的型号（有人会特地换一个更会画的模型来出图）。
 * 思考档不在这里（同 lastUsed）：跟型号的默认档走；落的是子会话默认模型时沿 `subSessionThinking`。
 */
export type AvatarModelChoice = ModelPair | "sub_session";

/**
 * 实验功能的档位 id（2026-10-12 起逐项开关）。**唯一来源在这里**：设置键
 * `experimentalFeatures` 按它记账，renderer 的 `experimental-features.ts` 清单与
 * 各消费点的 `useExperimentalFeature(id)` 都从这里取类型。新功能挂进实验区 =
 * 这里加一个 id + 清单加一项；转正 = 两侧一起删（消费点的门同时拆）。
 */
export const EXPERIMENTAL_FEATURE_IDS = ["intent-system", "computer-use"] as const;
export type ExperimentalFeatureId = (typeof EXPERIMENTAL_FEATURE_IDS)[number];

export const FEATURE_IDS = [
  "memory",
  "automation",
  "sub-sessions",
  "paper",
  "docs-slides",
  "office",
  "terminal",
  "browser",
  "skills-plugins",
  "interconnect",
  "external-sessions",
] as const;
export type FeatureId = (typeof FEATURE_IDS)[number];

export function featureOn(settings: Pick<AppSettings, "features"> | undefined, id: FeatureId): boolean {
  return settings?.features?.[id] !== false;
}

export function featuresOff(settings: Pick<AppSettings, "features"> | undefined): FeatureId[] {
  return FEATURE_IDS.filter((id) => !featureOn(settings, id));
}

/**
 * 意图系统（实验）的设置面。**只在实验开关 `intent-system` 打开时生效**——关着时
 * 整条链路不碰：不连服务、不拦消息、不出任何 UI（B0 纪律）。字段全部可选，
 * 缺席走 DEFAULT_INTENT_SETTINGS；只存用户动过的那几样，连接状态不落盘
 * （它是每次探活的结果，不是偏好）。
 */
export interface IntentSettings {
  /** intent-lab 服务地址（本机另一进程；Orbita 不负责拉起它） */
  baseUrl?: string;
  /** 新会话的意图召回默认开（缺省 true：开了实验功能就是要用）；单会话可随时关 */
  newSessionOn?: boolean;
  /** 召回管线渠道（缺省 proma）：Proma 服务端或 DeepSeek 官方（花用户自己的 key） */
  channel?: "proma" | "deepseek";
}

export const DEFAULT_INTENT_BASE_URL = "http://127.0.0.1:8723";

/** 坏值回退后的生效值（消费侧都从这取，不各自猜缺省）。 */
export function effectiveIntentSettings(
  settings: IntentSettings | undefined,
): Required<Pick<IntentSettings, "baseUrl" | "newSessionOn" | "channel">> {
  const baseUrl =
    typeof settings?.baseUrl === "string" && /^https?:\/\//.test(settings.baseUrl)
      ? settings.baseUrl.replace(/\/+$/, "")
    : DEFAULT_INTENT_BASE_URL;
  return {
    baseUrl,
    newSessionOn: settings?.newSessionOn !== false,
    channel: settings?.channel === "deepseek" ? "deepseek" : "proma",
  };
}

/** 设置解析里的 intent 子对象：逐字段校验，坏值丢掉（缺席 = 全走缺省）。 */
export function parseIntentSettings(raw: unknown): IntentSettings | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  const out: IntentSettings = {};
  if (typeof v["baseUrl"] === "string" && /^https?:\/\//.test(v["baseUrl"] as string)) {
    out.baseUrl = (v["baseUrl"] as string).replace(/\/+$/, "");
  }
  if (typeof v["newSessionOn"] === "boolean") out.newSessionOn = v["newSessionOn"];
  if (v["channel"] === "proma" || v["channel"] === "deepseek") out.channel = v["channel"];
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 电脑使用（沙箱）的设置子对象。**只在实验开关 `computer-use` 打开时有界面**；
 * 解析与缺省见 `parseComputerUse` / `effectiveAllowNetwork` / `effectiveGuestBrowser`。
 *
 * 现在有三项，**每一项都可以单独写**：`SettingsStore.write` 对 computerUse 做按键合并
 *（同 drawer / lastUsed）——设置页只发自己改的那个键，手写的其它键不会被冲掉。
 */
export interface ComputerUseSettings {
  /**
   * 沙箱是否允许出网。**缺席 = 允许**：老 settings.json 没这个键，行为与开关做出来之前一模一样
   * （网页自动化是 computer use 的主场景，默认关会让功能看起来坏了）。
   * 关掉 = .wsb 的 `<Networking>Disable</Networking>`，沙箱只能做本地桌面自动化。
   * 改动**下次启动沙箱时才生效**：.wsb 只在 start() 里渲染一次，运行中的 VM 不重启不改配置。
   *
   * **可选**：加了 `allowedApps` 之后，只写白名单的补丁不该被迫顺手写一个出网值；缺席时
   * `effectiveAllowNetwork` 按缺省（允许）兜底，与老文件的语义一字不变。
   */
  allowNetwork?: boolean;
  /**
   * 应用级准入的 exe 白名单（追加在内置默认 msedge.exe 之上）。缺省 / 空表 = 只认 Edge——
   * 空白名单就是出厂状态，不需要写入任何东西。
   *
   * 用途见 shared/computer-use.ts 的 `COMPUTER_USE_ADMISSION_VERDICTS`：桥在 guest 里判
   * 「这一下打的是不是我们自己起的进程」，不在树里但 exe 在这张表里也算放行。本轮是
   * **观察模式**：既不在树里也不在白名单里时仍不拒，只把 `admission:"bypassed"` 写进回执
   * 与 bridge.log——先把模型实际点的 exe 量清楚，再决定要不要拒。
   *
   * 本 PR 不提供设置页入口（默认值就能跑）：想加就手改 settings.json，下一条输入命令即生效
   * （控制器每条做准入判定的命令现读一次设置）。
   */
  allowedApps?: string[];
  /**
   * 沙箱里用哪个浏览器（`edge` / `chrome` / `brave` / `chromium` / `auto`）。缺席 = `edge`
   * （沙箱预装、零准备成本，实测数字见 shared/computer-use.ts 的 COMPUTER_USE_BROWSER_CHOICES）。
   *
   * Chrome / Brave / Chromium **不在沙箱镜像里**：得用户自己映射或拷进去。没放进去时桥
   * 回退 Edge，并在回执里标 `browserFallbackFrom`——所以选错不是静默的。
   * 改了下一次 `cdp-start` 就生效（不写 .wsb、不用重启沙箱），但**已经在跑的浏览器**不换。
   *
   * 不认识的字符串落回 `edge` 并留一行日志：手改错的 json 不该把整个功能挡住。
   */
  browser?: ComputerUseBrowser;
  /**
   * 用哪个隔离桌面（`wsb` = L2 Windows Sandbox，`isolation-session` = L2b 多会话隔离）。
   * 缺席 = `wsb`：P2 是**可选升级**，不是默认路径（它没有真实指针，像素工具整组降级）。
   *
   * 改这个值**不会**重启正在跑的会话：下一次「启动」才按新档位起。档位切了之后老的那只
   * 必须自己 stop（不同后端各自一个单例，启动其中一个时先把另一个停掉——接线在运行时门面里）。
   */
  backend?: ComputerUseBackend;
}

/**
 * 沙箱出网的生效值：只认布尔，缺席 / 坏值都按缺省（`COMPUTER_USE_DEFAULT_ALLOW_NETWORK`）。
 * **兜底走 shared 的常量，不写 true**：主进程控制器与渲染层读的是同一个源，
 * 改默认只改那一处（否则三处各自硬编码，行为今天对、将来会漂）。
 */
export function effectiveAllowNetwork(settings: { computerUse?: ComputerUseSettings } | undefined): boolean {
  return settings?.computerUse?.allowNetwork ?? COMPUTER_USE_DEFAULT_ALLOW_NETWORK;
}

/**
 * 下发给 guest 桥的准入白名单（内置四个浏览器 exe ∪ 设置里的 allowedApps，已规范化去重）。
 * 与 `effectiveAllowNetwork` 同一个位置、同一条纪律：消费侧不各自拼默认值。
 */
export function effectiveGuestAllowExe(
  settings: { computerUse?: ComputerUseSettings } | undefined,
): string[] {
  return mergeGuestAllowExe(settings?.computerUse?.allowedApps);
}

/**
 * 沙箱浏览器的生效值：缺席 / 坏值都按缺省（`COMPUTER_USE_DEFAULT_BROWSER` = edge）。
 * 与 `effectiveAllowNetwork` 同一条纪律：兜底走 shared 的常量，消费侧不写死。
 */
export function effectiveGuestBrowser(
  settings: { computerUse?: ComputerUseSettings } | undefined,
): ComputerUseBrowser {
  return settings?.computerUse?.browser ?? COMPUTER_USE_DEFAULT_BROWSER;
}

/**
 * 用哪个隔离桌面。缺席 / 坏值都按缺省（`COMPUTER_USE_DEFAULT_BACKEND` = wsb）。
 * 与 `effectiveAllowNetwork` 同一条纪律：兜底走 shared 的常量。
 */
export function effectiveComputerUseBackend(
  settings: { computerUse?: ComputerUseSettings } | undefined,
): ComputerUseBackend {
  // 比另外两个 effective* 多一道校验：未知值如果溜进运行时门面，`controllerOf` 会把它
  // 当成 L2b（三元表达式的 else 支）——用户手改错一个字母就换了一个隔离边界。
  const raw = settings?.computerUse?.backend;
  return isComputerUseBackend(raw) ? raw : COMPUTER_USE_DEFAULT_BACKEND;
}

/**
 * computerUse 子对象的解析：`allowNetwork` 只认布尔，`allowedApps` 只认能规范化的 exe 名字，
 * `browser` 只认五个选项（上级未知的字符串落回 edge 并留一行日志）。
 * 两样都没给出可用的值时返回 undefined（整段缺席 / 全是坏值 = 没设置）。
 *
 * `allowNetwork` 缺席是**允许**（老文件没有这个键）；`allowedApps` 缺席 = 只用内置默认；
 * `browser` 缺席 = edge。
 * 手改出来的 `"false"` / 数字一律当作没设置——与其它字段同一条纪律，不落假值到盘上。
 */
export function parseComputerUse(raw: unknown): ComputerUseSettings | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as { allowNetwork?: unknown; allowedApps?: unknown; browser?: unknown; backend?: unknown };
  const allowedApps = parseAllowedApps(record.allowedApps);
  const browser = parseComputerUseBrowser(record.browser);
  const backend = parseComputerUseBackend(record.backend);
  const hasNetwork = typeof record.allowNetwork === "boolean";
  if (!hasNetwork && allowedApps === undefined && browser === undefined && backend === undefined) return undefined;
  return {
    ...(hasNetwork ? { allowNetwork: record.allowNetwork as boolean } : {}),
    ...(allowedApps === undefined ? {} : { allowedApps }),
    ...(browser === undefined ? {} : { browser }),
    ...(backend === undefined ? {} : { backend }),
  };
}

/**
 * 隔离档位的解析。**只认两个合法值**，其它一律当作没设过（不落假值）：
 * 与 `parseComputerUseBrowser` 不同，这里**没有“就近归一”的地方**——`wsb` / `isolation-session`
 * 是两个真正不同的隔离边界，猜错一个就把用户放进了他没选的档位。跳过不回退成默认值，
 * 让 `effectiveComputerUseBackend` 在实际使用时兜（老文件语义不变）。
 */
function parseComputerUseBackend(raw: unknown): ComputerUseBackend | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (isComputerUseBackend(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (isComputerUseBackend(trimmed)) return trimmed;
    console.warn(`[settings] computerUse.backend 的值「${raw}」不认识，按 ${COMPUTER_USE_DEFAULT_BACKEND} 处理`);
  }
  return undefined;
}

/**
 * 浏览器选项的解析。**宽进严出**：
 *   - 五个合法值 → 原样保留；
 *   - 其它**字符串**（手改成 "Chrome" 大小写 / "firefox" / 一条路径）→ 落回 edge + 一行日志。
 *     宁可丢掉用户的选择也不让一个拼写错把整条 CDP 通道变成“起不来”，日志里能看见；
 *   - 非字符串 / 缺席 → undefined（没设过）。
 */
function parseComputerUseBrowser(raw: unknown): ComputerUseBrowser | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (isComputerUseBrowser(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (isComputerUseBrowser(trimmed)) return trimmed;
    console.warn(
      `[settings] computerUse.browser 的值「${raw}」不认识，按 ${COMPUTER_USE_DEFAULT_BROWSER} 处理` +
        `（可选：${COMPUTER_USE_BROWSER_CHOICES.join(" / ")}）`,
    );
    return COMPUTER_USE_DEFAULT_BROWSER;
  }
  return undefined;
}

/** exe 名单：逐项规范化，坏值丢掉，按规范化后的名字去重；空表返回 undefined（不落空数组） */
function parseAllowedApps(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const name = normalizeGuestAppName(entry);
    if (name !== null && !out.includes(name)) out.push(name);
  }
  return out.length === 0 ? undefined : out;
}

/** 星云摆放偏好：钉在哪天（本地日期键 YYYY-MM-DD）、收没收起 */
export interface UsagePetPref {
  pinnedDate?: string;
  hidden?: true;
}

/** 侧栏里互联的两种排法，见 AppSettings.sidebarInterconnect */
export const SIDEBAR_INTERCONNECT_LAYOUTS = ["together", "apart"] as const;
export type SidebarInterconnectLayout = (typeof SIDEBAR_INTERCONNECT_LAYOUTS)[number];
export const SIDEBAR_INTERCONNECT_DEFAULT: SidebarInterconnectLayout = "apart";
export const isSidebarInterconnectLayout = (value: unknown): value is SidebarInterconnectLayout =>
  value === "together" || value === "apart";

/** 缺席与坏值都按默认（分开看） */
export function sidebarInterconnectOf(settings: Pick<AppSettings, "sidebarInterconnect">): SidebarInterconnectLayout {
  return settings.sidebarInterconnect ?? SIDEBAR_INTERCONNECT_DEFAULT;
}

/** 过程显示的三档，见 AppSettings.processView */
export type ProcessView = "chapters" | "flat" | "steps";

/** processView 的读时兼容：新三档原样；旧 "turn" 按旧 processLayout 映射到前两档；旧 "steps" 原样；只有旧 processLayout（缺 processView）也按它认 */
export function parseProcessView(view: unknown, legacyLayout: unknown): ProcessView | undefined {
  if (view === "chapters" || view === "flat" || view === "steps") return view;
  if (view === "turn") return legacyLayout === "flat" ? "flat" : "chapters";
  if (view === undefined && legacyLayout === "flat") return "flat";
  return undefined;
}

export interface AppSettings {
  theme: ThemePreference;
  /**
   * 界面语言偏好。缺席 = "en"。
   */
  language?: Language;
  /**
   * 右侧分屏面板的宽度（4-0 拖宽）。缺席 = 默认 320。**这里只做 ≥200 的硬校验**：
   * 合法上界依赖当前 pane 宽度（见 clampRightPanelWidth），落盘的值换个显示器就可能
   * 越界，所以真正的夹取在渲染层每次渲染时做，存储层只拦「把面板拖成一条线」的坏值。
   * 拖动中不落盘，松手才写（避免写风暴）。
   */
  rightPanelWidth?: number;
  /**
   * 右栏显示「文档」「演示文稿」时的宽度（这两个是写东西的主工作面，默认占 pane 的大半，
   * 与其它右栏页分开记）。缺席 = 按 pane 宽度的比例现算；校验口径同 rightPanelWidth。
   */
  docPanelWidth?: number;
  /**
   * 左侧栏的宽度。缺席 = 默认 288（设计系统的出厂尺寸）；**固定像素区间 240–400**，
   * 越界或非数直接丢掉——左栏与「chat 的 1/3–2/3」无关（2026-09-22 wafo 澄清：
   * 那条比例规则说的是 chat 被一分为二的左右，即 chat 主区与右栏）。
   * 拖动中不落盘，松手才写。
   */
  sidebarWidth?: number;
  /**
   * 论文工作台并排（源码 ↔ PDF）的宽度比例：**左块（源码）占面板的比例**。
   * 0.2–0.8，缺席 = 0.5。存比例不存像素——面板宽随布局 / 窗口变化，像素值换个
   * 窗口就不再是用户要的那个比例。每侧的最小宽（源码 320 / PDF 280）由渲染层
   * 按当前面板宽夹取，存储层只拦明显越界的坏值。
   */
  paperPdfRatio?: number;
  /**
   * 布局 B「稿件为主」里对话栏的宽度（px），缺席 = PAPER_CHAT_WIDTH（340）。
   * **真正的上限是动态的**：容器宽的一半（见 split-limits.ts 的 clampPaperChatWidth），
   * 存储层只做 280 的下界与 4096 的硬上界——换个窄窗口打开时渲染层会按当前容器再夹一次。
   * 只在这个布局生效；布局 A 的对话栏仍然吃满主区。
   */
  paperChatWidth?: number;
  /**
   * 问题抽屉被拖出来的高度（px）。**缺席 = 按内容自适应**（现状），不给默认值——
   * 大多数时候抽屉只有一行或几行，写死一个高度反而更差。
   * 下界 96（一行头部 + 一条问题）；上界在这里只做硬校验（2400），真正的
   * 「不超过视口 70%」由渲染层按当前窗口高夹取。
   */
  latexProblemsHeight?: number;
  /** `.pptx` 大纲页列表的宽度（px）：140–360，缺席 = 184。容器 <420 时布局转上下，不生效。 */
  pptxPagesWidth?: number;
  /**
   * 星系的相机俯角（度，设置 › 外观 › 星系倾角）：单智能体首页、编排 New Task 页、右栏星系图、设计面板的轨道预览同一个值
   * （2026-11-24 用户：「可以多给我几种倾斜角度的星系吗，我来选一个舒服的，或者我们也可以直接 provide 这个 option」）。
   * 只认 GALAXY_TILT 区间内、步长整数倍的值，别的丢掉；缺席 = GALAXY_TILT.default
   */
  galaxyTilt?: number;
  /**
   * 星系的方位角（度，0–359 整数，转台：绕竖直的 z 轴转）：星系空白处左右拖动 / 左右方向键改，四处星系同一个值。
   * 全局存、不按工作区存：它与倾角是同一个「从哪个方向看星系」，用户要的是四处一致（2026-11-24）。缺席 = 0
   */
  galaxyAzimuth?: number;
  /** 左右拖动旋转星系（转台）：缺席 = 开；关掉后左右拖动与左右方向键不改方位角，只能上下改倾角 */
  galaxyTurntable?: boolean;
  /**
   * 离电时省电（设置 › 外观）：缺席 = 开。开着时用电池就进省电档——星系停转、碎石带隐藏、眼睛不跟指针；插上电恢复。
   * （2026-11-24 用户：「能离电就默认关掉吗？」）
   */
  galaxyBatterySaver?: boolean;
  /** 「已切到省电」那条轻提示出过了（只提示一次） */
  galaxyBatteryNoticeSeen?: boolean;
  /**
   * 星系缩放（倍，GALAXY_ZOOM 区间，两位小数）：星系上滚轮 / 双指缩放，与倾角、方位一起全局存。缺席 = 1。
   * 平移（以指针为中心缩放带出来的）不存：它按像素算，换一块画布就没意义；重开回到主星居中
   */
  galaxyZoom?: number;
  /**
   * 碎石密度（设置 › 外观）：星系碎石带里普通会话画多少——全部 / 一半 / 十分之一 / 不显示。显示越多越耗电
   * （2026-11-24 用户：「session 太多了，有太多粒子要计算……这个可能得是可以调的」）。缺席 = 一半
   */
  galaxyDustDensity?: GalaxyDustDensity;
  drawer: DrawerSettings;
  /**
   * 自动压缩偏好（A-1）。缺席 = COMPACTION_DEFAULT（主进程装配开轮命令时兜底）。
   * 改动**下一轮对话即生效**：pi 的压缩判定每次现读设置，runtime 每轮重新覆盖。
   */
  compaction?: CompactionSetting;
  /**
   * 大段粘贴是否收成句中胶囊（方案 C）。**缺席 = 收起**（现状）：超过阈值的粘贴在
   * 光标处收成一颗「[粘贴 N · M 行]」胶囊，点开铺底色展开可编辑，发送时全文内联
   * 进消息（位置保留）。关掉则输入框不拦截——大段粘贴作为普通文字直接进输入框；
   * 转录里已发送消息的粘贴回显不受此开关影响（那已是既成消息）。
   * 只认布尔，同 gitAttribution 的纪律。
   */
  collapsePastedText?: boolean;
  /**
   * 回答里本地图的默认尺寸（2026-11-23）：右键一张图选「大图 / 小图」，选的这一次记下来，之后新出现的图按它画。
   * **缺席 = "large"**。已经画在屏幕上的图不跟着变（每张图挂载时读一次），免得右键一张、整页的图一起跳。
   */
  chatImageSize?: "large" | "small";
  /**
   * 后台会话跑完时响一声提示音（客舱呼唤铃）。**缺席 = 响**：这个提醒的价值就在于
   * 人不在跟前时也能知道，默认关等于没做。只管声音——侧栏未读底色与辅助对话旁的
   * 卡片不受它影响（静音的人同样需要知道任务完了）。只认布尔，同 gitAttribution。
   */
  completionSound?: boolean;
  /**
   * 「我」的名字：每台互联电脑起名时默认用它，改它时跟着它的那几台一起改（主进程 me-names.ts）。
   * 校验与每台上的名字同一条（personNameProblem）。缺席 = 还没有；渲染层不经 settings:set 写它
   */
  myName?: string;
  /**
   * 聊天里 agent 的思考与工具调用怎么显示（2026-10-30 两档，2026-11-22 扩成三档）。**缺席 = "chapters"**：
   * - "chapters"「按块」：一轮一行——干活时一块现场（走表 + 当前这一步，点开实时往下长），落定收成一行结论，
   *   展开后按旁白切成几段（features/chat/turn-process.ts）；
   * - "flat"「铺开」：同样一轮一行，展开后旁白一行、每一步一行平铺；
   * - "steps"「逐步铺开」：每次思考 / 工具调用各一行，活跃轮全铺开、落定按旁白收成几条 Worked（肖志芬的原设计，groupTurns）。
   * 旧设置读时兼容（parseSettings）：旧 "turn" 配旧 processLayout（缺席 / "chapters" → "chapters"，"flat" → "flat"），旧 "steps" 原样。其余值丢掉。
   */
  processView?: ProcessView;
  /**
   * 侧栏里互联的团队卡片怎么和本机的列表放：together = 团队卡片排在本机列表上面；apart = 列表顶上一个两段切换，
   * 一次只看本机或互联一边。**缺席 = apart**。只认这两个值，别的丢掉。互联关着、或一个团队都没有时两种都不起作用
   */
  sidebarInterconnect?: SidebarInterconnectLayout;
  /**
   * 自动化：**有任务在跑时阻止系统睡眠**。缺席 = 关。开着时主进程只在
   * 有自动化运行**正在执行**期间用 Electron 的 powerSaveBlocker（`prevent-app-suspension`）
   * 拦住系统挂起，运行全部结束就放开；屏幕照样可以关。这是应用自己的 API，不是 caffeinate / pmset。
   * 只认布尔，同 gitAttribution 的纪律。
   */
  automationKeepAwake?: boolean;
  /**
   * 新手引导看过了没有（2026-11-06）：**缺席 = 没看过**，窗口起来、设置读回后自动全屏弹一次；
   * 看完或跳过都写 true，之后不再自动弹（设置 › 通用里能再看一遍，不改这个键）。
   * 只认布尔，同 gitAttribution 的纪律。
   */
  onboardingSeen?: boolean;
  /**
   * 文档 / 演示文稿编辑面板的「纸面」：同一套结构与交互，只换样式变量（安静编辑台 / 印刷版式 /
   * 专注写作）。缺席 = quiet（守 design-system 的默认）。只认三个已知值，手改的乱值丢掉。
   */
  docPaper?: DocPaper;
  /**
   * 代用户提交时在 commit / PR 里留下 Orbita 标识。**缺席 = 开启**：默认署名，
   * 不想要的人关一次就够；默认关则绝大多数人不会知道有这件事。
   * 只认布尔——这个文件手改得到，`"yes"` 该被丢掉而不是当成真。
   * 改动下一轮对话即生效（主进程每轮现读，同 compaction）。
   */
  gitAttribution?: boolean;
  /**
   * 「先给我看计划」（2026-10-30）：agent 第一次写下一张新计划后先停下，等你点头再动手。
   * **缺席 = 关**：默认不拦，只有用户开了「先给我看计划」或 agent 带了具体问题（confirm）才停。
   * 只认布尔，同 gitAttribution 的纪律。改动下一轮对话即生效（主进程每轮现读）。
   */
  planFirst?: boolean;
  /** 用户希望回答怎样呈现（全局一层）。每条用户消息的 `<user_context>` 里带给模型；缺席 = 不带 */
  answerPreference?: string;
  /** 工作区自己的那一层，键 = 工作区 id；与全局同时发，冲突时工作区的说了算。按键合并写入，值为空串 = 删掉这一项 */
  workspaceAnswerPreferences?: Readonly<Record<string, string>>;
  /**
   * 家务活模型：给任务起名、迁移的「跳过随手一句」检查这类小活的专用模型。
   * **缺席 = 各自退回会话当时的模型**（起名）或置灰不可用（随手一句检查，
   * 状态行提醒去选）。主进程在发命令前把它解成带密钥的 provider 载荷；指的
   * provider 被删了不拦那件家务，退回会话模型。
   *
   * 由旧键 `titleModel`（只管起名的时代）平滑迁移：读取时 `choreModel` 缺席就
   * 读旧键，任何一次设置写入都会把旧键从盘上带走。
   */
  choreModel?: ModelPair;
  /**
   * 子会话（delegate）的默认模型。**缺席 = 同父**。优先级：delegate 参数 >
   * 这里 > 同父。形状同 choreModel（两 id 成对：光有 modelId 定位不到哪家的密钥）。
   */
  subSessionModel?: ModelPair;
  /** 「生成形象」用哪个模型（取法见 AvatarModelChoice）。**缺席 = 跟会话栏**。 */
  avatarModel?: AvatarModelChoice;
  /**
   * 子会话的思考档。**绑定 subSessionModel**（wafo 2026-09-23）：档位因模型而异，
   * 脱离模型单独存一档，派到不支持它的模型上就是一个假选项。所以：
   * - 没指定 subSessionModel（同父）时它没有意义，解析时丢掉——思考档跟父走；
   * - 指定了模型、这里缺席 = 那个模型的默认档（`defaultThinkingLevel`）。
   * delegate 参数显式给的档仍然最优先。
   */
  subSessionThinking?: ThinkingLevel;
  /**
   * 星标的模型（收藏）。**跟着用户走、不分会话**，所以落在设置里而不是会话元数据。
   *
   * 与会话的 `starred` 是两件东西：那个只是用户标记，不影响排序、也不筛选任何东西；
   * 这一个**会当过滤口径用**（模型卡片左栏第一格：只看星标）。
   * 存对子不存 modelId：光有 modelId 定位不到哪家的密钥（同 choreModel 的理由）。
   */
  starredModels?: ModelPair[];
  /** 上次使用的模型；缺席 = 应用默认。 */
  lastUsed?: LastUsedIntent;
  /** 电脑使用（沙箱）的设置。缺席 = 沙箱允许出网（见 ComputerUseSettings）。 */
  computerUse?: ComputerUseSettings;
  /**
   * 意图系统（实验功能 intent-system）的设置子对象。**只在实验开关打开时生效**；
   * 解析与缺省见 IntentSettings / effectiveIntentSettings。
   */
  intent?: IntentSettings;
  /**
   * 向量召回（记忆系统的一部分）：
   * 本地 llama-server + GGUF。缺席全默认（关）；只存用户动过的键，读侧并入
   * DEFAULT_MEMORY_VECTOR_SETTINGS（同 intent 的纪律）。
   */
  vector?: Partial<MemoryVectorSettings>;
  /**
   * 左下角星云的摆放（2026-10-12 用户：不加设置项，直接在左下角点）：点一格把星云钉在
   * 那天（按**日期**记，滑出 7 天窗口后自然回到今天），点星云把它收起、让出空间。
   * 缺席 = 跟着今天、显示着。设置页里不出现。
   */
  usagePet?: UsagePetPref;
  /**
   * 受管浏览器「你的」tab 的下载目录（绝对路径）。**缺席 = 系统下载文件夹**（主进程解析）。
   * 用户指定，agent 每轮被告知（TurnDirectories.browserDownloads）。
   */
  browserDownloadDir?: string;
  /**
   * 显式指定的 latexmk 可执行文件（绝对路径）。**缺席 = 只靠 PATH 与常见安装根探测**。
   *
   * 为什么需要它：TeX 装在非常规位置（自定目录 / 内网分发 / 多个发行版共存）时，
   * PATH 与常见根都会落空，而「指定位置」是未安装引导卡上的第三个动作。机器级
   * 而不是项目级：换项目不该重选一次编译器。只接受**绝对路径**（相对路径会随 cwd 漂）；
   * 坏的路径不会把编译变成死路，probe 验不活会回退到 PATH（见 probe.ts）。
   */
  latexmkPath?: string;
  /**
   * 显式指定的 OfficeCLI 可执行文件（绝对路径）。**缺席 = 设置没指 → 环境变量
   * ORBITA_OFFICECLI → 随包资源 → 开发态 build/bin → 常见安装目录**（顺序见
   * main/office/cli.ts）。同 latexmkPath：只认绝对路径；验不过就继续往下找，不会让
   * Office 渲染变成死路。设置页只有一个状态行与这个路径输入框。
   */
  officeCliPath?: string;
  /**
   * Word 导出用的 pandoc 可执行文件（绝对路径）。**缺席 = 只靠 PATH 与常见安装根探测**。
   * 与 latexmkPath 同一条纪律：机器级、只认绝对路径、坏的路径不把导出变成死路
   * （probe 验不活会回退到 PATH）。
   */
  pandocPath?: string;
  /**
   * Word 导出的模板来源：`default`（内置，pandoc reference.docx + 中文字体）、
   * `project`（源文件旁边的 template.docx）、`custom`（docxTemplatePath）。
   * 缺席 = default。
   */
  docxTemplateMode?: DocxTemplateMode;
  /**
   * 学校 / 期刊模板 .docx 的绝对路径（`docxTemplateMode === "custom"` 时用）。
   * 机器级：同一所学校的所有论文共用一个模板。配了但文件不在时导出**报错而不是
   * 静默回落内置模板**——用户以为在用学校模板、实际没有，是最坏的一种「成功」。
   */
  docxTemplatePath?: string;
  /**
   * 设置 › 模型服务这一页的界面记忆：卡片尺寸、「仅显示已添加」、价格 · 能力图停在哪个分类，
   * 放在一个对象里管（用户 2026-10-25）。缺席 = 全部默认。store 写入时按键合并一层（同 drawer），
   * 页面上每个开关只发自己那个键。
   */
  providersPage?: ProvidersPageSettings;
  /**
   * 设置 › 插件这一页的界面记忆：卡片尺寸、「仅显示已启用」（用户 2026-11-05：学模型服务页的大 / 小卡，
   * 状态切页 / 重载后保持）。缺席 = 全部默认。store 写入时按键合并一层，同 providersPage。
   */
  pluginsPage?: PluginsPageSettings;
  /**
   * 全局周看板一屏显示几天（用户 2026-11-05：「如果是一格的话，就显示 5 天……右上角可以让他选择显示三天，
   * 还是五天，还是七天」）。**缺席 = 5**（BOARD_DAYS_DEFAULT）；只认 3 / 5 / 7，其余丢掉。
   */
  boardDays?: BoardDays;
  /**
   * 侧栏顶部「聊天探索 / 智能体任务 / 编排」切换停在哪一格（运行时仍一套内核，产品上三种形态有入口可切）。
   * 缺席 = 智能体任务（升级后行为与此前完全一致）；只认 APP_MODES 里的值，别的值丢掉。
   */
  appMode?: AppMode;
  /**
   * 编排右栏「编排」面板停在哪种视图（2026-11-24）：树状图 / 星系图 / 协作图，同一份数据三种看法。
   * 缺席 = 树状图（窄右栏也看得清）；只认三个值。
   */
  orchestraView?: OrchestraView;
  /**
   * 每个工作区主智能体的「常驻对话」指针（2026-11-24 用户：入口页发送时可选「继续和主智能体聊」，进的是这个工作区
   * 主智能体那条持久化的会话）。键 = 工作区 id，值 = 会话 id；首次选「常驻对话」发出时建，之后每次都进同一条。
   * **放设置里、不写会话 meta**：它是工作区的属性，不是那条会话的；指向的会话被删 / 归档 / 移出工作区时由读的一方
   * 当作没有、重建一条并提示（不在这里清）。按工作区键合并写入（SettingsStore.write），记一个不抹掉别的。
   * 顶替：旧内核没有常驻主智能体，先拿一条普通会话（照常自动压缩）当它；迁 pi-durable 后由内核的常驻 agent 接管。
   */
  orchestraMain?: Readonly<Record<string, string>>;
  /**
   * 入口页「发到哪」的上次选择，按工作区记（同 orchestraMain 按键合并写入）：new = 新开专门的会话，
   * main = 继续和主智能体的常驻对话聊。缺席 = new（见 ORCHESTRA_ENTRY_DEFAULT）。
   */
  orchestraEntry?: Readonly<Record<string, OrchestraEntry>>;
  /**
   * 左栏会话列表的「时间范围」筛选（用户 2026-11-07：「会话生命周期如果可以有一个用最近一天、
   * 最近三天、最近五天、最近七天来筛选要显示的会话就好了」）：只列最后活动（updatedAt）落在
   * 最近 N 天内的会话。**缺席 = 不限**（打开后行为与此前完全一致）；只认 1 / 3 / 5 / 7，其余丢掉。
   * 选「不限」靠补丁里发 null 清除（见 SettingsPatch）。
   */
  sidebarAgeDays?: SidebarAgeDays;
  /**
   * 实验功能的逐项开关（2026-10-12 用户裁决：每个 feature 自己的 switch，不再设总开关）。
   * **缺省全部关闭**：缺席的键 = 这一项关着；开过的项写 true、关掉写 false
   * （逐项记账，不是只有「开」才落盘）。全关 / 空表不落这个键。关着只藏入口
   * 不动数据——已存的主题照常应用、已星标的会话原样在盘上，
   * 开了就回来。
   *
   * 各项的语义：
   * - `computer-use`：设置里的「电脑使用」页——能力检测、沙箱启停与手动「看一眼」。
   *   关着只藏入口：不占侧栏一格，页面也进不去；沙箱进程不在其管控下常驻，
   *   开了入口就回来。
   *
   * 下架的项（2026-10-23 输入框黑洞 / 俄罗斯方块，用户：「composer 的交互还不完善的
   * 基础上，暂时先下架华而不实的交互功能」）：id 从表里删掉即可——盘上残留的
   * `composer-blackhole` / `composer-tetris` 与更早的 `composerBlackhole` 不在表里，
   * 解析时直接丢，下一次写入从盘上带走。2026-11-24 删除的 `paper-themes` 与旧总开关
   * `experimental` 也同样忽略，不影响其它仍在表的实验项。
   *
   * 转正的项同理（2026-10-24 会话生命周期转正，入口常驻；2026-11-22 PDF 引用转正，
   * cite_pdf 常注册、PDF 预览与引用编号常开）：盘上残留的 `session-lifecycle` /
   * `pdf-citations` 不在表里，解析时丢掉，开着关着都不再有任何效果。
   */
  experimentalFeatures?: Partial<Record<ExperimentalFeatureId, boolean>>;
  features?: Partial<Record<FeatureId, boolean>>;
}

/** 卡片墙的尺寸：模型服务页与插件页共用（同一套大 / 小卡） */
export type CardSize = "large" | "small";

/** 设置 › 模型服务这一页的界面记忆（AppSettings.providersPage）；每个键缺席都是默认值 */
export interface ProvidersPageSettings {
  /**
   * 厂商卡片尺寸。缺席 = large。加的服务商多了卡片墙会很长，small 只留 logo、名字与角标。
   * 2026-10-25 之前存在顶层 `providerCardSize`，读的时候迁过来（parseSettings）。
   */
  cardSize?: CardSize;
  /** 卡片墙只显示已添加的服务商。缺席 = 全部显示 */
  onlyAdded?: boolean;
  /**
   * 价格 · 能力图停在哪个分类。缺席 = Agent 综合。用户 2026-10-25：离开再回来又回到「Agent 综合」，
   * 偏偏这一类很多型号没分数——切到哪类就记住哪类。
   */
  chartCategory?: PriceChartCategory;
}

/** 周看板一屏显示的天数档位与默认（缺席 = 5）。 */
export const BOARD_DAYS_CHOICES = [3, 5, 7] as const;
export type BoardDays = (typeof BOARD_DAYS_CHOICES)[number];
export const BOARD_DAYS_DEFAULT: BoardDays = 5;

/**
 * 应用形态：聊天探索（不属于工作区的对话：只读用户给的文件、用内置浏览器、写进这条聊天自己的文件夹）/ 智能体任务（工作区 → 会话树）/
 * 编排（工作区 = 一座星系，只和它的主智能体沟通）。顺序即侧栏顶部从左到右的顺序。缺席 = 智能体任务
 */
export const APP_MODES = ["chat", "agent", "orchestrate"] as const;
export type AppMode = (typeof APP_MODES)[number];
export const APP_MODE_DEFAULT: AppMode = "agent";

/** 只有编排靠子会话：子会话关着时编排退成智能体，聊天不受影响；盘上的 appMode 不改，子会话再打开，编排形态原样回来 */
export function effectiveAppMode(settings: Pick<AppSettings, "appMode" | "features">): AppMode {
  const mode = settings.appMode ?? APP_MODE_DEFAULT;
  return mode === "orchestrate" && !featureOn(settings, "sub-sessions") ? "agent" : mode;
}

export function isAppMode(value: unknown): value is AppMode {
  return (APP_MODES as readonly unknown[]).includes(value);
}

/** 编排面板的三种视图：树状图（层级）/ 星系图（每颗行星一个智能体）/ 协作图（有向、允许成环的交接图） */
export const ORCHESTRA_VIEWS = ["tree", "galaxy", "graph"] as const;
export type OrchestraView = (typeof ORCHESTRA_VIEWS)[number];
export const ORCHESTRA_VIEW_DEFAULT: OrchestraView = "tree";

export function isOrchestraView(value: unknown): value is OrchestraView {
  return (ORCHESTRA_VIEWS as readonly unknown[]).includes(value);
}

/**
 * 入口页发送的两种去处：new = 新开一条专门处理这件事的会话（不自动压缩，上下文干净）；
 * main = 接着和主智能体的常驻对话聊（持久化，照常自动压缩）。
 */
export const ORCHESTRA_ENTRIES = ["new", "main"] as const;
export type OrchestraEntry = (typeof ORCHESTRA_ENTRIES)[number];
/**
 * 默认 new：入口页原来每发一句就开一条新会话（Claude Projects 的「New session in X」也是这样），
 * 第一次看到二选一的人不选就和以前一样；不会把一件新事悄悄塞进一条已经很长的对话里。
 */
export const ORCHESTRA_ENTRY_DEFAULT: OrchestraEntry = "new";

export function isOrchestraEntry(value: unknown): value is OrchestraEntry {
  return (ORCHESTRA_ENTRIES as readonly unknown[]).includes(value);
}

/** 只留「非空字符串键 → 合法值」的项；一项都不剩就当没有（不落键） */
function parseKeyed<V>(value: unknown, valid: (item: unknown) => item is V): Record<string, V> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, V> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key !== "" && valid(item)) out[key] = item;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function isSessionId(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

export const ANSWER_PREFERENCE_MAX_LENGTH = 500;

/** 存的是原文（不 trim）：设置页逐字编辑，trim 会吃掉正在打的空格。只有全空白算没有 */
export function isAnswerPreference(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= ANSWER_PREFERENCE_MAX_LENGTH;
}

export interface AnswerPreferences {
  global?: string;
  workspace?: string;
}

/** 一轮要带的偏好：全局一层 + 会话所属工作区那一层；两层都没有时为 undefined（开轮命令不带这个键） */
export function answerPreferencesFor(
  settings: Pick<AppSettings, "answerPreference" | "workspaceAnswerPreferences">,
  workspaceId: string | null,
): AnswerPreferences | undefined {
  const global = settings.answerPreference;
  const workspace = workspaceId === null ? undefined : settings.workspaceAnswerPreferences?.[workspaceId];
  if (global === undefined && workspace === undefined) return undefined;
  return {
    ...(global === undefined ? {} : { global }),
    ...(workspace === undefined ? {} : { workspace }),
  };
}

/**
 * 一条会话这一轮实际用的压缩偏好：全局设置打底，会话自己关了自动压缩（meta.autoCompact === false，
 * 入口页「新开专门的会话」）就只认手动 `/compact`。阈值百分比照全局（手动压缩不看它，自动开回来时沿用）。
 */
export function sessionCompaction(global: CompactionSetting | undefined, autoCompact: boolean | undefined): CompactionSetting {
  const base = global ?? COMPACTION_DEFAULT;
  return autoCompact === false ? { ...base, enabled: false } : base;
}

/** 左栏时间范围筛选的可选天数（缺席 = 不限） */
export const SIDEBAR_AGE_CHOICES = [1, 3, 5, 7] as const;
export type SidebarAgeDays = (typeof SIDEBAR_AGE_CHOICES)[number];

export function isSidebarAgeDays(value: unknown): value is SidebarAgeDays {
  return (SIDEBAR_AGE_CHOICES as readonly unknown[]).includes(value);
}

export function isBoardDays(value: unknown): value is BoardDays {
  return (BOARD_DAYS_CHOICES as readonly unknown[]).includes(value);
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "system",
  drawer: { width: 320, docked: [] },
};

/**
 * 写入补丁：顶层按键覆盖，`drawer` 内部再按键合并（见 SettingsStore.write）。
 * 渲染层各处只发自己改的键——整块回写会带上闭包里的旧值，先后覆盖有竞态。
 */
export const DOC_PAPERS = ["quiet", "print", "focus"] as const;
export type DocPaper = (typeof DOC_PAPERS)[number];
export const isDocPaper = (value: unknown): value is DocPaper =>
  typeof value === "string" && (DOC_PAPERS as readonly string[]).includes(value);

export type SettingsPatch = Partial<
  Omit<
    AppSettings,
    "drawer" | "lastUsed" | "choreModel" | "subSessionModel" | "subSessionThinking" | "sidebarAgeDays" | "latexProblemsHeight" | "avatarModel" | "myName"
  >
> & {
  /** `null` = 清除，退回「不限」（同 choreModel：undefined 在补丁里是「没改」，选不回默认） */
  sidebarAgeDays?: SidebarAgeDays | null;
  /** `null` = 清除，抽屉回到按内容自适应（同 sidebarAgeDays 的 null 语义） */
  latexProblemsHeight?: number | null;
  drawer?: Partial<DrawerSettings>;
  lastUsed?: Partial<LastUsedIntent>;
  /**
   * `null` = 清除，退回「Same as session」。需要显式的 null 是因为 `undefined`
   * 在补丁语义里是「这个键没改」；两者不分的话用户就选不回默认。
   * store 的 `{...current, ...patch}` 经 parseSettings 自然丢掉 null。
   */
  choreModel?: ModelPair | null;
  /** 同 choreModel 的 null 语义：清除后退回「Same as parent」（子会话跟父会话的模型走） */
  subSessionModel?: ModelPair | null;
  /** 清除后退回所选子会话模型的默认档；subSessionModel 被清除时它随之失效（见 AppSettings） */
  subSessionThinking?: ThinkingLevel | null;
  /** 同 choreModel 的 null 语义：清除后退回「跟会话栏」（undefined 在补丁里是「这个键没改」，选不回默认） */
  avatarModel?: AvatarModelChoice | null;
};

/** 抽屉宽度的合法区间（与渲染层拖拽钳制同一对数字）。 */
export const DRAWER_WIDTH = { min: 280, max: 560, default: 320 } as const;

/** 右侧面板宽度的默认值（双击热区复位的目标，会再按当前 pane 夹一次）。 */
export const RIGHT_PANEL_WIDTH_DEFAULT = 320;

/**
 * 左侧栏宽度的合法区间与默认值（与拖拽热区的夹取同源）。
 * 下界 240：再窄会话标题就只剩几个字；上界 400：再宽就在抢对话面的地方。
 * **固定像素**：左栏不参与「chat 的 1/3–2/3」那条比例规则。
 */
export const SIDEBAR_WIDTH_MIN = 240;
export const SIDEBAR_WIDTH_MAX = 400;
export const SIDEBAR_WIDTH_DEFAULT = 288;

/**
 * 论文工作台三处拆分条的区间（与渲染层拖拽 / 键盘的夹取同源）。
 * - `PAPER_PDF_RATIO`：源码 ↔ PDF 的宽度**比例**（左块占整块面板的比例）；
 * - `PAPER_CHAT_WIDTH_RANGE`：布局 B 的对话栏宽（px，280 起；上限由容器宽的一半现算）；
 * - `PROBLEMS_HEIGHT`：问题抽屉高（px，上界 2400 只是存储层的硬校验，渲染层按 70vh 夹）；
 * - `PPTX_PAGES_WIDTH`：`.pptx` 大纲页列表宽（px）。
 */
export const PAPER_PDF_RATIO = { min: 0.2, max: 0.8, default: 0.5 } as const;
export const PAPER_CHAT_WIDTH_RANGE = { min: 280, max: 4096, default: 340 } as const;
export const PROBLEMS_HEIGHT = { min: 96, max: 2400 } as const;
export const PPTX_PAGES_WIDTH = { min: 140, max: 360, default: 184 } as const;

/**
 * 右栏宽度的硬地板（px）。小窗口保护：窗口再窄，右栏也不能收成一条看不出内容的缝。
 * 它会压过下面按比例算出的上限——挤到 chat 也比右栏消失好。
 */
const RIGHT_PANEL_WIDTH_FLOOR = 260;

/**
 * 把右栏宽度夹进合法区间。**区间是相对 pane 的比例，不是固定像素**——
 * 2026-09-22 wafo 裁决并于同日澄清：那条「1/3 与 2/3」说的是 **chat 主区与右栏**
 * 这一对（「我的 1/3 和 2/3 apply to chat 和右栏，和左栏没有关系。我说的左栏指的是
 * chat 被一分为二的左右」），左侧栏不在其内，仍走固定的 240–400。
 *
 * 设 P = `paneTotal` = chat 主区 + 右栏 的总宽（拖动中恒定：chat 主区是 flex:1，
 * 右栏拿多少它就让多少）。区间直接就是 **[P/3, 2P/3]**——这一对本身各占 pane 的
 * 三分之一到三分之二，不需要再换算。
 *
 * 地板与上限撞车（P 小到 2P/3 < 260）时**地板胜出**，见 RIGHT_PANEL_WIDTH_FLOOR。
 * `paneTotal` 量不到（元素未挂载，为 0 或非数）时只保地板——不拿一个假的 P 去夹。
 */
export function clampRightPanelWidth(width: number, paneTotal: number): number {
  const wanted = Number.isFinite(width) ? Math.round(width) : RIGHT_PANEL_WIDTH_FLOOR;
  if (!Number.isFinite(paneTotal) || paneTotal <= 0) {
    return Math.max(RIGHT_PANEL_WIDTH_FLOOR, wanted);
  }
  const floor = Math.max(RIGHT_PANEL_WIDTH_FLOOR, Math.round(paneTotal / 3));
  const ceiling = Math.round((paneTotal * 2) / 3);
  return Math.max(floor, Math.min(ceiling, wanted));
}


function isThemePreference(value: unknown): value is ThemePreference {
  return (THEME_PREFERENCES as readonly unknown[]).includes(value);
}

/**
 * 退役主题的读时迁移：`dark`（Warm）落到同为「不近黑暗档」的 graphite；
 * 2026-11-24 删除的纸面两档与它们的旧别名没有直接继任，跟其他坏值一样回
 * `DEFAULT_SETTINGS.theme`（system），继续跟随用户的系统深浅，不强行改成浅色。
 */
function parseTheme(value: unknown): ThemePreference {
  if (isThemePreference(value)) return value;
  if (value === "dark") return "graphite";
  return DEFAULT_SETTINGS.theme;
}

/** 设置 › 插件这一页的界面记忆（AppSettings.pluginsPage）；每个键缺席都是默认值 */
export interface PluginsPageSettings {
  /** 卡片尺寸。缺席 = large；只管设置页的全屏卡片墙，右栏单列版没有尺寸 */
  cardSize?: CardSize;
  /** 只显示已启用的插件。缺席 = 全部显示 */
  onlyEnabled?: boolean;
}

/** 只在区间内才认；钳制交给渲染层，这里不「猜」用户想要的宽度 */
function parseWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DRAWER_WIDTH.default;
  if (value < DRAWER_WIDTH.min || value > DRAWER_WIDTH.max) return DRAWER_WIDTH.default;
  return Math.round(value);
}

/** 插件页的界面记忆：认得的值留下，不认识的当没选过；全空返回 undefined，不落空对象 */
function parsePluginsPage(raw: unknown): PluginsPageSettings | undefined {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const page: PluginsPageSettings = {
    ...(record.cardSize === "large" || record.cardSize === "small" ? { cardSize: record.cardSize } : {}),
    ...(typeof record.onlyEnabled === "boolean" ? { onlyEnabled: record.onlyEnabled } : {}),
  };
  return Object.keys(page).length === 0 ? undefined : page;
}

/**
 * 模型服务页的界面记忆：认得的值留下，不认识的当没选过（缺席 = 默认）。卡片尺寸先看新位置，
 * 没有再读旧的顶层 providerCardSize——选过「小」的用户升级后不用重选。全空返回 undefined，不落空对象。
 */
function parseProvidersPage(raw: unknown, legacyCardSize: unknown): ProvidersPageSettings | undefined {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const size = record.cardSize ?? legacyCardSize;
  const page: ProvidersPageSettings = {
    ...(size === "large" || size === "small" ? { cardSize: size } : {}),
    ...(typeof record.onlyAdded === "boolean" ? { onlyAdded: record.onlyAdded } : {}),
    // 不认识的分类（以后删了某个榜单）当没选过，回到默认
    ...((PRICE_CHART_CATEGORIES as readonly unknown[]).includes(record.chartCategory)
      ? { chartCategory: record.chartCategory as PriceChartCategory }
      : {}),
  };
  return Object.keys(page).length === 0 ? undefined : page;
}

/**
 * 星系倾角的区间与默认（度）：10° 几乎贴着盘面看，60° 接近俯视；默认 40° 是编排页改成可调之前在常用窗口下实际画出来的俯角
 * （New Task 页 39–41°，屏幕安全布局按画框抬过的值）
 */
export const GALAXY_TILT = { min: 10, max: 60, step: 1, default: 40 } as const;

/** 存盘的倾角：区间内的整数度（拖动时是无极的，松手按 1° 存——与设置页滑块同一个精度） */
export function isGalaxyTilt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= GALAXY_TILT.min && value <= GALAXY_TILT.max;
}

export function galaxyTiltOf(settings: Pick<AppSettings, "galaxyTilt">): number {
  return settings.galaxyTilt ?? GALAXY_TILT.default;
}

/** 方位角：0–359 的整数度；默认 0 = 原来的朝向（近日点在画面右侧） */
export const GALAXY_AZIMUTH_DEFAULT = 0;

export function isGalaxyAzimuth(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 360;
}

export function galaxyAzimuthOf(settings: Pick<AppSettings, "galaxyAzimuth">): number {
  return settings.galaxyAzimuth ?? GALAXY_AZIMUTH_DEFAULT;
}

export type GalaxyDustDensity = "all" | "half" | "tenth" | "none";
export const GALAXY_DUST_DENSITIES: readonly GalaxyDustDensity[] = ["all", "half", "tenth", "none"];
export const GALAXY_DUST_DEFAULT: GalaxyDustDensity = "half";
/** 每档实际画出的比例 */
export const GALAXY_DUST_KEEP: Readonly<Record<GalaxyDustDensity, number>> = { all: 1, half: 0.5, tenth: 0.1, none: 0 };

export function isGalaxyDustDensity(value: unknown): value is GalaxyDustDensity {
  return typeof value === "string" && (GALAXY_DUST_DENSITIES as readonly string[]).includes(value);
}

export function galaxyDustDensityOf(settings: Pick<AppSettings, "galaxyDustDensity">): GalaxyDustDensity {
  return settings.galaxyDustDensity ?? GALAXY_DUST_DEFAULT;
}

export const GALAXY_ZOOM = { min: 0.5, max: 3, default: 1 } as const;

export function isGalaxyZoom(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= GALAXY_ZOOM.min && value <= GALAXY_ZOOM.max && Math.abs(Math.round(value * 100) - value * 100) < 1e-6;
}

export function galaxyZoomOf(settings: Pick<AppSettings, "galaxyZoom">): number {
  return settings.galaxyZoom ?? GALAXY_ZOOM.default;
}

export function galaxyBatterySaverOf(settings: Pick<AppSettings, "galaxyBatterySaver">): boolean {
  return settings.galaxyBatterySaver ?? true;
}

export function galaxyTurntableOf(settings: Pick<AppSettings, "galaxyTurntable">): boolean {
  return settings.galaxyTurntable ?? true;
}

/**
 * 从磁盘上的任意 JSON 解出设置。
 *
 * **只认识的字段留下，别的一律丢掉**，坏值退回默认。理由是这个文件在用户目录里、
 * 手改得到：一个打错的主题名不该让应用起不来，也不该把 `theme` 变成一段任意字符串
 * 流进渲染层的 `data-theme`。
 */
export function parseSettings(raw: unknown): AppSettings {
  if (typeof raw !== "object" || raw === null) return DEFAULT_SETTINGS;
  const record = raw as {
    theme?: unknown;
    language?: unknown;
    drawer?: unknown;
    rightPanelWidth?: unknown;
    docPanelWidth?: unknown;
    sidebarWidth?: unknown;
    paperPdfRatio?: unknown;
    paperChatWidth?: unknown;
    latexProblemsHeight?: unknown;
    pptxPagesWidth?: unknown;
    galaxyTilt?: unknown;
    galaxyAzimuth?: unknown;
    galaxyTurntable?: unknown;
    galaxyBatterySaver?: unknown;
    galaxyBatteryNoticeSeen?: unknown;
    galaxyZoom?: unknown;
    galaxyDustDensity?: unknown;
    compaction?: unknown;
    collapsePastedText?: unknown;
    chatImageSize?: unknown;
    completionSound?: unknown;
    myName?: unknown;
    processView?: unknown;
    sidebarInterconnect?: unknown;
    /** 只读：旧版「一轮一行」展开后的排法，并进 processView（不再写） */
    processLayout?: unknown;
    automationKeepAwake?: unknown;
    onboardingSeen?: unknown;
    docPaper?: unknown;
    gitAttribution?: unknown;
    planFirst?: unknown;
    answerPreference?: unknown;
    workspaceAnswerPreferences?: unknown;
    choreModel?: unknown;
    /** 旧键（只管起名的时代）：choreModel 缺席时读它，选过的用户不用重选 */
    titleModel?: unknown;
    subSessionModel?: unknown;
    subSessionThinking?: unknown;
    avatarModel?: unknown;
    lastUsed?: unknown;
    browserDownloadDir?: unknown;
    latexmkPath?: unknown;
    officeCliPath?: unknown;
    pandocPath?: unknown;
    docxTemplateMode?: unknown;
    docxTemplatePath?: unknown;
    starredModels?: unknown;
    usagePet?: unknown;
    providersPage?: unknown;
    pluginsPage?: unknown;
    boardDays?: unknown;
    appMode?: unknown;
    orchestraView?: unknown;
    orchestraMain?: unknown;
    orchestraEntry?: unknown;
    sidebarAgeDays?: unknown;
    /** 旧键（2026-10-25 之前）：providersPage.cardSize 缺席时读它，任何一次写入都把它从盘上带走 */
    providerCardSize?: unknown;
    experimentalFeatures?: unknown;
    features?: unknown;
    /** 电脑使用（沙箱）的设置子对象 */
    computerUse?: unknown;
    /** 意图系统（实验）的设置子对象 */
    intent?: unknown;
    vector?: unknown;
  };
  const theme = parseTheme(record.theme);
  const width = record.rightPanelWidth;
  const sidebar = record.sidebarWidth;
  const docWidth = record.docPanelWidth;
  const pdfRatio = record.paperPdfRatio;
  const chatWidth = record.paperChatWidth;
  const problemsHeight = record.latexProblemsHeight;
  const pptxPages = record.pptxPagesWidth;
  const compaction = parseCompaction(record.compaction);
  const orchestraMain = parseKeyed(record.orchestraMain, isSessionId);
  const orchestraEntry = parseKeyed(record.orchestraEntry, isOrchestraEntry);
  const workspaceAnswerPreferences = parseKeyed(record.workspaceAnswerPreferences, isAnswerPreference);
  // 旧键 titleModel 只在读这一层兼容：解析产物永远是 choreModel，任何一次写入
  // （parseSettings 白名单重建整个对象）都会把旧键从盘上带走
  const choreModel = parseModelPair(record.choreModel) ?? parseModelPair(record.titleModel);
  const subSessionModel = parseModelPair(record.subSessionModel);
  // 绑定 subSessionModel：模型是「同父」时单独一档思考没有意义，丢掉（见 AppSettings）
  const subSessionThinking =
    subSessionModel !== undefined && isThinkingLevel(record.subSessionThinking)
      ? record.subSessionThinking
      : undefined;
  const lastUsed = parseLastUsed(record.lastUsed);
  const avatarModel = parseAvatarModel(record.avatarModel);
  const starredModels = parseStarredModels(record.starredModels);
  const usagePet = parseUsagePet(record.usagePet);
  // 实验功能逐项开关（含旧键迁移，见 parseExperimentalFeatures）
  const experimentalFeatures = parseExperimentalFeatures(record.experimentalFeatures);
  const features = parseFeatures(record.features);
  const computerUse = parseComputerUse(record.computerUse);
  const intent = parseIntentSettings(record.intent);
  const vector = parseVectorSettings(record.vector);
  const providersPage = parseProvidersPage(record.providersPage, record.providerCardSize);
  const pluginsPage = parsePluginsPage(record.pluginsPage);
  return {
    theme,
    // 不认识的语言当作「没选过」丢掉，同 gitAttribution 的纪律
    ...((LANGUAGES as readonly unknown[]).includes(record.language) ? { language: record.language as Language } : {}),
    // 右栏只做 ≥ 地板的硬校验：上界随 pane 宽度变，存储层判不了，渲染层每次夹
    ...(typeof width === "number" && Number.isFinite(width) && width >= RIGHT_PANEL_WIDTH_FLOOR
      ? { rightPanelWidth: Math.round(width) }
      : {}),
    ...(typeof docWidth === "number" && Number.isFinite(docWidth) && docWidth >= RIGHT_PANEL_WIDTH_FLOOR
      ? { docPanelWidth: Math.round(docWidth) }
      : {}),
    // 左栏的区间是固定像素，存储层判得了：越界直接丢，不「猜」用户想要的宽度
    ...(typeof sidebar === "number" &&
    Number.isFinite(sidebar) &&
    sidebar >= SIDEBAR_WIDTH_MIN &&
    sidebar <= SIDEBAR_WIDTH_MAX
      ? { sidebarWidth: Math.round(sidebar) }
      : {}),
    // 论文工作台的三处拆分：同样是「越界直接丢」，每侧最小宽 / 70vh 由渲染层按
    // 当前面板与窗口尺寸夹——存储层拿不到那些数字
    ...(typeof pdfRatio === "number" &&
    Number.isFinite(pdfRatio) &&
    pdfRatio >= PAPER_PDF_RATIO.min &&
    pdfRatio <= PAPER_PDF_RATIO.max
      ? { paperPdfRatio: pdfRatio }
      : {}),
    ...(typeof chatWidth === "number" &&
    Number.isFinite(chatWidth) &&
    chatWidth >= PAPER_CHAT_WIDTH_RANGE.min &&
    chatWidth <= PAPER_CHAT_WIDTH_RANGE.max
      ? { paperChatWidth: Math.round(chatWidth) }
      : {}),
    ...(typeof problemsHeight === "number" &&
    Number.isFinite(problemsHeight) &&
    problemsHeight >= PROBLEMS_HEIGHT.min &&
    problemsHeight <= PROBLEMS_HEIGHT.max
      ? { latexProblemsHeight: Math.round(problemsHeight) }
      : {}),
    ...(typeof pptxPages === "number" &&
    Number.isFinite(pptxPages) &&
    pptxPages >= PPTX_PAGES_WIDTH.min &&
    pptxPages <= PPTX_PAGES_WIDTH.max
      ? { pptxPagesWidth: Math.round(pptxPages) }
      : {}),
    ...(isGalaxyTilt(record.galaxyTilt) ? { galaxyTilt: record.galaxyTilt } : {}),
    ...(isGalaxyAzimuth(record.galaxyAzimuth) ? { galaxyAzimuth: record.galaxyAzimuth } : {}),
    ...(typeof record.galaxyTurntable === "boolean" ? { galaxyTurntable: record.galaxyTurntable } : {}),
    ...(typeof record.galaxyBatterySaver === "boolean" ? { galaxyBatterySaver: record.galaxyBatterySaver } : {}),
    ...(record.galaxyBatteryNoticeSeen === true ? { galaxyBatteryNoticeSeen: true } : {}),
    ...(isGalaxyZoom(record.galaxyZoom) ? { galaxyZoom: record.galaxyZoom } : {}),
    ...(isGalaxyDustDensity(record.galaxyDustDensity) ? { galaxyDustDensity: record.galaxyDustDensity } : {}),
    drawer: parseDrawer(record.drawer),
    ...(starredModels === undefined ? {} : { starredModels }),
    ...(usagePet === undefined ? {} : { usagePet }),
    ...(compaction === undefined ? {} : { compaction }),
    // 非布尔一律当作「没动过」丢掉：缺席与 true 是同一个行为，落一个坏值进来
    // 只会让设置面显示的状态和实际行为对不上
    ...(typeof record.gitAttribution === "boolean"
      ? { gitAttribution: record.gitAttribution }
      : {}),
    // 同上：非布尔丢掉，缺席 = 关
    ...(typeof record.planFirst === "boolean" ? { planFirst: record.planFirst } : {}),
    ...(isAnswerPreference(record.answerPreference) ? { answerPreference: record.answerPreference } : {}),
    ...(workspaceAnswerPreferences === undefined ? {} : { workspaceAnswerPreferences }),
    // 同 gitAttribution 的纪律：非布尔丢掉，缺席 = 折叠（现状）
    ...(typeof record.collapsePastedText === "boolean"
      ? { collapsePastedText: record.collapsePastedText }
      : {}),
    // 只认两个值，别的丢掉（缺席 = 大图）
    ...(record.chatImageSize === "large" || record.chatImageSize === "small" ? { chatImageSize: record.chatImageSize } : {}),
    ...(parseProcessView(record.processView, record.processLayout) === undefined
      ? {}
      : { processView: parseProcessView(record.processView, record.processLayout) }),
    ...(isSidebarInterconnectLayout(record.sidebarInterconnect) ? { sidebarInterconnect: record.sidebarInterconnect } : {}),
    // 同上：非布尔丢掉，缺席 = 响
    ...(typeof record.completionSound === "boolean"
      ? { completionSound: record.completionSound }
      : {}),
    ...(isPersonName(record.myName) ? { myName: record.myName.trim() } : {}),
    // 同上：非布尔丢掉，缺席 = 关
    ...(typeof record.automationKeepAwake === "boolean"
      ? { automationKeepAwake: record.automationKeepAwake }
      : {}),
    // 同上：非布尔丢掉，缺席 = 没看过新手引导
    ...(typeof record.onboardingSeen === "boolean" ? { onboardingSeen: record.onboardingSeen } : {}),
    ...(isDocPaper(record.docPaper) ? { docPaper: record.docPaper } : {}),
    ...(choreModel === undefined ? {} : { choreModel }),
    ...(subSessionModel === undefined ? {} : { subSessionModel }),
    ...(subSessionThinking === undefined ? {} : { subSessionThinking }),
    ...(avatarModel === undefined ? {} : { avatarModel }),
    ...(lastUsed === undefined ? {} : { lastUsed }),
    ...(providersPage === undefined ? {} : { providersPage }),
    ...(pluginsPage === undefined ? {} : { pluginsPage }),
    // 只认 3 / 5 / 7：别的数当作没选过（缺席 = 5）
    ...(isBoardDays(record.boardDays) ? { boardDays: record.boardDays } : {}),
    // 只认两种形态：别的值当作没选过（缺席 = 单智能体）
    ...(isAppMode(record.appMode) ? { appMode: record.appMode } : {}),
    // 只认三种视图：别的值当作没选过（缺席 = 树状图）
    ...(isOrchestraView(record.orchestraView) ? { orchestraView: record.orchestraView } : {}),
    ...(orchestraMain === undefined ? {} : { orchestraMain }),
    ...(orchestraEntry === undefined ? {} : { orchestraEntry }),
    // 只认 1 / 3 / 5 / 7：别的值（含补丁里的 null）当作「不限」，不落键
    ...(isSidebarAgeDays(record.sidebarAgeDays) ? { sidebarAgeDays: record.sidebarAgeDays } : {}),
    // 只认绝对路径（POSIX 以 / 开头，Windows 盘符或 UNC）：相对路径会随 cwd 漂，当作没设
    ...(typeof record.browserDownloadDir === "string" && isAbsolutePath(record.browserDownloadDir)
      ? { browserDownloadDir: record.browserDownloadDir }
      : {}),
    // 同一条纪律：latexmk 的显式路径必须是绝对路径，且不是空串
    ...(typeof record.latexmkPath === "string" &&
    record.latexmkPath.trim() !== "" &&
    isAbsolutePath(record.latexmkPath.trim())
      ? { latexmkPath: record.latexmkPath.trim() }
      : {}),
    // OfficeCLI 的显式路径：同一条纪律（绝对路径、非空）
    ...(typeof record.officeCliPath === "string" &&
    record.officeCliPath.trim() !== "" &&
    isAbsolutePath(record.officeCliPath.trim())
      ? { officeCliPath: record.officeCliPath.trim() }
      : {}),
    // pandoc / 学校模板同一条纪律：只认绝对路径
    ...(typeof record.pandocPath === "string" &&
    record.pandocPath.trim() !== "" &&
    isAbsolutePath(record.pandocPath.trim())
      ? { pandocPath: record.pandocPath.trim() }
      : {}),
    ...(isDocxTemplateMode(record.docxTemplateMode) ? { docxTemplateMode: record.docxTemplateMode } : {}),
    ...(typeof record.docxTemplatePath === "string" &&
    record.docxTemplatePath.trim() !== "" &&
    isAbsolutePath(record.docxTemplatePath.trim())
      ? { docxTemplatePath: record.docxTemplatePath.trim() }
      : {}),
    // 只认布尔（同 gitAttribution 的纪律）："yes" 这类手改值该被丢掉，而不是当成真；
    // 逐项开关下「全关」不落键（空表 undefined，同 starredModels 的纪律）
    ...(experimentalFeatures === undefined ? {} : { experimentalFeatures }),
    ...(features === undefined ? {} : { features }),
    ...(computerUse === undefined ? {} : { computerUse }),
    ...(intent === undefined ? {} : { intent }),
    ...(vector === undefined ? {} : { vector }),
  };
}

/**
 * 实验功能逐项开关的解析与旧键迁移。逐项校验：id 必须在 EXPERIMENTAL_FEATURE_IDS
 * 里（表里不认识的 id 直接丢——那属于「还没做就先占了位」的实验功能），值只认布尔。
 * 旧键只在这一层兼容，解析产物永远是 experimentalFeatures，任何一次写入
 * （parseSettings 白名单重建整个对象）都会把旧键从盘上带走。
 */
/** 向量召回设置：只认得上的键收（mode / model / idleUnloadMin / deferOnBattery），
 * 不认识或类型不对当没动过（默认值兜底）。不校验模型文件在不在——那是运行态。 */
function parseVectorSettings(raw: unknown): Partial<MemoryVectorSettings> | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const suspect = raw as Record<string, unknown>;
  const out: Partial<MemoryVectorSettings> = {};
  if (suspect.mode === "off" || suspect.mode === "local") out.mode = suspect.mode;
  for (const model of MEMORY_VECTOR_MODELS) {
    if (suspect.model === model.id) out.model = model.id;
  }
  if (typeof suspect.idleUnloadMin === "number" && Number.isFinite(suspect.idleUnloadMin)) {
    out.idleUnloadMin = Math.max(1, Math.round(suspect.idleUnloadMin));
  }
  if (typeof suspect.deferOnBattery === "boolean") out.deferOnBattery = suspect.deferOnBattery;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseExperimentalFeatures(raw: unknown): Partial<Record<ExperimentalFeatureId, boolean>> | undefined {
  const out: Partial<Record<ExperimentalFeatureId, boolean>> = {};
  if (typeof raw === "object" && raw !== null) {
    for (const id of EXPERIMENTAL_FEATURE_IDS) {
      const value = (raw as Record<string, unknown>)[id];
      if (typeof value === "boolean") out[id] = value;
    }
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function parseFeatures(raw: unknown): Partial<Record<FeatureId, boolean>> | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const out: Partial<Record<FeatureId, boolean>> = {};
  for (const id of FEATURE_IDS) {
    const value = (raw as Record<string, unknown>)[id];
    if (typeof value === "boolean") out[id] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function isAbsolutePath(path: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path);
}

/**
 * 成对模型 id 校验：**两个都是非空字符串才认**。存半截的没意义——光有 modelId
 * 定位不到密钥，光有 providerId 不知道叫哪个模型，两种残形都只会让对应功能
 * 静默失败（choreModel 退会话模型，subSessionModel 退同父）。
 * 缺席或坏值 = 没指定（返回 undefined，消费侧各自兜底）。
 */
function parseModelPair(raw: unknown): ModelPair | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as { providerId?: unknown; modelId?: unknown };
  if (typeof record.providerId !== "string" || record.providerId === "") return undefined;
  if (typeof record.modelId !== "string" || record.modelId === "") return undefined;
  return { providerId: record.providerId, modelId: record.modelId };
}

/** 「生成形象」的取法：`"sub_session"` 这一档单独认，其余走成对校验；别的值当作没选过（回到跟会话栏） */
function parseAvatarModel(raw: unknown): AvatarModelChoice | undefined {
  return raw === "sub_session" ? "sub_session" : parseModelPair(raw);
}

/** 星云偏好：日期键格式不对就丢、hidden 只认 true；两样都没有 = 不落键 */
export function parseUsagePet(raw: unknown): UsagePetPref | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as { pinnedDate?: unknown; hidden?: unknown };
  const pinnedDate =
    typeof record.pinnedDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(record.pinnedDate)
      ? record.pinnedDate
      : undefined;
  const hidden = record.hidden === true ? true : undefined;
  if (pinnedDate === undefined && hidden === undefined) return undefined;
  return { ...(pinnedDate === undefined ? {} : { pinnedDate }), ...(hidden === undefined ? {} : { hidden }) };
}

/**
 * 星标模型列表：逐项校验 + **按 (providerId, modelId) 去重**。
 *
 * 去重不是洁癖：星标是个开关，重复项会让「点亮 / 取消」算错（取消一条还剩一条，
 * 星星看起来关不掉）。校验不过的项直接丢，坏值不落库（同其它字段的纪律）。
 * 全部无效或本来就是空数组时返回 undefined——「没有星标」与「这个键不在」
 * 行为完全一样，不为此在盘上留一个空数组。
 */
function parseStarredModels(raw: unknown): ModelPair[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: ModelPair[] = [];
  for (const entry of raw) {
    const pair = parseModelPair(entry);
    if (pair === undefined) continue;
    const key = `${pair.providerId}:${pair.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pair);
  }
  return out.length === 0 ? undefined : out;
}

/**
 * lastUsed 逐字段校验：id 必须是非空字符串。
 * 整段缺席或两个键全无效 = 用户从没动过它（返回 undefined，不落盘）。
 */
function parseLastUsed(raw: unknown): LastUsedIntent | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as { providerId?: unknown; modelId?: unknown };
  const out: LastUsedIntent = {};
  if (typeof record.providerId === "string" && record.providerId !== "") {
    out.providerId = record.providerId;
  }
  if (typeof record.modelId === "string" && record.modelId !== "") {
    out.modelId = record.modelId;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function parseDrawer(raw: unknown): DrawerSettings {
  const fallback = DEFAULT_SETTINGS.drawer;
  if (typeof raw !== "object" || raw === null) return fallback;
  const record = raw as { width?: unknown; docked?: unknown };
  return {
    width: parseWidth(record.width),
    docked: Array.isArray(record.docked)
      ? record.docked.filter((id): id is string => typeof id === "string")
      : fallback.docked,
  };
}

/**
 * 压缩偏好逐字段校验：百分比只在区间内才认，enabled 非布尔回 true——
 * 手改出一个 `reservePercent: 200` 等于「上限的 2 倍才开始留余量」，比坏主题更危险。
 * 整段缺席 = 用户从没动过它（返回 undefined，消费侧兜 COMPACTION_DEFAULT）。
 */
function parseCompaction(raw: unknown): CompactionSetting | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const percent = (raw as { reservePercent?: unknown }).reservePercent;
  const enabled = (raw as { enabled?: unknown }).enabled;
  return {
    reservePercent:
      typeof percent === "number" && Number.isFinite(percent) && percent >= COMPACTION_PERCENT.min && percent <= COMPACTION_PERCENT.max
        ? percent
        : COMPACTION_DEFAULT.reservePercent,
    enabled: enabled === false ? false : true,
  };
}
