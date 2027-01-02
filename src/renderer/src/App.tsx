import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "./useTheme";
import { LocaleContext, messagesOf } from "./locale.ts";
import { ExperimentalFeaturesContext } from "./experimental.ts";
import { FeaturesContext } from "./feature-switches.ts";
import { api } from "./api";
import type { ProviderDto } from "@shared/provider";
import { DEFAULT_SETTINGS, effectiveAppMode, effectiveLanguage, featureOn, featuresOff, type AppSettings, type FeatureId, type DocPaper, type ModelPair, type SettingsPatch } from "@shared/settings";
import { chatSessions, childSessions, rootSessions } from "@shared/session";
import type { ChimeReason } from "@shared/notify";
import { useChatSession, useSessionView } from "./features/chat/useChatSession";
import { effectiveIntentSettings, galaxyAzimuthOf, galaxyTiltOf, galaxyTurntableOf, galaxyZoomOf, galaxyDustDensityOf, GALAXY_DUST_KEEP, galaxyBatterySaverOf, sidebarInterconnectOf } from "@shared/settings";
import { createPowerNotice, dustKeepUnderPower, powerSaveOf, type PowerNotice } from "./features/chat/power-save.ts";
import { setGazeSuspended } from "./features/galaxy-designer/gaze-runtime.ts";
import { IntentPanel } from "./features/intent/IntentPanel.tsx";
import { ChatStatus } from "./features/context/ChatStatus";
import { useChatStatusFlag } from "./features/context/chat-status-flag.ts";
import { GalaxyDesigner } from "./features/galaxy-designer/GalaxyDesigner.tsx";
import { reloadAfterSubAgentChange, usePlanetFiles } from "./features/galaxy-designer/useGalaxyDesign.ts";
import { designerClick, designerFollow, keepDesignerAcrossSessions } from "./features/galaxy-designer/design.ts";
import { ContextPanel, type TaskPanelTab } from "./features/context/ContextPanel.tsx";
import { EMPTY_ENTRY } from "./features/chat/session-states.ts";
import { ChatView } from "./features/chat/ChatView";
import { ChatHandoffSheet } from "./features/chat/ChatHandoffSheet";
import { Icon } from "./shell/Icon";
import { chatHandoffBlock, handoffAnchorOf, handoffMarksOf, handoffPrompt } from "./features/chat/chat-handoff.ts";
import { useChannelSummaries } from "./features/chat/useChannelSummaries";
import { subSessionStatusOf } from "./features/chat/sub-sessions-rows";
import { SubSessionsPanel } from "./features/chat/SubSessionsPanel";
import {
  SUB_SESSIONS_LIST,
  escapeFrom,
  openSubSession,
  panelAfterSubSessionsGone,
  syncToMainSession,
  type SubSessionsView,
} from "./features/chat/sub-sessions-state";
import { SettingsView } from "./features/settings/SettingsView";
import { BoardWeekView } from "./features/board/BoardWeekView";
import type { SettingsTab } from "./features/settings/settings-tabs.ts";
import { OnboardingView } from "./features/onboarding/OnboardingView";
import { shouldAutoOpenOnboarding } from "./features/onboarding/onboarding-nav.ts";
import { Sidebar, type Overlay } from "./shell/Sidebar";
import { COLLAPSE_BREAKPOINT } from "./shell/window-tools.ts";
import { Toolbar, ToolbarPanelSlotContext } from "./shell/Toolbar";
import { SessionCapsule } from "./shell/SessionCapsule";
import { remoteSessionKindOf, remoteStaysOnMode } from "./shell/session-kind.ts";
import { RemoteChat, RemoteLocalPanelNote } from "./features/remote/RemoteChat.tsx";
import { RemoteFilesPanel, type RemoteOpenRequest } from "./features/remote/RemoteFilesPanel.tsx";
import { cloudWorkspaceOf } from "./features/remote/attached-dirs.ts";
import { onInvitationHandoff } from "./features/remote/invite-handoff.ts";
import { onComputerAgents } from "./features/remote/agents-open.ts";
import { runningTurnsOf, runningTurnsStore } from "./features/remote/running-turns.ts";
import { RemoteFileOpenContext, type RemoteFileOpener } from "./features/remote/remote-file-open.ts";
import { rootOfPath } from "./features/remote/remote-tree-view.ts";
import { NO_PANEL_CLAIM, claimOf, nextPanelClaim, releasePanelClaim, showsBackToLocal, startPanelClaim, type ClaimablePanel, type ClaimStart } from "./features/remote/panel-claim.ts";
import { remoteCapsuleOf, remoteChatTarget, remoteOpenPlace, remoteReadingKey, type RemoteChatTarget } from "./features/remote/remote-chat.ts";
import { linkedRefOfTarget, linkedSessionStore, linkedSessionsOf, linkedTargetOf, withCloudRef } from "./features/remote/linked-sessions.ts";
import { useMarkRemoteSeen } from "./features/remote/useRemoteSeen.ts";
import { RemoteRefsContext } from "./features/remote/mirror-refs.ts";
import { followRenamedTarget, migrateRenamedStores } from "./features/remote/follow-rename.ts";
import { currentHostName } from "@shared/remote-sessions";
import { linkedDrag, taskDrag } from "./shell/ref-drop.ts";
import { handoffStore, reportEnginePicks, useHandoffs, useStartedHere } from "./features/chat/handoff-store.ts";
import { withoutHandoffRows } from "./features/remote/handoff-rows.ts";
import { linkedSubsOf } from "./features/remote/linked-sub-rows.ts";
import type { HandoffView } from "@shared/handoff";
import { TeammatesPanel, type TeammatesMemory, type TeammatesTarget } from "./features/remote/TeammatesPanel.tsx";
import { matesNotesAboutEntry, matesOpenTarget, type MatesEntry } from "./features/remote/teammates.ts";
import { openNotesAbout } from "./features/remote/remote-notes.ts";
import { appendDraft, mainQuoteRefusal } from "./features/remote/comments.ts";
import { MainQuoteDestinationContext } from "./features/chat/transcript-extras.tsx";
import type { QuoteDestination } from "./features/chat/quote-basket.ts";
import type { CommentsBinding } from "./features/remote/comment-sources.ts";
import { LocalComments } from "./features/remote/LocalComments.tsx";
import { askAvailability, askCardOf, askLineQueries, seedAskDraft, withAskLines } from "./features/remote/ask-orbita.ts";
import { AskOrbitaActionsContext, AskOrbitaContext, createAskReporter } from "./features/remote/ask-orbita-report.ts";
import type { LineLast } from "@shared/remote-line";
import { CommentStatusCard } from "./features/remote/CommentStatusCard.tsx";
import type { TextQuote } from "@shared/quote";
import type { RemoteSnapshot } from "@shared/remote-sessions";
import { WorkspaceCapsule } from "./shell/WorkspaceCapsule";
import { OrchestraPanel } from "./features/chat/OrchestraPanel.tsx";
import { headerStatusOf } from "./features/chat/agent-status.ts";
import { latestWorkspaceId, scopeRecent, scopeSummary, stateIndexOf } from "./features/chat/galaxy-data.ts";
import { GalaxyActionsContext, type DesignerFocus, type GalaxyActions } from "./features/chat/galaxy-actions.ts";
import { GalaxyTiltContext, GalaxyTiltSetterContext, GalaxyViewContext } from "./features/chat/galaxy-tilt.ts";
import { useFocusShell } from "./features/focus/use-focus-shell.tsx";
import { docPanelLayout } from "./features/doc-panel/doc-panel-width.ts";
import { DocPaperContext, effectivePaper } from "./features/doc-panel/doc-paper.ts";
import { RightRail, type RailEntry, type RightPanelKind } from "./shell/RightRail";
import { chatPanelFor } from "./shell/rail-groups.ts";
import {
  composeEntry,
  forgetMissing,
  hasEntry,
  hasSubLayer,
  mergeLoaded,
  panelFromHome,
  pathOf,
  panelForMode,
  parseMemoryFile,
  recallEntry,
  rememberEntry,
  resolveSubSessionsSub,
  subOf,
  taskTabOf,
  toMemoryFile,
  type PanelEntry,
  type PanelMemory,
  type PanelPath,
  withPanelRoot,
} from "./shell/right-panel-memory.ts";
import { dropDraft, putDraft, shouldOpenDraft, draftOf, type PluginDraftTarget, type PluginDrafts } from "./features/plugins/plugin-draft.ts";
import type { PluginOpenRequest } from "./features/plugins/PluginsView.tsx";
import { RightPanelSlot } from "./shell/RightPanel";
import { archivedEntryLit, toggleArchivedEntry, type RailSubviewState } from "./shell/rail-subview.ts";
import { FEATURE_ICON } from "./shell/feature-icons.ts";
import { type TokenPickerControl, type TokenPickResult } from "./shell/panel-token.ts";
import { PastedTextCollapseContext } from "./shell/attachment-chips";
import { ChatImageSizeContext } from "./features/chat/chat-file-scope.ts";
import { ProcessViewContext } from "./features/chat/process-view-context";
import { isDrawerToggleShortcut } from "./shell/drawer-shortcut.ts";
import { isUnclaimedEscape } from "./shell/escape-key.ts";
import { AutomationPanel } from "./features/automation/AutomationPanel";
import {
  AutomationContext,
  AutomationRunSessionsContext,
  type AutomationUi,
} from "./features/automation/automation-context.ts";
import { runningCount } from "./features/automation/automation-view.ts";
import { useAutomations } from "./features/automation/useAutomations.ts";
import type { CiteFocusRequest } from "./features/files/cite-focus.ts";
import { CitationOpenContext } from "./features/chat/citation-context.ts";
import type { PdfCitation } from "@shared/pdf-quote";
import { FilesPanel } from "./features/files/FilesPanel";
import {
  autoSplitPanelWidth,
  effectivePaperLayout,
  nextPaperLayout,
  PAPER_CHAT_WIDTH,
  PAPER_LAYOUT_DEFAULT,
  recallPaperLayout,
  rememberPaperLayout,
  shouldSplitPaper,
  type PaperLayout,
} from "./features/files/paper-layout.ts";
import { SplitHandle } from "./shell/SplitHandle.tsx";
import {
  clampPaperChatWidth,
  PAPER_SOURCE_MIN_WIDTH,
  PAPER_SPLIT_MIN_TOTAL,
} from "./shell/split-limits.ts";
import { PAPER_CHAT_WIDTH_RANGE } from "@shared/settings";

import { TerminalPanel } from "./features/terminal/TerminalPanel";
import { RunInTerminalContext, type TerminalInput } from "./features/terminal/terminal-input.ts";
import { RemoteConfigUnreadableContext } from "./features/remote/config-unreadable.ts";
import { ReviewPanel } from "./features/review/ReviewPanel";
import { RemoteReviewPanel } from "./features/review/RemoteReviewPanel";
import { reviewPanelTargetOf } from "./features/review/remote-review-panel.ts";
import { DocsPanel } from "./features/doc-panel/DocsPanel";
import { useAutoOpenPanel } from "./features/chat/auto-open-panel.ts";
import { liveFileOpen, onOpenPanelRequest, onOpenPluginBoardRequest, onOpenProgressRequest, requestOpenPanel } from "./shell/open-panel.ts";
import type { ExcerptJump } from "./features/review/ExcerptsTab";
import type { ExcerptJumpRequest } from "./features/chat/ChatView";
import { ORCHESTRA_ENTRY_DEFAULT, ORCHESTRA_VIEW_DEFAULT, BOARD_DAYS_DEFAULT, RIGHT_PANEL_WIDTH_DEFAULT, SIDEBAR_WIDTH_DEFAULT, type AppMode, type OrchestraEntry } from "@shared/settings";
import { mainSessionOf } from "./features/chat/orchestra-data.ts";
import { Drawer, type DockedTab, type RemoteReading } from "./shell/Drawer";
import { NEW_TASK_TAB, dockTab } from "./shell/drawer-state";
import { isWindowInactive } from "./shell/window-activity.ts";
import {
  noticeTierOf,
  orderNoticeEntries,
  planNotice,
  runStateOf,
  sessionRunState,
  settledSessions,
  treeNotices,
  type NoticeTier,
} from "./features/notify/completion-notice.ts";
import { playCompletionChime } from "./features/notify/chime.ts";
import { flushAllDocxForLeave } from "./features/docx/docx-flush.ts";
import { MemoryLibraryView } from "./features/memory/MemoryLibraryView";
import { PluginsView } from "./features/plugins/PluginsView.tsx";
import type { MemoryEntryView } from "@shared/memory";
import type { PanelUsageKey } from "@shared/panel-usage";

/** settings.features 缺席时的同一个空表：Context 值不因重渲染换引用 */
const NO_FEATURES_SET: Readonly<Partial<Record<FeatureId, boolean>>> = {};
/** 设置读回之前：互联当关着，不去问关联、团队，读回开着再问 */
const FEATURES_UNKNOWN: Readonly<Partial<Record<FeatureId, boolean>>> = { interconnect: false };

/**
 * App shell —— 设计系统的构图，不只是它的 token。
 *
 * **三层，不是四层**：用户自己的桌面 → **边界卡**（`.layer`，layer 1，就是窗口本身，
 * 侧栏也在里面）→ **内容面**（`.pane`，layer 2，四边等距浮在边界卡里，
 * 它的左边缘决定侧栏宽度）→ **输入卡**（layer 3）。
 * 两层玻璃画同一个 `--glass-bg`，深度是合成出来的；两层都 `border: 0`
 * （暗档例外：地面实色分层——外壳浅、会话井深，见 styles.css 的覆写与
 * colors.css 头注释；玻璃只留给浮层）。
 *
 * 侧栏 288px 没有自己的面，直接坐在边界卡上（设计系统 *Layout*：both sidebars are
 * unbounded）。右抽屉（right-drawer-X）**是 pane 的子元素**——与会话列同一张卡，
 * 中间只有一根竖线（2026-09-12 裁决：不要间隔，一条竖线）。转帧式窗口的窗口键
 * 在自绘标题栏（Titlebar）上；抽屉开关住在右图标条顶部，底部是应用入口
 * （Archived / Settings，wafo 2026-09-22 裁决，覆盖同日之前的
 * 「底部只放会话动作」——复制按钮已并入会话行的「导出」）。
 */
export function App() {
  usePlatform();
  const [providers, setProviders] = useState<ProviderDto[]>([]);
  /** provider 列表加载失败的原因；null = 正常。**失败要亮在聊天面上**，
   * 不然一次 IPC 失败会显示成「还没有 provider」，用户被引去白配一遍。 */
  const [providersError, setProvidersError] = useState<string | null>(null);
  /** 中卡盖着哪个面（聊天 / 设置）——与右侧面板是**两个独立状态**，不是一个枚举 */
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [chatStatusOn] = useChatStatusFlag();
  /** 右侧分屏面板开哪个；两个面板互斥，同一时刻至多一个 */
  const [rightPanel, setRightPanelRaw] = useState<RightPanelKind | null>(null);
  /** 右栏前面那条读着的会话（Drawer 的 onReadingShown 报上来）：审查改动、文件借给它的那一条见 panelClaim */
  const [drawerReading, setDrawerReading] = useState<RemoteChatTarget | null>(null);
  const drawerReadingNow = useRef(drawerReading);
  drawerReadingNow.current = drawerReading;
  // 好些入口把 setRightPanel 记在空依赖的 useCallback 里，要读当下的面板
  const rightPanelNow = useRef(rightPanel);
  rightPanelNow.current = rightPanel;
  /** 人按下审查改动 / 文件那一刻的局面（每次渲染末尾更新）：借期只从这里开始，见 startPanelClaim */
  const claimStartNow = useRef<Omit<ClaimStart, "front">>({ shown: null, main: "", mainLinked: false });
  const [panelClaim, setPanelClaim] = useState(NO_PANEL_CLAIM);
  const startClaim = useCallback((panel: ClaimablePanel, front: RemoteChatTarget | null): void => {
    const at = { ...claimStartNow.current, front };
    setPanelClaim((state) => startPanelClaim(state, panel, at));
  }, []);
  /**
   * 右栏切换（含收起）的唯一入口。**离开「文件」面板 = FilesPanel 卸载 = 打开着的
   * docx 编辑器卸载**：先把待存改动落盘；失败就**不切**（评审 2a：「打字后点审查改动」
   * 曾经把字和视图一起丢掉，零提示）。提示由 docx 视图自己挂出来。
   * 没有待存改动时 `flushAllDocxForLeave` 同步放行，普通切面板不会变慢。
   */
  const setRightPanel = useCallback(
    (next: RightPanelKind | null | ((current: RightPanelKind | null) => RightPanelKind | null)): void => {
      const current = rightPanelNow.current;
      const target = typeof next === "function" ? next(current) : next;
      if (target === "files" || target === current) {
        setRightPanelRaw(target);
        return;
      }
      void flushAllDocxForLeave().then((outcome) => {
        if (outcome.ok) setRightPanelRaw(target);
      });
    },
    [],
  );

  /** 星系设计面板（原型）在设计哪个工作区：DIY 键定它，主槽换工作区时跟过去（design.ts 的 designerFollow） */
  const [galaxyTarget, setGalaxyTarget] = useState<string | null>(null);
  // 设计面板要停在哪颗天体（星系上点了主星 / 行星）：nonce 每点一次 +1
  const [designerFocus, setDesignerFocus] = useState<DesignerFocus | null>(null);
  /**
   * Archived 子视图的开关（入口在右栏底部，2026-09-22 裁决）。
   * 状态跟着入口住在 App，Sidebar 受控渲染子视图本体。
   */
  const [showArchived, setShowArchived] = useState(false);
  /** 窄窗（<960px）：并排分屏守不住 chat ≥480px 的底线，面板转右侧锚定覆盖层 */
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 959px)").matches);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 959px)");
    const sync = () => setNarrow(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  // 初始 state 的主题跟 main.tsx 首帧写的 data-theme 对齐（api.initialTheme），
  // 否则这里先落 DEFAULT_SETTINGS 的 "system"，useTheme 首次 apply 会把主题切到
  // 系统色，api.settings.get() 读回真设置后再切回来——当着用户的面闪两次。
  const [settings, setSettings] = useState<AppSettings>({
    ...DEFAULT_SETTINGS,
    theme: api.initialTheme ?? DEFAULT_SETTINGS.theme,
    // 语言同理（main.tsx 首帧的 <html lang> 也是按它写的）：不对齐的话选了中文的人先看一帧英文
    ...(api.initialLanguage === null ? {} : { language: api.initialLanguage }),
  });
  // 界面语言跟设置走（shared 的 effectiveLanguage）
  const resolvedTheme = useTheme(settings.theme, settings.language);
  const locale = effectiveLanguage(settings.language);
  const t = messagesOf(locale);
  /** 侧栏停在哪一形态（settings.appMode；缺席 = 单智能体）：运行时仍是同一套内核，这里只决定侧栏与新任务页长什么样 */
  const appMode = effectiveAppMode(settings);
  const switchedOff = useMemo(() => featuresOff({ features: settings.features }), [settings.features]);
  const paperOn = featureOn(settings, "paper");
  const orchestrate = appMode === "orchestrate";
  const chatMode = appMode === "chat";
  /**
   * 进入编排（切过去，或启动时设置里就是编排）后先落在一座具体的星系上：编排没有「不属于任何工作区」的首页。
   * 只在列表读完后落一次；眼下已经在看某条会话 / 盖着设置页 / 首页已选了工作区就不动，不把人从手上的事里带走。
   * 退出编排再进来重新落一次。
   */
  const landedRef = useRef(false);
  const refresh = useCallback(async () => {
    try {
      setProviders(await api.provider.list());
      setProvidersError(null);
    } catch (cause) {
      setProviders([]);
      setProvidersError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  /** 设置真的从主进程读回来了没有（读回之前手里是默认值，「看没看过引导」不能按它判） */
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  /** 功能开关的值已经知道了（读回了设置、读失败按默认、或主进程推来了新设置） */
  const [featuresKnown, setFeaturesKnown] = useState(false);
  useEffect(() => {
    void refresh();
    // 读不到设置就用默认——主题是可以随时再选的，不值得为此让外壳起不来
    void api.settings
      .get()
      .then((loaded) => {
        setSettings(loaded);
        setSettingsLoaded(true);
      })
      .catch(() => setSettings(DEFAULT_SETTINGS))
      .finally(() => setFeaturesKnown(true));
  }, [refresh]);

  useEffect(
    () =>
      api.agent.onEvent((event) => {
        if (event.type !== "settingsChanged") return;
        setSettings(event.settings);
        setFeaturesKnown(true);
      }),
    [],
  );

  /** 先落盘再回填：写失败时 UI 不该显示一个其实没存下来的选择 */
  const changeSettings = useCallback((patch: SettingsPatch) => {
    void api.settings.set(patch).then(setSettings);
  }, []);
  /** 星系空白处拖动 / 方向键改的俯角：写同一个设置字段（设置 › 外观 › 星系倾角），重启后还在 */
  const setGalaxyTilt = useCallback(
    (view: { tilt?: number; azimuth?: number; zoom?: number }) =>
      changeSettings({
        ...(view.tilt === undefined ? {} : { galaxyTilt: view.tilt }),
        ...(view.azimuth === undefined ? {} : { galaxyAzimuth: view.azimuth }),
        ...(view.zoom === undefined ? {} : { galaxyZoom: view.zoom }),
      }),
    [changeSettings],
  );
  const galaxyAzimuth = galaxyAzimuthOf(settings);
  const galaxyTurntable = galaxyTurntableOf(settings);
  const galaxyZoom = galaxyZoomOf(settings);
  // 离电省电档（power-save.ts）：主进程的电源状态（power:state / power:changed）× 设置 › 外观「离电时省电」
  const [onBattery, setOnBattery] = useState(false);
  useEffect(() => {
    let live = true;
    void api.power.state().then((state) => {
      if (live) setOnBattery(state.onBattery);
    });
    const off = api.power.onChange((state) => setOnBattery(state.onBattery));
    return () => {
      live = false;
      off();
    };
  }, []);
  const powerSave = powerSaveOf({ onBattery, enabled: galaxyBatterySaverOf(settings) });
  useEffect(() => setGazeSuspended(powerSave), [powerSave]);
  // 第一次进省电档时轻提示一次（记进设置，之后不再出），只在看得到星系（首页）时出；
  // 六秒后自己收起，离开首页 / 被设置页、看板盖住 / 省电档结束（插电 / 关开关）都当场收。
  // 开与收的规则在 power-save.ts 的 createPowerNotice，这里只接出口；它在 effect 里按状态变化被调，
  // 「开」与「记看过了」回包带来的重跑不会再碰计时（2026-12-17 测试版：提示一直挂在会话区收不起来）
  const [powerNotice, setPowerNotice] = useState(false);
  const batteryNoticeRef = useRef<PowerNotice | null>(null);
  if (batteryNoticeRef.current === null) {
    batteryNoticeRef.current = createPowerNotice({
      show: () => setPowerNotice(true),
      hide: () => setPowerNotice(false),
      markSeen: () => changeSettings({ galaxyBatteryNoticeSeen: true }),
      setTimer: (ms, fire) => window.setTimeout(fire, ms),
      clearTimer: (handle) => window.clearTimeout(handle as number),
    });
  }
  const batteryNotice = batteryNoticeRef.current;
  const galaxyBatteryNoticeSeen = settings.galaxyBatteryNoticeSeen === true;
  const galaxyDustKeep = dustKeepUnderPower(GALAXY_DUST_KEEP[galaxyDustDensityOf(settings)], powerSave);
  const galaxyView = useMemo(
    () => ({ azimuth: galaxyAzimuth, turntable: galaxyTurntable, zoom: galaxyZoom, dustKeep: galaxyDustKeep, powerSave }),
    [galaxyAzimuth, galaxyTurntable, galaxyZoom, galaxyDustKeep, powerSave],
  );

  /** 回答里本地图的默认尺寸（右键一张图选的那次记下来，之后新图按它画；见 ChatImageSizeContext） */
  const chatImageSize = useMemo(
    () => ({
      size: settings.chatImageSize ?? ("large" as const),
      setSize: (next: "large" | "small") => changeSettings({ chatImageSize: next }),
    }),
    [settings.chatImageSize, changeSettings],
  );

  /** 文档 / 演示文稿面板的纸面：只用设置里的纸样，与应用主题无关 */
  const docPaper = useMemo(() => {
    const paper = effectivePaper(settings.docPaper);
    return { paper, setPaper: (next: DocPaper) => changeSettings({ docPaper: next }) };
  }, [settings.docPaper, changeSettings]);

  /**
   * 星标是个**开关**：在库里就取消、不在就加到最后（新星的排在末尾，
   * 因为左栏的星标视图按加入顺序列）。
   *
   * 读的是 ref 而不是 `settings.starredModels`：连点两下时两下都发生在回包之前，
   * 用闭包里那份旧列表的话，两下都按「加」算——星标就永远点不灭。
   */
  const starredRef = useRef<ModelPair[]>([]);
  useEffect(() => {
    starredRef.current = settings.starredModels ?? [];
  }, [settings.starredModels]);
  const toggleStarModel = useCallback(
    (pair: ModelPair) => {
      const key = `${pair.providerId}:${pair.modelId}`;
      const list = starredRef.current;
      const next = list.some((p) => `${p.providerId}:${p.modelId}` === key)
        ? list.filter((p) => `${p.providerId}:${p.modelId}` !== key)
        : [...list, pair];
      starredRef.current = next;
      changeSettings({ starredModels: next });
    },
    [changeSettings],
  );

  /** 通话缺配置时「去语音设置」的去处：设置面的语音页 */
  const openVoiceTab = useCallback(() => {
    setSettingsTab("voice");
    setOverlay("settings");
  }, []);

  /** 输入框里那行「去设置里贴」：邀请交给 设置 › 互联 的粘贴邀请码卡 */
  useEffect(
    () =>
      onInvitationHandoff(() => {
        setSettingsTab("cloud");
        setOverlay("settings");
      }),
    [],
  );

  /** 选模型那张卡里「去登录」：设置 › 互联，那台电脑的卡开在「智能体」 */
  useEffect(
    () =>
      onComputerAgents(() => {
        setSettingsTab("cloud");
        setOverlay("settings");
      }),
    [],
  );

  /** 模型卡片底部「配置模型」的去处：设置面的服务商页（不是通用页） */
  const openProvidersTab = useCallback(() => {
    setSettingsTab("providers");
    setOverlay("settings");
  }, []);

  /** 离电省电提示里「在设置里改」的去处：设置面的通用页（外观那一组） */
  const openSettingsAppearance = useCallback(() => {
    setSettingsTab("general");
    setOverlay("settings");
  }, []);

  /** 右侧面板宽度（4-0 拖宽）：拖动中只改本地，松手才落 settings */
  const [panelWidth, setPanelWidth] = useState(RIGHT_PANEL_WIDTH_DEFAULT);
  /** 右栏实际渲染宽（RightPanelSlot 夹过 1/3–2/3 后报上来）：工具栏右栏胶囊只认它 */
  const [panelRenderedWidth, setPanelRenderedWidth] = useState(RIGHT_PANEL_WIDTH_DEFAULT);
  /** 右栏此刻是不是覆盖层（窄窗，或文档面板按聊天列底线判定放不下）：工具栏的右栏胶囊跟它 */
  const [panelOverlay, setPanelOverlay] = useState(false);
  /** 文档面板并排但被挤得比下限还窄 */
  const [panelTight, setPanelTight] = useState(false);
  useEffect(() => {
    if (settings.rightPanelWidth !== undefined) setPanelWidth(settings.rightPanelWidth);
  }, [settings.rightPanelWidth]);
  /** 文档 / 演示文稿面板的宽度：单独记（null = 没拖过，RightPanelSlot 按比例给默认） */
  const [docPanelWidth, setDocPanelWidth] = useState<number | null>(null);
  useEffect(() => {
    setDocPanelWidth(settings.docPanelWidth ?? null);
  }, [settings.docPanelWidth]);

  /** 左侧栏宽度：同一套口径——拖动中只改本地，松手才落 settings（避免写风暴） */
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_WIDTH_DEFAULT);
  useEffect(() => {
    if (settings.sidebarWidth !== undefined) setSidebarWidth(settings.sidebarWidth);
  }, [settings.sidebarWidth]);

  /**
   * 侧栏折叠态（2026-10-18 起由 App 持有）：收起后没有左侧图标条，「窗口工具」组
   * （侧栏开关 · 新任务）嵌在对话卡页头里（ChatView / SettingsView），与 Sidebar
   * 共用同一份状态。断点自动收起（960 以下）也在这里；手动开合不持久化——窗口
   * 宽度本身不持久化，持久化一个和宽度绑定的状态会打架。
   */
  const [sidebarCollapsed, setSidebarCollapsedRaw] = useState(false);
  /**
   * 文档 / 演示文稿面板放不下并排时先自动收起左侧栏（docSidebar）：
   * none = 这次打开面板还没动过；auto = 是我们收的（关面板时恢复）；user = 用户在此期间手动开合过（不再替他收、也不替他恢复）
   */
  const docSidebar = useRef<"none" | "auto" | "user">("none");
  const setSidebarCollapsed = useCallback((next: boolean | ((current: boolean) => boolean)): void => {
    if (docSidebar.current === "auto") docSidebar.current = "user";
    setSidebarCollapsedRaw(next);
  }, []);
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${COLLAPSE_BREAKPOINT - 1}px)`);
    const sync = () => setSidebarCollapsedRaw(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  /** 文件面板此刻显示的是一份文档（md / txt）：与「演示文稿」面板同一套宽面板规则（写东西的面板 320 太局促） */
  const [filesShowsDoc, setFilesShowsDoc] = useState(false);
  const docPanelOpen = rightPanel === "docs" || rightPanel === "slides" || (rightPanel === "files" && filesShowsDoc);
  useEffect(() => {
    if (!docPanelOpen) {
      // 关面板：是我们收的就还原；用户动过就不碰
      if (docSidebar.current === "auto") setSidebarCollapsedRaw(false);
      docSidebar.current = "none";
      return;
    }
    // 打开着、放不下并排（覆盖层态）、侧栏还展开着、这次还没动过：先收侧栏腾地方
    // （或者能并排但被挤得比下限还窄：收了侧栏面板就能宽松些）
    if ((panelOverlay || panelTight) && !sidebarCollapsed && docSidebar.current === "none") {
      docSidebar.current = "auto";
      setSidebarCollapsedRaw(true);
    }
  }, [docPanelOpen, panelOverlay, panelTight, sidebarCollapsed]);

  const { session, engine } = useChatSession(providers, t);
  /**
   * 主对话区开着的远程会话（共享工作区里互联电脑上的 Claude Code）；null = 主对话区是本地会话 / 首页。
   * 本地这边换了会话（侧栏点开、新任务、首页卡片…）就收起它——主对话区同一时刻只放一条。
   */
  const [remoteChat, setRemoteChat] = useState<RemoteChatTarget | null>(null);
  /** 改名后跟过来的那条 → 它开着时的键 */
  const remoteChatKeyAlias = useRef(new Map<string, string>());
  const remoteChatKey = (target: RemoteChatTarget): string => {
    const key = remoteChatKeyOf(target);
    return remoteChatKeyAlias.current.get(key) ?? key;
  };
  /**
   * 右栏同伴面板看的是哪个共享工作区（面板关了也留着，下回从侧栏打开别的工作区才换）。
   * tab = null：回到这个工作区上次停的页签
   */
  const [teammatesTarget, setTeammatesTarget] = useState<TeammatesTarget | null>(null);
  /**
   * 每个共享工作区的同伴面板上次停在哪个页签、滚到哪、展开过什么（键 host/工作区 id）：从面板里打开别人的会话（右栏换成那条）
   * 再点侧栏「队友」回来，还是离开时的样子。只活在这次运行里
   */
  const teammatesMemory = useRef(new Map<string, TeammatesMemory>());
  const openTeammates = (entry: MatesEntry): void => {
    const remembered = teammatesMemory.current.get(`${entry.host}/${entry.workspaceId}`)?.tab;
    setTeammatesTarget((current) => matesOpenTarget(entry, remembered, current?.nonce ?? 0));
    setRightPanel("teammates");
  };
  /**
   * 共享工作区（服务器上的 Claude Code 会话）的摘要快照；null = 没开数据源（侧栏不出现它）；loading = 还没回。
   * 订阅推送：主进程有订阅者、配了互联电脑时每 5 秒同步、变了推过来；fixture 模式（ORBITA_REMOTE_FIXTURE）订阅即推一份。
   * 放在 App：侧栏与留言视图、远程会话里的留言标记读同一份（原先在侧栏里）
   */
  const [syncedSnapshot, setRemoteSnapshot] = useState<RemoteSnapshot | null | "loading">("loading");
  // 互联关着：各处入口照「没配互联」那样不出现，开着的远程会话收起；主进程那份快照留着，开回来就有
  const interconnectOn = featuresKnown && featureOn(settings, "interconnect");
  const remoteSnapshot = interconnectOn ? syncedSnapshot : null;
  useEffect(() => {
    if (interconnectOn) return;
    setRemoteChat(null);
    setDrawerReading(null);
  }, [interconnectOn]);
  /** 读了超过 400ms 还没回才画「读取中」：没配互联电脑的人那边订阅即推 null，侧栏不能闪一下「共享工作区」 */
  const [remoteSlow, setRemoteSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setRemoteSlow(true), 400);
    const unsubscribe = api.remote.subscribe((snapshot) => {
      clearTimeout(timer);
      setRemoteSnapshot(snapshot);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, []);
  // 输入框画会话胶囊、发送时展开、气泡里的胶囊都读这一份（linked-sessions.ts）
  useEffect(() => linkedSessionStore.set(linkedSessionsOf(remoteSnapshot)), [remoteSnapshot]);
  useEffect(() => runningTurnsStore.set(runningTurnsOf(remoteSnapshot)), [remoteSnapshot]);
  // 我的远程会话「跑完没看」：主区开着、没被设置等盖住的那条记成看过（remote-seen.ts）
  useMarkRemoteSeen(remoteSnapshot, overlay === null ? (remoteChat?.sessionId ?? null) : null);
  // 侧栏与同伴面板不把交接开的会话列成行（handoff-rows.ts）；按 id 打开、读、引用的仍是整份快照
  const localSessionsKey = useMemo(() => session.sessions.map((meta) => meta.id).join(","), [session.sessions]);
  const handoffsStartedHere = useStartedHere(localSessionsKey);
  const listedSnapshot = useMemo(() => withoutHandoffRows(remoteSnapshot, handoffsStartedHere), [remoteSnapshot, handoffsStartedHere]);
  /**
   * 主对话区开着的远程会话与留言的接头：它在哪个共享工作区（按 host + dir 在当下的快照里找——侧栏点开、
   * read_others 的卡、留言里的链接都只保证带这两样）、关于它的未完成留言几条
   */
  const [remoteFileOpen, setRemoteFileOpen] = useState<RemoteOpenRequest | null>(null);
  const remoteOpenToken = useRef(0);
  const remoteFileOpenerOf = (target: RemoteChatTarget): RemoteFileOpener | null => {
    const workspace = cloudWorkspaceOf(remoteSnapshot, target);
    if (workspace === null || workspace.attached === undefined) return null;
    const roots = [workspace.dir, ...workspace.attached.filter((entry) => entry.problem === undefined).map((entry) => entry.dir)];
    return {
      canOpen: (path) => rootOfPath(path, roots) !== null,
      open: (path) => {
        remoteOpenToken.current += 1;
        setRemoteFileOpen({ path, token: remoteOpenToken.current });
        startClaim("files", target);
        setRightPanel("files");
      },
    };
  };
  const remoteChatNotes = (target: RemoteChatTarget) => {
    const workspace =
      remoteSnapshot === null || remoteSnapshot === "loading"
        ? null
        : (remoteSnapshot.workspaces.find((w) => w.host === target.host && w.dir === target.dir) ?? null);
    return {
      aboutCount: workspace === null || target.isNew ? 0 : openNotesAbout(workspace.notes, target.sessionId),
      onOpenAbout: () => {
        if (workspace !== null) openTeammates(matesNotesAboutEntry(workspace, target.sessionId));
      },
    };
  };
  /**
   * 交给互联电脑的事（main/handoff/）：主进程推来的整份放进 handoff-store；某台互联电脑连不上超过 24 小时，
   * 用户收到一次系统通知（不开轮，主进程只推一次）
   */
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(() => reportEnginePicks(), []);
  useEffect(
    () =>
      api.handoff.onEvent((event) => {
        if (event.type === "changed") {
          handoffStore.changed(event.parentId, event.handoffs);
          return;
        }
        const words = tRef.current.subSessions.handoff;
        void api.focus
          .notifyDone({
            title: words.noticeTitle(event.host),
            body: words.noticeBody(event.host, event.count, Math.max(24, Math.floor((Date.now() - event.since) / 3_600_000))),
          })
          .catch(() => undefined);
      }),
    [],
  );
  /** 点子会话面板里交接的那一行：在主对话区打开互联电脑上那条会话（快照里找得到就照侧栏点开的样子，找不到按交接的账拼） */
  const openHandoff = (view: HandoffView): void => {
    const host = currentHostName(renamedNow, view.host);
    const workspace =
      remoteSnapshot === null || remoteSnapshot === "loading"
        ? null
        : (remoteSnapshot.workspaces.find((w) => w.host === host && w.dir === view.dir) ?? null);
    const summary = workspace?.sessions.find((entry) => entry.id === view.sessionId) ?? null;
    openRemoteSession(
      workspace !== null && summary !== null
        ? remoteChatTarget(workspace, remoteSnapshot !== null && remoteSnapshot !== "loading" && remoteSnapshot.fixture === true, summary)
        : {
            host,
            dir: view.dir,
            sessionId: view.sessionId,
            isNew: false,
            title: view.title,
            workspaceName: view.workspaceName,
            me: workspace?.me ?? "",
            fixture: view.fixture === true,
          },
    );
  };
  // 提示只在看得到星系时出：首页在显示（与 ChatView 的 homeActive / galaxyHome 同一个条件——
  // 主槽的 ChatView 没传 homeBare，galaxyHome 即 homeActive）且没被设置页 / 看板盖住；
  // 主对话区开着远程会话时主槽放的是 RemoteChat，星系不在，本地会话却仍是「首页」，要单独排除
  const powerNoticeVisible =
    session.sessionId === null && session.opened === null && overlay === null && remoteChat === null;
  useEffect(() => {
    batteryNotice.update({
      loaded: settingsLoaded,
      saving: powerSave,
      seen: galaxyBatteryNoticeSeen,
      visible: powerNoticeVisible,
    });
  }, [batteryNotice, settingsLoaded, powerSave, galaxyBatteryNoticeSeen, powerNoticeVisible]);

  // ── 专注模式（原型：focus-proto）──────────────────────────────
  // 计时、左栏文件视图、星云的气泡 / 卡片与四个出口全在 useFocusShell 里；这里只
  // 递给它 App 才有的事实（设置页 / 子视图的退场、侧栏开合、右栏面板位、提示音）。
  const leaveFocusSurfaces = useCallback((): void => {
    setOverlay(null);
    setShowArchived(false);
  }, []);
  /**
   * 响了一声就记一笔（`<userData>/chime-log.jsonl`，理由见 shared/notify.ts）：标题取此刻
   * 列表里的真值。记账失败只落 console——提示音的账不能让任何流程失败。
   */
  const logChime = (reason: ChimeReason, ids: readonly string[]): void => {
    const subjects = ids.map((id) => ({
      id,
      title: session.sessions.find((meta) => meta.id === id)?.title ?? "",
    }));
    void api.notify.logChime({ reason, subjects }).catch((cause: unknown) => {
      console.warn("[chime] 记账失败", cause);
    });
  };
  const expandSidebar = useCallback((): void => setSidebarCollapsed(false), []);
  const openFilesPanel = useCallback((): void => setRightPanel("files"), []);
  const focus = useFocusShell({
    t,
    workspaces: session.workspaces,
    defaultWorkspaceId: session.workspaceId,
    sessions: session.sessions,
    completionSound: settings.completionSound ?? true,
    leaveSurfaces: leaveFocusSurfaces,
    expandSidebar,
    openFilesPanel,
    // 专注到点那一声也记账（useFocusShell 只在开着提示音时调它）
    playChime: () => {
      playCompletionChime();
      logChime("focus-done", []);
    },
  });
  /** `<FilesPanel>` 那两行的别名：保持 B1 之前的原文，#281 要在它旁边插 `focusDone` */
  const focusFilesView = focus.filesView;
  /**
   * 文件面板的「打开这个文件」请求：来自左栏专注视图的双击、内置命令、双链跳转（focus.fileOpen，token 自增）。
   * 面板一离开 files 就作废当时那一条（liveFileOpen 的注释讲为什么）：不然 agent 打开过一份文件之后，
   * 每次再点开文件面板都会把它重新打开。
   */
  const [dismissedFileOpen, setDismissedFileOpen] = useState<number | null>(null);
  const focusFileOpen = focus.fileOpen;
  useEffect(() => {
    if (rightPanel !== "files" && focusFileOpen !== null) setDismissedFileOpen(focusFileOpen.token);
  }, [rightPanel, focusFileOpen]);
  const fileOpenRequest = liveFileOpen(focusFileOpen, dismissedFileOpen);

  // ── 内置命令让右栏打开某个文件（聊天里的完成卡点击 / agent 新建·打开时自动开）──
  // 请求总线见 shell/open-panel.ts；slides 面板收到路径直接打开，文档走文件面板
  const [docOpenRequest, setDocOpenRequest] = useState<{ path: string; nonce: number } | null>(null);
  const openFileInFocus = focus.openFile;
  const docsSlidesOn = featureOn(settings, "docs-slides");
  useEffect(
    () =>
      onOpenPanelRequest((hint) => {
        if (hint.kind === "slides" && docsSlidesOn) {
          setRightPanel("slides");
          setDocOpenRequest({ path: hint.path, nonce: Date.now() });
        } else {
          openFileInFocus(hint.path);
        }
      }),
    [openFileInFocus, docsSlidesOn],
  );
  // 面板关了就忘掉请求：下回从右栏图标打开，走「上次打开的那份」而不是重放旧请求
  useEffect(() => {
    if (rightPanel !== "slides" && rightPanel !== null) setDocOpenRequest(null);
  }, [rightPanel]);
  useAutoOpenPanel(session.sessionId ?? session.opened?.id ?? null, session.transcript, session.phase !== "idle");

  /**
   * 收起态页头的「新任务」：退出设置页、回到展开侧栏（新任务要落在看得见的列表里），
   * 再发 nonce 信号让 Sidebar 把 TASKS 组展开（新会话不落进收着的组里）——与侧栏里
   * 大按钮的 startNewTask 同一条纪律，状态在两棵子树里，只能靠信号带过去。
   */
  const newTaskNonceRef = useRef(0);
  const [newTaskSignal, setNewTaskSignal] = useState(0);
  // 星系设计稿的真源是各工作区的 planet/（与插件 planet-forge 同一份）：工作区列表一变就读一遍
  usePlanetFiles(session.workspaces);
  useEffect(() => {
    if (!orchestrate) {
      landedRef.current = false;
      return;
    }
    if (landedRef.current || session.loads.workspaces.kind !== "ready" || session.loads.sessions.kind !== "ready") return;
    landedRef.current = true;
    if (overlay !== null || session.sessionId !== null || session.opened !== null || session.workspaceId !== null) return;
    const target = latestWorkspaceId(session.sessions, session.workspaces);
    const workspace = session.workspaces.find((item) => item.id === target);
    if (workspace !== undefined) session.newTaskIn(workspace);
  }, [orchestrate, overlay, session]);
  // 聊天探索只有文件、文档、演示三块面板，设置里的终端按钮开的终端只陪着设置；收起终端时还没送进去的命令一起作废
  useEffect(() => {
    const allowed = chatPanelFor(rightPanel, chatMode, overlay === "settings");
    if (allowed === rightPanel) return;
    if (rightPanel === "terminal") setPendingTerminalInput(null);
    setRightPanel(allowed);
  }, [chatMode, rightPanel, overlay]);
  // 切回单智能体时「编排」面板没有内容可画（它只属于编排形态）：收起右栏，不留一块空白框
  useEffect(() => {
    const allowed = panelForMode(rightPanel, orchestrate, switchedOff);
    if (allowed !== rightPanel) setRightPanel(allowed);
  }, [rightPanel, orchestrate, switchedOff]);
  const startNewTaskFromTools = (): void => {
    setOverlay(null);
    setSidebarCollapsed(false);
    // 主对话区开着远程会话时也要回到新任务：本来就在首页（mainOpenId 为空）时 newTask 不改 mainOpenId，
    // 收起远程视图的那个 effect 不跑，按钮看着像没反应（2026-12-20 验收反馈）
    setRemoteChat(null);
    newTaskNonceRef.current += 1;
    setNewTaskSignal(newTaskNonceRef.current);
    // 编排：新任务落在眼下这座星系（看着哪个工作区的会话就是哪个）；没有就退回「不属于任何工作区」
    const here = orchestrate
      ? session.workspaces.find((item) => item.id === (session.sessions.find((meta) => meta.id === (session.sessionId ?? session.opened?.id ?? ""))?.workspaceId ?? session.workspaceId))
      : undefined;
    if (here !== undefined) session.newTaskIn(here);
    else session.newTask();
  };
  /**
   * 带着会话目标开新会话（右栏进度「目标」上的动作）：开工即回对话、侧栏展开、
   * 新会话落在来源会话的组里（cwd / 归属跟随来源会话，见 useChatSession.startGoalTask）。
   */
  const startGoalTask = (sourceSessionId: string, makeSeed: (sourceTitle: string | null) => string | null): void => {
    setOverlay(null);
    setSidebarCollapsed(false);
    const source = session.sessions.find((meta) => meta.id === sourceSessionId);
    if (source?.workspaceId == null) {
      newTaskNonceRef.current += 1;
      setNewTaskSignal(newTaskNonceRef.current);
    }
    session.startGoalTask(sourceSessionId, makeSeed);
  };
  /** 窗口宽（胶囊几何要用：会话胶囊居中于对话列、右栏胶囊钉分隔线） */
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const sync = (): void => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  // ── 论文工作台的两种布局（features/files/paper-layout.ts）──────────────
  /**
   * 布局偏好（每个会话各自记着，**只存内存**——与右栏宽度同一条纪律，本 PR 不新增
   * 落盘协议）。真正生效的档位由窗口宽与「文件面板是否打开」裁决：窄窗 / 工作台没开
   * 时退回对话为主，但不清掉偏好——窗口宽回来、工作台重新打开时 B 自己回来。
   */
  const [paperLayout, setPaperLayout] = useState<PaperLayout>(PAPER_LAYOUT_DEFAULT);
  const paperMemoryRef = useRef<Map<string, PaperLayout>>(new Map());
  const paperSessionKeyRef = useRef<string | null>(null);

  const workbenchOpen = rightPanel === "files";
  const paperColumn = effectivePaperLayout({ wanted: paperOn ? paperLayout : "chat", windowWidth, workbenchOpen });
  const paperMode = paperColumn === "paper";
  /**
   * 布局 B 的对话栏宽（settings.paperChatWidth，默认沿用 paper-layout.ts 的 340）。
   * **上限是动态的**（2026-11-25 用户裁决）：容器宽的一半，且要给稿件区留下
   * tex / pdf 的最小宽。存的是「上次拖到的 px」，读取 / 应用 / 拖动时都按当前
   * 容器再夹一次——换个窄窗口打开不会超出一半。拖动中只改本地，松手才落盘。
   */
  const [paperChatWidth, setPaperChatWidth] = useState(
    settings.paperChatWidth ?? PAPER_CHAT_WIDTH,
  );
  useEffect(() => {
    setPaperChatWidth(settings.paperChatWidth ?? PAPER_CHAT_WIDTH);
  }, [settings.paperChatWidth]);
  /**
   * 夹取**放在 CSS 里**（`min(clamp(280px, 存值, 50%), calc(100% - 稿件区最小宽))`），
   * 不用 ResizeObserver 量容器：窗口被遮挡 / 后台时渲染帧会停，观察器回调跟着停，
   * 量出来的宽会陈旧（真机复现：侧栏展开后对话栏仍按旧容器算，越过分界线）。
   * CSS 的百分比在每次布局时现算，永远不会旧。拖动 / 键盘这些需要像素换算的场合
   * 才在事件里现量。
   */
  const paneRef = useRef<HTMLElement | null>(null);
  const chatRef = useRef<HTMLDivElement | null>(null);
  /** 稿件区此刻是不是并排（tex | pdf）：并排时对话栏要给它留下两块的最小宽 */
  const [paperSplit, setPaperSplit] = useState(false);
  const paperChatReserved = paperSplit ? PAPER_SPLIT_MIN_TOTAL : PAPER_SOURCE_MIN_WIDTH;
  const paperChatCss = `min(clamp(${PAPER_CHAT_WIDTH_RANGE.min}px, ${Math.round(paperChatWidth)}px, 50%), calc(100% - ${paperChatReserved}px))`;
  /** 事件时现量：容器宽（`.pane`）与对话栏此刻渲染宽 */
  const measureChat = (): { pane: number; chat: number } => ({
    pane: paneRef.current?.getBoundingClientRect().width ?? 0,
    chat: chatRef.current?.getBoundingClientRect().width ?? 0,
  });
  const clampChat = (width: number, pane: number): number =>
    clampPaperChatWidth(width, pane, paperChatReserved);
  /** 对话栏拖动起点（px）：对话在右，指针左移 = 变宽 */
  const paperChatDragFrom = useRef<{ width: number; pane: number }>({ width: paperChatWidth, pane: 0 });
  const commitPaperChatWidth = (width: number, pane: number): void => {
    const next = clampChat(width, pane);
    setPaperChatWidth(next);
    changeSettings({ paperChatWidth: next });
  };
  /**
   * 文件面板里真有带 PDF 的 LaTeX 项目（由 FilesPanel 上报）。布局 A 的自动并排与
   * 「并排前把右栏拉宽」都要先知道这一点，而项目事实住在面板里。
   */
  const [paperReady, setPaperReady] = useState(false);
  useEffect(() => {
    if (rightPanel !== "files") setPaperReady(false);
  }, [rightPanel]);
  /** 布局 A 的大屏自动并排：窗口 ≥1800 且项目有 PDF（窗口窄回去就自动回到单栏） */
  const autoSplit =
    paperColumn === "chat" &&
    shouldSplitPaper({ layout: "chat", windowWidth, hasPdf: paperReady, workbenchOpen });
  const autoSplitWidth = autoSplitPanelWidth({
    layout: paperColumn,
    windowWidth,
    hasPdf: paperReady,
    workbenchOpen,
  });
  /** 自动加宽之前的宽度（effect 里读的那一拍值，不把 panelWidth 加进依赖） */
  const panelWidthRef = useRef(panelWidth);
  panelWidthRef.current = panelWidth;
  /**
   * 自动并排那一刻把右栏拉宽一次：默认 320 里并排两块，每块 160——那就是原型里被
   * 否掉的形态。只在**进入**并排时纠正一次（用户之后把面板拖窄照常生效——持续夹取会
   * 让「拖窄」这个动作失效）；离开并排（窗口缩回 1800 以下）时把它收回去。
   *
   * 为什么要收回：这个宽度是本地 state，不收回就会带进后续所有的「窄窗口」形态；
   * 窗口再缩到 1000 时面板宽远大于 pane，而右栏的夹取又是按「自己 + 对话区」量出来的
   * （对话区被挤成 0 之后就自洽地停在原宽），结果对话区被整块盖掉。收回让这一刀不制造
   * 那个形态；**用户自己拖动**造成的同样局面是另一回事（既有的夹取自洽问题，不在这里改）。
   */
  const panelBeforeAutoSplitRef = useRef<{ before: number; widened: number } | null>(null);
  useEffect(() => {
    if (autoSplitWidth > 0) {
      if (panelBeforeAutoSplitRef.current === null) {
        const before = panelWidthRef.current;
        panelBeforeAutoSplitRef.current = { before, widened: Math.max(before, autoSplitWidth) };
        setPanelWidth(panelBeforeAutoSplitRef.current.widened);
      }
      return;
    }
    const pending = panelBeforeAutoSplitRef.current;
    if (pending === null) return;
    panelBeforeAutoSplitRef.current = null;
    // 用户在并排期间自己拖过就保留他的；没动过才回到进并排前的宽度
    setPanelWidth((width) => (width === pending.widened ? pending.before : width));
    // 只跟「并排开关」走：panelWidth 在闭包里只用于「进并排前是多少」这一个快照
  }, [autoSplitWidth]);

  /**
   * 布局 B 自动收起左侧栏，退出时恢复**进 B 之前**的折叠态（不恢复宽度：宽度本来
   * 就没被改过，B 只改折叠）。窄于 960 时退出不展开——那是既有的自动收起断点。
   */
  const sidebarCollapsedRef = useRef(sidebarCollapsed);
  sidebarCollapsedRef.current = sidebarCollapsed;
  const sidebarBeforePaperRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (paperMode) {
      if (sidebarBeforePaperRef.current === null) {
        sidebarBeforePaperRef.current = sidebarCollapsedRef.current;
      }
      setSidebarCollapsed(true);
      return;
    }
    const before = sidebarBeforePaperRef.current;
    if (before === null) return;
    sidebarBeforePaperRef.current = null;
    setSidebarCollapsed(before || window.innerWidth < COLLAPSE_BREAKPOINT);
  }, [paperMode]);

  /**
   * 切换布局（页头最右那颗键与 Ctrl+\\ 同一个入口）。工作台没开时切换无处落脚：
   * 布局 B 的主位就是稿件工作台，所以只有文件面板开着（或已经在 B 里）才动作。
   */
  const togglePaperLayout = useCallback((): void => {
    if (!paperOn || (!paperMode && rightPanel !== "files")) return;
    setPaperLayout((current) => nextPaperLayout(current));
  }, [paperOn, paperMode, rightPanel]);

  // Ctrl+\\ / ⌘+\\：两种布局的快捷键（原型）。终端与输入框里放过——那里有自己的
  // 语义；源码编辑器里接（CodeMirror 没有 Ctrl+\\ 的默认绑定）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.key !== "\\") return;
      const target = event.target;
      if (target instanceof Element && target.closest(".xterm") !== null) return;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        if (target.isContentEditable && target.closest(".tex-editor") === null) return;
      }
      event.preventDefault();
      togglePaperLayout();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePaperLayout]);
  /** 右栏胶囊的宿主（Toolbar 挂好回填；各面板的页头内容 portal 进来） */
  const [panelSlot, setPanelSlot] = useState<HTMLDivElement | null>(null);
  /** 抽屉槽：与主槽共用引擎的第二个「正在看」。辅助对话就是普通 task（Q2 裁决）。 */
  const drawerView = useSessionView(engine, "drawer");

  /**
   * 通道/子会话数据只在主槽正看着一条**根会话**（meta 没有 parentId）且
   * 没盖着设置页时才有意义——同 ChatView.tsx 里 `ownSide` 的推导口径（meta 查不到
   * 时缺省当根会话），两处必须一致，否则入口出现但点开是空的，或入口消失了
   * 通道数据还在算。
   */
  const mainOpenId = session.sessionId ?? session.opened?.id ?? "";
  useEffect(() => {
    setRemoteChat(null);
  }, [mainOpenId]);
  /** 快照里这条会话的标题变了（新开的第一句发出去后才有标题）：胶囊跟着换；不是正开着的那条不理 */
  const remoteTitleChanged = useCallback((sessionId: string, title: string) => {
    setRemoteChat((current) => (current === null || current.sessionId !== sessionId || current.title === title ? current : { ...current, title, isNew: false }));
  }, []);
  const mainOpenMeta = session.sessions.find((m) => m.id === mainOpenId) ?? session.opened;
  const viewingChat = mainOpenMeta?.kind === "chat";

  // 打开的会话是哪一类，侧栏就停在哪一形态（从铃铛、引用胶囊、「已转交 · 打开」进来都一样）。
  // 只看打开了什么，不看形态本身：切形态的那一下由 changeAppMode 先回首页，这里不跟着来回翻
  const appModeRef = useRef(appMode);
  appModeRef.current = appMode;
  const openKind = mainOpenMeta == null ? null : (mainOpenMeta.kind ?? "agent");
  useEffect(() => {
    if (openKind === null) return;
    const current = appModeRef.current;
    if (openKind === "chat" && current !== "chat") changeSettings({ appMode: "chat" });
    else if (openKind !== "chat" && current === "chat") changeSettings({ appMode: "agent" });
  }, [mainOpenId, openKind, changeSettings]);
  const changeAppMode = (next: AppMode): void => {
    changeSettings({ appMode: next });
    if (remoteChat !== null && !remoteStaysOnMode(remoteChat, next)) setRemoteChat(null);
    if (mainOpenId !== "" && (next === "chat") !== viewingChat) session.newTask();
  };

  /** 转交专用的槽：小表里的工作区菜单绑在它上面，转交出去的任务也在它里面开，主槽留在聊天上 */
  const handoffView = useSessionView(engine, "handoff");
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  useEffect(() => {
    setHandoffOpen(false);
  }, [mainOpenId]);
  const handoffAnchor = viewingChat ? handoffAnchorOf(session.transcript, session.phase !== "idle") : null;
  const openHandoffSheet = (): void => {
    const last = handoffView.workspaces.find((item) => item.id === (handoffView.workspaceId ?? latestWorkspaceId(session.sessions, session.workspaces)));
    if (last === undefined) handoffView.newTask();
    else handoffView.newTaskIn(last);
    setHandoffOpen(true);
  };
  /**
   * 侧栏聊天菜单的「转交给智能体」与「转成任务接着做」：先打开那条聊天，打开了再开小表——
   * 后者预选那个共享工作区（workspaceId），前者与原来顶栏的转交键一样落在上次的工作区（null）
   */
  const [pendingHandoff, setPendingHandoff] = useState<{ chatId: string; workspaceId: string | null } | null>(null);
  const chatToTask = (chatId: string, workspaceId: string): void => {
    setPendingHandoff({ chatId, workspaceId });
    if (mainOpenId !== chatId) void session.openSession(chatId);
  };
  const startChatHandoff = (chatId: string): void => {
    if (mainOpenId === chatId) {
      if (!handoffOpen) openHandoffSheet();
      return;
    }
    setPendingHandoff({ chatId, workspaceId: null });
    void session.openSession(chatId);
  };
  const chatHandoffBlockedOf = (chatId: string): string | null =>
    chatHandoffBlock({ open: viewingChat && mainOpenId === chatId, anchor: handoffAnchor, replying: session.phaseOf(chatId) !== "idle" }, t);
  useEffect(() => {
    if (pendingHandoff === null || mainOpenId !== pendingHandoff.chatId) return;
    setPendingHandoff(null);
    if (pendingHandoff.workspaceId === null) {
      openHandoffSheet();
      return;
    }
    const workspace = handoffView.workspaces.find((item) => item.id === pendingHandoff.workspaceId);
    if (workspace === undefined) return;
    handoffView.newTaskIn(workspace);
    setHandoffOpen(true);
  }, [pendingHandoff, mainOpenId, handoffView]);
  const confirmHandoff = async (extra: string, keepLocal: boolean): Promise<void> => {
    if (handoffAnchor === null || mainOpenId === "") return;
    const chatId = mainOpenId;
    const workspace = handoffView.workspaces.find((item) => item.id === handoffView.workspaceId) ?? null;
    setHandoffBusy(true);
    const started = await handoffView.startTaskAndSend(
      workspace,
      handoffPrompt({ id: chatId, title: mainOpenMeta?.title ?? "" }, extra, t.chat.handoffFallback),
      { fromChat: { chatId, afterItemId: handoffAnchor }, ...(keepLocal ? { keepLocal: true as const } : {}) },
    );
    setHandoffBusy(false);
    if (started) setHandoffOpen(false);
  };
  const handoffMarks = useMemo(
    () => (viewingChat ? { marks: handoffMarksOf(session.sessions, mainOpenId), onOpen: (id: string) => void session.openSession(id) } : undefined),
    [viewingChat, session.sessions, mainOpenId, session.openSession],
  );

  // 切会话那一拍：把离开会话此刻的布局记下，再恢复目标会话的（没记过 = 对话为主）。
  // paperLayout 进依赖是为了让「离开时」读到当前值；同会话内布局变化时下面早退
  useEffect(() => {
    const key = mainOpenId === "" ? null : mainOpenId;
    const previous = paperSessionKeyRef.current;
    paperSessionKeyRef.current = key;
    if (previous === key) return;
    if (previous !== null) {
      paperMemoryRef.current = rememberPaperLayout(paperMemoryRef.current, previous, paperLayout);
    }
    setPaperLayout(
      key === null ? PAPER_LAYOUT_DEFAULT : recallPaperLayout(paperMemoryRef.current, key),
    );
  }, [mainOpenId, paperLayout]);
  const channelParentId =
    overlay !== null || mainOpenId === "" || mainOpenMeta?.parentId !== undefined ? null : mainOpenId;
  const channelParentTitle = mainOpenMeta?.title ?? "";

  // 通道清单：右栏入口的「在等你」角标（只数 waiting：子会话在问你）从这里算。父子会话面板
  // 已删（2026-10-12 用户裁决）：它总是自己弹出，且把两边对话抽到第三个又长又啰嗦
  // 的地方——沟通回到两边对话流，Sub-sessions 面板变收件箱，不再有任何自动弹出。
  const channelSummaries = useChannelSummaries(channelParentId);

  /**
   * 工具栏会话胶囊的数据（2026-10-19 方案 B v2：对话卡不再有页头，标题 /
   * 收工 / 子会话芯片 / 父会话面包屑全住这颗胶囊，见 SessionCapsule）。
   * 标题口径同旧页头：落盘的 meta 标题，没落盘就是「新任务」。
   */
  // 还没起标题的会话（标题是空串）也写「新任务」：会话 id 不再摆在标题栏上，空标题会让整条栏空着
  const capsuleTitle = mainOpenMeta?.title || t.common.newTask;
  const capsuleParentId = mainOpenMeta?.parentId;

  /** 编排：眼下这座星系（看着哪条会话就是它所在的工作区；New Task 页就是选中的工作区）——右栏编排面板跟它走 */
  const orchestraWsId =
    mainOpenId === "" && session.opened === null ? session.workspaceId : (mainOpenMeta?.workspaceId ?? session.workspaceId);

  /** 主槽里的弹出宿主（完成提醒卡 / 铃铛清单 portal 进去）；state 而非 ref：挂上后要触发一次渲染 */
  const [popHost, setPopHost] = useState<HTMLDivElement | null>(null);


  /**
   * Sub-sessions 面板（子会话 PR4c）：入口只在主槽正看着一条有子会话的根会话时出现，
   * 复用上面 `channelParentId` 的「根会话 / 非设置页」口径——两处必须一致，否则
   * 入口出现但点开是空的，或入口消失了通道数据还在算。
   */
  /** 主对话区开着的互联电脑会话（Orbita 在那边跑的）交给命令行智能体的子会话：有就由它占这一栏，本机那条的子会话等回到本机再看 */
  const linkedSubParent = overlay === null ? remoteChat : null;
  const linkedSubs = useMemo(() => linkedSubsOf(remoteSnapshot, linkedSubParent), [remoteSnapshot, linkedSubParent]);
  const subPanelParent =
    linkedSubParent !== null && linkedSubs.length > 0 ? { id: linkedSubParent.sessionId, title: linkedSubParent.title } : channelParentId === null ? null : { id: channelParentId, title: channelParentTitle };
  const subSessionChildren = channelParentId === null || linkedSubs.length > 0 ? [] : childSessions(session.sessions, channelParentId);
  /** 交给互联电脑的那些也是这条会话的子：同一个面板、同一个计数 */
  const subSessionHandoffs = useHandoffs(linkedSubs.length > 0 ? null : channelParentId);
  const hasSubSessions = subSessionChildren.length + subSessionHandoffs.length + linkedSubs.length > 0;
  /** 「在等你」的子会话数（question）：右栏入口的角标，为 0 不显示 */
  const waitingOnYou = subSessionChildren.filter((meta) => {
    const status = subSessionStatusOf(meta.id, channelSummaries.get(meta.id)?.status, engine);
    return status === "waiting";
  }).length + subSessionHandoffs.filter((view) => view.state === "blocked").length;

  /**
   * 面板两层状态机（`sub-sessions-state.ts`，原样搬自旧 wip）：App 持有，
   * `SubSessionsPanel` 受控渲染——派出卡点击（主槽的 `ChatView`）与面板本体分处
   * 两棵子树，accent 描边要在主槽里知道「面板会话层现在开着哪条」，状态放子组件里够不到。
   */
  const [subSessionsNav, setSubSessionsNav] = useState<SubSessionsView>(SUB_SESSIONS_LIST);
  /** 会话层的查看槽：与主槽/抽屉槽同一份引擎，互不串（同 drawerView 的先例） */
  const subSessionsView = useSessionView(engine, "subsessions");

  // 主槽换会话 → 面板回列表层（“面板里开着的那条挂错了母亲”，2.1 裁决）；
  // 只在 mainOpenId 真的变化时才重置——见 syncToMainSession 本身的纯逻辑
  const subSessionsMainIdRef = useRef<string | null>(null);
  /** 文件面板的「Esc 先退一层」：预览开着时由它关预览（FilesPanel 填，Esc 监听里先问它） */
  const filesEscapeRef = useRef<(() => boolean) | null>(null);
  /**
   * 审查面板的一次性定位请求（轮尾卡 / 界碑卡点「在面板里看」）：token 单调递增，
   * 同一路径连点两次也能触发展开。ChatView 经 props 回调上报，面板消费后自会展开。
   */
  const [reviewFocus, setReviewFocus] = useState<{ path: string; token: number } | null>(null);
  const reviewFocusTokenRef = useRef(0);
  const openReviewAt = useCallback((path: string) => {
    reviewFocusTokenRef.current += 1;
    setReviewFocus({ path, token: reviewFocusTokenRef.current });
    setRightPanel("review");
  }, []);
  /**
   * 摘抄（审查面板 › 摘抄页签）点一条「回到原文」：目标不是当前会话时先切过去，
   * 跳转请求由主槽 ChatView 在转录加载到那一轮后消费（滚到 + 闪一下）。token 同
   * reviewFocus 的机制——同一条连点两次也会重新定位。
   */
  const [excerptJump, setExcerptJump] = useState<ExcerptJumpRequest | null>(null);
  const excerptJumpTokenRef = useRef(0);
  const openExcerpt = useCallback(
    (jump: ExcerptJump) => {
      excerptJumpTokenRef.current += 1;
      setExcerptJump({ ...jump, token: excerptJumpTokenRef.current });
      if (jump.sessionId !== mainOpenId) void session.openSession(jump.sessionId);
    },
    [mainOpenId, session],
  );
  /** 摘抄列表的版本：主槽每摘一条 +1，审查面板的摘抄页签据此重拉 */
  const [excerptRevision, setExcerptRevision] = useState(0);
  const bumpExcerpts = useCallback(() => setExcerptRevision((value) => value + 1), []);
  /**
   * 记忆条目的「回到原文」：退出记忆库，打开出处会话并滚到支撑它的最新一轮——
   * 走摘抄跳转同一条路（原话片段找得到就闪那段，找不到退回那一轮的用户消息）。
   */
  const jumpToMemorySource = useCallback(
    (view: MemoryEntryView) => {
      setOverlay(null);
      const turn = view.entry.turns[view.entry.turns.length - 1];
      openExcerpt({
        sessionId: view.entry.sessionId,
        role: "user",
        text: view.quote ?? "",
        ...(turn !== undefined ? { turn } : {}),
      });
    },
    [openExcerpt],
  );
  /**
   * 对话里记忆行的「在审查面板里看」：打开审查面板并切到记忆页签（token 递增的
   * 一次性请求，同 reviewFocus）。面板换走就清掉——否则下次手动打开审查面板时
   * 挂载又会被它拽到记忆页签。
   */
  const [memoryFocus, setMemoryFocus] = useState<number | null>(null);
  const memoryFocusTokenRef = useRef(0);
  const openMemoryReview = useCallback(() => {
    memoryFocusTokenRef.current += 1;
    setMemoryFocus(memoryFocusTokenRef.current);
    setRightPanel("review");
  }, []);
  useEffect(() => {
    if (rightPanel !== "review") setMemoryFocus(null);
  }, [rightPanel]);
  /**
   * PDF 引用的一次性跳转请求（正文里的引用编号被点）：同
   * reviewFocus 的 token 机制——同一条引用连点两次也会重新定位。开文件面板，由它找
   * PDF 所在的根、打开预览、滚到原文并高亮。
   */
  const [citeFocus, setCiteFocus] = useState<CiteFocusRequest | null>(null);
  const citeFocusTokenRef = useRef(0);
  const openCitation = useCallback(
    (citation: PdfCitation) => {
      citeFocusTokenRef.current += 1;
      // 请求带上出生会话戳（主槽此刻的会话，与 FilesPanel 的 sessionId 同一 null 形
      // 口径）：文件面板只在主槽会话的根里找 PDF，换了会话后旧请求被 cite-focus.ts
      // 判作废——不会拿旧会话的路径对新会话的根报「打不开」（2026-10-18 跨会话
      // citeOutside 误报：面板重挂后 consumedCiteRef 归零，旧请求重放）
      setCiteFocus({
        citation,
        token: citeFocusTokenRef.current,
        session: mainOpenId === "" ? null : mainOpenId,
      });
      setRightPanel("files");
    },
    [mainOpenId],
  );
  // 引用跳转请求是「本次文件面板打开」的一次性请求：面板一旦不再是 files（切到
  // 别的面板 / 收起，含按会话恢复面板），请求一并作废——否则面板重挂后
  // consumedCiteRef 归零，旧请求重放会顶开 PDF 标签、重新跳转，等于变相恢复了
  // 「不随会话恢复」的标签状态。同会话里关面板再开也不再重放：点引用的效力
  // 随那次面板打开一起结束
  useEffect(() => {
    if (rightPanel !== "files") setCiteFocus(null);
  }, [rightPanel]);
  useEffect(() => {
    const nextMainId = mainOpenId === "" ? null : mainOpenId;
    // 上一拍 id 必须在派发 setState 之前读出来链进局部量：updater 可能被 React
    // 推迟到渲染期才执行（同 fiber 已有待处理更新时——子会话在跑时引擎的
    // applyStates/refreshSessions 更新不断，正是常态），那时再读 ref 拿到的已是
    // 下面那行写进去的新值，previousMainId === nextMainId 恒真、重置被静默吞掉
    // ——「切主会话右栏子会话面板不跟着切」的根因（React 19.2.8 隔离探针实测复现）
    const previousMainId = subSessionsMainIdRef.current;
    setSubSessionsNav((prev) => syncToMainSession(prev, previousMainId, nextMainId));
    subSessionsMainIdRef.current = nextMainId;
  }, [mainOpenId]);

  // 每条会话记住自己的右栏路径（right-panel-memory.ts，用户 2026-10-18：「每个 session，应该记住自己离开的
  // 时候，右侧面板是啥」；2026-11-07：「这个树节点要往下探呀」）：开着哪个面板，再往下一层
  // （进了哪个插件 / 哪条自动化 / 哪个页签……由面板经 sub + onSubChange 报上来）。
  // 面板一变就写进记忆（见下方「写穿」），切主槽会话的那一拍只管**取**：恢复目标会话
  // 记着的路径（没记过 = 关着），并换新右栏的 epoch——面板内容的 key 带着它，切会话必定重挂，
  // 面板里的状态只从记忆里来、不会从上一条会话原样带过去。
  // 文件面板的标签仍不跟着恢复（切会话清标签的既有设计），终端 / 辅助对话状态全局共用，三者不重挂、不记第二层。
  // 记忆落盘到 <userData>/right-panel-memory.json（防抖），重启后保留；右栏宽度仍全局共用。
  // 首页（mainOpenId ""）不是会话：不记；回到首页面板关着（与改前一致）。抽屉 / 辅助对话不开转例：
  // 右栏面板位属于主槽视图，一律按主槽会话记。
  // rightPanel 进依赖是为了让切换那一拍读到「离开时」的面板值；面板自身变化时
  // previous === mainOpenId 早退，自然空跑
  const panelMemoryRef = useRef<PanelMemory>(new Map());
  /** 下一次右栏变化是「按会话恢复」而不是用户打开的（面板打开次数要跳过它） */
  const panelRestoredRef = useRef(false);
  const panelMainIdRef = useRef(mainOpenId);
  /** 右栏此刻属于哪条会话（null = 首页 / 还没有会话，不写记忆）与第几次恢复；面板内容的 key 用 */
  const [railCtx, setRailCtx] = useState<{ owner: string | null; epoch: number }>(() => ({ owner: mainOpenId === "" ? null : mainOpenId, epoch: 0 }));
  /** 当前面板自己报上来的「停在哪一层」；panel 与 rightPanel 不一致的那份是过期的，下面的 effect 会清掉 */
  const [railPath, setRailPath] = useState<PanelPath>({ panel: null });
  /**
   * 交给面板的路径：railPath 的 panel 与 rightPanel 不一致 = 刚换面板、面板还没报——这一拍直接取记忆里该面板
   * 自己的 sub，面板挂载时就能从上次的位置起（不等 effect 把 railPath 换过去再重挂）
   */
  const livePath: PanelPath =
    railPath.panel === rightPanel ? railPath : pathOf(recallEntry(panelMemoryRef.current, railCtx.owner), rightPanel);
  /**
   * 一次性：恢复成这个面板，而不是会话自己的记忆。`sessionId` 为 null = 下一条**还没记过面板的新会话**拿到 id 时
   * （「和智能体一起做一个」用）；给了 id = 只在切到**那一条**会话时（「正在做」的「回到对话」用：它早就有自己的面板记忆）。
   * 只带这一次，之后切会话照会话记忆。
   */
  const carryPanelRef = useRef<{ panel: "plugins"; sessionId: string | null } | null>(null);

  // 主槽不再是「有子会话的根会话」→ 入口消失，面板若开着就关（不止是不显示入口，
  // 面板本身也不该继续挂着一条够不到数据的内容）。在按会话恢复面板之后跑：恢复出
  // 的 subsessions 若在新主槽下已不合法，由这里兜底关掉
  // 函数式更新：读的是排在前面的「按会话恢复」的结果，不是闭包里切换前的旧值（见 panelAfterSubSessionsGone）
  useEffect(() => {
    if (rightPanel === "subsessions" && !hasSubSessions) setRightPanel((prev) => panelAfterSubSessionsGone(prev, hasSubSessions));
  }, [rightPanel, hasSubSessions]);

  // 会话层换了目标 id → 查看槽跟着 openSession；openSession 内部本身有「已经是
  // 这条就不重复打开」的守卫，这里不必比对上一次的 id。subSessionsView 每次渲染
  // 都是新对象（同 drawerView 的先例），依赖里只放 subSessionsNav 本身
  useEffect(() => {
    if (subSessionsNav.kind === "session") void subSessionsView.openSession(subSessionsNav.sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subSessionsNav]);

  /** 派出卡点击（主槽 ChatView）与列表行点击（面板本体）共用同一个稳定回调 */
  /** Open as main：主槽换看这条子会话（2.1 裁决「面板关闭」在按会话记忆后泛化为
   * 「恢复这条会话自己记的面板」——没记过就是关着，首轮行为与裁决原文一致；
   * 这里不再显式关面板，否则会把离开的那条会话错记成「关着」） */
  const openAsMain = useCallback(
    (childId: string) => {
      void session.openSession(childId);
    },
    [session],
  );
  const subSessionsOn = featureOn(settings, "sub-sessions");
  // 子会话关着没有面板，已有的子会话改在主槽里读
  const openSubSessionInPanel = useCallback((childId: string) => {
    if (!subSessionsOn) {
      openAsMain(childId);
      return;
    }
    setSubSessionsNav(openSubSession(childId));
    setRightPanel("subsessions");
  }, [subSessionsOn, openAsMain]);
  /** 头部「N sub-sessions」与交回提示的「在面板里看」：强制回列表层（待讨论组在最上面） */
  const openSubSessionsList = useCallback(() => {
    setSubSessionsNav(SUB_SESSIONS_LIST);
    setRightPanel("subsessions");
  }, []);
  // 意图面板（实验功能）：仍在转录里的 user item id 集（被回退的问不进轮次）与
  // 「打开会话」出口（与子会话的 openAsMain 同一条路）
  const intentLiveTurnIds = useMemo(
    () =>
      new Set(
        session.transcript
          .filter((record): record is Extract<typeof record, { role: "user" }> => record.role === "user")
          .map((record) => record.id),
      ),
    [session.transcript],
  );
  /** 右栏会话层正开着的那条子会话 id——只在面板真的开着时才算「点亮」，见派出卡描边 */
  const litSubSessionId =
    rightPanel === "subsessions" && subSessionsNav.kind === "session" ? subSessionsNav.sessionId : null;

  /**
   * agent 开了可见终端（terminal:agent-open）→ **不再自动弹出终端面板**（2026-10-30
   * 用户裁决，推翻 Proma 同款的自动点亮）：「我只需要知道它在 run，没必要跳出来」——
   * 在跑与输出尾巴由对话里的工具行说（过程显示的当前步 + 输出尾巴）。终端照常建在
   * 面板里，记下 id：用户自己打开终端面板时直接落在 agent 开的那个 tab 上。
   * 信号是一次性的，TerminalPanel 消费完就清。
   */
  const [pendingTerminal, setPendingTerminal] = useState<string | null>(null);
  /**
   * 文件面板「在终端安装」：把一条命令**填进可见终端**（以粘贴方式进 xterm，
   * 不回车）。缺宏包的 tlmgr 可能要 sudo / 管理员密码，回车与提权都留给用户。
   * token 单调递增：同一命令连点两次也重新粘贴一次。
   */
  const [pendingTerminalInput, setPendingTerminalInput] = useState<TerminalInput | null>(null);
  const terminalInputTokenRef = useRef(0);
  /**
   * 缺宏包「在终端安装」之后的提示（文件面板顶部一行）。住在 App 而不是文件面板：点安装
   * 会把右栏切到终端，文件面板随之卸载——提示放面板里会正好在最该出现时丢掉。
   * 下一次编译开始时清掉（装没装好，编译那一下会说明）。
   */
  const [latexInstallNotice, setLatexInstallNotice] = useState(false);
  // 换会话 / 换工作区就不再是「刚在这个项目里装了包」——提示跟着那一次编译走
  const latexNoticeScope = `${session.sessionId ?? ""}|${session.workspaceId ?? ""}`;
  useEffect(() => {
    setLatexInstallNotice(false);
  }, [latexNoticeScope]);

  const terminalOn = featureOn(settings, "terminal");
  const runInTerminal = useCallback((text: string): void => {
    terminalInputTokenRef.current += 1;
    setPendingTerminalInput({ text, token: terminalInputTokenRef.current });
    setRightPanel("terminal");
  }, []);
  const runCommandInTerminal = useCallback((text: (shell: string) => string): void => {
    terminalInputTokenRef.current += 1;
    setPendingTerminalInput({ text, token: terminalInputTokenRef.current, run: true });
    setRightPanel("terminal");
  }, []);
  useEffect(
    () =>
      api.terminal.onEvent((event) => {
        if (event.type !== "agent-open") return;
        setPendingTerminal(event.terminalId);
      }),
    [],
  );
  // 停靠记忆在设置里（哪些 task 开在辅助对话的标签条上）；兼容存量文件：
  // 旧版本可能把 "new" 占位写进了 docked，启动时一并洗掉。
  // 抽屉并入统一面板壳后 drawer.width 不再有消费者——宽度共用 rightPanelWidth（Q3）。
  const [docked, setDocked] = useState<DockedTab[]>(DEFAULT_SETTINGS.drawer.docked);
  useEffect(() => {
    setDocked(settings.drawer.docked.filter((tab) => tab !== NEW_TASK_TAB));
  }, [settings.drawer]);

  /** 停靠改动：只发改的键，主进程做 drawer 内部的键级合并
   *  （整块回写会拿到渲染层闭包里的旧值，先后覆盖有竞态——真机冒烟实测） */
  const changeDocked = useCallback(
    (docked: DockedTab[]) => {
      setDocked(docked);
      changeSettings({ drawer: { docked } });
    },
    [changeSettings],
  );

  /**
   * 后台会话完成提醒（用户 2026-10-10，同日二轮改需求）：长程任务在一条会话里
   * 跑着，人去了别的会话，跑完时界面上什么都不发生。现在跑完那一拍：
   * - 响一声客舱呼唤铃（设置可关）；
   * - 没在看它的话，把未读写进 meta（SessionMeta.unread，session:unread 落盘，
   *   **重启后还在**），侧栏那一行亮 3/3 状态饼，辅助对话图标旁弹卡片问怎么看：
   *   马上看（主槽换成它）/ 辅助对话里看 / 稍后（保持未读）。
   * 点进去看过（主槽或辅助对话正显示它）即清未读（同样落盘）。判定在
   * completion-notice.ts；侧栏状态饼与右下角铃铛清单都从 sessionRunState 读同一份
   * 状态。只认根会话——子会话跑完由母会话的通道回报，不单独打扰人。
   */
  const [noticeId, setNoticeId] = useState<string | null>(null);
  const [drawerFocus, setDrawerFocus] = useState<{ tab: string; token: number; chat?: true } | null>(null);
  const drawerFocusTokenRef = useRef(0);
  /** 此刻「在看」的会话：主槽（没被设置页盖住时）与开着的辅助对话 */
  const drawerOpenId = drawerView.sessionId ?? drawerView.opened?.id ?? null;
  const watchedIds = [
    ...(overlay !== null || mainOpenId === "" ? [] : [mainOpenId]),
    ...(rightPanel === "drawer" && drawerOpenId !== null ? [drawerOpenId] : []),
  ];
  const watchedKey = watchedIds.join("\n");
  /** 未读清单：从 meta 读（真源在盘上），不再另存一份 renderer state */
  const unreadSessions = session.sessions.filter((meta) => meta.unread != null);
  /** 把一批会话标成未读：at 此刻铸；failed 查槽的回合失败（重试耗尽），同样是快照 */
  const markUnread = useCallback(
    (ids: readonly string[]) => {
      void Promise.all(
        ids.map((id) =>
          api.session.setUnread(id, { at: Date.now(), failed: session.turnErrorOf(id) !== null }),
        ),
      ).then(() => engine.refreshSessions());
    },
    [engine, session],
  );
  /** 清未读（看过即清 / 全部标为已读）：目标 id 由调用方从真值现算，不闭包旧列表 */
  const clearUnreadOf = useCallback(
    (ids: readonly string[]) => {
      void Promise.all(ids.map((id) => api.session.setUnread(id, null))).then(() =>
        engine.refreshSessions(),
      );
    },
    [engine, session],
  );
  const prevStatesRef = useRef(engine.states);
  /** 落定时子树还在跑、提醒先压着的根会话（treeNotices）：纯判定状态，不驱动渲染 */
  const heldNoticesRef = useRef<ReadonlySet<string>>(new Set());
  /** 专注中（计时里）：完成提醒静音——记未读、不响铃、不弹卡（用户裁决：专注期间
   * 其它会话跑完只记帐，专注结束后铃铛照常可见）。done 之后恢复常觃。 */
  const focusQuiet = focus.quiet;
  useEffect(() => {
    const prev = prevStatesRef.current;
    prevStatesRef.current = engine.states;
    // 只认根会话；列表里还查不到的（刚建）当根会话。自动化新开的运行会话（没转成普通会话的）也不单独
    // 打扰人——它们收在右栏自动化面板里，跑完的结果看那一条自动化的运行记录
    const settled = settledSessions(prev, engine.states).filter((id) => {
      const meta = session.sessions.find((candidate) => candidate.id === id);
      return meta === undefined || (meta.parentId === undefined && meta.backstage === undefined && (meta.automationId === undefined || meta.promoted === true));
    });
    if (settled.length === 0 && heldNoticesRef.current.size === 0) return;
    // 子树还在跑的先压着，整棵停下那拍再提醒（母会话每被子会话叫醒一次就响一声的根因，
    // 见 completion-notice.ts 的 treeNotices）
    const { notify, held } = treeNotices({
      settled,
      held: heldNoticesRef.current,
      states: engine.states,
      sessions: session.sessions,
      failed: (id) => session.turnErrorOf(id) !== null,
    });
    heldNoticesRef.current = held;
    if (notify.length === 0) return;
    const windowActive = !isWindowInactive({
      hasFocus: document.hasFocus(),
      visibilityState: document.visibilityState,
    });
    const ringFor: string[] = [];
    const fresh: string[] = [];
    for (const id of notify) {
      const plan = planNotice({
        watched: watchedIds.includes(id),
        windowActive,
        soundOn: focusQuiet ? false : (settings.completionSound ?? true),
      });
      if (plan.sound) ringFor.push(id);
      if (plan.unread) fresh.push(id);
    }
    // 同拍多条只响一声，记在它们所有人头上
    if (ringFor.length > 0) {
      playCompletionChime();
      logChime("session-settled", ringFor);
    }
    const latest = fresh[fresh.length - 1];
    if (latest !== undefined) {
      markUnread(fresh);
      // 专注中不弹卡（未读照记，铃铛清单里看得到）；结束后新落定的照常弹
      if (!focusQuiet) setNoticeId(latest);
    }
    // 只在槽变化时判定；在看谁、开关值读本次渲染的闭包，就是这一拍的真值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine.states]);
  // 看过即清：主槽或辅助对话显示了它，未读（盘上的）与卡片一起退。
  // 列表读本渲染闭包里的真值——watchedKey 变了的那一拍，列表必然是新的
  useEffect(() => {
    const hit = watchedIds.filter((id) =>
      session.sessions.some((meta) => meta.id === id && meta.unread != null),
    );
    if (hit.length > 0) clearUnreadOf(hit);
    setNoticeId((current) => (current !== null && watchedIds.includes(current) ? null : current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchedKey]);
  /** 在辅助对话里打开一条会话（当前主槽不动）：提醒卡与铃铛清单共用 */
  const openInSideChat = (id: string): void => {
    changeDocked(dockTab(docked, id));
    drawerFocusTokenRef.current += 1;
    setDrawerFocus({ tab: id, token: drawerFocusTokenRef.current });
    setRightPanel("drawer");
  };
  /**
   * 设置「互联」页的「问璇玑」：设置页留着，右栏辅助对话里开一段新的聊天，这一页此刻的状态作为一张引用卡放进输入框。
   * 什么都不发。再点一次：上一段还没发就原地换卡（人写的字不动），发过了就再开一段新的
   */
  const [askReporter] = useState(createAskReporter);
  const askOrbita = (): void => {
    const state = askReporter.read();
    if (state === null) return;
    const queries = askLineQueries(state);
    void Promise.all(
      queries.map((query) =>
        api.remoteSetup
          .lineCheckLast(query.args)
          .then((last): [string, LineLast] => [query.key, last])
          .catch((): [string, LineLast] => [query.key, { check: null, compare: null }]),
      ),
    ).then((found) => {
      const card = askCardOf(withAskLines(state, new Map(found)), t);
      drawerView.startNewWith((current) => seedAskDraft(current, card, [messagesOf("zh").cloud.ask.prefill, messagesOf("en").cloud.ask.prefill], t.cloud.ask.prefill));
      drawerFocusTokenRef.current += 1;
      setDrawerFocus({ tab: NEW_TASK_TAB, token: drawerFocusTokenRef.current, chat: true });
      setRightPanel("drawer");
    });
  };
  /** 右栏里开着读的别人的会话（辅助对话的标签，排在停靠的后面）：只活在这次运行里 */
  const [readings, setReadings] = useState<RemoteReading[]>([]);
  const renamedNow = remoteSnapshot === null || remoteSnapshot === "loading" ? undefined : remoteSnapshot.renamed;
  const renamedKey = renamedNow === undefined ? "" : JSON.stringify(renamedNow);
  // 设置里改了电脑名：开着的、记下的都换成新名字。主对话区那条仍用开它时的键，不重挂（输入框里没发的字还在）
  useEffect(() => {
    if (renamedNow === undefined) return;
    migrateRenamedStores(renamedNow);
    reportEnginePicks();
    setRemoteChat((current) => {
      if (current === null) return current;
      const next = followRenamedTarget(renamedNow, current);
      if (next !== current) {
        const before = remoteChatKeyOf(current);
        remoteChatKeyAlias.current.set(remoteChatKeyOf(next), remoteChatKeyAlias.current.get(before) ?? before);
      }
      return next;
    });
    setReadings((current) => {
      const next = current.map((reading) => {
        const target = followRenamedTarget(renamedNow, reading.target);
        return target === reading.target ? reading : { ...reading, target };
      });
      return next.every((reading, index) => reading === current[index]) ? current : next;
    });
    setPanelClaim((state) => {
      if (state.claim === null) return state;
      const target = followRenamedTarget(renamedNow, state.claim.target);
      return target === state.claim.target ? state : { ...state, claim: { ...state.claim, target } };
    });
    setTeammatesTarget((current) => (current === null ? null : followRenamedTarget(renamedNow, current)));
    // renamedKey 是 renamedNow 的内容：快照每次推都是新对象，内容没变不再搬
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renamedKey]);
  /**
   * 打开一条互联电脑上的会话（侧栏、同伴页、read_others 的卡、气泡里的胶囊、交接都走这里）：
   * 我的在主对话区；别人的开在右栏的标签里，主对话区（连同输入框里的草稿）原样不动
   */
  const openRemoteSession = (opened: RemoteChatTarget): void => {
    const target = withCloudRef(remoteSnapshot, opened);
    if (remoteOpenPlace(target) === "main") {
      setOverlay(null);
      setRemoteChat(target);
      return;
    }
    const key = remoteReadingKey(target);
    setReadings((current) =>
      current.some((reading) => reading.key === key)
        ? current.map((reading) => (reading.key === key ? { key, target } : reading))
        : [...current, { key, target }],
    );
    drawerFocusTokenRef.current += 1;
    setDrawerFocus({ tab: key, token: drawerFocusTokenRef.current });
    setRightPanel("drawer");
  };
  const openRemoteRef = useRef(openRemoteSession);
  openRemoteRef.current = openRemoteSession;
  const remoteRefs = useMemo(() => ({ snapshot: remoteSnapshot, open: (target: RemoteChatTarget) => openRemoteRef.current(target) }), [remoteSnapshot]);
  const openLinkedSession = (ref: string): void => {
    const target = linkedTargetOf(remoteSnapshot, ref);
    if (target !== null) openRemoteSession(target);
  };
  /** 点了引自队友会话的引用：在右栏打开那条会话，停在那段原文上 */
  const openQuotedSession = (quote: TextQuote): void => {
    if (quote.session === undefined) return;
    const target = linkedTargetOf(remoteSnapshot, quote.session.ref);
    if (target === null) return;
    drawerFocusTokenRef.current += 1;
    openRemoteSession({
      ...target,
      focus: { kind: "passage", role: quote.role, text: quote.text, token: drawerFocusTokenRef.current, ...(quote.turn === undefined ? {} : { turn: quote.turn }) },
    });
  };
  const handToMainAgent = (draft: string): void => {
    session.setDraft(appendDraft(session.draft, draft));
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".pane-main textarea.composer-input")?.focus());
  };
  /** 一条互联电脑会话上的评论要的背景：快照里的工作区与这条会话 */
  const commentsOf = (target: RemoteChatTarget, place: "main" | "panel"): CommentsBinding | null => {
    if (target.isNew || remoteSnapshot === null || remoteSnapshot === "loading") return null;
    const workspace = remoteSnapshot.workspaces.find((w) => w.host === target.host && w.dir === target.dir) ?? null;
    const summary = workspace?.sessions.find((entry) => entry.id === target.sessionId && entry.origin?.linkId === target.mirror?.linkId) ?? null;
    if (workspace === null || summary === null) return null;
    return {
      workspace,
      session: summary,
      focus: target.focus?.kind === "note" ? { noteId: target.focus.noteId, token: target.focus.token } : null,
    };
  };
  /**
   * 意图条目的「打开会话」（2026-10-14 用户裁决）：在**辅助对话**（右栏 drawer）里
   * 打开那条来源会话——主槽不动，右栏从「意图」切过去。存在性在渲染时就判定
   * （本机会话 id 集传进面板）：不存在的按钮直接禁用并就地说明，不让用户点了才知道。
   */
  const intentOpenableIds = useMemo(
    () => new Set(session.sessions.map((meta) => meta.id)),
    [session.sessions],
  );

  const noticeMeta = noticeId === null ? undefined : session.sessions.find((meta) => meta.id === noticeId);
  const completionNotice =
    noticeMeta === undefined
      ? null
      : {
          title: noticeMeta.title,
          failed: session.turnErrorOf(noticeMeta.id) !== null,
          onOpenNow: () => {
            setNoticeId(null);
            setOverlay(null);
            void session.openSession(noticeMeta.id);
          },
          onSideChat: () => {
            setNoticeId(null);
            openInSideChat(noticeMeta.id);
          },
          onLater: () => setNoticeId(null),
        };

  /**
   * 右下角铃铛的清单（2026-10-10 二轮）：所有状态饼亮着的根会话——在等你、未读
   * （跑完 / 跑挂没看）、在跑——排序「等你 > 未读 > 在跑，同档新在前」。与侧栏
   * 状态饼同一份推导（sessionRunState，单一真源）；点行在主槽打开那条会话，
   * 打开即已读。角标只数未读（绿 + 红）：用户原话「数字 = 未读数」，在跑不算欠账。
   */
  const noticeRows = useMemo(() => {
    const rows: {
      id: string;
      title: string;
      workspace: string | null;
      state: "running" | "waiting" | "done" | "failed";
      tier: NoticeTier;
      at: number;
    }[] = [];
    for (const meta of rootSessions(session.sessions)) {
      const state = sessionRunState({
        slot: {
          phase: session.phaseOf(meta.id),
          planAwaiting: session.planAwaitingOf(meta.id),
        },
        children: childSessions(session.sessions, meta.id).map((child) => ({
          phase: session.phaseOf(child.id),
          planAwaiting: session.planAwaitingOf(child.id),
        })),
        unread: meta.unread ?? null,
      });
      if (state === null) continue;
      const tier = noticeTierOf(state);
      if (tier === null) continue;
      rows.push({
        id: meta.id,
        title: meta.title,
        workspace: session.workspaces.find((w) => w.id === meta.workspaceId)?.name ?? null,
        state,
        tier,
        at: meta.unread?.at ?? meta.updatedAt,
      });
    }
    return orderNoticeEntries(rows);
    // phaseOf 引用稳定（useCallback([])），槽变化靠 engine.states 进依赖
  }, [session.sessions, session.workspaces, session.phaseOf, session.planAwaitingOf, engine.states]);
  /** 铃铛清单点行：主槽打开它；有未读的话顺手清（watchedKey 那一拍也会清，
   *  但它若已在主槽就没有那一拍了，这里兑底） */
  const openFromNotice = useCallback(
    (id: string) => {
      setOverlay(null);
      void session.openSession(id);
      if (session.sessions.some((meta) => meta.id === id && meta.unread != null)) clearUnreadOf([id]);
    },
    [session, clearUnreadOf],
  );

  /** 右侧三个图标共用**一个面板位**（2026-09-12 裁决）：同一时刻至多展开一个，
   *  "drawer" 即辅助对话——三个菜单在同一个壳里只是三种内容。
   *  「文档」「演示文稿」各是一个面板（同一套挑选 / 新建画面，见 DocsPanel）：点一下只是把它亮起来，不替用户开文件、不新建文件。 */
  const handlePanel = useCallback(
    (next: RightPanelKind | null) => {
      if (next === "files" || next === "review") startClaim(next, drawerReadingNow.current);
      setRightPanel(next);
    },
    [startClaim],
  );
  /** 侧栏工作区行的画笔键：开 / 收星系设计面板，或换成另一个工作区（规则在 design.ts，带测试） */
  const toggleGalaxyDesigner = useCallback(
    (workspaceId: string) => {
      const next = designerClick({ panel: rightPanel, target: galaxyTarget }, workspaceId);
      // 画笔键开面板：不带星系上次点的那颗（落在面板自己记着的那一页）
      setDesignerFocus(null);
      setGalaxyTarget(next.target);
      setRightPanel(next.panel);
    },
    [rightPanel, galaxyTarget],
  );
  // 主槽换了工作区：设计面板开着就跟过去（只看工作区变没变，不看面板何时打开——点 DIY 不会把目标拉回当前工作区）
  const designerStateRef = useRef({ panel: rightPanel, target: galaxyTarget });
  designerStateRef.current = { panel: rightPanel, target: galaxyTarget };
  useEffect(() => {
    const next = designerFollow(designerStateRef.current, session.workspaceId);
    if (next.target !== designerStateRef.current.target) setGalaxyTarget(next.target);
    if (next.panel !== designerStateRef.current.panel) setRightPanel(next.panel);
  }, [session.workspaceId]);
  // 换到别的页面（设置、插件、归档……整页盖住主槽）：星系设计面板收起，回来时不再挂着上一个工作区的设计
  useEffect(() => {
    if (overlay !== null && designerStateRef.current.panel === "galaxy") setRightPanel(null);
  }, [overlay]);
  /** 召回终态卡的「在右栏看图谱」（2026-10-14 终态卡重写）：直达右栏意图面板。引用稳定（TranscriptColumn 是 memo） */
  const openIntentPanel = useCallback(() => handlePanel("intent"), [handlePanel]);
  /** 输入框旁上下文环菜单的「查看上下文」：直达右栏上下文面板 */
  // 「这条任务」面板的页签：右侧图标条开它时保持上次的页签；输入框旁的用量环开它时直接落在「上下文」
  const [taskTab, setTaskTab] = useState<TaskPanelTab>("progress");
  // 对话里开头那张计划卡的「在进度里看」：切到「这条任务 › 进度」
  useEffect(
    () =>
      onOpenProgressRequest(() => {
        setRightPanel("context");
        setTaskTab("progress");
      }),
    [],
  );
  const openContextPanel = useCallback(() => {
    setTaskTab("context");
    handlePanel("context");
  }, [handlePanel]);

  // ── 面板打开次数（shared/panel-usage.ts，本机的统计）──────
  // 只记用户自己打开的：右栏换成别的面板（不管从哪个入口：图标条、「更多」、对话里的
  // 链接、快捷键、「/ + 空格」），「这条任务」开着时切到上下文页签，记忆库 / 归档
  // 打开，铃铛与内置浏览器在各自的入口记。按会话恢复的面板不记（panelRestoredRef）。
  // 只在本机、不上传；失败就算了——这是一份看个大概的统计，不值得打扰用户
  const countPanel = useCallback((key: PanelUsageKey) => {
    void api.panelUsage.bump(key).catch(() => undefined);
  }, []);
  const usageSeenRef = useRef<{ panel: RightPanelKind | null; tab: TaskPanelTab }>({ panel: null, tab: "progress" });
  useEffect(() => {
    const seen = usageSeenRef.current;
    usageSeenRef.current = { panel: rightPanel, tab: taskTab };
    if (panelRestoredRef.current) {
      panelRestoredRef.current = false;
      return;
    }
    const opened = rightPanel !== null && rightPanel !== seen.panel;
    const tabSwitched = rightPanel === "context" && seen.panel === "context" && taskTab !== seen.tab;
    if (rightPanel === null || (!opened && !tabSwitched)) return;
    countPanel(PANEL_USAGE_KEY_OF[rightPanel] ?? (taskTab === "context" ? "context" : "task"));
  }, [rightPanel, taskTab, countPanel]);

  // ── 「/ + 空格」右栏 token 选取（panel-token.ts）────────────────────
  // Composer 把行首或空白后孤立的 / 按空格时（句中同样触发，2026-10-11 用户裁定）
  // 交来插入锚点（那个 / 的位置）；面板选中后
  // 经 tokenPickResult（nonce 一次性请求，同 channelOpenRequest / reviewFocus 的
  // 先例）传回 ChatView 插入并焦点回输入框。选完即收面板：选取是输入辅助，与指令
  // 面板同一种临时性；拖拽入口不受影响（面板开着时随时能拖）。
  const [tokenPickerOn, setTokenPickerOn] = useState(false);
  const tokenPickAnchorRef = useRef<number | null>(null);
  const [tokenPickResult, setTokenPickResult] = useState<TokenPickResult | null>(null);
  const tokenPickNonceRef = useRef(0);
  /** 发起号：面板可能已开着，选取态可能已在——靠它重新聚焦/重置 */
  const [tokenPickRequest, setTokenPickRequest] = useState(0);
  // 选取态开在插件面板里（插件已转正，面板常在）
  const openTokenPicker = useCallback((position: number): boolean => {
    tokenPickAnchorRef.current = position;
    setTokenPickerOn(true);
    setTokenPickRequest((n) => n + 1);
    setRightPanel("plugins");
    return true;
  }, []);
  const finishTokenPick = useCallback(
    (token: string | null): void => {
      // 锚点丢失（面板被切走等）就落到草稿末尾——选取的意图仍是「插进来」
      const position = tokenPickAnchorRef.current ?? session.draft.length;
      tokenPickAnchorRef.current = null;
      setTokenPickerOn(false);
      setRightPanel(null);
      tokenPickNonceRef.current += 1;
      setTokenPickResult({ token, position, nonce: tokenPickNonceRef.current });
    },
    [session.draft],
  );
  // 面板被切走 / 关掉（rail 点了别的、× 、全局 Esc）：选取态跟着退，锚点一并丢
  useEffect(() => {
    if (tokenPickerOn && rightPanel !== "plugins") {
      setTokenPickerOn(false);
      tokenPickAnchorRef.current = null;
    }
  }, [rightPanel, tokenPickerOn]);
  const tokenPicker: TokenPickerControl = {
    onSelect: finishTokenPick,
    onCancel: () => finishTokenPick(null),
    request: tokenPickRequest,
  };

  // Esc 关面板（再点图标 / 面板内 × 之外的第二出口）。Sub-sessions 面板开着且在
  // 会话层时，Esc 只退一层回列表（escapeFrom），不直接关掉整个面板——与面板内部
  // 「返回」按钮同一个退出台阶（子会话 PR4c 2.1）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      // 菜单 / 重命名框等已经认领的这一下不再接（它们 preventDefault 但不 stopPropagation，见 escape-key.ts）
      if (!isUnclaimedEscape(event)) return;
      if (rightPanel === "subsessions") {
        const next = escapeFrom(subSessionsNav);
        if (next === null) setRightPanel(null);
        else setSubSessionsNav(next);
      } else if (rightPanel === "files" && filesEscapeRef.current?.() === true) {
        // 文件面板开着预览：这一下 Esc 只关预览（退一层），面板留着
      } else if (rightPanel !== null) {
        setRightPanel(null);
      } else if (overlay === "board") {
        // 全局周看板没有别的层要先退：Esc 直接回到对话
        setOverlay(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rightPanel, subSessionsNav, overlay]);

  // Ctrl+Alt+D 开关辅助对话（与右图标条按钮同源）。判定抽在 shell/drawer-shortcut.ts：
  // macOS 上 Option 会把 event.key 变成 ∂，只看 key 在 mac 上永远匹配不到
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (isDrawerToggleShortcut(event)) {
        event.preventDefault();
        setRightPanel((current) => (current === "drawer" ? null : "drawer"));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /**
   * 收起动画期间仍渲染原面板：active 置空后先保持挂载（壳的 width 过渡回 0，
   * 与抽屉收起同款 0.2s ease），动画走完再真正卸载。
   */
  const [mountedPanel, setMountedPanel] = useState<RightPanelKind | null>(rightPanel);
  useEffect(() => {
    if (rightPanel !== null) {
      setMountedPanel(rightPanel);
      return;
    }
    if (mountedPanel === null) return;
    const timer = setTimeout(() => setMountedPanel(null), 220);
    return () => clearTimeout(timer);
    // mountedPanel 故意不进依赖：收起窗口里只需为这次置空排一次定时器
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rightPanel]);

  /** 壳里此刻渲染的内容：active 优先，收起窗口里保持原面板直到收完 */
  const shownPanel = rightPanel ?? mountedPanel;
  const isDocPanel = shownPanel === "docs" || shownPanel === "slides" || (shownPanel === "files" && filesShowsDoc);
  /**
   * 「和智能体一起做一个」（插件页）：在当前工作区（没有则 Home）新开一条任务，输入框预填一句引导，
   * 开头的 `/skill:plugin-creator` 点名内置的做插件技能（发送时由主进程展开成指令块）。
   * 草稿写进新任务槽自己的键（startTaskWithDraft）；从设置里的全屏版触发时设置页盖在主槽上，先退场才看得到新任务；
   * 右栏版触发时右栏保持开着（按会话记忆，新任务槽自己的面板状态）。
   */
  const makePluginWithAgent = useCallback(() => {
    const workspace = session.workspaces.find((w) => w.id === session.workspaceId) ?? null;
    // 从设置页签的全屏版点：先退出设置，新任务才不会落在设置页后面
    setOverlay(null);
    // 一边聊一边看插件页（用户 2026-11-05）：这条新会话拿到 id 时，右栏恢复成插件页而不是「没记过 = 关」。
    // 只带这一次；之后切会话照会话记忆（用户定：插件页不做应用级例外）
    carryPanelRef.current = { panel: "plugins", sessionId: null };
    session.startTaskWithDraft(workspace, t.plugins.makeWithAgentDraft);
  }, [session, t]);
  /** 抽屉选择器要排除的：主槽正看着的那条（它已经在中间了） */
  const mainSessionId = session.sessionId ?? session.opened?.id ?? null;
  const mainKey = `${mainSessionId ?? ""}\n${remoteChat === null ? "" : remoteChatKey(remoteChat)}`;
  claimStartNow.current = { shown: shownPanel, main: mainKey, mainLinked: remoteChat !== null };
  const claimNow = nextPanelClaim(panelClaim, shownPanel, mainKey);
  if (claimNow !== panelClaim) setPanelClaim(claimNow);
  const reviewClaim = claimOf(claimNow, "review");
  const reviewTarget = reviewPanelTargetOf(remoteChat, reviewClaim);
  const reviewBackToLocal = showsBackToLocal(remoteChat, mainSessionId, reviewClaim);
  const filesClaim = claimOf(claimNow, "files");
  const filesTarget = remoteChat ?? filesClaim;
  const remoteFilesWorkspace = cloudWorkspaceOf(remoteSnapshot, filesTarget);
  const filesBackToLocal = showsBackToLocal(remoteChat, mainSessionId, filesClaim);
  const reviewSessionState =
    reviewTarget.kind !== "remote" || remoteSnapshot === null || remoteSnapshot === "loading"
      ? null
      : (remoteSnapshot.workspaces
          .find((w) => w.host === reviewTarget.target.host && w.dir === reviewTarget.target.dir)
          ?.sessions.find((entry) => entry.id === reviewTarget.target.sessionId)?.state ?? null);
  /** 「这条任务」头一行的在跑 / 等你：与侧栏状态饼同一个推导（runStateOf，含子会话），所以要 meta */
  const mainMeta = mainSessionId === null ? undefined : session.sessions.find((meta) => meta.id === mainSessionId);
  /** 右栏只读视图里的引用卡放进哪：主区此刻是一条能写的本机对话才收 */
  const mainQuoteDestination = useMemo<QuoteDestination>(() => {
    const refusal = mainQuoteRefusal(
      overlay !== null
        ? { kind: "overlay" }
        : remoteChat !== null
          ? { kind: "remote", host: remoteChat.host }
          : { kind: "local", readOnly: session.readOnly },
      t,
    );
    if (refusal !== null) return { kind: "refused", why: refusal };
    if (session.usable.length === 0) return { kind: "refused", why: t.quote.basketNoModel };
    return {
      kind: "ready",
      key: `main:${mainSessionId ?? "home"}`,
      sessionId: mainSessionId,
      title: mainMeta?.title || (chatMode ? t.sidebar.newChat : t.common.newTask),
      add: (quotes) => {
        const placed = session.addQuotes(quotes);
        requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".pane-main textarea.composer-input")?.focus());
        return placed;
      },
    };
  }, [overlay, remoteChat, session, t, mainSessionId, mainMeta?.title, chatMode]);

  /**
   * 右栏底部的应用入口（wafo 2026-09-22：设置、归档拸到右栏底部 stack，
   * 首页常驻——它们是应用入口不是会话动作）。点亮判定与互斥规则沿用侧栏
   * 底部行时代的行为：子视图互斥，设置盖着时谁也不亮。
   *
   * 点亮判定与点击落点在 `rail-subview.ts`（纯函数，带测试）：没亮 = 打开该子视图
   * 并**退出设置**——设置页里点入口以前只是在底下翻转开关，界面不动。
   */
  // 子会话不参与归档（子会话 PR4c 2.3：session.ts 的契约），角标按根会话数；聊天形态里数的是归档的聊天（侧栏那页列的就是它们）
  const archivedCount = (chatMode ? chatSessions(session.sessions) : rootSessions(session.sessions)).filter((m) => m.archived).length;
  const experimentalFeatures = settings.experimentalFeatures ?? {};
  const features = featuresKnown ? (settings.features ?? NO_FEATURES_SET) : FEATURES_UNKNOWN;
  // 「正在做」的插件草稿：agent 的 preview_plugin 扫过一个还没安装的文件夹时，按会话记下它的路径；
  // 正看着该会话就同时把右栏切到插件页（右栏版见 PluginDraftView）。这份只记在 renderer 内存里、只管「agent 预览时自动切右栏」；
  // 草稿本身是磁盘上的文件夹，用户中途离开 / 重开应用后回来的入口是插件页列表最上面的「正在做」组（主进程 plugin:drafts 扫出来）
  const [pluginDrafts, setPluginDrafts] = useState<PluginDrafts>(new Map());
  // 用户在「正在做」组里点开的草稿（优先于 agent 预览的那一条）；点返回清掉
  const [openedDraft, setOpenedDraft] = useState<PluginDraftTarget | null>(null);
  const draftContext = useRef(mainSessionId);
  draftContext.current = mainSessionId;
  useEffect(
    () =>
      api.agent.onEvent((event) => {
        if (event.type !== "pluginDraft") return;
        setPluginDrafts((drafts) => putDraft(drafts, event.sessionId, event.path));
        if (shouldOpenDraft({ eventSessionId: event.sessionId, viewedSessionId: draftContext.current })) {
          setOpenedDraft(null); // 新预览优先于早先点开、后来切走的那份
          setRightPanel("plugins");
        }
      }),
    [],
  );
  // 「在右栏打开这个插件」：右栏打开插件页，选中那个插件；`board` 为真直接进它的看板视图
  // （设置页全屏版详情里点「打开看板」），否则停在详情（装好之后）
  const [pluginOpenRequest, setPluginOpenRequest] = useState<PluginOpenRequest | null>(null);
  const openPlugin = useCallback(
    (name: string, board: boolean) => {
      setPluginOpenRequest((previous) => ({ name, nonce: (previous?.nonce ?? 0) + 1, board }));
      // 要看的是已装的这个插件：这条会话若正挂着草稿视图，先让位给它
      if (mainSessionId !== null) setPluginDrafts((drafts) => dropDraft(drafts, mainSessionId));
      setOpenedDraft(null);
      setRightPanel("plugins");
    },
    [mainSessionId],
  );
  const handlePluginOpenHandled = useCallback(() => setPluginOpenRequest(null), []);
  /**
   * agent 的 install_plugin 装上了插件、或用户点了对话里那一行的「安装」，而且是**正看着的这条会话**里装的：
   * 右栏打开插件页、选中它停在详情（要看看板再点「打开看板」）。别的会话里装的不抢右栏。
   */
  const openPluginRef = useRef(openPlugin);
  openPluginRef.current = openPlugin;
  const viewedForInstallRef = useRef(mainSessionId);
  viewedForInstallRef.current = mainSessionId;
  useEffect(
    () =>
      api.agent.onEvent((event) => {
        if (event.type !== "pluginsChanged" || event.installed === undefined) return;
        if (event.installed.sessionId !== viewedForInstallRef.current) return;
        openPluginRef.current(event.installed.name, false);
      }),
    [],
  );
  /**
   * 子智能体档案变了（聊天里的 create_sub_agent / update_sub_agent，或面板里的新建 / 改 / 删）：重读那座星系。
   * 新建或从聊天里要求改形象的还要把右栏「星系设计」弹出来停在这颗行星上：新建让用户定轨道与质量，改形象让用户挑候选。
   * 聊天里来的只在正看着那条会话时弹（别的会话里做的不抢右栏）；面板里建的面板本来就开着，落到新行星那一页。
   * 只在编排形态弹——单智能体形态没有星系设计入口。
   */
  const subAgentViewRef = useRef({ sessionId: mainSessionId, orchestrate });
  subAgentViewRef.current = { sessionId: mainSessionId, orchestrate };
  useEffect(
    () =>
      api.agent.onEvent((event) => {
        if (event.type !== "subAgentsChanged") return;
        void reloadAfterSubAgentChange(event.workspaceId).then(() => {
          if ((event.action !== "created" && event.action !== "avatar") || !subAgentViewRef.current.orchestrate) return;
          if (event.source === "chat" && event.sessionId !== subAgentViewRef.current.sessionId) return;
          setOverlay(null);
          setGalaxyTarget(event.workspaceId);
          setDesignerFocus((prev) => ({ kind: "planet", id: event.subAgentId, nonce: (prev?.nonce ?? 0) + 1 }));
          setRightPanel("galaxy");
        });
      }),
    [],
  );
  const leavePluginDraft = useCallback(() => {
    setOpenedDraft(null);
    if (mainSessionId !== null) setPluginDrafts((drafts) => dropDraft(drafts, mainSessionId));
  }, [mainSessionId]);
  /** 「正在做」组里点一行：右栏打开插件页，进该草稿的长页（设置里的全屏版点时先退出设置） */
  const openPluginDraft = useCallback((draft: PluginDraftTarget) => {
    setOverlay(null);
    setOpenedDraft(draft);
    setRightPanel("plugins");
  }, []);
  /**
   * 「正在做」组里的「回到对话」：退出设置、打开做这个插件的那条会话，右栏直接是这份草稿的「正在做」长页
   * （用户回去就是要接着做它）：草稿写进那条会话的 pluginDrafts，右栏一次性带上插件页（carry 只带这一次，
   * 之后切走切回照那条会话自己的面板记忆）。已经在看那条会话时没有「切到」，直接开右栏。
   */
  const openDraftSession = useCallback(
    (sessionId: string, draftPath: string) => {
      setOverlay(null);
      setOpenedDraft(null);
      setPluginDrafts((drafts) => putDraft(drafts, sessionId, draftPath));
      if (sessionId === mainSessionId) {
        setRightPanel("plugins");
        return;
      }
      carryPanelRef.current = { panel: "plugins", sessionId };
      void session.openSession(sessionId);
    },
    [session, mainSessionId],
  );
  // 对话里看板结果的「展开」：已装的插件进右栏插件页的看板视图，草稿进草稿的长页
  const sessionWorkspaceId = session.workspaceId;
  useEffect(
    () =>
      onOpenPluginBoardRequest((request) => {
        if (request.draftPath !== null) openPluginDraft({ path: request.draftPath, workspaceId: sessionWorkspaceId });
        else openPlugin(request.plugin, true);
      }),
    [openPlugin, openPluginDraft, sessionWorkspaceId],
  );
  const sessionDraft = draftOf(pluginDrafts, mainSessionId);
  const shownDraft: PluginDraftTarget | null =
    openedDraft ?? (sessionDraft === null ? null : { path: sessionDraft, workspaceId: session.workspaceId });
  const shownSettingsTab = settingsTab;
  // 记忆库住在设置的页签里：打开那个页签才算一次
  useEffect(() => {
    if (overlay === "settings" && shownSettingsTab === "memory") countPanel("memory");
  }, [overlay, shownSettingsTab, countPanel]);
  useEffect(() => {
    if (overlay === "board") countPanel("board");
    if (overlay === "settings") countPanel("settings");
  }, [overlay, countPanel]);
  useEffect(() => {
    if (showArchived) countPanel("archived");
  }, [showArchived, countPanel]);
  // 自动化：数据钩子 App 持有一份，右栏面板与对话里的卡片共用
  const automations = useAutomations();
  const [automationFocus, setAutomationFocus] = useState<{ id: string; nonce: number } | null>(null);
  const automationOn = featureOn(settings, "automation");
  const openAutomationPanel = useCallback((automationId?: string): void => {
    if (!automationOn) return;
    setRightPanel("automation");
    if (automationId !== undefined) setAutomationFocus((current) => ({ id: automationId, nonce: (current?.nonce ?? 0) + 1 }));
  }, [automationOn]);

  // ── 右栏路径：恢复 / 写穿 / 落盘（right-panel-memory.ts；说明见上方 panelMemoryRef）──────────
  const sessionsRef = useRef(session.sessions);
  sessionsRef.current = session.sessions;
  /** 面板换了：上一个面板报的第二层作废（面板自己挂上后会报新的） */
  useEffect(() => {
    setRailPath((current) => (current.panel === rightPanel ? current : pathOf(recallEntry(panelMemoryRef.current, railCtx.owner), rightPanel)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- owner 只在切会话时变，那一拍由下面「按会话恢复」整批设好
  }, [rightPanel]);
  // 点开的草稿是插件面板的第二层：换到别的面板**不放下**它（放下就等于「关了」，切回来只剩列表）；
  // 关草稿走 leavePluginDraft，由写穿把记忆里 subs.plugins.draft 清掉。切会话时按那条会话的记忆重设（见下）
  // 切主槽会话：恢复目标会话记着的路径（没记过 = 关着）。面板、页签、第二层、子会话面板的层、
  // 草稿在同一批里设好；epoch +1 让面板内容重挂。一次性信号（审查定位、记忆页签、「/ + 空格」选取态）
  // 都属于离开的那条会话，不带过去——否则重挂后会拿着旧会话的路径去定位
  useEffect(() => {
    const previous = panelMainIdRef.current;
    panelMainIdRef.current = mainOpenId;
    if (previous === mainOpenId) return;
    const target = mainOpenId === "" ? null : mainOpenId;
    let recalled: PanelEntry = recallEntry(panelMemoryRef.current, target);
    const carry = carryPanelRef.current;
    if (carry !== null && target !== null && (carry.sessionId === null ? !hasEntry(panelMemoryRef.current, target) : carry.sessionId === target)) {
      recalled = withPanelRoot(recalled, carry.panel);
      carryPanelRef.current = null;
    }
    // 从首页发第一句：开着的是文档 / 演示文稿面板就留着（panelFromHome）
    const keepFromHome = panelFromHome(panelMemoryRef.current, previous, target, rightPanel);
    if (keepFromHome !== null) {
      recalled = withPanelRoot(recalled, keepFromHome);
    }
    const nextTab = taskTabOf(recalled);
    // 星系设计是工作区级的面板、不进会话记忆：开着时目标会话没记过别的面板，就留着它（跟到新工作区由下面的效果做）
    const nextPanel = keepDesignerAcrossSessions(rightPanel, recalled.panel);
    // 恢复出来的面板不是用户打开的：面板打开次数不记它（见下方 countPanel 的效果）
    if (nextPanel !== rightPanel || nextTab !== taskTab) panelRestoredRef.current = true;
    const children = new Set(target === null ? [] : childSessions(sessionsRef.current, target).map((meta) => meta.id));
    // 子会话层 / 草稿是各自面板的第二层：不论恢复出来开着哪个面板，都按记忆接回（切到别的面板不算关）
    const nav = resolveSubSessionsSub(subOf(recalled, "subsessions"), children);
    // 面板取 nextPanel：星系设计是工作区级，目标会话没记过别的面板时留着它
    setRightPanel(nextPanel);
    setTaskTab(nextTab);
    setRailPath(pathOf(recalled));
    setOpenedDraft(subOf(recalled, "plugins")?.draft ?? null);
    setSubSessionsNav(nav === undefined ? SUB_SESSIONS_LIST : openSubSession(nav.sessionId));
    setReviewFocus(null);
    setMemoryFocus(null);
    setTokenPickerOn(false);
    tokenPickAnchorRef.current = null;
    setRailCtx((current) => ({ owner: target, epoch: current.epoch + 1 }));
  }, [mainOpenId, rightPanel, taskTab]);

  // 写穿：右栏路径一变就记进这条会话的记忆（不等切走那一拍——切会话时离开的会话已经是最新）
  const memoryLoadedRef = useRef(false);
  const [memoryLoaded, setMemoryLoaded] = useState(false);
  const saveTimerRef = useRef<number | null>(null);
  const flushMemory = useCallback((): void => {
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    if (!memoryLoadedRef.current) return; // 旧记忆还没读回来：现在写会把它覆盖掉
    void api.rightPanelMemory.save(toMemoryFile(panelMemoryRef.current)).catch(() => undefined);
  }, []);
  /** 防抖 1 秒落盘：连着点几下面板只写一次；失败就算了（便利功能，不值得打扰用户） */
  const scheduleMemorySave = useCallback((): void => {
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(flushMemory, 1000);
  }, [flushMemory]);
  const openedSubSessionId = subSessionsNav.kind === "session" ? subSessionsNav.sessionId : null;
  useEffect(() => {
    if (railCtx.owner === null) return;
    const entry = composeEntry({ rightPanel, path: railPath, openedDraft, subSessionId: openedSubSessionId, taskTab }, panelMemoryRef.current.get(railCtx.owner));
    const next = rememberEntry(panelMemoryRef.current, railCtx.owner, entry);
    if (next === panelMemoryRef.current) return;
    panelMemoryRef.current = next;
    scheduleMemorySave();
  }, [railCtx.owner, rightPanel, railPath, openedDraft, openedSubSessionId, taskTab, scheduleMemorySave]);
  // 启动读一次上次的记忆；读回来之前本次运行已记下的（极少）压在上面
  useEffect(() => {
    let cancelled = false;
    void api.rightPanelMemory
      .load()
      .catch(() => null)
      .then((file) => {
        if (cancelled) return;
        const hadCurrent = panelMemoryRef.current.size > 0;
        panelMemoryRef.current = mergeLoaded(parseMemoryFile(file), panelMemoryRef.current);
        memoryLoadedRef.current = true;
        setMemoryLoaded(true);
        if (hadCurrent) scheduleMemorySave();
      });
    const onUnload = (): void => flushMemory();
    window.addEventListener("beforeunload", onUnload);
    return () => {
      cancelled = true;
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [flushMemory, scheduleMemorySave]);
  // 会话被删：顺手清掉它的条目。列表为空（还没读回 / 读失败）时不清——否则一次失败会抹掉全部记忆
  useEffect(() => {
    if (!memoryLoaded || !session.sessionsLoaded || session.sessions.length === 0) return;
    const alive = new Set(session.sessions.map((meta) => meta.id));
    if (mainOpenId !== "") alive.add(mainOpenId);
    const next = forgetMissing(panelMemoryRef.current, alive);
    if (next === panelMemoryRef.current) return;
    panelMemoryRef.current = next;
    scheduleMemorySave();
  }, [memoryLoaded, session.sessions, session.sessionsLoaded, mainOpenId, scheduleMemorySave]);
  /** 面板报上来的第二层：只收当前面板的（面板收起动画里的残余报告不算） */
  const rightPanelRef = useRef(rightPanel);
  rightPanelRef.current = rightPanel;
  const reportRailPath = useCallback((path: PanelPath): void => {
    if (path.panel !== rightPanelRef.current) return;
    setRailPath((current) => (JSON.stringify(current) === JSON.stringify(path) ? current : path));
  }, []);
  /**
   * 新手引导：全屏盖住整个窗口。只在**第一次打开**（设置读回后 onboardingSeen 不是 true）自动弹一次；
   * 看完、跳过、Esc 都写 onboardingSeen = true，之后只能从设置 › 新手引导页签打开（不改这个键）。
   */
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  /** 打开引导时从摊平后的第几页开始：自动弹出 / 「从头看」是 0，设置 › 新手引导里点某章是那章的章首页 */
  const [onboardingStart, setOnboardingStart] = useState(0);
  const onboardingAutoRef = useRef(false);
  useEffect(() => {
    if (onboardingAutoRef.current || !shouldAutoOpenOnboarding(settingsLoaded, settings)) return;
    onboardingAutoRef.current = true;
    setOnboardingOpen(true);
  }, [settingsLoaded, settings]);
  const closeOnboarding = useCallback(() => {
    setOnboardingOpen(false);
    if (settings.onboardingSeen !== true) changeSettings({ onboardingSeen: true });
  }, [settings.onboardingSeen, changeSettings]);
  /**
   * 「试试」：关掉引导与设置页。text 不是 null 就把那句话放进当前看着的会话（首页就是新任务）的输入框；
   * open 给了（文档与演示章的动作提示页）就把右栏的演示文稿面板摆好：`slides` 回到上次那份，
   * `slides-new` 新建一份空的并打开——读者还没有演示文稿时，提示里的动作也有地方做。
   */
  const tryFromOnboarding = useCallback(
    (text: string | null, open?: "slides" | "slides-new") => {
      closeOnboarding();
      setOverlay(null);
      if (text !== null) session.setDraft(text);
      if (open === "slides") setRightPanel("slides");
      if (open === "slides-new") {
        void api.docs
          .create({ sessionId: session.sessionId ?? session.opened?.id ?? null, workspaceId: session.workspaceId, kind: "slides" })
          .then((created) => requestOpenPanel({ kind: "slides", path: created.path, force: true }))
          // 建不出来（目录不可写等）：面板照开，里面的「新建」会给出真正的原因
          .catch(() => setRightPanel("slides"));
      }
    },
    [closeOnboarding, session],
  );
  const automationUi = useMemo<AutomationUi>(
    () => ({ automations: automations.automations, loaded: automations.load.kind === "ready", openPanel: openAutomationPanel, act: automations.act }),
    [automations.automations, automations.load.kind, automations.act, openAutomationPanel],
  );
  // 运行会话 id 集：按**内容**稳定——会话列表每跑完一轮都会换新数组，集合没变就别让订阅它的每条用户消息重渲染
  const runSessionKey = session.sessions
    .filter((meta) => meta.automationId !== undefined && meta.promoted !== true)
    .map((meta) => meta.id)
    .sort()
    .join("\n");
  const runSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(runSessionKey === "" ? [] : runSessionKey.split("\n")),
    [runSessionKey],
  );
  const subviewState: RailSubviewState = { overlay, showArchived };
  const applySubviewState = (next: RailSubviewState): void => {
    setOverlay(next.overlay);
    setShowArchived(next.showArchived);
  };
  /**
   * 工具栏居中那颗胶囊的内容：设置页 = 标题（只有标题）；会话页 = SessionCapsule；
   * 首页 = 不渲染。
   */
  // 编排页页头的状态与「会话」菜单读同一份运行态（只在编排首页那一支用；子会话表建一遍，整趟 O(n)）
  const orchestrateStates = orchestrate ? stateIndexOf(session) : null;
  const sessionSlot =
    overlay === "settings" || overlay === "board" ? (
      <div className="cap-sess">
        <div className="cap-sc">
          <strong className="cap-title">
            {overlay === "board" ? t.board.title : t.settings.tabs[settingsTab]}
          </strong>
        </div>
      </div>
    ) : orchestrateStates !== null ? (
      // 编排：页头永远是「主智能体头像 + 工作区名 + 状态」；对话页在后面接次级的「› 会话标题」（可改名），不露会话 id。
      // 正文与页头同一个判定（inSession）：New Task 页才有星系，对话页没有——不会出现「页头在对话里、正文是星系」的混合态
      (() => {
        const inSession = !(mainOpenId === "" && session.opened === null);
        // 刚发出、meta 还没落盘的新会话：找不到 meta 时用本槽的工作区（发送就是按它发的），不能退成「星际空间」——
        // 那会让页头在一瞬间说错这是谁（2026-11-24 CDP 取证抓到：agent 卡住时页头显示「星际空间 › 新任务」）
        const wsId = inSession ? (mainOpenMeta?.workspaceId ?? session.workspaceId) : session.workspaceId;
        const state = orchestrateStates.state;
        return (
          <WorkspaceCapsule
            workspaceId={wsId}
            name={session.workspaces.find((item) => item.id === wsId)?.name ?? t.agents.home}
            status={headerStatusOf(scopeSummary(session.sessions, wsId, orchestrateStates, mainOpenId === "" ? null : mainOpenId))}
            task={
              inSession
                ? // 主智能体的常驻对话：页头写「主智能体名 › 常驻对话」（它是这个智能体的那一条，不是某件事；不给改名）
                  mainOpenId !== "" && mainSessionOf(session.sessions, wsId, settings.orchestraMain)?.id === mainOpenId
                  ? { title: t.orchestra.mainSession }
                  : { title: capsuleTitle, onRename: mainOpenId === "" ? undefined : (title) => session.renameSession(mainOpenId, title) }
                : null
            }
            recent={scopeRecent(session.sessions, wsId, state)}
            now={Date.now()}
            onOpenSession={(id) => void session.openSession(id)}
            onSeeAll={() => changeSettings({ appMode: "agent" })}
            onOpenHome={() => {
              // 页头名字 = 回这个主智能体的 New Task 页（同侧栏点这一行）
              setOverlay(null);
              const workspace = session.workspaces.find((item) => item.id === wsId);
              if (workspace === undefined) session.newTask();
              else session.newTaskIn(workspace);
            }}
          />
        );
      })()
    ) : remoteChat !== null ? (
      // 不给改名：标题是互联电脑上的
      (() => {
        const capsule = remoteCapsuleOf(remoteChat, t);
        const linked = linkedRefOfTarget(remoteChat);
        return <SessionCapsule title={capsule.title} kind={remoteSessionKindOf(remoteChat)} crumb={null} titleTip={capsule.tip} drag={linked === null ? undefined : linkedDrag(linked)} />;
      })()
    ) : mainOpenId === "" && session.opened === null ? null : (
      <SessionCapsule
        title={capsuleTitle}
        kind={viewingChat ? "chat" : "agent"}
        drag={mainOpenId === "" ? undefined : taskDrag({ id: mainOpenId, title: mainOpenMeta?.title ?? "" })}
        onRename={mainOpenId === "" ? undefined : (title) => session.renameSession(mainOpenId, title)}
        crumb={
          capsuleParentId !== undefined
            ? {
                title: session.sessions.find((meta) => meta.id === capsuleParentId)?.title ?? "",
                onClick: () => void session.openSession(capsuleParentId),
              }
            : null
        }
      />
    );

  /**
   * 编排入口页的二选一（ChatView 的 entry）：上次的选择与常驻对话指针都按工作区记在设置里（原子写、重启 / 刷新都在），
   * 不写会话 meta。指针指向的会话在列表里但已不算数（归档 / 移走）= 丢了，发送时重建；不在列表里交给磁盘判。
   */
  const entryOf = (workspaceId: string) => {
    const pointer = settings.orchestraMain?.[workspaceId] ?? null;
    const listedMeta = pointer === null ? undefined : session.sessions.find((meta) => meta.id === pointer);
    return {
      choice: settings.orchestraEntry?.[workspaceId] ?? ORCHESTRA_ENTRY_DEFAULT,
      onChoice: (choice: OrchestraEntry) => changeSettings({ orchestraEntry: { [workspaceId]: choice } }),
      pointer,
      pointerStale: listedMeta !== undefined && mainSessionOf(session.sessions, workspaceId, settings.orchestraMain) === null,
      onMainCreated: (id: string) => changeSettings({ orchestraMain: { [workspaceId]: id } }),
    };
  };

  // 星系上能点的东西各去哪（New Task 页的大星系与右栏星系图共用；单智能体形态不提供，首页星系只是图）
  const galaxyActions: GalaxyActions | null = orchestrate
    ? {
        openSession: (id) => {
          setOverlay(null);
          void session.openSession(id);
        },
        openPlanet: (workspaceId, planetId) => {
          setOverlay(null);
          setGalaxyTarget(workspaceId);
          setDesignerFocus((prev) => ({ kind: "planet", id: planetId, nonce: (prev?.nonce ?? 0) + 1 }));
          setRightPanel("galaxy");
        },
        openStar: (workspaceId) => {
          setOverlay(null);
          setGalaxyTarget(workspaceId);
          setDesignerFocus((prev) => ({ kind: "star", nonce: (prev?.nonce ?? 0) + 1 }));
          setRightPanel("galaxy");
        },
        openTree: () => {
          setOverlay(null);
          changeSettings({ orchestraView: "tree" });
          setRightPanel("orchestra");
        },
      }
    : null;

  const railEntries: RailEntry[] = [
    {
      id: "archived",
      icon: FEATURE_ICON.archived,
      label: t.app.archivedEntry(archivedCount),
      lit: archivedEntryLit(subviewState),
      onClick: () => applySubviewState(toggleArchivedEntry(subviewState)),
    },
    {
      // 受管浏览器是独立的沙盒窗口（不占右栏面板位）：点了就打开或聚焦它，没有「亮」的状态。
      // 它是 agent 的工具，这个入口给用户提前登录、看一眼 agent 停在哪
      id: "browser",
      icon: FEATURE_ICON.browser,
      label: t.rail.browser,
      lit: false,
      onClick: () => {
        countPanel("browser");
        api.browser.open().catch((cause: unknown) => console.error("[browser] 打开沙盒窗口失败", cause));
      },
    },
    {
      // 全局周看板：占满主区域（同设置、记忆库），再点一下或 Esc 退出
      id: "board" as const,
      icon: FEATURE_ICON.board,
      label: t.rail.board,
      lit: overlay === "board",
      onClick: () => setOverlay(overlay === "board" ? null : "board"),
    },
    {
      id: "settings",
      icon: FEATURE_ICON.settings,
      label: t.common.settings,
      lit: overlay === "settings",
      onClick: () => setOverlay(overlay === "settings" ? null : "settings"),
    },
  ];

  return (
    <LocaleContext.Provider value={locale}>
    <MainQuoteDestinationContext.Provider value={mainQuoteDestination}>
    <RemoteRefsContext.Provider value={remoteRefs}>
    <DocPaperContext.Provider value={docPaper}>
    <ExperimentalFeaturesContext.Provider value={experimentalFeatures}>
    <FeaturesContext.Provider value={features}>
    <ProcessViewContext.Provider value={settings.processView ?? "chapters"}>
    <ChatImageSizeContext.Provider value={chatImageSize}>
    <AutomationContext.Provider value={automationUi}>
    <AutomationRunSessionsContext.Provider value={runSessionIds}>
    <PastedTextCollapseContext.Provider value={settings.collapsePastedText ?? true}>
    <CitationOpenContext.Provider value={openCitation}>
    <GalaxyActionsContext.Provider value={galaxyActions}>
    <GalaxyTiltContext.Provider value={galaxyTiltOf(settings)}>
    <GalaxyTiltSetterContext.Provider value={setGalaxyTilt}>
    <GalaxyViewContext.Provider value={galaxyView}>
    <ToolbarPanelSlotContext.Provider value={panelSlot}>
    <div className="app-shell">
      <div className="layer">
        <Toolbar
          platform={api.platform === "darwin" ? "darwin" : "other"}
          sidebarCollapsed={sidebarCollapsed}
          sidebarWidth={sidebarWidth}
          onToggleSidebar={() => setSidebarCollapsed((collapsed) => !collapsed)}
          onNewTask={startNewTaskFromTools}
          windowWidth={windowWidth}
          panelOpen={rightPanel !== null}
          panelWidth={panelRenderedWidth}
          narrow={docPanelOpen ? panelOverlay : narrow || panelOverlay}
          paper={paperMode}
          sessionSlot={sessionSlot}
          onPanelSlot={setPanelSlot}
          onToggleDrawer={() => setRightPanel(rightPanel === null ? "drawer" : null)}
          focus={focus.control}
        />
        <Sidebar
          session={session}
          remoteChat={{
            activeId: remoteChat?.sessionId ?? null,
            onOpen: openRemoteSession,
            // 点了本地会话行：远程会话收起——点的就是远程会话之前开着的那条时 mainOpenId 不变、收起远程视图的 effect 不跑
            onClose: () => setRemoteChat(null),
            onTitle: remoteTitleChanged,
            teammatesShown: rightPanel === "teammates" && teammatesTarget !== null ? { host: teammatesTarget.host, workspaceId: teammatesTarget.workspaceId } : null,
            onOpenTeammates: (host, workspaceId, tab) => openTeammates({ host, workspaceId, ...(tab === undefined ? {} : { tab }) }),
          }}
          remote={{ snapshot: listedSnapshot, slow: remoteSlow, set: setRemoteSnapshot }}
          onOpenCloudSettings={() => {
            setSettingsTab("cloud");
            setOverlay("settings");
          }}
          interconnectLayout={sidebarInterconnectOf(settings)}
          overlay={overlay}
          settingsTab={settingsTab}
          onSettingsTab={setSettingsTab}
          onOverlay={setOverlay}
          showArchived={showArchived}
          onShowArchived={setShowArchived}
          width={sidebarWidth}
          unread={new Set(unreadSessions.map((meta) => meta.id))}
          onWidthChange={setSidebarWidth}
          onWidthCommit={(width) => {
            setSidebarWidth(width);
            changeSettings({ sidebarWidth: width });
          }}
          ageDays={settings.sidebarAgeDays ?? null}
          onAgeDaysChange={(sidebarAgeDays) => changeSettings({ sidebarAgeDays })}
          usagePet={settings.usagePet}
          onUsagePetChange={(usagePet) => changeSettings({ usagePet })}
          usageSay={focus.say}
          usageCard={focus.card}
          appMode={appMode}
          onAppMode={changeAppMode}
          onChatToTask={chatToTask}
          chatHandoff={{ blockedOf: chatHandoffBlockedOf, start: startChatHandoff }}
          collapsed={sidebarCollapsed}
          onCollapsedChange={setSidebarCollapsed}
          newTaskSignal={newTaskSignal}
          filesView={focus.filesView}
          onBrowseWorkspace={focus.browseWorkspace}
          onDesignGalaxy={toggleGalaxyDesigner}
          designingWorkspaceId={rightPanel === "galaxy" ? galaxyTarget : null}
          onExitBrowse={focus.exitBrowse}
          onStartFocusHere={focus.startAt}
          onOpenFile={focus.openFile}
        />

        <main
          ref={paneRef}
          className="pane"
          data-layout={paperMode ? "paper" : "chat"}
          // 布局 B：对话栏宽由设置注入（CSS 只读变量；默认值仍是 paper-layout.ts 的 340）
          style={
            paperMode
              ? ({ "--paper-chat-w": paperChatCss } as React.CSSProperties)
              : undefined
          }
        >
          <div className="pane-main" ref={chatRef}>
            {/* 稿件区 ↔ 对话栏的拆分条：布局 B 才有（对话在右，拖它改对话栏宽）。
                绝对定位骑在对话卡片左缘的竖线上，不吃对话栏的 7px */}
            {paperMode && (
              <SplitHandle
                orientation="vertical"
                className="paper-chat-handle"
                label={t.paper.chatHandle}
                onDragStart={() => {
                  const now = measureChat();
                  paperChatDragFrom.current = { width: now.chat, pane: now.pane };
                }}
                onDrag={(delta) =>
                  setPaperChatWidth(
                    clampChat(paperChatDragFrom.current.width - delta, paperChatDragFrom.current.pane),
                  )
                }
                onDragEnd={(delta) =>
                  commitPaperChatWidth(
                    paperChatDragFrom.current.width - delta,
                    paperChatDragFrom.current.pane,
                  )
                }
                onStep={(delta) => {
                  const now = measureChat();
                  commitPaperChatWidth(now.chat - delta, now.pane);
                }}
                onEdge={(edge) => {
                  const now = measureChat();
                  commitPaperChatWidth(
                    edge === "min" ? PAPER_CHAT_WIDTH_RANGE.min : Number.MAX_SAFE_INTEGER,
                    now.pane,
                  );
                }}
                onReset={() => {
                  const now = measureChat();
                  commitPaperChatWidth(PAPER_CHAT_WIDTH, now.pane);
                }}
              />
            )}
            {/* 主槽内的弹出宿主（完成提醒卡 / 铃铛清单）：卡片属于内容面这一层，
                与主槽边框隔一条血线；右栏面板开着时停在主槽这一侧 */}
            <div className="pane-pop-host" ref={setPopHost} />
            {overlay === "board" ? (
              <BoardWeekView
                days={settings.boardDays ?? BOARD_DAYS_DEFAULT}
                onDaysChange={(boardDays) => changeSettings({ boardDays })}
                onOpenSession={(id) => {
                  setOverlay(null);
                  void session.openSession(id);
                }}
              />
            ) : overlay === "settings" ? (
              <AskOrbitaContext.Provider value={askReporter}>
              <AskOrbitaActionsContext.Provider value={{ enabled: askAvailability(session.usable.length).enabled, ask: askOrbita, addProvider: openProvidersTab }}>
              <RunInTerminalContext.Provider value={terminalOn ? runCommandInTerminal : null}>
              <RemoteConfigUnreadableContext.Provider value={remoteSnapshot !== null && remoteSnapshot !== "loading" && remoteSnapshot.configUnreadable === true}>
              <SettingsView
                tab={settingsTab}
                settings={settings}
                providers={providers}
                starredModels={settings.starredModels ?? []}
                onToggleStarModel={toggleStarModel}
                onSettingsChange={changeSettings}
                onProvidersChange={refresh}
                onImported={() => {
                  engine.refreshSessions();
                  engine.refreshWorkspaces();
                }}
                workspaces={session.workspaces}
                plugins={{
                  currentWorkspaceId: session.workspaceId,
                  onMakeWithAgent: makePluginWithAgent,
                  // 从设置页签点「打开看板」：退出设置，回到对话，右栏开这个插件的看板视图
                  onOpenBoard: (name) => {
                    setOverlay(null);
                    openPlugin(name, true);
                  },
                  onOpenDraft: openPluginDraft,
                  onOpenSession: openDraftSession,
                }}
                onTab={setSettingsTab}
                onOpenOnboarding={(startAt) => {
                  setOnboardingStart(startAt);
                  setOnboardingOpen(true);
                }}
                onJumpToMemorySource={jumpToMemorySource}
                onCollapseRail={rightPanel === null ? null : () => setRightPanel(null)}
                onRepairLatex={async (item) => {
                  // LaTeX 面板的「让 agent 装/修」：开一条新任务，把修复指令直接发出去。
                  // **不再**「newTask 后等 400ms 再 submit」：新任务的会话 id 在首条消息提交时
                  // 才现造，reset 之后 sessionId 恒为 null——旧写法要么不发，要么把消息发进
                  // 还没 reset 掉的上一条会话（2026-11-27 Windows 实测确认）。
                  setOverlay(null);
                  setSidebarCollapsed(false);
                  const ok = await session.startTaskAndSend(null, t.latexSettings.repairPrompt(item));
                  return { ok };
                }}
              />
              </RemoteConfigUnreadableContext.Provider>
              </RunInTerminalContext.Provider>
              </AskOrbitaActionsContext.Provider>
              </AskOrbitaContext.Provider>
            ) : remoteChat !== null ? (
              <RemoteFileOpenContext.Provider value={remoteFileOpenerOf(remoteChat)}>
              <RemoteChat
                key={remoteChatKey(remoteChat)}
                base={session}
                target={remoteChat}
                onCreated={() => setRemoteChat((current) => (current === null ? null : { ...current, isNew: false }))}
                onOpenCloudSettings={() => {
                  setSettingsTab("cloud");
                  setOverlay("settings");
                }}
                onOpenProviders={openProvidersTab}
                notes={remoteChatNotes(remoteChat)}
                comments={commentsOf(remoteChat, "main")}
                starredModels={settings.starredModels ?? []}
                onToggleStarModel={toggleStarModel}
              />
              </RemoteFileOpenContext.Provider>
            ) : (
              <LocalComments
                meta={mainMeta}
                metas={session.sessions}
                snapshot={remoteSnapshot}
                transcript={session.transcript}
                onHandToAgent={session.readOnly ? null : handToMainAgent}
              >
                {(comments) => (
                  <>
                    {comments.wrap(
                      <ChatView
                        session={session}
                        providersError={providersError}
                        orchestrate={orchestrate}
                        chat={chatMode}
                        footerSheet={
                          viewingChat && handoffOpen ? (
                            <ChatHandoffSheet
                              target={handoffView}
                              busy={handoffBusy}
                              ready={handoffAnchor !== null}
                              onConfirm={(extra, keepLocal) => void confirmHandoff(extra, keepLocal)}
                              onCancel={() => setHandoffOpen(false)}
                            />
                          ) : undefined
                        }
                        handoffMarks={handoffMarks}
                        entry={orchestrate && session.workspaceId !== null ? entryOf(session.workspaceId) : undefined}
                        onOpenVoiceSettings={openVoiceTab}
                        bareHeader
                        onOpenReviewAt={openReviewAt}
                        excerptJump={excerptJump}
                        onExcerptSaved={bumpExcerpts}
                        onOpenSubSession={openSubSessionInPanel}
                        {...(subSessionsOn ? { onOpenSubSessionsList: openSubSessionsList } : {})}
                        litSubSessionId={litSubSessionId}
                        starredModels={settings.starredModels ?? []}
                        onToggleStarModel={toggleStarModel}
                        onOpenProviders={openProvidersTab}
                        scrollToEnd
                        scrollToEndHotkey
                        onSlashSpace={openTokenPicker}
                        tokenPickResult={tokenPickResult}
                        intentNewSessionDefault={effectiveIntentSettings(settings.intent).newSessionOn}
                        onOpenIntentPanel={openIntentPanel}
                        onOpenMemoryReview={openMemoryReview}
                        onOpenContextPanel={openContextPanel}
                        onOpenSideChat={openInSideChat}
                        intentOpenableIds={intentOpenableIds}
                        onOpenCloudSession={openRemoteSession}
                        onOpenLinkedSession={openLinkedSession}
                        onOpenQuotedSession={openQuotedSession}
                      />,
                    )}
                    {/* 「状态」卡（设置 › 布局里的开关）：浮在对话区右上角。聊天没有它讲的那些事（子会话、终端、自动化），只出评论那一行 */}
                    {chatStatusOn && overlay === null && mainSessionId !== null && !viewingChat && (
                      <ChatStatus
                        key={mainSessionId}
                        session={session}
                        engine={engine}
                        sessionId={mainSessionId}
                        entry={engine.states.get(mainSessionId) ?? EMPTY_ENTRY}
                        working={mainMeta !== undefined && (runStateOf(session, mainMeta) === "running" || runStateOf(session, mainMeta) === "waiting")}
                        onOpenSubSession={openSubSessionInPanel}
                        onOpenTerminal={(terminalId) => {
                          setPendingTerminal(terminalId);
                          setRightPanel("terminal");
                        }}
                        onOpenAutomation={openAutomationPanel}
                        onOpenMemory={openMemoryReview}
                        onOpenAbilities={() => setRightPanel("plugins")}
                        comments={comments.status}
                      />
                    )}
                    {chatStatusOn && overlay === null && mainSessionId !== null && viewingChat && comments.status !== null && (
                      <CommentStatusCard key={mainSessionId} status={comments.status} />
                    )}
                  </>
                )}
              </LocalComments>
            )}
          </div>
          {/* 右侧面板壳：三菜单共用的常驻分栏。展开/收起/切换只有一条动画路径 */}
          <RightPanelSlot
            open={rightPanel !== null}
            width={isDocPanel ? docPanelWidth : panelWidth}
            {...(isDocPanel ? { resolveLayout: docPanelLayout } : {})}
            narrow={narrow}
            fill={paperMode}
            onOverlay={setPanelOverlay}
            onTight={setPanelTight}
            onWidthChange={isDocPanel ? setDocPanelWidth : setPanelWidth}
            onWidthCommit={(width) =>
              changeSettings(isDocPanel ? { docPanelWidth: width } : { rightPanelWidth: width })
            }
            onRenderedWidth={setPanelRenderedWidth}
          >
            {/* 收起动画期间保持原内容；切换时 key 变化触发 120ms 内容淡入 */}
            <div
              key={shownPanel ?? "closed"}
              style={{
                height: "100%",
                animation: "right-panel-fade 120ms var(--ease-out-quint)",
              }}
            >
              {/* 带第二层的面板：key 带上「属于哪条会话 + 第几次恢复」，切会话必定重挂，状态只从记忆里来
                  （不会把上一条会话停的那一层原样带过去）；淡入动画仍只跟面板种类走。
                  文件 / 终端 / 辅助对话不重挂（它们的状态本就全局共用或另有清理） */}
              <Fragment key={hasSubLayer(shownPanel) ? `${railCtx.owner ?? ""}#${railCtx.epoch}` : "-"}>
              {shownPanel === "review" && reviewTarget.kind === "remote" ? (
                <RemoteReviewPanel
                  key={`${reviewTarget.target.host}:${reviewTarget.target.dir}`}
                  target={reviewTarget.target}
                  sessionState={reviewSessionState}
                  {...(reviewBackToLocal ? { onShowLocal: () => setPanelClaim(releasePanelClaim) } : {})}
                />
              ) : shownPanel === "files" && remoteFilesWorkspace !== null && filesTarget !== null ? (
                // 互联电脑上的会话：文件面板是那个共享工作区的文件（主文件夹 + 附加文件夹），附加 / 移除也在这里
                <RemoteFilesPanel
                  key={`${remoteFilesWorkspace.host}:${remoteFilesWorkspace.dir}`}
                  workspace={remoteFilesWorkspace}
                  sessionState={remoteFilesWorkspace.sessions.find((item) => item.id === filesTarget.sessionId)?.state ?? null}
                  teammate={filesTarget.notMine !== undefined}
                  onShowLocal={filesBackToLocal ? () => setPanelClaim(releasePanelClaim) : null}
                  openRequest={remoteFileOpen}
                  onOpenHandled={() => setRemoteFileOpen(null)}
                  onChanged={() => void api.remote.list().then(setRemoteSnapshot)}
                />
              ) : remoteChat !== null &&
              (shownPanel === "files" || shownPanel === "review" || shownPanel === "context" || shownPanel === "docs" || shownPanel === "slides") ? (
                // 文档 / 幻灯片面板同理：读的是本机会话的文件（远程会话里点开的产物也会请求它们），这里不给看
                <RemoteLocalPanelNote host={remoteChat.host} kind={shownPanel} mirror={remoteChat.mirror} />
              ) : shownPanel === "files" ? (
                <FilesPanel
                session={session}
                chat={chatMode}
                escapeRef={filesEscapeRef}
                citeFocus={citeFocus}
                focusWorkspaceId={focusFilesView?.workspaceId ?? null}
                focusDone={focus.status.kind === "done"}
                fileOpen={fileOpenRequest}
                {...(terminalOn ? { onRunInTerminal: runInTerminal } : {})}
                onPackageInstalled={() => setLatexInstallNotice(true)}
                onCompileRun={() => setLatexInstallNotice(false)}
                installNotice={latexInstallNotice}
                paperLayout={paperMode}
                settings={settings}
                onSettingsChange={changeSettings}
                onPaperSplit={setPaperSplit}
                autoSplit={autoSplit}
                {...(paperOn ? { onTogglePaperLayout: togglePaperLayout } : {})}
                onPaperReady={setPaperReady}
                onDocShown={setFilesShowsDoc}
              />
              ) : shownPanel === "docs" || shownPanel === "slides" ? (
                <DocsPanel
                  kind={shownPanel === "docs" ? "doc" : "slides"}
                  sessionId={session.sessionId ?? session.opened?.id ?? null}
                  workspaceId={session.workspaceId}
                  onQuote={session.addQuote}
                  onOpenFiles={openFilesPanel}
                  onOpenInFiles={focus.openFile}
                  openRequest={shownPanel === "slides" ? docOpenRequest : null}
                />
              ) : shownPanel === "review" ? (
                <ReviewPanel
                  sessionId={session.sessionId ?? session.opened?.id ?? null}
                  workspaceId={session.workspaceId}
                  focus={reviewFocus}
                  revision={`${session.fileTurns.length}:${session.reverts.length}:${session.undos.length}:${session.phase}`}
                  cwd={session.cwd}
                  excerptRevision={excerptRevision}
                  onJumpExcerpt={openExcerpt}
                  onOpenInFiles={focus.openFile}
                  memoryFocus={memoryFocus}
                  {...(livePath.panel === "review" && livePath.sub !== undefined ? { sub: livePath.sub } : {})}
                  onSubChange={(sub) => reportRailPath({ panel: "review", ...(sub === undefined ? {} : { sub }) })}
                />
              ) : shownPanel === "automation" ? (
                <AutomationPanel
                  state={automations}
                  workspaceId={session.workspaceId}
                  workspaces={session.workspaces}
                  sessionId={mainSessionId}
                  sessions={session.sessions}
                  providers={providers}
                  keepAwake={settings.automationKeepAwake === true}
                  onKeepAwakeChange={(next) => changeSettings({ automationKeepAwake: next })}
                  focus={automationFocus}
                  onFocusConsumed={() => setAutomationFocus(null)}
                  onOpenSession={(id) => {
                    setOverlay(null);
                    void session.openSession(id);
                  }}
                  onAskInChat={() => session.setDraft(t.automation.addByChatDraft)}
                  {...(livePath.panel === "automation" && livePath.sub !== undefined ? { sub: livePath.sub } : {})}
                  onSubChange={(sub) => reportRailPath({ panel: "automation", ...(sub === undefined ? {} : { sub }) })}
                />
              ) : shownPanel === "terminal" ? (
                <TerminalPanel
                  cwd={session.cwd}
                  activateId={pendingTerminal}
                  onActivated={() => setPendingTerminal(null)}
                  pendingInput={pendingTerminalInput}
                  onInputDone={() => setPendingTerminalInput(null)}
                />
              ) : shownPanel === "drawer" ? (
                <Drawer
                  engine={engine}
                  view={drawerView}
                  mainSessionId={mainSessionId}
                  providersError={providersError}
                  starredModels={settings.starredModels ?? []}
                  onToggleStarModel={toggleStarModel}
                  onOpenProviders={openProvidersTab}
                  docked={docked}
                  focus={drawerFocus}
                  onFocusConsumed={() => setDrawerFocus(null)}
                  readings={readings}
                  onCloseReading={(key) => setReadings((current) => current.filter((reading) => reading.key !== key))}
                  onOpenCloudSettings={() => {
                    setSettingsTab("cloud");
                    setOverlay("settings");
                  }}
                  onOpenLinkedSession={openLinkedSession}
                  commentsOf={(target) => commentsOf(target, "panel")}
                  fileOpenerOf={remoteFileOpenerOf}
                  onReadingShown={setDrawerReading}
                  onDockedChange={(list) =>
                    changeDocked(
                      // 没发过首条消息的新任务占位不是 task，不落盘——重启后从选择卡重新开
                      list.filter((tab) => tab !== NEW_TASK_TAB),
                    )
                  }
                />
              ) : shownPanel === "context" ? (
                <ContextPanel
                  sessionId={mainSessionId}
                  entry={(mainSessionId === null ? undefined : engine.states.get(mainSessionId)) ?? EMPTY_ENTRY}
                  cwd={session.cwd ?? ""}
                  tab={taskTab}
                  onTab={setTaskTab}
                  {...(livePath.panel === "context" && livePath.sub !== undefined ? { sub: livePath.sub } : {})}
                  onSubChange={(sub) => reportRailPath({ panel: "context", ...(sub === undefined ? {} : { sub }) })}
                  runState={mainMeta === undefined ? null : runStateOf(session, mainMeta)}
                  onStartGoalTask={startGoalTask}
                />
              ) : shownPanel === "plugins" ? (
                <PluginsView
                  workspaces={session.workspaces}
                  chrome="rail"
                  currentWorkspaceId={session.workspaceId}
                  onMakeWithAgent={makePluginWithAgent}
                  onOpenBoard={(name) => openPlugin(name, true)}
                  onFeature={(id, on) => changeSettings({ features: { [id]: on } })}
                  onOpenCloudSettings={() => {
                    setSettingsTab("cloud");
                    setOverlay("settings");
                  }}
                  openRequest={pluginOpenRequest}
                  onOpenRequestHandled={handlePluginOpenHandled}
                  draft={shownDraft}
                  onLeaveDraft={leavePluginDraft}
                  onOpenDraft={openPluginDraft}
                  onOpenSession={openDraftSession}
                  picker={tokenPickerOn ? tokenPicker : undefined}
                  {...(livePath.panel === "plugins" && livePath.sub !== undefined ? { sub: livePath.sub } : {})}
                  onSubChange={(sub) => reportRailPath({ panel: "plugins", ...(sub === undefined ? {} : { sub }) })}
                />
              ) : shownPanel === "orchestra" && orchestrate ? (
                <OrchestraPanel
                  session={session}
                  workspaceId={orchestraWsId}
                  workspaceName={session.workspaces.find((item) => item.id === orchestraWsId)?.name ?? t.agents.home}
                  view={settings.orchestraView ?? ORCHESTRA_VIEW_DEFAULT}
                  onView={(orchestraView) => changeSettings({ orchestraView })}
                  onOpenSession={(id) => {
                    setOverlay(null);
                    void session.openSession(id);
                  }}
                  width={panelRenderedWidth}
                  onWiden={(width) => {
                    setPanelWidth(width);
                    changeSettings({ rightPanelWidth: width });
                  }}
                  onSeeAll={() => changeSettings({ appMode: "agent" })}
                  onNewTaskPage={mainOpenId === "" && session.opened === null}
                  currentId={mainOpenId === "" ? (session.opened?.id ?? null) : mainOpenId}
                  mainId={mainSessionOf(session.sessions, orchestraWsId, settings.orchestraMain)?.id ?? null}
                />
              ) : shownPanel === "galaxy" ? (
                <GalaxyDesigner
                  workspace={session.workspaces.find((workspace) => workspace.id === galaxyTarget) ?? null}
                  focus={designerFocus}
                  workspaces={session.workspaces}
                  onWorkspacesChanged={session.reloadWorkspaces}
                  // 形象一节的出图模型：默认跟会话栏（主槽此刻的模型），取法记在设置里
                  avatarModel={{
                    providers,
                    catalog: session.catalog,
                    composerModel: session.model,
                    settings,
                    starredModels: settings.starredModels ?? [],
                    onToggleStarModel: toggleStarModel,
                    onChoiceChange: (choice) => changeSettings(choice === null ? { avatarModel: null } : { avatarModel: choice }),
                  }}
                />
              ) : shownPanel === "intent" ? (
                <IntentPanel
                  sessionId={session.sessionId ?? session.opened?.id ?? null}
                  turns={session.intentRecalls}
                  liveRun={session.intentRun}
                  pendingAsk={
                    session.intentAsk === null
                      ? null
                      : { requestId: session.intentAsk.requestId, ask: session.intentAsk.ask }
                  }
                  liveTurnIds={intentLiveTurnIds}
                  openableSessionIds={intentOpenableIds}
                  onOpenSession={openInSideChat}
                  {...(livePath.panel === "intent" && livePath.sub !== undefined ? { sub: livePath.sub } : {})}
                  onSubChange={(sub) => reportRailPath({ panel: "intent", ...(sub === undefined ? {} : { sub }) })}
                />
              ) : shownPanel === "teammates" && teammatesTarget !== null ? (
                (() => {
                  const key = `${teammatesTarget.host}/${teammatesTarget.workspaceId}`;
                  return (
                    <TeammatesPanel
                      key={key}
                      target={teammatesTarget}
                      workspaces={listedSnapshot === null || listedSnapshot === "loading" ? [] : listedSnapshot.workspaces}
                      fixture={listedSnapshot !== null && listedSnapshot !== "loading" && listedSnapshot.fixture === true}
                      memory={teammatesMemory.current.get(key)}
                      onMemory={(memory) => teammatesMemory.current.set(key, memory)}
                      onTab={(tab) => {
                        const memory = teammatesMemory.current.get(key);
                        teammatesMemory.current.set(key, { expanded: memory?.expanded ?? [], scroll: memory?.scroll ?? {}, tab });
                        setTeammatesTarget((current) => (current === null ? null : { ...current, tab }));
                      }}
                      onFilter={(about) => setTeammatesTarget((current) => (current === null ? null : { ...current, about }))}
                      onWorkspace={(workspace) => openTeammates({ host: workspace.host, workspaceId: workspace.id })}
                      onOpenChat={openRemoteSession}
                      localSessions={session.sessions}
                      onOpenLocal={(id) => void session.openSession(id)}
                      onOpenCloudSettings={() => {
                        setSettingsTab("cloud");
                        setOverlay("settings");
                      }}
                    />
                  );
                })()
              ) : shownPanel === "subsessions" && subPanelParent !== null ? (
                <SubSessionsPanel
                  parentId={subPanelParent.id}
                  parentTitle={subPanelParent.title}
                  session={session}
                  engine={engine}
                  view={subSessionsView}
                  nav={linkedSubs.length > 0 ? SUB_SESSIONS_LIST : subSessionsNav}
                  onOpenChild={openSubSessionInPanel}
                  onBackToList={() => setSubSessionsNav(SUB_SESSIONS_LIST)}
                  onOpenAsMain={openAsMain}
                    providersError={providersError}
                  starredModels={settings.starredModels ?? []}
                  onToggleStarModel={toggleStarModel}
                  handoffs={subSessionHandoffs}
                  onOpenHandoff={openHandoff}
                  onOpenLinkedSession={openLinkedSession}
                  linkedSubs={linkedSubs}
                  onOpenLinkedSub={(row) => openRemoteSession(row.target)}
                />
              ) : null}
              </Fragment>
            </div>
          </RightPanelSlot>
        </main>

        <RightRail
          panel={rightPanel}
          onPanel={handlePanel}
          railEntries={railEntries}
          intentAvailable={settings.experimentalFeatures?.["intent-system"] === true}
          orchestraAvailable={orchestrate}
          chat={chatMode}
          automation={{ running: runningCount(automations.automations) }}
          subSessions={
            subPanelParent !== null && hasSubSessions
              ? { count: subSessionChildren.length + subSessionHandoffs.length + linkedSubs.length, waiting: waitingOnYou }
              : null
          }
          completionNotice={completionNotice}
          popHost={popHost}
          bell={{
            count: unreadSessions.length,
            entries: noticeRows,
            onOpen: openFromNotice,
            onSideChat: openInSideChat,
            onMarkAllRead: () => clearUnreadOf(unreadSessions.map((meta) => meta.id)),
            onOpened: () => countPanel("bell"),
          }}
        />
      </div>
      {/* 第一次离电进省电档且在首页：不打扰的轻提示，只出一次（点「设置」去外观页改） */}
      {powerNotice && (
        <div className="power-notice" role="status">
          <span>{t.settings.galaxyBatteryNotice}</span>
          <button type="button" className="notice-exit" onClick={() => { batteryNotice.dismiss(); openSettingsAppearance(); }}>
            {t.settings.galaxyBatteryNoticeAction}
          </button>
        </div>
      )}
      {onboardingOpen && <OnboardingView theme={resolvedTheme} startAt={onboardingStart} onClose={closeOnboarding} onTry={tryFromOnboarding} />}
    </div>
    </ToolbarPanelSlotContext.Provider>
    </GalaxyViewContext.Provider>
    </GalaxyTiltSetterContext.Provider>
    </GalaxyTiltContext.Provider>
    </GalaxyActionsContext.Provider>
    </CitationOpenContext.Provider>
    </PastedTextCollapseContext.Provider>
    </AutomationRunSessionsContext.Provider>
    </AutomationContext.Provider>
    </ChatImageSizeContext.Provider>
    </ProcessViewContext.Provider>
    </FeaturesContext.Provider>
    </ExperimentalFeaturesContext.Provider>
    </DocPaperContext.Provider>
    </RemoteRefsContext.Provider>
    </MainQuoteDestinationContext.Provider>
    </LocaleContext.Provider>
  );
}

/** 右栏面板种类 → 面板打开次数的键。「这条任务」（context）按页签分成 task / context，不在表里 */

const PANEL_USAGE_KEY_OF: Partial<Record<RightPanelKind, PanelUsageKey>> = {
  files: "files",
  review: "review",
  terminal: "terminal",
  drawer: "sidechat",
  subsessions: "subsessions",
  intent: "intent",
  automation: "automation",
  plugins: "plugins",
};

/**
 * 平台写到 `<html data-platform>` 上。CSS 需要它：macOS 的窗口是透明的
 * （body 不许上底色），红黄绿三个键要在侧栏顶栏里留净空。
 */
function usePlatform(): void {
  useEffect(() => {
    document.documentElement.dataset["platform"] = api.platform;
  }, []);
}

function remoteChatKeyOf(target: RemoteChatTarget): string {
  return `${target.host}:${target.dir}:${target.sessionId}`;
}
