import { useEffect, useState } from "react";
import { Icon } from "./Icon";
import { DrawerCap } from "./DrawerCap";
import { PanelEmpty } from "./PanelEmpty";
import { relativeTime } from "./relative-time.ts";
import { PanelFilter, PanelHelp, PanelIconButton, PanelTitle, RightPanelFrame } from "./RightPanel";
import { ChatView } from "../features/chat/ChatView";
import { RemoteReader } from "../features/remote/RemoteChat";
import { QuoteMarginHost } from "../features/remote/TranscriptComments.tsx";
import type { CommentsBinding } from "../features/remote/comment-sources.ts";
import { remoteCapsuleOf, remoteKindIcon, type RemoteChatTarget } from "../features/remote/remote-chat.ts";
import { linkedRefOfTarget } from "../features/remote/linked-sessions.ts";
import { RemoteFileOpenContext, type RemoteFileOpener } from "../features/remote/remote-file-open.ts";
import { linkedDrag, taskDrag } from "./ref-drop.ts";
import { sessionKindOf } from "./session-kind.ts";
import type { ChatSession, SessionEngine } from "../features/chat/useChatSession";
import { chatSessions, rootSessions, type SessionMeta } from "@shared/session";
import type { ModelPair } from "@shared/settings";
import {
  NEW_TASK_TAB,
  adoptNewTab,
  closeTab,
  dockTab,
  neighborTab,
  otherTabs,
  newTabIsChat,
  replaceNewTab,
  tabLabel,
  type DockedTab,
} from "./drawer-state";
import { useT } from "../locale.ts";

export type { DockedTab };

/** 右栏里开着读的一条别人的会话（互联电脑上的）：标签键不与本机会话 id 撞（remoteReadingKey），不落盘 */
export interface RemoteReading {
  key: string;
  target: RemoteChatTarget;
}

/**
 * 辅助对话 —— 右侧面板壳的三种内容之一（right-drawer-X，2026-09-13 并入统一壳）。
 *
 * 宽度、竖线分界与开合动画都在壳（RightPanelSlot）上；这里只出内容：
 * 标签多开、单关 + 会话视图；标签与会话名都在顶部右栏胶囊里（DrawerCap），面板内只有对话。
 *
 * 内容 = 辅助对话，即**一个普通 task 的并排视图**（Q2 裁决）：渲染的就是主会话
 * 同一个 ChatView，不存在第二套 UI。空态直接是 task 选择器（2026-09-21 方案 A）：
 * rail 的「辅助对话」入口一点就到选择器，中间不再隔一层只有一个可点的卡。
 *
 * 别人在互联电脑上的会话也开成这里的标签（readings）：只读，没有输入框（RemoteReader），排在停靠的标签后面。
 */
export function Drawer(props: {
  engine: SessionEngine;
  /** 抽屉自己的查看槽——与主槽共用引擎，互不串 */
  view: ChatSession;
  /** 主槽正看着的会话：选择器里排除它（它已经在中间了） */
  mainSessionId: string | null;
  providersError: string | null;
  /** 星标过的模型：抽屉里的输入卡也会开模型卡片，那颗星与主槽同一份状态 */
  starredModels: readonly ModelPair[];
  onToggleStarModel: (pair: ModelPair) => void;
  /** 模型卡片底部「配置模型」→ 设置面的服务商页 */
  onOpenProviders: () => void;
  docked: DockedTab[];
  onDockedChange: (docked: DockedTab[]) => void;
  /**
   * 一次性「切到这个标签」的请求（完成提醒卡的「辅助对话」，2026-10-10）：调用方先把
   * 它停靠进 docked，再发请求；本组件激活它后调 onFocusConsumed 作废请求——面板每次
   * 打开都会重新挂载，请求不作废的话下次打开又会被拽回这一页。token 让同一 tab 连发
   * 两次也能触发。
   */
  focus: { tab: string; token: number; chat?: true } | null;
  onFocusConsumed: () => void;
  readings: readonly RemoteReading[];
  onCloseReading: (key: string) => void;
  onOpenCloudSettings: () => void;
  onOpenLinkedSession: (ref: string) => void;
  /** 右栏里读的那条会话上的意见与「引用到对话」 */
  commentsOf: (target: RemoteChatTarget) => CommentsBinding | null;
  /** 读着的那条会话里提到的文件在文件面板里打开；null = 这条会话的文件看不了 */
  fileOpenerOf?: (target: RemoteChatTarget) => RemoteFileOpener | null;
  onReadingShown?: (target: RemoteChatTarget | null) => void;
}) {
  const t = useT();
  const allTabs: DockedTab[] = [...props.docked, ...props.readings.map((reading) => reading.key)];
  const readingOf = (tab: DockedTab | null): RemoteReading | null =>
    tab === null ? null : (props.readings.find((reading) => reading.key === tab) ?? null);
  const [activeTab, setActiveTab] = useState<DockedTab | null>(props.focus?.tab ?? allTabs[0] ?? null);
  const [picking, setPicking] = useState(false);
  const [lastLeft, setLastLeft] = useState<DockedTab | null>(null);
  /** 「新」那一格开的是一段聊天（设置页「问璇玑」开的），不是新任务：发出去开成聊天，标签叫「新聊天」 */
  const [newChat, setNewChat] = useState(props.focus === null ? false : newTabIsChat(false, { kind: "focus", tab: props.focus.tab, chat: props.focus.chat === true }));

  useEffect(() => {
    if (props.focus === null) return;
    const focus = props.focus;
    setNewChat((current) => newTabIsChat(current, { kind: "focus", tab: focus.tab, chat: focus.chat === true }));
    setActiveTab(props.focus.tab);
    setPicking(false);
    props.onFocusConsumed();
    // 只认 token：同一请求不重复处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focus?.token]);

  // 新任务发出第一句话、拿到真 id：它成为一个真标签，激活跟随。
  // 判据是「正激活着新任务页」，不是「docked 里有 new 占位」——占位从来不落盘，App 存进
  // docked 的列表里压根没有它（onDockedChange 把它滤掉了），按占位判的话这一步永远不触发，
  // 新任务发完首句会一直挂着「新任务」没有 id、改名（顶部胶囊拿不到会话信息）。
  useEffect(() => {
    const id = props.view.sessionId;
    if (id === null || activeTab !== NEW_TASK_TAB) return;
    props.onDockedChange(adoptNewTab(props.docked, id));
    setActiveTab(id);
    // 只在「从无到有拿到 id」这一刻需要跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.view.sessionId]);

  // 标签晚于面板到位（设置异步载入）时，activeTab 初值是 null、docked 随后才有内容：
  // 过去标签条一直在，用户点一下就进去了；现在标签住胶囊、选择器态胶囊里没有它们，
  // 不补这一步就会困在选择器里。空态（真的没有标签）不受影响——docked 为空这条不触发
  useEffect(() => {
    if (activeTab === null && allTabs.length > 0) setActiveTab(allTabs[0] ?? null);
    // 只在标签「从无到有」时需要
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTabs.length]);

  /** 把某条 task 开进抽屉（切换 / 恢复共用）。已在本槽就不再重开。 */
  const openInDrawer = (id: string): void => {
    if (props.view.sessionId === id || props.view.opened?.id === id) return;
    props.view.openSession(id);
  };

  const activate = (tab: DockedTab): void => {
    // 记下刚被换下去的那条：它掉进胶囊右段，要把它滚进视野（DrawerCap.revealTab）
    if (activeTab !== null && activeTab !== tab) setLastLeft(activeTab);
    setActiveTab(tab);
    if (readingOf(tab) !== null) return;
    if (tab === NEW_TASK_TAB) {
      // 新任务页 = 抽屉槽回首页（槽里原来开着的会话在它自己的槽里照跑，不受影响）。
      // 不重置的话槽还停在上一条会话，标题写「新任务」、下面却是旧对话，首句还会接在旧会话后面
      props.view.newTask();
    } else {
      openInDrawer(tab);
    }
  };

  const dock = (tab: DockedTab): void => {
    setNewChat((current) => newTabIsChat(current, { kind: "dock", tab }));
    props.onDockedChange(dockTab(props.docked, tab));
    activate(tab);
    setPicking(false);
  };

  const close = (tab: DockedTab): void => {
    if (readingOf(tab) !== null) props.onCloseReading(tab);
    else props.onDockedChange(closeTab(props.docked, tab));
    if (activeTab === tab) {
      const neighbor = neighborTab(allTabs, tab);
      setActiveTab(neighbor);
      if (neighbor !== null && neighbor !== NEW_TASK_TAB && readingOf(neighbor) === null) openInDrawer(neighbor);
    }
    setPicking(false);
  };

  // 激活的是某条落盘会话：确保它真的在本槽打开（首启恢复 / 切换共用）
  useEffect(() => {
    if (activeTab === null || activeTab === NEW_TASK_TAB || readingOf(activeTab) !== null) return;
    if (props.view.sessionId === activeTab || props.view.opened?.id === activeTab) return;
    props.view.openSession(activeTab);
    // 只在「激活标签」变化时才需要补打开
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  // 新任务标签在抽屉视图里就是首页（干净的新 task）；切走再切回来也还是干净的
  // 没有标签 = 空态，直接出选择器；picking 只服务于「已有标签时点 + 再开一个」
  const showPicker = picking || activeTab === null;

  // 页头住顶部右栏胶囊（DrawerCap）：左段是激活的会话，右段是其它标签 + 「+」。
  // 激活的是落盘会话时，改名作用在抽屉槽正开着的那条——标签刚切换、槽还没
  // 换过来的那一帧不摆，免得改到上一条会话头上
  const reading = readingOf(activeTab);
  const shownReading = showPicker ? null : (reading?.target ?? null);
  const onReadingShown = props.onReadingShown;
  useEffect(() => {
    onReadingShown?.(shownReading);
  }, [shownReading, onReadingShown]);
  const realTab = activeTab !== null && activeTab !== NEW_TASK_TAB && reading === null ? activeTab : null;
  const activeMeta = realTab === null ? null : findMeta(props.engine, realTab);
  const readingCap = reading === null ? null : { ...remoteCapsuleOf(reading.target, t), icon: remoteKindIcon(reading.target) ?? "user" };
  const readingLinked = reading === null ? null : linkedRefOfTarget(reading.target);
  const readingDrag = readingLinked === null ? undefined : linkedDrag(readingLinked);
  const newLabel = newChat ? t.sidebar.newChat : t.common.newTask;
  const labelOf = (tab: DockedTab): string => {
    const other = readingOf(tab);
    if (other !== null) return remoteCapsuleOf(other.target, t).title;
    return tabLabel(tab, tab === NEW_TASK_TAB ? null : (findMeta(props.engine, tab)?.title ?? null), newLabel);
  };
  const cap =
    activeTab === null || showPicker ? null : (
      <DrawerCap
        active={
          readingCap !== null
            ? { title: readingCap.title, tip: readingCap.tip, mark: { icon: readingCap.icon }, drag: readingDrag }
            : {
                title: tabLabel(activeTab, activeMeta?.title ?? null, newLabel),
                drag: realTab === null ? undefined : taskDrag({ id: realTab, title: activeMeta?.title ?? "" }),
                onRename: realTab === null ? undefined : (title) => props.view.renameSession(realTab, title),
                mark: { kind: activeMeta === null ? "agent" : sessionKindOf(activeMeta) },
              }
        }
        others={otherTabs(allTabs, activeTab).map((tab) => {
          const other = readingOf(tab);
          return { tab, label: labelOf(tab), icon: other === null ? undefined : remoteKindIcon(other.target) };
        })}
        revealTab={lastLeft !== null && allTabs.includes(lastLeft) ? lastLeft : null}
        onActivate={activate}
        onClose={close}
        onCloseActive={() => close(activeTab)}
        onAdd={() => setPicking(true)}
      />
    );

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {cap}
      <div className="drawer-body">
        {showPicker ? (
          <Picker
            sessions={props.engine.sessions}
            excludeId={props.mainSessionId}
            onPick={(id) => dock(id)}
            onNew={() => dock(NEW_TASK_TAB)}
            // 空态时没有「回」的地方（身后无标签），返回键就不渲染
            onBack={activeTab === null ? null : () => setPicking(false)}
          />
        ) : reading !== null ? (
          <RemoteFileOpenContext.Provider value={props.fileOpenerOf?.(reading.target) ?? null}>
            <RemoteReader
              key={reading.key}
              base={props.view}
              target={reading.target}
              onOpenCloudSettings={props.onOpenCloudSettings}
              comments={props.commentsOf(reading.target)}
            />
          </RemoteFileOpenContext.Provider>
        ) : (
          // 辅助对话 = 主会话同一个 ChatView：标题头、消息列、输入卡全部同构（Q5/v9）。
          // 还没发过首条消息的新任务用极简首页——欢迎界面是主会话的仪式（wafo 2026-09-12）
          <QuoteMarginHost transcript={props.view.transcript}>
            <ChatView
              session={props.view}
              providersError={props.providersError}
              starredModels={props.starredModels}
              onToggleStarModel={props.onToggleStarModel}
              onOpenProviders={props.onOpenProviders}
              homeBare={activeTab === NEW_TASK_TAB && props.view.sessionId === null}
              chat={activeTab === NEW_TASK_TAB && newChat}
              askOrbita={activeTab === NEW_TASK_TAB && newChat}
              onOpenLinkedSession={props.onOpenLinkedSession}
              // 会话信息住顶部胶囊（DrawerCap），卡内不再有标题行；对话从面板顶上开始
              bareHeader
              scrollToEnd
            />
          </QuoteMarginHost>
        )}
      </div>
    </div>
  );
}

function findMeta(engine: SessionEngine, id: string): SessionMeta | null {
  return engine.sessions.find((meta) => meta.id === id) ?? null;
}

/**
 * task 选择器（Q7=C）：把另一条 task 并排打开，或当场新建一条。
 * 中间正在看的那条不列——它已经在它该在的位置上。
 * onBack 为 null = 身后没有标签可回（空态直达），返回键不渲染。
 *
 * 右栏统一（2026-10-11）：与其他面板同一副骨架——标题行（图标 + 辅助对话 + 过滤框 +
 * 「?」+ 新建），下面是任务列表；原先铺在列表上方的问句与解释收进「?」。
 */
function Picker(props: {
  sessions: SessionMeta[];
  excludeId: string | null;
  onPick: (id: string) => void;
  onNew: () => void;
  onBack: (() => void) | null;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  // 子会话不进选择器（子会话 PR4c 2.3）：它唯一的入口是母会话的右栏 Sub-sessions
  // 面板，并排打开挑的是「另一条 task」，不该在这里意外把某条子会话拽出来单独开。聊天照样能搜到、能并排开
  const listed = new Set([...rootSessions(props.sessions), ...chatSessions(props.sessions)]);
  const candidates = props.sessions.filter((meta) => listed.has(meta) && meta.id !== props.excludeId);
  const q = query.trim().toLowerCase();
  const shown = q === "" ? candidates : candidates.filter((meta) => meta.title.toLowerCase().includes(q));
  const onBack = props.onBack;
  return (
    <RightPanelFrame
      contentKey="drawer-picker"
      header={
        <>
          {onBack !== null && (
            <PanelIconButton title={t.common.back} onClick={onBack}>
              <Icon name="chevron-left" size={16} strokeWidth={2} />
            </PanelIconButton>
          )}
          <PanelTitle icon="panel-right" title={t.drawer.title} />
          <PanelFilter
            value={query}
            onChange={setQuery}
            placeholder={t.drawer.filter}
            count={q === "" ? String(candidates.length) : `${shown.length} / ${candidates.length}`}
          />
        </>
      }
      headerExtra={
        <>
          <PanelHelp label={t.drawer.helpLabel} text={t.drawer.pickSub} />
          <PanelIconButton title={t.common.newTask} onClick={props.onNew}>
            <Icon name="plus" size={16} strokeWidth={2} />
          </PanelIconButton>
        </>
      }
    >
      <div className="panel-list" style={{ paddingTop: "var(--space-2)" }}>
        {shown.map((meta) => (
          <button key={meta.id} className="drawer-pickrow" onClick={() => props.onPick(meta.id)}>
            <Icon name="message-square" size={14} />
            <span className="drawer-pickrow-name">{meta.title}</span>
            <span className="drawer-pickrow-meta row-trailing">{relativeTime(meta.updatedAt, t)}</span>
          </button>
        ))}
        {candidates.length === 0 && <PanelEmpty icon="message-square">{t.drawer.noOther}</PanelEmpty>}
        {candidates.length > 0 && shown.length === 0 && (
          <PanelEmpty icon="search">{t.drawer.noMatch(query.trim())}</PanelEmpty>
        )}
      </div>
    </RightPanelFrame>
  );
}

