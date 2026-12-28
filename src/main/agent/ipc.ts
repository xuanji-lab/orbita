/**
 * agent 域的 IPC handler —— 四层契约的第 2 层。
 * 事件是单向广播：主进程收到 agent 进程的消息就原样转给所有窗口，不在中间加工。
 */
import { ipcMain } from "electron";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { mainWindows } from "../window/main-windows.ts";
import { openRefsAfterSend } from "./open-refs.ts";
import {
  ipcChannels,
  type CompactAgentInput,
  type LiveSessionPhases,
  type ProviderSecrets,
  type SubmitAgentInput,
} from "../../shared/agent-ipc.ts";
import { parseChannelPrompt } from "../../shared/channel.ts";
import {
  composeInvocationPrompt,
  findInvocationTokens,
  type InvokedMcp,
  type InvokedPlugin,
  type InvokedSkill,
} from "../../shared/invocation.ts";
import { isSkillAvailable, matchSkillTarget } from "../../shared/skill.ts";
import { withoutQuotes } from "../../shared/quote.ts";
import type { IntentConfirmDecision } from "../../shared/intent-confirm.ts";
import type { ThinkingLevel } from "../../shared/thinking.ts";
import { endpointHintsOf, knownProviderOf } from "../../shared/known-providers.ts";
import type { CompactionSetting } from "../../shared/settings.ts";
import { providerDisabledText } from "../../shared/provider.ts";
import { answerPreferencesFor, effectiveAppMode, effectiveLanguage, featureOn, featuresOff, sessionCompaction, type AnswerPreferences, type FeatureId, type Language } from "../../shared/settings.ts";
import type { ChannelStore } from "../channel/store.ts";
import { assertProviderEnabled, ProviderDisabledError, type ProviderStore } from "../provider/store.ts";
import { oauthRequestAuth } from "../provider/oauth-flows.ts";
import type { SessionStore } from "../session/store.ts";
import type { SettingsStore } from "../settings/store.ts";
import type { McpStore } from "../mcp/store.ts";
import { readMcpConfigFile } from "../mcp/store.ts";
import type { PluginAssembly, PluginStore } from "../plugin/store.ts";
import { invokedPluginOf } from "../plugin/invoked.ts";
import { builtinPluginsOff } from "../../shared/plugin.ts";
import { INTERCONNECT_PLUGIN } from "../../shared/linked-computer.ts";
import { askOrbitaMark, isAskOrbitaChat } from "./ask-orbita-chat.ts";
import { interconnectActive } from "../remote/interconnect-switch.ts";
import type { SkillStore } from "../skill/store.ts";
import type { WorkspaceStore } from "../workspace/store.ts";
import { getIntentEdges, getIntentHealth } from "./intent-lab-client.ts";
import { intentTurnEnv } from "./intent-env.ts";
import { memoryBuildEligible } from "../memory/turn-tracker.ts";
import { effectiveIntentSettings, type AppSettings } from "../../shared/settings.ts";
import { INTENT_MODELS_BY_CHANNEL } from "../../shared/intent-lab.ts";
import type { ComputerUseTurnContext, IntentTurnContext } from "../../shared/agent-ipc.ts";
import type { ComputerUseRunningFacts, ComputerUseTurnOrigin } from "../../shared/computer-use.ts";
import {
  mergeMcpConfigs,
  resolveServersForWorkspace,
  WORKSPACE_MCP_FILENAME,
  type McpServer,
  type McpWorkspace,
} from "../../shared/mcp.ts";
import type { SentImage } from "../../shared/prompt-images.ts";
import type { SentFileRef } from "../../shared/prompt-attachments.ts";
import type { TurnDirectories } from "../../shared/agent-ipc.ts";
import { resolveTurnDirectories } from "./turn-directories.ts";
import { SubAgentStore } from "../planet/sub-agents.ts";
import type { SubAgentTurnIdentity } from "../../shared/sub-agent.ts";
import { attributionOf, parseChatHandoffSource } from "../../shared/session.ts";
import { computerUseTurnContext, turnFields } from "./turn-fields.ts";
import { carryChatFiles, chatFoldersOf } from "./chat-folders.ts";
import { browserDownloadDir } from "../browser/download-dir.ts";
import { AgentHost } from "./host.ts";

/**
 * 按 id 取 provider 并装配成给 agent 进程的完整载荷（含明文 key）。
 * create 与 setModel 共用——「能不能用某个 provider」两条路必须同一套校验与报错。
 */
export async function resolveProviderSecrets(
  providers: ProviderStore,
  providerId: string,
  /** 测试连接要允许关着的服务商（用户想看它恢复了没有）；其余调用方（开轮、换模型、家务活、专注小结…）一律不给 */
  options: { allowDisabled?: boolean } = {},
): Promise<ProviderSecrets> {
  const dto = (await providers.list()).find((p) => p.id === providerId);
  if (!dto) throw new Error(`unknown provider "${providerId}"`);
  // 所有「按 id 装配服务商」的入口都经过这里：关着的在此一处拦下，不必每个调用方各判一遍
  if (options.allowDisabled !== true) assertProviderEnabled(dto);
  const known = knownProviderOf(dto);
  // OAuth 凭据优先：快到点会自动续期并落盘（非 oauth provider 返回 null）。
  // 续期失败不能静默拿旧 token 硬发一轮——换成一句用户能行动的话
  const credential = await providers.resolveOauthCredential(providerId).catch((cause: unknown) => {
    throw new Error(
      `${known.label} 登录已失效，请到设置 › 模型服务里重新登录（${
        cause instanceof Error ? cause.message : String(cause)
      }）`,
    );
  });
  // 凭据 → 请求鉴权：多数就是令牌本身；Copilot 的令牌里还写着这个账号该打的地址（proxy-ep）
  const oauth = credential === null ? null : await oauthRequestAuth(known.id, credential);
  const apiKey =
    oauth?.apiKey ?? (await providers.resolveApiKey(providerId)) ?? (await providers.resolveEnvKey(providerId));
  if (apiKey === null) {
    throw new Error(`provider "${providerId}" has no API key stored`);
  }
  const headers =
    dto.endpoint.headers === undefined && oauth?.headers === undefined
      ? undefined
      : { ...dto.endpoint.headers, ...oauth?.headers };
  const baseUrl = oauth?.baseUrl ?? dto.endpoint.baseUrl;
  // 明文密钥只在主进程 → agent 进程这一跳出现，永不进 renderer
  return {
    id: dto.id,
    api: dto.endpoint.api,
    baseUrl,
    apiKey,
    ...(headers === undefined ? {} : { headers }),
    /**
     * 声明的模型原样过线。型号白名单（known-models.ts）不在这里叠：它要和 pi 目录比
     * （「目录说了算」的服务商在本家目录命中时不吃白名单），而目录只在 agent 进程里有——
     * 以前在这里把白名单窗口 / 输出当用户覆盖塞进声明，思考档却塞不进去，菜单与会话
     * 对同一个型号说两套话。叠加统一在 agent 侧 model-registration 做。
     */
    models: dto.models.declared,
    // pi 目录里这家叫什么。**模型官方参数按它查**——我们的 id 与目录 id 不是一回事
    // （zhipu-coding ↔ zai-coding-cn），拿自己的 id 查一无所获，1M 会被拍成 128k。
    // 按条目认（knownProviderOf）而不是按 id：第二个 DeepSeek 实例（deepseek-2）同样吃目录参数
    // 多协议网关（OpenCode Go）还带上实例地址所在那一组官方端点：型号各走各的协议时地址从那里取
    ...endpointHintsOf(known, { api: dto.endpoint.api, baseUrl }),
  };
}


export function registerAgentIpc(
  host: AgentHost,
  providers: ProviderStore,
  sessions: SessionStore,
  /** 工作区存储：开轮目录清单的 attached 从这里查（turn-directories.ts） */
  workspaces: WorkspaceStore,
  /** 通道账本：开轮目录清单的 related 从这里查子会话列表（turn-directories.ts） */
  channels: ChannelStore,
  /** pi 把自己的 session 文件放在哪。**路径策略在主进程**，agent 进程只收数据 */
  piSessionDir: string,
  /** 附图原图目录的解析画（`sessions/<id>.attachments/`）：图片字节预算的占位拼路径用 */
  attachmentDirOf: (sessionId: string) => string,
  /** 工具禁区（sessions/ 与 pi-sessions/）。**路径策略在主进程**，随每轮发给闸门 */
  protectedPaths: string[],
  /** 某条会话该拿哪些 skill 集合目录（global 恒在 + 它的工作区）；路径策略在主进程 */
  skillDirs: (workspaceId: string | null) => string[],
  /** skill 中心存储：`/skill:` 展开在这里查名与读正文（真源在 store，别人不再认一遍） */
  skills: SkillStore,
  /** 插件：开轮时把对该工作区启用的插件的技能目录与 MCP 叠进去；开关关着时一字不叠 */
  plugins: PluginStore,
  /** MCP 配置。**主进程读文件**，agent 进程只收解析好的结果（同 skillDirs 的纪律） */
  mcp: McpStore,
  /** 应用设置。压缩偏好（A-1）从这里装配进每轮开轮命令 */
  settings: SettingsStore,
  /** 意图存档跟踪器（实验功能 intent-system；undefined = 旧测试夹具不传）。submit /
   *  interrupt 判定要存档时 begin，事件泵在 index.ts 里喂 onEvent */
  intentIngest?: { begin(sessionId: string, text: string, pasted: readonly string[]): void },
  /** 记忆构建的轮次跟踪器（undefined = 测试夹具不传）。
   * submit / interrupt 判过根会话 + 用户原话后 begin，轮落定时由它交给记忆服务 */
  memoryTurns?: { begin(sessionId: string, text: string): void },
  /** 此刻不在 idle 的会话（index.ts 按 phase 事件记的 phases 表）；agent:live-phases 回它 */
  livePhases: () => LiveSessionPhases = () => ({}),
  /**
   * 正在跑的那只隔离启动时定下来的事实（运行时门面的 runningFacts()）。
   * **出网这一对值以它为准**：设置改了不自动重启，拿设置算会对模型说假话。
   * undefined = 老夹具不传（按设置值算）。
   */
  runningComputerUse?: () => Promise<ComputerUseRunningFacts | null>,
  /**
   * 所在会话的上一轮被放弃时调（submit / interrupt / abort）——**包括不发 idle 的抢跑**
   * （runtime 的 preempt）。电脑使用授权挂起的提问靠它作废：不然新 submit 抢跑旧轮后，
   * 旧轮那个提问会活到新一轮里，用户点「允许」会让一个已不存在的动作真的下发。
   */
  onTurnAbandoned: (sessionId: string) => void = () => undefined,
  /**
   * 记「这一轮是谁发起的」（闸门据此判用户此刻能不能回答授权提问）。
   * `submitTurn` / `interrupt` / `compact` 三处开轮都会写；闸门只读。
   */
  setTurnOrigin: (sessionId: string, origin: ComputerUseTurnOrigin) => void = () => undefined,
  /**
   * 这台 Orbita 配了互联电脑没有（read-others.ts 的 CloudSessionsReader.available：remote.json 至少一台，或开着 fixture）。
   * 每轮现问：配了才注册 read_others。undefined = 老夹具不传（不注册）
   */
  cloudSessions: () => Promise<boolean> = () => Promise.resolve(false),
  /** 输入框发送时用户留着「开给队友」的会话（open-refs.ts）：上传侧再判后记进写的会话。undefined = 老夹具不传（什么都不开） */
  openRefsOnSend: (writingId: string, ids: readonly string[]) => Promise<unknown> = () => Promise.resolve(),
): { submitTurn(input: SubmitAgentInput, origin?: ComputerUseTurnOrigin): Promise<void> } {
  /**
   * 某条会话所属的工作区。找不到（工作区被删了）就当作没有工作区：白名单与工作区
   * 变量都按 Home 处理，**不拦开轮**（同「一台坏的 MCP server 不该把会话堵死」）。
   */
  const scopeOf = async (workspaceId: string | null): Promise<McpWorkspace | null> => {
    if (workspaceId === null) return null;
    const found = (await workspaces.list()).find((workspace) => workspace.id === workspaceId);
    return found === undefined ? null : { id: found.id, name: found.name, path: found.path };
  };

  /**
   * 读配置并**解析成这一条会话该看到的那一份**：全局 mcp.json ∪ 工作区自带的
   * `.mcp.json`（同名工作区赢），再按白名单筛、把 `${workspaceFolder}` 换成该工作区
   * 的根。解析放主进程——只有它知道工作区路径（与 `skillDirs` 同一条纪律：
   * agent 进程只收数据）。
   *
   * 读不出来不拦开轮：全局文件坏了记日志、这一轮没有 MCP 工具；工作区文件坏了
   * 记日志、只用全局（管理面会把读错原文显示出来）。一份写坏的配置不该让用户
   * 连对话都开不了（与 D-3 不矛盾：那条纪律是「不把失败伪装成空」且不披露，
   * 这里两者都做到）。
   */
  /**
   * 对这条会话生效的插件内容。装配本身读不动不拦开轮：记日志、这一轮没有插件（同「一台坏的 MCP 不该把会话堵死」）。
   */
  const readPluginAssembly = async (workspaceId: string | null): Promise<PluginAssembly> => {
    const empty: PluginAssembly = { skillDirs: [], skills: [], mcpServers: {}, plugins: [] };
    try {
      return await plugins.assemble(await scopeOf(workspaceId), builtinPluginsOff(await readFeaturesOff()));
    } catch (error: unknown) {
      console.error("[main] 插件装配失败，这一轮不叠插件", error);
      return empty;
    }
  };

  const readMcpServers = async (workspaceId: string | null, pluginServers: Record<string, McpServer> = {}): Promise<Record<string, McpServer>> => {
    const configured = await mcp.read().catch((error: unknown) => {
      console.error("[main] mcp.json 读不了，这一轮没有 MCP 工具", error);
      return {};
    });
    const scope = await scopeOf(workspaceId);
    const local =
      scope === null
        ? {}
        : await readMcpConfigFile(join(scope.path, WORKSPACE_MCP_FILENAME)).catch((error: unknown) => {
            console.error(
              `[main] ${scope.name} 的 ${WORKSPACE_MCP_FILENAME} 读不了，这一轮只用全局配置`,
              error,
            );
            return {};
          });
    // 插件的 MCP 垫在底下（变量已在装配时替换）：服务名带 plugin_ 前缀，万一用户自己起了同名的，用户的赢。
    // 之后走同一道白名单与 ${workspaceFolder} 解析——插件里引用项目根的 server 在 Home 会话里同样被跳过
    return resolveServersForWorkspace(mergeMcpConfigs(pluginServers, mergeMcpConfigs(configured, local)), scope);
  };

  /** 开轮要带的两样「能力」：skill 目录（用户的在前、插件的在后）与 MCP 配置。三条开轮路径共用。 */
  const readCapabilities = async (
    workspaceId: string | null,
  ): Promise<{ skillsDirs: string[]; mcpServers: Record<string, McpServer>; interconnect: boolean }> => {
    const assembly = await readPluginAssembly(workspaceId);
    return {
      skillsDirs: [...skillDirs(workspaceId), ...assembly.skillDirs],
      mcpServers: await readMcpServers(workspaceId, assembly.mcpServers),
      interconnect: assembly.plugins.includes(INTERCONNECT_PLUGIN),
    };
  };

  /**
   * 这轮开轮的工作区名字（给 store-tools 的 scope 指引讲归属用）：
   * workspaceId 为 null → 不带（不属于任何工作区）；翻不到（旧夹具 /
   * 工作区已删）→ 也不带——提示词里如实说「未知」，不猜。
   */
  const workspaceNameOf = async (workspaceId: string | null): Promise<string | undefined> => {
    if (workspaceId === null) return undefined;
    return (await workspaces.list()).find((workspace) => workspace.id === workspaceId)?.name;
  };

  /** 每轮现读压缩偏好：设置改动下一轮即生效，无需重启会话 */
  const readCompaction = async (sessionId: string, fresh?: false): Promise<CompactionSetting> => {
    const global = (await settings.read()).compaction;
    // 会话级开关：首轮看载荷（meta 还没建），之后看 meta。入口页「新开专门的会话」开出来的是 false
    const own = fresh === false ? false : (await sessions.readMeta(sessionId))?.autoCompact;
    return sessionCompaction(global, own);
  };

  /** Git 标识同款每轮现读；缺席 = 开启（兼容从没动过这个开关的旧设置文件） */
  const readGitAttribution = async (): Promise<boolean> =>
    (await settings.read()).gitAttribution ?? true;


  /**
   * 电脑使用每轮现读：实验开关决定**工具组注册**（关着时沙箱工具根本不进会话），
   * 平台支持再压一道（非 Windows 上不注册：拒绝文案在那里只能给「去设置里启动」），
   * **正在跑的那只后端** + 它启动时的出网开关决定模型怎么理解网页打不开（见
   * ComputerUseTurnContext）。
   *
   * 出网那两个值为什么取「运行中」而不是设置：后端与开关都是**下次启动才生效**，
   * 拿设置算会在「设置选 wsb / 实际跑着 L2b」与「运行中把开关关掉」两种情形下
   * 向模型宣一个与真实沙箱无关的事实。运行时门面的 runningFacts() 是这两个值
   * 的唯一真源（沙箱没跑时它回 null，那时「设置值」就是「下一局会怎么样」）。
   * 映射本身在 turn-fields.ts 的纯函数里（那边可测；这里是要 electron 的那一层）。
   */
  const readComputerUse = async (): Promise<ComputerUseTurnContext> =>
    computerUseTurnContext(await settings.read(), process.platform, await readRunningComputerUse());

  /** 运行中的隔离事实；读取本身出错时当作「没在跑」（不因此拦开轮，也不凭它宣称能断网） */
  const readRunningComputerUse = async (): Promise<ComputerUseRunningFacts | null> => {
    if (runningComputerUse === undefined) return null;
    try {
      return await runningComputerUse();
    } catch (cause: unknown) {
      console.warn(
        `[agent] 读不到运行中的隔离事实，按设置值算：${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return null;
    }
  };

  const readAnswerPreferences = async (workspaceId: string | null): Promise<{ answerPreferences?: AnswerPreferences }> => {
    const answerPreferences = answerPreferencesFor(await settings.read(), workspaceId);
    return answerPreferences === undefined ? {} : { answerPreferences };
  };

  /** 「先给我看计划」偏好同样每轮现读：改了下一轮即生效；缺席 = 关 */
  const readPlanFirst = async (): Promise<boolean> => (await settings.read()).planFirst === true;
  /**
   * 问不出来（读 remote.json 出错）就当没配：不注册比注册一个只会报错的工具好。
   * 开轮处再叠能力页上「互联」对这条会话的工作区开没开（capabilities.interconnect）：关着时这一组工具一件都不注册
   */
  const readCloudSessions = (): Promise<boolean> => cloudSessions().catch(() => false);

  const readFeaturesOff = async (): Promise<FeatureId[]> => featuresOff(await settings.read());

  /** 署名语言同样每轮现读：换主题 / 改语言，下一轮的署名就跟上（规则在 shared 的 effectiveLanguage） */
  const readAttributionLanguage = async (): Promise<Language> => {
    const current = await settings.read();
    return effectiveLanguage(current.language);
  };

  /**
   * 意图系统的开轮装配（实验功能 intent-system）：每轮现读设置与 meta，开关
   * 关着返回空对象（命令形状与 main 一字不差）。存档跟记也在这一处判。
   */
  const readIntentEnv = async (
    sessionId: string,
    text: string,
  ): Promise<{ intent?: IntentTurnContext; backfill?: string[]; ingest: boolean }> => {
    const current: AppSettings = await settings.read();
    if (current.experimentalFeatures?.["intent-system"] !== true) return { ingest: false };
    const effective = effectiveIntentSettings(current.intent);
    const meta = await sessions.readMeta(sessionId);
    // 自动化跑出的会话：无人值守，召回的确认卡会永远等一个不在场的人；提示词也不是用户亲口说的话
    if (meta?.automationId !== undefined || meta?.backstage !== undefined) return { ingest: false };
    const detail = meta === null ? null : await sessions.load(sessionId);
    return intentTurnEnv({
      experimentOn: true,
      // 会话级覆写优先，没碰过的跟新会话默认
      sessionIntentEnabled: meta?.intentEnabled ?? effective.newSessionOn,
      baseUrl: effective.baseUrl,
      // 按渠道的模型覆盖（一处常量表；proma 渠道不带字段，跟随服务端配置）
      models: INTENT_MODELS_BY_CHANNEL[effective.channel],
      meta: meta === null ? null : { title: meta.title, ...(meta.parentId !== undefined ? { parentId: meta.parentId } : {}) },
      transcript: detail?.transcript ?? null,
      text,
    });
  };

  // 意图系统的两条拉取通道（探活 / 拉图）：地址每轮现读，改了设置立即生效
  ipcMain.handle(ipcChannels.intentHealth, async (): Promise<unknown> => {
    const effective = effectiveIntentSettings((await settings.read()).intent);
    return getIntentHealth(effective.baseUrl);
  });
  ipcMain.handle(
    ipcChannels.intentEdges,
    async (_e, sessionId: string, turnId: string): Promise<unknown> => {
      const effective = effectiveIntentSettings((await settings.read()).intent);
      return getIntentEdges(effective.baseUrl, sessionId, turnId);
    },
  );


  /**
   * 开轮目录清单每轮现读现装配：工作区挂新目录、换工作区，下一轮即生效。
   * 逻辑在 turn-directories.ts（纯模块，可直接测）；这里只做路由。
   */
  // 受管浏览器的下载目录一并告诉 agent（用户在浏览器里下的论文 / 导出文件在那里，agent 帮着整理）
  const readDirectories = async (input: SubmitAgentInput | CompactAgentInput): Promise<TurnDirectories> => ({
    ...(await resolveTurnDirectories(workspaces, sessions, channels, input)),
    ...((await readFeaturesOff()).includes("browser") ? {} : { browserDownloads: await browserDownloadDir(settings) }),
  });

  /**
   * 记忆系统的构建门禁：这是根会话的用户原话时让
   * 跟踪器记下这一轮（intent-env 的同一条口径：子会话 / 通道信封 / 收尾扫描不写
   * 记忆）。
   */
  const beginMemoryTurn = async (sessionId: string, text: string): Promise<void> => {
    if (memoryTurns === undefined || !featureOn(await settings.read(), "memory")) return;
    const meta = await sessions.readMeta(sessionId).catch(() => null);
    if (memoryBuildEligible(meta, text)) memoryTurns.begin(sessionId, text);
  };

  /**
   * 自动化工具的注册开关：这条会话既不是子会话、也不是自动化自己跑出来的（防递归：自动化不能再建自动化）。新会话首轮 meta 还没建，视为根会话。
   * 注册只是第一道，automationRequest 进主进程时 applyAutomationRequest 还会按会话身份再拒一次。
   */
  const readAutomationTools = async (sessionId: string): Promise<boolean> => {
    const meta = await sessions.readMeta(sessionId).catch(() => null);
    return meta?.automationId === undefined && meta?.parentId === undefined && meta?.backstage === undefined;
  };

  /**
   * 子智能体的开轮装配（每轮现算，设置 / 档案改了下一轮就生效）：
   * - subAgentTools：编排形态 + 会话属于某个工作区 + 根会话（不是子会话、不是自动化新开的）才注册三个工具——
   *   星际空间没有主星，不能建行星；子会话不能再建子智能体。
   * - subAgent：这条会话替哪个子智能体干活（attributionOf(meta)：指名的，或以后推断且比例够高的）→ 现读档案，职能讲进系统提示。
   *   档案读不到（删了 / 坏了）就不带，降级成普通子会话，不拦开轮。
   */
  const subAgentStore = new SubAgentStore();
  const readSubAgentEnv = async (input: { sessionId: string; workspaceId: string | null }): Promise<{ subAgentTools?: true; subAgent?: SubAgentTurnIdentity }> => {
    if (input.workspaceId === null) return {};
    const workspace = (await workspaces.list()).find((each) => each.id === input.workspaceId);
    if (workspace === undefined) return {};
    const meta = await sessions.readMeta(input.sessionId).catch(() => null);
    const out: { subAgentTools?: true; subAgent?: SubAgentTurnIdentity } = {};
    if (meta?.parentId === undefined && meta?.automationId === undefined && meta?.backstage === undefined && effectiveAppMode(await settings.read()) === "orchestrate") out.subAgentTools = true;
    const owner = meta === null ? null : attributionOf(meta);
    if (owner !== null) {
      const profile = await subAgentStore.profile(workspace.path, owner.subAgentId).catch(() => null);
      if (profile !== null) out.subAgent = { id: profile.id, name: profile.name, role: profile.role };
    }
    return out;
  };


  const chatTurnPayload = async (input: SubmitAgentInput): Promise<{ images?: SentImage[]; files?: SentFileRef[]; pasted?: NonNullable<SubmitAgentInput["pasted"]> }> => ({
    ...(await sentImages(input)),
    ...(await sentFileRefs(input)),
    ...(input.pasted !== undefined && input.pasted.length > 0 ? { pasted: input.pasted } : {}),
  });

  /** 首轮 meta 还没建，看载荷；之后只认 meta——渲染层改不了一条已有会话是不是聊天 */
  const isChatTurn = async (input: { sessionId: string; kind?: "chat" }): Promise<boolean> => {
    const meta = await sessions.readMeta(input.sessionId).catch(() => null);
    return meta === null ? input.kind === "chat" : meta.kind === "chat";
  };

  const chatFolderSource = {
    readMeta: (id: string) => sessions.readMeta(id),
    load: async (id: string) => sessions.load(id),
    workbenchPath: (id: string) => sessions.workbenchPath(id),
    attachmentsPath: attachmentDirOf,
  };

  /** 聊天里只有「问璇玑」开的那段带 linked_*，另外仍要互联这项能力开着、配了互联电脑 */
  const readAskOrbitaLinked = async (input: { sessionId: string; kind?: "chat"; askOrbita?: true }): Promise<boolean> => {
    const meta = await sessions.readMeta(input.sessionId).catch(() => null);
    if (!isAskOrbitaChat(meta, input)) return false;
    return interconnectActive((await readCapabilities(null)).interconnect, await readCloudSessions());
  };

  /**
   * 聊天的开轮环境：不属于任何工作区，没有 skill / MCP / 插件 / 电脑使用；互联只有「问璇玑」那段的 linked_*。工具面是 runtime 里聊天的白名单
   * （读用户给的、写进工作台、内置浏览器，设置 › 功能里关着的那几组不给）；cwd 换成这条聊天的工作台，相对路径与 ls / find 的缺省都落在它里面。
   * pending：这一轮刚附上的文件（还没进转录），按原位置引用的那些也要读得到。
   */
  const chatTurnFields = async (
    input: SubmitAgentInput | CompactAgentInput,
    provider: ProviderSecrets,
    fresh?: false,
    pending: readonly SentFileRef[] = [],
  ): Promise<ReturnType<typeof turnFields>> => {
    const folders = await chatFoldersOf(chatFolderSource, input.sessionId, { pending, assumeChat: true });
    const workbench = folders?.own ?? sessions.workbenchPath(input.sessionId);
    await mkdir(workbench, { recursive: true });
    const granted = (folders?.readable ?? []).filter((path) => path !== attachmentDirOf(input.sessionId));
    const fields = turnFields({ ...input, workspaceId: null }, provider, piSessionDir, attachmentDirOf(input.sessionId), protectedPaths, {
      skillsDirs: [],
      directories: { attached: [], workbench, ...(granted.length > 0 ? { granted } : {}) },
      mcpServers: {},
      compaction: await readCompaction(input.sessionId, fresh),
      gitAttribution: false,
      attributionLanguage: await readAttributionLanguage(),
      computerUse: { ...(await readComputerUse()), enabled: false },
      planFirst: false,
      pluginTools: false,
      cloudSessions: await readAskOrbitaLinked(input),
      featuresOff: await readFeaturesOff(),
    });
    return { ...fields, cwd: workbench };
  };

  /**
   * 开轮 / 压缩 / 换模型的装配入口：同 resolveProviderSecrets，但「这家已关闭」按界面语言写成
   * 一句能行动的话（错误经 IPC 原样显示在输入框上方，与 provider 被删 / 无密钥的错误同一呈现）。
   */
  const resolveForTurn = async (providerId: string): Promise<ProviderSecrets> => {
    try {
      return await resolveProviderSecrets(providers, providerId);
    } catch (error: unknown) {
      if (!(error instanceof ProviderDisabledError)) throw error;
      throw new Error(providerDisabledText(error.displayName, await readAttributionLanguage()));
    }
  };

  /**
   * 家务活模型（设置里的 choreModel：起名、迁移的随手一句检查）装配成
   * 带密钥的载荷。没指定、指的 provider 已删、或密钥取不到，一律返回 undefined
   * 让 runtime 退回会话模型——家务是易耗品，不该因为一个删掉的 provider 就停掉；
   * 但原因要落到 dev 终端，否则「我选了模型为什么没生效」无从查起。
   * 记忆线（服务进程）的装配在 memory/chore.ts（同样的口径，避免与这里的闭包
   * 成 import 环）。
   */
  const readChoreModel = async (): Promise<
    { provider: ProviderSecrets; modelId: string } | undefined
  > => {
    const choice = (await settings.read()).choreModel;
    if (choice === undefined) return undefined;
    try {
      return {
        provider: await resolveProviderSecrets(providers, choice.providerId),
        modelId: choice.modelId,
      };
    } catch (error: unknown) {
      console.error(
        `[main] 家务活模型 ${choice.providerId}/${choice.modelId} 装配失败，这件家务退回会话模型`,
        error,
      );
      return undefined;
    }
  };

  /**
   * 附图装配：原图先落进会话目录（看大图用），带着引用发给 agent 进程（它缩放后发模型）。
   * 没图就不带字段——纯文字消息的命令与以前一字不差。
   */
  const sentImages = async (input: SubmitAgentInput): Promise<{ images?: SentImage[] }> =>
    input.images !== undefined && input.images.length > 0
      ? { images: await sessions.saveOriginals(input.sessionId, input.images) }
      : {};

  /**
   * 文件引用装配（sentImages 的文件版）：external 的复制进会话目录、路径改指副本，
   * 全部 realpath 成规范形后交给 agent 进程。没文件就不带字段。
   */
  const sentFileRefs = async (input: SubmitAgentInput): Promise<{ files?: SentFileRef[] }> =>
    input.files !== undefined && input.files.length > 0
      ? { files: await sessions.saveExternalFiles(input.sessionId, input.files) }
      : {};

  /**
   * 「转交给智能体」开出的新任务的第一轮：聊天文件夹里的文件复制进新任务的工作台，作为附件列在第一条消息里。
   * 只在 meta 还没建（真新会话）且载荷带着来源聊天时做；之后的轮次与普通任务一字不差。
   */
  const withHandoffFiles = async (input: SubmitAgentInput, sent: { files?: SentFileRef[] }): Promise<{ files?: SentFileRef[] }> => {
    const fromChat = parseChatHandoffSource(input.fromChat);
    if (fromChat === null || (await sessions.readMeta(input.sessionId).catch(() => null)) !== null) return sent;
    const carried = await carryChatFiles((id) => sessions.workbenchPath(id), fromChat.chatId, input.sessionId).catch((cause: unknown) => {
      console.error(`[agent] 转交时没能把聊天 ${fromChat.chatId} 的文件带进新任务`, cause);
      return [];
    });
    const files = [...(sent.files ?? []), ...carried];
    return files.length > 0 ? { files } : {};
  };

  ipcMain.handle(ipcChannels.providerBuiltins, () => host.listBuiltins());

  /**
   * 首轮开机的收尾：拿到 pi 本子真路径后，真新会话建 meta（建成之后才落盘——
   * 开机失败时不在磁盘上留一条永远打不开的会话），旧会话（pi 本子曾经缺席）校准回去。
   *
   * **函数体里不得在 `ensureSession` 之前 await 任何东西。**紧跟 `created` 的第一个
   * progress 事件会把首条用户消息交给 `record`，两者排同一条 meta 写入链：
   * `created` 的处理是微任务、progress 是下一个端口消息（宏任务），只要本函数
   * 同步入链就一定排在它前面；中间多一次 await（原本的 `sessions.load`）就把顺序
   * 让出去了——那正是 2026-09-12「新会话第一句不落盘」的成因。
   */
  function settleFirstTurn(input: SubmitAgentInput, piSessionFile: string | null): Promise<void> {
    if (piSessionFile === null) return Promise.resolve();
    const now = Date.now();
    const chat = input.kind === "chat";
    const fromChat = chat ? null : parseChatHandoffSource(input.fromChat);
    return sessions.ensureSession({
      id: input.sessionId,
      title: "",
      titleSource: "derived",
      cwd: input.cwd,
      workspaceId: chat ? null : input.workspaceId,
      piSessionFile,
      pinned: false,
      archived: false,
      recentQueries: [],
      // 还没跑过一轮 = 没有账本。第一次 agent_settled 才落真值
      stats: null,
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel,
      // 入口页「新开专门的会话」：这条会话不自动压缩，落进 meta，之后每轮都按它装配
      ...(input.autoCompact === false ? { autoCompact: false } : {}),
      // 输入框旁的「这条先不共享」：跟 meta 一起落，早于第一条记录——上传服务从来看不到它是可共享的。
      // 载荷只认 true（别的值当没开，与没开关的旧界面一样）
      ...(input.keepLocal === true ? { keepLocal: true as const } : {}),
      ...(chat ? { kind: "chat" as const } : {}),
      ...askOrbitaMark(input),
      ...(fromChat === null ? {} : { fromChat }),
      createdAt: now,
      updatedAt: now,
    });
  }

  /**
   * `/skill:<target>` / `/mcp:<server>` / `/plugin:<name>` → 指令式调用块（任意位置、任意多条）：
   * 在用户原文**前面**拼一段硬措辞指令，点名的 skill 写明 SKILL.md 绝对路径、
   * 要求模型先用 read 工具读了再干活（渐进式披露：索引常驻 system prompt，正文
   * 以 tool result 身份按需进上下文，不内联进 user message）；点名的 MCP server
   * 写明 mcp__<server>__<tool> 工具名。查不到 / 读不出不再拦下整条消息，指令里
   * 如实写明「不要假装加载」。**组装在主进程**：名字与启用状态的真源在 store；
   * transcript 落组装后的全文，重放历史所见即所得（pi 无状态，每轮把历史喂回去，
   * 存原文再改写会打断 provider 的前缀缓存）。
   * `/plugin:<name>`：指令块写插件的工作流、入口技能路径（要求先 read）与看板句，不内联技能全文；
   * 没装 / 没启用 / 入口读不出如实写明（判定在 plugin/invoked.ts）。
   * target 先按 slug 匹配（面板插入的形态、文件系统安全字符集），再按 frontmatter 名。
   * 通道信封（子会话的投递文本）不组装：首行是 `<channel …>` 头，前面拼块会破
   * parseChannelPrompt 的识别；那不是用户输入，父模型要用 skill 自会在任务说明里
   * 写明路径。
   */
  const prependInvocationDirectives = async (
    text: string,
    workspaceId: string | null,
  ): Promise<string> => {
    if (parseChannelPrompt(text) !== null) return text;
    const tokens = findInvocationTokens(text);
    if (tokens.length === 0) return text;
    const skillTargets = [...new Set(tokens.filter((t) => t.kind === "skill").map((t) => t.target))];
    const mcpTargets = [...new Set(tokens.filter((t) => t.kind === "mcp").map((t) => t.target))];
    const pluginTargets = [...new Set(tokens.filter((t) => t.kind === "plugin").map((t) => t.target))];
    // 可用性判定与右栏选取模式共用 isSkillAvailable（选取面认的，发送时必然认）
    const available =
      skillTargets.length > 0
        ? (await skills.list()).filter((meta) => isSkillAvailable(meta, workspaceId))
        : [];
    // 插件技能规则与用户技能一致（按 slug、再按 name），排在用户技能之后：与开轮装配里「用户的赢」同序
    const pluginAvailable = skillTargets.length > 0 ? (await readPluginAssembly(workspaceId)).skills : [];
    const invokedSkills: InvokedSkill[] = [];
    for (const target of skillTargets) {
      const meta = matchSkillTarget(available, target);
      if (meta === null) {
        const fromPlugin = matchSkillTarget(pluginAvailable, target);
        invokedSkills.push(fromPlugin === null ? { target, problem: "not-found" } : { target, location: fromPlugin.file });
        continue;
      }
      // 正文不进消息，read 只为探知可读（存储损坏的 skill 与查不到同样如实写明）
      const content = await skills.read(meta.slug);
      if (content === null) {
        invokedSkills.push({ target, problem: "unreadable" });
        continue;
      }
      invokedSkills.push({ target, location: join(skills.storeRoot(), meta.slug, "SKILL.md") });
    }
    const invokedMcps: InvokedMcp[] = [];
    if (mcpTargets.length > 0) {
      // 与这一轮实际装配的 MCP 同一份：全局 ∪ 工作区 .mcp.json——工作区里配的 server 也要认得出
      const servers = await readMcpServers(workspaceId, (await readPluginAssembly(workspaceId)).mcpServers);
      for (const target of mcpTargets) {
        const server = servers[target];
        invokedMcps.push({ target, available: server !== undefined && server.disabled !== true });
      }
    }
    const invokedPlugins: InvokedPlugin[] = [];
    if (pluginTargets.length > 0) {
      const views = await plugins.listViews().catch(() => []);
      const assembly = await readPluginAssembly(workspaceId);
      for (const target of pluginTargets) {
        const view = views.find((each) => each.origin === "plugin" && each.id === `plugin:${target}`);
        // 入口技能文件：只认这一轮装配里的（撞名被丢的不算），且确实读得到
        const files = new Map(assembly.skills.filter((skill) => skill.plugin === target).map((skill) => [skill.slug, skill.file]));
        const readable = new Map<string, string>();
        for (const [slug, file] of files) {
          if (await access(file).then(() => true, () => false)) readable.set(slug, file);
        }
        invokedPlugins.push(invokedPluginOf(target, view, workspaceId, (slug) => readable.get(slug) ?? null));
      }
    }
    return composeInvocationPrompt(text, invokedSkills, invokedMcps, invokedPlugins);
  };

  /**
   * 发一轮（`agent:submit` handler 的函数体，抽出来是因为子会话的派出/投递
   * 也要开同一种轮——`applyDelegate` / `deliverToChild`（channel/requests.ts）
   * 拿的就是这个函数，不重新拼一遍 turnFields/readDirectories 那一整套装配）。
   */
  async function submitTurn(
    input: SubmitAgentInput,
    /**
     * 这一轮是谁发起的。默认 `user`（renderer 手点发出去的）；自动化在 `deliverAutomationRun` /
     * `launchAutomationRun` 里传 `automation`——`this_session` 会把一轮投回用户的会话，那条会话
     * 本身是主会话，但它不是用户发起的，电脑使用不能为它弹一个看不见的授权。
     */
    origin: ComputerUseTurnOrigin = "user",
  ): Promise<void> {
    await sendTurn(input, origin);
    await openRefsAfterSend(input, origin, openRefsOnSend);
  }

  async function sendTurn(input: SubmitAgentInput, origin: ComputerUseTurnOrigin): Promise<void> {
    const provider = await resolveForTurn(input.providerId);
    // 解析成功之后才动旧轮：resolveForTurn 失败时旧轮其实还在跑，提前 cancel 会让
    // 那个工具回一句「这一轮已停止」——说了没发生的事（2026-11-27 验收建议）。
    // 记发起者与作废旧轮在同一拍：两者描述的都是「这一轮要换了」。
    setTurnOrigin(input.sessionId, origin);
    onTurnAbandoned(input.sessionId);
    if (await isChatTurn(input)) {
      const payload = await chatTurnPayload(input);
      await settleFirstTurn(input, await host.submit({ type: "submit", text: input.text, chat: true, ...payload, ...(await chatTurnFields(input, provider, input.autoCompact, payload.files)) }));
      await maybeGenerateTitle(input);
      return;
    }
    const text = await prependInvocationDirectives(input.text, input.workspaceId);
    // 意图系统（实验）：开关开着才装配（intent / backfill）与存档（ingest）。
    // 返回空对象时命令与 main 一字不差
    const intentEnv = await readIntentEnv(input.sessionId, text);
    if (intentEnv.ingest) intentIngest?.begin(input.sessionId, text, input.pasted ?? []);
    await beginMemoryTurn(input.sessionId, text);
    const automationTools = await readAutomationTools(input.sessionId);
    const capabilities = await readCapabilities(input.workspaceId);
    const piSessionFile = await host.submit({
      type: "submit",
      text,
      sessionMemory: true,
      ...(automationTools ? { automationTools: true } : {}),
      ...(await readSubAgentEnv(input)),
      ...(await sentImages(input)),
      ...(await withHandoffFiles(input, await sentFileRefs(input))),
      ...(input.pasted !== undefined && input.pasted.length > 0 ? { pasted: input.pasted } : {}),
      ...(intentEnv.intent !== undefined ? { intent: intentEnv.intent } : {}),
      ...(intentEnv.backfill !== undefined ? { backfill: intentEnv.backfill } : {}),
      ...(await readAnswerPreferences(input.workspaceId)),
      ...turnFields(input, provider, piSessionDir, attachmentDirOf(input.sessionId), protectedPaths, {
        skillsDirs: capabilities.skillsDirs,
        directories: await readDirectories(input),
        mcpServers: capabilities.mcpServers,
        compaction: await readCompaction(input.sessionId, input.autoCompact),
        gitAttribution: await readGitAttribution(),
        attributionLanguage: await readAttributionLanguage(),
        workspaceName: await workspaceNameOf(input.workspaceId),
        planFirst: await readPlanFirst(), pluginTools: true, cloudSessions: interconnectActive(capabilities.interconnect, await readCloudSessions()), featuresOff: await readFeaturesOff(),
        computerUse: await readComputerUse(),
      }),
    });
    await settleFirstTurn(input, piSessionFile);
    await maybeGenerateTitle(input);
  }

  async function maybeGenerateTitle(input: SubmitAgentInput): Promise<void> {
    // 标题生成（C-3）：门禁是 meta 的 titleSource 仍是 derived——用户改过名（user）
    // 或已生成过（auto）就不试；失败不改门禁，下一条用户消息自然重试。
    // fire-and-forget：生成在 agent 进程并发跑，这里不等它，成败也不碰发送。
    // 子会话（2026-09-23）：input.text 是投递信封时不生成标题——信封不是用户说的话，
    // 拿它起标题会把 `<channel from="parent" …>` 这类机器文本喂给标题模型。
    // 只发图、没有字的消息同样不生成——标题模型拿不到图，对着空串只会编；门禁不动，下一条带字的消息再试。
    // 引用块剥掉再判：标题要概括的是用户这句话，不是被引用的那段（只发引用同理不生成）。
    const ownWords = withoutQuotes(input.text);
    if (
      ownWords.trim() !== "" &&
      parseChannelPrompt(input.text) === null &&
      (await sessions.needsAutoTitle(input.sessionId))
    ) {
      host.generateTitle(input.sessionId, ownWords, await readChoreModel());
    }
  }

  ipcMain.handle(ipcChannels.agentSubmit, (_e, input: SubmitAgentInput): Promise<void> => submitTurn(input));
  ipcMain.handle(ipcChannels.agentAbort, (_e, sessionId: string) => {
    // 停止：挂起的电脑授权提问随这一轮作废（cancelled，不写 meta；见 consent.ts）
    onTurnAbandoned(sessionId);
    return host.abort(sessionId);
  });
  ipcMain.handle(ipcChannels.agentLivePhases, (): LiveSessionPhases => livePhases());
  ipcMain.handle(ipcChannels.agentInterrupt, async (_e, input: SubmitAgentInput): Promise<void> => {
    await interruptTurn(input);
    await openRefsAfterSend(input, "user", openRefsOnSend);
  });
  async function interruptTurn(input: SubmitAgentInput): Promise<void> {
    // interrupt：旧轮按抢跑结束（**不发 idle**），挂起的授权提问同样要作废。
    // 仍是用户发起的（输入框里手点“立即发送”），发起者记 `user`。
    const provider = await resolveForTurn(input.providerId);
    // 同 submitTurn：provider 解析失败时旧轮还在跑，不能先说完“已停止”
    setTurnOrigin(input.sessionId, "user");
    onTurnAbandoned(input.sessionId);
    if (await isChatTurn(input)) {
      const payload = await chatTurnPayload(input);
      await settleFirstTurn(input, await host.interrupt({ type: "interrupt", text: input.text, chat: true, ...payload, ...(await chatTurnFields(input, provider, input.autoCompact, payload.files)) }));
      return;
    }
    // interrupt 是排队消息的「立即发送」分支（会话还忙碌时）：与 submit 同一份组装，
    // 否则 /skill: 在这条路径以字面文本喂给模型
    const text = await prependInvocationDirectives(input.text, input.workspaceId);
    const intentEnv = await readIntentEnv(input.sessionId, text);
    if (intentEnv.ingest) intentIngest?.begin(input.sessionId, text, input.pasted ?? []);
    await beginMemoryTurn(input.sessionId, text);
    const automationTools = await readAutomationTools(input.sessionId);
    const capabilities = await readCapabilities(input.workspaceId);
    const piSessionFile = await host.interrupt({ type: "interrupt", text, sessionMemory: true, ...(automationTools ? { automationTools: true } : {}), ...(await readSubAgentEnv(input)), ...(await sentImages(input)), ...(await sentFileRefs(input)), ...(input.pasted !== undefined && input.pasted.length > 0 ? { pasted: input.pasted } : {}), ...(intentEnv.intent !== undefined ? { intent: intentEnv.intent } : {}), ...(intentEnv.backfill !== undefined ? { backfill: intentEnv.backfill } : {}), ...(await readAnswerPreferences(input.workspaceId)), ...turnFields(input, provider, piSessionDir, attachmentDirOf(input.sessionId), protectedPaths, { skillsDirs: capabilities.skillsDirs, directories: await readDirectories(input), mcpServers: capabilities.mcpServers, compaction: await readCompaction(input.sessionId, input.autoCompact), gitAttribution: await readGitAttribution(), attributionLanguage: await readAttributionLanguage(), workspaceName: await workspaceNameOf(input.workspaceId), computerUse: await readComputerUse(), planFirst: await readPlanFirst(), pluginTools: true, cloudSessions: interconnectActive(capabilities.interconnect, await readCloudSessions()), featuresOff: await readFeaturesOff() }) });
    await settleFirstTurn(input, piSessionFile);
  }
  ipcMain.handle(ipcChannels.agentCompact, async (_e, input: CompactAgentInput): Promise<void> => {
    const provider = await resolveForTurn(input.providerId);
    // 手动压缩先抢跑旧轮（同样不发 idle）：旧轮挂起的授权提问一并作废。
    // 压缩轮不跑工具，发起者仍记 `user`（同一处规则，不按调用点各写一份）。
    setTurnOrigin(input.sessionId, "user");
    onTurnAbandoned(input.sessionId);
    if (await isChatTurn(input)) {
      const chatFile = await host.compact({ type: "compact", chat: true, ...(input.instructions !== undefined ? { instructions: input.instructions } : {}), ...(await chatTurnFields(input, provider)) });
      if (chatFile !== null) await sessions.setPiSessionFile(input.sessionId, chatFile);
      return;
    }
    const capabilities = await readCapabilities(input.workspaceId);
    const piSessionFile = await host.compact({ type: "compact", ...(input.instructions !== undefined ? { instructions: input.instructions } : {}), ...turnFields(input, provider, piSessionDir, attachmentDirOf(input.sessionId), protectedPaths, { skillsDirs: capabilities.skillsDirs, directories: await readDirectories(input), mcpServers: capabilities.mcpServers, compaction: await readCompaction(input.sessionId), gitAttribution: await readGitAttribution(), attributionLanguage: await readAttributionLanguage(), workspaceName: await workspaceNameOf(input.workspaceId), computerUse: await readComputerUse(), planFirst: await readPlanFirst(), pluginTools: true, cloudSessions: interconnectActive(capabilities.interconnect, await readCloudSessions()), featuresOff: await readFeaturesOff() }) });
    if (piSessionFile !== null) await sessions.setPiSessionFile(input.sessionId, piSessionFile);
  });

  ipcMain.handle(
    ipcChannels.agentSetThinkingLevel,
    async (_e, sessionId: string, level: ThinkingLevel) => {
      // 只落 meta，不经 agent 进程：无状态 runtime 每轮从 meta 装配开轮载荷，
      // 改档即改下一轮。clamp 后的真值由开轮的 thinking 事件回来说
      await sessions.setThinkingLevel(sessionId, level);
    },
  );

  ipcMain.handle(
    ipcChannels.agentSetModel,
    async (_e, sessionId: string, providerId: string, modelId: string) => {
      // provider 在这里装配（含 key）再传给 runtime——renderer 永远不碰密钥。
      // meta 不在此落：成功与否由 runtime 的 model / failed 事件定，recorder 统一落盘。
      const provider = await resolveForTurn(providerId);
      await host.setModel(sessionId, provider, modelId);
    },
  );

  ipcMain.handle(
    ipcChannels.agentAnswerIntentConfirm,
    (_e, requestId: string, decision: IntentConfirmDecision) => host.answerIntentConfirm(requestId, decision),
  );

  return { submitTurn };
}

/** agent 进程的事件 → 所有主窗口（沙盒浏览器窗口的工具条不收，见 window/main-windows.ts） */
export function broadcastAgentEvent(event: unknown): void {
  for (const window of mainWindows.list()) {
    window.webContents.send(ipcChannels.agentEvent, event);
  }
}
