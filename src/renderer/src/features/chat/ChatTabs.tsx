import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { rootSessions } from "@shared/session";
import { Icon } from "../../shell/Icon";
import { IconButton } from "../../shell/IconButton";
import { Menu, type MenuItem } from "../../shell/Menu";
import { useHScroll } from "../../shell/h-scroll.ts";
import { HScrollBar } from "../../shell/HScrollBar.tsx";
import { PanelEmpty } from "../../shell/PanelEmpty.tsx";
import { Segmented } from "../settings/SettingControls.tsx";
import "../../shell/h-scroll.css";
import { useT } from "../../locale.ts";
import type { ChatSession, SessionEngine } from "./useChatSession.ts";
import { useSessionView } from "./useChatSession.ts";
import type { ChatTabViewStore } from "./chat-tabs-store.ts";
import {
  MAIN_CHAT_TAB,
  chatColumnWidth,
  chatTabOpenChoices,
  closeChatTab,
  createChatTabOpenGate,
  initialChatTabs,
  openChatTab,
  revealChatColumn,
  syncChatTabSession,
  visibleChatTabRange,
  type ChatColumnCount,
  type ChatTab,
} from "./chat-tabs-state.ts";
import "./chat-tabs.css";

export interface ChatTabsActions {
  /** 工具栏「新任务」在多标签形态下开新标签，而不是清掉正在看的这一条 */
  newTab: () => void;
}

interface ChatTabsProps {
  engine: SessionEngine;
  mainSession: ChatSession;
  /** 设置页 / 看板盖着时只卸重型 ChatView，标签与查看槽都保留 */
  suspended: boolean;
  /** 编排仍只有主槽；单 agent 标签在后台保住，切回不丢草稿 */
  orchestrate: boolean;
  activeKey: string;
  onActiveKey: (key: string) => void;
  viewStore: ChatTabViewStore;
  actionsRef: RefObject<ChatTabsActions | null>;
  renderSession: (tab: ChatTab, session: ChatSession, active: boolean) => ReactNode;
}

/**
 * 单 agent 的多标签工作面。一枚标签 = 一个查看槽；同屏 1 / 2 列由用户选。
 * 只有多标签时才出现平直标签行，普通单会话的 DOM 与外观保持原样。
 */
export function ChatTabs(props: ChatTabsProps) {
  const t = useT();
  const [tabs, setTabs] = useState<ChatTab[]>(() =>
    initialChatTabs(props.mainSession.sessionId ?? props.mainSession.opened?.id ?? null),
  );
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const nextKey = useRef(1);
  const [columns, setColumns] = useState<ChatColumnCount>(1);
  const [openMenu, setOpenMenu] = useState(false);
  const [openQuery, setOpenQuery] = useState("");
  const retryNonce = useRef(0);
  const [retryRequest, setRetryRequest] = useState({ key: "", token: 0 });
  const order = tabs.map((tab) => tab.key).join("\n");
  const contentScroll = useHScroll(null, [order, columns], { wheel: "shift" });
  const viewport = contentScroll.element;
  const viewportWidth = contentScroll.metrics.clientWidth;
  const scrollLeft = contentScroll.metrics.scrollLeft;

  const mainViewedId = props.mainSession.sessionId ?? props.mainSession.opened?.id ?? null;
  useEffect(() => {
    setTabs((current) => syncChatTabSession(current, MAIN_CHAT_TAB, mainViewedId));
  }, [mainViewedId]);

  const onSession = useCallback((key: string, sessionId: string | null) => {
    setTabs((current) => syncChatTabSession(current, key, sessionId));
  }, []);

  const activate = useCallback(
    (key: string) => {
      retryNonce.current += 1;
      setRetryRequest({ key, token: retryNonce.current });
      props.onActiveKey(key);
      if (viewport === null) return;
      const index = tabsRef.current.findIndex((tab) => tab.key === key);
      if (index === -1) return;
      const target = revealChatColumn({
        index,
        scrollLeft: viewport.scrollLeft,
        viewportWidth: viewport.clientWidth,
        columnWidth: chatColumnWidth(viewport.clientWidth, columns),
      });
      if (target !== null) viewport.scrollLeft = target;
    },
    [columns, props, viewport],
  );

  const addTab = useCallback(
    (sessionId: string | null) => {
      nextKey.current += 1;
      const result = openChatTab(tabsRef.current, { key: `tab-${nextKey.current}`, sessionId });
      setTabs(result.tabs);
      props.onActiveKey(result.activeKey);
    },
    [props],
  );
  const newTab = useCallback(() => addTab(null), [addTab]);
  const handleOpenMenu = useCallback((open: boolean) => {
    setOpenMenu(open);
    if (!open) setOpenQuery("");
  }, []);
  useEffect(() => {
    props.actionsRef.current = { newTab };
    return () => {
      props.actionsRef.current = null;
    };
  }, [newTab, props.actionsRef]);

  const close = useCallback(
    (key: string) => {
      const result = closeChatTab(tabsRef.current, key, props.activeKey);
      setTabs(result.tabs);
      props.onActiveKey(result.activeKey);
      if (result.resetKey !== null) {
        const view = result.resetKey === MAIN_CHAT_TAB ? props.mainSession : props.viewStore.get(result.resetKey);
        view?.newTask();
      }
    },
    [props],
  );

  // 编排独占主槽；切回单 agent 时若原激活标签已关，落到第一枚，不留悬空 key。
  useEffect(() => {
    if (props.orchestrate) {
      props.onActiveKey(MAIN_CHAT_TAB);
      return;
    }
    if (!tabs.some((tab) => tab.key === props.activeKey)) props.onActiveKey(tabs[0]?.key ?? MAIN_CHAT_TAB);
  }, [props.orchestrate, props.activeKey, tabs]);

  useLayoutEffect(() => {
    if (viewport === null || props.suspended || props.orchestrate || tabs.length <= 1) return;
    const index = tabs.findIndex((tab) => tab.key === props.activeKey);
    if (index === -1) return;
    const target = revealChatColumn({
      index,
      scrollLeft: viewport.scrollLeft,
      viewportWidth: viewport.clientWidth,
      columnWidth: chatColumnWidth(viewport.clientWidth, columns),
    });
    if (target !== null) viewport.scrollLeft = target;
    // 只跟激活、列数与标签顺序；手动横滚不被拽回激活列
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.activeKey, columns, order, props.suspended, props.orchestrate, viewport, viewportWidth]);

  if (props.orchestrate) {
    const tab = tabs.find((entry) => entry.key === MAIN_CHAT_TAB) ?? { key: MAIN_CHAT_TAB, sessionId: mainViewedId };
    return (
      <>
        {tabs.map((entry) =>
          entry.key === MAIN_CHAT_TAB ? (
            <MainChatTabSlot
              key={entry.key}
              tab={entry}
              session={props.mainSession}
              active
              render
              wrapped={false}
              onSession={onSession}
              renderSession={props.renderSession}
            />
          ) : (
            <ExtraChatTabSlot
              key={entry.key}
              tab={entry}
              engine={props.engine}
              active={false}
              render={false}
              wrapped={false}
              viewStore={props.viewStore}
              retryToken={retryRequest.key === entry.key ? retryRequest.token : 0}
              onSession={onSession}
              onActivate={activate}
              renderSession={props.renderSession}
            />
          ),
        )}
        {!tabs.some((entry) => entry.key === MAIN_CHAT_TAB) && props.renderSession(tab, props.mainSession, true)}
      </>
    );
  }

  if (props.suspended) {
    return (
      <>
        {tabs.map((tab) => (
          <ChatTabSlot
            key={tab.key}
            tab={tab}
            engine={props.engine}
            mainSession={props.mainSession}
            active={tab.key === props.activeKey}
            render={false}
            wrapped={false}
            viewStore={props.viewStore}
            retryToken={retryRequest.key === tab.key ? retryRequest.token : 0}
            onSession={onSession}
            onActivate={activate}
            renderSession={props.renderSession}
          />
        ))}
      </>
    );
  }

  if (tabs.length === 1) {
    const tab = tabs[0];
    if (tab === undefined) return null;
    return (
      <ChatTabSlot
        tab={tab}
        engine={props.engine}
        mainSession={props.mainSession}
        active
        render
        wrapped={false}
        viewStore={props.viewStore}
        retryToken={retryRequest.key === tab.key ? retryRequest.token : 0}
        onSession={onSession}
        onActivate={activate}
        renderSession={props.renderSession}
      />
    );
  }

  const columnWidth = chatColumnWidth(viewportWidth, columns);
  const range = visibleChatTabRange({
    count: tabs.length,
    scrollLeft,
    viewportWidth,
    columnWidth,
    columns,
    activeIndex: tabs.findIndex((tab) => tab.key === props.activeKey),
  });
  const openChoices = openMenu ? chatTabOpenChoices(rootSessions(props.engine.sessions), openQuery) : [];
  const openItems: MenuItem[] = [
    {
      id: "new",
      label: t.common.newTask,
      icon: "plus",
      // Menu 内部还会按当前 query 过一次；带上它让「新任务」在搜索时仍是常驻动作。
      searchText: `${t.common.newTask} ${openQuery}`,
      onSelect: newTab,
    },
    { id: "rule", label: "", rule: true },
    ...openChoices.map(
      (meta): MenuItem => ({
        id: meta.id,
        label: meta.title,
        icon: "message-square",
        checked: tabs.some((tab) => tab.sessionId === meta.id),
        onSelect: () => addTab(meta.id),
      }),
    ),
  ];

  return (
    <div className="chat-tabs-shell">
      <div className="chat-tabs-bar">
        <ChatTabStrip
          tabs={tabs}
          activeKey={props.activeKey}
          engine={props.engine}
          onActivate={activate}
          onClose={close}
        />
        <div className="chat-tabs-tools row-trailing">
          <Segmented
            className="chat-tabs-columns"
            label={t.chatTabs.columns}
            value={columns}
            options={[
              { value: 1 as const, label: t.chatTabs.oneShort, title: t.chatTabs.oneColumn },
              { value: 2 as const, label: t.chatTabs.twoShort, title: t.chatTabs.twoColumns },
            ]}
            onChange={(next) => setColumns(next)}
          />
          <Menu
            items={openItems}
            searchable
            searchPlaceholder={t.chatTabs.searchTasks}
            onSearch={setOpenQuery}
            onOpenChange={handleOpenMenu}
            emptyText={(query) => t.drawer.noMatch(query)}
            align="end"
            panelMinWidth={240}
            panelMaxWidth={360}
            trigger={({ open, toggle }) => (
              <IconButton label={t.chatTabs.newTab} size={28} ariaExpanded={open} onClick={toggle}>
                <Icon name="plus" size={16} />
              </IconButton>
            )}
          />
        </div>
      </div>
      <div
        id="chat-tabs-columns-scroll"
        ref={contentScroll.ref}
        className="chat-tabs-viewport h-scroll"
        data-fade-start={contentScroll.fade.start || undefined}
        data-fade-end={contentScroll.fade.end || undefined}
        onScroll={contentScroll.onScroll}
      >
        <div
          className="chat-tabs-track"
          style={{ width: tabs.length * columnWidth, "--chat-tab-column-width": `${columnWidth}px` } as React.CSSProperties}
        >
          {tabs.map((tab, index) => (
            <ChatTabSlot
              key={tab.key}
              tab={tab}
              engine={props.engine}
              mainSession={props.mainSession}
              active={tab.key === props.activeKey}
              render={index >= range.start && index < range.end}
              wrapped
              viewStore={props.viewStore}
              retryToken={retryRequest.key === tab.key ? retryRequest.token : 0}
              onSession={onSession}
              onActivate={activate}
              renderSession={props.renderSession}
            />
          ))}
        </div>
      </div>
      {contentScroll.metrics.clientWidth > 0 &&
        contentScroll.metrics.scrollWidth > contentScroll.metrics.clientWidth + 1 && (
          <div className="chat-tabs-scrollbar-row">
            <HScrollBar target={contentScroll.element} view={contentScroll.metrics} label={t.chatTabs.scrollColumns} />
          </div>
        )}
    </div>
  );
}

function ChatTabSlot(props: {
  tab: ChatTab;
  engine: SessionEngine;
  mainSession: ChatSession;
  active: boolean;
  render: boolean;
  wrapped: boolean;
  viewStore: ChatTabViewStore;
  retryToken: number;
  onSession: (key: string, sessionId: string | null) => void;
  onActivate: (key: string) => void;
  renderSession: (tab: ChatTab, session: ChatSession, active: boolean) => ReactNode;
}) {
  if (props.tab.key === MAIN_CHAT_TAB) {
    return (
      <MainChatTabSlot
        tab={props.tab}
        session={props.mainSession}
        active={props.active}
        render={props.render}
        wrapped={props.wrapped}
        onSession={props.onSession}
        onActivate={props.onActivate}
        renderSession={props.renderSession}
      />
    );
  }
  return <ExtraChatTabSlot {...props} />;
}

function MainChatTabSlot(props: {
  tab: ChatTab;
  session: ChatSession;
  active: boolean;
  render: boolean;
  wrapped: boolean;
  onSession: (key: string, sessionId: string | null) => void;
  onActivate?: ((key: string) => void) | undefined;
  renderSession: (tab: ChatTab, session: ChatSession, active: boolean) => ReactNode;
}) {
  const viewedId = props.session.sessionId ?? props.session.opened?.id ?? null;
  useEffect(() => props.onSession(props.tab.key, viewedId), [props.tab.key, viewedId, props.onSession]);
  if (!props.render) {
    return props.wrapped ? (
      <ChatTabColumn {...props}>
        <CollapsedChatTab
          tab={props.tab}
          sessions={props.session.sessions}
          onActivate={() => props.onActivate?.(props.tab.key)}
        />
      </ChatTabColumn>
    ) : null;
  }
  const content = props.renderSession(props.tab, props.session, props.active);
  if (!props.wrapped) return content;
  return <ChatTabColumn {...props}>{content}</ChatTabColumn>;
}

function ExtraChatTabSlot(props: {
  tab: ChatTab;
  engine: SessionEngine;
  active: boolean;
  render: boolean;
  wrapped: boolean;
  viewStore: ChatTabViewStore;
  retryToken: number;
  onSession: (key: string, sessionId: string | null) => void;
  onActivate: (key: string) => void;
  renderSession: (tab: ChatTab, session: ChatSession, active: boolean) => ReactNode;
}) {
  const view = useSessionView(props.engine, `chat-tab:${props.tab.key}`);
  const openGate = useRef(createChatTabOpenGate());
  const viewedId = view.sessionId ?? view.opened?.id ?? null;
  const previousViewedId = useRef(viewedId);
  useLayoutEffect(() => {
    props.viewStore.publish(props.tab.key, view, props.active);
  });
  useEffect(() => () => props.viewStore.remove(props.tab.key), [props.tab.key, props.viewStore]);
  useEffect(() => {
    const previous = previousViewedId.current;
    previousViewedId.current = viewedId;
    // 首次打开目标时槽天然是 null；不能把目标清掉。失败也要留住目标，等用户再点重试。
    if (viewedId === null && previous === null && props.tab.sessionId !== null) return;
    props.onSession(props.tab.key, viewedId);
  }, [props.tab.key, viewedId, props.onSession]);

  // 初始 / 换目标自动开一次；失败后仅「再点标签」抬高的 retryToken 能开启新尝试。
  useEffect(() => {
    void openGate.current(
      {
        key: props.tab.key,
        sessionId: props.tab.sessionId,
        viewedId,
        retryToken: props.retryToken,
      },
      (id) => view.openSession(id),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.tab.key, props.tab.sessionId, props.retryToken, viewedId]);

  if (!props.render) {
    return props.wrapped ? (
      <ChatTabColumn {...props}>
        <CollapsedChatTab
          tab={props.tab}
          sessions={props.engine.sessions}
          onActivate={() => props.onActivate(props.tab.key)}
        />
      </ChatTabColumn>
    ) : null;
  }
  const content = props.renderSession(props.tab, view, props.active);
  if (!props.wrapped) return content;
  return <ChatTabColumn {...props}>{content}</ChatTabColumn>;
}

function CollapsedChatTab(props: {
  tab: ChatTab;
  sessions: SessionEngine["sessions"];
  onActivate: () => void;
}) {
  const t = useT();
  const title = props.sessions.find((meta) => meta.id === props.tab.sessionId)?.title ?? t.common.newTask;
  return (
    <div className="chat-tab-collapsed" data-collapsed="true">
      <strong className="chat-tab-collapsed-title">{title}</strong>
      <PanelEmpty
        icon="panel-right"
        exit={{ label: t.chatTabs.restore, onClick: props.onActivate }}
      >
        {t.chatTabs.collapsed}
      </PanelEmpty>
    </div>
  );
}

function ChatTabColumn(props: {
  tab: ChatTab;
  active: boolean;
  onActivate?: ((key: string) => void) | undefined;
  children: ReactNode;
}) {
  return (
    <section
      className="chat-tab-column"
      data-tab-key={props.tab.key}
      data-active={props.active || undefined}
      aria-label={props.tab.sessionId ?? undefined}
      onPointerDownCapture={() => {
        if (!props.active) props.onActivate?.(props.tab.key);
      }}
    >
      {props.children}
    </section>
  );
}

function ChatTabStrip(props: {
  tabs: readonly ChatTab[];
  activeKey: string;
  engine: SessionEngine;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
}) {
  const t = useT();
  const scroll = useHScroll('[data-active="true"]', [props.tabs.map((tab) => `${tab.key}:${tab.sessionId ?? ""}`).join("\n"), props.activeKey]);
  const activateByKey = (event: React.KeyboardEvent, index: number) => {
    let target: number | null = null;
    if (event.key === "ArrowLeft") target = Math.max(0, index - 1);
    if (event.key === "ArrowRight") target = Math.min(props.tabs.length - 1, index + 1);
    if (event.key === "Home") target = 0;
    if (event.key === "End") target = props.tabs.length - 1;
    if (target === null) return;
    const tab = props.tabs[target];
    if (tab === undefined) return;
    event.preventDefault();
    props.onActivate(tab.key);
    event.currentTarget.parentElement?.parentElement?.querySelectorAll<HTMLButtonElement>("[role=tab]")[target]?.focus();
  };
  return (
    <div className="chat-tabs-strip-wrap">
      <div
        id="chat-tabs-strip-scroll"
        ref={scroll.ref}
      className="chat-tabs-strip h-scroll"
      role="tablist"
      aria-label={t.chatTabs.tabs}
      data-fade-start={scroll.fade.start || undefined}
      data-fade-end={scroll.fade.end || undefined}
      onScroll={scroll.onScroll}
    >
      {props.tabs.map((tab, index) => {
        const meta = tab.sessionId === null ? undefined : props.engine.sessions.find((entry) => entry.id === tab.sessionId);
        const running = tab.sessionId !== null && props.engine.phaseOf(tab.sessionId) !== "idle";
        return (
          <span key={tab.key} className="chat-tab" data-active={tab.key === props.activeKey || undefined}>
            <button
              type="button"
              role="tab"
              aria-selected={tab.key === props.activeKey}
              className="chat-tab-main"
              title={meta?.title ?? t.common.newTask}
              onClick={() => props.onActivate(tab.key)}
              onKeyDown={(event) => activateByKey(event, index)}
            >
              {running && <Icon name="loader-circle" size={12} className="chat-tab-running" />}
              <span className="chat-tab-name">{meta?.title ?? t.common.newTask}</span>
            </button>
            <button
              type="button"
              className="quiet-control chat-tab-close"
              title={t.drawer.closeTab}
              aria-label={t.drawer.closeTab}
              onClick={() => props.onClose(tab.key)}
            >
              <Icon name="x" size={12} />
            </button>
          </span>
        );
      })}
      </div>
      {scroll.metrics.clientWidth > 0 && scroll.metrics.scrollWidth > scroll.metrics.clientWidth + 1 && (
        <div className="chat-tabs-scrollbar-row chat-tabs-scrollbar-row-tabs">
          <HScrollBar target={scroll.element} view={scroll.metrics} label={t.chatTabs.scrollTabs} />
        </div>
      )}
    </div>
  );
}
