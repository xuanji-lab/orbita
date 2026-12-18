import { createPortal } from "react-dom";
import type { CSSProperties, ReactNode } from "react";
import { WORKSPACE_COLORS, type WorkspaceColor } from "@shared/settings";
import type { SessionMeta } from "@shared/session";
import { Icon } from "../../shell/Icon";
import { IconButton } from "../../shell/IconButton";
import { Menu, type MenuItem } from "../../shell/Menu";
import { CapTitle } from "../../shell/SessionCapsule";
import { useHScroll } from "../../shell/h-scroll.ts";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { Segmented, SelectButton } from "../settings/SettingControls";
import { useT } from "../../locale.ts";
import type { SessionEngine } from "./useChatSession";
import {
  chatTabColumnMarker,
  chatTabTrackIndex,
  type ChatColumnCount,
  type ChatTab,
} from "./chat-tabs-state.ts";
import "./chat-top-tabs.css";

export type ChatTopLayout = "global" | "slots" | "tracks";

export function chatTopLayoutFromLocation(): ChatTopLayout {
  const value = new URLSearchParams(window.location.search).get("layout");
  return value === "slots" || value === "tracks" ? value : "global";
}

interface ChatTopTabsProps {
  host: HTMLDivElement;
  tabs: readonly ChatTab[];
  activeKey: string;
  engine: SessionEngine;
  fallbackWorkspaceId: string | null;
  runningFixture: readonly string[];
  layout: ChatTopLayout;
  onLayout: (layout: ChatTopLayout) => void;
  columns: ChatColumnCount;
  onColumns: (columns: ChatColumnCount) => void;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  onMove: (key: string, target: 0 | 1) => void;
  columnWidth: number;
  viewportWidth: number;
  scrollLeft: number;
  range: { start: number; end: number };
  openItems: MenuItem[];
  onOpenQuery: (query: string) => void;
  onOpenMenu: (open: boolean) => void;
  workspaceColors: Readonly<Record<string, WorkspaceColor>> | undefined;
  onWorkspaceColor: (workspaceId: string, color: WorkspaceColor) => void;
}

interface TopEntry {
  tab: ChatTab;
  index: number;
  meta: SessionMeta | undefined;
  title: string;
  running: boolean;
  color: WorkspaceColor | undefined;
}

export function ChatTopTabsPortal(props: ChatTopTabsProps): ReactNode {
  return createPortal(<ChatTopTabs {...props} />, props.host);
}

function ChatTopTabs(props: ChatTopTabsProps) {
  const t = useT();
  const entries = props.tabs.map((tab, index): TopEntry => {
    const meta = tab.sessionId === null ? undefined : props.engine.sessions.find((entry) => entry.id === tab.sessionId);
    const workspaceId = meta?.workspaceId ?? (tab.sessionId === null ? props.fallbackWorkspaceId : null);
    return {
      tab,
      index,
      meta,
      title: meta?.title ?? t.common.newTask,
      running:
        (tab.sessionId !== null && props.engine.phaseOf(tab.sessionId) !== "idle") ||
        (tab.sessionId !== null && props.runningFixture.includes(tab.sessionId)),
      color: workspaceId === null ? undefined : props.workspaceColors?.[workspaceId],
    };
  });
  const activeEntry = entries.find((entry) => entry.tab.key === props.activeKey) ?? entries[0];
  const activeWorkspaceId =
    activeEntry?.meta?.workspaceId ?? (activeEntry?.tab.sessionId === null ? props.fallbackWorkspaceId : null) ?? null;
  const activeWorkspace = props.engine.workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  const allItems: MenuItem[] = entries.map((entry) => ({
    id: entry.tab.key,
    label: entry.title,
    subLabel: entry.meta === undefined ? undefined : (props.engine.workspaces.find((w) => w.id === entry.meta?.workspaceId)?.name ?? t.chatTabs.noWorkspace),
    avatar: <WorkspaceDot color={entry.color} />,
    checked: entry.tab.key === props.activeKey,
    onSelect: () => props.onActivate(entry.tab.key),
  }));
  const shared: SharedToolsProps = {
    layout: props.layout,
    onLayout: props.onLayout,
    columns: props.columns,
    onColumns: props.onColumns,
    allItems,
    openItems: props.openItems,
    onOpenQuery: props.onOpenQuery,
    onOpenMenu: props.onOpenMenu,
    activeWorkspaceId,
    activeWorkspaceName: activeWorkspace?.name ?? null,
    activeColor: activeWorkspaceId === null ? undefined : props.workspaceColors?.[activeWorkspaceId],
    onWorkspaceColor: props.onWorkspaceColor,
  };

  if (props.layout === "slots") {
    return (
      <div className="chat-top-slots" data-layout="slots">
        {entries.slice(props.range.start, props.range.end).map((entry) => (
          <section
            key={entry.tab.key}
            className="chat-top-slot"
            data-active={entry.tab.key === props.activeKey || undefined}
            data-color={entry.color}
            style={columnStyle(entry.index, props.scrollLeft, props.columnWidth)}
          >
            <button
              type="button"
              role="tab"
              aria-selected={entry.tab.key === props.activeKey}
              className="chat-top-slot-main"
              title={entry.title}
              onClick={() => props.onActivate(entry.tab.key)}
            >
              <CapTitle
                title={entry.title}
                leading={
                  <>
                    <WorkspaceDot color={entry.color} />
                    {entry.running && <Icon name="loader-circle" size={12} className="chat-top-running" />}
                  </>
                }
              />
            </button>
            <span className="chat-top-column-label">{t.chatTabs.column(chatTabTrackIndex(entry.index, props.columns) + 1)}</span>
            <Menu
              items={allItems}
              align="end"
              panelMinWidth={220}
              panelMaxWidth={360}
              trigger={({ open, toggle }) => (
                <IconButton label={t.chatTabs.allTabs} size={24} ariaExpanded={open} onClick={toggle}>
                  <Icon name="chevron-down" size={12} />
                </IconButton>
              )}
            />
          </section>
        ))}
        <TopTools {...shared} floating />
      </div>
    );
  }

  if (props.layout === "tracks") {
    return (
      <div className="chat-top-tracks" data-layout="tracks">
        {Array.from({ length: props.range.end - props.range.start }, (_, offset) => props.range.start + offset).map((columnIndex) => {
          const track = chatTabTrackIndex(columnIndex, props.columns);
          const trackEntries = entries.filter((entry) => chatTabTrackIndex(entry.index, props.columns) === track);
          return (
            <section
              key={columnIndex}
              className="chat-top-track"
              style={columnStyle(columnIndex, props.scrollLeft, props.columnWidth)}
              aria-label={t.chatTabs.column(track + 1)}
            >
              {trackEntries.length === 0 ? (
                <PanelEmpty icon="message-square">{t.chatTabs.emptyTrack}</PanelEmpty>
              ) : (
                <TopTabButtons
                  entries={trackEntries}
                  activeKey={props.activeKey}
                  onActivate={props.onActivate}
                  onClose={props.onClose}
                  onMove={(key) => props.onMove(key, track === 0 ? 1 : 0)}
                  moveTarget={track === 0 ? 1 : 0}
                />
              )}
            </section>
          );
        })}
        <TopTools {...shared} floating />
      </div>
    );
  }

  const activeIndex = entries.findIndex((entry) => entry.tab.key === props.activeKey);
  const marker = activeIndex < 0 ? null : chatTabColumnMarker({
    index: activeIndex,
    scrollLeft: props.scrollLeft,
    viewportWidth: props.viewportWidth,
    columnWidth: props.columnWidth,
  });
  return (
    <div className="chat-top-global" data-layout="global">
      <TopTabButtons
        entries={entries}
        activeKey={props.activeKey}
        onActivate={props.onActivate}
        onClose={props.onClose}
      />
      <TopTools {...shared} />
      {marker !== null && activeEntry !== undefined && (
        <span
          className="chat-top-column-marker"
          data-color={activeEntry.color}
          style={{ left: marker.left, width: marker.width }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

interface SharedToolsProps {
  layout: ChatTopLayout;
  onLayout: (layout: ChatTopLayout) => void;
  columns: ChatColumnCount;
  onColumns: (columns: ChatColumnCount) => void;
  allItems: MenuItem[];
  openItems: MenuItem[];
  onOpenQuery: (query: string) => void;
  onOpenMenu: (open: boolean) => void;
  activeWorkspaceId: string | null;
  activeWorkspaceName: string | null;
  activeColor: WorkspaceColor | undefined;
  onWorkspaceColor: (workspaceId: string, color: WorkspaceColor) => void;
}

function TopTools(props: SharedToolsProps & { floating?: boolean }) {
  const t = useT();
  const colorItems: MenuItem[] = WORKSPACE_COLORS.map((color) => ({
    id: color,
    label: workspaceColorLabel(color, t.chatTabs),
    avatar: <WorkspaceDot color={color} />,
    checked: props.activeColor === color,
    disabled: props.activeWorkspaceId === null,
    onSelect: () => {
      if (props.activeWorkspaceId !== null) props.onWorkspaceColor(props.activeWorkspaceId, color);
    },
  }));
  const layoutItems: MenuItem[] = [
    { id: "global", label: t.chatTabs.global, checked: props.layout === "global", onSelect: () => props.onLayout("global") },
    { id: "slots", label: t.chatTabs.slots, checked: props.layout === "slots", onSelect: () => props.onLayout("slots") },
    { id: "tracks", label: t.chatTabs.tracks, checked: props.layout === "tracks", onSelect: () => props.onLayout("tracks") },
    { id: "columns-rule", label: "", rule: true },
    { id: "one-column", label: t.chatTabs.oneColumn, checked: props.columns === 1, onSelect: () => props.onColumns(1) },
    { id: "two-columns", label: t.chatTabs.twoColumns, checked: props.columns === 2, onSelect: () => props.onColumns(2) },
  ];
  return (
    <div className={props.floating === true ? "chat-top-tools floating" : "chat-top-tools"}>
      <Segmented
        className="chat-top-columns"
        label={t.chatTabs.columns}
        value={props.columns}
        options={[
          { value: 1 as const, label: t.chatTabs.oneShort, title: t.chatTabs.oneColumn },
          { value: 2 as const, label: t.chatTabs.twoShort, title: t.chatTabs.twoColumns },
        ]}
        onChange={props.onColumns}
      />
      <Menu
        items={props.openItems}
        searchable
        searchPlaceholder={t.chatTabs.searchTasks}
        onSearch={props.onOpenQuery}
        onOpenChange={props.onOpenMenu}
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
      <Menu
        items={props.allItems}
        align="end"
        panelMinWidth={220}
        panelMaxWidth={360}
        trigger={({ open, toggle }) => (
          <IconButton className="chat-top-all-tabs" label={t.chatTabs.allTabs} size={28} ariaExpanded={open} onClick={toggle}>
            <Icon name="chevron-down" size={14} />
          </IconButton>
        )}
      />
      <Menu
        items={colorItems}
        align="end"
        panelMinWidth={180}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className="quiet-control chat-top-color-trigger"
            title={props.activeWorkspaceName === null ? t.chatTabs.noWorkspace : t.chatTabs.colorFor(props.activeWorkspaceName)}
            aria-label={props.activeWorkspaceName === null ? t.chatTabs.noWorkspace : t.chatTabs.colorFor(props.activeWorkspaceName)}
            aria-expanded={open}
            disabled={props.activeWorkspaceId === null}
            onClick={toggle}
          >
            <WorkspaceDot color={props.activeColor} />
            <Icon name="chevron-down" size={12} />
          </button>
        )}
      />
      <Menu
        items={layoutItems}
        align="end"
        panelMinWidth={140}
        trigger={({ open, toggle }) => (
          <SelectButton open={open} title={t.chatTabs.layout} onClick={toggle}>
            {props.layout === "global" ? t.chatTabs.global : props.layout === "slots" ? t.chatTabs.slots : t.chatTabs.tracks}
          </SelectButton>
        )}
      />
    </div>
  );
}

function TopTabButtons(props: {
  entries: readonly TopEntry[];
  activeKey: string;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  onMove?: (key: string) => void;
  moveTarget?: 0 | 1;
}) {
  const t = useT();
  const order = props.entries.map((entry) => `${entry.tab.key}:${entry.tab.sessionId ?? ""}`).join("\n");
  const scroll = useHScroll('[data-active="true"]', [order, props.activeKey]);
  const onKeyDown = (event: React.KeyboardEvent, index: number): void => {
    let target: number | null = null;
    if (event.key === "ArrowLeft") target = Math.max(0, index - 1);
    if (event.key === "ArrowRight") target = Math.min(props.entries.length - 1, index + 1);
    if (event.key === "Home") target = 0;
    if (event.key === "End") target = props.entries.length - 1;
    if (target === null) return;
    const entry = props.entries[target];
    if (entry === undefined) return;
    event.preventDefault();
    props.onActivate(entry.tab.key);
    event.currentTarget.parentElement?.parentElement?.querySelectorAll<HTMLButtonElement>("[role=tab]")[target]?.focus();
  };
  return (
    <div
      id={`chat-top-strip-${props.moveTarget ?? "all"}`}
      ref={scroll.ref}
      className="chat-top-strip h-scroll"
      role="tablist"
      aria-label={t.chatTabs.tabs}
      data-fade-start={scroll.fade.start || undefined}
      data-fade-end={scroll.fade.end || undefined}
      onScroll={scroll.onScroll}
    >
      {props.entries.map((entry, index) => (
        <span
          key={entry.tab.key}
          className="chat-top-tab"
          data-active={entry.tab.key === props.activeKey || undefined}
          data-color={entry.color}
        >
          <button
            type="button"
            role="tab"
            aria-selected={entry.tab.key === props.activeKey}
            className="chat-top-tab-main"
            title={entry.title}
            onClick={() => props.onActivate(entry.tab.key)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            <WorkspaceDot color={entry.color} />
            {entry.running && <Icon name="loader-circle" size={12} className="chat-top-running" />}
            <span className="chat-top-tab-name">{entry.title}</span>
          </button>
          {props.onMove !== undefined && props.moveTarget !== undefined && (
            <button
              type="button"
              className="quiet-control chat-top-tab-action"
              title={props.moveTarget === 0 ? t.chatTabs.moveLeft : t.chatTabs.moveRight}
              aria-label={props.moveTarget === 0 ? t.chatTabs.moveLeft : t.chatTabs.moveRight}
              onClick={() => props.onMove?.(entry.tab.key)}
            >
              <Icon name={props.moveTarget === 0 ? "chevron-left" : "chevron-right"} size={12} />
            </button>
          )}
          <button
            type="button"
            className="quiet-control chat-top-tab-action close"
            title={t.drawer.closeTab}
            aria-label={t.drawer.closeTab}
            onClick={() => props.onClose(entry.tab.key)}
          >
            <Icon name="x" size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

function WorkspaceDot(props: { color: WorkspaceColor | undefined }) {
  return <span className="workspace-identity-dot" data-color={props.color} aria-hidden="true" />;
}

function workspaceColorLabel(
  color: WorkspaceColor,
  messages: ReturnType<typeof useT>["chatTabs"],
): string {
  if (color === "iris") return messages.colorIris;
  if (color === "orchid") return messages.colorOrchid;
  if (color === "mineral") return messages.colorMineral;
  return messages.colorVermilion;
}

function columnStyle(index: number, scrollLeft: number, columnWidth: number): CSSProperties {
  return { left: index * columnWidth - scrollLeft, width: columnWidth };
}
