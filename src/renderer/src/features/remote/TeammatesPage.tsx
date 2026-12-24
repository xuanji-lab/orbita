/**
 * 同伴页（主对话区，一个共享工作区一页，2026-12-20）：侧栏「同伴」一行打开。纯逻辑在 teammates.ts。
 *
 * - 页头：共享工作区名 · 互联电脑；两个页签「会话」/「留言」（留言页签带给我的新留言数，同侧栏那个角标）。
 * - 会话：一个人一节（别人按最近动静排，未署名垫底），节头一句摘要（「1 条出错 · 5 条在跑」）；行 = 状态饼、标题、
 *   副本的「谁的电脑」、多久前。每人先列 5 条，其余「再显示」；主人归档了的副本收在每节末尾。点一行 = 和原来一样只读打开。
 * - 留言：原来的留言视图原样搬进来（RemoteNotes）。两个页签都挂着、只是藏起没显示的那个：切页签不丢写了一半的留言，
 *   也不丢滚动位置；留言只在留言页签显示着时才记看过（notesToMarkSeen）。
 * - 从这一页打开别人的会话再回来（点侧栏「同伴」一行）：页签、各页签的滚动位置、展开过的「再显示」都还在
 *   （App 按工作区记在 memory 里，页面卸载时存、挂上时取）。
 */
import { useLayoutEffect, useRef, useState } from "react";
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { linkedDrag, startRefDrag } from "../../shell/ref-drop.ts";
import { Icon } from "../../shell/Icon";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { StatusPie } from "../../shell/StatusPie";
import { mirrorRowText, remotePieState, remoteStateLabel, type PersonGroup } from "../../shell/remote-groups.ts";
import { sessionAgeLabel } from "../../shell/relative-time.ts";
import { useT } from "../../locale.ts";
import { Notice } from "../chat/ChatView";
import { linkedRefOf } from "./linked-sessions.ts";
import { remoteChatTarget, type RemoteChatTarget } from "./remote-chat.ts";
import { unseenForMe, type LocalSessionRef } from "./remote-notes.ts";
import { RemoteNotes, type RemoteNotesTarget } from "./RemoteNotes.tsx";
import { TEAMMATE_PAGE_SIZE, teammateGroups, teammatesStaleLine, teammateStateText } from "./teammates.ts";
import "./teammates.css";

export type TeammatesTab = "sessions" | "notes";

/** 主对话区开着的同伴页：留言页签的那些（about 过滤、带着预填写留言）照旧，多一个停在哪个页签 */
export interface TeammatesTarget extends RemoteNotesTarget {
  tab: TeammatesTab;
}

/** 一页离开时要留下的样子（App 按工作区记着，回来时还原） */
export interface TeammatesMemory {
  sessionsScroll: number;
  notesScroll: number;
  /** 点过「再显示」的那几个人（小组 key） */
  expanded: string[];
  /** 展开过归档副本的那几个人 */
  archivedOpen: string[];
}

export function TeammatesPage(props: {
  target: TeammatesTarget;
  /** 快照里的这个共享工作区；不在了是 null */
  workspace: RemoteWorkspace | null;
  fixture: boolean;
  /** 这一页上次离开时的样子；没有是 undefined */
  memory: TeammatesMemory | undefined;
  onMemory: (memory: TeammatesMemory) => void;
  onTab: (tab: TeammatesTab) => void;
  onFilter: (about: string | null) => void;
  onOpenChat: (target: RemoteChatTarget) => void;
  /** 本机的会话：留言关于我从这台电脑共享上去的会话时找标题、打开（同 RemoteNotes） */
  localSessions: readonly LocalSessionRef[];
  onOpenLocal: (sessionId: string) => void;
  onOpenCloudSettings: () => void;
}) {
  const t = useT();
  const { workspace, target } = props;
  const me = workspace?.me ?? null;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(props.memory?.expanded ?? []));
  const [archivedOpen, setArchivedOpen] = useState<ReadonlySet<string>>(() => new Set(props.memory?.archivedOpen ?? []));
  const sessionsRef = useRef<HTMLDivElement>(null);
  const notesRef = useRef<HTMLDivElement>(null);
  // 卸载时存下离开时的样子；挂上时把滚动位置还原（留言视图自己有滚动区：.notes-scroll）
  const latest = useRef({ expanded, archivedOpen });
  latest.current = { expanded, archivedOpen };
  const { onMemory } = props;
  useLayoutEffect(() => {
    const sessionsEl = sessionsRef.current;
    const notesEl = notesRef.current?.querySelector<HTMLElement>(".notes-scroll") ?? null;
    if (sessionsEl !== null) sessionsEl.scrollTop = props.memory?.sessionsScroll ?? 0;
    if (notesEl !== null) notesEl.scrollTop = props.memory?.notesScroll ?? 0;
    return () => {
      onMemory({
        sessionsScroll: sessionsEl?.scrollTop ?? 0,
        notesScroll: notesEl?.scrollTop ?? 0,
        expanded: [...latest.current.expanded],
        archivedOpen: [...latest.current.archivedOpen],
      });
    };
    // 只在挂上 / 卸载时：中途的滚动由浏览器自己记着
  }, []);

  const newNotes = workspace === null || me === null ? 0 : unseenForMe(workspace.notes, me);
  // 连不上：页顶说一次（两个页签共用），下面两个页签都是上次同步到的那份
  const stale = workspace === null ? null : teammatesStaleLine(workspace, t);
  const tabs: { id: TeammatesTab; label: string }[] = [
    { id: "sessions", label: t.teammates.tabSessions },
    { id: "notes", label: t.notes.entry },
  ];
  const tabId = (tab: TeammatesTab): string => `teammates-tab-${tab}`;
  const panelId = (tab: TeammatesTab): string => `teammates-panel-${tab}`;
  const onTabKey = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const next: TeammatesTab = event.key === "Home" ? "sessions" : event.key === "End" ? "notes" : target.tab === "sessions" ? "notes" : "sessions";
    props.onTab(next);
    document.getElementById(tabId(next))?.focus();
  };

  return (
    <div className="tm-page">
      <div className="tm-head">
        <div className="tm-col tm-head-row">
          <h2 className="tm-title">
            <span className="tm-title-name">{workspace?.name ?? t.teammates.title}</span>
            {workspace !== null && (
              <span className="ws-host" data-offline={workspace.connection.status === "offline" || undefined}>
                <Icon name={workspace.connection.status === "offline" ? "server-off" : "server"} size={12} strokeWidth={1.8} />
                {workspace.host}
              </span>
            )}
          </h2>
          <div className="tm-tabs" role="tablist" aria-label={t.teammates.tabs}>
            {tabs.map((tab) => {
              const selected = target.tab === tab.id;
              return (
                <button
                  key={tab.id}
                  id={tabId(tab.id)}
                  type="button"
                  role="tab"
                  className="tm-tab"
                  aria-selected={selected}
                  aria-controls={panelId(tab.id)}
                  tabIndex={selected ? 0 : -1}
                  onKeyDown={onTabKey}
                  onClick={() => props.onTab(tab.id)}
                >
                  {tab.label}
                  {tab.id === "notes" && newNotes > 0 && (
                    <span className="shared-badge" role="img" aria-label={t.notes.entryTip(newNotes)}>
                      {newNotes}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
        {stale !== null && (
          <div className="tm-col tm-stale">
            <Notice icon="server-off" tone="bad">
              {stale}
            </Notice>
          </div>
        )}
      </div>
      <div
        ref={sessionsRef}
        id={panelId("sessions")}
        className="tm-panel tm-sessions"
        role="tabpanel"
        aria-labelledby={tabId("sessions")}
        hidden={target.tab !== "sessions"}
      >
        <div className="tm-col">
          <SessionsTab
            workspace={workspace}
            fixture={props.fixture}
            expanded={expanded}
            onExpanded={setExpanded}
            archivedOpen={archivedOpen}
            onArchivedOpen={setArchivedOpen}
            onOpenChat={props.onOpenChat}
            onOpenCloudSettings={props.onOpenCloudSettings}
          />
        </div>
      </div>
      <div
        ref={notesRef}
        id={panelId("notes")}
        className="tm-panel tm-notes"
        role="tabpanel"
        aria-labelledby={tabId("notes")}
        hidden={target.tab !== "notes"}
      >
        <RemoteNotes
          target={target}
          workspace={workspace}
          fixture={props.fixture}
          shown={target.tab === "notes"}
          onFilter={props.onFilter}
          onOpenChat={props.onOpenChat}
          localSessions={props.localSessions}
          onOpenLocal={props.onOpenLocal}
          onOpenCloudSettings={props.onOpenCloudSettings}
        />
      </div>
    </div>
  );
}

function toggled(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

/** 「会话」页签：一个人一节；连不上、没起名、没有别人、别人还没开过会话各有一句 */
function SessionsTab(props: {
  workspace: RemoteWorkspace | null;
  fixture: boolean;
  expanded: ReadonlySet<string>;
  onExpanded: (next: ReadonlySet<string>) => void;
  archivedOpen: ReadonlySet<string>;
  onArchivedOpen: (next: ReadonlySet<string>) => void;
  onOpenChat: (target: RemoteChatTarget) => void;
  onOpenCloudSettings: () => void;
}) {
  const t = useT();
  const { workspace } = props;
  if (workspace === null) return <PanelEmpty icon="message-square-dashed">{t.notes.aboutGone}</PanelEmpty>;
  const me = workspace.me;
  // 连不上时那一句在页顶（两个页签共用）；这里只把「不说现在的状态」传给每一节
  const live = workspace.connection.status !== "offline";
  if (me === null) {
    return (
      <>
        <PanelEmpty icon="user" hint={t.remote.needNameHint(workspace.host)} exit={{ label: t.remote.needNameExit, onClick: props.onOpenCloudSettings }}>
          {t.remote.needName(workspace.host)}
        </PanelEmpty>
      </>
    );
  }
  const groups = teammateGroups(workspace.sessions, me);
  const roster = workspace.notes.people.filter((person) => person.id !== me);
  const now = Date.now();
  const open = (session: RemoteSessionSummary): void => props.onOpenChat(remoteChatTarget(workspace, props.fixture, session));
  return (
    <>
      {groups.length === 0 &&
        (roster.length === 0 ? (
          <PanelEmpty icon="user" hint={t.teammates.noOneHint(workspace.host)}>
            {t.teammates.noOne}
          </PanelEmpty>
        ) : (
          <PanelEmpty icon="message-square-dashed" hint={t.teammates.noSessionsHint}>
            {t.teammates.noSessions}
          </PanelEmpty>
        ))}
      {groups.map((group) => (
        <PersonSection
          key={group.key}
          group={group}
          me={me}
          live={live}
          now={now}
          expanded={props.expanded.has(group.key)}
          onExpanded={() => props.onExpanded(toggled(props.expanded, group.key))}
          archivedOpen={props.archivedOpen.has(group.key)}
          onArchivedOpen={() => props.onArchivedOpen(toggled(props.archivedOpen, group.key))}
          onOpen={open}
          onDragStart={(event, session) => startRefDrag(event, linkedDrag(linkedRefOf(workspace, session)))}
        />
      ))}
    </>
  );
}

/** 一个人（或未署名）那一节 */
function PersonSection(props: {
  group: PersonGroup;
  me: string;
  /** 连得上：节头摘要说状态；连不上只写最近一条多久前 */
  live: boolean;
  now: number;
  expanded: boolean;
  onExpanded: () => void;
  archivedOpen: boolean;
  onArchivedOpen: () => void;
  onOpen: (session: RemoteSessionSummary) => void;
  onDragStart: (event: React.DragEvent<HTMLButtonElement>, session: RemoteSessionSummary) => void;
}) {
  const t = useT();
  const { group } = props;
  const who = group.who;
  const name = who.kind === "person" ? who.name : who.kind === "unsigned" ? t.remote.unsigned : t.remote.me;
  const summary = teammateStateText(group, props.me, props.live, t);
  const latest = group.sessions[0] === undefined ? null : Math.max(...group.sessions.map((s) => s.lastActiveAt));
  const shown = props.expanded ? group.sessions : group.sessions.slice(0, TEAMMATE_PAGE_SIZE);
  const hidden = group.sessions.length - shown.length;
  const row = (session: RemoteSessionSummary): React.ReactNode => {
    const pie = remotePieState(session, props.me);
    const state = remoteStateLabel(session, props.me, t);
    const mirror = mirrorRowText(session, props.me, state, props.now, t);
    return (
      <button
        key={session.id}
        type="button"
        className="tm-row"
        data-remote-id={session.id}
        title={mirror !== null ? mirror.tip : `${state} · ${t.time.lastActiveAt(session.lastActiveAt)}`}
        onClick={() => props.onOpen(session)}
        draggable
        onDragStart={(event) => props.onDragStart(event, session)}
      >
        <span className="tm-row-pie">{pie !== null && <StatusPie state={pie} title={state} />}</span>
        <span className="tm-row-title">{session.title}</span>
        {session.byAgent === true && (
          <span className="shared-mirror" title={t.teammates.byAgentTip}>
            <Icon name="bot" size={12} strokeWidth={1.8} />
            <span>{t.teammates.byAgent}</span>
          </span>
        )}
        {mirror !== null && session.origin !== undefined && (
          <span className="shared-mirror" data-unreadable={session.origin.readable ? undefined : "true"}>
            <Icon name="monitor" size={12} strokeWidth={1.8} />
            <span>{mirror.marker}</span>
          </span>
        )}
        <span className="tm-row-age">{mirror !== null ? mirror.age : sessionAgeLabel(session.lastActiveAt, props.now, t)}</span>
      </button>
    );
  };
  return (
    <section className="tm-person" data-person={group.key}>
      <h3 className="tm-person-head" title={who.kind === "unsigned" ? t.teammates.unsignedTip : name}>
        <span className="tm-person-name">{name}</span>
        <span className="tm-person-summary">
          {summary !== "" ? summary : latest === null ? "" : sessionAgeLabel(latest, props.now, t)}
        </span>
      </h3>
      {shown.map(row)}
      {(hidden > 0 || props.expanded) && group.sessions.length > TEAMMATE_PAGE_SIZE && (
        <button type="button" className="tm-more" aria-expanded={props.expanded} onClick={props.onExpanded}>
          <Icon name={props.expanded ? "chevron-up" : "chevron-down"} size={12} strokeWidth={1.8} />
          {props.expanded ? t.sidebar.showLess : t.sidebar.showMore(hidden, hidden)}
        </button>
      )}
      {group.archived.length > 0 && (
        <>
          <button type="button" className="tm-more" aria-expanded={props.archivedOpen} title={t.remoteMirror.archivedTip} onClick={props.onArchivedOpen}>
            <Icon name={props.archivedOpen ? "chevron-up" : "archive"} size={12} strokeWidth={1.8} />
            {t.remoteMirror.archivedEntry(group.archived.length)}
          </button>
          {props.archivedOpen && group.archived.map(row)}
        </>
      )}
    </section>
  );
}
