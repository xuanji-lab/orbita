/**
 * 右栏的同伴面板：一个共享工作区一次，一人一个页签。留言钉在页签条最前（它的角标总看得见），
 * 人在中间横滚（人多了不把会话挤下去），未署名、归档排在人后面。
 * 留言视图一直挂着、只藏起来：换到别人的页签不丢写了一半的留言。
 */
import { useLayoutEffect, useRef, useState } from "react";
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { linkedDrag, startRefDrag } from "../../shell/ref-drop.ts";
import { Icon } from "../../shell/Icon";
import { Menu } from "../../shell/Menu";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { PanelGroupHead, PanelTitle, RightPanelFrame } from "../../shell/RightPanel";
import { StatusPie } from "../../shell/StatusPie";
import { useHScroll } from "../../shell/h-scroll.ts";
import { mirrorRowText, remotePieState, remoteStateLabel } from "../../shell/remote-groups.ts";
import { sessionAgeLabel } from "../../shell/relative-time.ts";
import { useT } from "../../locale.ts";
import { Notice } from "../chat/ChatView";
import { linkedRefOf } from "./linked-sessions.ts";
import { PersonAvatar } from "./PersonAvatar.tsx";
import { pictureOf } from "./person-picture-urls.ts";
import { CHAT_ICON, remoteChatTarget, type RemoteChatTarget } from "./remote-chat.ts";
import { unseenForMe, type LocalSessionRef } from "./remote-notes.ts";
import { RemoteNotes, type RemoteNotesTarget } from "./RemoteNotes.tsx";
import { archivedSections, mateMarks, matesGroups, matesTabSessions, matesTabs, pageOf, resolveMatesTab, teammatesStaleLine, type MateMark, type MatesTab, type MatesTabKey } from "./teammates.ts";
import { usePersonPictures } from "./usePersonPictures.ts";
import "../../shell/h-scroll.css";
import "./teammates.css";

export interface TeammatesTarget extends RemoteNotesTarget {
  /** null = 回到上次停的页签（没停过就是第一个人） */
  tab: MatesTabKey | null;
}

export interface TeammatesMemory {
  tab: MatesTabKey;
  /** 「再显示 N 条」展开着的组 */
  expanded: string[];
  /** 页签 → 列表滚到哪 */
  scroll: Record<string, number>;
}

const tabId = (key: MatesTabKey): string => `mates-tab-${key}`;
const panelId = (key: MatesTabKey): string => `mates-panel-${key}`;

export function TeammatesPanel(props: {
  target: TeammatesTarget;
  workspaces: readonly RemoteWorkspace[];
  fixture: boolean;
  memory: TeammatesMemory | undefined;
  onMemory: (memory: TeammatesMemory) => void;
  onTab: (tab: MatesTabKey) => void;
  onFilter: (about: string | null) => void;
  onWorkspace: (workspace: RemoteWorkspace) => void;
  onOpenChat: (target: RemoteChatTarget) => void;
  localSessions: readonly LocalSessionRef[];
  onOpenLocal: (sessionId: string) => void;
  onOpenCloudSettings: () => void;
}) {
  const t = useT();
  const { target } = props;
  const workspace = props.workspaces.find((w) => w.host === target.host && w.id === target.workspaceId) ?? null;
  const me = workspace?.me ?? null;
  const tabs = workspace === null || me === null ? [] : matesTabs(workspace, me);
  const tab = resolveMatesTab(tabs, target.tab ?? props.memory?.tab ?? null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(props.memory?.expanded ?? []));
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrolls = useRef<Record<string, number>>({ ...props.memory?.scroll });
  const latest = useRef({ tab, expanded });
  latest.current = { tab, expanded };
  const scroller = (): HTMLElement | null => bodyRef.current?.closest<HTMLElement>(".scroll") ?? null;

  useLayoutEffect(() => {
    const el = scroller();
    if (el === null || tab === "notes") return undefined;
    el.scrollTop = scrolls.current[tab] ?? 0;
    return () => {
      scrolls.current[tab] = el.scrollTop;
    };
  }, [tab]);
  const { onMemory } = props;
  useLayoutEffect(
    () => () => {
      const el = scroller();
      if (el !== null && latest.current.tab !== "notes") scrolls.current[latest.current.tab] = el.scrollTop;
      onMemory({ tab: latest.current.tab, expanded: [...latest.current.expanded], scroll: { ...scrolls.current } });
    },
    [],
  );

  const toggle = (key: string): void =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const header = (
    <>
      <PanelTitle icon="users" title={t.teammates.title} />
      {props.workspaces.length > 1 && (
        <Menu
          items={props.workspaces.map((w) => {
            const fresh = w.me === null ? 0 : unseenForMe(w.notes, w.me);
            return {
              id: `${w.host}/${w.id}`,
              label: w.name,
              checked: w.host === target.host && w.id === target.workspaceId,
              ...(fresh > 0 ? { hint: t.teammates.workspaceNewNotes(fresh) } : {}),
              onSelect: () => props.onWorkspace(w),
            };
          })}
          panelMinWidth={180}
          panelMaxWidth={280}
          trigger={({ open, toggle: toggleMenu }) => (
            <button type="button" className="cap-sel mates-ws no-drag" aria-expanded={open} title={t.teammates.switchWorkspace} aria-label={t.teammates.switchWorkspace} onClick={toggleMenu}>
              <span className="mates-ws-name">{workspace?.name ?? t.teammates.gone}</span>
              <Icon name="chevron-down" size={12} strokeWidth={2} />
            </button>
          )}
        />
      )}
    </>
  );

  const stale = workspace === null ? null : teammatesStaleLine(workspace, t);
  const subheader =
    workspace === null || me === null ? undefined : (
      <div className="mates-sub">
        {stale !== null && (
          <div className="mates-stale">
            <Notice icon="server-off" tone="bad">
              {stale}
            </Notice>
          </div>
        )}
        <MatesTabStrip tabs={tabs} selected={tab} workspace={workspace} me={me} onTab={props.onTab} />
      </div>
    );

  return (
    <RightPanelFrame header={header} contentKey={`teammates:${target.host}/${target.workspaceId}`} {...(subheader === undefined ? {} : { subheader })}>
      <div ref={bodyRef} className="mates-body" data-tab={tab}>
        {workspace === null ? (
          <PanelEmpty icon="message-square-dashed">{t.teammates.gone}</PanelEmpty>
        ) : me === null ? (
          <PanelEmpty icon="user" exit={{ label: t.remote.needNameExit, onClick: props.onOpenCloudSettings }}>
            {t.teammates.needName}
          </PanelEmpty>
        ) : (
          <>
            <div id={panelId("notes")} role="tabpanel" aria-labelledby={tabId("notes")} className="mates-notes" hidden={tab !== "notes"}>
              <RemoteNotes
                target={target}
                workspace={workspace}
                fixture={props.fixture}
                shown={tab === "notes"}
                onFilter={props.onFilter}
                onOpenChat={props.onOpenChat}
                localSessions={props.localSessions}
                onOpenLocal={props.onOpenLocal}
                onOpenCloudSettings={props.onOpenCloudSettings}
              />
            </div>
            {tab !== "notes" && (
              <div id={panelId(tab)} role="tabpanel" aria-labelledby={tabId(tab)} className="mates-list">
                <TabContent
                  tab={tab}
                  tabs={tabs}
                  workspace={workspace}
                  me={me}
                  fixture={props.fixture}
                  expanded={expanded}
                  onToggle={toggle}
                  onTab={props.onTab}
                  onOpenChat={props.onOpenChat}
                />
              </div>
            )}
          </>
        )}
      </div>
    </RightPanelFrame>
  );
}

function MatesTabStrip(props: { tabs: readonly MatesTab[]; selected: MatesTabKey; workspace: RemoteWorkspace; me: string; onTab: (tab: MatesTabKey) => void }) {
  const t = useT();
  const pictures = usePersonPictures();
  const scroll = useHScroll('[data-reveal="true"]', [props.tabs.map((tab) => tab.key).join("\n"), props.selected]);
  const keys = props.tabs.map((tab) => tab.key);
  const onKey = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    const at = keys.indexOf(props.selected);
    const next =
      event.key === "ArrowRight" ? keys[(at + 1) % keys.length] : event.key === "ArrowLeft" ? keys[(at - 1 + keys.length) % keys.length] : event.key === "Home" ? keys[0] : event.key === "End" ? keys[keys.length - 1] : undefined;
    if (next === undefined) return;
    event.preventDefault();
    props.onTab(next);
    requestAnimationFrame(() => document.getElementById(tabId(next))?.focus());
  };
  const button = (tab: MatesTab): React.ReactNode => {
    const selected = tab.key === props.selected;
    const common = {
      id: tabId(tab.key),
      type: "button" as const,
      role: "tab",
      className: "mates-tab",
      "aria-selected": selected,
      "aria-controls": panelId(tab.key),
      tabIndex: selected ? 0 : -1,
      "data-reveal": selected || undefined,
      "data-tab": tab.key,
      onKeyDown: onKey,
      onClick: () => props.onTab(tab.key),
    };
    if (tab.kind === "notes") {
      return (
        <button key={tab.key} {...common} title={t.notes.entryTip(tab.newNotes)}>
          <Icon name="message-square" size={14} strokeWidth={1.8} />
          <span className="mates-tab-name">{t.notes.entry}</span>
          {tab.newNotes > 0 && (
            <span className="shared-badge" role="img" aria-label={t.notes.entryTip(tab.newNotes)}>
              {tab.newNotes}
            </span>
          )}
        </button>
      );
    }
    if (tab.kind === "person") {
      return (
        <button key={tab.key} {...common} title={tab.person.name}>
          <PersonAvatar name={tab.person.name} size={16} picture={pictureOf(pictures, props.workspace.host, tab.person.id, props.me)} />
          <span className="mates-tab-name">{tab.person.name}</span>
          {tab.running && <StatusPie state="running" title={t.teammates.tabRunning} />}
        </button>
      );
    }
    if (tab.kind === "unsigned") {
      return (
        <button key={tab.key} {...common} title={t.teammates.unsignedTip}>
          <Icon name="user" size={14} strokeWidth={1.8} />
          <span className="mates-tab-name">{t.remote.unsigned}</span>
          {tab.running && <StatusPie state="running" title={t.teammates.tabRunning} />}
        </button>
      );
    }
    return (
      <button key={tab.key} {...common} title={t.remoteMirror.archivedTip}>
        <Icon name="archive" size={14} strokeWidth={1.8} />
        <span className="mates-tab-name">{t.teammates.tabArchived}</span>
      </button>
    );
  };
  const [notes, ...rest] = props.tabs;
  return (
    <div className="mates-tabs" role="tablist" aria-label={t.teammates.tabs}>
      {notes !== undefined && button(notes)}
      {rest.length === 0 ? (
        <span className="mates-none">{props.workspace.notes.people.some((person) => person.id !== props.me) ? t.teammates.noSessions : t.teammates.noOne}</span>
      ) : (
        <>
          <span className="mates-tabs-rule" aria-hidden="true" />
          <div
            ref={scroll.ref}
            className="mates-tabs-scroll h-scroll"
            data-fade-start={scroll.fade.start || undefined}
            data-fade-end={scroll.fade.end || undefined}
            onScroll={scroll.onScroll}
          >
            {rest.map(button)}
          </div>
        </>
      )}
    </div>
  );
}

function TabContent(props: {
  tab: Exclude<MatesTabKey, "notes">;
  tabs: readonly MatesTab[];
  workspace: RemoteWorkspace;
  me: string;
  fixture: boolean;
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onTab: (tab: MatesTabKey) => void;
  onOpenChat: (target: RemoteChatTarget) => void;
}) {
  const t = useT();
  const { workspace, me, tab } = props;
  const now = Date.now();
  const live = workspace.connection.status !== "offline";
  const rows = (list: readonly RemoteSessionSummary[]): React.ReactNode =>
    list.map((session) => (
      <MateRow
        key={session.id}
        session={session}
        me={me}
        live={live}
        now={now}
        onOpen={() => props.onOpenChat(remoteChatTarget(workspace, props.fixture, session))}
        onDragStart={(event) => startRefDrag(event, linkedDrag(linkedRefOf(workspace, session)))}
      />
    ));
  const group = (key: string, label: React.ReactNode, list: readonly RemoteSessionSummary[]): React.ReactNode => {
    if (list.length === 0) return null;
    const page = pageOf(list, props.expanded.has(key));
    return (
      <section key={key} className="mates-group" data-group={key}>
        {label}
        {rows(page.shown)}
        {page.toggle && <MoreButton expanded={props.expanded.has(key)} hidden={page.hidden} onClick={() => props.onToggle(key)} />}
      </section>
    );
  };

  if (tab === "archived") {
    return <>{archivedSections(workspace, me).map((section) => group(`archived/${section.key}`, <ArchivedHead workspace={workspace} me={me} person={section.person} />, section.sessions))}</>;
  }
  const sessions = matesTabSessions(workspace, me, tab);
  if (sessions.length === 0) {
    const person = props.tabs.find((entry) => entry.key === tab);
    return (
      <PanelEmpty icon="archive" exit={props.tabs.some((entry) => entry.kind === "archived") ? { label: t.teammates.seeArchived, onClick: () => props.onTab("archived") } : undefined}>
        {t.teammates.allArchived(person?.kind === "person" ? person.person.name : t.remote.unsigned)}
      </PanelEmpty>
    );
  }
  const groups = matesGroups(sessions);
  return (
    <>
      {group(`${tab}/tasks`, <PanelGroupHead label={t.teammates.groupTasks} />, groups.tasks)}
      {group(`${tab}/chats`, <PanelGroupHead label={t.teammates.groupChats} />, groups.chats)}
      <MatesOutputs />
    </>
  );
}

// 产出的数据由文件产出那一步提供；在那之前这一组没有内容，按空组不占位的规则什么也不画。
function MatesOutputs(): React.ReactNode {
  return null;
}

function ArchivedHead(props: { workspace: RemoteWorkspace; me: string; person: { id: string; name: string } | null }) {
  const t = useT();
  const pictures = usePersonPictures();
  const { person } = props;
  return (
    <div className="mates-archived-head">
      {person === null ? (
        <Icon name="user" size={14} strokeWidth={1.8} />
      ) : (
        <PersonAvatar name={person.name} size={16} picture={pictureOf(pictures, props.workspace.host, person.id, props.me)} />
      )}
      <span className="mates-archived-name">{person === null ? t.remote.unsigned : person.name}</span>
    </div>
  );
}

function MoreButton(props: { expanded: boolean; hidden: number; onClick: () => void }) {
  const t = useT();
  return (
    <button type="button" className="tm-more" aria-expanded={props.expanded} onClick={props.onClick}>
      <Icon name={props.expanded ? "chevron-up" : "chevron-down"} size={12} strokeWidth={1.8} />
      {props.expanded ? t.sidebar.showLess : t.sidebar.showMore(props.hidden, props.hidden)}
    </button>
  );
}

/** 一行只放扫一眼要的：在跑 / 出错、标题、多久前；在哪台电脑跑的、同步状态都在悬停说明里 */
function MateRow(props: {
  session: RemoteSessionSummary;
  me: string;
  /** 连不上时不画在跑 / 出错：那是上次同步到的 */
  live: boolean;
  now: number;
  onOpen: () => void;
  onDragStart: (event: React.DragEvent<HTMLButtonElement>) => void;
}) {
  const t = useT();
  const { session } = props;
  const pie = props.live ? remotePieState(session, props.me) : null;
  const state = remoteStateLabel(session, props.me, t);
  const mirror = mirrorRowText(session, props.me, state, props.now, t);
  const marks = mateMarks(session);
  const markTip: Record<MateMark, string> = { referred: t.teammates.referredTip, chat: t.teammates.chatTip, byAgent: t.teammates.byAgentTip };
  const tip = [session.title, mirror !== null ? mirror.tip : `${state} · ${t.time.lastActiveAt(session.lastActiveAt)}`, ...marks.map((mark) => markTip[mark])].join("\n");
  return (
    <button type="button" className="tm-row" data-remote-id={session.id} title={tip} onClick={props.onOpen} draggable onDragStart={props.onDragStart}>
      <span className="tm-row-pie">{pie !== null && <StatusPie state={pie} title={state} />}</span>
      <span className="tm-row-title">{session.title}</span>
      {marks.map((mark) =>
        mark === "referred" ? (
          <span key={mark} className="row-referred" data-referred>
            {t.teammates.referred}
          </span>
        ) : mark === "chat" ? (
          <span key={mark} className="tm-row-kind" title={t.teammates.chatTip} aria-label={t.teammates.chatTip} data-chat>
            <Icon name={CHAT_ICON} size={12} strokeWidth={1.8} />
          </span>
        ) : (
          <span key={mark} className="shared-mirror" aria-hidden="true">
            <Icon name="bot" size={12} strokeWidth={1.8} />
          </span>
        ),
      )}
      <span className="tm-row-age">{mirror !== null ? mirror.age : sessionAgeLabel(session.lastActiveAt, props.now, t)}</span>
    </button>
  );
}
