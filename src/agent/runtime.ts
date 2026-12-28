/**
 * agent runtime —— 跑在 Electron utility 进程里的 pi 宿主。
 *
 * 为什么单独一个进程（guideline §二）：工具结果的大字符串处理与 JSON 序列化会和 UI
 * 抢事件循环；内核崩溃不该带走窗口与未落盘的会话；而且这是最难后补的一刀。
 *
 * **pi 只当无状态循环**（B2，2026-09-11）：每轮 open → 跑 → dispose，
 * 不跨轮持有 AgentSession 对象。「对象在不在」这个问题消失，只剩「在不在跑」，
 * 由 `running` 按真值回答；跨轮要记住的东西（回声对账、标题鉴权面）
 * 全在 `ledger`——它不持有任何 pi 对象。prompt cache 不受影响：缓存在 provider
 * 服务端按请求前缀命中，与客户端是否持有对象无关。
 *
 * 本文件只做三件事：起 pi 的 AgentSession、把它的事件经 TranscriptAdapter 翻成
 * pi-protocol 的 progress、经 parentPort 发回主进程。**不碰 UI，不碰持久化路径策略。**
 */
import { randomUUID } from "node:crypto";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import type { AgentCommand, AgentEvent, ProviderSecrets } from "../shared/agent-ipc.ts";
import type { MemoryRecallOutcome } from "../shared/memory.ts";
import type { FeatureId } from "../shared/settings.ts";
import {
  registerAndResolveModel,
  toBuiltinProvider,
  type PiModel,
} from "./model-registration.ts";
import { CATALOG_REFRESH_EVERY_MS, CatalogRefresher, createModelRuntime, refreshCatalogs } from "./model-catalog.ts";
import { fetchTokenrhythmCatalog, tokenrhythmCachePath } from "./tokenrhythm-catalog.ts";
import { createToolCallGate, ENABLED_BUILTIN_TOOLS, type PiExtensionApi } from "./permission.ts";
import { LINKED_AGENT_TOOLS } from "../shared/remote-agent.ts";
import { createShellPathResolver } from "./shell-path.ts";
import { TranscriptAdapter, type AdaptableEvent } from "./transcript-adapter.ts";
import { forModel, preparePromptImages } from "./prompt-images.ts";
import { attachmentBlocks, composePromptText, splitEchoBlocks } from "../shared/prompt-attachments.ts";
import { buildRulesInventory } from "../shared/context-inventory.ts";
import { abortCycle, killCycle, startCycle, type CycleSlot } from "./turn-cycle.ts";
import { adaptSystemPrompt } from "./prompt-narration.ts";
import { chatSystemPrompt } from "./chat-prompt.ts";
import { chatFoldersOf, chatSessionTools, createChatPathGate } from "./chat-tools.ts";
import { ccBillingPatch } from "./cc-billing-patch.ts";
import {
  attachMemoryBlocks,
  buildMemoryBlock,
  MEMORY_ATTACH_ENTRY,
  memoryAttachments,
  type TurnMemoryAttach,
} from "./memory-inject.ts";
import { applyBillingStreamPatch } from "./cc-billing-stream.ts";
import { applyCacheRetentionPatch } from "./cache-retention.ts";
import { createTurnFailureTracker } from "./turn-failure.ts";
import { normalizeGeneratedTitle, TITLE_SYSTEM_PROMPT } from "./title.ts";
import { GREETING_SYSTEM_PROMPT, greetingPrompt, parseGreetingReply } from "./greeting-check.ts";
import { FOCUS_SUMMARY_SYSTEM_PROMPT, parseSummaryReply } from "./focus-summary.ts";
import { planBranchCut } from "./branch-cut.ts";
import { withOpencodeSession } from "./opencode-session.ts";
import { movePiBook, revertPiBook, undoPiBook } from "./pi-book-edit.ts";
import { TurnFileTracker } from "./file-tracker.ts";
import { measureMedia } from "./media-duration.ts";
import {
  capMediaArtifacts,
  foldWebArtifacts,
  dropSavedPages,
  makeWebAccept,
  noteSessionWrite,
  scanWebArtifacts,
  ToolWindows,
  webScanRoots,
  WEB_ARTIFACT_MTIME_SLACK_MS,
  type ScanRoot,
  type WebScanResult,
} from "./web-artifacts.ts";
import { injectUserContext, turnAnswerPreferences } from "./user-context.ts";
import { gitAttributionGuideline } from "./git-attribution.ts";
import { joinSystemPrompt, orbitaSystemSegments, type PromptSegment } from "./system-prompt.ts";
import { diffFingerprints, promptFingerprints, stabilityLogLine } from "./prompt-stability.ts";
import {
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_ATTEMPTS,
  retryVisibleToUi,
} from "./retry-policy.ts";
import { AUTOMATION_TOOL_NAMES, createAutomationTools } from "./automation-tools.ts";
import { createChannelTools } from "./channel-tools.ts";
import { createSubAgentTools, SUB_AGENT_TOOL_NAMES } from "./sub-agent-tools.ts";
import { McpHub } from "./mcp.ts";
import { createImageTools } from "./image-tools.ts";
import { attachGoalLedger, type LedgerAttachCache } from "./goal-compaction.ts";
import { createGoalTools } from "./goal-tools.ts";
import { createPlanGate, createPlanTools, type PlanToolOptions } from "./plan-tools.ts";
import { createDocxTools } from "./docx-tools.ts";
import { createDocTools } from "./doc-tools.ts";
import { createPdfTools } from "./pdf-tools.ts";
import { createSlidesTools } from "./slides-tools.ts";
import { createPluginTools, PLUGIN_TOOL_NAMES } from "./plugin-tools.ts";
import { RequestBroker } from "./request-broker.ts";
import { withoutSwitchedOff } from "./feature-tools.ts";
import { createPreferenceTool, createStoreTools } from "./store-tools.ts";
import { createMemoryTools, MEMORY_TOOL_NAMES } from "./memory-tools.ts";
import { createReadOthersTool, createTaskTools } from "./task-tools.ts";
import { createHandoffTools, HANDOFF_TOOL_NAMES } from "./handoff-tools.ts";
import { createLinkedTools } from "./linked-tools.ts";
import { linkedPlaceBlock } from "./linked-place-prompt.ts";
import { createLinkedSubTools, helperSubStarter, linkedSubResultIsError } from "./linked-sub-tools.ts";
import { LINKED_SUB_TOOL, linkedSubToolOn } from "../shared/linked-sub.ts";
import { LINKED_TOOL_NAMES } from "../shared/linked-computer.ts";
import { createBrowserTools } from "./browser-tools.ts";
import { COMPUTER_USE_TOOL_NAMES, computerUseTurnPlan, createComputerUseTools } from "./computer-tools.ts";
import { createSandboxBrowserTools, SANDBOX_BROWSER_TOOL_NAMES } from "./sandbox-tools.ts";
import { createTerminalTools, TERMINAL_TOOL_NAMES } from "./terminal-tools.ts";
import { createLatexTools, LATEX_TOOL_NAMES } from "./latex-tools.ts";
import { createOfficeTools, OFFICE_TOOL_NAMES } from "./office-tools.ts";
import { createDocxExportTools, DOCX_EXPORT_TOOL_NAMES } from "./docx-export-tools.ts";
import {
  applyRecallEvent,
  composeAttachmentPrompt,
  composeIntentPrompt,
  initialRecallCard,
  INTENT_GATE_OFF,
  stagesOfCard,
  type IntentContextFile,
  type IntentRecallTiming,
} from "../shared/intent-recall.ts";
import { intentQuestionText } from "../shared/intent-lab.ts";
import { runIntentRecall, submitIntentFeedback } from "./intent-recall-client.ts";
import { IntentConfirmWaiter } from "./intent-confirm-wait.ts";
import { intentContextPath, writeIntentContextFiles } from "./intent-context-file.ts";
import type { IntentRecallRecord } from "../shared/session.ts";
import {
  COMPACTION_DEFAULT,
} from "../shared/settings.ts";
import {
  compactionBoundaryTimestamp,
  compactionKeepRecentTokens,
  compactionReserveTokens,
  type TurnTiming,
} from "./compaction-settings.ts";

import { preferIPv4 } from "../shared/dial-v4.ts";
import { join } from "node:path";
import {
  IMAGE_BUDGET_ENTRY,
  IMAGE_REFS_ENTRY,
  hashImage,
  planImageBudget,
  readImageBudgetBook,
  type ContextMessage,
  type ImageBudgetMark,
} from "./image-byte-budget.ts";
import { currentReplyLang } from "./reply-language.ts";

// pi-ai 的模型调用与 main 同一个坑（同一台机器、同一个全局 fetch）
preferIPv4();

type ParentPortLike = {
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
  start?(): void;
};

const parentPort = (process as typeof process & { parentPort?: ParentPortLike }).parentPort;
if (!parentPort) {
  console.error("[agent-runtime] 没有 parentPort——本文件只能作为 Electron utility 进程运行");
  process.exit(1);
}

function send(event: AgentEvent): void {
  parentPort?.postMessage(event);
}

/**
 * 用量快照（token / 花费 / 上下文余量）推给 UI。pi 的本子从盘加载全部 usage 记录，
 * 所以唤醒的旧会话拿到的是跨重启累计值。推送粒度与 pi 的数据粒度对齐——usage
 * 跟着每次 LLM 响应落地，所以每条 assistant 消息完成（message_end）推一次；
 * 开机后、压缩结束、整轮落定再各兜一次。单条消息流式期间 usage 还没回来，不推。
 *
 * **只搬界面要显示的那几项**（D1）：显式列出而不是整个对象透传，契约声明了搬哪几项，
 * pi 以后加字段时不该悄悄从这里漏进 renderer。
 *
 * `persist` 只在「这一轮真的告一段落」的时机带上（settled / 压缩结束 / 开机）：
 * 界面要跟着每条消息走，而磁盘只需要上一次跑完时的快照。不分的话一轮 30 个工具就是 30 次原子写。
 *
 * 读不出来就安静跳过：用量是给人看的一行字，不该由它决定一轮对话成不成立。
 */
function pushStats(sessionId: string, session: AgentSession, persist?: true): void {
  try {
    const stats = session.getSessionStats();
    const usage = stats.contextUsage;
    send({
      type: "stats",
      sessionId,
      stats: {
        tokens: {
          input: stats.tokens.input,
          output: stats.tokens.output,
          cacheRead: stats.tokens.cacheRead,
          cacheWrite: stats.tokens.cacheWrite,
          total: stats.tokens.total,
        },
        cost: stats.cost,
        contextUsage:
          usage === undefined
            ? null
            : {
                tokens: usage.tokens ?? null,
                contextWindow: usage.contextWindow,
                percent: usage.percent ?? null,
              },
      },
      ...(persist === true ? { persist } : null),
    });
  } catch (cause) {
    console.error("[agent] 读用量失败", sessionId, cause);
  }
}

/**
 * 轮落定的文件账上报：主进程写快照 blob、落 FileTurnRecord 并广播给轮尾卡片。
 * 没有改动的轮不发（不落空记录）；报失败只记日志——快照是回退能力的代价面，
 * 不是对话的依赖面，坏一条日志好过砸一轮对话。
 *
 * 旁路网页产物（web-artifacts.ts）在同一处结算：轮尾扫一遍、按 mtime ≥ 开轮时刻
 * 收「本轮新出现」的网页文件，扣掉已在文件账里的路径；命中数超过批量上限就
 * 折叠成计数（webArtifactsBatch），不逐个列。扫描失败只丢旁路那一栏，文件账照报。
 */
async function reportFileTurn(
  sessionId: string,
  tracker: TurnFileTracker,
  webWatch: WebArtifactWatch,
): Promise<void> {
  try {
    // 文件账与旁路扫描并行——轮尾收尾不该被其中一边白等
    const [changes, scan] = await Promise.all([
      tracker.finalize(),
      scanWebArtifactsLogged(webWatch),
    ]);
    const tracked = new Set(changes.map((change) => change.path));
    const folded = foldWebArtifacts(scan.paths.filter((path) => !tracked.has(path)));
    // 音视频候选：同一次扫描顺带收的，全部报上来（卡片再按回答点名筛）；顺手量一遍时长，量不到的不带
    const mediaArtifacts = await measureMedia(capMediaArtifacts(scan.mediaPaths.filter((path) => !tracked.has(path))));
    if (changes.length > 0 || folded.webArtifacts.length > 0 || folded.webArtifactsBatch !== undefined || mediaArtifacts.length > 0) {
      send({
        type: "fileTurn",
        sessionId,
        changes,
        ...(folded.webArtifacts.length > 0 ? { webArtifacts: folded.webArtifacts } : {}),
        ...(folded.webArtifactsBatch !== undefined ? { webArtifactsBatch: folded.webArtifactsBatch } : {}),
        ...(mediaArtifacts.length > 0 ? { mediaArtifacts } : {}),
      });
    }
  } catch (cause) {
    console.error("[agent] 轮尾文件账没报出去（回退会缺这一轮的快照）", sessionId, cause);
  }
}

/**
 * 本轮的网页产物旁路：扫描根（含各自的预算）+ 开轮时刻。类型在 OpenedTurn /
 * TurnParts 上透传，轮尾 reportFileTurn 按它扫描。
 */
interface WebArtifactWatch {
  sessionId: string;
  roots: ScanRoot[];
  /** 开轮时刻（Date.now()）：轮尾扫描收 mtime ≥ startedAt − slack 的文件 */
  startedAt: number;
  /** 本轮脚本类工具（bash / 终端 / 外接工具）的执行窗口：旁路网页的 mtime 必须落在里面 */
  windows: ToolWindows;
}

/** 扫一遍并处理好日志面：截断 warn、失败按空结果（本轮没有旁路产物，不让扫描拖砸轮尾）。 */
async function scanWebArtifactsLogged(watch: WebArtifactWatch): Promise<WebScanResult> {
  const { roots, startedAt } = watch;
  try {
    const windows = watch.windows.snapshot(Date.now());
    // 本轮没跑过脚本类工具：不可能有旁路产物，也就不必扫盘（顺带省掉大目录的遍历）
    if (windows.length === 0) return { paths: [], mediaPaths: [], truncated: false };
    const result = await scanWebArtifacts(roots, startedAt - WEB_ARTIFACT_MTIME_SLACK_MS, undefined, {
      accept: makeWebAccept(watch.sessionId, windows, startedAt),
    });
    // 从网上存下来的页面（canonical / og:url 指向 http）是原料，不是本轮产物
    const paths = await dropSavedPages(result.paths);
    if (result.truncated) {
      console.warn(
        `[web-artifacts] 扫描撞条目上限被截断（本轮网页产物可能漏报）roots=${roots
          .map((entry) => entry.root)
          .join(" | ")}`,
      );
    }
    return { ...result, paths };
  } catch (cause) {
    console.error("[web-artifacts] 扫描失败，本轮按没有旁路网页产物处理", cause);
    return { paths: [], mediaPaths: [], truncated: false };
  }
}

/**
 * 手动压缩的两项临时调参，完事恢复（wafo 2026-09-03 裁决：用户意愿优先）。
 *
 * 1. **思考档按到 off**。压缩本来就是全应用最重的一次请求——pi 给摘要另起
 *    sessionId 并 `cacheRetention: "none"`（compaction.ts:571），没有 prompt cache
 *    可用，要把整段历史从头 prefill；而 compaction.ts:549 又把会话当前的思考档
 *    原样带进去——模型先吐一大段 reasoning 再吐摘要。摘要是结构化提取不是推理
 *    （pi 的 system prompt 自己写着 ONLY output the structured summary），
 *    这种活儿不需要先想一想。
 *
 * 2. **keepRecentTokens 临时降到 0**。pi 的 prepareCompaction 按「保留最近
 *    20k token」找切点，找不到可摘要的消息就抛 "Nothing to compact (session
 *    too small)"。UI 已经改成两段式确认（价值不大都让用户自己决定），内核侧
 *    不该再有第二道门把用户意愿挡回去。压完恢复原值——自动压缩的节奏不受影响。
 *
 * 只盖得住手动压缩；自动压缩（threshold / overflow）走 pi 自己的循环，不经过这里。
 */
async function withManualCompactionTuning<T>(session: AgentSession, run: () => Promise<T>): Promise<T> {
  const beforeThinking = session.thinkingLevel;
  const beforeCompaction = session.settingsManager.getCompactionSettings();
  session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 0 } });
  if (beforeThinking !== "off") session.setThinkingLevel("off");
  // 思考关没关在界面上感知不出来——落一条日志给验收用
  console.error(
    `[compact] thinking ${beforeThinking} → off，keepRecentTokens → 0（原 ${beforeCompaction.keepRecentTokens ?? "默认 20000"}）`,
  );
  try {
    return await run();
  } finally {
    session.settingsManager.applyOverrides({ compaction: beforeCompaction });
    session.setThinkingLevel(beforeThinking);
    console.error(`[compact] 完成，thinking 恢复 ${beforeThinking}，keepRecentTokens 恢复原值`);
  }
}

/**
 * 家务活模型（起名等小活专用）的鉴权面。**密钥不能沿用账本里的**——账本里那把是会话当前
 * provider 的，拿它去调另一家只会 401。
 */
interface ResolvedChoreModel {
  model: PiModel;
  apiKey: string;
  headers?: Record<string, string>;
}

/**
 * 解析家务活模型（设置里的 choreModel，主进程已把密钥面装配好）。
 * 自建一次性 ModelRuntime 走同一套「注册 + 解析」（同 setLedgerModel）：
 * 「能不能用某个模型」在本仓只应该有一套真相。
 * 解不出来返回 null，由调用方退回会话模型——用户删了那家 provider 不该
 * 连带把标题停掉。
 */
async function resolveChoreModel(
  payload: NonNullable<Extract<AgentCommand, { type: "generateTitle" }>["model"]>,
): Promise<ResolvedChoreModel | null> {
  try {
    const runtime = await createModelRuntime();
    const model = registerAndResolveModel(runtime, payload.provider, payload.modelId);
    if (model === undefined) {
      console.warn(`[title] 指定的 ${payload.provider.id}/${payload.modelId} 解析不到，退回会话模型`);
      return null;
    }
    return {
      model,
      apiKey: payload.provider.apiKey,
      ...(payload.provider.headers ? { headers: payload.provider.headers } : {}),
    };
  } catch (cause) {
    console.warn("[title] 指定模型装配失败，退回会话模型：", cause);
    return null;
  }
}

/** 「只随手发了一句」检查一批的硬上限（主进程那头 2 分钟兜底，这里先放手） */
const GREETING_TIMEOUT_MS = 90_000;

/**
 * 迁移的「只随手发了一句 hi / test」检查（greeting-check.ts）：一次独立的 `completeSimple`，
 * 模型与密钥面由主进程装好（子会话模型或兜底模型）。结果经 `greetingsClassified` 回执；
 * 模型解不出、调用出错、回复读不懂都回 null 并带原因——用户在页面上等着这一步，失败要说出来。
 */
async function classifyGreetings(command: Extract<AgentCommand, { type: "classifyGreetings" }>): Promise<void> {
  const fail = (error: string): void => {
    send({ type: "greetingsClassified", requestId: command.requestId, throwaway: null, error });
  };
  try {
    const runtime = await createModelRuntime();
    const model = registerAndResolveModel(runtime, command.provider, command.modelId);
    if (model === undefined) {
      fail(`unknown model "${command.provider.id}/${command.modelId}"`);
      return;
    }
    const response = await completeSimple(
      model,
      {
        systemPrompt: GREETING_SYSTEM_PROMPT,
        messages: [{ role: "user", content: greetingPrompt(command.messages), timestamp: Date.now() }],
      },
      {
        apiKey: command.provider.apiKey,
        maxTokens: 2048,
        timeoutMs: GREETING_TIMEOUT_MS,
        signal: AbortSignal.timeout(GREETING_TIMEOUT_MS),
        // 选中的模型可能是 OAuth Claude：completeSimple 不经主循环的扩展通路，
        // 车道改写要随 options 带上（非 OAuth payload 原样过，见 cc-billing-patch.ts）
        onPayload: ccBillingPatch,
        ...(command.provider.headers ? { headers: command.provider.headers } : {}),
      },
    );
    if (response.stopReason === "error") {
      fail(response.errorMessage ?? `${model.id} returned an error`);
      return;
    }
    let output = "";
    for (const block of response.content) {
      if (block.type === "text") output += block.text;
    }
    const throwaway = parseGreetingReply(output, command.messages.length);
    if (throwaway === null) {
      console.warn(`[greetings] ${model.id} 的回复读不懂，原文前 200 字：${JSON.stringify(output.slice(0, 200))}`);
      fail(`${model.id}'s reply couldn't be read`);
      return;
    }
    send({ type: "greetingsClassified", requestId: command.requestId, throwaway });
  } catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
  }
}

/** 专注收工小结的硬上限（主进程那头 220 秒兑底，这里先放手）：素材比问候检查大得多 */
const FOCUS_SUMMARY_TIMEOUT_MS = 180_000;

/**
 * 专注模式的收工小结（focus-summary.ts）：一次独立的 `completeSimple`，模型与密钥面
 * 由主进程装好（家务活模型，缺席时主进程已回退到上次使用的模型）。结果经
 * `focusSummarized` 回执；模型解不出、调用出错、回复读不懂都回 null 并带原因——
 * 界面上等着这张卡，失败要说出来。每条失败路径都在这里落一条 warn（requestId /
 * 模型 / 原因），否则卡上只有一句笼统的话，事后无法归因。
 */
async function summarizeFocus(command: Extract<AgentCommand, { type: "summarizeFocus" }>): Promise<void> {
  const fail = (reason: string): void => {
    console.warn(
      `[focus-summary] ${command.requestId} 失败（${command.provider.id}/${command.modelId}）：${reason}`,
    );
    send({ type: "focusSummarized", requestId: command.requestId, bullets: null, error: reason });
  };
  try {
    const runtime = await createModelRuntime();
    const model = registerAndResolveModel(runtime, command.provider, command.modelId);
    if (model === undefined) {
      fail(`unknown model "${command.provider.id}/${command.modelId}"`);
      return;
    }
    const response = await completeSimple(
      model,
      {
        systemPrompt: FOCUS_SUMMARY_SYSTEM_PROMPT,
        messages: [{ role: "user", content: command.prompt, timestamp: Date.now() }],
      },
      {
        apiKey: command.provider.apiKey,
        maxTokens: 2048,
        timeoutMs: FOCUS_SUMMARY_TIMEOUT_MS,
        signal: AbortSignal.timeout(FOCUS_SUMMARY_TIMEOUT_MS),
        onPayload: ccBillingPatch,
        ...(command.provider.headers ? { headers: command.provider.headers } : {}),
      },
    );
    if (response.stopReason === "error") {
      fail(response.errorMessage ?? `${model.id} returned an error`);
      return;
    }
    let output = "";
    for (const block of response.content) {
      if (block.type === "text") output += block.text;
    }
    const bullets = parseSummaryReply(output);
    if (bullets === null) {
      // 原文单独打一条（fail 那条只说“读不懂”，不给原文）；成功路径一条不落
      console.warn(`[focus-summary] ${model.id} 的回复读不懂，原文前 200 字：${JSON.stringify(output.slice(0, 200))}`);
      fail(`${model.id}'s reply couldn't be read`);
      return;
    }
    send({ type: "focusSummarized", requestId: command.requestId, bullets });
  } catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
  }
}

/** 探测的硬上限（主进程那头 60 秒兑底，这里先放手） */
const PROBE_TIMEOUT_MS = 45_000;

/**
 * 连接探测（Test 的 OAuth 路由）：一次独立的 `completeSimple`——与真会话同一个
 * pi 客户端（官方 SDK + 全套身份头），这是它存在的全部理由：主进程裸 fetch
 * 的探测已被上游分类为非 Claude Code 流量而 429。模型没选时用声明清单第一个。
 * 任何非 error 的响应（含 max_tokens 到顶）都算连通——凭据过了、模型应了。
 */
async function probeProvider(command: Extract<AgentCommand, { type: "probeProvider" }>): Promise<void> {
  const reply = (ok: boolean, message: string): void => {
    send({ type: "providerProbed", requestId: command.requestId, ok, message });
  };
  try {
    const runtime = await createModelRuntime();
    const model = registerAndResolveModel(runtime, command.provider, command.modelId);
    if (model === undefined) {
      reply(false, `unknown model "${command.provider.id}/${command.modelId}"`);
      return;
    }
    const response = await completeSimple(
      model,
      { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      {
        apiKey: command.provider.apiKey,
        // 64 是硬上限不是目标：够模型吐一个字；思考型烧光了也是 max_tokens 而非 error，仍算连通
        maxTokens: 64,
        timeoutMs: PROBE_TIMEOUT_MS,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        // 探测的使命就是复刻真会话的 Claude Code 形状：OAuth 车道上同样要带上
        // billing header、去掉身份块，否则 opus-5-5 这类新模型会以
        // claude_code_version_too_old 拒绝探测，而真会话其实是通的
        onPayload: ccBillingPatch,
        ...(command.provider.headers ? { headers: command.provider.headers } : {}),
      },
    );
    if (response.stopReason === "error") {
      reply(false, response.errorMessage ?? `${model.id} returned an error`);
      return;
    }
    reply(true, `Connected — ${model.id} responded.`);
  } catch (cause) {
    reply(false, cause instanceof Error ? cause.message : String(cause));
  }
}

/**
 * 生成会话标题（C-3）：一次独立的 `completeSimple` 小调用。默认用会话当前模型；
 * 用户在设置里指了家务活模型就用那一个（连同它自己的密钥与自定义头）。
 * 与当前轮并发跑（主进程在 submit 后立刻发本命令，轮还在 `running` 里），
 * 不阻塞对话；成功（且模型没答 none）才发 `title` 事件。
 * 失败一律静默——标题是易耗品，不该有任何一条报错通路；门禁（meta 的
 * titleSource 仍是 derived）在主进程，这里不发事件它自然不变，下一条用户
 * 消息就再试一次。不做取消：调用几秒量级，进程退出自然带走，会话被删时
 * 主进程落盘侧读不到 meta 悄悄不做。
 * ponytail: maxTokens 1024 是硬上限不是目标——后端无视思考抑制时标记仍可达
 * （oh-my-pi issue #4355 同款）；本仓锁的 pi-ai 0.84.3 没有 disableReasoning。
 */
/** 标题调用的硬上限。标题是易耗品，宁可超时重试也不挂着占住单飞守卫。 */
const TITLE_TIMEOUT_MS = 30_000;

async function generateSessionTitle(
  note: LedgerNote,
  session: AgentSession,
  sessionId: string,
  text: string,
  /** 家务活模型（设置里的 choreModel）；缺席或解析失败都退回会话模型 */
  choreModel?: Extract<AgentCommand, { type: "generateTitle" }>["model"],
): Promise<void> {
  if (note.titleInFlight) return;
  note.titleInFlight = true;
  try {
    const dedicated = choreModel === undefined ? null : await resolveChoreModel(choreModel);
    const model = dedicated?.model ?? session.model;
    if (model === undefined) return;
    // 鉴权面跟着模型走，**整个换不逐键兼**：专用模型没自定义头时继承账本里
    // 那份（另一家的），往往正是鉴权失败的来源
    const auth: { apiKey: string; headers?: Record<string, string> } =
      dedicated ?? { apiKey: note.apiKey, ...(note.headers ? { headers: note.headers } : {}) };
    // **30 秒硬超时必须有**：标题与当前轮并发抢 provider，请求可能被网关挂住
    // 不返回——没有超时的话 titleInFlight 永远不放，这条会话之后的所有重试
    // 都被在途守卫吞掉（真实事故：一条会话 17 条消息一次标题都没成）。
    const response = await completeSimple(
      model,
      {
        systemPrompt: TITLE_SYSTEM_PROMPT,
        messages: [{ role: "user", content: text, timestamp: Date.now() }],
      },
      {
        apiKey: auth.apiKey,
        maxTokens: 1024,
        timeoutMs: TITLE_TIMEOUT_MS,
        signal: AbortSignal.timeout(TITLE_TIMEOUT_MS),
        // 会话模型（或家务活模型）可能是 OAuth Claude：标题调用不经主循环的扩展
        // 通路，车道改写随 options 带上，否则 OAuth 车道上标题永远静默失败
        onPayload: ccBillingPatch,
        ...(auth.headers ? { headers: auth.headers } : {}),
      },
    );
    if (response.stopReason === "error") {
      console.error(`[title] ${model.id} 响应错误：`, response.errorMessage);
      return;
    }
    let output = "";
    for (const block of response.content) {
      if (block.type === "text") output += block.text;
    }
    const title = normalizeGeneratedTitle(output);
    if (title !== null) {
      send({ type: "title", sessionId, title });
    } else {
      // 失败本就静默（侧栏保留首句截断），但原因必须落到 dev 终端，
      // 否则「为什么大多数会话没有标题」无从查起
      console.warn(
        `[title] ${model.id} 放弃（none/空/超长），原文前 120 字：${JSON.stringify(output.slice(0, 120))}`,
      );
    }
  } catch (cause) {
    console.error("[title] 生成失败：", cause);
  } finally {
    note.titleInFlight = false;
  }
}

/**
 * 会话内换模型（C-4），**轮在跑**的路径：注册 + 解析目标模型（与 openTurn 同一条
 * 装配路径），然后 `session.setModel`——pi 自己校验 auth、把 model_change 落进它的
 * 本子、clamp thinking。**不传 persist**：全局默认模型是 pi TUI 的概念，会话内切换
 * 不该改写用户磁盘上的全局设置。生效边界是 pi 定的：当前轮用旧模型跑完
 * （run 启动时快照），下一次 prompt 起新模型——无状态模型下就是下一次 open 时
 * 主进程装配的新 provider/modelId。
 */
async function setSessionModel(
  session: AgentSession,
  sessionId: string,
  provider: ProviderSecrets,
  modelId: string,
): Promise<void> {
  try {
    // 同一套会话头注入（OpenCode Go）：换模型后新模型也要带本会话 id
    const scoped = withOpencodeSession(provider, sessionId);
    const model = registerAndResolveModel(session.modelRuntime, scoped, modelId);
    if (model === undefined) {
      throw new Error(`unknown model "${scoped.id}/${modelId}"`);
    }
    await session.setModel(model);
    updateLedgerAuth(sessionId, scoped);
    send({ type: "model", sessionId, providerId: model.provider, modelId: model.id });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    // 操作级失败（无 key / 未知模型）：红字报给用户，chip 与 meta 都不动
    send({ type: "failed", sessionId, message });
  }
}

/**
 * 会话内换模型，**没在跑**的路径（无状态模型的常态）：不持有 AgentSession，
 * 自建一次性 ModelRuntime 做同一套「注册 + 解析」校验——「能不能用某个模型」
 * 两条路必须是同一套真相。成功只发 `model` 事件（主进程落 meta，下一次
 * open 自然用新装配）；失败发 `failed`。pi 本子里没有 model_change 记录也
 * 成立：每轮 open 都显式解析并传入 model，不依赖本子恢复。
 */
async function setLedgerModel(
  sessionId: string,
  provider: ProviderSecrets,
  modelId: string,
): Promise<void> {
  try {
    // 同一套会话头注入，与 setSessionModel 对称：落账的鉴权面（generateTitle 用）也要带
    // 本会话 id——不包的话，下一次 openTurn 覆盖之前标题调用会发回静态占位头
    const scoped = withOpencodeSession(provider, sessionId);
    const runtime = await createModelRuntime();
    const model = registerAndResolveModel(runtime, scoped, modelId);
    if (model === undefined) {
      throw new Error(`unknown model "${scoped.id}/${modelId}"`);
    }
    updateLedgerAuth(sessionId, scoped);
    send({ type: "model", sessionId, providerId: model.provider, modelId: model.id });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    send({ type: "failed", sessionId, message });
  }
}

/** 跨轮账本里的一条：不持有任何 pi 对象，会话「不在跑」时也活着。 */
interface LedgerNote {
  /**
   * 已在本地回显（adapter.userPrompt 造过 item）的用户消息文本。pi 随后 emit 的
   * user `message_start` 是回声，命中即丢弃。跨轮保留：上一轮没消费完的回声
   * 留给下一轮对账（abort 边角）。
   */
  echoed: Set<string>;
  /** 标题在途标记：连发两条消息也只生成一次，失败后下一条自然重试 */
  titleInFlight: boolean;
  /** 标题调用（C-3）的鉴权面——最近一次装配进来的 provider key 与自定义头 */
  apiKey: string;
  headers?: Record<string, string>;
  /**
   * 提示词稳定性指纹的上一轮基线（prompt-stability.ts）。null = 还没立过基线
   * （首轮 / 进程重启后只立基线不报变化）。
   */
  promptPrints: Record<string, string> | null;
}

/**
 * 跨轮账本：sessionId → 不持有 pi 对象的跨轮状态。key 在首次开机时落账，
 * dispose（删除会话）时销账；进程重启自然清零（一切都可从盘上重建）。
 */
const ledger = new Map<string, LedgerNote>();

/** 取账；没有就先落一条默认。 */
function ledgerNote(sessionId: string): LedgerNote {
  let note = ledger.get(sessionId);
  if (note === undefined) {
    note = { echoed: new Set(), titleInFlight: false, apiKey: "", promptPrints: null };
    ledger.set(sessionId, note);
  }
  return note;
}

/** 换 provider 后把标题鉴权面对齐到最近一次装配（setModel 两条路径共用）。 */
function updateLedgerAuth(sessionId: string, provider: ProviderSecrets): void {
  const note = ledgerNote(sessionId);
  note.apiKey = provider.apiKey;
  if (provider.headers === undefined) delete note.headers;
  else note.headers = provider.headers;
}

/**
 * 一轮 open 出来的对象面：`turn-cycle` 的 CycleParts（abort / dispose /
 * unsubscribe）挂到 pi session 与退订闭包上，session / adapter 供 run 回调用。
 * 占坑-收尾的骨架与三个不变量（先占坑防双开 / open 期 abort 记账兑现 /
 * settled 晚于出表）全在 turn-cycle.ts——那里有测试。
 */
interface TurnParts {
  abort: () => void;
  dispose: () => void;
  unsubscribe: () => void;
  session: AgentSession;
  adapter: TranscriptAdapter;
  /** 本轮时间语义（A-1）：run 的回显处填 echoedAt，界碑盖戳读它 */
  turn: TurnTiming;
  /** 本轮的文件快照跟踪器（OpenedTurn.tracker 的透传） */
  tracker: TurnFileTracker;
  /** 本轮的网页产物旁路（OpenedTurn.webWatch 的透传） */
  webWatch: WebArtifactWatch;
  /** 本轮的图片字节预算状态（OpenedTurn.budget 的透传） */
  budget: TurnImageBudget;
  /** 本轮的记忆附件状态（OpenedTurn.memory 的透传） */
  memory: TurnMemoryAttach;
  /** 意图召回的中止器（OpenedTurn.intentAbort 的透传）：停止 / 抢跑时拆 HTTP 流 */
  intentAbort: AbortController;
}

/** 运行态表：sessionId → 正在跑的那一轮。「在不在跑」的唯一真值。 */
const running = new Map<string, CycleSlot<TurnParts>>();

/**
 * MCP 连接。一个 hub 托管所有工作区的实例（连接按 工作区×server 分片，见 mcp.ts）——
 * 每条会话各拉一份 `npx some-server` 会让子进程数量随会话线性增长。
 */
const mcpHub = new McpHub();
// 闲置工作区的实例被回收后，主进程缓存的状态就陈旧了（显示就绪但进程已退）——推新快照
mcpHub.onIdleDrop = () => send({ type: "mcp", servers: mcpHub.describe() });
/**
 * bash 可执行文件路径探测。**进程级缓存**——pi 每轮都会重跑 `getShellConfig()`，而 Git
 * 不在默认安装位置的机器上那一步是 `spawnSync("where", …)`（本机多轮实测 50~85ms，同步、
 * 卡事件循环），每一次 bash 调用都要付。探一次、把结果钉在 pi 的 `shellPath` 上，之后只剩一次的
 * `existsSync`。完整理由与平台边界见 ./shell-path.ts。
 */
const resolveShellPath = createShellPathResolver();
/**
 * 工具请求的在途表（4-3 立，B-1 泛化）：create_skill / add_mcp_server /
 * read_task / browser_* 的回执由 handle 的命令分支结掉。进程级一份——主进程是唯一的
 * 对端，不需要按会话分。
 */
const requestBroker = new RequestBroker((event) => send(event as AgentEvent));

/**
 * 回答前确认的等待编排（实验功能 intent-system）：requestId 请求-应答。
 * **没有超时**、**不听 abort**——停止 / 抢跑 / 删会话必须显式调 settleIntentAsks，
 * 否则那一轮永远不收尾、running 表的坑永远占着。
 */
const intentConfirmWaiter = new IntentConfirmWaiter(send);
const settleIntentAsks = (sessionId: string): void => intentConfirmWaiter.settle(sessionId);

/**
 * 本轮计入权限说明与稳定性指纹的非内建工具名单（before_agent_start 的装配与
 * notePromptStability 共用这一份真源）：MCP 工具 + 内置自定义工具 + 终端组 +
 * 本会话实际注册的通道工具。
 */
function extraToolNames(
  role: "root" | "child",
  workspaceId: string | null,
  memoryTools: boolean,
  automationTools: boolean,
  pluginTools: boolean,
  subAgentTools: boolean,
  /** 电脑使用开着：这几件工具只在开着时注册，所以也只在开着时列给模型 */
  computerUse: boolean,
  /** 配了互联电脑且能力页上「互联」开着：read_others、交接与 linked_* 只在这时注册 */
  cloudSessions: boolean,
  featuresOff: readonly FeatureId[],
): string[] {
  const on = (id: FeatureId): boolean => !featuresOff.includes(id);
  const names = [
    ...mcpHub.toolsFor(workspaceId ?? "").map((tool) => tool.name),
    "create_skill",
    "add_mcp_server",
    ...(role === "root" ? ["update_preferences"] : []),
    "read_task",
    ...(cloudSessions ? ["read_others", ...LINKED_TOOL_NAMES] : []),
    // 交给互联电脑：配了互联电脑、且是根会话（子会话不能再往外交）
    ...(cloudSessions && role === "root" ? HANDOFF_TOOL_NAMES : []),
    ...(on("terminal") ? TERMINAL_TOOL_NAMES : []),
    // LaTeX 编译：同样逐档判——plan 档下编译（会写 build/）被拒，manual 档下要问
    ...(on("paper") ? LATEX_TOOL_NAMES : []),
    ...(on("office") ? OFFICE_TOOL_NAMES : []),
    // Word 导出会写目标 .docx，同样逐档判（plan 拒 / manual 问）
    ...(on("paper") ? DOCX_EXPORT_TOOL_NAMES : []),
    ...(on("sub-sessions") ? (role === "root" ? ["delegate", "reply_subsession", "model_costs"] : ["report_to_parent"]) : []),
    ...(memoryTools ? MEMORY_TOOL_NAMES : []),
    ...(automationTools ? AUTOMATION_TOOL_NAMES : []),
    ...(pluginTools ? PLUGIN_TOOL_NAMES : []),
    ...(subAgentTools ? SUB_AGENT_TOOL_NAMES : []),
    ...(computerUse ? [...COMPUTER_USE_TOOL_NAMES, ...SANDBOX_BROWSER_TOOL_NAMES] : []),
  ];
  return withoutSwitchedOff(names, (name) => name, featuresOff);
}

/**
 * 提示词稳定性记账（prompt-stability.ts）：同一会话里指纹变了就往 stderr 打一行
 * 归因日志（哪一段 / 工具名单变了）。前缀缓存对系统提示词逐字节敏感，真实数据里
 * 又有大量无法归因的断点——这行日志就是查“谁动了提示词”的入口。
 */
function notePromptStability(
  sessionId: string,
  segments: readonly PromptSegment[],
  toolNames: readonly string[],
): void {
  const note = ledgerNote(sessionId);
  const prints = promptFingerprints(segments, toolNames);
  if (note.promptPrints !== null) {
    const changed = diffFingerprints(note.promptPrints, prints);
    if (changed.length > 0) console.error(`[prompt-stability] ${stabilityLogLine(sessionId, changed)}`);
  }
  note.promptPrints = prints;
}

/**
 * AgentSession 的事件里，需要翻给 renderer 的那几种；其余（压缩、重试、排队）等后续 slice。
 *
 * 三个 `tool_execution_*` **就在 `AgentEvent` 里**（pi-agent-core `types.d.ts`），
 * `session.subscribe()` 直接能拿到——工具结果不需要写 pi 扩展。
 * 以前不放行它们的后果是：屏幕上只看得到「调用了 bash」，看不到它返回了什么，
 * `.jsonl` 里也没有——**那是记录不完整，不只是界面少一块**。
 */
const ADAPTABLE_TYPES = new Set([
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
]);

function asAdaptable(event: { type: string }): AdaptableEvent | null {
  return ADAPTABLE_TYPES.has(event.type) ? (event as AdaptableEvent) : null;
}

/** 开一轮需要的装配输入：submit / interrupt / compact 命令共有的那几个字段。 */
type OpenInput = Extract<AgentCommand, { type: "submit" | "interrupt" | "compact" }>;

/** open 的产物：一轮的全部挂件（退订闭包持有订阅，别弄丢）。 */
interface OpenedTurn {
  session: AgentSession;
  adapter: TranscriptAdapter;
  unsubscribe: () => void;
  /** 本轮时间语义（A-1）：回显时间戳 + 出没出过 assistant 产物，界碑盖戳用 */
  turn: TurnTiming;
  /** 本轮的文件快照跟踪器：闸门放行记 before、执行落定读 after（file-tracker.ts） */
  tracker: TurnFileTracker;
  /** 本轮的网页产物旁路：开轮 mtime 快照 + 扫描根，轮尾 diff（web-artifacts.ts） */
  webWatch: WebArtifactWatch;
  /** 本轮的图片字节预算状态（水位 + 附件引用），见 image-byte-budget.ts */
  budget: TurnImageBudget;
  /** 本轮的记忆附件：本子读回的各轮块 + 本轮待认领的块，见 memory-inject.ts */
  memory: TurnMemoryAttach;
  /** 意图召回的中止器：停止 / 抢跑 / 删会话时拆掉 /recall 的 HTTP 流（无意图时闲置） */
  intentAbort: AbortController;
}

/**
 * 图片字节预算的轮内状态（image-byte-budget.ts 管算法，这里管装配与时序）：
 *
 * - `cut` / `refs` 开轮时从 pi 本子读一次（水位与附件引用都是跨轮持久化的
 *   custom entry）；轮内推进后 `cut` 原地更新，后续 LLM 调用按新水位重放。
 * - `pendingRefs` 是本轮 submit 附图的引用，在 echoAndPrompt 缩放后填
 *   （hash 必须对缩放后的 data 算——pi 本子里存的是那份），before_agent_start
 *   落成本子的 custom entry，此后任何一轮都能把占位路径拼回来。
 * - `protectedFloor` 是本轮见过的最小保护起点：steer 注入会把「最后一条用户
 *   消息」推后，不能让刚发过的本轮附图因此变成可替换。
 */
interface TurnImageBudget {
  /** 现行水位（ImageBudgetMark）；null = 还没触发过。轮内推进后原地更新 */
  mark: ImageBudgetMark | null;
  /** 图片 hash → 原图绝对路径（本子 refs entry 合并而来） */
  refs: Map<string, string>;
  /** 本轮 submit 附图（缩放后）的 hash → 绝对路径，before_agent_start 落本子 */
  pendingRefs: Map<string, string>;
  /** 本轮见过的最小保护起点：steer 会把「最后一条用户消息」推后，不能让本轮附图因此可替换 */
  protectedFloor: number;
}

/**
 * 开一轮：装配（provider → model → services → 订阅 → created 事件）。
 * 与 startTurn 分开只是为了把「纯装配」单独读——每轮都走，路径必须与旧
 * create 命令一字不差地同源（同一套注册解析、同一套工具闸门、同一套事件翻译）。
 *
 * @param isCompactionTurn 这一轮的生命周期就是一次手动压缩（决定 compaction_end
 *   的相位翻译：手动压缩轮什么都不发——idle 只由 startTurn 的 finally 发，
 *   与 agent_settled 同一条纪律；轮内自动压缩压完回 turn——自动压缩跑在 loop
 *   里，压完轮还在，发 idle 会让 renderer 误投递）。
 */
async function openTurn(command: OpenInput, isCompactionTurn: boolean): Promise<OpenedTurn> {
  // OpenCode Go 的会话头按会话注入：配置里的值是占位，pi 自己发的正确值会被它盖掉
  // （合并顺序：配置头最后覆盖）。标题走 note.headers，所以必须在落账之前包。
  // 官方 DeepSeek 的 baseUrl 不是 opencode.ai，原对象返回，行为一字不变。
  const provider = withOpencodeSession(command.provider, command.sessionId);
  const note = ledgerNote(command.sessionId);
  note.apiKey = provider.apiKey;
  if (provider.headers === undefined) delete note.headers;
  else note.headers = provider.headers;

  // provider 经内存注册交给 pi，不读也不写 ~/.pi/agent 的 models.json / auth.json（提案 §2.2「内核读 Provider 不读文件」）
  const modelRuntime = await createModelRuntime();
  /**
   * **选中的模型必须显式解析并传给会话**。不传的话 pi 自己挑默认模型——实测会挑到
   * 一个完全不相干的 provider（UI 里选的从来不是会话里跑的那个，存量 bug）。
   * 注册与解析的完整规则（auth 面 → 补注册兜底）抽在 model-registration，
   * 会话内换模型（C-4）走同一条路径——两处的「能不能用某个模型」必须是一套真相。
   */
  const model = registerAndResolveModel(modelRuntime, provider, command.modelId);
  if (model === undefined) {
    throw new Error(`unknown model "${provider.id}/${command.modelId}"`);
  }

  /**
   * 子会话身份（2026-09-23）：决定注册哪些通道工具（createChannelTools）、讲哪段通道
   * 提示词（describeChannelRole）——两处判定必须同源，不能分别猜（isChildSession）。
   */
  const role: "root" | "child" = isChildSession(command) ? "child" : "root";
  const featuresOff = command.featuresOff ?? [];
  const featureOn = (id: FeatureId): boolean => !featuresOff.includes(id);
  /**
   * 记忆工具（memory_search / revise / retire）只给根会话、且记忆开着时注册——子会话读不写。
   * 注册与提示词段（MEMORY_TOOLS_GUIDELINE）、召回块里的纠错提示同用这一个判定。
   */
  const memoryTools = "sessionMemory" in command && command.sessionMemory === true && role === "root" && featureOn("memory");
  /**
   * 自动化工具：主进程只在这条会话不是自动化跑出来的时候带
   * automationTools；这里再叠一道「只给根会话」。与记忆工具同一个装配方式，提示词名单里也同步。
   */
  const automationTools =
    "automationTools" in command && command.automationTools === true && role === "root" && featureOn("automation");
  // 插件工具：命令带 pluginTools 才注册 install_plugin / preview_plugin / list_plugins（子会话不装插件，只有根会话注册）
  const pluginTools = command.pluginTools === true && role === "root";
  // 「互联」这一组（read_others、交接、linked_*）：主进程只在配了互联电脑（或开着 fixture）且能力开着时带 cloudSessions。
  // 子会话同 read_task 一样能读，linked_* 也给（同一个注册点，不用另接线）；交接只给根会话
  const cloudSessions = command.cloudSessions === true;
  // 子智能体工具：主进程只在编排形态 + 有工作区 + 根会话时带 subAgentTools；这里再叠一道「只给根会话」
  const subAgentTools = "subAgentTools" in command && command.subAgentTools === true && role === "root";
  // 替哪个子智能体干活（指名派活的子会话）：主进程每轮现读档案带来；它的职能进系统提示
  const subAgentIdentity = "subAgent" in command ? command.subAgent : undefined;
  /**
   * 电脑使用这一轮的装配计划：实验开关 **与** Windows 平台两条都成立才注册工具组
   * （判定在 computer-tools.ts 的 computerUseTurnPlan，四处共用同一个返回值——本文件不再
   * 自己写 `enabled === true`）。非 Windows 上不注册：拒绝文案在那里只能给「去设置里启动」，
   * 模型会反复重试。宿主浏览器那组（browser_*）不经过沙箱，不受这条影响。
   */
  const computerUsePlan = computerUseTurnPlan(command.computerUse);
  const chat = command.chat === true;
  const linked = "linked" in command && command.linked === true;
  const linkedPlace = linked && "linkedPlace" in command ? (command.linkedPlace ?? null) : null;
  // 互联电脑上那一轮能不能把活交给那边的命令行智能体：助手转交了、且至少一种装着（shared/linked-sub.ts）
  const linkedSub = linked && "linkedSub" in command && linkedSubToolOn(command.linkedSub) ? command.linkedSub : null;
  const linkedToolNames: readonly string[] = linkedSub === null ? LINKED_AGENT_TOOLS : [...LINKED_AGENT_TOOLS, LINKED_SUB_TOOL];
  const chatFolders = chat ? chatFoldersOf(command) : null;
  const chatGate = chatFolders === null ? null : createChatPathGate(chatFolders, command.cwd, featuresOff, cloudSessions);

  // 工具闸门只剩抬超时、受保护路径与电脑使用预算（2026-11-16「只留放行」：没有档位判定、
  // 没有请示）。预算只在电脑使用工具组真的注册时挂上：关着时这些工具不存在，计数也无从谈起。
  // gate 一轮一份，计数天然按轮重置（口径见 shared/computer-guard.ts）。
  const computerBudget =
    computerUsePlan.tools
      ? {
          // 硬限（第 91 次 / 满 20 分钟）中断本轮：与「停止」同一条链。**不关沙箱**——现场留给用户看。
          abort: (reason: string) => {
            abortCycle(running, command.sessionId);
            settleIntentAsks(command.sessionId);
            console.warn(`[computer-use] 预算硬限中断 ${command.sessionId}: ${reason}`);
          },
        }
      : undefined;
  const gate = createToolCallGate(command.protectedPaths, command.cwd, computerBudget);
  // 计划（update_plan）的「停下来对齐」：confirm 与「先给我看计划」照旧。
  // 让 agent 回头用正文说话（plan-tools.ts 头注释）；下一轮开轮时复位
  const planOptions: PlanToolOptions = {
    planFirst: command.planFirst === true,
    branch: () => sessionManager.getBranch(),
    state: { stopping: false },
  };
  const planGate = createPlanGate(planOptions);
  // 压缩后挂在摘要末尾的目标与改动账（goal-compaction.ts）：按压缩条目 id 缓存，一轮之内只算一次
  const goalLedgerCache: LedgerAttachCache = new Map();
  // 文件快照跟踪：闸门放行之后才记 before（拒掉的调用不会执行，记了是假账）。prepare 阶段
  // pi 顺序跑钩子，同批并行调用的 before 互不踩。
  const tracker = new TurnFileTracker(command.cwd, undefined, (path) => noteSessionWrite(command.sessionId, path));
  // 网页产物旁路（web-artifacts.ts）：只记开轮时刻，不扫盘——按 mtime 判「本轮
  // 新出现」，批量文件操作会被批量折叠拦住，截断只可能漏报不会误报（上一版
  // 「开轮快照 + 轮尾 diff」两处误报的教训见 web-artifacts.ts 文件头）。
  // 扫描根只有 cwd 与会话工作台——附加目录跨会话共享，分不清是不是这一轮生成的。
  const webWatch: WebArtifactWatch = {
    sessionId: command.sessionId,
    roots: webScanRoots(command.cwd, command.directories),
    startedAt: Date.now(),
    windows: new ToolWindows(),
  };
  /**
   * 用户情境的时区（IANA 名）：在本进程解析一次、本轮内全部消息同一口径（详见
   * user-context.ts）。agent 是独立 utility 进程，Intl 的默认时区就是系统时区，
   * 不需要过 IPC 向主进程 / renderer 要——四层契约不为此多一层。时区跨轮变了
   * （用户旅行）下一轮自然换标，代价是那一轮历史前缀重算一次、缓存失效一回。
   */
  const userTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const answerPreferences = turnAnswerPreferences({
    role,
    chat,
    preferences: "answerPreferences" in command ? command.answerPreferences : undefined,
  });
  /**
   * 规则注入清单的原料（上下文面板「规则与说明」组）：services 建好后读一次，
   * before_agent_start（首个 LLM 调用前）组装成 contextInventory 事件。空串段
   * （如关掉的 Git 标识）不透传，segments 只报实际注入的。
   */
  let rulesSources: {
    agentsFiles: { path: string; content: string }[];
    skills: { name: string; description: string }[];
    agentDir: string;
  } | null = null;
  const services = await createAgentSessionServices({
    cwd: command.cwd,
    modelRuntime,
    resourceLoaderOptions: {
      /**
       * Skills：把集合目录交给 pi，扫盘与拼 prompt 都是它的事。
       *
       * **不自己调 `loadSkillsFromDir` / `formatSkillsForPrompt`**：用了那两个就得自己拼
       * system prompt，而 pi 的 ResourceLoader 本来就在做这件事——多一份就多一份会漂的格式。
       *
       * 2-1 起 skillsDirs 是数组（global 恒在 + 当前工作区），里面的 symlink 指向
       * 中心存储，pi 的加载器跟符号链接（skills.js 对 isSymbolicLink 做 statSync，
       * 断链自动跳过）。顺序由主进程定且稳定，我们不重排——重排会作废 prefix 缓存。
       *
       * `noSkills: true` 不是「不要 skills」，而是**不要自动发现的那些**（pi 0.84.3 的
       * `resource-loader.js:330`：它只把 `enabledSkills` 排掉，`additionalSkillPaths` 照常合并）。
       * 不加这一句的后果实测过：pi 的 packageManager 会扫 `~/.agents/skills/`（Agent Skills
       * 标准的全局目录），当场多出 9 个用户用 CLI 装的 skill。那些 skill 在我们的界面里
       * 没有任何地方能解释自己从哪来，而「放进目录就能用」的对偶必须是「没放就不生效」。
       * 隔离是可逆的：以后想共享全局 skill，加个设置项就行；反过来是破坏性变更。
       */
      noSkills: true,
      additionalSkillPaths: command.skillsDirs,
      extensionFactories: [
        {
          name: "orbita-cc-billing",
          hidden: true,
          factory: (pi: PiExtensionApi) => {
            // Claude 订阅车道的最小改写（cc-billing-patch.ts）：只对带 pi OAuth
            // 身份块的请求生效，返回 undefined 时 payload 原样过（其它 provider 零影响）
            pi.on("before_provider_request", (event) => ccBillingPatch(event.payload));
          },
        },
        {
          name: "orbita-permission",
          hidden: true,
          factory: (pi: PiExtensionApi) => {
            pi.on("tool_call", async (event) => {
              if (chatGate !== null) {
                const refused = await chatGate(event);
                if (refused.block === true) return refused;
              }
              const held = planGate(event);
              if (held !== null) return held;
              const result = gate(event);
              if (!result.block) await tracker.noteAllowed(event.toolCallId, event.toolName, event.input);
              return result;
            });
            if (linkedSub !== null) {
              pi.on("tool_result", (event) => (event.toolName === LINKED_SUB_TOOL && linkedSubResultIsError(event.details) ? { isError: true } : undefined));
            }
            // 每轮重讲受保护数据；confirm 与「先给我看计划」的停止态在轮首复位。
            // 基底先过 adaptSystemPrompt（2026-10-12）：替换 pi 写死的 concise 行
            // （92% 工具轮零正文的问题）+ 追加进度说明段；每轮都从 pi 的原版基底
            // 开始跑，幂等由该函数自己兑底。
            pi.on("before_agent_start", (event) => {
              planOptions.state.stopping = false;
              if (chatFolders !== null) return { systemPrompt: chatSystemPrompt(chatFolders.own, featuresOff, cloudSessions) };
              // 段装配抽成了纯函数（./system-prompt.ts）：「派出 / 删除子会话前后整份
              // 提示词逐字节相同」这类断言可以直接对着它测，指纹记账也吃同一份段名单。
              // 开轮目录清单同样逐轮重讲：工作区挂新目录、换工作区，下一轮就生效。
              // 父子会话行不进系统提示词（本 PR）：对方工作台由 delegate 回执与通道信封告知。
              const extra = linked ? linkedToolNames.filter((name) => !(ENABLED_BUILTIN_TOOLS as readonly string[]).includes(name)) : extraToolNames(
                role,
                command.workspaceId,
                memoryTools,
                automationTools,
                pluginTools,
                subAgentTools,
                computerUsePlan.tools,
                cloudSessions,
                featuresOff,
              );
              const segments = [
                ...(linked ? [{ name: "linked-place", text: linkedPlaceBlock({ place: linkedPlace, cwd: command.cwd, attached: command.directories?.attached ?? [], sub: linkedSub }) }] : []),
                ...orbitaSystemSegments({
                  piBase: adaptSystemPrompt(event.systemPrompt),
                  role,
                  workspace: command.workspaceId === null ? null : { name: command.workspaceName },
                  cwd: command.cwd,
                  directories: command.directories,
                  gitAttribution: command.gitAttribution ?? true,
                  attributionLanguage: command.attributionLanguage,
                  // 意图系统的上下文附件说明（实验功能）：只在开轮带着意图载荷时讲——
                  // 讲了它、这轮却没有上下文文件，模型会去找一个不存在的东西
                  intentGuideline: "intent" in command && command.intent !== undefined,
                  memoryToolsGuideline: memoryTools,
                  longTaskAutomationGuideline: automationTools,
                  subAgentsGuideline: subAgentTools,
                  ...(subAgentIdentity === undefined ? {} : { subAgent: subAgentIdentity }),
                  // 工具没注册就不讲它们（两段提示词吃这个同一个判定）
                  computerUse: computerUsePlan.tools ? command.computerUse : undefined,
                  featuresOff,
                  linkedTools: cloudSessions,
                }),
              ];
              notePromptStability(command.sessionId, segments, [...ENABLED_BUILTIN_TOOLS, ...extra]);
              // 上下文面板的「规则与说明」组：每轮推一次最新清单。pi 基底单独计（它的估算
              // 含规则文件与技能索引），不进 segments，免得加重。推送失败不影响对话
              if (rulesSources !== null) {
                try {
                  send({
                    type: "contextInventory",
                    sessionId: command.sessionId,
                    inventory: buildRulesInventory({
                      agentsFiles: rulesSources.agentsFiles,
                      skills: rulesSources.skills,
                      basePrompt: event.systemPrompt,
                      segments: segments
                        .filter((segment) => segment.name !== "pi-base")
                        .map((segment) => ({ id: segment.name, text: segment.text })),
                      agentDir: rulesSources.agentDir,
                    }),
                  });
                } catch (cause) {
                  console.error("[context-inventory] 注入清单推送失败", cause);
                }
              }
              // 空串的段要滤掉（Git 标识关了就是空串），否则提示词末尾多一个空行
              return { systemPrompt: joinSystemPrompt(segments) };
            });
          },
        },
        {
          name: "orbita-image-budget",
          hidden: true,
          factory: (pi: PiExtensionApi) => {
            // 本轮附图引用落本子：before_agent_start 在 prompt() 内、首个 LLM 调用
            // （context 事件）之前触发，所以触发替换时这份账已经在盘上
            pi.on("before_agent_start", () => {
              if (budget.pendingRefs.size === 0) return;
              pi.appendEntry(IMAGE_REFS_ENTRY, [...budget.pendingRefs]);
              for (const [hash, path] of budget.pendingRefs) budget.refs.set(hash, path);
            });
            // wire-only 替换：只改发给模型的那份，pi 本子与 orbita 转录不动
            pi.on("context", (event) => {
              try {
                let lastUser = -1;
                for (let i = event.messages.length - 1; i >= 0; i -= 1) {
                  if ((event.messages[i] as { role?: unknown }).role === "user") {
                    lastUser = i;
                    break;
                  }
                }
                const floor = lastUser === -1 ? 0 : Math.min(budget.protectedFloor, lastUser);
                budget.protectedFloor = floor;
                const plan = planImageBudget(event.messages, budget.mark, budget.refs, floor);
                if (plan.advancedCut !== null) {
                  budget.mark = plan.advancedCut;
                  pi.appendEntry(IMAGE_BUDGET_ENTRY, {
                    cut: plan.advancedCut.cut,
                    cutIndex: plan.advancedCut.cutIndex,
                    replaced: plan.replaced,
                    bytesAfter: plan.bytesAfter,
                  } satisfies ImageBudgetMark);
                  console.error(
                    `[image-budget] 请求估算 ${(plan.bytesBefore / 1048576).toFixed(1)}MiB 超过 24MiB，` +
                      `已把 ${plan.replaced} 张早期图片替换为占位（水位落在第 ${plan.advancedCut.cutIndex} 条消息，` +
                      `估算降至 ${(plan.bytesAfter / 1048576).toFixed(1)}MiB）`,
                  );
                }
                return plan.replaced > 0 ? { messages: plan.messages } : undefined;
              } catch (cause) {
                // fail-open：预算模块自己的故障不该砸掉对话，本轮按原样发送
                console.error("[image-budget] 处理失败，本轮请求按原样发送", cause);
                return undefined;
              }
            });
          },
        },
        {
          // 压缩后目标与改动账原样保留（goal-compaction.ts）：摘要由模型改写，账不能。
          // wire-only 挂在压缩摘要消息末尾；不放系统提示词（会打断缓存），理由见该文件头注释
          name: "orbita-goal-ledger",
          hidden: true,
          factory: (pi: PiExtensionApi) => {
            pi.on("context", (event) => {
              try {
                const messages = attachGoalLedger(
                  event.messages,
                  () => sessionManager.getBranch(),
                  goalLedgerCache,
                  (text) => console.error(`[goal-ledger] 压缩摘要后挂账：${text === null ? "账是空的，不挂" : `${text.length} 字`}`),
                );
                return messages === null ? undefined : { messages };
              } catch (cause) {
                // fail-open：账是附带的，挂载出错本轮按原样发送
                console.error("[goal-ledger] 挂载失败，本轮请求按原样发送", cause);
                return undefined;
              }
            });
          },
        },
        {
          // 记忆附件（memory-inject.ts）：召回块不进用户原话，作为独立 text 块在发往模型前
          // 挂回它所属的那条用户消息（wire-only）；首次认领时落一条 custom entry 定格，
          // 之后每轮逐字节重放——前缀缓存不断。无附件的会话这里是空操作
          name: "orbita-memory-attach",
          hidden: true,
          factory: (pi: PiExtensionApi) => {
            pi.on("context", (event) => {
              // 只是不挂：本子里的附件记录不动，打开记忆后旧块原样挂回
              if (!featureOn("memory")) return undefined;
              try {
                const out = attachMemoryBlocks(event.messages, memory);
                if (out.record !== null) pi.appendEntry(MEMORY_ATTACH_ENTRY, out.record);
                return out.messages === null ? undefined : { messages: out.messages };
              } catch (cause) {
                // fail-open：记忆是易耗品，挂载出错本轮按原样发送
                console.error("[memory] 记忆附件挂载失败，本轮请求按原样发送", cause);
                return undefined;
              }
            });
          },
        },
        {
          // 用户情境（user-context.ts）：发往模型的每条用户消息前面附一段发送时间 / 时区，
          // wire-only（pi 本子与 orbita 转录不落）。与 image-budget 同一个 `context` 事件，
          // 两者改的东西不相交（它动图片块、我们前插文本块），注册先后无所谓
          name: "orbita-user-context",
          hidden: true,
          factory: (pi: PiExtensionApi) => {
            pi.on("context", (event) => {
              try {
                return injectUserContext(event.messages, userTimeZone, answerPreferences);
              } catch (cause) {
                // fail-open：情境是锦上添花，自己的故障不该砸掉对话，本轮按原样发送
                console.error("[user-context] 注入失败，本轮请求按原样发送", cause);
                return undefined;
              }
            });
          },
        },
      ],
    },
  });
  /**
   * 重试节奏由本应用自持：**8 次、1 秒起指数退避**（参数与阈值的真源在
   * ./retry-policy.ts，来历见那里）。不显式覆盖的话会静默继承用户 pi TUI 的全局
   * `~/.pi/agent/settings.json`——那是另一个应用的配置，不该左右这里等多久。
   * applyOverrides 只改内存、不落盘，不会写回用户的全局设置文件。
   */
  services.settingsManager.applyOverrides({
    retry: { maxRetries: RETRY_MAX_ATTEMPTS, baseDelayMs: RETRY_BASE_DELAY_MS },
  });
  // 规则清单原料：resourceLoader 在 services 创建时已 reload，这里读一次快照。
  // 读失败只记日志——清单推不出去面板退「未知」，不该拦对话
  try {
    rulesSources = {
      agentsFiles: services.resourceLoader.getAgentsFiles().agentsFiles.map((file) => ({
        path: file.path,
        content: file.content,
      })),
      skills: services.resourceLoader.getSkills().skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
      })),
      agentDir: services.agentDir,
    };
  } catch (cause) {
    console.error("[context-inventory] 规则清单原料读取失败", cause);
  }
  /**
   * bash 路径钉一次（A2）。pi 每轮建会话时都会读 `shellPath`；空着它就在每次 exec 里
   * 重跑一套查找（Git 不在默认安装位置的机器上那一步是 50~85ms 的同步 `where`）。
   *
   * **只在用户没显式设过时补**：`shellPath` 是 pi 的设置项，用户可能在自己的
   * `~/.pi/agent/settings.json` 里指定了别的 shell（MSYS2、WSL bash）——那是当事人的选择，
   * `applyOverrides` 盖掉它等于替用户改配置。空着才是我们该补的那种机器。
   * 探不到（没装 Git Bash）也不填：pi 会照旧走它自己的报错路径，那种机器上行为不变。
   * 钉住后不复探：bash 二进制中途消失会一路抛「Custom shell path not found」直到重启
   * （已知代价，取舍见 ./shell-path.ts）。
   */
  if (services.settingsManager.getShellPath() === undefined) {
    const shellPath = resolveShellPath();
    if (shellPath !== undefined) services.settingsManager.applyOverrides({ shellPath });
  }
  /**
   * 内建工具集**显式给**，不吃 pi 的默认四件套（read/bash/edit/write）。
   *
   * 因为 pi 的 system prompt 里有一条规则：**有 bash 而 grep / find / ls 一个都不在**时，
   * 它给模型下一句 "Use bash for file operations like ls, rg, find"（实测：默认四件套下这句
   * 就在 systemPrompt 里）——搜索于是全走 shell。后果实测：真实会话 33,201 次 bash 调用里
   * 52.4% 是搜索类命令；`grep -rn X .` 会递归进 node_modules（本仓 34,337 个文件里 30,997 个
   * 是它）耗 5.57s，而 pi 自带的 grep 工具走 ripgrep、尊重 .gitignore，同一任务 0.08s。
   *
   * 补上这三个，那条规则的**触发条件不再成立，它自己就消失**（实测：同一句从 systemPrompt
   * 里消失）——不用去提示词里劝模型。我们只能往 pi 的 system prompt 后面**追加**，删不掉它写的
   * 那句。
   *
   * **走 defaultTools 设置，不走 `tools` 白名单**：`tools` 是**全局**白名单，
   * `_refreshToolRegistry` 里同一个 `isAllowedTool` 会**连自定义工具一起过滤**——
   * 2026-10-04 实测：传 `tools: [七个内建]` 后 MCP、read_pdf、read_docx、show_image、store / task /
   * browser / channel 工具与 pi 自己的 ask_question / todo **全部消失**，而且不报错。
   * `defaultTools` 是设置项，只决定**内建工具的初始选择**，不构成白名单，自定义工具不受影响
   * （实测：七个内建 + 自定义工具同时在位）。
   *
   * 覆盖用户 pi 全局的 `defaultTools` 是刻意的：那是另一个应用的配置，不该决定 orbita
   * 手里有哪些工具——同 retry / compaction / shellPath 那几处同一个口径。
   * 名单与权限提示词同一份真源：./permission.ts 的 ENABLED_BUILTIN_TOOLS。
   */
  services.settingsManager.applyOverrides({ defaultTools: [...ENABLED_BUILTIN_TOOLS] });
  /**
   * 压缩阈值（A-1）：用户设置走「剩余百分比」，按**本轮模型**的窗口换算成 pi 的
   * reserveTokens——pi 的判定（agent-session 的 shouldCompact）拿当前模型窗口比，
   * 这里必须同源。保留量不暴露、内部按窗口钳制（pi 出厂 2 万对 ≤16k 窗口的模型
   * 大于整个上下文，是退化形态）。关掉 = pi 的 enabled:false，手动 /compact 不走
   * 阈值、不受影响。applyOverrides 深合并、判定时现读——用户改设置，下一轮即生效。
   */
  services.settingsManager.applyOverrides({
    compaction: {
      enabled: command.compaction?.enabled ?? true,
      reserveTokens: compactionReserveTokens(
        command.compaction?.reservePercent ?? COMPACTION_DEFAULT.reservePercent,
        model.contextWindow,
      ),
      keepRecentTokens: compactionKeepRecentTokens(model.contextWindow),
    },
  });
  /**
   * **pi 存它自己的本子**（guideline §四，2026-08-26 修订）。
   * 续会话是把这份文件还给 pi，而不是我们把历史重讲一遍——
   * 被否决的反向适配方案与理由都写在那一节。
   *
   * 目录由主进程给（`piSessionDir`）：runtime 不做路径策略决定。
   * 打不开就退回新建——**宁可开一条没有前文的会话，也不要整个建不起来**：
   * 用户至少还能接着说话，而不是对着一条打不开的会话干瞪眼。
   */
  const sessionManager = openOrCreate(command);
  /**
   * 图片字节预算的轮内状态（image-byte-budget.ts 管算法，这里只管装配）：
   * 水位与附件引用从 pi 本子（当前叶子路径）读；本轮 submit 的附图引用在
   * echoAndPrompt 缩放后填进 pendingRefs，before_agent_start 落成本子的
   * custom entry——占位里的「原图路径」要能跨重启拼回来，靠的就是这份账。
   * attachmentsDir 由主进程随轮发（同 piSessionDir 的纪律：路径策略不进 agent 进程）。
   *
   * 定义在 extensionFactories 之后是安全的：factory 注册时只挂 handler，
   * handler 真正触发（首个 LLM 调用 / before_agent_start）时它早已初始化。
   */
  const budgetBook = readImageBudgetBook(sessionManager.getBranch());
  const budget: TurnImageBudget = {
    mark: budgetBook.mark,
    refs: new Map(
      [...budgetBook.refs].map(([hash, ref]) => [
        hash,
        join(command.attachmentsDir, ref.slice(ref.indexOf("/") + 1)),
      ]),
    ),
    pendingRefs: new Map(),
    protectedFloor: Number.MAX_SAFE_INTEGER,
  };
  // 记忆附件：各轮召回块从本子（当前叶子路径）读回，
  // 本轮的块在 echoAndPrompt 召回后放进 pending，首个 LLM 调用时认领落本。
  // 定义在 extensionFactories 之后是安全的（同 budget 的说明）
  const memory: TurnMemoryAttach = { attached: memoryAttachments(sessionManager.getBranch()), pending: null };
  // 意图召回的中止器：开轮即建，停止 / 抢跑时由 startTurn 的 abort 回调触发
  const intentAbort = new AbortController();
  /**
   * MCP 工具。**连接按 (工作区, server) 建**，不是进程级一份——同一个 server 名
   * 在不同工作区往往是不同实例（参数不同、数据不同），共享一份就会静默串号。
   * `ensure` 幂等：已在的、配置没变的不动；**只连这一轮要用的工作区**。
   * 连不上不拦开轮——MCP server 是外部程序，装错命令、缺环境变量都是常态，
   * 不该让一台坏的把会话堵死；状态经 `mcp` 事件告诉界面（每轮重报一次快照，
   * 自愈主进程缓存）。
   */
  const mcpScope = command.workspaceId ?? "";
  // Home 会话没有工作区根：不往工具描述里加绑定行（与 resolveServersForWorkspace
  // 对 Home 跳过 `${workspaceFolder}` 那条同源）
  const mcpLabel = command.workspaceId === null ? "" : command.cwd;
  if (!chat && !linked) {
    await mcpHub.ensure(mcpScope, command.mcpServers, mcpLabel);
    send({ type: "mcp", servers: mcpHub.describe() });
  }
  // 通道工具要读本会话的历史算用户的语言，而 session 在工具之后才创建：先留个槽，创建后填上
  let sessionForLang: AgentSession | undefined;
  const chatTools = chatFolders === null ? null : chatSessionTools({
    broker: requestBroker,
    sessionId: command.sessionId,
    folders: chatFolders,
    attachedImages: () => [...new Set([...budget.refs.values(), ...budget.pendingRefs.values()])].reverse(),
    featuresOff,
    linked: cloudSessions,
  });
  const linkedTools = linked
    ? [
        ...createPlanTools(planOptions),
        ...createGoalTools({ branch: () => sessionManager.getBranch() }),
        ...(linkedSub === null ? [] : createLinkedSubTools({ sub: linkedSub, starter: helperSubStarter(linkedSub, command.sessionId) })),
      ]
    : null;
  const customTools = chatTools !== null ? chatTools.customTools : linkedTools !== null ? linkedTools : [
    ...mcpHub.toolsFor(mcpScope),
    // read_pdf 不过 broker：附件副本与工作区 PDF 都在 agent read 边界内，直读（./pdf-tools.ts）
    // cite_pdf 与 read_pdf 同台常驻（2026-11-22 PDF 引用转正）
    ...createPdfTools(command.cwd),
    // read_docx 同样直读（./docx-tools.ts）：word 文档的结构化提取，块号轴分片。
    // edit_docx 走 broker：写进 renderer 里活着的 docx 编辑器（agent 不碰磁盘）
    ...(featureOn("office")
      ? createDocxTools(requestBroker, command.sessionId, command.cwd, {
          writeRoots: [command.cwd, ...(command.directories?.attached ?? [])],
          workspaceId: command.workspaceId,
        })
      : []),
    // show_image 同样直读展示（./image-tools.ts）：模型「把图给用户看」的显式动作
    // 白名单外的图（如 /tmp）先拷进会话工作台的 shots/，回答里嵌的路径界面才读得到（2026-11-23）
    ...createImageTools(command.cwd, {
      roots: [...(command.directories?.attached ?? []), command.attachmentsDir],
      workbench: command.directories?.workbench ?? null,
    }),
    // update_plan（./plan-tools.ts）：agent 写下计划、做一步勾一步；计划就在转录里，不另存
    ...createPlanTools(planOptions),
    // update_goal（./goal-tools.ts）：agent 替用户记下会话级目标；目标就在转录里，不另存
    ...createGoalTools({ branch: () => sessionManager.getBranch() }),
    ...createStoreTools(requestBroker, command.sessionId),
    ...(role === "root"
      ? [
          createPreferenceTool(requestBroker, command.workspaceId, (scope, text) => {
            answerPreferences[scope] = text;
          }),
        ]
      : []),
    ...(pluginTools ? createPluginTools(requestBroker, command.sessionId) : []),
    ...createTaskTools(requestBroker, command.sessionId, cloudSessions),
    ...(cloudSessions ? [createReadOthersTool(requestBroker, command.sessionId), ...createLinkedTools(requestBroker, command.sessionId)] : []),
    // 交给互联电脑（./handoff-tools.ts）：同 read_others 只在配了互联电脑时注册，且只给根会话
    ...(cloudSessions && role === "root" ? createHandoffTools(requestBroker, command.sessionId) : []),
    ...(featureOn("browser") ? createBrowserTools(requestBroker, command.sessionId) : []),
    // computer use（PR2）：Windows 沙箱桌面上的像素工具组（截图 / 点击 / 打字 / 按键 /
    // 滚动）。**挂在实验功能「电脑使用」开关 + Windows 平台两道上**（computerUsePlan.tools）：
    // 不满足时工具根本不注册，模型连它们的名字都看不到——比“执行时再拒绝”诚实（同 cite_pdf
    // 的纪律）。非 Windows 上尤其如此：那里的拒绝文案只能给「去设置里启动」，一句做不到的
    // 建议只会换来重试。
    // 沙箱本身由用户在设置页启停，工具只经 computerUseRequest 下发。
    ...(computerUsePlan.tools
      ? createComputerUseTools(requestBroker, command.sessionId, command.computerUse?.uiLanguage)
      : []),
    // sandbox_*（PR3）：沙箱里那份 Edge 的 DOM 级工具（navigate / observe / click / type /
    // extract / wait / screenshot / upload / download）。与像素组同一个实验开关——它们
    // 操作的是同一个沙箱，分开两个开关只会让模型看到半套工具。写动作的 element 字段是
    // 给 PR4 确认卡用的（审批卡上给用户看一句人话，而不是一个选择器）。
    ...(computerUsePlan.tools
      ? createSandboxBrowserTools(
          requestBroker,
          command.sessionId,
          {
            allowNetwork: computerUsePlan.allowNetwork,
            networkControlled: computerUsePlan.networkControlled,
          },
          command.computerUse?.uiLanguage,
        )
      : []),
    // 演示文稿（./slides-tools.ts）：slides_create / read / write / edit / insert_image / export。
    // 文件读写在本进程直做（路径限工作区 + 附加目录），只有导出过 broker 找主进程
    ...(featureOn("docs-slides")
      ? createSlidesTools(requestBroker, command.sessionId, {
          cwd: command.cwd,
          writeRoots: [command.cwd, ...(command.directories?.attached ?? [])],
          workspaceId: command.workspaceId,
          imageReadRoots: imageReadRoots(command),
          // 用户附的图：预算账里记着 hash → 附件副本路径（本轮的在 pendingRefs，旧轮的在 refs）；最近的在前
          attachedImages: () => [...new Set([...budget.refs.values(), ...budget.pendingRefs.values()])].reverse(),
        })
      : []),
    // 文档（./doc-tools.ts）：doc_open / doc_insert_image / doc_export。文件读写在本进程直做（路径限工作区 + 附加目录），
    // 只有导出过 broker 找主进程（PDF 要隐藏窗口）
    ...(featureOn("docs-slides")
      ? createDocTools(requestBroker, command.sessionId, {
          cwd: command.cwd,
          writeRoots: [command.cwd, ...(command.directories?.attached ?? [])],
          workspaceId: command.workspaceId,
          imageReadRoots: imageReadRoots(command),
        })
      : []),
    // agent 的终端工具组（PR2）：开可见终端、写命令、读输出。
    // 本分支只有用户发起这一种来源（没有定时任务 / 委派 / 外部桥），所以这里不按来源
    // 拦；将来自动化入口出现时，在这里按来源决定要不要注册——Proma 的判据是
    // 「没有用户在场的来源不配拿可见终端」（它会悄悄扩大权限）
    ...(featureOn("terminal")
      ? createTerminalTools(requestBroker, command.sessionId, {
          cwd: command.cwd,
          // 授权目录与开轮目录清单同源：prompt 里说「你可以去这些目录」，这里就认这些
          authorizedDirs: [command.cwd, ...(command.directories?.attached ?? [])],
        })
      : []),
    // agent 的 LaTeX 工具（PR1）：compile_latex。latexmk 与 .log 解析在主进程
    // （main/latex/），这里只翻译参数；目录授权在主进程按会话名单硬校验
    ...(featureOn("paper")
      ? createLatexTools(requestBroker, command.sessionId, {
          cwd: command.cwd,
          writeRoots: [command.cwd, ...(command.directories?.attached ?? [])],
        })
      : []),
    // Office（./office-tools.ts）：read_office / edit_office。OfficeCLI 子进程、备份与
    // 改动清单在主进程（office/service.ts）；这一层只翻译参数
    ...(featureOn("office") ? createOfficeTools(requestBroker, command.sessionId, { cwd: command.cwd }) : []),
    // Word 导出：export_docx。pandoc / 模板体检 / OOXML 后处理 / 原子写都在主进程
    // （main/docx-export/），这里只翻译参数与把产物交给右栏打开
    ...(featureOn("paper") ? createDocxExportTools(requestBroker, command.sessionId, { cwd: command.cwd }) : []),
    // 派发 / 回信时把此刻用户的语言交给主进程（写进通道消息的 lang）。session 在工具之后才创建，
    // 所以用延迟读：工具被调用时 sessionForLang 已经就位
    ...(featureOn("sub-sessions")
      ? createChannelTools(requestBroker, command.sessionId, role, () =>
          sessionForLang === undefined ? undefined : currentReplyLang(sessionForLang.messages as ContextMessage[]),
        )
      : []),
    ...(memoryTools
      ? createMemoryTools(requestBroker, command.sessionId, {
          scope: { workspaceId: command.workspaceId, cwd: command.cwd },
          // 轮号在 echoAndPrompt 算好写进 memory.turn；没开轮（压缩）时不会调到工具
          turn: () => memory.turn ?? 1,
        })
      : []),
    ...(automationTools ? createAutomationTools(requestBroker, command.sessionId) : []),
    ...(subAgentTools ? createSubAgentTools(requestBroker, command.sessionId) : []),
  ];
  const registeredTools = withoutSwitchedOff(customTools, (tool) => tool.name, featuresOff);
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager,
    model,
    // 内建工具集走上面那句 applyOverrides({ defaultTools })，**不在这里传 `tools`**——
    // `tools` 是全局白名单，会把自定义工具（MCP / read_pdf / browser / …）一并过滤掉。
    // 思考档每轮显式给：不传的话 pi 退到用户全局 ~/.pi/agent/settings.json，
    // 那是另一个应用的配置——这一刀收归己有的就是它
    thinkingLevel: command.thinkingLevel,
    ...(registeredTools.length > 0 ? { customTools: registeredTools } : {}),
    // 聊天的工具面是显式白名单：pi 的 tools 连自定义工具一起过滤，名单外的一个都到不了模型
    ...(chatTools !== null ? { tools: chatTools.tools } : {}),
    ...(linked ? { tools: [...linkedToolNames] } : {}),
  });
  // 订阅车道改写的落点补全（cc-billing-stream.ts）：压缩 / 分支摘要绕过主循环的
  // before_provider_request，包一层 streamFunction 把改写给到每一条出站请求
  sessionForLang = session;
  applyBillingStreamPatch(session);
  // Claude 官方直连的主会话用 1 小时提示缓存，子会话与网关保持 pi 默认（cache-retention.ts）
  applyCacheRetentionPatch(session, role);
  // 开轮即推一次真值：模型可能把我们传的档 clamp 到就近支持档（静默），
  // 芯片必须显示 clamp 后的事实而不是用户点的意图。每轮都推也兼容
  // 「换模型后支持集变了」——芯片每次开轮自我纠真。
  // 带上型号：supported 只对它成立，renderer 切型号后靠它判过期（见 AgentEvent 注释）。
  // 型号取 session.model（与 getAvailableThinkingLevels 同源），缺了才退到本轮解析的 model
  const thinkingModel = (): { providerId: string; modelId: string } => {
    const current = session.model ?? model;
    return { providerId: current.provider, modelId: current.id };
  };
  send({
    type: "thinking",
    sessionId: command.sessionId,
    ...thinkingModel(),
    level: session.thinkingLevel,
    supported: session.getAvailableThinkingLevels(),
  });

  const adapter = new TranscriptAdapter({ newId: () => randomUUID(), now: () => Date.now() });
  const echoed = note.echoed;
  // 本轮时间语义（A-1）：echoedAt 由 submit / interrupt 的回显处填；sawAssistant 由
  // 下面的订阅置位。预检压缩（prompt 前那一次）发生时 echoedAt 已有、sawAssistant
  // 还是 false——compaction_end 据此盖回显的时间戳，界碑落到刚发那句之前。
  const turn: TurnTiming = { echoedAt: null, sawAssistant: false };
  // 本轮被停止 / 抢跑过就不报回合失败：abort 后 pi 再调一次模型得到的 aborted 错误不是模型错误
  const observeTurnFailure = createTurnFailureTracker(
    () => running.get(command.sessionId)?.abortRequested === true,
  );
  const unsubscribe = session.subscribe((event) => {
    // 文件快照的 after：工具落定即读盘。不 await（读盘是毫秒级，不该卡事件流），
    // finalize 自己等在途读全部落定
    if (event.type === "tool_execution_start") {
      webWatch.windows.begin(event.toolCallId, event.toolName, Date.now(), event.args);
    }
    if (event.type === "tool_execution_end") {
      void tracker.noteExecutionEnd(event.toolCallId);
      webWatch.windows.finish(event.toolCallId, Date.now());
    }
    // 不重试的模型错误（400 / 401 …）只留下一条空 error 回答，我们不落盘也不渲染它——
    // 回合终局时补报一条回合级失败，让错误挂在这轮没得到回答的话下面（见 ./turn-failure.ts）
    const turnFailure = observeTurnFailure(event);
    if (turnFailure !== null) {
      send({ type: "failed", sessionId: command.sessionId, message: turnFailure, turn: true });
    }
    const adaptable = asAdaptable(event);
    if (adaptable) {
      // 排队消息的「迟到显形」留在原处：本地没回显过的 user message_start 当场造
      // item（显示 + 落盘同步发生）。无状态模型下 pi 队列不再被使用，这里是纯
      // 防御——万一 pi 再 emit user 消息，宁可显示也不丢记录。
      if (adaptable.type === "message_start" && adaptable.message.role === "user") {
        const text = userText(adaptable.message.content);
        if (echoed.has(text)) {
          echoed.delete(text);
        } else if (text !== "") {
          for (const progress of adapter.userPrompt(splitEchoBlocks(text))) {
            send({ type: "progress", sessionId: command.sessionId, progress });
          }
        }
      }
      if (adaptable.type === "message_start" && adaptable.message.role === "assistant") {
        turn.sawAssistant = true;
      }
      for (const progress of adapter.apply(adaptable)) {
        send({ type: "progress", sessionId: command.sessionId, progress });
      }
      // usage 与这条 LLM 响应一起落账：消息完成即推，轮内多次工具往返时数字逐条跳。
      // 一轮多推几个几百字节的小对象，比起上面每条 delta 一帧的流式转发可忽略。
      if (event.type === "message_end") pushStats(command.sessionId, session);
      return;
    }
    if (event.type === "agent_start") send({ type: "phase", sessionId: command.sessionId, phase: "turn" });
    // pi 内部改档（目前只有我们自己的 setThinkingLevel 会触发，防御性放行）：
    // 档位变了芯片必须跟着真——开轮那次推送之外的第二道保险
    if (event.type === "thinking_level_changed") {
      send({
        type: "thinking",
        sessionId: command.sessionId,
        ...thinkingModel(),
        level: event.level,
        supported: session.getAvailableThinkingLevels(),
      });
    }
    // 注意：agent_settled **不在这里发 idle**——idle 只由 startTurn 的 finally 发，
    // 保证它一定晚于 dispose 与 running.delete。早发的话 renderer 的投递会在
    // 清理完成前回流，撞上「already running」（prompt resolve 与事件发射的
    // 先后没有契约保证，不能赌）。stats 落盘照旧在这里：settled 就是轮的账已结清。
    if (event.type === "agent_settled") {
      // 整轮落定兜一次：接住最后一条消息之后落账的用量（toolResult 计费）与 abort 边角。
      // **这一帧落盘**：它就是 `SessionMeta.stats` 说的「上一次跑完时的快照」
      pushStats(command.sessionId, session, true);
    }
    // 压缩是一次真实的 LLM 调用，期间必须显示忙碌而不是「可以说话」；
    // renderer 按 phase === "compaction" 显示居中的压缩进行态。
    if (event.type === "compaction_start") {
      send({ type: "phase", sessionId: command.sessionId, phase: "compaction" });
    }
    if (event.type === "compaction_end") {
      // 手动压缩轮不在这里发 idle——idle 只由 startTurn 的 finally 发（晚于 dispose
      // 与 running.delete），在这里发会让 renderer 的投递撞上 already running，
      // 与 agent_settled 那处同一条纪律。轮内自动压缩压完轮还在，回 turn。
      if (!isCompactionTurn) send({ type: "phase", sessionId: command.sessionId, phase: "turn" });
      // aborted / 无 result 的压缩（用户中止、摘要失败）不留界碑——历史没有被折叠
      if (!event.aborted && event.result !== undefined) {
        send({
          type: "compaction",
          sessionId: command.sessionId,
          record: {
            role: "compacted",
            id: randomUUID(),
            summary: event.result.summary,
            tokensBefore: event.result.tokensBefore,
            tokensAfter: event.result.estimatedTokensAfter,
            // A-1：预检压缩盖回显的时间戳（界碑落到刚发那句之前，mergeCompactions
            // 同毫秒平局界碑排前）；轮内压缩照旧用当下时间
            timestamp: compactionBoundaryTimestamp(turn, Date.now()),
          },
        });
      }
      // 失败（手动与自动同一条路）唯一的报错出口；pi 会给消息加
      // "Compaction failed: " 前缀，翻译前剥掉
      if (!event.aborted && event.errorMessage !== undefined) {
        send({
          type: "failed",
          sessionId: command.sessionId,
          message: compactionErrorText(event.errorMessage.replace(/^Compaction failed: /, "")),
        });
      }
      // 压缩后 contextUsage.tokens 变 null（上一次 usage 反映的是压缩前的上下文，不可信），
      // 推一次让 UI 如实显示未知；token / 花费总额不受压缩影响、继续累计。
      // **落盘**：重开应用时该看到的就是「压缩过、上下文占用未知」这个真实状态
      pushStats(command.sessionId, session, true);
    }
    // 自动重试：对话主链路（auto_retry）与压缩/摘要调用（summarization_retry）共用这份翻译。
    // pi 只经事件暴露、不落盘。等待结束时 pi 会再发一次 agent_start（翻回 phase "turn"），
    // renderer 靠它清重试槽——不依赖下面 status: null 的到达，事件丢了也自愈。
    // **前 N 次不进界面**（retryVisibleToUi，阈值与理由见 ./retry-policy.ts）：
    // 拦在这层而不是 renderer，是因为 retry 事件只为驱动 UI 槽而存在，这里是它的
    // 唯一生产者，策略与参数（./retry-policy.ts）同处一层。被拦掉的等待期间 phase
    // 仍是 "turn"（pi 的 agent_settled 要等整轮 prompt+continue 收尾才发），
    // renderer 底部的 Responding 行照常跳秒——用户看得到「还在跑」，不会误以为卡死。
    if (
      (event.type === "auto_retry_start" || event.type === "summarization_retry_scheduled") &&
      retryVisibleToUi(event.attempt)
    ) {
      send({
        type: "retry",
        sessionId: command.sessionId,
        status: {
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          startedAt: Date.now(),
          errorMessage: event.errorMessage,
        },
      });
    }
    if (
      event.type === "auto_retry_end" ||
      event.type === "summarization_retry_attempt_start" ||
      event.type === "summarization_retry_finished"
    ) {
      send({ type: "retry", sessionId: command.sessionId, status: null });
      // 重试耗尽是回合级终局，沿用压缩失败的同一条报错通路（failed → 红色提示）。
      // "Retry cancelled" 是用户主动点停止（pi 固定字面量，精确锁版本稳定）：自己按的，不报。
      // turn 标记让 renderer 把它标注到对话里——挂在这轮没送出去的消息下面，
      // 而不是输入框上方的全局红字（用户裁决：失败属于那句话，不属于输入框）。
      if (
        event.type === "auto_retry_end" &&
        !event.success &&
        event.finalError !== "Retry cancelled"
      ) {
        send({
          type: "failed",
          sessionId: command.sessionId,
          message: `Failed after ${event.attempt} retries: ${event.finalError ?? "unknown"}`,
          turn: true,
        });
      }
    }
  });

  // 开机即推一次：新会话给零值；唤醒的旧会话立刻给真累计——余量不用等第一轮跑完。
  // **落盘**：唤醒时 pi 给的才是跨重启的真累计，比我们上次存的快照新，当场就该校准
  pushStats(command.sessionId, session, true);
  send({
    type: "created",
    sessionId: command.sessionId,
    // 主进程要把它记进会话 meta，否则下次就找不回这本子了。**每轮都发**：
    // open 失败退回新建时 pi 会换文件，按轮自愈比只在首轮发一次稳。
    piSessionFile: sessionManager.getSessionFile() ?? null,
  });

  return { session, adapter, unsubscribe, turn, tracker, webWatch, budget, memory, intentAbort };
}

function openOrCreate(command: OpenInput): SessionManager {
  if (command.piSessionFile !== undefined) {
    try {
      return SessionManager.open(command.piSessionFile, command.piSessionDir, command.cwd);
    } catch (error) {
      console.error("[agent-runtime] 打不开 pi 的 session 文件，退回新建", error);
    }
  }
  return SessionManager.create(command.cwd, command.piSessionDir);
}

/**
 * 跑一轮（submit / compact 共用骨架）：占坑 → open → run → 清理。
 *
 * **占坑在最前**：open 是几百毫秒的异步，中间会让渡事件循环——不先占坑的话，
 * 同一会话的 interrupt 会在 open 期间到达、看不到坑、再开一本同样的 JSONL，
 * 两个 AgentSession 写同一份 pi 本子（记录写坏，修不回来）。
 *
 * 清理序列（finally）：退订 → dispose → 出表 → **补发 phase idle**。idle 放在
 * 这里而不是 agent_settled 的翻译处，是给 renderer 投递排队消息的时序契约：
 * 「收到 idle 时，这一轮一定已经完全收尾，submit 不会撞 already running」。
 * 正常结束、abort、异常路径都经过这里，幂等（renderer 的槽是 set 不是累加）。
 */
function startTurn(command: OpenInput, run: (opened: OpenedTurn) => Promise<unknown>): Promise<void> {
  const id = command.sessionId;
  return startCycle(
    running,
    id,
    async () => {
      const opened = await openTurn(command, command.type === "compact");
      return {
        abort: () => {
          // 意图召回的 HTTP 流不听 pi 的 abort：停轮时一起拆掉，否则 /recall 会
          // 跑完才被静默判死（确认卡的等待也不听 abort，见 settleIntentAsks）
          opened.intentAbort.abort();
          opened.session.abort();
        },
        dispose: () => opened.session.dispose(),
        unsubscribe: opened.unsubscribe,
        session: opened.session,
        adapter: opened.adapter,
        turn: opened.turn,
        tracker: opened.tracker,
        webWatch: opened.webWatch,
        budget: opened.budget,
        memory: opened.memory,
        intentAbort: opened.intentAbort,
      };
    },
    async (parts) =>
      run({
        session: parts.session,
        adapter: parts.adapter,
        unsubscribe: parts.unsubscribe,
        turn: parts.turn,
        tracker: parts.tracker,
        webWatch: parts.webWatch,
        budget: parts.budget,
        memory: parts.memory,
        intentAbort: parts.intentAbort,
      }),
    // settled 一定晚于 dispose 与出表（turn-cycle 的收尾序）——renderer 收到
    // idle 时本轮已完全收尾，排队投递不会撞 already running
    () => send({ type: "phase", sessionId: id, phase: "idle" }),
  );
}

/**
 * pi 侧分支（C-2）：开一个**一次性的** SessionManager 读源本子，对账后用 pi 自己的
 * `createBranchedSession` 裁新文件。绝不碰活着的 manager——那个方法会把实例原地
 * 换绑到新文件上，误用在活会话的 manager 上，后续追加就写进分支文件了（事故形状）。
 * 源会话正在跑也没关系：只读源文件、只写新文件，追加与读取互不干扰。
 * 对账输入是 **getBranch()（当前叶子路径）**：会话回退会在本子里留废枝，文件序
 * （getEntries）会把废枝也数进来，从第一次回退起对账必然错位。
 */
async function branchPiSession(command: Extract<AgentCommand, { type: "branch" }>): Promise<void> {
  const manager = SessionManager.open(command.sourcePiSessionFile, undefined, command.cwd);
  const targetId = planBranchCut(manager.getBranch(), command.roles);
  const branchFile = manager.createBranchedSession(targetId);
  if (branchFile === undefined) throw new Error("pi produced no branch file");
  // 复用 created 事件通路：主进程对 branch 与开机用同一条等待逻辑
  send({ type: "created", sessionId: command.sessionId, piSessionFile: branchFile });
}

/**
 * 会话回退的 pi 侧一刀（不依赖任何表，直接裁文件）：详见 pi-book-edit.ts。
 * **会话不在跑是硬前提**——在跑的话工具还没落定，此刻裁枝会把进行中的轮
 * 写进废枝；由这里拒绝（主进程的 renderer 禁用只是第一道，这是信任边界）。
 */
function revertPiBookCommand(command: Extract<AgentCommand, { type: "revertPiBook" }>): void {
  if (running.has(command.sessionId)) {
    throw new Error("the session is still running — stop it before reverting");
  }
  const manager = SessionManager.open(command.sourcePiSessionFile, undefined, command.cwd);
  revertPiBook(manager, command.roles, { targetMessageId: command.targetMessageId });
  send({ type: "piBookEdited", sessionId: command.sessionId, edit: "revert" });
}

/**
 * 单轮撤销的 pi 侧一刀：在当前叶子追加告知模型的 custom_message（进上下文）。
 * 同样要求会话不在跑；notice 是主进程拼好的完整句子（含文件清单）。
 */
function undoPiBookCommand(command: Extract<AgentCommand, { type: "undoPiBook" }>): void {
  if (running.has(command.sessionId)) {
    throw new Error("the session is still running — stop it before undoing");
  }
  const manager = SessionManager.open(command.sourcePiSessionFile, undefined, command.cwd);
  undoPiBook(manager, command.notice);
  send({ type: "piBookEdited", sessionId: command.sessionId, edit: "undo" });
}

/**
 * 会话迁移的 pi 侧一刀：追加「工作目录换了」的通知（进上下文）。同样要求会话不在跑——
 * 主进程按 phase 先筛过一道，这里是信任边界的再校验。command.cwd 是新目录。
 */
function movePiBookCommand(command: Extract<AgentCommand, { type: "movePiBook" }>): void {
  if (running.has(command.sessionId)) {
    throw new Error("the session is still running — stop it before moving");
  }
  const manager = SessionManager.open(command.sourcePiSessionFile, undefined, command.cwd);
  movePiBook(manager, command.notice);
  send({ type: "piBookEdited", sessionId: command.sessionId, edit: "move" });
}

/**
 * pi 内建 provider 目录 → 我们的 BuiltinProvider。读的是内建快照 + 本地缓存的 pi.dev 覆盖层，
 * 不联网、不读用户的 ~/.pi/agent（createModelRuntime）。
 */
async function listBuiltins(): Promise<void> {
  const runtime = await createModelRuntime();
  // 映射跟注册时的跨目录推断共用一份（toBuiltinProvider）：设置页看到的目录快照
  // 必须与 agent 借参数时用的是同一份，否则两边会对同一个模型说出两个窗口。
  send({ type: "builtins", providers: runtime.getProviders().map(toBuiltinProvider) });
}

/**
 * 回显用户消息并交给 pi。submit 与 interrupt 的这一段逐字相同，抽出来是因为
 * 各写一份迟早漂移（一份改了缩放口径另一份没跟的那种事故）。
 *
 * - 用户消息先落地再发给模型——不等模型回，UI 立刻看得到自己刚说的话。
 *   echoed 记一笔：pi 随后 emit 的 message_start 是这条的回声，别重复显示。
 *   **记的是拼好的整段**（composePromptText）：pi 的回声正文是拼好的那份，
 *   对账按文本全等。
 * - expandPromptTemplates 关掉：展开会改写文本，破坏按文本做的回声对账；
 *   且本仓没有 skill / template / 斜杠命令的 UI，展开本就无对象。
 * - 附图先缩好再回显：落盘与送给模型的是同一份。缩不了就在这里抛——
 *   回显之前，转录里不会留下一条没发出去的消息。
 * - 文件引用与粘贴块组装进正文之后；回显块保留块界（粘贴块 / 文件清单各自独立
 *   text 块），显示层按块解析回 chip。
 */
/**
 * 意图系统（实验功能 intent-system）的轮内闸门：回显之后、调模型之前跑 /recall。
 *
 * 三种结局：
 * - `injection: null` = 这一轮失败 / 取消——
 *   失败时本轮不回答（卡片终态事件已发，phase idle 由 startTurn 的 finally 兕）；
 * - `injection: ""` = 开关关闭（command.intent 缺席，见 INTENT_GATE_OFF）/ 门卫跳过 / 空注入：
 *   照常用原话回答（composeIntentPrompt 直通）；
 * - 其它字符串 = 交给模型的注入块（附件方式时是交付说明）。
 *
 * 事件流（intentRecall）与终态记录（intentRecallRecord）都从这里发出，主进程
 * 落盘 + 广播 + 记 token 账。上下文文件（服务端作者）覆盖写到会话工作台，
 * 写失败只记日志不挡回答。
 */
async function runIntentGate(
  command: Extract<AgentCommand, { type: "submit" | "interrupt" }>,
  intentAbort: AbortController,
  turnId: string,
): Promise<{ injection: string | null }> {
  const intent = command.intent;
  // 开关关闭不是失败：空注入、照常回答（见 INTENT_GATE_OFF）
  if (intent === undefined) return INTENT_GATE_OFF;
  const workbench = command.directories?.workbench ?? null;
  const startedAt = Date.now();
  let card = initialRecallCard(turnId, startedAt);
  const outcome = await runIntentRecall(
    {
      baseUrl: intent.baseUrl,
      sessionId: command.sessionId,
      turnId,
      title: intent.title,
      // 召回的提问与 QA 存档同一口径（intentQuestionText）：引用块原样 + 粘贴文本全文
      q: intentQuestionText(command.text, command.pasted ?? []),
      ...(intent.models !== undefined ? { models: intent.models } : {}),
    },
    intentAbort.signal,
    (event) => {
      card = applyRecallEvent(card, event);
      send({ type: "intentRecall", sessionId: command.sessionId, turnId, event });
    },
  );
  const base = {
    role: "intent-recall" as const,
    id: randomUUID(),
    turnId,
    runId: card.runId,
    timestamp: startedAt,
    startedAt,
    scene: card.scene,
    qaTotal: card.accepted?.qaTotal ?? null,
    passed: card.progress?.passed ?? null,
    budgetMs: card.accepted?.budgetMs ?? null,
    peak: card.accepted?.peak ?? false,
    summary: card.review?.summary ?? null,
    selected: card.review?.selected ?? [],
    ask: card.review?.ask ?? [],
    ...(card.review !== null && card.review.askRemaining > 0 ? { askRemaining: card.review.askRemaining } : {}),
    skipped: card.skipped,
    gateWhy: card.gateWhy,
  } satisfies Omit<IntentRecallRecord, "status" | "finishedAt" | "timings" | "error" | "halted" | "stages" | "confirm" | "usage">;
  const sendRecord = (
    status: "done" | "error" | "cancelled",
    extra: {
      finishedAt: number;
      timings: IntentRecallTiming | null;
      error: { stage: string; message: string; retryable: boolean } | null;
      confirm?: IntentRecallRecord["confirm"];
      halted?: { stage: string; done: number | null; total: number | null } | null;
      usage?: IntentRecallRecord["usage"];
    },
  ): void => {
    send({
      type: "intentRecallRecord",
      sessionId: command.sessionId,
      record: {
        ...base,
        status,
        stages: stagesOfCard(card, extra.error?.stage ?? extra.halted?.stage ?? null),
        finishedAt: extra.finishedAt,
        timings: extra.timings,
        error: extra.error,
        halted: extra.halted ?? null,
        ...(extra.confirm === undefined || extra.confirm === null ? {} : { confirm: extra.confirm }),
        ...(extra.usage === undefined ? {} : { usage: extra.usage }),
      },
    });
  };
  if (outcome.kind === "done") {
    let injection = outcome.injection;
    let confirm: IntentRecallRecord["confirm"] = null;
    // 上下文文件（服务端是作者）：覆盖写完再走（几毫秒的本地写，等它换来模型
    // 一定能读到）；写失败只记日志，注入块退回服务端给的原文（拼进原话）
    const applyContext = async (context: IntentContextFile): Promise<void> => {
      if (workbench === null) return;
      try {
        await writeIntentContextFiles(workbench, context);
      } catch (cause) {
        console.error("[intent-recall] 上下文文件写失败（不挡回答）", cause);
        return;
      }
      injection = composeAttachmentPrompt(intentContextPath(workbench), context.notice, context.added);
    };
    if (outcome.context !== null) await applyContext(outcome.context);
    // 门卫跳过：注入块为空串，回答照常用原话，不等、不弹确认
    if (outcome.skipped === "gate") {
      sendRecord("done", { finishedAt: Date.now(), timings: card.timings, error: null });
      return { injection: "" };
    }
    // 回答前确认：needsFeedback 且真有确认项时先不发给模型，把 ask 交给 renderer
    // 弹卡，等应答再 POST /feedback 换最终注入块。等待无超时；取消走 settleIntentAsks
    const ask = card.review?.ask ?? [];
    if (outcome.needsFeedback && ask.length > 0) {
      const decision = await intentConfirmWaiter.ask(command.sessionId, outcome.runId, turnId, ask);
      if (decision === "cancelled") {
        sendRecord("cancelled", { finishedAt: Date.now(), timings: card.timings, error: null });
        return { injection: null };
      }
      const feedback = await submitIntentFeedback(intent.baseUrl, outcome.runId, decision.answers, decision.note);
      if (!feedback.ok) {
        // /feedback 失败或 404：不回答，卡片写原因（用户重发即重跑）
        sendRecord("error", {
          finishedAt: Date.now(),
          timings: card.timings,
          error: { stage: "s4", message: feedback.message, retryable: true },
          halted: { stage: "s4", done: null, total: null },
        });
        return { injection: null };
      }
      injection = feedback.injection;
      if (feedback.context !== null) await applyContext(feedback.context);
      confirm = {
        action: decision.action,
        answers: decision.answers,
        note: decision.note,
        edgesWritten: feedback.edgesWritten,
        ...(feedback.promoted === null ? {} : { promoted: feedback.promoted }),
      };
    }
    sendRecord("done", {
      finishedAt: Date.now(),
      timings: card.timings,
      error: null,
      ...(confirm === null ? {} : { confirm }),
      ...(outcome.usage === null ? {} : { usage: outcome.usage }),
    });
    return { injection };
  }
  const cancelled = outcome.kind === "cancelled";
  sendRecord(cancelled ? "cancelled" : "error", {
    finishedAt: Date.now(),
    timings: null,
    error: cancelled
      ? null
      : { stage: outcome.stage, message: outcome.message, retryable: outcome.retryable },
    halted: cancelled
      ? null
      : {
          stage: outcome.stage,
          done: outcome.stage === "s3" ? (card.progress?.done ?? null) : null,
          total: outcome.stage === "s3" ? (card.progress?.total ?? null) : null,
        },
  });
  return { injection: null };
}

/**
 * 两本账对齐（意图系统的核心不变量）：把主进程从转录尾部推导出的未消化 user
 * 原话逐条补记进 pi 本子。必须在 prompt **之前**——补记的是「此前失败轮留下的
 * 尾巴」（召回失败 / 取消时原话已回显进 Orbita 转录、但没进 pi 本子），顺序错了
 * 就插到本轮后面去了。appendMessage 不跑模型、不触发 message_start——回声对账
 * 不经过这条路径。
 */
function flushBackfill(session: AgentSession, texts: readonly string[] | undefined): void {
  if (texts === undefined || texts.length === 0) return;
  for (const text of texts) {
    try {
      session.sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      });
    } catch (cause) {
      // 补记失败宁可记账继续跑：分支对账会因此拒绝（安全失败），不该让对话开不了
      console.error("[intent-recall] backfill 补记失败", cause);
    }
  }
}

/**
 * 拷图进文档 / 演示文稿时，工作区与附加目录之外额外放行的读根：会话工作台、本会话的附件副本目录、
 * 浏览器下载目录——系统提示词里都明说「可以去读」。其余位置（含 `../` 与工作区外绝对路径）一律不放。
 */
function imageReadRoots(command: {
  attachmentsDir: string;
  directories?: { workbench: string; browserDownloads?: string };
}): string[] {
  const roots = [command.attachmentsDir];
  if (command.directories !== undefined) {
    roots.push(command.directories.workbench);
    if (command.directories.browserDownloads !== undefined) roots.push(command.directories.browserDownloads);
  }
  return roots.filter((root) => root !== "");
}

/**
 * 子会话身份：开轮目录清单的 related 里有 `relation === "parent"` 的一项 → 本会话是被
 * 派出的子会话。通道工具、记忆工具的注册与召回块的纠错提示都认它一处。
 */
function isChildSession(command: { directories?: { related?: readonly { relation: string }[] } }): boolean {
  return command.directories?.related?.some((entry) => entry.relation === "parent") === true;
}

/**
 * 轮前记忆召回的硬超时：主进程读盘 + 词法打分是毫秒级，6 秒已是「出事了」
 * （主进程侧另有 4 秒的转发超时先兑，这里只兑主进程失联）。
 */
const MEMORY_RECALL_TIMEOUT_MS = 6_000;

/**
 * 轮前召回：拿用户原话问主进程要相关记忆（主进程再
 * 转发给记忆服务进程），组装注入块。**任何失败都返回 null**（超时 / ok:false /
 * 异常 / 空命中）——轮前是同步等的，记忆的任何问题都不该拦住开轮（#228 的纪律）。
 */
async function recallMemories(
  sessionId: string,
  query: string,
  turn: number,
  scope: { workspaceId: string | null; cwd: string },
  canRevise: boolean,
): Promise<string | null> {
  try {
    const outcome = await requestBroker.request<MemoryRecallOutcome>(
      { type: "memoryRecallRequest", sessionId, query, turn, scope },
      MEMORY_RECALL_TIMEOUT_MS,
    );
    if (!outcome.ok || outcome.hits.length === 0) return null;
    return buildMemoryBlock(outcome.hits, { canRevise });
  } catch (cause) {
    console.warn("[memory] 轮前召回失败（不注入，照常开轮）", cause);
    return null;
  }
}

async function echoAndPrompt(
  opened: OpenedTurn,
  note: LedgerNote,
  command: Extract<AgentCommand, { type: "submit" | "interrupt" }>,
): Promise<void> {
  const images = await preparePromptImages(command.images);
  // 附图引用记账（hash 对缩放后的 data 算——pi 本子里存的是那份）：占位文本要能给出
  // 可 read 回来的原图绝对路径，靠这份账把 hash 对到文件
  for (const image of images) {
    if (image.original === undefined) continue;
    const name = image.original.slice(image.original.indexOf("/") + 1);
    opened.budget.pendingRefs.set(hashImage(image.data), join(command.attachmentsDir, name));
  }
  const pasted = command.pasted ?? [];
  const files = command.files ?? [];
  // 本轮轮号（按用户消息计，1 起）：注入账本与条目分组的键——prompt 之前的
  // 历史里数用户消息 +1（#228 的口径，与 renderer 划选引用一致）
  const turn = opened.session.messages.filter((message) => message.role === "user").length + 1;
  opened.memory.turn = turn;
  // 轮前记忆召回：召回块**不拼进用户原话**，放进本轮的
  // pending，首个 LLM 调用时由 orbita-memory-attach 扩展作为独立块挂到这条消息上
  // （见 memory-inject.ts）。超时 / 报错 / 空命中都不挂——记忆的失败不拦开轮。
  // 子会话也召回（读不写，写入门禁在主进程的轮后路径）
  const featuresOff = command.featuresOff ?? [];
  opened.memory.pending =
    command.sessionMemory === true && !featuresOff.includes("memory")
      ? await recallMemories(
          command.sessionId,
          command.text,
          turn,
          { workspaceId: command.workspaceId, cwd: command.cwd },
          // 块里讲「用 memory_revise 改」只对注册了工具的根会话；子会话的块不讲
          !isChildSession(command),
        )
      : null;
  const readDocx = !featuresOff.includes("office");
  const promptText = composePromptText(command.text, pasted, files, images.length, readDocx);
  // 本回显 user item 的 id（意图召回的 turnId 与 /ingest 的去重键都用它）；
  // 纯图片等极端情况下没有文字 item，退回临时 id（recall 卡片照常，只是与转录对不上）
  let turnId = "";
  // 正文按空行拆成块再回显：句中粘贴胶囊（方案 C）组装后就是 <pasted-text> 块内联
  // 在正文里，拆开才能被显示层按内容认出来（splitUserTextBlocks）。纯正文拆了
  // 再拼回去逐字不变（空行既是拆分符也是拼回符），旧消息行为不动
  for (const progress of opened.adapter.userPrompt(splitEchoBlocks(command.text), images, attachmentBlocks(pasted, files, readDocx))) {
    // A-1：回显的时间戳留给预检压缩的界碑盖戳用（compactionBoundaryTimestamp）
    if (progress.type === "item_started") {
      opened.turn.echoedAt = progress.item.timestamp;
      if (turnId === "") turnId = progress.item.id;
    }
    send({ type: "progress", sessionId: command.sessionId, progress });
  }
  // 意图闸门（实验功能）：回显之后、调模型之前。失败 / 取消时本轮不回答
  // （直接返回；轮尾文件账由 startTurn 的 finally 兕）
  const gate = await runIntentGate(command, opened.intentAbort, turnId === "" ? randomUUID() : turnId);
  if (gate.injection === null) return;
  const finalPrompt = composeIntentPrompt(gate.injection, promptText);
  // 两本账对齐：失败轮留下的 user 尾巴补记进 pi 本子，必须在 prompt 之前
  flushBackfill(opened.session, command.backfill);
  // **回声对账记最终发给 pi 的那份**（有意图时是注入块 + 原话）：pi 随后 emit 的
  // user message_start 是它，命中即丢；转录里落的仍是原话（回显已在上面发生）
  note.echoed.add(finalPrompt);
  await opened.session.prompt(finalPrompt, {
    expandPromptTemplates: false,
    ...(images.length > 0 ? { images: forModel(images) } : {}),
  });
}

async function handle(command: AgentCommand): Promise<void> {
  if (command.type === "listBuiltins") {
    await listBuiltins();
    return;
  }
  if (command.type === "refreshCatalogs") {
    await catalogRefresher.request(command.scope, command.catalogIds);
    return;
  }
  // 意图确认卡的回答（实验功能 intent-system）：对不上号的陈旧应答丢弃不串台
  if (command.type === "intentConfirmResult") {
    intentConfirmWaiter.answer(command.requestId, command.decision);
    return;
  }

  // 分支带的是「新会话的 id」，此刻账本里还没有——不依赖任何表，直接裁文件
  if (command.type === "branch") {
    await branchPiSession(command);
    return;
  }

  // 回退 / 撤销的 pi 侧一刀：同步文件操作，完成经 piBookEdited 回执
  if (command.type === "revertPiBook") {
    revertPiBookCommand(command);
    return;
  }
  if (command.type === "undoPiBook") {
    undoPiBookCommand(command);
    return;
  }
  if (command.type === "movePiBook") {
    movePiBookCommand(command);
    return;
  }

  if (command.type === "submit") {
    await startTurn(command, async (opened) => {
      try {
        await echoAndPrompt(opened, ledgerNote(command.sessionId), command);
      } finally {
        await reportFileTurn(command.sessionId, opened.tracker, opened.webWatch);
      }
    });
    return;
  }

  if (command.type === "interrupt") {
    // 队列在 renderer 一侧（docs/plans/2026-09-06-排队队列所有权收回），
    // 这里只做两件事：停下正在跑的这一轮（等它完全收尾），把这句话作为新一轮发出去。
    // 不碰 pi 的 steering/followUp——那正是要断掉的耦合。
    // **抢跑语义：中间没有「空闲」**——旧轮收尾不发 idle（preempt），否则 renderer
    // 收到 idle 就投递队首，撞上新轮的 already running，排队项丢失。
    abortCycle(running, command.sessionId, { preempt: true });
    // 旧轮可能正卡在意图确认上；不结掉的话下面的 await lifecycle 永远不返回
    settleIntentAsks(command.sessionId);
    await running.get(command.sessionId)?.lifecycle;
    try {
      await startTurn(command, async (opened) => {
        try {
          await echoAndPrompt(opened, ledgerNote(command.sessionId), command);
        } finally {
          await reportFileTurn(command.sessionId, opened.tracker, opened.webWatch);
        }
      });
    } catch (cause) {
      // 抢跑的旧轮没发 idle，新轮又没开起来——renderer 会卡在 turn。这里兑底。
      send({ type: "phase", sessionId: command.sessionId, phase: "idle" });
      throw cause;
    }
    return;
  }

  if (command.type === "compact") {
    // 手动压缩。pi 的旧 compact() 内部先 abort 当前轮——无状态化沿用这个语义：
    // 在跑就先停（等收尾），再以压缩为一轮生命周期开机。忙碌态、界碑、失败提示
    // 全走 compaction_start / compaction_end 事件那条已接好的链。
    // 抢跑语义同 interrupt：旧轮收尾不发 idle（preempt），中间没有「空闲」可投递。
    abortCycle(running, command.sessionId, { preempt: true });
    // 理由同 interrupt：卡在意图确认的旧轮不结就等不到它收尾
    settleIntentAsks(command.sessionId);
    await running.get(command.sessionId)?.lifecycle;
    try {
      await startTurn(command, async (opened) => {
        try {
          await withManualCompactionTuning(opened.session, () => opened.session.compact(command.instructions));
        } finally {
          // 压缩轮不跑工具，finalize 恒为空——留着这行是为了「每轮都 finalize」的
          // 不变量不被将来加的压缩内工具破坏
          await reportFileTurn(command.sessionId, opened.tracker, opened.webWatch);
        }
      });
    } catch (cause) {
      // 抢跑的旧轮没发 idle，新轮又没开起来——renderer 会卡在 turn。这里兑底。
      send({ type: "phase", sessionId: command.sessionId, phase: "idle" });
      throw cause;
    }
    return;
  }

  if (command.type === "abort") {
    // 停止只停当前轮。没在跑就静默——「停止」按钮对空闲会话本就该是 no-op。
    // 排队消息滞留在 renderer 的本地队列，idle 事件（startTurn 的 finally）到了
    // 自然逐条投递；不替用户清队（排队是用户的意图，停止不该替他放弃）。
    abortCycle(running, command.sessionId);
    // 意图确认不听 abort；不在这里结掉的话，停止对「正卡在等用户点」的轮完全无效
    settleIntentAsks(command.sessionId);
    return;
  }

  if (command.type === "dispose") {
    // 删除会话。**没开过账的也走这里**（删除一条从未唤醒的会话是正常路径）——
    // 没有就没什么可释放的，静默返回。
    // pi 的 dispose 自己会 abort 全部在飞工作（当前轮 / 重试 / 压缩 / 本会话的
    // bash），正在跑的会话被删也成立，无需先 abort。killCycle 标记 disposed，
    // 收尾跳过二次 dispose（退订与出表仍做），并等它完全收尾。
    await killCycle(running, command.sessionId);
    ledger.delete(command.sessionId);
    // 意图确认的等待不听 abort，删会话时显式结掉
    settleIntentAsks(command.sessionId);
    return;
  }

  if (command.type === "setModel") {
    // 会话内换模型（C-4）。fire-and-forget：成功经 `model` 事件、失败经 `failed`
    // 事件回传，主进程与 renderer 都靠事件对齐，这一跳不等结果。
    // 轮在跑：落 pi 本子（model_change）；不在跑：只校验 + 落账——下一次 open
    // 的装配本来就用主进程的新 provider/modelId。
    const current = running.get(command.sessionId);
    if (current?.opened != null) {
      void setSessionModel(current.opened.session, command.sessionId, command.provider, command.modelId);
    } else {
      void setLedgerModel(command.sessionId, command.provider, command.modelId);
    }
    return;
  }
  if (command.type === "generateTitle") {
    // 发送方（主进程）已做过 titleSource 门禁，且在 submit 后立刻发——轮还在跑，
    // 用当轮 session 的模型与账本里的鉴权面。fire-and-forget，不拖慢这一跳。
    // 迟到到轮已收尾（极端窗口）就跳过：标题是易耗品，下一条消息自然重试。
    const current = running.get(command.sessionId);
    const note = ledger.get(command.sessionId);
    if (current?.opened != null && note !== undefined) {
      void generateSessionTitle(
        note,
        current.opened.session,
        command.sessionId,
        command.text,
        command.model,
      );
    }
    return;
  }
  if (command.type === "skillWriteResult") {
    requestBroker.resolve(
      command.requestId,
      command.ok
        ? { ok: true, ...(command.path === undefined ? {} : { path: command.path }) }
        : { ok: false, error: command.error ?? "Write failed" },
    );
    return;
  }
  if (command.type === "preferenceWriteResult") {
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "mcpWriteResult") {
    requestBroker.resolve(
      command.requestId,
      command.ok
        ? { ok: true, ...(command.status === undefined ? {} : { status: command.status }) }
        : { ok: false, error: command.error ?? "Write failed" },
    );
    return;
  }
  if (command.type === "readTaskResult") {
    requestBroker.resolve(
      command.requestId,
      command.ok
        ? { ok: true, card: command.card, text: command.text }
        : { ok: false, error: command.error ?? "Read failed" },
    );
    return;
  }
  if (command.type === "handoffResult") {
    // 交给互联电脑的回执：形状即契约（ok 双分支），原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "linkedResult") {
    // 在互联电脑上动手的回执：形状即契约（ok 双分支），原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "readOthersResult") {
    requestBroker.resolve(
      command.requestId,
      command.ok
        ? { ok: true, card: command.card, text: command.text }
        : { ok: false, error: command.error ?? "Read failed" },
    );
    return;
  }
  if (command.type === "modelCostsResult") {
    // 派发参考的回执：形状即契约（ok 双分支），原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "pluginInstallResult" || command.type === "pluginListResult" || command.type === "pluginPreviewResult" || command.type === "pluginBoardResult") {
    // 插件工具的回执：形状即契约（ok 双分支），原样结掉在途 promise（主进程任何路径都回执）
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "memoryRecallResult") {
    // 记忆召回的回执：形状即契约（ok 双分支），原样结掉在途 promise。
    // 轮前调用方对超时 / ok:false / 空 hits 统一按「不注入」处理
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "memoryToolResult") {
    // 记忆工具的回执：形状即契约（ok 双分支），原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "browserResult") {
    requestBroker.resolve(
      command.requestId,
      command.ok
        ? {
            ok: true,
            text: command.text,
            card: command.card,
            ...(command.image === undefined ? {} : { image: command.image }),
          }
        : { ok: false, error: command.error ?? "Browser request failed" },
    );
    return;
  }
  if (command.type === "slidesResult" || command.type === "docResult" || command.type === "docxEditResult") {
    // 演示文稿 / 文档导出 / docx 修订的回执：形状即契约（ok 双分支），原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "terminalResult") {
    // 终端工具的回执：形状即契约（ok 双分支），原样结掉在途 promise。
    // 主进程那边任何路径都回执（agent-requests.ts），这里不做二次加工
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "computerUseResult") {
    // computer use 工具的回执：同 terminalResult，形状即契约（ok 双分支，截图多一个 shot）
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "latexResult" || command.type === "officeResult" || command.type === "latexPackageResult") {
    // LaTeX / Office / 缺包反查的回执（terminalResult 同款）：形状即契约，原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "docxExportResult") {
    // Word 导出的回执（latexResult 同款）：形状即契约，原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "delegateResult") {
    // requestBroker 的同款胶水：回执翻给 pending 的 delegate 工具调用
    requestBroker.resolve(
      command.requestId,
      command.ok
        ? { ok: true, childId: command.childId, title: command.title, card: command.card }
        : { ok: false, error: command.error ?? "Delegate failed" },
    );
    return;
  }
  if (command.type === "subAgentResult") {
    // 子智能体工具的回执：形状即契约（ok 双分支），原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "automationResult") {
    // 自动化工具的回执：形状即契约（ok 双分支），原样结掉在途 promise
    requestBroker.resolve(command.requestId, command);
    return;
  }
  if (command.type === "channelSendResult") {
    requestBroker.resolve(
      command.requestId,
      command.ok
        ? { ok: true, messageId: command.messageId }
        : { ok: false, error: command.error ?? "Send failed" },
    );
    return;
  }
  if (command.type === "steer") {
    // 父→子注入（Q2'）：主进程只在目标在跑时发这条（空闲退化 submit），
    // 到这里不在跑、或刚占坑还没 open 出对象面（opened 尚空），都是状态失步——
    // 回 failed 说明，不静默丢（用户看得到注入没送进去，重发即可）
    const session = running.get(command.sessionId)?.opened?.session;
    if (session === undefined) {
      send({
        type: "failed",
        sessionId: command.sessionId,
        message: "steer 到达时这一轮已结束（或刚开机还没接上），注入没送进去——请重发",
      });
      return;
    }
    // 2026-09-06「不碰 steering」收回的是队列所有权（排队状态在 renderer 的槽），
    // 不是否定 steer 本身：这里只把话交给 pi 的 steer/followUp 队列（delivery 缺席 =
    // steer：下一个工具调用边界生效，不断轮；followUp：等这轮本来要停时再处理，
    // 同一个 run 里接着跑），不开新轮、不碰排队。expandPromptTemplates 关掉：同 submit 的理由。
    await session.prompt(command.text, {
      streamingBehavior: command.delivery ?? "steer",
      expandPromptTemplates: false,
    });
    return;
  }
  if (command.type === "mcpReload") {
    // 全拆，下一轮开机按新配置重建（配置每轮都从主进程现送，不必在这里再送一份）。
    // 已在跑的轮不受影响：它们的 customTools 在开机时已定格。
    await mcpHub.reset();
    send({ type: "mcp", servers: mcpHub.describe() });
    return;
  }
  if (command.type === "classifyGreetings") {
    // 不 await：判定是几秒量级的独立调用，不挡住后面进来的命令（与标题同理）
    void classifyGreetings(command);
    return;
  }
  if (command.type === "summarizeFocus") {
    // 同上：独立小调用（可能到分钟量级），不挡后续命令
    void summarizeFocus(command);
    return;
  }
  if (command.type === "probeProvider") {
    // 同上：独立小调用，不挡后续命令
    void probeProvider(command);
    return;
  }
  // 穷尽性检查：AgentCommand 加了新分支而这里没接，编译期就报——
  // 曾经这里是无 if 的兜底（新命令会静默销毁会话），那是事故的形状
  command satisfies never;
}

/**
 * 从 user 消息的 content 块提取纯文本，供回声对账用。只认 text 块——
 * 与 adapter.userPrompt 造 item 的文本同一来源（submit 只发纯文本）。
 */
function userText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("\n");
}

/**
 * pi 的两种「压不了」是预期拒绝而不是故障（见 compaction.js prepareCompaction 的守卫），
 * 直接透传英文会让人以为系统坏了；其余报错照原样走。
 */
function compactionErrorText(raw: string): string {
  if (raw === "Already compacted") {
    return "Already compacted — nothing new since the last one. Continue the conversation, then compact again.";
  }
  if (raw === "Nothing to compact (session too small)") {
    return "This conversation is too short — not enough context worth compacting.";
  }
  return raw;
}

/** 单次联网刷新的总时限：pi.dev 慢或连不上时，后台这一趟最多挂这么久 */
const CATALOG_REFRESH_TIMEOUT_MS = 60_000;

/**
 * 目录联网刷新：向 pi.dev 拉覆盖层、向基元律动拉它自家的目录，拉完重报一次目录（主进程缓存的是
 * 最后一份，设置页开着就跟着换）。**只刷主进程经 refreshCatalogs 命令说过的目录**（已添加的
 * 服务商 / 设置页点开的卡片）——启动时不主动联网，等主进程拉起本进程后送来的那份 added（审核 F-1）。
 * 失败只记日志：这家继续用旧缓存或内建快照。
 */
const catalogRefresher = new CatalogRefresher({
  refreshPi: (ids) => refreshCatalogs({ ids, signal: AbortSignal.timeout(CATALOG_REFRESH_TIMEOUT_MS) }),
  refreshTokenrhythm: () => {
    const cachePath = tokenrhythmCachePath();
    return fetchTokenrhythmCatalog(
      cachePath === undefined ? {} : { cachePath, minIntervalMs: CATALOG_REFRESH_EVERY_MS },
    );
  },
  relist: listBuiltins,
  warn: (message) => console.warn(message),
});
// 应用常开不关：之后每 4 小时按最近的 added 再来一趟（每家是否真下载由各自的节流决定）。unref：不为它续命
setInterval(() => {
  void catalogRefresher.tick().catch((error: unknown) => console.warn("[catalog] 目录刷新失败：", error));
}, CATALOG_REFRESH_EVERY_MS).unref();

parentPort.on("message", (event) => {
  const command = event.data as AgentCommand;
  void handle(command).catch((error: unknown) => {
    send({
      type: "failed",
      sessionId: "sessionId" in command ? command.sessionId : null,
      message: error instanceof Error ? error.message : String(error),
    });
  });
});
parentPort.start?.();
send({ type: "ready" });
// 目录不依赖任何 session，启动即报——设置面不必为了填个下拉框等一次往返
void listBuiltins().catch(() => undefined);
