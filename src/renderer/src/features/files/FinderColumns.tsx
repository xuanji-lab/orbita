import { useEffect, useId, useRef, useState } from "react";
import type { FileEntry, FileRoot } from "@shared/files";
import { FileTypeIcon } from "../../shell/FileTypeIcon.tsx";
import { HScrollBar } from "../../shell/HScrollBar.tsx";
import { Icon } from "../../shell/Icon.tsx";
import { IconButton } from "../../shell/IconButton.tsx";
import { PanelEmpty } from "../../shell/PanelEmpty.tsx";
import { RowHoverAction } from "../../shell/RowHoverAction.tsx";
import { useHScroll } from "../../shell/h-scroll.ts";
import "../../shell/h-scroll.css";
import { pathTail, samePath } from "../../../../shared/path.ts";
import { useT } from "../../locale.ts";
import {
  EMPTY_FINDER_HISTORY,
  countFinderVisibleEntries,
  enterFinderDirectory,
  enterFinderRoot,
  finderBack,
  finderForward,
  finderLocationAtDepth,
  finderLocationForFile,
  initialFinderLocation,
  pruneFinderLocation,
  sameFinderLocation,
  visitFinderLocation,
  type FinderHistory,
} from "./finder-view.ts";
import { filterEntries, orderEntries, orderEntriesByType } from "./tree-view.ts";
import "./finder-columns.css";

export interface FinderEntryRender {
  root: FileRoot;
  dir: string;
  entry: FileEntry;
  selected: boolean;
  onSelect: () => void;
}

/** Finder / Miller 列：只展开选中的一条目录链，每列自己竖滚，整链横滚。 */
export function FinderColumns(props: {
  resetKey: string;
  sessionId: string | null;
  roots: readonly FileRoot[];
  dirs: ReadonlyMap<string, readonly FileEntry[]>;
  rootsLoading: boolean;
  rootsError: string | null;
  actionError: string | null;
  activePath: string | null;
  query: string;
  sort: "name" | "type";
  onSortChange: () => void;
  onOpenPath: (root: string, dir: string) => void;
  onVisibleCountChange: (count: number) => void;
  onReveal: (root: string, path: string) => void;
  onDetach: (root: string) => void;
  onRootContextMenu: (root: FileRoot, position: { x: number; y: number }) => void;
  renderEntry: (args: FinderEntryRender) => React.ReactNode;
  renderRootExtras: (root: FileRoot) => React.ReactNode;
}) {
  const t = useT().files;
  const pathId = useId();
  const pathRef = useRef<HTMLElement | null>(null);
  const [history, setHistory] = useState<FinderHistory>(EMPTY_FINDER_HISTORY);
  const location = history.current;
  const currentRoot = props.roots.find((root) => root.path === location.rootPath) ?? null;
  const pathKey = location.path.join("\n");
  const visibleCount = currentRoot === null ? 0 : countFinderVisibleEntries(location, props.dirs, props.query);
  const scroll = useHScroll(
    location.path.length > 1 ? '[data-current-column="true"]' : null,
    [pathKey, props.roots, props.dirs, props.query, props.sort],
    { wheel: "shift", revealDeps: [pathKey] },
  );

  // 深层路径优先保住当前目录的全名；较早的祖先留在路径条左侧，可横滚找回。
  // 树从预览旁隐藏 → 显示时宽度从 0 恢复，也要重新落到当前段，不能只监听 pathKey。
  useEffect(() => {
    const el = pathRef.current;
    if (el === null) return;
    const reveal = (): void => {
      el.scrollLeft = el.scrollWidth;
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    return () => observer.disconnect();
  }, [pathKey]);

  // 顶部计数回报给 FilesPanel；只数当前目录链的实际命中，不改列表的旧口径。
  useEffect(() => props.onVisibleCountChange(visibleCount), [visibleCount, props.onVisibleCountChange]);

  // 会话 / 工作区换了，旧路径与历史一并作废；视图档位本身由 FilesPanel 保留。
  useEffect(() => setHistory(EMPTY_FINDER_HISTORY), [props.resetKey]);

  // 根清单第一次回来，或当前根被摘掉：落到第一个可用根，不把旧根带进新树。
  useEffect(() => {
    if (location.rootPath !== null && props.roots.some((root) => root.path === location.rootPath)) return;
    const next = initialFinderLocation(props.roots);
    setHistory((now) =>
      sameFinderLocation(now.current, next) ? now : { current: next, past: [], future: [] },
    );
  }, [location.rootPath, props.roots]);

  // 目录链沿途加载 / 保留在刷新目标里；切回 list 会看到同一条已展开路径。
  useEffect(() => {
    if (currentRoot === null || !currentRoot.exists) return;
    for (const dir of location.path) props.onOpenPath(currentRoot.path, dir);
  }, [currentRoot, location.path, props.onOpenPath]);

  // 刷新发现当前目录没了：退回最近的已加载祖先；不等到用户点出一条错误。
  useEffect(() => {
    setHistory((now) => {
      const next = pruneFinderLocation(now.current, props.roots, props.dirs);
      return sameFinderLocation(now.current, next) ? now : { ...now, current: next };
    });
  }, [props.roots, props.dirs, pathKey]);

  // 从引用、左栏或已有标签打开文件时，列视图同步定位到它的父目录。
  useEffect(() => {
    if (props.activePath === null) return;
    const next = finderLocationForFile(props.roots, props.activePath);
    if (next === null) return;
    setHistory((now) => visitFinderLocation(now, next));
  }, [props.activePath, props.roots]);

  const kindName = (root: FileRoot): string =>
    root.kind === "session" ? t.session : root.kind === "workspace" ? t.workspace : t.attached;
  const pathName = (dir: string, index: number): string => {
    if (index === 0) return currentRoot?.label || (currentRoot === null ? dir : kindName(currentRoot));
    return pathTail(dir) || dir;
  };

  return (
    <div className="files-finder" data-testid="files-finder">
      <div className="files-finder-nav">
        <IconButton
          label={t.back}
          size={24}
          disabled={history.past.length === 0}
          onClick={() => setHistory(finderBack)}
        >
          <Icon name="arrow-left" size={14} />
        </IconButton>
        <IconButton
          label={t.forward}
          size={24}
          disabled={history.future.length === 0}
          onClick={() => setHistory(finderForward)}
        >
          <Icon name="arrow-right" size={14} />
        </IconButton>
        <nav ref={pathRef} className="files-finder-path" aria-label={t.pathAria} title={location.path.at(-1) ?? ""}>
          {location.path.map((dir, index) => (
            <span className="files-finder-crumb" key={dir}>
              {index > 0 && <Icon name="chevron-right" size={12} />}
              <button
                type="button"
                title={dir}
                aria-current={index === location.path.length - 1 ? "location" : undefined}
                onClick={() =>
                  setHistory((now) => visitFinderLocation(now, finderLocationAtDepth(now.current, index)))
                }
              >
                {pathName(dir, index)}
              </button>
            </span>
          ))}
        </nav>
        <span className="row-trailing">
          <IconButton
            label={props.sort === "name" ? t.sortByType : t.sortByName}
            size={24}
            onClick={props.onSortChange}
          >
            <Icon name={props.sort === "name" ? "arrow-down-a-z" : "arrow-down-wide-narrow"} size={14} />
          </IconButton>
        </span>
      </div>

      {(props.actionError !== null || props.rootsError !== null) && (
        <div className="files-finder-notices">
          {props.actionError !== null && <PanelEmpty tone="danger">{props.actionError}</PanelEmpty>}
          {props.rootsError !== null && <PanelEmpty tone="danger">{t.rootsFailed} {props.rootsError}</PanelEmpty>}
        </div>
      )}

      <div
        id={pathId}
        className="files-finder-scroll h-scroll"
        data-testid="files-finder-scroll"
        ref={scroll.ref}
        onScroll={scroll.onScroll}
        data-fade-start={scroll.fade.start || undefined}
        data-fade-end={scroll.fade.end || undefined}
      >
        <div className="files-finder-track">
          <section
            className="files-finder-column files-finder-roots"
            aria-label={t.rootsAria}
            data-current-column={location.path.length === 0 ? "true" : undefined}
          >
            {props.rootsLoading && props.roots.length === 0 && props.sessionId !== null && (
              <PanelEmpty busy>{t.loading}</PanelEmpty>
            )}
            {props.sessionId === null && (
              <button type="button" className="file-row finder-root-row" disabled title={t.noWorkbench}>
                <Icon name="chevron-right" size={12} />
                <FileTypeIcon name={t.session} kind="directory" size={16} />
                <span className="finder-root-name">{t.session}</span>
              </button>
            )}
            {props.roots.map((root) => {
              const selected = root.path === location.rootPath;
              const missing = root.kind === "attached" && !root.exists;
              return (
                <div className="file-hover-host finder-root-host" key={root.path}>
                  <button
                    type="button"
                    className={`file-row finder-root-row${missing ? " is-missing" : ""}`}
                    data-path={root.path}
                    aria-selected={selected}
                    title={`${kindName(root)}${missing ? ` · ${t.missingTip}` : ""} · ${root.path}`}
                    onClick={() => setHistory((now) => visitFinderLocation(now, enterFinderRoot(root)))}
                    onContextMenu={(event) => {
                      if (root.kind !== "session" || !root.exists) return;
                      event.preventDefault();
                      props.onRootContextMenu(root, { x: event.clientX, y: event.clientY });
                    }}
                  >
                    <Icon name="chevron-right" size={12} />
                    <FileTypeIcon name={root.label} kind="directory" open={selected} size={16} />
                    <span className="finder-root-name">{root.label || kindName(root)}</span>
                    <span className={`row-trailing finder-root-kind${missing ? " finder-root-warning" : ""}`}>
                      {missing ? (
                        <>
                          <Icon name="triangle-alert" size={12} />
                          {t.missingShort}
                        </>
                      ) : (
                        root.kind === "attached" ? t.attachedShort : kindName(root)
                      )}
                    </span>
                  </button>
                  {root.exists && (
                    <RowHoverAction
                      icon="folder-open"
                      title={t.revealInFileManager}
                      onClick={() => props.onReveal(root.path, root.path)}
                      right={8}
                      top={5}
                      size={22}
                      iconSize={13}
                      className="file-hover-act file-row-act"
                    />
                  )}
                  {root.kind === "attached" && root.exists && (
                    <RowHoverAction
                      icon="unlink"
                      title={t.detachTip}
                      onClick={() => props.onDetach(root.path)}
                      right={32}
                      top={5}
                      size={22}
                      iconSize={13}
                      className="file-hover-act file-row-act"
                    />
                  )}
                </div>
              );
            })}
            {!props.rootsLoading && props.roots.length === 0 && props.sessionId !== null && (
              <PanelEmpty icon="folder-open">{t.noRoots}</PanelEmpty>
            )}
            {props.sessionId === null && props.roots.length === 0 && (
              <PanelEmpty icon="folder">{t.noWorkbench}</PanelEmpty>
            )}
          </section>

          {currentRoot !== null && location.path.map((dir, index) => {
            const columnIndex = index + 1;
            const entries = props.dirs.get(dir);
            const shown = entries === undefined
              ? []
              : filterEntries(props.sort === "type" ? orderEntriesByType(entries) : orderEntries(entries), props.query);
            return (
              <section
                className="files-finder-column"
                key={dir}
                data-dir={dir}
                data-current-column={index === location.path.length - 1 ? "true" : undefined}
                aria-label={pathName(dir, index)}
              >
                {index === 0 && props.renderRootExtras(currentRoot)}
                {!currentRoot.exists ? null : entries === undefined ? (
                  <PanelEmpty busy>{t.loading}</PanelEmpty>
                ) : shown.length === 0 ? (
                  // 空 Session 已由附件小节说「没有附件」，不再追加一条通用空目录。
                  currentRoot.kind === "session" && entries.length === 0 && props.query.trim() === "" ? null : (
                  <PanelEmpty icon={props.query.trim() === "" ? "folder-open" : "search"}>
                    {props.query.trim() === "" ? t.emptyFolder : t.noFilterResults}
                  </PanelEmpty>
                  )
                ) : (
                  shown.map((entry) => {
                    const child = `${dir}/${entry.name}`;
                    const isDir = entry.kind === "directory";
                    const selected = isDir
                      ? samePath(location.path[columnIndex] ?? "", child)
                      : props.activePath !== null && samePath(props.activePath, child);
                    return (
                      <div className="finder-entry" data-path={child} key={entry.name}>
                        {props.renderEntry({
                          root: currentRoot,
                          dir,
                          entry,
                          selected,
                          onSelect: () => {
                            if (isDir) {
                              setHistory((now) => visitFinderLocation(now, enterFinderDirectory(now.current, columnIndex, child)));
                            }
                          },
                        })}
                      </div>
                    );
                  })
                )}
              </section>
            );
          })}
        </div>
      </div>
      <HScrollBar target={scroll.element} view={scroll.metrics} label={t.horizontalScroll} />
    </div>
  );
}
