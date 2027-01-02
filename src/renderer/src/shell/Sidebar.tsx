import { createPortal } from "react-dom";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "./Icon";
import { IconButton } from "./IconButton";
import { PanelEmpty } from "./PanelEmpty";
import { FEATURE_ICON } from "./feature-icons.ts";
import { Chip } from "./Chip";
import { InlineName } from "./InlineName";
import { Menu, type MenuItem } from "./Menu";
import { UsageMeter } from "./UsageMeter";
import { WorkspaceFilterBar, useScrolledEdge, useWorkspaceFilter } from "./WorkspaceFilterBar.tsx";
import { bucketCounts, buildOptions, defaultFilter, groupByWorkspace, type WsAllow, type WsFilter } from "./workspace-filter.ts";
import { WorkspaceFiles } from "./focus/WorkspaceFiles.tsx";
import { AgentRow } from "./AgentRow.tsx";
import { useScrollEdges } from "./scroll-inset.ts";
import { orderAgentRows } from "../features/chat/agent-status.ts";
import { NO_STATES, scopeSummary, stateIndexOf } from "../features/chat/galaxy-data.ts";
import { rowActivityOf } from "./sidebar-activity.ts";
import {
  EMPTY_SELECTION,
  nextSelection,
  rowClickKind,
  selectedInOrder,
  toggleOne,
  type SidebarSelection,
} from "./sidebar-selection.ts";
import { api } from "../api";
import { recheckRemoteConfig } from "../features/remote/config-recheck.ts";
import { useExperimentalFeature } from "../experimental.ts";
import { useFeature } from "../feature-switches.ts";
import type { ChatSession } from "../features/chat/useChatSession";
import { chatSessions, childSessions, rootSessions, type SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import type { RemoteSessionSummary, RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import { CHAT_ICON, remoteChatTarget, type RemoteChatTarget } from "../features/remote/remote-chat.ts";
import { chatShareTargets, type ChatShareTarget } from "../features/chat/chat-share.ts";
import { myRows, teammatesRowText, teammatesSummary } from "../features/remote/teammates.ts";
import { CLOUD_FOLDER_NAME_MAX, cloudFolderNameProblem, type CloudComputer, type CloudLinkView, type CloudListDirsResult } from "@shared/remote-setup";
import { hasRefusedNameChar } from "@shared/name-chars";
import { workspacesByTeam, type CloudTeam } from "@shared/remote-team";
import { useTeams } from "../features/remote/team-source.ts";
import { newWorkspaceStepOf } from "../features/remote/team-view.ts";
import { WorkspaceShare } from "./WorkspaceShare.tsx";
import { useCloudLinks } from "./use-cloud-links.ts";
import { isArchivedMirror, mirrorRowText, remotePieState, remoteStateLabel, sectionNavKey, sectionNoteStays, sidebarActive, recordsLine, recordsNoticeWorkspaces, staleLine, staleNoticeWorkspaces, type SectionNote, type SidebarActive } from "./remote-groups.ts";
import { linkedDrag, startRefDrag, taskDrag } from "./ref-drop.ts";
import { moveTargetItems, referredSessionIds, type LinkedShareScope } from "./session-menu-items.ts";
import { useSessionMenu } from "./use-session-menu.ts";
import { sessionFailedLine, shareStateLine } from "./share-text.ts";
import { remoteEmptyLine } from "../features/remote/config-unreadable.ts";
import { linkedSessionMenuItems, type LinkedSessionMenuStep } from "./linked-menus.ts";
import { COPIED_FEEDBACK_MS } from "./session-id-copy.ts";
import { linkedRefOf } from "../features/remote/linked-sessions.ts";
import { childDir, cloudFolderItems, nextHome } from "../features/remote/cloud-folder-menu.ts";
import { fetchCloudFolder } from "../features/remote/cloud-folder-fetch.ts";
import { remoteUnread, seenKeyOf } from "../features/remote/remote-seen.ts";
import { namingCancelled, namingEdited } from "./shared-naming.ts";
import { useRemoteSeenBook } from "../features/remote/useRemoteSeen.ts";
import {
  type AppMode,
  SIDEBAR_AGE_CHOICES,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  type SidebarAgeDays,
  type SidebarInterconnectLayout,
  type UsagePetPref,
} from "@shared/settings";
import { activeSideOf, linkedMarks, listTurns, localMarks, looseCardKey, looseCards, claimReveal, myRunStates, nextOpened, shownSide, teamCardKey, teamCardsOn, type SidebarSide } from "./sidebar-interconnect.ts";
import { useSidebarSide, useTeamFolded } from "./use-sidebar-interconnect.ts";
import { SETTINGS_TABS, settingsTabShown, type SettingsTab } from "../features/settings/settings-tabs.ts";
import { describeList } from "../features/chat/load-state.ts";
import { rowStatusIcon } from "./row-status.ts";
import { aggregateRunStates, runStateLabel, runStateOf } from "../features/notify/completion-notice.ts";
import { StatusPie } from "./StatusPie";
import { ageCounts, filterByAge } from "./sidebar-age.ts";
import { relativeTime, sessionAgeLabel } from "./relative-time.ts";
import { useMinuteTick } from "./use-minute-tick.ts";
import { effectiveSidebarFilters } from "./sidebar-filters.ts";
import {
  TASKS_FOLD_KEY,
  WORKSPACES_FOLD_KEY,
  SHARED_SECTION_FOLD_KEY,
  foldKeyForShared,
  foldKeyForWorkspace,
  groupVisibleLimit,
  isGroupFolded,
  nextPageSize,
  showLessInGroup,
  showMoreInGroup,
  toggleGroupFold,
  unfoldGroup,
  WORKSPACE_PAGE_SIZE,
  type SidebarGroupState,
} from "./sidebar-fold.ts";
import { useT } from "../locale.ts";
import { startPointerDrag } from "./pointer-drag.ts";
import type { Messages } from "../messages-en.ts";

/**
 * 中卡盖着的非聊天页。`null` = 聊天。settings / memory 是「整页盖层」（侧栏换成它们自己的导航），
 * 两者互斥，所以是联合类型而不是几个 boolean。插件页不在这里：右栏单列版走右栏面板位，
 * 全屏版是设置页的一个页签。
 */
export type Overlay = "settings" | "board" | null;

/**
 * 状态饼的 tooltip：见 completion-notice.ts 的 runStateLabel（侧栏行与铃铛清单
 * 同一套句子）。包一层是让调用点读起来像个本地词。
 */
function barLabel(state: "running" | "waiting" | "done" | "failed", t: Messages): string {
  return runStateLabel(state, t);
}

/** 已归档的选择条：有「任务」档，没有「全局」档 */
const SESSION_FILTER_ALLOW: WsAllow = { tasks: true, global: false };

/**
 * 筛选扑空的空态文案：按激活的组合说清「为什么什么都没有、怎么才有」，
 * 不给一条对不上当前筛选的提示。
 */
function filterEmptyText(
  /** 非 null = 时间范围开着，且去掉它之后本来是有会话的（范围才是「扑空」的原因） */
  emptiedByAge: SidebarAgeDays | null,
  t: Messages,
): string {
  if (emptiedByAge !== null) return t.sidebar.emptyInRange(emptiedByAge);
  return t.sidebar.emptyStarred;
}

/**
 * 左栏，默认 288px，**可拖宽**（240–400，双击回 288）。**它自己没有面**——不填色、不描边、不分割线，直接坐在 layer 1 上，
 * 结构完全由中卡的边缘给出（设计系统 *Layout*：both sidebars are unbounded）。
 *
 * 只列真实存在的东西：本分支还没有会话存储，所以「会话列表」目前最多一条——
 * 就是当前这个 session。**不铺假数据**；没做的（编排、归档）按设计系统的
 * 规矩「显示、禁用、标注 planned」，不藏也不假装。
 *
 * 进设置时**换的是这块列表，不是弹一个窗**：tab 列表就长在这里，和会话行同一套
 * 处理（透明、hover 中性、选中加重），右边还是同一张内容面。设置因此和聊天是
 * 同一个壳的两种内容，而不是叠在壳上的另一层。
 */
/** 侧栏与主对话区之间的远程会话导航：正开着哪条、打开 / 新开哪条（App 持有状态） */
export interface RemoteChatNav {
  activeId: string | null;
  onOpen: (target: RemoteChatTarget) => void;
  /** 回到本地会话（点了本地会话行）：主对话区收起远程会话 */
  onClose: () => void;
  /** 快照里打开着的那条的标题变了（新开的会话发出第一句后有了标题）：主对话区的胶囊跟着换 */
  onTitle: (sessionId: string, title: string) => void;
  /** 右栏的同伴面板开着哪个共享工作区；null = 没开 */
  teammatesShown: { host: string; workspaceId: string } | null;
  /** 在右栏打开一个共享工作区的同伴面板；tab 给了就停在那个页签（组头的留言角标给 notes），否则回到上次停的页签 */
  onOpenTeammates: (host: string, workspaceId: string, tab?: "notes") => void;
}

export function Sidebar(props: {
  session: ChatSession;
  /** 共享工作区里的远程会话在主对话区打开（App 持有状态） */
  remoteChat: RemoteChatNav;
  /**
   * 共享工作区（服务器上的 Claude Code 会话）的摘要快照；null = 没开数据源（侧栏不出现它）；loading = 还没回。
   * slow = 读了超过 400ms 还没回才画「读取中」（没配互联电脑的人那边订阅即推 null，不能闪一下）。
   * App 持有订阅（留言视图也读它）；set 给「重试」与新建 / 移除之后的重读
   */
  remote: { snapshot: RemoteSnapshot | null | "loading"; slow: boolean; set: (next: RemoteSnapshot | null) => void };
  /** 去设置 › 互联（一台互联电脑都没配时，共享工作区节头的「+」带过去） */
  onOpenCloudSettings: () => void;
  /** 设置 › 布局 › 互联在侧栏里：团队卡片和本机排在一起，还是顶上两段切换、一次看一边 */
  interconnectLayout: SidebarInterconnectLayout;
  /**
   * 中卡现在盖着哪个面。**三者互斥是事实，所以用一个联合类型而不是两个 boolean**
   * ——两个 boolean 能表达「同时打开」这种不存在的状态，而那正是 bug 的住处。
   */
  overlay: Overlay;
  settingsTab: SettingsTab;
  onSettingsTab: (tab: SettingsTab) => void;
  onOverlay: (next: Overlay) => void;
  /**
   * Archived 子视图的开关由 App 持有（2026-09-22：入口迁到右栏
   * 底部，状态跟着入口走，侧栏只剩受控渲染）。**子视图本体仍在侧栏**：换掉
   * 主列表区，不弹窗。
   */
  showArchived: boolean;
  onShowArchived: (next: boolean) => void;
  /** 当前宽度（px）。拖动中由调用方只改本地 state，松手才落 settings */
  width: number;
  /** 未读（后台完成没看过的）会话 id 集：工作区组与 TASKS 行画未读点 */
  unread: ReadonlySet<string>;
  onWidthChange: (width: number) => void;
  onWidthCommit: (width: number) => void;
  /** 时间范围筛选（settings.sidebarAgeDays；null = 不限）与改它的回调（落盘由 App 做） */
  ageDays: SidebarAgeDays | null;
  onAgeDaysChange: (next: SidebarAgeDays | null) => void;
  /** 左下角星云的摆放偏好（settings.usagePet）与改它的回调 */
  usagePet: UsagePetPref | undefined;
  onUsagePetChange: (next: UsagePetPref) => void;
  /**
   * 折叠态由 App 持有（2026-10-18 起收起后没有图标条，「窗口工具」组嵌在对话卡
   * 页头里，那份状态两边共用）。断点自动收起也在 App。
   */
  collapsed: boolean;
  onCollapsedChange: (next: boolean) => void;
  /**
   * 收起态页头「新任务」的信号（nonce 递增）：Sidebar 展开列表后把
   * TASKS 组跟着展开——新任务不能落进一个收着的组里无声无息。0 = 从未发过。
   */
  newTaskSignal: number;
  /**
   * 左栏此刻换成哪个工作区的文件视图：browse = 不计时地看一眼（工作区行悬停的
   * 「查看工作区文件」进的），focus = 专注中。null = 正常的会话列表。
   * 工作区已被移除时这里可能指向不存在的 id——按 null 处理（App 会清）。
   * 专注键 / 胶囊不在侧栏——住工具栏左胶囊（Toolbar 的 focus 槽，App 注入）。
   */
  filesView: { mode: "browse" | "focus"; workspaceId: string } | null;
  /** 工作区行悬停的「查看工作区文件」 */
  onBrowseWorkspace: (id: string) => void;
  /** 工作区行悬停的画笔键：打开 / 收起这个工作区的星系设计面板（原型） */
  onDesignGalaxy: (id: string) => void;
  /** 星系设计面板正开着哪个工作区；null = 没开。那一行的画笔键常显、点亮 */
  designingWorkspaceId: string | null;
  /** 浏览态的「返回会话列表」 */
  onExitBrowse: () => void;
  /** 浏览态的「以此开始专注」：开专注浮层并预选这个工作区 */
  onStartFocusHere: (workspaceId: string) => void;
  /** 双击 / Enter 打开左栏文件预览（绝对路径 → App → 右栏文件面板） */
  onOpenFile: (absPath: string) => void;
  /** 侧栏停在哪一形态：单智能体（工作区 → 会话树）/ 编排（工作区 = 一行智能体，点进它自己的 New Task 页） */
  appMode: AppMode;
  onAppMode: (next: AppMode) => void;
  /** 聊天行菜单的「转成任务接着做」：打开这条聊天、转交小表预选这个共享工作区 */
  onChatToTask: (chatId: string, workspaceId: string) => void;
  /** 聊天行菜单的「转交给智能体」：此刻点不了的原因（null = 能点）与点了之后（打开这条聊天、开转交小表） */
  chatHandoff: { blockedOf: (chatId: string) => string | null; start: (chatId: string) => void };
  /** 星云的常驻小气泡（专注：正在整理 / 要不要总结）；null = 无 */
  usageSay: React.ReactNode | null;
  /** 星云头顶的卡片（专注时间到）；null = 无 */
  usageCard: React.ReactNode | null;
}) {
  const t = useT();
  const { session } = props;
  // 电脑使用开关：关着时设置导航不列这一页（内容侧的门在 SettingsView 里，两处同源）
  const computerUse = useExperimentalFeature("computer-use");
  const paperOn = useFeature("paper");
  const officeOn = useFeature("office");
  const browserOn = useFeature("browser");
  const subSessionsOn = useFeature("sub-sessions");
  // 每分钟重渲染一次：行尾「刚刚 / N 分钟」与时间范围都在渲染时按 Date.now() 现算（理由见 use-minute-tick.ts）
  useMinuteTick();
  // 每个页签的列表都量滚动条宽（.sidebar-list 的右内边距减掉它，内容右缘不随滚动条挪）；底部渐隐只在编排页
  const listEdges = useScrollEdges();
  const asideRef = useRef<HTMLElement | null>(null);
  /** 拖宽中禁掉 width 过渡——实时跟手（同右侧面板的 .dragging 纪律） */
  const [resizing, setResizing] = useState(false);
  const settingsOpen = props.overlay === "settings";
  /** 任一整页盖层（设置）开着：主列表、筛选行、子视图都让位 */
  const overlayOpen = props.overlay === "settings";
  /**
   * 「Starred」叠加开关的开合——星标是用户的价值标记（「值得回来翻」），与时间范围叠加生效。
   * **只作用于主浏览列表**（Workspaces + Tasks）：Archived 是存储位置视图、
   * Settings 是另一块列表，都不受（也不该隐形地受）筛选。
   */
  const [starredOnly, setStarredOnly] = useState(false);
  /**
   * 命名新建工作区：Workspaces 列表顶部那行就地编辑（InlineName）开没开着。
   * 「+」菜单里选「New workspace…」置 true；Enter / Esc / 点别处（失焦提交，
   * 空名不提交）都会收掉。**不持久化**——一个没提交的名字不值得活过重启。
   */
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  /**
   * 任务行多选（Shift 选一段 / ⌘·Ctrl 逐个加）：只为批量迁移服务，不持久化。
   * 规则在 sidebar-selection.ts；多选非空时列表上方出现多选条。
   */
  const [selection, setSelection] = useState<SidebarSelection>(EMPTY_SELECTION);
  /** 迁移没全成功时的说明（在跑的跳过等）：贴在多选条下面，下一次点击任务行时清掉 */
  const [moveNote, setMoveNote] = useState<string | null>(null);
  /**
   * 勾选态开在哪个工作区组上（组头悬停的「迁移任务…」进入）；null = 没开。
   * **不弹窗**（2026-10-31 用户：「我们从来不弹卡片的……弹卡片太打断人了」）：
   * 只有这一组的任务行前面出现勾选框，点行 = 勾 / 取消，顶部用同一个多选条迁移。
   */
  const [checkFor, setCheckFor] = useState<string | null>(null);
  /**
   * 分组状态：哪些组折叠着、哪些组点了 Show more 全量铺开。状态本体在
   * `sidebar-fold.ts`；同样**不持久化**，理由同上——列表每次启动从盘上重读。
   */
  const [groups, setGroups] = useState<SidebarGroupState>({
    overrides: new Set<string>(),
    pages: new Map<string, number>(),
  });
  /** 共享工作区的快照（App 持有订阅：留言视图也读它），组头的「重试」与新建 / 移除后的重读走 setRemote */
  const { snapshot: remote, slow: remoteSlow, set: setRemote } = props.remote;
  /** 共享着的本地工作区（主人侧上传的状态，主进程推整份）；组头的共享键、行菜单的「留在本地」按它画 */
  const cloudLinks = useCloudLinks();
  const chatShare = { targets: chatShareTargets(cloudLinks, session.workspaces), onToTask: props.onChatToTask };
  // 被共享着的会话引用、开给了同伴的（不在共享着的工作区里）：行尾画「经引用」，菜单给「留在本地」
  const referredIds = useMemo(() => referredSessionIds(session.sessions, cloudLinks), [session.sessions, cloudLinks]);
  const teams = useTeams();
  const { onOpenCloudSettings } = props;
  // 收起态页头点「新任务」（App 发的 nonce 信号）：展开后 TASKS 组跟着展开，
  // 新会话不落进收着的组里（与工具栏左胶囊「新任务」同一条纪律，信号从 App 来）
  useEffect(() => {
    if (props.newTaskSignal === 0) return;
    setGroups((current) => unfoldGroup(current, TASKS_FOLD_KEY));
  }, [props.newTaskSignal]);
  /**
   * 任意会话在跑（含后台与子会话）：用量格的星云碎片 3 倍速——「今在干活」
   * 是全应用的状态，不是当前会话的。phaseOf 读引擎的同步镜像；每次 phase
   * 事件都会把 App 重渲染、侧栏跟着拿到新鲜值。**不套 useMemo**：列表引用
   * 在轮内不变，memo 会把「开跑」那一拍漏掉（idle 后的重拉才换引用）。
   */
  const anyRunning = session.sessions.some((meta) => session.phaseOf(meta.id) !== "idle");

  const width = props.width;
  /**
   * 高亮哪一行（sidebarActive）：盖着别的面时谁也不亮；主对话区开着远程会话时本地会话行都不亮
   * （亮的是共享工作区节里那一行）；否则在看历史就是那条，不然是活着的那条
   */
  const active = sidebarActive({
    overlay: props.overlay,
    remoteChat: props.remoteChat.activeId,
    local: session.sessionId ?? session.opened?.id ?? null,
  });
  const openId = active.local;
  /**
   * 打开的会话落在收着的工作区组里（工作区默认折叠：从首页卡片 / 引用跳转等入口打开时
   * 常见），就把那组展开——不然左栏没有一行是高亮的，用户看不出自己在哪。
   * 只在打开的会话（或它的归属）变的时候展开一次：之后用户再把它折上，尊重用户。
   */
  const openWorkspaceId = session.sessions.find((m) => m.id === openId)?.workspaceId ?? null;
  // 认主区真正放着的那条，不认高亮：盖上设置时高亮清空、关掉又回来，那不是「打开」
  const openedLocal = session.sessionId ?? session.opened?.id ?? null;
  const openedLocalWorkspace = session.sessions.find((m) => m.id === openedLocal)?.workspaceId ?? null;
  useEffect(() => {
    if (openedLocalWorkspace === null) return;
    setGroups((current) => unfoldGroup(current, foldKeyForWorkspace(openedLocalWorkspace)));
  }, [openedLocal, openedLocalWorkspace]);
  const [remoteOpened, setRemoteOpened] = useState({ id: props.remoteChat.activeId, opened: 0 });
  if (remoteOpened.id !== props.remoteChat.activeId) setRemoteOpened(nextOpened(remoteOpened, props.remoteChat.activeId));

  // 互联的团队卡片与「分开看」的两段切换：互联开着、至少一个团队才有；否则侧栏和没有团队时一模一样
  const interconnectOn = useFeature("interconnect");
  const cardsOn = teamCardsOn({ interconnectOn: interconnectOn && remote !== null, teamCount: teams?.teams.length ?? 0 });
  const [storedSide, setStoredSide] = useSidebarSide();
  const mainView = { remote: props.remoteChat.activeId, local: session.sessionId ?? session.opened?.id ?? null };
  const side = shownSide({ layout: props.interconnectLayout, cardsOn, stored: storedSide, open: activeSideOf(mainView) });
  // 多选属于做出它的那张列表：切到另一边就结束（多选条收起，切回来也不剩勾选），在途的迁移回来也不再写它
  const [list] = useState(listTurns);
  const [selectionSide, setSelectionSide] = useState(side);
  if (selectionSide !== side) {
    list.next();
    setSelectionSide(side);
    setSelection(EMPTY_SELECTION);
    setMoveNote(null);
    setCheckFor(null);
  }
  const seen = useRemoteSeenBook();
  /** 分开看的互联一边：互联节标题上的「+」画进切换那一行右端（SharedSection 经 portal 放进来） */
  const [linkedActsSlot, setLinkedActsSlot] = useState<HTMLElement | null>(null);

  /**
   * 不属于任何工作区的会话。**也包括归属指向已移除工作区的那些**——
   * 移除工作区不该让它的会话从界面上消失，它们只是回到 TASKS 下。
   */
  const known = new Set(session.workspaces.map((w) => w.id));
  /**
   * 左栏只列**根会话**：子会话是母会话的附属物，从母会话的右栏 Sub-sessions
   * 入口到达，永不进这里（也不进 Archived——它没有归档语义）。
   */
  const roots = rootSessions(session.sessions);
  /** 归档的从主列表里移走——**不是删除**，它们收在底部那一行后面 */
  const live = roots.filter((m) => !m.archived);
  const archived = roots.filter((m) => m.archived);
  const chatMode = props.appMode === "chat";
  const chats = chatSessions(session.sessions).sort((a, b) => b.updatedAt - a.updatedAt);
  const liveChats = chats.filter((m) => !m.archived);
  const archivedChats = chats.filter((m) => m.archived);
  // 已归档记一份「上次选的工作区」（没选过时默认当前会话所在的工作区）
  const subviewFallback = defaultFilter(openWorkspaceId, session.workspaces);
  const [archivedFilter, setArchivedFilter] = useWorkspaceFilter("archived", subviewFallback, session.workspaces, SESSION_FILTER_ALLOW);
  // 组内按归档时间新→旧：meta 没存归档时刻，以最后活动时间代之（归档的多是做完不再动的会话，两者基本一致）
  const archivedGroups = groupByWorkspace(
    [...archived].sort((a, b) => b.updatedAt - a.updatedAt),
    (meta) => meta.workspaceId,
    session.workspaces,
    archivedFilter,
  );
  const archivedCounts = bucketCounts(archived, (meta) => meta.workspaceId, session.workspaces);
  const archivedOptions = buildOptions({
    workspaces: session.workspaces,
    total: archived.length,
    perWorkspace: archivedCounts.perWorkspace,
    tasks: archivedCounts.tasks,
    global: null,
    selected: archivedFilter,
    hideEmpty: true,
  });
  // 子视图的标题 + 选择条钉在列表外：列表滚起来时在它们下面画发丝线（内容被滚动区上缘裁掉时不至于像被盖住）
  const subviewEdge = useScrolledEdge("archived");
  /** 选了某档却没有东西时空态里写的名字 */
  const filterName = (filter: WsFilter): string =>
    filter.kind === "workspace"
      ? (session.workspaces.find((w) => w.id === filter.id)?.name ?? filter.id)
      : t.sidebar.wsFilterTasks;
  // 两个节点各自的读取进度：加载中 / 读失败 / 真的空（D-3）
  const workspaceList = describeList(session.loads.workspaces, session.workspaces.length);
  // 用 roots.length 不用 session.sessions.length：这里描述的是左栏那份列表
  // （只列根会话，子会话 PR4c 2.3），两个数字不一致会出现「读到 0 条」误报或反之
  const sessionList = describeList(session.loads.sessions, roots.length);
  /**
   * 主列表的筛选管线（筛选区 chips）。星标（叠加开关）与时间范围两条正交条件串在同一个
   * filter 里。**只作用于主浏览列表**——Archived 是存储视图，不受（也不该隐形地受）筛选。
   * 有效值过 effectiveSidebarFilters（全是默认值时 null = 不过滤），见 sidebar-filters.ts。
   */
  const ageDays = props.ageDays;
  const filters = effectiveSidebarFilters({ starredOnly, ageDays });
  const filtered = filters !== null;
  const now = Date.now();
  // 先过星标；时间范围下拉每一档的命中条数以它为底（「选这一档我会看到几条」，与星标叠加后的数）
  const beforeAge = live.filter((m) => filters === null || !filters.starredOnly || m.starred === true);
  const ageCountsNow = ageCounts(beforeAge, now);
  // 再过时间范围；正在看的那条出了窗口也留着（同 visibleWithOpen 的思路）
  const scoped = filterByAge(beforeAge, now, ageDays, openId);
  /**
   * 时间范围开着时每组**全部列出**，不截 5 条、也没有「再显示 N 条」（范围本身就是截断）；
   * 不限时照旧走分组状态里的上限与翻页。
   */
  const limitFor = (key: string): number =>
    ageDays === null ? groupVisibleLimit(groups, key) : Number.POSITIVE_INFINITY;
  const loose = scoped.filter((m) => m.workspaceId === null || !known.has(m.workspaceId));
  // 筛选开着时，没有命中会话的工作区组整个不显示——一排空组头比没有更吵
  const workspaceMatches = filtered
    ? session.workspaces.filter((workspace) => scoped.some((m) => m.workspaceId === workspace.id))
    : session.workspaces;
  const tasksFolded = isGroupFolded(groups, TASKS_FOLD_KEY);
  /** 「工作区」整节收起（标题行的开合，同「任务」节）；默认展开 */
  const workspacesFolded = isGroupFolded(groups, WORKSPACES_FOLD_KEY);
  // 分开看时「工作区」没有节标题，也就没有收起整节这回事
  const workspacesShut = side !== "local" && workspacesFolded;
  // TASKS 的超长截断：默认列前 N 条，其余收进「Show N more」
  const looseVisible = visibleWithOpen(loose, limitFor(TASKS_FOLD_KEY), openId);
  const open = (id: string) => {
    props.remoteChat.onClose();
    props.onOverlay(null);
    session.openSession(id);
  };
  /** 新建（聊天、任务、星系的新任务页）同点开一条本地会话：主对话区开着的互联 / 队友会话先收起，设置 / 看板退掉 */
  const startNew = (create: () => void): void => {
    props.remoteChat.onClose();
    props.onOverlay(null);
    create();
  };

  /** 切形态：只翻 settings.appMode；切进编排后落在哪座星系由 App 的落点 effect 定（启动时已是编排也走它） */
  const switchMode = (next: AppMode): void => {
    if (next !== props.appMode) props.onAppMode(next);
  };
  // 编排侧栏每行的运行态：子会话表建一遍，整趟 O(n)（单智能体侧不算）
  const agentStates = props.appMode === "orchestrate" ? stateIndexOf(session) : null;
  /** 编排侧栏里亮着哪一行：正在看的会话所在的工作区，否则是首页选中的工作区；盖着设置 / 周看板时都不亮 */
  const activeAgentId: string | null | undefined = props.overlay !== null ? undefined : (openWorkspaceId ?? session.workspaceId);

  /**
   * 主列表从上到下**可见**的任务行（Shift 区间按它算）：展开着的工作区组各自的可见行，
   * 再接 TASKS 的可见行——与下面的渲染顺序一致，折起的组、Show more 后藏着的不算。
   */
  const visibleOrder = [
    ...(workspaceList.body === "list" && !workspacesShut ? workspaceMatches : []).flatMap((workspace) => {
      const key = foldKeyForWorkspace(workspace.id);
      if (isGroupFolded(groups, key)) return [];
      const members = scoped.filter((m) => m.workspaceId === workspace.id);
      return visibleWithOpen(members, limitFor(key), openId).map((m) => m.id);
    }),
    ...(tasksFolded || sessionList.body !== "list" ? [] : looseVisible.map((m) => m.id)),
  ];
  const batch = selectedInOrder(selection, visibleOrder);
  const listView = !overlayOpen && !props.showArchived;
  const clearFilters = (): void => {
    setStarredOnly(false);
    if (ageDays !== null) props.onAgeDaysChange(null);
  };
  /** 「+」菜单（单智能体的「工作区」节与编排的「智能体」节共用） */
  const addWorkspaceMenu: MenuItem[] = [
    // 命名新建：icon 用 plus——folder-plus 留给「选一个已有文件夹」，
    // 两种添法在菜单里各占一个符号
    {
      id: "new-workspace",
      label: t.sidebar.newWorkspace,
      icon: "plus",
      onSelect: () => {
        // 节收着时先展开：就地命名的那一行长在节里，收着就看不见了
        setGroups((current) => unfoldGroup(current, WORKSPACES_FOLD_KEY));
        setCreatingWorkspace(true);
      },
    },
    {
      id: "add-folder",
      label: t.sidebar.addFolder,
      icon: "folder-plus",
      onSelect: session.addWorkspace,
    },
  ];
  /**
   * 「工作区」节的标题行。筛选键挂在这一行（2026-11-23 用户定：原来单独一整行的「全部 / 星标 / 时间」
   * 收成标题旁的一个小图标）：筛选管的是整张列表（工作区 + 任务），所以挂在列表最上面那个标题上，
   * 而不是「任务」标题上。筛选扑空时这一行也照样画（见下面的空态分支），筛选永远关得掉。
   */
  const filterExtra =
    live.length > 0 ? (
      <FilterButton
        starredOnly={starredOnly}
        ageDays={ageDays}
        ageCounts={ageCountsNow}
        onStarredOnly={setStarredOnly}
        onAgeDays={props.onAgeDaysChange}
        onClear={clearFilters}
      />
    ) : undefined;
  const workspacesHeader = (
    <NodeHeader
      label={t.sidebar.workspaces}
      addLabel={t.sidebar.addWorkspace}
      addIcon="folder-plus"
      addMenu={addWorkspaceMenu}
      folded={workspacesFolded}
      onToggleFold={() => setGroups((current) => toggleGroupFold(current, WORKSPACES_FOLD_KEY))}
      extra={filterExtra}
    />
  );
  /*
    分开看：列表顶上的两段切换。「工作区」「互联」两个节标题不出（切换已经说了是哪一边），
    本机那一边节标题上的筛选与「+」挪到切换这一行的右端，同样悬停才出
  */
  const sideSwitch =
    side === null ? null : (
      <SideSwitch
        side={side}
        onActsSlot={setLinkedActsSlot}
        onSide={setStoredSide}
        localRuns={localMarks(live.map((meta) => runStateOf(session, meta)))}
        linked={
          remote === null || remote === "loading"
            ? { runs: [], notes: 0 }
            : linkedMarks(remote.workspaces, (workspace, item) => remoteUnread(item, seen.get(seenKeyOf(workspace, item)), item.id === active.remote))
        }
        actions={
          side === "local" ? (
            <>
              {filterExtra}
              <NodeAdd label={t.sidebar.addWorkspace} icon="folder-plus" menu={addWorkspaceMenu} />
            </>
          ) : null
        }
      />
    );
  /** 行的高亮：多选进行中只亮选中的那几行（Finder 同款），否则亮正打开的那条 */
  const rowActive = (id: string): boolean => (batch.length > 0 ? selection.ids.has(id) : id === openId);
  /** 某一行菜单里「移到…」要搬哪些：它在多选里就搬整批，否则只搬它自己 */
  const moveIdsFor = (id: string): readonly string[] =>
    batch.length > 1 && selection.ids.has(id) ? batch : [id];
  const clickRow = (id: string, event: React.MouseEvent): void => {
    const kind = rowClickKind(event);
    // Shift 点按钮会顺手扩一段页面文字选区，清掉——这里的 Shift 是选任务不是选字
    if (kind === "range") window.getSelection()?.removeAllRanges();
    setMoveNote(null);
    // 勾选态里点那一组的行：普通点击 = 勾 / 取消这一条，不打开（Shift 照常选一段）
    const inChecking =
      checkFor !== null && session.sessions.find((m) => m.id === id)?.workspaceId === checkFor;
    if (inChecking && kind !== "range") {
      setSelection(toggleOne(selection, id));
      return;
    }
    const next = nextSelection(selection, kind, id, visibleOrder, openId);
    setSelection(next.selection);
    // 普通点开别的会话 = 离开勾选态（用户的注意力已经回到对话上）
    if (next.open) {
      setCheckFor(null);
      open(id);
    }
  };
  const clearSelection = (): void => {
    setSelection(EMPTY_SELECTION);
    setMoveNote(null);
    setCheckFor(null);
  };
  /** 进入某一组的勾选态：组展开，之前的多选清掉（勾选只在这一组里挑） */
  const startChecking = (workspaceId: string): void => {
    setSelection(EMPTY_SELECTION);
    setMoveNote(null);
    setCheckFor(workspaceId);
    setGroups((current) => unfoldGroup(current, foldKeyForWorkspace(workspaceId)));
  };
  /**
   * 迁移（行菜单 / 多选条共用）：没迁动的留在多选里并把原因写在多选条下——
   * 在跑的会话被跳过不能是悄悄的。迁过去的那一组展开，让用户看到它们落在哪。
   */
  const moveBatch = (ids: readonly string[], target: string | null): void => {
    const shown = list.start();
    void session
      .moveSessions(ids, target)
      .then((result) => {
        if (!shown()) return;
        // 目标工作区在列表里找不到（菜单条目刚过期）：原因码经 IPC 回来，句子按语言拼
        if (result.failure !== undefined) {
          setMoveNote(t.sidebar.moveWorkspaceMissing(result.failure.workspaceId));
          return;
        }
        const running = result.skipped.filter((item) => item.reason === "running").length;
        setSelection({ ids: new Set(result.skipped.map((item) => item.id)), anchor: null });
        setMoveNote(result.skipped.length === 0 ? null : t.sidebar.moveSkipped(running, result.skipped.length - running));
        if (result.moved.length > 0) {
          setGroups((current) =>
            unfoldGroup(current, target === null ? TASKS_FOLD_KEY : foldKeyForWorkspace(target)),
          );
        }
      })
      .catch((cause: unknown) => {
        if (shown()) setMoveNote(cause instanceof Error ? cause.message : String(cause));
      });
  };
  /** 一条任务（或其子会话）在跑：迁移会跳过它，弹窗里先灰掉 */
  const familyRunning = (id: string): boolean =>
    session.phaseOf(id) !== "idle" ||
    childSessions(session.sessions, id).some((child) => session.phaseOf(child.id) !== "idle");
  // Esc 清多选、退出勾选态
  const selecting = batch.length > 0 || checkFor !== null;
  useEffect(() => {
    if (!selecting) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") clearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting]);
  // 勾选态那一组被搬空了（或工作区被移除）：勾选态自然结束，别留一个没有行的勾选态
  const checkGroupSize = checkFor === null ? 0 : live.filter((m) => m.workspaceId === checkFor).length;
  useEffect(() => {
    if (checkFor !== null && checkGroupSize === 0) setCheckFor(null);
  }, [checkFor, checkGroupSize]);

  /**
   * 左栏的文件视图（浏览 / 专注）：设置页与 Archived 子视图盖着时
   * 优先让位给它们（那些入口在右栏，不受专注影响）；工作区被移除则回会话列表。
   */
  const filesViewWs =
    props.filesView !== null && !overlayOpen && !props.showArchived
      ? (session.workspaces.find((item) => item.id === props.filesView?.workspaceId) ?? null)
      : null;
  const filesBody =
    filesViewWs !== null && props.filesView !== null
      ? (
          <WorkspaceFiles
            key={filesViewWs.id}
            mode={props.filesView.mode}
            workspace={filesViewWs}
            workspaces={session.workspaces}
            session={session}
            openId={openId}
            onBack={props.onExitBrowse}
            onStartFocusHere={() => props.onStartFocusHere(filesViewWs.id)}
            onOpenFile={props.onOpenFile}
          />
        )
      : null;

  /**
   * 拖宽：右移变宽（与右侧面板同一套机制，只是方向相反）。**区间是固定像素 240–400**
   * ——右栏那条「pane 的 1/3–2/3」不管左栏（2026-09-22 wafo 澄清：那一对说的是
   * chat 主区与右栏）；
   * 拖动中不做动画、全文选择与光标固定成拖拽语义，松手还原；双击热区回 288。
   * 对话面（`main.pane`）是 `flex: 1`，侧栏变宽它自己就让出来——用户要的正是
   * 「靠右侧 chat view 的宽度来调节」（2026-09-22 wafo）。
   */
  const startResize = (event: React.PointerEvent<HTMLElement>): void => {
    const aside = asideRef.current;
    if (aside === null) return;
    const startWidth = aside.getBoundingClientRect().width;
    const clamp = (value: number): number =>
      Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)));
    const started = startPointerDrag(event, {
      cursor: "col-resize",
      onMove: (delta) => props.onWidthChange(clamp(startWidth + delta.x)),
      onEnd: (delta) => {
        setResizing(false);
        props.onWidthCommit(clamp(startWidth + delta.x));
      },
    });
    if (started) setResizing(true);
  };

  // —— 收起态：什么都不渲染，主区域向左铺满。侧栏开关与新任务住工具栏左胶囊
  // （shell/Toolbar.tsx），开合不换容器；折叠期间列表不可达，要切会话先展开。
  // Archived / Settings 的入口本来就只在右栏底部（2026-09-22 裁决），
  // 右栏不折叠。
  if (props.collapsed) {
    return null;
  }

  const linkedShare: LinkedShareScope = { remote, teams, links: cloudLinks, now, onOpenCloudSettings };
  return (
    <ReferredContext.Provider value={referredIds}>
    <LinkedShareContext.Provider value={linkedShare}>
    <aside
      ref={asideRef}
      className="sidebar"
      style={{
        width,
        flex: `0 0 ${width}px`,
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-3)",
        // 顶部不留白：顶行要坐到卡顶（与 .pane 的页头同一条中心线，对齐红绿灯）；
        // 底部留白与拖宽热区同步（top: var(--space-3)）
        padding: "0 var(--space-3) var(--space-2)",
        background: "transparent",
        // 拖动中禁过渡：160ms 的宽度动画会让跟手变成拖一根皮筋
        transition: resizing ? "none" : "width var(--duration-fast) var(--ease-standard)",
      }}
    >
      {/*
        #248 的 Safari 式工具栏之后侧栏没有顶行了（字标与星云同在左下角停机坪）；
        专注 / 浏览工作区文件时换掉的是模式页签 + 新任务大按钮 + 列表这一整段，
        左下角的用量格与星云照常在（专注中星云要说话）。
      */}
      {filesBody !== null ? (
        filesBody
      ) : (
      <>
      <div role="tablist" className="mode-tabs" style={{ display: "flex", gap: 4 }}>
        <ModeChip active={chatMode} title={t.sidebar.chatModeTip} onClick={() => switchMode("chat")}>
          {t.sidebar.chatMode}
        </ModeChip>
        <ModeChip active={props.appMode === "agent"} title={t.sidebar.agentModeTip} onClick={() => switchMode("agent")}>
          {t.sidebar.agentMode}
        </ModeChip>
        {subSessionsOn && (
          <ModeChip
            active={props.appMode === "orchestrate"}
            title={t.sidebar.orchestrateTip}
            onClick={() => switchMode("orchestrate")}
          >
            {t.sidebar.orchestrate}
            {/* 阶段标签：编排仍在打磨。产品阶段名，中英文界面都写 Beta，不进 i18n */}
            <span className="mode-tab-stage">Beta</span>
          </ModeChip>
        )}
      </div>

      {listView && (selecting || moveNote !== null) && (
        <div style={{ display: "grid", gap: "var(--space-1)" }}>
          {selecting && (
            <div className="sidebar-selection-bar" title={t.sidebar.selectHint}>
              <span>{batch.length === 0 ? t.sidebar.checkHint : t.sidebar.selectedCount(batch.length)}</span>
              <Menu
                items={moveTargetItems(t, session.workspaces, batch, undefined, moveBatch)}
                align="end"
                panelMinWidth={160}
                panelMaxWidth={240}
                trigger={({ open: menuOpen, toggle }) => (
                  // 带字的按钮：多选条上唯一的动作，光一个图标读不出「这是迁移」
                  <button
                    type="button"
                    className="sidebar-selection-move"
                    aria-expanded={menuOpen}
                    title={batch.length === 0 ? t.sidebar.checkHint : t.sidebar.moveCount(batch.length)}
                    disabled={batch.length === 0}
                    onClick={toggle}
                  >
                    <Icon name="folder-sync" size={13} strokeWidth={1.8} />
                    {t.sidebar.moveTo}
                  </button>
                )}
              />
              <IconButton
                label={t.sidebar.clearSelection}
                title={t.sidebar.clearSelection}
                size={24}
                onClick={clearSelection}
                style={{ borderRadius: "var(--radius-xs)", color: "var(--color-text-secondary)" }}
              >
                <Icon name="x" size={14} strokeWidth={1.8} />
              </IconButton>
            </div>
          )}
          {moveNote !== null && (
            <p className="sidebar-move-note" role="status">
              <Icon name="triangle-alert" size={13} strokeWidth={1.8} />
              {moveNote}
            </p>
          )}
        </div>
      )}

      {/*
        标题行左端的返回键是子视图的**显式出口**。以前出去只能再点一次底部那条 toggle，
        而它既不像一个「返回」，又会在归档空了时禁用。这是一个子视图，子视图就该在它自己的
        标题旁边带着回去的路。标题与工作区选择条**钉在列表外面**：列表滚下去了，一排工作区还在手边。
      */}
      {props.showArchived && !overlayOpen && (
        // minmax(0,1fr)：不加的话 grid 的 auto 列按选择条的内容宽撑开，横向滚动永远触发不了
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr)", gap: "var(--space-1)", paddingBottom: "var(--space-1)", ...subviewEdge.edgeStyle }}>
          <div style={{ display: "flex", alignItems: "center", gap: "var(--space-1)" }}>
            <IconButton
              label={t.sidebar.backToTasks}
              title={t.sidebar.backToTasksTip}
              size={20}
              onClick={() => props.onShowArchived(false)}
              style={{ borderRadius: "var(--radius-xs)", color: "var(--color-text-secondary)" }}
            >
              <Icon name="chevron-left" size={13} strokeWidth={1.8} />
            </IconButton>
            <NodeLabel>{t.sidebar.archived}</NodeLabel>
          </div>
          {!chatMode && (
            <WorkspaceFilterBar
              options={archivedOptions}
              workspaces={session.workspaces}
              selected={archivedFilter}
              onSelect={setArchivedFilter}
            />
          )}
        </div>
      )}

      {/* 切换钉在列表外：列表滚下去了，换一边的键还在手边 */}
      {listView && props.appMode === "agent" && sideSwitch}

      <div
        className="scroll sidebar-list"
        ref={listEdges.ref}
        data-fade={props.appMode === "orchestrate" && listEdges.edges.fade ? "true" : undefined}
        style={{ flex: 1, minHeight: 0, "--sidebar-scrollbar": `${listEdges.edges.gap}px` } as React.CSSProperties}
        onScroll={(event) => {
          subviewEdge.onScroll(event);
          listEdges.onScroll();
        }}
      >
        {props.showArchived && !overlayOpen && chatMode ? (
          <>
            {archivedChats.length === 0 && <Empty icon={FEATURE_ICON.archived}>{t.sidebar.noArchivedChats}</Empty>}
            {archivedChats.map((meta) => (
              <SessionRow key={meta.id} meta={meta} session={session} active={meta.id === openId} onClick={() => open(meta.id)} moveIds={[meta.id]} onMove={moveBatch} chatShare={chatShare} handoff={props.chatHandoff} />
            ))}
          </>
        ) : props.showArchived && !overlayOpen ? (
          <>
            {/*
              空了也停在这里、显示空态（2026-09-27 wafo：空的时候自动弹回主列表，点入口像按钮坏了）。
              以前会自动退回，是因为出口只有底部那条会在 0 条时禁用的入口——现在标题旁有返回键、
              入口常驻右栏，死胡同已不存在。
            */}
            {archived.length === 0 && <Empty icon={FEATURE_ICON.archived}>{t.sidebar.noArchived}</Empty>}
            {archived.length > 0 && archivedGroups.length === 0 && (
              <Empty icon={FEATURE_ICON.archived}>{t.sidebar.wsFilterNoneIn(filterName(archivedFilter))}</Empty>
            )}
            {archivedGroups.map((group) => (
              <div key={group.workspace?.id ?? "tasks"} style={{ marginBottom: "var(--space-2)" }}>
                <WsGroupHead workspace={group.workspace} count={group.items.length} />
                {group.items.map((meta) => (
                  <SessionRow
                    key={meta.id}
                    meta={meta}
                    session={session}
                    active={meta.id === openId}
                    onClick={() => open(meta.id)}
                    moveIds={[meta.id]}
                    onMove={moveBatch}
                    shared={cloudLinks.some((link) => link.localWorkspaceId === meta.workspaceId)}
                  />
                ))}
              </div>
            ))}
          </>
        ) : settingsOpen ? (
          <>
            <NodeLabel>{t.common.settings}</NodeLabel>
            {SETTINGS_TABS.filter((tab) => settingsTabShown(tab.id, { computerUse, paper: paperOn, office: officeOn, browser: browserOn })).map((tab) => (
              <NavRow
                key={tab.id}
                icon={tab.icon}
                label={t.settings.tabs[tab.id]}
                active={props.settingsTab === tab.id}
                onClick={() => props.onSettingsTab(tab.id)}
              />
            ))}
          </>
        ) : chatMode ? (
          <>
            <NodeHeader
              label={t.sidebar.chats}
              addLabel={t.sidebar.newChat}
              addIcon="plus"
              onAdd={() => startNew(() => session.newTask())}
            />
            {sessionList.error !== null && <ListError message={sessionList.error} onRetry={session.reloadSessions} />}
            {session.loads.sessions.kind === "loading" && liveChats.length === 0 ? (
              <Empty busy>{t.sidebar.loadingTasks}</Empty>
            ) : liveChats.length === 0 ? (
              <Empty icon="message-circle">{t.sidebar.noChats}</Empty>
            ) : (
              liveChats.map((meta) => (
                <SessionRow key={meta.id} meta={meta} session={session} active={meta.id === openId} onClick={() => open(meta.id)} moveIds={[meta.id]} onMove={moveBatch} chatShare={chatShare} handoff={props.chatHandoff} />
              ))
            )}
          </>
        ) : props.appMode === "orchestrate" ? (
          <>
            <NodeHeader
              label={t.agents.header}
              inset
              addLabel={t.sidebar.addWorkspace}
              addIcon="folder-plus"
              addMenu={addWorkspaceMenu}
            />
            {creatingWorkspace && (
              <div style={{ padding: "var(--space-1)" }}>
                <InlineName
                  editing
                  value=""
                  placeholder={t.sidebar.workspaceName}
                  onCommit={(name) => {
                    setCreatingWorkspace(false);
                    const trimmed = name.trim();
                    if (trimmed !== "") session.createWorkspace(trimmed);
                  }}
                  onCancel={() => setCreatingWorkspace(false)}
                />
              </div>
            )}
            {workspaceList.error !== null && <ListError message={workspaceList.error} onRetry={session.reloadWorkspaces} />}
            {workspaceList.body === "loading" ? (
              <Empty busy>{t.sidebar.loadingWorkspaces}</Empty>
            ) : workspaceList.body === "empty" ? (
              <Empty icon="folder" exit={{ label: t.sidebar.noWorkspaceExit, onClick: session.addWorkspace }}>
                {t.sidebar.noWorkspace}
              </Empty>
            ) : workspaceList.body === "list" ? (
              orderAgentRows(
                [null, ...session.workspaces].map((workspace) => {
                  const summary = scopeSummary(session.sessions, workspace?.id ?? null, agentStates ?? NO_STATES, openId);
                  const activity = agentStates === null ? undefined : rowActivityOf(session.sessions, workspace?.id ?? null, agentStates);
                  return { workspace, summary, activity };
                }),
                (row) => ({ pinned: row.workspace === null, waiting: row.summary.waiting, lastActive: row.summary.lastActive }),
              ).map(({ workspace, summary, activity }) => (
                <AgentRow
                  key={workspace?.id ?? "home"}
                  workspace={workspace}
                  binaryPartner={binaryPartnerOf(workspace, session.workspaces)}
                  summary={summary}
                  activity={activity}
                  active={activeAgentId === (workspace?.id ?? null)}
                  designing={props.designingWorkspaceId === (workspace?.id ?? null) && workspace !== null}
                  now={now}
                  onOpen={() =>
                    // 盖着设置 / 周看板时先退掉，再落到这座星系自己的 New Task 页
                    startNew(() => (workspace === null ? session.newTask() : session.newTaskIn(workspace)))
                  }
                  onRename={(name) => workspace !== null && session.renameWorkspace(workspace.id, name)}
                  onRemove={() => workspace !== null && session.removeWorkspace(workspace.id)}
                  onBrowse={() => workspace !== null && props.onBrowseWorkspace(workspace.id)}
                  onDesign={() => workspace !== null && props.onDesignGalaxy(workspace.id)}
                />
              ))
            ) : null}
          </>
        ) : filtered && scoped.length === 0 && side !== "linked" ? (
          /*
            筛选扑空：「工作区」标题行留着——筛选键就住在它上面，标题没了筛选也就关不掉了；
            下面一条空态说清「为什么什么都没有」，并直接给一个清掉筛选的出口（分开看时筛选键在切换那一行）
          */
          <>
            {side === null && workspacesHeader}
            <Empty icon="list-filter" exit={{ label: t.sidebar.filterClear, onClick: clearFilters }}>
              {filterEmptyText(ageDays !== null && beforeAge.length > 0 ? ageDays : null, t)}
            </Empty>
          </>
        ) : (
          <>
            {/*
              「共享工作区」节：在「工作区」节上面（2026-12-05 用户定），同一套节标题。
              没开数据源（remote === null，不用这个功能的人）时整节不出现，不占一行。
              筛选（星标 / 时间范围）只管本地会话，开着时整节不出现，免得「筛过的列表」里混着没筛的东西；
              分开看时互联那一边只有它，筛选不管它。
            */}
            {remote !== null && (remote !== "loading" || remoteSlow) && (side === null ? !filtered : side === "linked") && (
              <SharedSection
                cards={cardsOn}
                bare={side === "linked"}
                actsSlot={linkedActsSlot}
                chat={props.remoteChat}
                active={active}
                nav={sectionNavKey({
                  overlay: props.overlay,
                  remoteChat: props.remoteChat.activeId,
                  teammates: props.remoteChat.teammatesShown,
                  local: openId,
                  files: props.filesView,
                  newTask: props.newTaskSignal,
                })}
                onChanged={() => void api.remote.list().then((next) => setRemote(next))}
                onOpenCloudSettings={props.onOpenCloudSettings}
                snapshot={remote}
                groups={groups}
                onGroups={setGroups}
                opened={remoteOpened.opened}
                onRetry={(ref) => api.remote.retry(ref).then((next) => setRemote(next))}
              />
            )}
            {side !== "linked" && (
            <>
            {side === null && workspacesHeader}
            {!workspacesShut && (!filtered || workspaceMatches.length > 0) && (
              <>
                {creatingWorkspace && (
                  // 就地命名：与工作区组头同一套 icon 槽与行高，像「正在出生的那一行」。
                  // Enter 提交、Esc 放弃；失焦即提交（InlineName 的死规矩），空名不提交
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "24px 24px minmax(0,1fr)",
                      alignItems: "center",
                      gap: "var(--space-1)",
                      minHeight: "var(--control-height-md)",
                    }}
                  >
                    <span />
                    <span
                      style={{
                        display: "grid",
                        placeItems: "center",
                        width: 24,
                        height: 24,
                        color: "var(--color-text-secondary)",
                      }}
                    >
                      <Icon name="folder" size={14} strokeWidth={1.8} />
                    </span>
                    <InlineName
                      editing
                      value=""
                      placeholder={t.sidebar.workspaceName}
                      onCommit={(name) => {
                        setCreatingWorkspace(false);
                        const trimmed = name.trim();
                        if (trimmed !== "") session.createWorkspace(trimmed);
                      }}
                      onCancel={() => setCreatingWorkspace(false)}
                    />
                  </div>
                )}
                {/*
                  读失败时错误行贴在列表上方，旧列表照常列（失败不清空手里那份）；
                  只有从没读成功过才是空空的错误行 + 什么都不列（none）。
                */}
                {workspaceList.error !== null && (
                  <ListError message={workspaceList.error} onRetry={session.reloadWorkspaces} />
                )}
                {workspaceList.body === "loading" ? (
                  <Empty busy>{t.sidebar.loadingWorkspaces}</Empty>
                ) : workspaceList.body === "empty" ? (
                  <Empty icon="folder" exit={{ label: t.sidebar.noWorkspaceExit, onClick: session.addWorkspace }}>
                    {t.sidebar.noWorkspace}
                  </Empty>
                ) : workspaceList.body === "list" ? (
                  workspaceMatches.map((workspace) => (
                    <WorkspaceGroup
                      key={workspace.id}
                      workspace={workspace}
                      sessions={scoped.filter((m) => m.workspaceId === workspace.id)}
                      session={session}
                      openId={openId}
                      unread={props.unread}
                      folded={isGroupFolded(groups, foldKeyForWorkspace(workspace.id))}
                      onToggleFold={() =>
                        setGroups((current) =>
                          toggleGroupFold(current, foldKeyForWorkspace(workspace.id)),
                        )
                      }
                      limit={limitFor(foldKeyForWorkspace(workspace.id))}
                      expanded={ageDays === null && groups.pages.has(foldKeyForWorkspace(workspace.id))}
                      count={ageDays === null ? undefined : scoped.filter((m) => m.workspaceId === workspace.id).length}
                      onMore={() =>
                        setGroups((current) => showMoreInGroup(current, foldKeyForWorkspace(workspace.id)))
                      }
                      onLess={() =>
                        setGroups((current) => showLessInGroup(current, foldKeyForWorkspace(workspace.id)))
                      }
                      onNewTask={() => {
                        // 新任务落进这个组——先展开，不能让会话落进一个收着的组里无声无息
                        setGroups((current) =>
                          unfoldGroup(current, foldKeyForWorkspace(workspace.id)),
                        );
                        // 插件页只占主槽、侧栏列表还在：新任务要把它退掉，不然点了没反应
                        startNew(() => session.newTaskIn(workspace));
                      }}
                      onRename={(name) => session.renameWorkspace(workspace.id, name)}
                      onRemove={() => session.removeWorkspace(workspace.id)}
                      onBrowse={() => props.onBrowseWorkspace(workspace.id)}
                      onDesign={() => props.onDesignGalaxy(workspace.id)}
                      designing={props.designingWorkspaceId === workspace.id}
                      checking={checkFor === workspace.id}
                      onStartChecking={() => startChecking(workspace.id)}
                      onDoneChecking={clearSelection}
                      isChecked={(id) => selection.ids.has(id)}
                      rowActive={rowActive}
                      onRowClick={clickRow}
                      moveIdsFor={moveIdsFor}
                      onMove={moveBatch}
                      shared={cloudLinks.some((link) => link.localWorkspaceId === workspace.id)}
                      share={
                        remote === "loading" || remote === null ? null : (
                          <WorkspaceShare
                            localWorkspaceId={workspace.id}
                            remote={remote}
                            link={cloudLinks.find((link) => link.localWorkspaceId === workspace.id)}
                            now={now}
                            onOpenCloudSettings={props.onOpenCloudSettings}
                          />
                        )
                      }
                    />
                  ))
                ) : null}
              </>
            )}

            {(!filtered || loose.length > 0) && (
              <div style={{ marginTop: "var(--space-3)" }}>
                {/**
                  TASKS 节点列的是**落盘的会话**。今天全部会话都挂在这里而不是挂到
                  **不属于任何工作区**的那些。这就是设计系统里 TASKS 与 WORKSPACES
                  两个节点的区别，也是「+ New task」与工作区那个「+」的区别。
                */}
                <NodeHeader
                  label={t.sidebar.tasks}
                  addLabel={t.common.newTask}
                  addIcon="plus"
                  onAdd={() => {
                    // 同上：新任务落 TASKS，先展开再建
                    setGroups((current) => unfoldGroup(current, TASKS_FOLD_KEY));
                    startNew(() => session.newTask());
                  }}
                  count={ageDays === null ? undefined : loose.length}
                  folded={tasksFolded}
                  onToggleFold={
                    loose.length > 0
                      ? () => setGroups((current) => toggleGroupFold(current, TASKS_FOLD_KEY))
                      : undefined
                  }
                />
                {sessionList.error !== null && (
                  <ListError message={sessionList.error} onRetry={session.reloadSessions} />
                )}
                {sessionList.body === "loading" ? (
                  <Empty busy>{t.sidebar.loadingTasks}</Empty>
                ) : sessionList.body === "none" ? null : sessionList.body === "empty" ? (
                  <Empty icon="message-square">{t.sidebar.noTask}</Empty>
                ) : tasksFolded ? null : (
                  <>
                    {looseVisible.map((meta) => (
                      <SessionRow
                        key={meta.id}
                        meta={meta}
                        session={session}
                        active={rowActive(meta.id)}
                        onClick={(event) => clickRow(meta.id, event)}
                        moveIds={moveIdsFor(meta.id)}
                        onMove={moveBatch}
                      />
                    ))}
                    <ShowMoreRow
                      hidden={loose.length - looseVisible.length}
                      next={nextPageSize(TASKS_FOLD_KEY, loose.length - looseVisible.length)}
                      expanded={ageDays === null && groups.pages.has(TASKS_FOLD_KEY)}
                      onMore={() => setGroups((current) => showMoreInGroup(current, TASKS_FOLD_KEY))}
                      onLess={() => setGroups((current) => showLessInGroup(current, TASKS_FOLD_KEY))}
                    />
                  </>
                )}
              </div>
            )}
            </>
            )}
          </>
        )}
      </div>
      </>
      )}

      {/**
       * 左下角的 7 天 token 用量格 + 星云能量体：常驻（不是实验功能），
       * 宽度钉在 216px（SIDEBAR_WIDTH_MIN 的内容宽），侧栏拖宽时保持左对齐。
       * 折叠态（48px 图标条）不渲染——那里放不下 7 格。
       */}
      <UsageMeter running={anyRunning} pet={props.usagePet} onPetChange={props.onUsagePetChange} petSay={props.usageSay} petCard={props.usageCard} />
    </aside>
    {/*
      拖宽热区：侧栏外缘以内的 4px（卡片右缘到侧栏外缘之间）。侧栏外缘右边那道缝归列表的滚动条（见 .sidebar-list），
      热区与滚动条轨道一个像素都不共用：滚动条宽过那道缝时（量出来的 --sidebar-scrollbar），热区右缘跟着让到轨道左边。
      不压在对话面上（那会抢走对话面左缘那一条的点击）。定位基准是 `.layer`（唯一带 position 的祖先）。
      绝对定位不占 flex 位，不会给 .layer 多出一列。
    */}
    <span
      onPointerDown={startResize}
      onDoubleClick={() => props.onWidthCommit(SIDEBAR_WIDTH_DEFAULT)}
      title={t.common.dragResize}
      style={{
        position: "absolute",
        left: `calc(min(var(--space-3) + ${width}px, var(--space-3) * 2 + ${width}px - ${listEdges.edges.gap}px) - var(--space-1))`,
        top: "var(--titlebar-row)",
        bottom: "var(--space-3)",
        width: "var(--space-1)",
        cursor: "col-resize",
        zIndex: 5,
      }}
    />
    </LinkedShareContext.Provider>
    </ReferredContext.Provider>
  );
}

/** 会话行就地改名的输入框：高度不超过标题那一行，左右的内边距用负外边距抵掉，字与标题从同一处起 */
const ROW_EDITOR_STYLE: React.CSSProperties = {
  height: 20,
  fontSize: "var(--font-size-base)",
  padding: "0 4px",
  margin: "0 -4px",
  width: "calc(100% + 8px)",
};

/** 被共享着的会话引用、开给了同伴的会话 id（referredByLink）；Sidebar 根上给，会话行读 */
const ReferredContext = createContext<ReadonlySet<string>>(new Set());

/** 行菜单「共享到互联电脑…」要看的快照、团队与关联；Sidebar 根上给，会话行读。缺席 = 没有这一项 */
const LinkedShareContext = createContext<LinkedShareScope | undefined>(undefined);

/**
 * 一个工作区，连同它自己的会话。
 *
 * **行首的 chevron 折叠这一组**：会话开得太多时，把不看的组收起来。开合只认
 * chevron（VS Code 同款纪律）——行身保持双击改名一条干净的路，两个手势不打架。
 * 折叠只藏会话行，工作区头永远在：归属关系不能跟着藏掉。
 *
 * 改名走**双击名字**：设计系统的纪律是克制，288px 的一行里再挂一个铅笔键
 * 就开始堆图标了；tooltip 负责把这句话讲出来（*Tooltips carry the second half
 * of the sentence*）。移除走两段式，和删会话一致。
 */
function WorkspaceGroup(props: {
  workspace: Workspace;
  sessions: SessionMeta[];
  session: ChatSession;
  openId: string | null;
  /** 未读（后台完成没看过的）会话 id 集：行首画未读点 */
  unread: ReadonlySet<string>;
  folded: boolean;
  onToggleFold: () => void;
  /** 眼下最多列几条（groupVisibleLimit；时间范围开着时是 Infinity）；expanded = 点过 Show more */
  limit: number;
  expanded: boolean;
  /** 时间范围开着时组头写这一组命中的条数；undefined = 不写 */
  count?: number | undefined;
  onMore: () => void;
  onLess: () => void;
  onNewTask: () => void;
  onRename: (name: string) => void;
  onRemove: () => void;
  /** 悬停的「查看工作区文件」 */
  onBrowse: () => void;
  /** 悬停的画笔键：星系设计面板（原型）；整行点击只管开合，不碰它 */
  onDesign: () => void;
  /** 星系设计面板正开着这个工作区 */
  designing: boolean;
  /** 这一组正处在勾选态（悬停的「迁移任务…」进入；不弹窗，行首出勾选框） */
  checking: boolean;
  onStartChecking: () => void;
  /** 组头的「完成」：退出勾选态、清掉多选 */
  onDoneChecking: () => void;
  isChecked: (id: string) => boolean;
  /** 多选：行高亮、点击、行菜单「移到…」的目标与执行（Sidebar 持有状态） */
  rowActive: (id: string) => boolean;
  onRowClick: (id: string, event: React.MouseEvent) => void;
  moveIdsFor: (id: string) => readonly string[];
  onMove: (ids: readonly string[], target: string | null) => void;
  /** 共享到互联电脑的键（WorkspaceShare）；没开互联电脑功能时是 null */
  share: React.ReactNode;
  /** 正共享着：共享键常显（不藏进悬停簇），删除的二次确认说明会停止共享并删云端副本 */
  shared: boolean;
}) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  // 只列前 limit 条，其余收进「Show N more」；每点一次多放一页。打开着的那条恒可见
  const visible = visibleWithOpen(props.sessions, props.limit, props.openId);
  // 折叠时组头上的运行态汇总：组收起来就看不到行，这是「里面还有东西在干活 / 在等你」
  // 的唯一信号（2026-10-30 用户点名）。展开时行自己说，组头不重复
  const agg = props.folded ? aggregateRunStates(props.sessions.map((meta) => runStateOf(props.session, meta))) : [];

  const commit = () => {
    if (editing !== null) props.onRename(editing);
    setEditing(null);
  };

  return (
    <div
      // 组本身不再垫 padding：之前上下各 8px 加 28 的行高 = 44，三个空组排在一起
      // 比下方 32px 的任务行松一截，像三块各自为政的卡（2026-09-21 wafo）。
      // 组头行高改成与 NavRow 同一个 token，两种行在同一张列表里等高。
      className="workspace-group"
      onMouseLeave={() => setArmed(false)}
    >
      <div
        className="ws-head"
        // 整行点一下就开合（2026-11-23 用户：只有文件夹图标能点，点名字没反应，看着像没有折叠键）。
        // 行里的动作键、勾选态「完成」、改名输入框各管各的，不触发开合。
        // 双击名字改名：第一下 click 已经翻了一次，dblclick 里翻回来，开合状态不变、进入改名
        onClick={(event) => {
          // 双击里的第二下 click（detail 2）不翻：第一下翻了一次，dblclick 再翻回来
          if (editing !== null || event.detail > 1) return;
          if ((event.target as HTMLElement).closest("button:not(.ws-fold), input") !== null) return;
          if ((event.target as HTMLElement).closest(".ws-fold") !== null) return;
          props.onToggleFold();
        }}
        style={{
          display: "grid",
          // 22px 的文件夹格 = 图标左右各 --space-1：图标落在会话行图标槽那一列，名字落在会话标题那一列
          // （两条左起线，见 styles.css 的 .workspace-group）
          gridTemplateColumns: props.count === undefined ? "22px minmax(0,1fr) auto" : "22px minmax(0,1fr) auto auto",
          alignItems: "center",
          gap: "var(--space-1)",
          minHeight: "var(--control-height-md)",
        }}
      >
        {/*
          文件夹图标本身就是开合键（Kimi 同款：打开的文件夹 = 展开，合上的 = 收起），
          不再另摆一个 chevron 占一列——那一列把工作区名推到了第四条左起线上。
          开合仍只认这一个键，名字留给双击改名，两个手势不打架。空组没有可折的，图标只是图标。
        */}
        {/* 键盘可达的开合键（Tab 到这里按空格 / 回车）；空工作区也能开合，展开后给一行「在这里新建」 */}
        <button
          type="button"
          className="ws-fold"
          aria-label={props.folded ? t.sidebar.expandGroup : t.sidebar.collapseGroup}
          aria-expanded={!props.folded}
          title={props.folded ? t.sidebar.expandGroup : t.sidebar.collapseGroup}
          onClick={props.onToggleFold}
        >
          <Icon name={props.folded ? "folder" : "folder-open"} size={14} strokeWidth={1.8} />
        </button>

        {editing === null ? (
          <strong
            title={t.sidebar.workspacePathTip(props.workspace.path)}
            onDoubleClick={() => {
              // 双击的第一下 click 已经开合过一次，翻回来
              props.onToggleFold();
              setEditing(props.workspace.name);
            }}
            style={{
              minWidth: 0,
              fontSize: "var(--font-size-base)",
              fontWeight: "var(--weight-semibold)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              cursor: "pointer",
            }}
          >
            {/* 名字原样显示——「名字 == 路径」的老数据在 store 读时已治；悬停 tooltip 看全路径 */}
            {props.workspace.name}
          </strong>
        ) : (
          <input
            autoFocus
            value={editing}
            onChange={(event) => setEditing(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit();
              // Esc 放弃这次改名，不留一个半截名字
              if (event.key === "Escape") setEditing(null);
            }}
            style={{
              minWidth: 0,
              width: "100%",
              height: 22,
              padding: "0 4px",
              border: 0,
              borderRadius: "var(--radius-xs)",
              background: "var(--color-bg-panel)",
              color: "var(--color-text-primary)",
              fontFamily: "var(--font-family-base)",
              fontSize: "var(--font-size-base)",
              fontWeight: "var(--weight-semibold)",
              outline: "none",
              boxShadow: "var(--focus-ring)",
            }}
          />
        )}

        {/*
          行尾：静止时只有折叠组的运行态汇总（有才画）；悬停组头 / 键盘聚焦 / 菜单开着 / 删除已按下一次
          才换成动作簇（迁移任务、查看文件、删除、在这里新建任务）。动作簇静止时**不占位**
          （styles.css 的 .ws-head-acts）：以前四颗隐形按钮常年占着 ~90px，工作区名被截成「ddpm-gener…」。
          勾选态的「完成」是出口，常显。
        */}
        <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "var(--space-0-5)" }}>
          {agg.length > 0 && (
            <span className="run-agg ws-agg" aria-label={agg.map((a) => `${runStateLabel(a.state, t)} ${a.count}`).join(" · ")}>
              {agg.map((a) => (
                <span key={a.state} title={runStateLabel(a.state, t)}>
                  <StatusPie state={a.state} />
                  {a.count}
                </span>
              ))}
            </span>
          )}
          {props.checking && (
            <button type="button" className="sidebar-selection-move" onClick={props.onDoneChecking}>
              {t.sidebar.checkDone}
            </button>
          )}
          {props.shared && props.share}
          <span className="ws-head-acts" data-armed={armed || undefined} data-designing={props.designing || undefined}>
            {!props.shared && props.share}
            <IconButton
              label={props.designing ? t.galaxyDesigner.diyOpen : t.galaxyDesigner.diy}
              title={props.designing ? t.galaxyDesigner.diyOpen : t.galaxyDesigner.diy}
              size={20}
              active={props.designing}
              className="ws-diy"
              onClick={props.onDesign}
              style={{ borderRadius: "var(--radius-xs)", color: props.designing ? "var(--color-text-primary)" : "var(--color-text-tertiary)" }}
            >
              <Icon name="paintbrush" size={14} strokeWidth={1.8} />
            </IconButton>
            {!props.checking && props.sessions.length > 0 && (
              <IconButton
                label={t.sidebar.moveTasks}
                title={t.sidebar.moveTasks}
                size={20}
                onClick={props.onStartChecking}
                style={{ borderRadius: "var(--radius-xs)", color: "var(--color-text-tertiary)" }}
              >
                <Icon name="folder-sync" size={14} strokeWidth={1.8} />
              </IconButton>
            )}
            <IconButton
              label={t.focus.browseFiles}
              title={t.focus.browseFiles}
              size={20}
              onClick={props.onBrowse}
              style={{ borderRadius: "var(--radius-xs)", color: "var(--color-text-tertiary)" }}
            >
              <Icon name="list-tree" size={14} strokeWidth={1.8} />
            </IconButton>
            <IconButton
              label={armed ? t.sidebar.removeArmed : t.sidebar.remove}
              title={armed ? (props.shared ? t.share.removeArmedTip : t.sidebar.removeArmedTip) : t.sidebar.removeTip}
              size={20}
              onClick={() => (armed ? props.onRemove() : setArmed(true))}
              style={{
                borderRadius: "var(--radius-xs)",
                color: armed ? "var(--color-danger)" : "var(--color-text-tertiary)",
              }}
            >
              <Icon name="trash-2" size={11} />
            </IconButton>
            <IconButton label={t.sidebar.newTaskInWorkspace} size={20} onClick={props.onNewTask} style={{ borderRadius: "var(--radius-xs)" }}>
              <Icon name="plus" size={14} />
            </IconButton>
          </span>
        </span>

        {/* 命中条数：单独占一列、不随悬停变（它是信息，不是动作） */}
        {props.count !== undefined && <GroupCount n={props.count} />}
      </div>

      {!props.folded && (
        // 子项缩进到父项名字下（styles.css 的 .tree-children）：侧栏是索引，层级只能靠缩进读
        <div className="tree-children">
          {props.sessions.length === 0 && (
            // 空工作区展开后不是一片空白：一行灰字，点了就在这里新建任务
            <NavRow
              icon="plus"
              label={t.sidebar.emptyWorkspaceNew}
              active={false}
              tone="var(--color-text-tertiary)"
              onClick={props.onNewTask}
              style={{ color: "var(--color-text-tertiary)" }}
            />
          )}
          {visible.map((meta) => (
            <SessionRow
              key={meta.id}
              meta={meta}
              session={props.session}
              active={props.rowActive(meta.id)}
              onClick={(event) => props.onRowClick(meta.id, event)}
              checkbox={props.checking ? props.isChecked(meta.id) : undefined}
              moveIds={props.moveIdsFor(meta.id)}
              onMove={props.onMove}
              shared={props.shared}
            />
          ))}
          <ShowMoreRow
            hidden={props.sessions.length - visible.length}
            next={nextPageSize(foldKeyForWorkspace(props.workspace.id), props.sessions.length - visible.length)}
            expanded={props.expanded}
            onMore={props.onMore}
            onLess={props.onLess}
          />
        </div>
      )}
    </div>
  );
}

/**
 * 「共享工作区」节（在「工作区」节上面）：节标题与「工作区」「任务」同一套 NodeHeader（可开合、悬停出新建键），
 * 下面是一个个共享工作区组。一个共享工作区 = 某台服务器上的一个目录 + 一起用它的人，名字由用户起
 * （「orbita」和周航、「生成模型」和 Sam）。
 * 新建（选服务器、选目录、起名）还没接上：点了在节里写一句「原型未接上」，不假装成功。
 * 一个都没有时只留一句空态——整节是否出现由调用方按「开没开数据源」定，不用这个功能的人看不到它。
 */
/** 新建共享工作区那一串的状态（菜单里选互联电脑 → 选文件夹；菜单外起名） */
type NewSharedStage =
  | { stage: "idle" }
  | { stage: "computers" }
  | { stage: "pick"; picked: string | null }
  | { stage: "folder"; computer: CloudComputer; path: string | null; listing: CloudListDirsResult | null; home: string | null };

/**
 * 菜单外就地的那一行：name = 选好了文件夹、给工作区起名；folder = 在 parent 里新建文件夹（名字也就是工作区的名字）。
 * busy = 已经交给互联电脑了：那一行变灰、说正在做什么，不能再改；失败回到能改的样子
 */
type SharedNamingState = (
  | { kind: "name"; computer: CloudComputer; dir: string }
  | { kind: "folder"; computer: CloudComputer; parent: string }
) & {
  busy: string | null;
  /** 互联电脑已经登记好了，等它出现在快照里（那之前这一行照旧说正在做） */
  landed?: string;
  /** 侧栏顶上那一句是这一行说的（名字不合格、登记失败）：名字一改、一放弃就收掉 */
  warned?: boolean;
};

/** 登记好了之后，最多等它出现在快照里这么久 */
const LANDING_WAIT_MS = 60_000;

/**
 * 新建共享工作区：菜单内容随阶段换（同会话行「移到…」那种 keepOpen 的二段式），起名在菜单外就地一行。
 * 互联电脑名单在挂载时读一次（决定「+」是开菜单还是去设置），每次打开菜单再读一次。
 */
function useNewSharedFlow(
  onNote: (message: string | null) => void,
  onChanged: () => void,
  onAdded: (key: string) => void,
  /** 选到一台我还没起名的互联电脑：去设置 › 互联起名（起名之前不能在它上面登记共享工作区） */
  onOpenCloudSettings: () => void,
  /** 快照里的工作区：登记好的那一个出现了，起名那一行才收起 */
  workspaces: readonly RemoteWorkspace[] | null,
  /** 从团队那一行新建：只在这个团队的电脑里选，多于一台才问放哪台 */
  team: CloudTeam | null = null,
) {
  const t = useT();
  const [computers, setComputers] = useState<CloudComputer[] | null>(null);
  const [stage, setStage] = useState<NewSharedStage>({ stage: "idle" });
  const [naming, setNaming] = useState<SharedNamingState | null>(null);
  const loadComputers = (): Promise<CloudComputer[]> =>
    api.remoteSetup.get().then((settings) => {
      setComputers(settings.computers);
      return settings.computers;
    });
  useEffect(() => {
    void loadComputers().catch(() => setComputers([]));
  }, []);
  const openFolder = (computer: CloudComputer, path: string | null): void => {
    setStage((current) => ({ stage: "folder", computer, path, listing: null, home: current.stage === "folder" && current.computer.id === computer.id ? current.home : null }));
    void fetchCloudFolder(computer, path, "workspace").then((result) =>
      setStage((current) =>
        current.stage === "folder" && current.computer.id === computer.id && current.path === path
          ? { stage: "folder", computer, ...result, home: nextHome(current.home, path, result.listing) }
          : current,
      ),
    );
  };
  // Menu 把 onOpenChange 放进 effect 依赖：每次渲染换一个新函数会让它每次渲染都回声一次 open=true，
  // 把菜单拨回第一步。所以给一个稳定的回调，实际处理走 ref 里最新的那份
  const openChangeRef = useRef<(open: boolean) => void>(() => undefined);
  openChangeRef.current = (open: boolean): void => {
    if (!open) {
      setStage({ stage: "idle" });
      return;
    }
    onNote(null);
    setStage({ stage: "computers" });
    void loadComputers().then((list) => {
      if (team === null) {
        const only = list[0];
        if (list.length === 1 && only !== undefined && only.me !== null) openFolder(only, null);
        return;
      }
      const step = newWorkspaceStepOf(team);
      if (step.kind === "ask") setStage({ stage: "pick", picked: null });
      else if (step.kind === "folder") {
        const local = list.find((computer) => computer.id === step.computer.localId);
        if (local !== undefined && local.me !== null) openFolder(local, null);
        else if (local !== undefined) setStage({ stage: "pick", picked: null });
      }
    });
  };
  const onOpenChange = useCallback((open: boolean) => openChangeRef.current(open), []);
  const teamStep = team === null ? null : newWorkspaceStepOf(team);
  const localOf = (localId: string | null): CloudComputer | undefined => computers?.find((computer) => computer.id === localId);
  const pickConfirm = (localId: string | null): void => {
    const local = localOf(localId);
    if (local === undefined) return;
    if (local.me === null) onOpenCloudSettings();
    else openFolder(local, null);
  };
  let items: MenuItem[];
  let footer: ((close: () => void) => React.ReactNode) | undefined;
  if (stage.stage === "pick" && teamStep !== null) {
    const choices = teamStep.kind === "ask" ? teamStep.choices : teamStep.kind === "folder" ? [teamStep.computer] : [];
    items = [
      { id: "pick", label: t.team.pickComputer, header: true },
      ...choices.map(
        (choice): MenuItem => ({
          id: `c:${choice.id}`,
          label: choice.name,
          icon: "server",
          checked: stage.picked === choice.localId,
          keepOpen: true,
          ...(localOf(choice.localId)?.me === null ? { hint: t.cloud.needsName } : {}),
          onSelect: () => setStage({ stage: "pick", picked: choice.localId }),
        }),
      ),
    ];
    const picked = stage.picked;
    footer = () => (
      <div className="team-pick-footer">
        <button type="button" className="pv-btn line" data-confirm disabled={picked === null} onClick={() => pickConfirm(picked)}>
          {t.team.pickConfirm}
        </button>
      </div>
    );
  } else if (stage.stage === "folder") {
    const { computer } = stage;
    const multi = teamStep === null ? (computers?.length ?? 0) > 1 : teamStep.kind === "ask";
    items = cloudFolderItems(stage, t, {
      open: (next) => openFolder(computer, next),
      choose: (here) => {
        setNaming({ kind: "name", computer, dir: here, busy: null });
        setStage({ stage: "idle" });
      },
      newFolder: (here) => {
        setNaming({ kind: "folder", computer, parent: here, busy: null });
        setStage({ stage: "idle" });
      },
      registered: "blocked",
      purpose: "workspace",
      ...(multi
        ? {
            back: {
              id: "back",
              label: teamStep === null ? t.cloud.pickComputer : t.team.pickComputer,
              icon: "chevron-left",
              keepOpen: true,
              onSelect: () => setStage(teamStep === null ? { stage: "computers" } : { stage: "pick", picked: computer.id }),
            },
          }
        : {}),
    });
  } else if (teamStep !== null) {
    items =
      computers === null || stage.stage !== "computers" || teamStep.kind !== "none"
        ? [{ id: "loading", label: t.cloud.checking, icon: "loader-circle" as const, fact: true }]
        : [{ id: "none", label: t.team.noComputer, fact: true }];
  } else {
    items = [
      { id: "pick", label: t.cloud.pickComputer, header: true },
      ...(computers === null
        ? [{ id: "loading", label: t.cloud.checking, icon: "loader-circle" as const, fact: true }]
        : computers.map(
            (computer): MenuItem =>
              computer.me === null
                ? { id: `c:${computer.id}`, label: computer.name, hint: t.cloud.needsName, icon: "server", onSelect: onOpenCloudSettings }
                : {
                    id: `c:${computer.id}`,
                    label: computer.name,
                    subLabel: computer.ssh,
                    subLabelMono: true,
                    icon: "server",
                    keepOpen: true,
                    onSelect: () => openFolder(computer, null),
                  },
          )),
    ];
  }
  /** 回 false = 没交出去（空名字放弃、名字不合格就地说），那一行照旧能改 */
  const commitName = (raw: string): boolean => {
    const target = naming;
    if (target === null || target.busy !== null) return false;
    const name = raw.trim();
    if (name === "") {
      setNaming(null);
      return false;
    }
    if (hasRefusedNameChar(name)) {
      onNote(t.cloud.newFolderProblem.control);
      setNaming({ ...target, warned: true });
      return false;
    }
    if (target.kind === "folder") {
      const problem = cloudFolderNameProblem(name);
      if (problem === "empty") {
        setNaming(null);
        return false;
      }
      if (problem !== null) {
        onNote(problem === "too-long" ? t.cloud.newFolderProblem["too-long"](CLOUD_FOLDER_NAME_MAX) : t.cloud.newFolderProblem[problem]);
        setNaming({ ...target, warned: true });
        return false;
      }
    }
    const dir = target.kind === "folder" ? childDir(target.parent, name) : target.dir;
    onNote(null);
    setNaming({ ...target, busy: name });
    void api.remoteSetup
      .addWorkspace({ computerId: target.computer.id, dir, name, ...(target.kind === "folder" ? { create: true as const } : {}) })
      .then((result) => {
        if (result.ok) {
          setNaming({ ...target, busy: name, landed: dir });
          onChanged();
          onAdded(foldKeyForShared(target.computer.name, dir));
        } else {
          setNaming({ ...target, busy: null, warned: true });
          onNote(t.cloud.addFailed[result.failure](target.computer.name));
        }
      })
      .catch((cause: unknown) => {
        setNaming({ ...target, busy: null, warned: true });
        onNote(cause instanceof Error ? cause.message : String(cause));
      });
    return true;
  };
  const landed = naming?.landed;
  const host = naming?.computer.name;
  const shown = landed !== undefined && workspaces !== null && workspaces.some((workspace) => workspace.host === host && (workspace.dir === landed || workspace.name === naming?.busy));
  useEffect(() => {
    if (landed === undefined) return undefined;
    if (shown) {
      setNaming(null);
      return undefined;
    }
    const timer = setTimeout(() => setNaming((current) => (current?.landed === landed ? null : current)), LANDING_WAIT_MS);
    return () => clearTimeout(timer);
  }, [landed, shown]);
  return {
    computers,
    items,
    footer,
    searchable: stage.stage === "folder",
    onOpenChange,
    naming,
    commitName,
    editName: (): void => {
      const edited = namingEdited(naming);
      if (!edited.clearNote) return;
      setNaming(edited.next);
      onNote(null);
    },
    cancelName: (): void => {
      const cancelled = namingCancelled(naming);
      setNaming(cancelled.next);
      if (cancelled.clearNote) onNote(null);
    },
  };
}

function SharedSection(props: {
  /** 至少有一个团队、互联开着：每个团队一张卡片（团队之外的互联电脑每台一张） */
  cards: boolean;
  /** 分开看的互联一边：没有节标题（切换已经说了），节标题上的「+」画进切换那一行右端的这个格子 */
  bare: boolean;
  actsSlot: HTMLElement | null;
  /** loading = 还在读（只在读得慢时才会画到这里） */
  snapshot: RemoteSnapshot | "loading";
  groups: SidebarGroupState;
  onGroups: (update: (current: SidebarGroupState) => SidebarGroupState) => void;
  /** 主区打开远程会话的次数（openedSince）：重挂时没变，就不再展开用户收起的 */
  opened: number;
  onRetry: (ref: { host: string; dir: string }) => Promise<void>;
  /** 主对话区正开着哪条远程会话（标题、滚进视野）与打开 / 新开它 */
  chat: RemoteChatNav;
  /** 侧栏亮哪一行（sidebarActive）：行高亮只认它，主区放着别的时节里一行都不亮 */
  active: SidebarActive;
  /** 新建 / 移除共享工作区之后：重读一次快照，让这一组出现 / 消失 */
  onChanged: () => void;
  /** 一台互联电脑都没配时「+」去设置 › 互联 */
  onOpenCloudSettings: () => void;
  /** 主区此刻在看什么（会话 / 留言 / 设置 / 文件…）的指纹：变了 = 用户去做别的了，节顶那一句收起 */
  nav: string;
}) {
  const t = useT();
  /**
   * 节顶那一句：回答一次点击的（新建失败、移除失败、连不上时点了新开），不是常驻状态——用户去看别的就收起；
   * 带互联电脑的（因为连不上），那台连上了也收起（sectionNoteStays）
   */
  const [noteState, setNoteState] = useState<SectionNote | null>(null);
  const setNote = (text: string, host: string | null = null): void => setNoteState({ text, host, nav: props.nav });
  const note = noteState !== null && sectionNoteStays(noteState, props.snapshot === "loading" ? null : props.snapshot.workspaces, props.nav) ? noteState.text : null;
  useEffect(() => {
    if (noteState !== null && note === null) setNoteState(null);
  }, [noteState, note]);
  const folded = isGroupFolded(props.groups, SHARED_SECTION_FOLD_KEY);
  /** 互联电脑已经拿掉、快照还没跟上的（host + 工作区 id）：先不画。快照里没有了就忘掉 */
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const goneKey = (workspace: RemoteWorkspace): string => `${workspace.host}\u0000${workspace.id}`;
  const listed = props.snapshot === "loading" ? null : props.snapshot.workspaces;
  useEffect(() => {
    if (listed === null || gone.size === 0) return;
    const still = new Set(listed.map(goneKey));
    if ([...gone].every((key) => still.has(key))) return;
    setGone(new Set([...gone].filter((key) => still.has(key))));
  }, [listed, gone]);
  const snapshot: RemoteSnapshot | "loading" =
    props.snapshot === "loading" || gone.size === 0 ? props.snapshot : { ...props.snapshot, workspaces: props.snapshot.workspaces.filter((workspace) => !gone.has(goneKey(workspace))) };
  /** 刚登记的那一组（快照重读后滚进视野一次，新组排在节的末尾、可能在屏外） */
  const [justAdded, setJustAdded] = useState<string | null>(null);
  const flow = useNewSharedFlow(
    (message) => (message === null ? setNoteState(null) : setNote(message)),
    props.onChanged,
    setJustAdded,
    props.onOpenCloudSettings,
    props.snapshot === "loading" ? null : props.snapshot.workspaces,
  );
  useEffect(() => {
    if (justAdded === null) return;
    const el = document.querySelector(`[data-shared-key="${CSS.escape(justAdded)}"]`);
    if (el === null) return;
    el.scrollIntoView({ block: "nearest" });
    setJustAdded(null);
  }, [justAdded, snapshot]);
  /**
   * 主对话区打开了一条远程会话：它在侧栏里要看得见（同本地 openWorkspaceId 那条纪律）——节与所在共享工作区
   * 各展开一次，再把那一行滚进视野。只在打开的那条变的时候做一次：之后用户再折上，尊重用户。
   */
  const activeId = props.chat.activeId;
  const { onGroups } = props;
  useEffect(() => {
    const workspace = snapshot === "loading" || activeId === null ? undefined : snapshot.workspaces.find((w) => w.sessions.some((s) => s.id === activeId));
    const reveal = claimReveal(revealedOpen, SHARED_SECTION_FOLD_KEY, { opened: props.opened, firstMount: "reveal", needed: workspace !== undefined });
    if (!reveal || workspace === undefined || activeId === null) return undefined;
    const wsKey = foldKeyForShared(workspace.host, workspace.dir);
    onGroups((current) => unfoldGroup(unfoldGroup(current, SHARED_SECTION_FOLD_KEY), wsKey));
    const frame = requestAnimationFrame(() => document.querySelector(`[data-remote-id="${CSS.escape(activeId)}"]`)?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
    // 只认「打开的是哪条」：快照每 5 秒推一次，不能每次都把用户折上的组再打开
  }, [activeId, props.opened]);
  // 打开着的那条在快照里的标题：变了就告诉主对话区（新开的会话第一句发出去后，快照里才有它和它的标题）
  const { onTitle } = props.chat;
  const activeTitle =
    activeId === null || snapshot === "loading"
      ? null
      : (snapshot.workspaces.flatMap((w) => w.sessions).find((s) => s.id === activeId)?.title ?? null);
  useEffect(() => {
    if (activeId !== null && activeTitle !== null && activeTitle !== "") onTitle(activeId, activeTitle);
  }, [activeId, activeTitle, onTitle]);
  const teams = useTeams();
  const grouped =
    teams === null || teams.teams.length === 0 || flow.computers === null || snapshot === "loading" || snapshot.workspaces.length === 0
      ? null
      : workspacesByTeam(teams, flow.computers, snapshot.workspaces).filter((group) => group.workspaces.length > 0);
  const sharedGroup = (shared: RemoteWorkspace): React.ReactNode => {
    const key = foldKeyForShared(shared.host, shared.dir);
    return (
      <SharedWorkspaceGroup
        key={key}
        sharedKey={key}
        workspace={shared}
        foldKey={key}
        groups={props.groups}
        onGroups={props.onGroups}
        onRetry={() => props.onRetry({ host: shared.host, dir: shared.dir })}
        chat={props.chat}
        active={props.active}
        fixture={snapshot !== "loading" && snapshot.fixture === true}
        onRemoved={(removed) => {
          setGone((current) => new Set([...current, goneKey(removed)]));
          props.onChanged();
        }}
        onNote={setNote}
        onOpenCloudSettings={props.onOpenCloudSettings}
        staleNotice={snapshot !== "loading" && staleNoticeWorkspaces(snapshot.workspaces).has(shared)}
        recordsNotice={snapshot !== "loading" && recordsNoticeWorkspaces(snapshot.workspaces).has(shared)}
      />
    );
  };
  return (
    <div style={{ marginBottom: "var(--space-3)" }}>
      {/*
        新建（2026-12-05）：「+」菜单里选互联电脑（只有一台就跳过）→ 同一个菜单换成那台互联电脑上的文件夹（从家目录起，
        能进子目录、回上一级，已登记的灰掉，菜单顶上可筛选）→ 菜单关上、在节里就地起名（预填目录名）→ 回车完成。
        一台互联电脑都没配时「+」直接去设置 › 互联。
      */}
      {props.bare
        ? props.actsSlot !== null &&
          createPortal(
            <NodeAdd
              label={t.remote.newShared}
              icon="folder-plus"
              {...(flow.computers !== null && flow.computers.length === 0
                ? { onAdd: props.onOpenCloudSettings }
                : { menu: flow.items, searchable: flow.searchable, searchPlaceholder: t.cloud.filter, onMenuOpenChange: flow.onOpenChange })}
            />,
            props.actsSlot,
          )
        : (
        <NodeHeader
          label={t.remote.section}
          addLabel={t.remote.newShared}
          addIcon="folder-plus"
          {...(flow.computers !== null && flow.computers.length === 0
            ? { onAdd: props.onOpenCloudSettings }
            : {
                addMenu: flow.items,
                addMenuSearchable: flow.searchable,
                addMenuSearchPlaceholder: t.cloud.filter,
                onAddMenuOpenChange: flow.onOpenChange,
              })}
          folded={folded}
          onToggleFold={() => {
            if (folded) recheckRemoteConfig();
            props.onGroups((current) => toggleGroupFold(current, SHARED_SECTION_FOLD_KEY));
          }}
        />
        )}
      <SharedNaming flow={flow} />
      {note !== null && (
        <p className="sidebar-move-note" role="status">
          <Icon name="triangle-alert" size={13} strokeWidth={1.8} />
          {note}
        </p>
      )}
      {(props.bare || !folded) &&
        (snapshot === "loading" ? (
          <Empty busy>{t.remote.loading}</Empty>
        ) : grouped !== null ? (
          <>
            {grouped.map((group) =>
              group.team === null ? (
                props.cards ? (
                  // 认不出团队的互联电脑（不该出现，出现了也不丢）：每台一张卡片，标题是它的名字（组头上原来写的那一个）
                  looseCards(group.workspaces.map((item) => item.workspace)).map((card) => (
                    <LinkedCard key={card.host} cardKey={looseCardKey(card.host)} title={card.host} icon="server" members={card.workspaces} activeRemote={props.active.remote} opened={props.opened}>
                      {card.workspaces.map(sharedGroup)}
                    </LinkedCard>
                  ))
                ) : (
                  group.workspaces.map((item) => sharedGroup(item.workspace))
                )
              ) : (
                <TeamGroup
                  key={group.team.id}
                  team={group.team}
                  members={group.workspaces.map((item) => item.workspace)}
                  activeRemote={props.active.remote}
                  opened={props.opened}
                  onNote={(message) => (message === null ? setNoteState(null) : setNote(message))}
                  onChanged={props.onChanged}
                  onAdded={setJustAdded}
                  onOpenCloudSettings={props.onOpenCloudSettings}
                  workspaces={snapshot.workspaces}
                >
                  {group.workspaces.map((item) => sharedGroup(item.workspace))}
                </TeamGroup>
              ),
            )}
          </>
        ) : snapshot.workspaces.length === 0 ? (
          // 配了互联电脑、上面还没有共享工作区：说清现在是什么、建了之后谁看得到，出口是新建（同节头的新建键）
          <Empty icon="server" hint={snapshot.configUnreadable === true ? undefined : t.remote.noneHint}>
            {remoteEmptyLine(snapshot.configUnreadable === true, t.remote.noneYet, t)}
          </Empty>
        ) : (
          snapshot.workspaces.map(sharedGroup)
        ))}
    </div>
  );
}

/**
 * 新建共享工作区的就地起名：同本地「新建工作区」那一行（InlineName，Enter 提交、Esc 放弃、失焦提交，空名不提交）。
 * 新建文件夹也是这一行，只是从空白起、图标是带加号的文件夹。交出去之后这一行变灰、说正在做什么，直到有结果
 */
function SharedNaming(props: { flow: ReturnType<typeof useNewSharedFlow> }) {
  const t = useT();
  const { flow } = props;
  const naming = flow.naming;
  if (naming === null) return null;
  const folder = naming.kind === "folder";
  const tip = folder ? t.cloud.newFolderTip(naming.computer.name, naming.parent) : `${naming.computer.name}:${naming.dir}`;
  return (
    <div className="shared-naming" title={tip} data-busy={naming.busy !== null || undefined} aria-busy={naming.busy !== null}>
      <span className="shared-naming-glyph">
        <Icon name={naming.busy !== null ? "loader-circle" : folder ? "folder-plus" : "folder"} size={14} strokeWidth={1.8} spin={naming.busy !== null} />
      </span>
      {naming.busy !== null ? (
        <span className="shared-naming-busy">{naming.busy}</span>
      ) : (
        <InlineName
          editing
          value={folder ? "" : naming.dir.slice(naming.dir.lastIndexOf("/") + 1)}
          placeholder={folder ? t.cloud.newFolderPrompt : t.cloud.namePrompt}
          onCommit={(value) => void flow.commitName(value)}
          onCancel={flow.cancelName}
          onDraftChange={flow.editName}
        />
      )}
      <span className="ws-host" role={naming.busy !== null ? "status" : undefined}>
        {naming.busy !== null ? (
          folder ? t.cloud.creating : t.cloud.adding
        ) : (
          <>
            <Icon name="server" size={12} strokeWidth={1.8} />
            {naming.computer.name}
          </>
        )}
      </span>
    </div>
  );
}

/** 每张卡片 / 共享节认领过的打开号（openedSince）。放在组件外：卡片重挂时还记得 */
const revealedOpen = new Map<string, number>();

/**
 * 互联里一张卡片：一个团队的全部（团队一行、它的电脑上的工作区与会话、「我的全部」、「队友」、没起名的工作区）都在这一张里，
 * 本机的工作区不进任何卡片。卡片的底吃进侧栏两侧的留白，里面的字和本机的行在同一条线上（.team-card）；卡片里不再套框。
 * 团队一行与工作区组头同一套几何（开合格、名字、悬停才出的动作），收起后只剩这一行：名字，右端是整个团队合起来的运行态与新留言数。
 * 开合按卡片记在这台电脑上，重启后还在；主区打开了卡片里的一条会话时展开一次（openedSince），重挂不算打开
 */
function LinkedCard(props: {
  cardKey: string;
  title: string;
  icon: IconName;
  /** 这张卡片里的共享工作区：收起时合计它们的运行态与留言 */
  members: readonly RemoteWorkspace[];
  activeRemote: string | null;
  opened: number;
  acts?: React.ReactNode;
  /** 团队一行下面、工作区上面的一行（团队里就地起名新建的工作区） */
  below?: React.ReactNode;
  children: React.ReactNode;
}) {
  const t = useT();
  const [folded, setFolded] = useTeamFolded(props.cardKey);
  const seen = useRemoteSeenBook();
  const holdsActive = props.activeRemote !== null && props.members.some((workspace) => workspace.sessions.some((item) => item.id === props.activeRemote));
  useEffect(() => {
    if (claimReveal(revealedOpen, props.cardKey, { opened: props.opened, firstMount: "keep", needed: holdsActive && folded })) setFolded(false);
  }, [props.opened]);
  const marks = folded ? linkedMarks(props.members, (workspace, item) => remoteUnread(item, seen.get(seenKeyOf(workspace, item)), item.id === props.activeRemote)) : null;
  const toggle = (): void => setFolded(!folded);
  return (
    <div className="workspace-group team-group team-card glass-card" data-card={props.cardKey}>
      <div
        className="ws-head shared-ws-head team-head"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("button") !== null) return;
          toggle();
        }}
      >
        <button
          type="button"
          className="ws-fold"
          aria-label={folded ? t.sidebar.expandGroup : t.sidebar.collapseGroup}
          aria-expanded={!folded}
          title={folded ? t.sidebar.expandGroup : t.sidebar.collapseGroup}
          onClick={toggle}
        >
          <Icon name={props.icon} size={14} strokeWidth={1.8} />
        </button>
        <strong className="shared-ws-name">{props.title}</strong>
        {marks !== null && <NotesAndRuns notes={marks.notes} runs={marks.runs} aggClass="ws-agg" />}
        {props.acts !== undefined && <span className="ws-head-acts">{props.acts}</span>}
      </div>
      {props.below}
      {!folded && props.children}
    </div>
  );
}

/** 一个团队的卡片：头上的「+」只在这个团队的电脑里新建，能用的多于一台才问放哪台 */
function TeamGroup(props: {
  team: CloudTeam;
  members: readonly RemoteWorkspace[];
  activeRemote: string | null;
  opened: number;
  onNote: (message: string | null) => void;
  onChanged: () => void;
  onAdded: (key: string) => void;
  onOpenCloudSettings: () => void;
  workspaces: readonly RemoteWorkspace[];
  children: React.ReactNode;
}) {
  const t = useT();
  const { team } = props;
  const flow = useNewSharedFlow(props.onNote, props.onChanged, props.onAdded, props.onOpenCloudSettings, props.workspaces, team);
  return (
    <LinkedCard
      cardKey={teamCardKey(team.id)}
      title={team.name}
      icon="layers"
      members={props.members}
      activeRemote={props.activeRemote}
      opened={props.opened}
      below={<SharedNaming flow={flow} />}
      acts={
        <Menu
          items={flow.items}
          align="end"
          placement="right"
          panelMinWidth={220}
          panelMaxWidth={300}
          searchable={flow.searchable}
          searchPlaceholder={t.cloud.filter}
          onOpenChange={flow.onOpenChange}
          footer={flow.footer}
          trigger={({ open, toggle: toggleMenu }) => (
            <IconButton label={t.remote.newShared} title={t.remote.newShared} size={20} ariaExpanded={open} onClick={toggleMenu} style={{ borderRadius: "var(--radius-xs)" }}>
              <Icon name="folder-plus" size={14} />
            </IconButton>
          )}
        />
      }
    >
      {props.children}
    </LinkedCard>
  );
}

/**
 * 一个共享工作区：服务器上的一个项目目录，和本地工作区排在同一张列表里、用同一套组头（.ws-head）。
 * 区别只在组头：行尾一个主机标记（服务器图标 + 主机名，一组只写一次——Orca 每行重复一遍 IP）
 * 与连接状态（在线不出声，同步旧了写多久前，连不上转红）。
 *
 * 组里只回答「我接着做哪条」（2026-12-20 侧栏减负）：我最近的三条、「我的全部 N 条」、一行「队友」（几人、几条在跑、
 * 给我的新留言数）。别人的会话、未署名的、归档的副本、留言都在右栏的同伴面板。没起名的组只有组头一行和起名入口。
 * 整组收起时组头汇总我的会话的运行态（与本地工作区折叠时同一个 aggregateRunStates），有新留言时挂角标。
 * 没接上的动作（打开远程会话、在服务器上新开）只在组里写一句「原型未接上」，不假装成功。
 */
function SharedWorkspaceGroup(props: {
  workspace: RemoteWorkspace;
  foldKey: string;
  groups: SidebarGroupState;
  onGroups: (update: (current: SidebarGroupState) => SidebarGroupState) => void;
  onRetry: () => Promise<void>;
  chat: RemoteChatNav;
  /** 侧栏亮哪一行（sidebarActive） */
  active: SidebarActive;
  /** 快照是开发用合成数据 */
  fixture: boolean;
  /** 互联电脑已经从名单里拿掉了：这一组立刻不画（快照晚一拍才跟上） */
  onRemoved: (workspace: RemoteWorkspace) => void;
  /** 组的稳定 key（新建后滚进视野用） */
  sharedKey: string;
  /** 移除失败 / 连不上时点了新开的一句话（写在节里）；host = 因为连不上这台（它连上了就收起） */
  onNote: (message: string, host?: string) => void;
  /** 我还没在这台互联电脑上起名：组里的出口去设置 › 互联 */
  onOpenCloudSettings: () => void;
  /** 连不上、且是这台互联电脑在快照里的第一个工作区：「连不上 + 上次同步于」写在这一组（每台只说一次） */
  staleNotice: boolean;
  /** 那台上有在却读不出的记录、且是它在快照里第一个带着这一项的工作区：点名那几份记录（每台只说一次） */
  recordsNotice: boolean;
}) {
  const t = useT();
  const { workspace } = props;
  /**
   * 我在这台互联电脑上的身份 id；null = 还没起名（2026-12-18：名字是必需的）。没起名时组里不列会话、
   * 不出「新开」，只给起名的入口——起名之前不能用这台互联电脑上的共享工作区
   */
  const me = workspace.me;
  /** 更多操作菜单里「移除」按下了一次（第二下才真移除） */
  const [removeStep, setRemoveStep] = useState(false);
  /** 确认了、互联电脑还没回话：整组变灰、说正在移除，再按什么都不做 */
  const [removing, setRemoving] = useState(false);
  /** 我的会话行：正在就地改名的那一条、改了名快照还没跟上的、删掉了快照还没跟上的 */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [pendingTitles, setPendingTitles] = useState<ReadonlyMap<string, { title: string; from: string }>>(new Map());
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (pendingTitles.size === 0) return;
    const current = new Map(workspace.sessions.map((s) => [s.id, s.title]));
    const kept = [...pendingTitles].filter(([id, pending]) => current.get(id) === pending.from);
    if (kept.length !== pendingTitles.size) setPendingTitles(new Map(kept));
  }, [pendingTitles, workspace.sessions]);
  useEffect(() => {
    if (deletedIds.size === 0) return;
    const still = new Set(workspace.sessions.map((s) => s.id));
    if ([...deletedIds].every((id) => still.has(id))) return;
    setDeletedIds(new Set([...deletedIds].filter((id) => still.has(id))));
  }, [deletedIds, workspace.sessions]);
  const sessionRef = (session: RemoteSessionSummary): { host: string; dir: string; sessionId: string } => ({ host: workspace.host, dir: workspace.dir, sessionId: session.id });
  const commitTitle = (session: RemoteSessionSummary, value: string): void => {
    setRenamingId(null);
    const title = value.trim().split(/\s+/).join(" ");
    if (title === session.title) return;
    if (title !== "") setPendingTitles((current) => new Map([...current, [session.id, { title, from: session.title }]]));
    const forget = (): void =>
      setPendingTitles((current) => {
        const next = new Map(current);
        next.delete(session.id);
        return next;
      });
    void api.remote
      .renameSession({ ...sessionRef(session), title })
      .then((result) => {
        if (result.ok) return;
        forget();
        props.onNote(sessionFailedLine(result, workspace.host, t), result.failure === "offline" ? workspace.host : undefined);
      })
      .catch((cause: unknown) => {
        forget();
        props.onNote(cause instanceof Error ? cause.message : String(cause));
      });
  };
  const deleteSession = (session: RemoteSessionSummary): void => {
    void api.remote
      .deleteSession(sessionRef(session))
      .then((result) => {
        if (result.ok) {
          setDeletedIds((current) => new Set([...current, session.id]));
          return;
        }
        props.onNote(sessionFailedLine(result, workspace.host, t), result.failure === "offline" ? workspace.host : undefined);
      })
      .catch((cause: unknown) => props.onNote(cause instanceof Error ? cause.message : String(cause)));
  };
  const listedSessions = deletedIds.size === 0 ? workspace.sessions : workspace.sessions.filter((s) => !deletedIds.has(s.id));
  const confirmRemove = (): void => {
    if (removing) return;
    setRemoving(true);
    setRemoveStep(false);
    void api.remoteSetup
      .removeWorkspace({ host: workspace.host, dir: workspace.dir })
      .then((result) => {
        if (result.ok) {
          props.onRemoved(workspace);
          return;
        }
        setRemoving(false);
        props.onNote(t.cloud.addFailed[result.failure](workspace.host), result.failure === "offline" ? workspace.host : undefined);
      })
      .catch((cause: unknown) => {
        setRemoving(false);
        props.onNote(cause instanceof Error ? cause.message : String(cause));
      });
  };
  /**
   * 打开 / 新开一条：带上主对话区要的背景（工作区名、本机身份键）。镜像会话（别人本机会话的副本）带上它的来历：
   * 主人是谁（只是名字）、是不是我另一台电脑的、格式认不认得、侧栏这一刻看到的同步状态。
   * 互联电脑上不是我开的（别人的 / 未署名的）带上 notMine：只有开它的人能接着聊，打开是只读的（2026-12-19）
   */
  const openChat = (session: RemoteSessionSummary | null): void => props.chat.onOpen(remoteChatTarget(workspace, props.fixture, session));
  /** 「原型未接上」的那句话；点下一处没接上的动作时换掉 */
  const [note, setNote] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const folded = isGroupFolded(props.groups, props.foldKey);
  const now = Date.now();
  const conn = workspace.connection;
  const offline = conn.status === "offline";
  const seen = useRemoteSeenBook();
  const activeRemote = props.active.remote;
  const unreadOf = (session: RemoteSessionSummary): boolean => remoteUnread(session, seen.get(seenKeyOf(workspace, session)), session.id === activeRemote);
  // 收起时组头的进度只数我的（同伴在做什么归「队友」一行与同伴面板；归档了的副本不算，同本地：归档的不在主列表里）
  const agg = folded ? aggregateRunStates(myRunStates({ ...workspace, sessions: listedSessions }, unreadOf)) : [];
  const mine = me === null ? null : myRows(listedSessions, me, unreadOf);
  const summary = me === null ? null : teammatesSummary(workspace, me);
  const teammatesText = summary === null ? null : teammatesRowText(summary, t);
  const openTeammates = (tab?: "notes"): void => props.chat.onOpenTeammates(workspace.host, workspace.id, tab);
  /** 「我的全部 N 条」展开着（不记住：每次都从收着开始，同本地侧栏的已归档） */
  const [allMine, setAllMine] = useState(false);
  // 打开着的那条在「全部」里、而「全部」收着：单独补在三条下面（同 visibleWithOpen：不然高亮的那行藏着）
  const openedRest = mine === null || allMine || props.active.remote === null ? undefined : mine.rest.find((s) => s.id === props.active.remote);
  /** 同步旧了（超过 2 分钟）才在主机标记上写多久前；在线且新鲜时只是一个主机名 */
  const stale = conn.status === "online" && now - conn.syncedAt > 2 * 60_000;
  const hostTitle =
    conn.status === "online"
      ? t.remote.hostOnline(workspace.host, relativeTime(conn.syncedAt, t))
      : `${workspace.host} · ${t.remote.hostOffline}`;
  const toggle = (): void => props.onGroups((current) => toggleGroupFold(current, props.foldKey));
  const retry = (): void => {
    setRetrying(true);
    void props.onRetry().finally(() => setRetrying(false));
  };
  /**
   * 我的一行：与本地会话行同一套（.task-row + NavRow + 行尾静止层），没有悬停动作，行尾时间常显（data-remote）。
   * 我另一台电脑共享上来的副本、我归档了的副本只挂一个安静的图标（整句在悬停说明里），不写「谁的电脑」
   */
  const row = (session: RemoteSessionSummary, viewer: string): React.ReactNode => {
    const unread = unreadOf(session);
    const pie = remotePieState(session, viewer, unread);
    const state = remoteStateLabel(session, viewer, t, unread);
    const mirror = mirrorRowText(session, viewer, state, now, t);
    const archived = isArchivedMirror(session);
    const hint = [
      mirror !== null ? mirror.tip : pie === null ? `${state} · ${t.time.lastActiveAt(session.lastActiveAt)}` : t.time.lastActiveAt(session.lastActiveAt),
      ...(archived ? [t.teammates.mineArchived] : []),
      ...(session.byAgent === true ? [t.teammates.byAgentTip] : []),
      ...(session.origin?.chat === true ? [t.teammates.chatTip] : []),
      ...(session.origin?.referred === true ? [t.teammates.referredTip] : []),
    ].join("\n");
    const title = pendingTitles.get(session.id)?.title ?? session.title;
    return (
      <div key={session.id} className="task-row" data-remote="true" data-remote-id={session.id} style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <NavRow
            editor={
              renamingId === session.id ? (
                <InlineName editing value={title} onCommit={(value) => commitTitle(session, value)} onCancel={() => setRenamingId(null)} style={ROW_EDITOR_STYLE} />
              ) : undefined
            }
            icon={null}
            label={title}
            hint={hint}
            active={session.id === props.active.remote}
            bar={pie ?? undefined}
            barTitle={state}
            onClick={() => openChat(session)}
            onDragStart={(event) => startRefDrag(event, linkedDrag(linkedRefOf(workspace, { ...session, title })))}
            style={{ flex: 1, minWidth: 0 }}
          />
        <span className="task-row-tail">
          <span className="task-row-rest" aria-hidden="true">
            {session.origin?.referred === true && (
              <span className="row-referred" data-referred>
                {t.teammates.referred}
              </span>
            )}
            {session.origin?.chat === true && (
              <span className="shared-mirror" data-chat>
                <Icon name={CHAT_ICON} size={12} strokeWidth={1.8} />
              </span>
            )}
            {session.byAgent === true && (
              <span className="shared-mirror">
                <Icon name="bot" size={12} strokeWidth={1.8} />
              </span>
            )}
            {mirror !== null && (
              <span className="shared-mirror">
                <Icon name={archived ? "archive" : "monitor"} size={12} strokeWidth={1.8} />
              </span>
            )}
            <span className="task-row-age">{mirror !== null ? mirror.age : sessionAgeLabel(session.lastActiveAt, now, t)}</span>
          </span>
          <span className="task-row-acts">
            <LinkedSessionMenu workspace={workspace} session={session} onRename={() => setRenamingId(session.id)} onDelete={() => deleteSession(session)} />
          </span>
        </span>
      </div>
    );
  };
  return (
    <div className="workspace-group" data-shared-key={props.sharedKey} data-removing={removing || undefined} aria-busy={removing || undefined}>
      <div
        className="ws-head shared-ws-head"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("button") !== null) return;
          toggle();
        }}
        title={me === null ? t.remote.needName(workspace.host) : t.remote.workspaceTip(workspace.host, workspace.dir)}
      >
        <button
          type="button"
          className="ws-fold"
          aria-label={folded ? t.sidebar.expandGroup : t.sidebar.collapseGroup}
          aria-expanded={!folded}
          title={folded ? t.sidebar.expandGroup : t.sidebar.collapseGroup}
          onClick={toggle}
        >
          <Icon name={folded ? "folder" : "folder-open"} size={14} strokeWidth={1.8} />
        </button>
        {/* 组头挤不下时谁先让：同步多久前 → 主机名 → 工作区名（留最小宽）→ 起名字，见 .shared-ws-head */}
        <strong className="shared-ws-name">{workspace.name}</strong>
        {/* 没起名：组里什么都不列，这一行就是全部——起名的入口（为什么要起名，起名的对话框里说） */}
        {me === null && (
          <button type="button" className="notice-exit shared-name-link" onClick={props.onOpenCloudSettings}>
            {t.remote.needNameExit}
          </button>
        )}
        {/* 收起时「队友」那一行看不见：给我的新留言数挂在组头（点它打开同伴面板的留言页签） */}
        <NotesAndRuns
          notes={folded && summary !== null ? summary.newNotes : 0}
          runs={agg}
          aggClass="ws-agg"
          onNotes={() => openTeammates("notes")}
        />
        <span className="ws-head-acts">
          {/* 更多操作：从共享工作区里移除（菜单内二段式确认，同会话行的删除 / 归档） */}
          <Menu
            items={
              removeStep
                ? [
                    { id: "ask", label: t.cloud.removeWorkspaceAsk(workspace.host), fact: true },
                    { id: "cancel", label: t.cloud.cancel, icon: "x", keepOpen: true, onSelect: () => setRemoveStep(false) },
                    { id: "confirm", label: t.cloud.removeWorkspace, icon: "trash-2", danger: true, disabled: removing, onSelect: confirmRemove },
                  ]
                : [{ id: "remove", label: t.cloud.removeWorkspace, icon: "trash-2", danger: true, keepOpen: true, onSelect: () => setRemoveStep(true) }]
            }
            align="end"
            placement="right"
            panelMinWidth={220}
            panelMaxWidth={280}
            onOpenChange={(open) => {
              if (!open) setRemoveStep(false);
            }}
            trigger={({ open, toggle }) => (
              <IconButton
                label={t.cloud.moreActions}
                title={t.cloud.moreActions}
                size={20}
                ariaExpanded={open}
                onClick={toggle}
                style={{ borderRadius: "var(--radius-xs)", color: "var(--color-text-tertiary)" }}
              >
                <Icon name="ellipsis-vertical" size={13} />
              </IconButton>
            )}
          />
          {me !== null && (
            <IconButton
              label={t.remote.newHere(workspace.host)}
              title={offline ? t.remote.newHereOffline(workspace.host) : t.remote.newHere(workspace.host)}
              size={20}
              // 新开：客户端生成 UUID，主对话区出一个空会话 + 输入框；第一句话发出去才在互联电脑上建。
              // 连不上时不开空会话，在节里说一句为什么
              onClick={() => (offline ? props.onNote(t.remote.newHereOffline(workspace.host), workspace.host) : openChat(null))}
              style={{ borderRadius: "var(--radius-xs)" }}
            >
              <Icon name="plus" size={14} />
            </IconButton>
          )}
        </span>
        {/* 主机标记：一组只写一次；连不上转红，同步旧了补一句多久前。正在移除时换成那一句 */}
        {removing ? (
          <span className="ws-host" role="status">
            <Icon name="loader-circle" size={12} strokeWidth={1.8} spin />
            {t.remoteFolders.removing}
          </span>
        ) : (
          <span className="ws-host" data-offline={offline || undefined} title={hostTitle}>
            <span className="ws-host-main">
              <Icon name={offline ? "server-off" : "server"} size={12} strokeWidth={1.8} />
              <span className="ws-host-name">{workspace.host}</span>
            </span>
            {offline && <span>{t.remote.hostOffline}</span>}
            {stale && <span>{t.remote.hostStale(relativeTime(conn.syncedAt, t))}</span>}
          </span>
        )}
      </div>

      {/* 没起名的组平时只有组头；连不上、又轮到它说那一句时，那一句照样在（每台互联电脑只说一次，不能因为没起名就没了） */}
      {!folded && ((me !== null && mine !== null && teammatesText !== null && summary !== null) || props.staleNotice || props.recordsNotice) && (
        <div className="tree-children">
          {note !== null && (
            <p className="sidebar-move-note" role="status">
              <Icon name="triangle-alert" size={13} strokeWidth={1.8} />
              {note}
            </p>
          )}
          {/* 连不上（2026-12-20）：这一句每台互联电脑只说一次（它在快照里的第一个共享工作区），下面照样列上次同步到的那份 */}
          {props.staleNotice && (
            <PanelEmpty
              tone="danger"
              icon="server-off"
              busy={retrying}
              className="sidebar-empty"
              exit={retrying ? undefined : { label: t.remote.retry, onClick: retry }}
            >
              {retrying ? t.remote.retrying : staleLine(workspace, t)}
            </PanelEmpty>
          )}
          {props.recordsNotice && (
            <p className="sidebar-move-note" role="status">
              <Icon name="triangle-alert" size={13} strokeWidth={1.8} />
              {recordsLine(workspace, t)}
            </p>
          )}
          {me !== null && mine !== null && teammatesText !== null && summary !== null && (
            <>
              {/* 我的：最近三条直接列（等我 > 出错 > 在跑 > 其余），其余与我归档了的副本收进「我的全部 N 条」 */}
              {mine.shown.map((session) => row(session, me))}
              {allMine && mine.rest.map((session) => row(session, me))}
              {openedRest !== undefined && row(openedRest, me)}
              {mine.rest.length > 0 && (
                <NavRow
                  icon={allMine ? "chevron-up" : "chevron-down"}
                  label={allMine ? t.teammates.mineFewer : t.teammates.mineAll(mine.total)}
                  active={false}
                  tone="var(--color-text-tertiary)"
                  onClick={() => setAllMine((open) => !open)}
                  style={{ color: "var(--color-text-tertiary)" }}
                  ariaExpanded={allMine}
                />
              )}
              {/*
                同伴：别人的会话、未署名的、归档的副本、留言都在右栏的同伴面板里；侧栏只留这一行——几人、几条在跑，
                以及侧栏共享区唯一的角标：给我的新留言数
              */}
              <div className="task-row" data-remote="true" data-teammates-row={`${workspace.host}/${workspace.id}`} style={{ display: "flex", alignItems: "center", gap: 2 }}>
                <NavRow
                  icon="users"
                  label={teammatesText.text}
                  // 窄侧栏里带着角标时整句可能被截：悬停说明里给全句（角标的数也说一遍）
                  hint={[teammatesText.text, ...(summary.newNotes > 0 ? [t.notes.entryTip(summary.newNotes)] : []), t.teammates.rowTip].join("\n")}
                  active={false}
                  tone={teammatesText.quiet ? "var(--color-text-tertiary)" : undefined}
                  onClick={() => openTeammates()}
                  style={{ flex: 1, minWidth: 0, ...(teammatesText.quiet ? { color: "var(--color-text-tertiary)" } : {}) }}
                  trailing={
                    summary.newNotes > 0 ? (
                      <span className="shared-badge" role="img" aria-label={t.notes.entryTip(summary.newNotes)}>
                        {summary.newNotes}
                      </span>
                    ) : undefined
                  }
                />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** 我的一条互联会话的「⋮」：同本地会话行的那一枚（悬停、键盘聚焦、菜单开着时浮出） */
function LinkedSessionMenu(props: { workspace: RemoteWorkspace; session: RemoteSessionSummary; onRename: () => void; onDelete: () => void }) {
  const t = useT();
  const [step, setStep] = useState<LinkedSessionMenuStep>("main");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const items = linkedSessionMenuItems({
    workspace: props.workspace,
    session: props.session,
    t,
    step,
    idCopied: copied,
    onCopyId: (id) => {
      void navigator.clipboard.writeText(id);
      setCopied(true);
    },
    onRename: props.onRename,
    onStep: setStep,
    onDelete: props.onDelete,
  });
  return (
    <Menu
      items={items}
      align="end"
      placement="right"
      panelMinWidth={160}
      panelMaxWidth={240}
      onOpenChange={(open) => {
        if (!open) setStep("main");
      }}
      trigger={({ open, toggle }) => (
        <IconButton
          label={t.sidebar.taskActions}
          size={20}
          ariaExpanded={open}
          onClick={toggle}
          className="reveal"
          style={{ borderRadius: "var(--radius-xs)", color: open ? "var(--color-text-primary)" : "var(--color-text-tertiary)", opacity: open ? 1 : undefined }}
        >
          <Icon name="ellipsis-vertical" size={13} />
        </IconButton>
      )}
    />
  );
}

/** 时间范围开着时组头的命中条数：sm、tabular、tertiary（与已归档视图的 WsGroupHead 计数同一写法） */
function GroupCount(props: { n: number }) {
  return (
    <span
      style={{
        fontSize: "var(--font-size-sm)",
        fontVariantNumeric: "tabular-nums",
        color: "var(--color-text-tertiary)",
        whiteSpace: "nowrap",
        paddingInline: "var(--space-1)",
      }}
    >
      {props.n}
    </span>
  );
}

/** 分组标题：UI 字、sm、semibold、secondary，句首大写照原文（设计系统 *Group labels*） */
function NodeLabel(props: { children: React.ReactNode }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        minHeight: 28,
        fontFamily: "var(--font-family-base)",
        fontSize: "var(--font-size-sm)",
        fontWeight: "var(--weight-semibold)",
        color: "var(--color-text-secondary)",
      }}
    >
      {props.children}
    </span>
  );
}

function NodeHeader(props: {
  label: string;
  addLabel: string;
  addIcon: IconName;
  /**
   * 「+」点开的菜单：同一颗键给多种添法（Workspaces：命名新建 / 选已有文件夹）。
   * 与 onAdd 二选一——传了它 onAdd 就不解析。
   */
  addMenu?: MenuItem[];
  onAdd?: () => void;
  /** 传了 onToggleFold 就说明这个节点的孩子可折叠：label 变成开合按钮（名字 + chevron） */
  folded?: boolean;
  onToggleFold?: (() => void) | undefined;
  /** 时间范围开着时组头写命中条数（与工作区组头同口径）；undefined = 不写 */
  count?: number | undefined;
  /** 「+」左边的额外控件（「工作区」节的筛选键） */
  extra?: React.ReactNode;
  /** 标题字缩进一格（--space-1），落在行首图标 / 头像的左缘那条线上（编排的「智能体」节：头像 28px 在 4px 内边距之后） */
  inset?: boolean;
  /** 「+」菜单顶上带搜索框（共享工作区新建：文件夹很多时筛选） */
  addMenuSearchable?: boolean;
  /** 「+」菜单开合的回声（共享工作区新建：打开时去读互联电脑名单，关上时复位） */
  onAddMenuOpenChange?: (open: boolean) => void;
  /** 「+」菜单搜索框的占位字 */
  addMenuSearchPlaceholder?: string;
}) {
  return (
    <div
      className="node-header"
      style={{
        display: "grid",
        gridTemplateColumns: [
          "minmax(0,1fr)",
          props.count === undefined ? null : "auto",
          props.extra === undefined ? null : "auto",
          "auto",
        ]
          .filter((col): col is string => col !== null)
          .join(" "),
        alignItems: "center",
        gap: 2,
        minHeight: 28,
      }}
    >
      {props.onToggleFold !== undefined ? (
        <FoldHeaderButton
          label={props.label}
          folded={props.folded === true}
          onToggle={props.onToggleFold}
        />
      ) : props.inset === true ? (
        <span style={{ paddingInline: "var(--space-1)" }}>
          <NodeLabel>{props.label}</NodeLabel>
        </span>
      ) : (
        <NodeLabel>{props.label}</NodeLabel>
      )}
      {props.count !== undefined && <GroupCount n={props.count} />}
      {props.extra}
      <NodeAdd
        label={props.addLabel}
        icon={props.addIcon}
        menu={props.addMenu}
        onAdd={props.onAdd}
        searchable={props.addMenuSearchable}
        searchPlaceholder={props.addMenuSearchPlaceholder}
        onMenuOpenChange={props.onAddMenuOpenChange}
      />
    </div>
  );
}

/**
 * 节标题行尾的「+」（菜单或直接动作）：静止时不露也不占位、悬停这一行 / 键盘聚焦 / 菜单开着才出现
 * （styles.css 的 .node-header、.side-switch-row）
 */
function NodeAdd(props: {
  label: string;
  icon: IconName;
  menu?: MenuItem[] | undefined;
  onAdd?: (() => void) | undefined;
  searchable?: boolean | undefined;
  searchPlaceholder?: string | undefined;
  onMenuOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const button = (onClick: () => void, open: boolean): React.ReactNode => (
    // 包一层 span 管显隐：IconButton 自带行内 display，挂在它身上的 class 盖不过
    <span className="node-act">
      <IconButton label={props.label} size={26} active={open} onClick={onClick}>
        <Icon name={props.icon} size={14} />
      </IconButton>
    </span>
  );
  if (props.menu !== undefined) {
    return (
      <Menu
        items={props.menu}
        // 「+」贴着侧栏右缘：菜单右缘对齐按钮，向左展开（窄侧栏放不下会回落）
        align="end"
        panelMinWidth={200}
        searchable={props.searchable}
        searchPlaceholder={props.searchPlaceholder}
        onOpenChange={props.onMenuOpenChange}
        trigger={({ open, toggle }) => button(toggle, open)}
      />
    );
  }
  return props.onAdd === undefined ? null : <>{button(props.onAdd, false)}</>;
}

type RunMarks = ReturnType<typeof localMarks>;

/** 收起的组头、收起的团队卡片、切换的一段上同一种运行态汇总：饼 + 条数，读屏读整句 */
function RunAgg(props: { marks: RunMarks; className?: string }) {
  const t = useT();
  if (props.marks.length === 0) return null;
  return (
    <span className={props.className === undefined ? "run-agg" : `run-agg ${props.className}`} aria-label={props.marks.map((a) => `${runStateLabel(a.state, t)} ${a.count}`).join(" · ")}>
      {props.marks.map((a) => (
        <span key={a.state} title={runStateLabel(a.state, t)}>
          <StatusPie state={a.state} />
          {a.count}
        </span>
      ))}
    </span>
  );
}

/**
 * 给我的新留言数与运行态汇总，到处同一个顺序：先数，后饼（切换的一段、收起的团队卡片、收起的工作区组头）。
 * 给了 onNotes 时数是按钮（点开留言），否则只是标记
 */
function NotesAndRuns(props: { notes: number; runs: RunMarks; aggClass?: string; onNotes?: () => void }) {
  const t = useT();
  const tip = t.notes.entryTip(props.notes);
  return (
    <>
      {props.notes > 0 &&
        (props.onNotes === undefined ? (
          <span className="shared-badge" role="img" title={tip} aria-label={tip}>
            {props.notes}
          </span>
        ) : (
          <button type="button" className="shared-badge" title={tip} aria-label={tip} onClick={props.onNotes}>
            {props.notes}
          </button>
        ))}
      <RunAgg marks={props.runs} {...(props.aggClass === undefined ? {} : { className: props.aggClass })} />
    </>
  );
}

/**
 * 分开看的两段切换：本机 / 互联，一次看一边。每一段在词后面说那一边在发生什么（同收起的工作区组头那套饼与条数），
 * 互联一段再带给我的新留言数；什么都没有就只有词。点一段只换侧栏显示哪一边，不动主区开着的会话。
 * 看着的那一边的节标题动作（本机：筛选、新建工作区）在这一行右端
 */
function SideSwitch(props: {
  side: SidebarSide;
  onSide: (side: SidebarSide) => void;
  localRuns: RunMarks;
  linked: { runs: RunMarks; notes: number };
  actions: React.ReactNode;
  onActsSlot: (slot: HTMLElement | null) => void;
}) {
  const t = useT();
  const segment = (value: SidebarSide, word: string, runs: RunMarks, notes: number): React.ReactNode => (
    <button
      type="button"
      aria-pressed={props.side === value}
      onClick={() => {
        if (value === "linked") recheckRemoteConfig();
        props.onSide(value);
      }}
      data-side={value}
    >
      <span className="side-switch-word">{word}</span>
      <NotesAndRuns notes={notes} runs={runs} />
    </button>
  );
  return (
    <div className="side-switch-row">
      <span className="seg-control side-switch" role="group" aria-label={t.sidebar.sideSwitch}>
        {segment("local", t.sidebar.sideLocal, props.localRuns, 0)}
        {segment("linked", t.sidebar.sideLinked, props.linked.runs, props.linked.notes)}
      </span>
      {props.actions !== null ? <span className="side-switch-acts">{props.actions}</span> : <span className="side-switch-acts" ref={props.onActsSlot} />}
    </div>
  );
}

/**
 * 筛选键（2026-11-23 用户定：原来独占一整行的「全部 / 星标 / 时间」收成「工作区」标题旁的一个图标）。
 * 没开筛选时只是一个图标，和「+」一起悬停才出现（不占位）；开着时常显、带一句「星标 · 3 天」——
 * 一眼看出列表现在是被筛过的，不能让筛选悄悄开着。菜单里一项一项开关，「清除筛选」只在开着时出现。
 */
function FilterButton(props: {
  starredOnly: boolean;
  ageDays: SidebarAgeDays | null;
  /** 时间范围每一档的命中条数（在星标之上算的，「选这一档我会看到几条」） */
  ageCounts: Record<SidebarAgeDays | "any", number>;
  onStarredOnly: (next: boolean) => void;
  onAgeDays: (next: SidebarAgeDays | null) => void;
  onClear: () => void;
}) {
  const t = useT();
  const on = props.starredOnly || props.ageDays !== null;
  const summary = [
    props.starredOnly ? t.sidebar.filterStarred : null,
    props.ageDays === null ? null : t.sidebar.filterAgeChip(props.ageDays),
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
  const items: MenuItem[] = [
    {
      id: "starred",
      label: t.sidebar.filterStarredTip,
      icon: "star",
      checked: props.starredOnly,
      onSelect: () => props.onStarredOnly(!props.starredOnly),
    },
    { id: "age-rule", label: "", rule: true },
    { id: "age-header", label: t.sidebar.filterAgeHeader, header: true },
    ...SIDEBAR_AGE_CHOICES.map(
      (days): MenuItem => ({
        id: `age-${days}`,
        label: t.sidebar.filterAgeChoice(days),
        hint: String(props.ageCounts[days]),
        checked: props.ageDays === days,
        onSelect: () => props.onAgeDays(days),
      }),
    ),
    {
      id: "age-any",
      label: t.sidebar.filterAgeAny,
      hint: String(props.ageCounts.any),
      checked: props.ageDays === null,
      onSelect: () => props.onAgeDays(null),
    },
    ...(on
      ? [
          { id: "clear-rule", label: "", rule: true },
          { id: "clear", label: t.sidebar.filterClear, icon: "x" as const, onSelect: props.onClear },
        ]
      : []),
  ];
  return (
    <Menu
      items={items}
      align="end"
      panelMinWidth={200}
      trigger={({ open, toggle }) =>
        on ? (
          <Chip icon="list-filter" active title={t.sidebar.filterTip} onClick={toggle}>
            {summary}
          </Chip>
        ) : (
          <span className="node-act">
            <IconButton label={t.sidebar.filter} title={t.sidebar.filterTip} size={26} active={open} onClick={toggle}>
              <Icon name="list-filter" size={14} />
            </IconButton>
          </span>
        )
      }
    />
  );
}

/**
 * 折叠 chevron：展开是 chevron-down，收起转 -90°。转场用 motion token——
 * `--duration-fast` 正是设计系统给 chevron 定的 160ms。
 */
function FoldChevron(props: { folded: boolean }) {
  return (
    <Icon
      name="chevron-down"
      size={12}
      strokeWidth={1.8}
      style={{
        transform: props.folded ? "rotate(-90deg)" : "rotate(0deg)",
        transition: "transform var(--duration-fast) var(--ease-standard)",
      }}
    />
  );
}

/**
 * 节点级的开合按钮（「工作区」「任务」两节共用）：名字 + chevron 整块可点，
 * 折的是整节。两节同一个样子——以前只有「任务」能折、「工作区」不能，两节标题长得不一样。
 */
function FoldHeaderButton(props: { label: string; folded: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={!props.folded}
      onClick={props.onToggle}
      className="fold-header-btn"
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--space-1)",
        justifySelf: "start",
        minWidth: 0,
        minHeight: 28,
        // 字落在左起第一条线上（= 会话行图标槽的左缘 --space-1，与工作区文件夹图标同一条线）
        padding: "0 var(--space-1)",
        border: 0,
        borderRadius: "var(--radius-xs)",
        cursor: "pointer",
        textAlign: "left",
      }}
    >
      {/* 名字在前、chevron 在后（Kimi 的「项目 ⌄」）：开头那一列留给标题字，和图标对齐 */}
      <NodeLabel>{props.label}</NodeLabel>
      <FoldChevron folded={props.folded} />
    </button>
  );
}

/**
 * 列哪几条：前 limit 条；打开着的会话排在线以下时**单独补在末尾**——不然组展开了、
 * 高亮的那行却藏在「Show more」里，用户照样看不出自己在哪。只补它一条，不把线
 * 整段拉到它那里（否则排第 13 的会话一打开，Show less 就形同虚设）。
 */
function visibleWithOpen<T extends { id: string }>(sessions: readonly T[], limit: number, openId: string | null): T[] {
  const head = sessions.slice(0, limit);
  const open = openId === null ? undefined : sessions.find((m) => m.id === openId);
  return open !== undefined && !head.includes(open) ? [...head, open] : head;
}

/**
 * 「Show N more / Show less」行：垫在列表尾。**条数写进文案**——被藏起来多少
 * 这件事不能是悄悄的（下一次放几条、一共还藏几条）。还有藏着的就是 Show more；
 * 全放完了且点过 Show more，原地变成 Show less，收回默认预览（排序保证前 N 条
 * 就是最近 N 条，置顶恒在最前）。没藏、也没点过，就不出现。
 */
function ShowMoreRow(props: {
  hidden: number;
  next: number;
  expanded: boolean;
  onMore: () => void;
  onLess: () => void;
}) {
  const t = useT();
  const hidden = props.hidden;
  if (hidden === 0 && !props.expanded) return null;
  const more = hidden > 0;
  return (
    <NavRow
      icon={more ? "chevron-down" : "chevron-up"}
      label={more ? t.sidebar.showMore(props.next, hidden) : t.sidebar.showLess}
      active={false}
      tone="var(--color-text-tertiary)"
      onClick={more ? props.onMore : props.onLess}
    />
  );
}

/**
 * 侧栏里的一行导航。**会话行、设置 tab、Archived、Settings 全都是它**——
 * 它们本来就是一回事：前导 13px 图标槽 + 一行文字，整条可点（不是只有图标可点）。
 *
 * hover 与选中都走 `--option-hover-bg` / `--option-active-bg`，两个值在 styles.css
 * 里一处定义；`.option-row` 的三态配方与取舍也写在那儿。
 */
function NavRow(props: {
  /** `null` = 这一行没有图标可画（会话行的空状态槽）。槽仍然占位，标题才对得齐 */
  icon: IconName | null;
  /** 图标槽换成别的东西（勾选态的勾选框）；给了就不画 icon */
  leading?: React.ReactNode;
  label: string;
  active: boolean;
  onClick?: ((event: React.MouseEvent<HTMLButtonElement>) => void) | undefined;
  disabled?: boolean;
  tone?: string;
  spin?: boolean;
  /** 图标槽的悬停说明（会话行用它讲状态） */
  iconTitle?: string;
  /** 整行的悬停说明（planned 的东西用它讲为什么点不动） */
  hint?: string;
  /**
   * 行首的状态饼（2026-10-30，取代 10-10 的状态饼）：running = 1/3 蓝，
   * waiting = 2/3 橙，done = 满绿，failed = 满红；读完就不亮（undefined）。状态由
   * sessionRunState 推导（与铃铛清单同一份真源）；占行首状态槽，亮着时盖过
   * fork / pin。规则在 styles.css 的 `.status-pie`。**静态，无动效**。
   */
  bar?: "running" | "waiting" | "done" | "failed" | undefined;
  /** 状态饼的悬停说明（状态的可读名字） */
  barTitle?: string;
  /** 给了就整行可拖（会话行拖进输入框 = 任务引用）；由它往 dataTransfer 里写数据 */
  onDragStart?: ((event: React.DragEvent<HTMLButtonElement>) => void) | undefined;
  style?: React.CSSProperties;
  /** 标题后、行内的尾巴（「队友」一行的新留言角标）：在按钮里面，读屏读得到它的说明 */
  trailing?: React.ReactNode;
  /** 这一行是开合键（「我的全部 N 条」）：给读屏说展开着没有 */
  ariaExpanded?: boolean;
  /** 就地改名：给了就在标题的位置画它（行不是按钮了），行高、状态槽、标题起点都不变 */
  editor?: React.ReactNode;
}) {
  const disabled = props.disabled === true;
  const clickable = !disabled && props.onClick !== undefined;
  const rowStyle: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: "var(--space-2)",
    width: "100%",
    minHeight: "var(--control-height-md)",
    margin: "2px 0",
    padding: "var(--space-1) var(--space-2) var(--space-1) var(--space-1)",
    border: 0,
    borderRadius: "var(--radius-sm)",
    fontFamily: "var(--font-family-base)",
    fontSize: "var(--font-size-base)",
    textAlign: "left",
    cursor: disabled ? "not-allowed" : clickable ? "pointer" : "default",
    ...props.style,
  };
  const slot = (
    <span
      title={props.bar !== undefined ? props.barTitle : props.iconTitle}
      style={{
        display: "grid",
        placeItems: "center",
        flex: "0 0 auto",
        width: 14,
        height: 14,
        color: disabled ? "var(--color-text-tertiary)" : (props.tone ?? "var(--color-text-secondary)"),
      }}
    >
      {props.leading !== undefined ? (
        props.leading
      ) : props.bar !== undefined ? (
        <StatusPie state={props.bar} />
      ) : props.icon === null ? null : (
        <Icon name={props.icon} size={14} strokeWidth={1.8} spin={props.spin ?? false} />
      )}
    </span>
  );
  if (props.editor !== undefined) {
    return (
      <div className="option-row" data-active={props.active || undefined} style={{ ...rowStyle, cursor: "text" }}>
        {slot}
        <span style={{ flex: 1, minWidth: 0, display: "flex" }}>{props.editor}</span>
      </div>
    );
  }
  return (
    <button
      type="button"
      className="option-row"
      title={props.hint}
      disabled={disabled}
      aria-pressed={clickable && props.ariaExpanded === undefined ? props.active : undefined}
      aria-expanded={props.ariaExpanded}
      // 选中的视觉与是否可点无关（原 selectionStyle({ selected: props.active, … })
      // 不看 clickable）；aria-pressed 只在可点时才挂——两者分开，样式只认 data-active
      data-active={props.active || undefined}
      onClick={props.onClick}
      draggable={props.onDragStart !== undefined || undefined}
      onDragStart={props.onDragStart}
      style={rowStyle}
    >
      {/* 行首 14px 状态槽：亮着的状态饼优先（在跑 / 等你 / 跑完没看 / 出错没看），
          否则画静态标记（fork / pin），都没有就留空槽占位——标题才对得齐 */}
      {slot}
      <span
        style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
      >
        {props.label}
      </span>
      {props.trailing}
    </button>
  );
}

/**
 * 一条会话。状态在三处各说各的：行最左的状态饼说运行态（在跑 / 在等你 / 跑完没看 /
 * 跑挂没看），行首图标槽只剩静态标记（子会话 git-fork / 置顶图钉），行尾是星标——**状态优先用图标与文字，颜色是第二信号**（tooltip 补齐文字）。
 *
 * 右边是**一个星标键加三个点**，不是一排图标：288px 的一行挂不下六个动作。
 * 星标是唯一挂在行上的动作——它是一天里按得最多的那个（Proma 的悬停即星标，
 * 2026-09-22 wafo 点名），走菜单等于「点两下菜单换一个布尔」。
 * **两处破坏性/有去处的动作在菜单里仍然是两段式**——删除要确认，
 * 转移要选目标——都靠 `keepOpen` 把菜单原地换成第二组项，
 * 「先讲后果再动作」不因为换了容器就省掉。
 */
function SessionRow(props: {
  meta: SessionMeta;
  session: ChatSession;
  active: boolean;
  onClick: (event: React.MouseEvent) => void;
  /** 勾选态：true / false = 画勾选框（是否勾上）；undefined = 不在勾选态 */
  checkbox?: boolean | undefined;
  /** 菜单「移到…」搬哪些：这一行在多选里就是整批，否则只有它自己 */
  moveIds: readonly string[];
  onMove: (ids: readonly string[], target: string | null) => void;
  /** 所在的工作区共享着：菜单给「留在本地 / 共享这条」，留在本地的画「仅本机」。缺席 = 不共享（TASKS） */
  shared?: boolean;
  /** 聊天行：此刻共享着的本机工作区（放进去共享 / 转成那里的任务）。缺席或为空 = 菜单里不出这几项 */
  chatShare?: { targets: readonly ChatShareTarget[]; onToTask: (chatId: string, workspaceId: string) => void };
  /** 聊天行：菜单第一项「转交给智能体」。缺席 = 不出 */
  handoff?: { blockedOf: (chatId: string) => string | null; start: (chatId: string) => void };
}) {
  const t = useT();
  const { meta, session } = props;
  const [editing, setEditing] = useState(false);
  const referredIds = useContext(ReferredContext);
  const linkedShare = useContext(LinkedShareContext);
  const { items, beforeToggle, localOnly, chatShared, referred, singleShared, wide } = useSessionMenu({
    meta,
    session,
    moveIds: props.moveIds,
    onMove: props.onMove,
    scope: { shared: props.shared, chatShare: props.chatShare, referred: referredIds.has(meta.id), linked: linkedShare },
    onRename: () => setEditing(true),
    handoff: props.handoff,
  });
  // 行的运行态查它自己的槽：后台在跑的会话切走了也照样亮状态饼，与「当前看哪条」无关。
  // 子会话只取一层（childSessions 同口径）——子会话在跑 / 计划等你回复都记到母会话
  // 这一行的状态饼上（入口在母），fork 图标再补「跑的是孩子」那一句
  const children = childSessions(session.sessions, meta.id);
  // 状态饼（sessionRunState，与右下角铃铛清单同一份真源）
  const bar = runStateOf(session, meta);
  /**
   * 行首状态槽：subRunning > pinned > 空。运行 / 未读 / 失败已归状态饼，槽里只剩
   * 静态标记。优先级与理由在 `row-status.ts`（纯函数 + 测试）。`null` = 这一
   * 行没什么可说，槽留空。
   */
  const status = rowStatusIcon(
    {
      subRunning:
        session.phaseOf(meta.id) === "idle" &&
        children.some((child) => session.phaseOf(child.id) !== "idle"),
      pinned: meta.pinned === true,
    },
    t,
  );
  // 行尾常显的「多久没动了」（按最后活动 updatedAt，格式见 sessionAgeLabel）；每分钟随 Sidebar 重渲染刷新
  const ageLabel = sessionAgeLabel(meta.updatedAt, Date.now(), t);

  return (
    <div className="task-row" style={{ display: "flex", alignItems: "center", gap: 2 }}>
      <NavRow
          editor={
            editing ? (
              <InlineName
                editing
                value={meta.title}
                onCommit={(value) => {
                  setEditing(false);
                  session.renameSession(meta.id, value);
                }}
                onCancel={() => setEditing(false)}
                style={ROW_EDITOR_STYLE}
              />
            ) : undefined
          }
          icon={status?.icon ?? null}
          leading={
            props.checkbox === undefined ? undefined : (
              <span className="row-check" data-checked={props.checkbox || undefined}>
                {props.checkbox && <Icon name="check" size={10} strokeWidth={3} />}
              </span>
            )
          }
          label={meta.title !== "" ? meta.title : meta.kind === "chat" ? t.sidebar.newChat : t.common.newTask}
          hint={
            localOnly
              ? `${t.time.lastActiveAt(meta.updatedAt)} · ${t.sidebar.localOnlyTip}`
              : chatShared !== null
                ? `${t.time.lastActiveAt(meta.updatedAt)} · ${t.sidebar.chatSharedTip(chatShared.name)}`
              : singleShared !== null
                ? `${t.time.lastActiveAt(meta.updatedAt)} · ${t.share.statusTip(singleShared.computerName, singleShared.cloudWorkspaceName, shareStateLine(singleShared, Date.now(), t))}`
              : referred
                ? `${t.time.lastActiveAt(meta.updatedAt)} · ${t.sidebar.referredTip}`
                : t.time.lastActiveAt(meta.updatedAt)
          }
          tone={status?.tone}
          iconTitle={status?.label}
          active={props.active}
          bar={bar ?? undefined}
          barTitle={bar === null ? undefined : barLabel(bar, t)}
          onClick={props.onClick}
          // 拖进输入框 = 在松手处插一颗任务胶囊（shared/task-ref.ts）。勾选态不拖（那是在批量选）
          onDragStart={
            props.checkbox !== undefined
              ? undefined
              : (event) => startRefDrag(event, taskDrag({ id: meta.id, title: meta.title }))
          }
          style={{ flex: 1, minWidth: 0 }}
        />
      {/**
        行尾是**叠在同一格里的两层**（2026-11-07 用户：「不 hover 的时候看不出会话是几天前的」）：
        - 静止层 `.task-row-rest`：已星标（常显的标记，accent）+ 「多久没动了」。
          纯视觉（aria-hidden、不接指针）——要点任何东西必须先把指针移上这一行，那时已换成悬停层。
        - 悬停层 `.task-row-acts`：星标 / 更多两个真按钮，静止全透明（含已标记的，它们的
          常显改由静止层画），悬停 / 键盘聚焦 / 菜单开着时浮出，同时静止层淡出。
        两层同格重叠、格宽取两者较宽的，所以悬停时行高与标题截断位置都不跳；静止层（至多一枚星标 +
        不超过 4 个字的时间）不比悬停层宽。
        分层规则与淡出信号在 styles.css 的 `.task-row-tail`。
      */}
      <span className="task-row-tail">
        <span className="task-row-rest" aria-hidden="true">
          {meta.starred === true && (
            <span className="task-row-mark" style={{ color: "var(--color-accent)" }}>
              <Icon name="star" size={13} strokeWidth={1.8} fill />
            </span>
          )}
          {localOnly && (
            <span className="task-row-local" data-local-only>
              {t.sidebar.localOnly}
            </span>
          )}
          {chatShared !== null && (
            <span className="task-row-local task-row-shared-in" data-chat-shared-in={chatShared.workspaceId}>
              <Icon name="server" size={11} strokeWidth={1.8} />
              <span>{chatShared.name}</span>
            </span>
          )}
          {singleShared !== null && (
            <span className="task-row-local task-row-shared-in" data-single-shared={singleShared.cloudWorkspaceId}>
              <Icon name="server" size={11} strokeWidth={1.8} />
              <span>{singleShared.cloudWorkspaceName}</span>
            </span>
          )}
          {referred && (
            <span className="row-referred" data-referred>
              {t.sidebar.referred}
            </span>
          )}
          <span className="task-row-age">{ageLabel}</span>
        </span>
        <span className="task-row-acts">
          {/**
            星标：**既是标识也是开关**，独立小槽，不占状态位——状态位归运行态
            （running/failed/idle），置顶已占了 idle 档，再挤进去就要三选一。
            已星标时静止层常显实心 accent 星，未星标只在悬停 / 键盘聚焦时浮出描边形（tertiary）——
            列表静止时不摆一排灰星星。星标用 accent 是 wafo 2026-09-22 的裁决（「主题的 accent
            是什么色就是什么色」）：它是用户亲手点亮的标记，靠颜色一眼找到是它的全部目的，
            与「accent 只给主操作」的冲突在于：它不是操作入口，是状态。
          */}
          <IconButton
            label={meta.starred === true ? t.sidebar.unstar : t.sidebar.star}
            title={meta.starred === true ? t.sidebar.starredTip : t.sidebar.star}
            size={20}
            onClick={() => session.starSession(meta.id, meta.starred !== true)}
            className="reveal"
            style={{
              borderRadius: "var(--radius-xs)",
              color: meta.starred === true ? "var(--color-accent)" : "var(--color-text-tertiary)",
            }}
          >
            <Icon name="star" size={13} strokeWidth={1.8} fill={meta.starred === true} />
          </IconButton>
          <Menu
            items={items}
            align="end"
            // 会话行的菜单开在**行的右侧**：开在下方会盖住紧挨着的下一条会话，
            // 想看别的会话就得先关菜单（2026-09-22 wafo）。窄窗右侧装不下时
            // placeMenu 自己回落到下方。宽度按 Proma 的行动作菜单收到 160，上限 240：
            // 200 装不下「Delete permanently」+ 工作台文件数 hint，label 会被截成半句
            placement="right"
            panelMinWidth={160}
            panelMaxWidth={wide ? 320 : 240}
            trigger={({ open, toggle }) => (
              <IconButton
                label={meta.kind === "chat" ? t.sidebar.chatActions : t.sidebar.taskActions}
                size={20}
                // 菜单开着时 CSS 的 :has([aria-expanded="true"]) 让悬停层继续显示、静止层继续让位
                ariaExpanded={open}
                onClick={() => {
                  beforeToggle(open);
                  toggle();
                }}
                className="reveal"
                style={{
                  borderRadius: "var(--radius-xs)",
                  color: open ? "var(--color-text-primary)" : "var(--color-text-tertiary)",
                  // 菜单开着时常显，不等 hover / 键盘聚焦
                  opacity: open ? 1 : undefined,
                }}
              >
                <Icon name="ellipsis-vertical" size={13} />
              </IconButton>
            )}
          />
        </span>
      </span>
    </div>
  );
}

/**
 * 已归档里的工作区组头：folder 图标（与侧栏工作区组头同一枚）+ 名字 + 条数，条数钉在行右。
 * 「任务」组（没有工作区的）不画图标，与侧栏 TASKS 节点一样只有名字。
 */
function WsGroupHead(props: { workspace: Workspace | null; count: number }) {
  const t = useT();
  return (
    <div style={{ display: "flex", alignItems: "center", gap: "var(--space-1)", minHeight: "var(--control-height-md)" }}>
      {props.workspace !== null && (
        <span style={{ display: "grid", placeItems: "center", width: 20, flex: "none", color: "var(--color-text-tertiary)" }}>
          <Icon name="folder" size={13} strokeWidth={1.8} />
        </span>
      )}
      <strong
        title={props.workspace?.name}
        style={{
          flex: "1 1 auto",
          minWidth: 0,
          fontSize: "var(--font-size-sm)",
          fontWeight: "var(--weight-semibold)",
          color: "var(--color-text-secondary)",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {props.workspace?.name ?? t.sidebar.tasks}
      </strong>
      <span
        style={{
          flex: "none",
          fontSize: "var(--font-size-sm)",
          fontVariantNumeric: "tabular-nums",
          color: "var(--color-text-tertiary)",
        }}
      >
        {props.count}
      </span>
    </div>
  );
}

/** 侧栏的空态：共享的 PanelEmpty（图标 + 一句 + 出口），对到侧栏行的版式上（.sidebar-empty） */
function Empty(props: {
  icon?: IconName;
  busy?: boolean;
  hint?: React.ReactNode;
  exit?: { label: string; onClick: () => void };
  children: React.ReactNode;
}) {
  return (
    <PanelEmpty icon={props.icon} busy={props.busy} hint={props.hint} exit={props.exit} className="sidebar-empty">
      {props.children}
    </PanelEmpty>
  );
}

/**
 * 列表加载失败的就地错误行。**失败要长成失败的样子**——吞成空列表会让用户
 * 以为记录丢了；这一行给出原因和一个重试入口，恢复不需要重新找路。
 */
function ListError(props: { message: string; onRetry: () => void }) {
  const t = useT();
  return (
    <p
      style={{
        margin: "var(--space-2) 0",
        padding: "0 var(--space-1)",
        display: "flex",
        alignItems: "baseline",
        gap: 6,
        flexWrap: "wrap",
        fontSize: "var(--font-size-sm)",
        lineHeight: "var(--line-height-ui)",
        color: "var(--color-text-secondary)",
      }}
    >
      <Icon
        name="triangle-alert"
        size={12}
        strokeWidth={1.8}
        style={{ color: "var(--color-danger)", flex: "0 0 auto", alignSelf: "center" }}
      />
      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{props.message}</span>
      <button type="button" className="notice-exit" onClick={props.onRetry} style={{ marginInlineStart: 0 }}>
        {t.common.retry}
      </button>
    </p>
  );
}

/**
 * 模式选择。**不走 `selection.ts` 那条通用规则**——设计系统 readme 点名了它：
 * 「the selected mode reads blue on the light theme and yellow on the dark」，
 * 它的选中是 accent **文字**，不是 accent 底 + 墨色字。
 */
function ModeChip(props: {
  active?: boolean;
  disabled?: boolean;
  title?: string;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  const disabled = props.disabled === true;
  const active = props.active === true;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      disabled={disabled}
      title={props.title}
      onClick={props.onClick}
      className="quiet-control mode-tab"
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: "var(--space-1-5)",
        // 按内容宽起步、余下的宽三枚平分：每枚两侧多出的留白一样，三个名字之间的间距才相等
        // （等宽三分会让短名字「编排」两边空出一大截）
        flex: "1 1 auto",
        height: "var(--control-height-sm)",
        padding: "0 var(--space-1-5)",
        border: 0,
        borderRadius: "var(--radius-md)",
        fontFamily: "var(--font-family-base)",
        fontSize: "var(--font-size-base)",
        fontWeight: "var(--weight-medium)",
        whiteSpace: "nowrap",
      }}
    >
      {props.children}
    </button>
  );
}

/** 侧栏行的联星伴星：binaryWith 指向的工作区还在列表里才算（另一边读回已守对称） */
function binaryPartnerOf(workspace: Workspace | null, workspaces: readonly Workspace[]): { id: string; name: string } | null {
  if (workspace === null || workspace.binaryWith === undefined) return null;
  const partner = workspaces.find((w) => w.id === workspace.binaryWith);
  return partner === undefined ? null : { id: partner.id, name: partner.name };
}
