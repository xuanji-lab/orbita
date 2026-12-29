import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FileSearchHit, FileSearchResponse } from "@shared/files";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import { useT } from "../locale.ts";
import { api } from "../api";
import { Icon } from "./Icon";
import { PanelEmpty } from "./PanelEmpty";
import {
  buildStaticResults,
  fileResults,
  groupCap,
  groupResults,
  highlightSegments,
  type SearchCommand,
  type SearchResult,
  type SearchResultKind,
  type SearchScope,
} from "./search-palette.ts";
import "./search-palette.css";

const SCOPES: readonly SearchScope[] = ["all", "commands", "sessions", "workspaces", "files"];
const FILE_SEARCH_DEBOUNCE_MS = 180;

type Entry =
  | { key: string; type: "result"; result: SearchResult }
  | { key: string; type: "more" | "less"; kind: SearchResultKind };

type FileState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; hits: FileSearchHit[]; truncated: boolean; scanStopped: boolean }
  | { status: "error"; message: string };

export function SearchPalette(props: {
  open: boolean;
  /** modal = 居中弹层；inline = 左侧栏内嵌（不遮挡中间、Tab 不设陷阱） */
  variant?: "modal" | "inline";
  onClose: () => void;
  commands: readonly SearchCommand[];
  sessions: readonly SessionMeta[];
  workspaces: readonly Workspace[];
  /** 文件结果来自哪个工作区；只用于给文件组名交代范围 */
  fileWorkspaceName: string;
  onSearchFiles: (query: string, signal: AbortSignal) => Promise<FileSearchResponse>;
  /** 显式进入慢速语义检索 / 软件问答；只有点击或 Cmd/Ctrl+Enter 才触发，不随按键自动调模型 */
  onAskAgent: (query: string, scope: SearchScope) => void;
  onOpenSession: (id: string) => void;
  onOpenWorkspace: (id: string) => void;
  onOpenFile: (path: string) => void;
}) {
  const t = useT();
  const inline = props.variant === "inline";
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SearchScope>("all");
  const [limits, setLimits] = useState<Partial<Record<SearchResultKind, number>>>({});
  const [selected, setSelected] = useState(0);
  const [files, setFiles] = useState<FileState>({ status: "idle" });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const previousFocus = useRef<Element | null>(null);
  /** Esc / 点遮罩取消时回焦；选中结果打开新页面时不回焦，避免 Enter 又触发入口按钮 */
  const restoreFocus = useRef(true);

  useEffect(() => {
    if (!props.open) return;
    previousFocus.current = document.activeElement;
    restoreFocus.current = true;
    setQuery("");
    setScope("all");
    setLimits({});
    setSelected(0);
    setFiles({ status: "idle" });
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      if (restoreFocus.current && previousFocus.current instanceof HTMLElement) previousFocus.current.focus();
    };
  }, [props.open]);

  useEffect(() => {
    if (!props.open || inline) return;
    const onTab = (event: KeyboardEvent): void => {
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (dialog === null) return;
      const focusable = dialog.querySelectorAll<HTMLElement>(
        'input, button:not([disabled]):not([tabindex="-1"]), [tabindex="0"]',
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const outside = active === null || !dialog.contains(active);
      if (event.shiftKey && (outside || active === first)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && (outside || active === last)) {
        event.preventDefault();
        first?.focus();
      }
    };
    // capture：焦点真跑到弹层外时，keydown 不会经过弹层自己的 React onKeyDown。
    document.addEventListener("keydown", onTab, true);
    return () => document.removeEventListener("keydown", onTab, true);
  }, [props.open, inline]);

  useEffect(() => {
    if (!props.open || query.trim() === "" || (scope !== "all" && scope !== "files")) {
      setFiles({ status: "idle" });
      return;
    }
    const controller = new AbortController();
    setFiles({ status: "loading" });
    const timer = window.setTimeout(() => {
      void props.onSearchFiles(query.trim(), controller.signal)
        .then((response) => {
          if (controller.signal.aborted || response.cancelled === true) return;
          setFiles({ status: "ready", hits: response.hits, truncated: response.truncated, scanStopped: response.scanStopped === true });
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          setFiles({ status: "error", message: cause instanceof Error ? cause.message : String(cause) });
        });
    }, FILE_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [props.open, query, scope, props.onSearchFiles]);

  const staticResults = useMemo(
    () => buildStaticResults({ query, scope, commands: props.commands, sessions: props.sessions, workspaces: props.workspaces, now: Date.now(), t }),
    [query, scope, props.commands, props.sessions, props.workspaces, t],
  );
  const results = useMemo(
    () => [...staticResults, ...(files.status === "ready" ? fileResults(files.hits) : [])],
    [staticResults, files],
  );
  const groups = useMemo(() => {
    const next = groupResults(results, scope, t);
    if (scope === "files" || files.status === "loading" || files.status === "error") {
      if (!next.some((group) => group.kind === "files")) {
        next.push({ kind: "files", label: t.search.groups.files, results: [] });
      }
    }
    return next;
  }, [results, scope, t, files.status]);

  const entriesByGroup = useMemo(() => {
    const queryEmpty = query.trim() === "";
    return groups.map((group) => {
      const initial = groupCap(scope, group.kind, queryEmpty);
      const limit = limits[group.kind] ?? initial;
      const entries: Entry[] = group.results.slice(0, limit).map((result) => ({ key: result.id, type: "result", result }));
      if (group.results.length > limit) entries.push({ key: `more:${group.kind}`, type: "more", kind: group.kind });
      else if (limit > initial) entries.push({ key: `less:${group.kind}`, type: "less", kind: group.kind });
      return { group, entries };
    });
  }, [groups, limits, query, scope]);
  const entries = useMemo(() => entriesByGroup.flatMap(({ entries: groupEntries }) => groupEntries), [entriesByGroup]);
  const entryIndexes = useMemo(() => new Map(entries.map((entry, index) => [entry.key, index] as const)), [entries]);

  useEffect(() => {
    setSelected(0);
    setLimits({});
    // 文件组在最后，晚到不会移动前项下标；不要因 files.status 把用户已选的第 N 条跳回第一条。
  }, [query, scope]);
  useEffect(() => {
    if (selected < entries.length) return;
    setSelected(Math.max(0, entries.length - 1));
  }, [entries.length, selected]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const runEntry = (entry: Entry): void => {
    if (entry.type !== "result") {
      if (entry.type === "more") {
        setLimits((current) => ({ ...current, [entry.kind]: (current[entry.kind] ?? groupCap(scope, entry.kind, query.trim() === "")) + 50 }));
      } else {
        setLimits((current) => ({ ...current, [entry.kind]: undefined }));
      }
      return;
    }
    const result = entry.result;
    restoreFocus.current = false;
    previousFocus.current = null;
    props.onClose();
    switch (result.kind) {
      case "commands":
        result.command.run();
        break;
      case "sessions":
        props.onOpenSession(result.session.id);
        break;
      case "workspaces":
        props.onOpenWorkspace(result.workspace.id);
        break;
      case "files":
        props.onOpenFile(result.file.path);
        break;
    }
  };

  const runAgentSearch = (): void => {
    const text = query.trim();
    if (text === "") return;
    restoreFocus.current = false;
    previousFocus.current = null;
    props.onClose();
    props.onAskAgent(text, scope);
  };

  const changeScope = (next: SearchScope): void => {
    setScope(next);
    // 点范围页签后连续输入 / Enter 仍属于搜索框，而不是留在页签按钮上
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const onKeyDown = (event: React.KeyboardEvent): void => {
    // 与 composer 同一判据：部分输入法只给 keyCode 229；确认候选词的 Enter 不能打开结果。
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      // 即使焦点刚从结果按钮 / 页签过来，也交回 combobox，随后 Enter 永远走高亮条目。
      inputRef.current?.focus();
      if (entries.length > 0) {
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setSelected((current) => (current + delta + entries.length) % entries.length);
      }
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && query.trim() !== "") {
      event.preventDefault();
      runAgentSearch();
      return;
    }
    if (event.key === "Enter" && event.target === inputRef.current) {
      event.preventDefault();
      const entry = entries[selected];
      if (entry !== undefined) runEntry(entry);
    }
  };

  if (!props.open) return null;
  const dialog = (
      <div
        ref={dialogRef}
        className={`search-palette${inline ? " search-palette-inline" : ""}`}
        role={inline ? "region" : "dialog"}
        aria-modal={inline ? undefined : true}
        aria-label={t.search.title}
        onKeyDown={onKeyDown}
      >
        <div className="search-palette-head">
          <div className="search-palette-input-wrap">
            <Icon name="search" size={16} strokeWidth={1.8} />
            <input
              ref={inputRef}
              value={query}
              role="combobox"
              aria-expanded="true"
              aria-controls="search-palette-list"
              aria-activedescendant={entries[selected] === undefined ? undefined : `search-option-${selected}`}
              aria-label={t.search.title}
              placeholder={t.search.placeholder}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query !== "" && (
              <button type="button" className="quiet-control search-palette-clear" aria-label={t.search.clear} title={t.search.clear} onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}>
                <Icon name="x" size={14} strokeWidth={1.8} />
              </button>
            )}
          </div>
          <div className="search-palette-scopes" role="tablist" aria-label={t.search.title}>
            {SCOPES.map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={scope === item}
                className="quiet-control search-palette-scope"
                onClick={() => changeScope(item)}
              >
                {item === "all" ? t.search.all : t.search.groups[item]}
              </button>
            ))}
          </div>
        </div>

        <div ref={listRef} id="search-palette-list" className="search-palette-list" role="listbox" aria-label={t.search.title}>
          {entriesByGroup.map(({ group, entries: groupEntries }) => (
            <section key={group.kind} className="search-palette-group" aria-label={group.label}>
              <div className="search-palette-group-title">
                <span>{query.trim() === "" && group.kind === "commands" ? t.search.suggested : query.trim() === "" && group.kind === "sessions" ? t.search.recent : group.kind === "files" ? t.search.currentFiles(props.fileWorkspaceName) : group.label}</span>
                <span className="row-trailing">{group.results.length}</span>
              </div>
              {groupEntries.map((entry) => {
                const index = entryIndexes.get(entry.key) ?? 0;
                const active = index === selected;
                if (entry.type !== "result") {
                  return (
                    <button
                      key={entry.key}
                      id={`search-option-${index}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className="search-palette-more"
                      onMouseMove={() => setSelected(index)}
                      onClick={() => runEntry(entry)}
                    >
                      <Icon name={entry.type === "more" ? "chevron-down" : "chevron-up"} size={14} strokeWidth={1.8} />
                      <span>{entry.type === "more" ? t.search.more : t.search.fewer}</span>
                    </button>
                  );
                }
                const result = entry.result;
                return (
                  <button
                    key={entry.key}
                    id={`search-option-${index}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`search-palette-row${result.subtitle === undefined ? " is-single" : ""}`}
                    tabIndex={-1}
                    onMouseMove={() => setSelected(index)}
                    onClick={() => runEntry(entry)}
                  >
                    <span className="search-palette-row-icon"><Icon name={result.icon} size={14} strokeWidth={1.8} /></span>
                    <span className="search-palette-row-main">
                      <span className="search-palette-row-title">
                        <Highlight text={result.title} query={query} />
                      </span>
                      {result.subtitle !== undefined && (
                        <span className="search-palette-row-subtitle"><Highlight text={result.subtitle} query={query} /></span>
                      )}
                    </span>
                    {result.trailing !== undefined && <span className="search-palette-row-trailing row-trailing">{result.trailing}</span>}
                  </button>
                );
              })}
              {group.kind === "files" && files.status === "loading" && <PanelEmpty busy>{t.search.loading}</PanelEmpty>}
              {group.kind === "files" && files.status === "error" && <PanelEmpty tone="danger">{t.search.loadFailed(files.message)}</PanelEmpty>}
              {group.kind === "files" && files.status === "ready" && files.truncated && (
                <div className="search-palette-note">{files.scanStopped ? t.search.scanStopped : t.search.truncated}</div>
              )}
            </section>
          ))}
          {entries.length === 0 && files.status !== "loading" && files.status !== "error" && (
            <PanelEmpty icon="search">{query.trim() === "" && scope === "files" ? t.search.emptyFiles : t.search.noResults}</PanelEmpty>
          )}
        </div>

        {query.trim() !== "" && (
          <button
            type="button"
            className="search-palette-agent"
            aria-label={`${t.search.agentAction}「${query.trim()}」`}
            onClick={runAgentSearch}
          >
            <span className="search-palette-agent-icon"><Icon name="bot" size={16} strokeWidth={1.8} /></span>
            <span className="search-palette-agent-main">
              <span className="search-palette-agent-title">
                {t.search.agentAction}<span className="search-palette-agent-query">「{query.trim()}」</span>
              </span>
              <span className="search-palette-agent-subtitle">
                <span className="search-palette-agent-description-full">{t.search.agentDescription}</span>
                <span className="search-palette-agent-description-compact">{t.search.agentDescriptionCompact}</span>
              </span>
            </span>
            <span className="search-palette-agent-keys">
              <kbd className="search-palette-agent-shortcut">{api.platform === "darwin" ? "Cmd" : "Ctrl"}</kbd>
              <Icon name="corner-down-left" size={12} strokeWidth={1.8} />
            </span>
          </button>
        )}

        <div className="search-palette-foot" aria-hidden="true">
          <span><kbd><Icon name="arrow-up" size={12} /><Icon name="arrow-down" size={12} /></kbd>{t.search.select}</span>
          <span><kbd><Icon name="corner-down-left" size={12} /></kbd>{t.search.open}</span>
          <span><kbd>esc</kbd>{t.search.close}</span>
        </div>
      </div>
  );
  if (inline) return dialog;
  return createPortal(
    <div className="search-palette-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) props.onClose();
    }}>{dialog}</div>,
    document.body,
  );
}

function Highlight(props: { text: string; query: string }) {
  return highlightSegments(props.text, props.query).map((segment, index) =>
    segment.hit ? <mark key={index}>{segment.text}</mark> : <span key={index}>{segment.text}</span>,
  );
}
