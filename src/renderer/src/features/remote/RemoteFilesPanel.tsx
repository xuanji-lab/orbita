import type { RemoteSessionState } from "@shared/remote-sessions";
import { Fragment, useEffect, useRef, useState } from "react";
import type { RemoteWorkspace } from "@shared/remote-sessions";
import {
  mayChangeRemoteFiles,
  REMOTE_FILE_DOWNLOAD_MAX_BYTES,
  REMOTE_FILE_PREVIEW_MAX_BYTES,
  type RemoteFileDownloadResult,
  type RemoteFilePreviewResult,
  type RemoteTreeEntry,
  type RemoteTreePlace,
} from "@shared/remote-files";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { FileTypeIcon } from "../../shell/FileTypeIcon";
import { RowHoverAction } from "../../shell/RowHoverAction";
import { IconButton } from "../../shell/IconButton";
import { PanelButton, PanelGroupHead, PanelIconButton, PanelLine, PanelTitle, RightPanelFrame } from "../../shell/RightPanel";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { useT } from "../../locale.ts";
import { FilePreviewPane } from "../files/FilePreviewPane";
import { fileIcon, formatAge, formatSize } from "../files/tree-view.ts";
import { panelLayoutAttrs } from "../files/panel-layout.ts";
import { attachedRowView, folderName, type ShownWorkspace } from "./attached-dirs.ts";
import { AttachFolderButton, useFolderEdits, type FolderEdits } from "./RemoteFolders.tsx";
import {
  blockText,
  childPath,
  crumbsOf,
  displayName,
  DOWNLOAD_STRIP_DELAY_MS,
  downloadable,
  fileFailureText,
  folderFailureText,
  listCap,
  needsReread,
  nextBatch,
  previewPlan,
  rowUse,
  type BlockReason,
} from "./remote-tree-view.ts";
import { useRemoteTree, type RemoteTree } from "./useRemoteTree.ts";
import "./remote-files.css";

/** 与本地树行同一套几何（FilesPanel 的 ROW_ACT_*） */
const ROW_ACT_SIZE = 22;
const ROW_ACT_TOP = 5;
const ROW_ACT_RIGHT = 8;

interface OpenFile {
  root: string;
  rootLabel: string;
  path: string;
  name: string;
  /** 打开时列表里它的大小与时刻；列表里找不到（从记录里点开的）是 null */
  facts: { size: number; modifiedAt: number } | null;
  blocked: BlockReason | null;
}

interface RootView {
  dir: string;
  kind: "workspace" | "attached";
  label: string;
  detail: string;
  /** 快照里就知道它有问题（附加文件夹不在了 / 读不了）：不去列它，组头下面一句原因 */
  problem: string | null;
}

export interface RemoteOpenRequest {
  path: string;
  token: number;
}

/**
 * 互联电脑上的共享工作区的文件：主文件夹与每个附加文件夹各是一个根，一层层展开，文件在这里预览、下载。
 * 样子跟本地文件面板（FilesPanel）走：同样的组头、树行、标签、预览；只看不改，所以没有引用、
 * 在文件管理器中显示、新建、过滤框（过滤只能筛已经列出来的那几层，在一条慢线上会让人以为没有）。
 */
export function RemoteFilesPanel(props: {
  workspace: RemoteWorkspace;
  /** 打开着的这条会话此刻的状态（running 落下来 = 这一轮跑完，树重读一次） */
  sessionState: RemoteSessionState | null;
  /** 队友的会话（只读打开）：改东西的控件一个都不出 */
  teammate: boolean;
  /** 面板是从右栏那条队友的会话借来的（主对话区是本机会话）：顶行一颗「看本机的文件」还回去；不是借来的 = null */
  onShowLocal: (() => void) | null;
  openRequest: RemoteOpenRequest | null;
  onOpenHandled: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  const { workspace } = props;
  const shown: ShownWorkspace | null = workspace.attached === undefined ? null : { ...workspace, attached: workspace.attached };
  const mayChange = mayChangeRemoteFiles({ me: workspace.me, mirror: false, teammate: props.teammate });
  const roots = rootViews(workspace, t);
  const listed = roots.filter((root) => root.problem === null).map((root) => root.dir);
  const tree = useRemoteTree({ host: workspace.host, dir: workspace.dir }, listed, props.sessionState, shown !== null);
  const downloads = useDownloads(workspace.host);
  const folderEdits = useFolderEdits(workspace, props.onChanged);
  const edits = shown === null ? null : folderEdits;
  const [tabs, setTabs] = useState<OpenFile[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [treeOn, setTreeOn] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const unsupported = shown === null || tree.unsupported;
  const active = tabs.find((tab) => tab.path === activePath) ?? null;
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activePath]);

  const open = (file: OpenFile): void => {
    setTabs((current) => (current.some((tab) => tab.path === file.path) ? current.map((tab) => (tab.path === file.path ? file : tab)) : [...current, file]));
    setActivePath(file.path);
    setTreeOn(false);
  };
  const close = (path: string): void => {
    const rest = tabs.filter((tab) => tab.path !== path);
    setTabs(rest);
    if (activePath === path) setActivePath(rest.at(-1)?.path ?? null);
  };

  const lastRequest = useRef<number | null>(null);
  useEffect(() => {
    const request = props.openRequest;
    if (request === null || lastRequest.current === request.token) return;
    lastRequest.current = request.token;
    props.onOpenHandled();
    const root = [...roots].sort((a, b) => b.dir.length - a.dir.length).find((item) => request.path === item.dir || request.path.startsWith(item.dir === "/" ? "/" : `${item.dir}/`));
    if (root === undefined) return;
    const name = request.path.slice(request.path.lastIndexOf("/") + 1);
    open({ root: root.dir, rootLabel: root.label, path: request.path, name, facts: null, blocked: null });
  }, [props.openRequest]);

  const placeOf = (file: { root: string; path: string }): RemoteTreePlace => ({ host: workspace.host, dir: workspace.dir, root: file.root, path: file.path });

  const rowsOf = (root: RootView, dir: string, depth: number): React.ReactNode => {
    const state = tree.folder(root.dir, dir);
    if (state === undefined) {
      return <DimRow indent={depth}>{tree.loading(root.dir, dir) ? t.common.loading : ""}</DimRow>;
    }
    const batch = nextBatch(state);
    const cap = listCap(state);
    return (
      <>
        {state.failure !== null && <DimRow indent={depth} warn>{folderFailureText(state.failure, workspace.host, t)}</DimRow>}
        {state.entries.map((entry) => {
          const path = childPath(dir, entry.name);
          const use = rowUse(entry);
          const isOpen = use.kind === "folder" && tree.expanded(root.dir, path);
          return (
            <Fragment key={entry.name}>
              <RemoteTreeRow
                entry={entry}
                depth={depth}
                open={isOpen}
                selected={use.kind !== "folder" && activePath === path}
                onClick={() => {
                  if (use.kind === "folder") tree.toggle(root.dir, path);
                  else
                    open({
                      root: root.dir,
                      rootLabel: root.label,
                      path,
                      name: entry.name,
                      facts: entry.size === undefined ? null : { size: entry.size, modifiedAt: entry.modifiedAt },
                      blocked: use.kind === "blocked" ? use.reason : null,
                    });
                }}
                onDownload={downloadable(entry) ? () => downloads.start(placeOf({ root: root.dir, path }), displayName(entry.name)) : null}
              />
              {isOpen && rowsOf(root, path, depth + 1)}
            </Fragment>
          );
        })}
        {batch !== null && (
          <button type="button" className="file-hint-row remote-tree-more" style={{ paddingLeft: indentOf(depth) }} disabled={tree.loading(root.dir, dir)} onClick={() => tree.more(root.dir, dir)}>
            <Icon name={tree.loading(root.dir, dir) ? "loader-circle" : "chevron-down"} size={12} spin={tree.loading(root.dir, dir)} />
            {t.remoteFiles.more(batch.limit)}
          </button>
        )}
        {cap !== null && (
          <DimRow indent={depth}>{cap.kind === "capped" ? t.remoteFiles.capped(cap.shown, cap.total) : t.remoteFiles.scanCapped(cap.shown)}</DimRow>
        )}
      </>
    );
  };

  const group = (root: RootView): React.ReactNode => {
    const folded = collapsed.has(root.dir);
    return (
      <div key={root.dir}>
        <PanelGroupHead
          label={root.kind === "workspace" ? t.files.workspace : t.files.attached}
          detail={root.detail}
          detailTitle={root.dir}
          detailWarn={root.problem !== null}
          collapsed={folded}
          onToggle={() => setCollapsed((current) => toggled(current, root.dir))}
          trailing={
            root.kind === "attached" && mayChange && shown !== null && root.problem === null ? (
              <IconButton label={t.files.detachTip} size={22} onClick={() => edits?.detach(root.dir)}>
                <Icon name="unlink" size={13} />
              </IconButton>
            ) : undefined
          }
        />
        {!folded &&
          (root.problem !== null ? (
            <ProblemRow text={root.problem} edits={root.kind === "attached" && mayChange ? edits : null} dir={root.dir} />
          ) : unsupported ? null : (
            rowsOf(root, root.dir, 0)
          ))}
      </div>
    );
  };

  const fileOpen = active !== null;
  const layout = panelLayoutAttrs(fileOpen, treeOn);

  const header = (
    <>
      <PanelTitle
        icon={FEATURE_ICON.files}
        title={t.files.title}
        tip={t.files.treeToggleTip}
        onClick={() => setTreeOn((value) => !value)}
        ariaExpanded={fileOpen && treeOn}
        disabled={!fileOpen}
        trailing={fileOpen ? <Icon name="chevron-right" size={11} strokeWidth={2.2} className="files-title-chev" /> : undefined}
      />
      {tabs.length > 0 && (
        <div className="cap-tabs cap-grow" role="tablist" aria-label={t.files.tabsAria}>
          {tabs.map((tab) => {
            const name = displayName(tab.name);
            const selected = tab.path === activePath;
            return (
              <div
                key={tab.path}
                ref={selected ? activeTabRef : undefined}
                role="tab"
                tabIndex={0}
                aria-selected={selected}
                className="cap-tab no-drag"
                title={crumbsOf(tab.rootLabel, tab.root, tab.path).join("/")}
                onClick={() => setActivePath(tab.path)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  setActivePath(tab.path);
                }}
              >
                <FileTypeIcon name={tab.name} size={14} />
                <span className="files-tab-name">{name}</span>
                <span className="files-tab-tail">
                  <button
                    type="button"
                    className="files-tab-close"
                    title={t.files.closeTab}
                    aria-label={`${t.files.closeTab} ${name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      close(tab.path);
                    }}
                  >
                    <Icon name="x" size={10} strokeWidth={2.4} />
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </>
  );

  const headerExtra = (
    <>
      {props.onShowLocal !== null && (
        <button type="button" className="remote-files-local no-drag" onClick={props.onShowLocal}>
          {t.remoteFiles.showLocal}
        </button>
      )}
      {shown !== null && (
        <PanelIconButton title={t.remoteFiles.refresh} onClick={tree.refresh}>
          <Icon name="refresh-cw" size={16} strokeWidth={1.8} spin={tree.refreshing} />
        </PanelIconButton>
      )}
      {shown !== null && mayChange && edits !== null && <AttachFolderButton workspace={shown} edits={edits} />}
    </>
  );

  return (
    <RightPanelFrame contentKey="remote-files" header={header} headerExtra={headerExtra} footer={downloads.strip}>
      <div className="files-panel-body">
        <div className="files-panel-layout" data-file={layout["data-file"]} data-tree={layout["data-tree"]}>
          <div className="files-panel-tree">
            <div className="panel-list remote-tree" style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto" }}>
              {unsupported && (
                <div className="remote-tree-line">
                  <PanelLine>{t.remoteFiles.unsupported(workspace.host)}</PanelLine>
                </div>
              )}
              {roots.map(group)}
              {edits?.pending?.kind === "attach" && <DimRow>{t.remoteFolders.attaching(folderName(edits.pending.dir))}</DimRow>}
              {edits?.error !== null && edits?.error !== undefined && (
                <div className="remote-tree-line">
                  <PanelLine danger>{edits.error}</PanelLine>
                </div>
              )}
              <div className="remote-tree-foot">
                <PanelLine>{props.teammate ? t.remoteFiles.teammate : t.remoteFolders.team}</PanelLine>
              </div>
            </div>
          </div>
          <div className="files-panel-backdrop" aria-hidden="true" onClick={() => setTreeOn(false)} />
          {active !== null && (
            <div className="files-panel-panes">
              <div className="files-panel-pane">
                <RemotePreview
                  key={active.path}
                  file={active}
                  place={placeOf(active)}
                  host={workspace.host}
                  tree={tree}
                  onDownload={() => downloads.start(placeOf(active), displayName(active.name))}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </RightPanelFrame>
  );
}

function rootViews(workspace: RemoteWorkspace, t: ReturnType<typeof useT>): RootView[] {
  const main: RootView = {
    dir: workspace.dir,
    kind: "workspace",
    label: workspace.name,
    detail: workspace.name,
    problem: workspace.missing === true ? t.remoteFolders.mainMissing : null,
  };
  const attached = (workspace.attached ?? []).map((entry): RootView => {
    const view = attachedRowView(entry, workspace.me, t);
    return { dir: entry.dir, kind: "attached", label: view.name, detail: `${view.name} · ${view.who}`, problem: view.problem };
  });
  return [main, ...attached];
}

function toggled(set: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function indentOf(depth: number): string {
  return `calc(var(--space-2) + ${depth} * 16px + 18px)`;
}

/** 与本地面板的 DimRow 同样子：一行浅灰字，挂在哪一层就跟那一层的名字对齐 */
function DimRow(props: { children: React.ReactNode; indent?: number; warn?: boolean }) {
  return (
    <p className="remote-tree-dim" data-warn={props.warn === true ? "true" : undefined} style={{ paddingLeft: indentOf(props.indent ?? 0) }}>
      <span>{props.children}</span>
    </p>
  );
}

function ProblemRow(props: { text: string; dir: string; edits: FolderEdits | null }) {
  const t = useT();
  const removing = props.edits?.pending?.kind === "detach" && props.edits.pending.dir === props.dir;
  return (
    <div className="remote-tree-problem">
      <DimRow warn>{props.text}</DimRow>
      {props.edits !== null && (
        <button type="button" className="file-detach-btn" title={t.files.detachTip} disabled={props.edits.pending !== null} onClick={() => props.edits?.detach(props.dir)}>
          <Icon name="unlink" size={10} />
          {removing ? t.remoteFolders.removing : t.files.detach}
        </button>
      )}
    </div>
  );
}

/** 本地树行（FilesPanel 的 TreeRow）的样子：chevron + 类型图标 + 名字 + 行尾大小；悬停出下载 */
function RemoteTreeRow(props: { entry: RemoteTreeEntry; depth: number; open: boolean; selected: boolean; onClick: () => void; onDownload: (() => void) | null }) {
  const t = useT();
  const { entry } = props;
  const isDir = entry.kind === "directory" && entry.nameOk;
  const plain = entry.kind === "file" || entry.kind === "directory";
  const name = displayName(entry.name);
  const dotted = entry.name.startsWith(".");
  const use = rowUse(entry);
  const title =
    use.kind === "blocked"
      ? `${name} · ${blockText(use.reason, t)}`
      : entry.size !== undefined
        ? `${name} · ${formatSize(entry.size)} · ${t.time.dateTime(entry.modifiedAt)}`
        : name;
  return (
    <div className="file-hover-host" style={{ position: "relative" }}>
      <button
        type="button"
        className="file-row"
        aria-expanded={isDir ? props.open : undefined}
        aria-selected={isDir ? undefined : props.selected}
        title={title}
        onClick={props.onClick}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          width: "100%",
          height: "var(--list-item-compact)",
          paddingLeft: `calc(var(--space-2) + ${props.depth} * 16px)`,
          border: 0,
          font: "inherit",
          fontSize: "var(--font-size-base)",
          textAlign: "left",
          cursor: "pointer",
          color: "var(--color-text-primary)",
        }}
      >
        {isDir ? (
          <Icon name={props.open ? "chevron-down" : "chevron-right"} size={12} style={{ color: "var(--color-text-tertiary)", flex: "0 0 auto" }} />
        ) : (
          <span style={{ width: 12, flex: "0 0 auto" }} />
        )}
        {plain && use.kind !== "blocked" ? (
          <FileTypeIcon name={entry.name} kind={entry.kind} open={props.open} size={16} />
        ) : (
          <span className="file-icon-badge-wrap">
            <Icon name={fileIcon(entry.name, entry.kind === "directory" ? "directory" : "file", false)} size={14} style={{ color: "var(--color-text-tertiary)" }} />
            {entry.kind === "symlink" && <Icon name="arrow-up-right" size={8} strokeWidth={2.6} className="file-symlink-badge" style={{ color: "var(--color-text-tertiary)" }} />}
          </span>
        )}
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            color: dotted || use.kind === "blocked" ? "var(--color-text-tertiary)" : "var(--color-text-primary)",
          }}
        >
          {name}
        </span>
        {entry.size !== undefined && !isDir && (
          <span className="row-trailing file-row-meta">
            <span>{formatSize(entry.size)}</span>
          </span>
        )}
      </button>
      {props.onDownload !== null && (
        <RowHoverAction
          icon="download"
          title={t.remoteFiles.downloadTip(name)}
          onClick={props.onDownload}
          right={ROW_ACT_RIGHT}
          top={ROW_ACT_TOP}
          size={ROW_ACT_SIZE}
          iconSize={13}
          className="file-hover-act file-row-act"
        />
      )}
    </div>
  );
}

type PreviewState = { kind: "loading" } | { kind: "ready"; result: Extract<RemoteFilePreviewResult, { ok: true }> } | { kind: "note"; text: string; download: boolean };

/** 一个标签的体：先按名字与大小判能不能看，能看就取进本机的只读副本，交给本地那套预览 */
function RemotePreview(props: { file: OpenFile; place: RemoteTreePlace; host: string; tree: RemoteTree; onDownload: () => void }) {
  const t = useT();
  const { file } = props;
  const [state, setState] = useState<PreviewState>({ kind: "loading" });
  const [facts, setFacts] = useState(file.facts);
  const parent = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
  const listedEntry = props.tree.folder(file.root, parent)?.entries.find((entry) => childPath(parent, entry.name) === file.path);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (facts !== null && listedEntry?.size !== undefined && needsReread(facts, listedEntry)) {
      setFacts({ size: listedEntry.size, modifiedAt: listedEntry.modifiedAt });
      setReload((value) => value + 1);
    }
  }, [props.tree.version]);

  useEffect(() => {
    if (file.blocked !== null) {
      setState({ kind: "note", text: blockText(file.blocked, t), download: false });
      return undefined;
    }
    if (facts !== null) {
      const plan = previewPlan(file.name, facts.size);
      if (plan === "too-large") {
        setState({ kind: "note", text: t.remoteFiles.tooLarge(formatSize(facts.size), formatSize(REMOTE_FILE_PREVIEW_MAX_BYTES)), download: facts.size <= REMOTE_FILE_DOWNLOAD_MAX_BYTES });
        return undefined;
      }
      if (plan === "no-preview") {
        setState({ kind: "note", text: t.remoteFiles.noPreview, download: facts.size <= REMOTE_FILE_DOWNLOAD_MAX_BYTES });
        return undefined;
      }
    }
    let alive = true;
    void api.remoteFiles
      .preview({ file: { kind: "tree", ...props.place }, known: facts })
      .then((result) => {
        if (!alive) return;
        if (result.ok) {
          setState({ kind: "ready", result });
          return;
        }
        if (result.failure === "too-large") {
          setState({ kind: "note", text: t.remoteFiles.noPreview, download: true });
          return;
        }
        setState({ kind: "note", text: fileFailureText(result.failure, props.host, t), download: result.failure === "changed" || result.failure === "offline" });
      })
      .catch(() => {
        if (alive) setState({ kind: "note", text: fileFailureText("offline", props.host, t), download: false });
      });
    return () => {
      alive = false;
    };
  }, [reload]);

  if (state.kind === "loading") {
    return (
      <div className="file-preview-loading">
        <Icon name="loader-circle" size={14} spin />
        {t.common.loading}
      </div>
    );
  }
  if (state.kind === "note") {
    return (
      <div className="files-panel-preview">
        <header className="file-preview-header">
          <FileTypeIcon name={file.name} size={16} />
          <div className="file-preview-crumb" title={crumbsOf(file.rootLabel, file.root, file.path).join("/")}>
            {crumbsOf(file.rootLabel, file.root, file.path).map((segment, index, all) => (
              <Fragment key={`${String(index)}:${segment}`}>
                {index > 0 && <Icon name="chevron-right" size={9} strokeWidth={2.4} className="file-preview-crumb-sep" />}
                <span className={index === all.length - 1 ? "file-preview-crumb-seg cur" : "file-preview-crumb-seg"}>{segment}</span>
              </Fragment>
            ))}
          </div>
          {facts !== null && (
            <span className="file-preview-meta" title={t.time.dateTime(facts.modifiedAt)}>
              {formatSize(facts.size)} · {formatAge(facts.modifiedAt, Date.now(), t)}
            </span>
          )}
        </header>
        <div className="remote-preview-note">
          <span className="remote-preview-note-text">{state.text}</span>
          {state.download && (
            <PanelButton onClick={props.onDownload}>
              <Icon name="download" size={14} />
              {t.remoteFiles.download}
            </PanelButton>
          )}
        </div>
      </div>
    );
  }
  return (
    <FilePreviewPane
      key={`${state.result.local}:${String(state.result.modifiedAt)}:${String(reload)}`}
      sessionId={null}
      workspaceId={null}
      root={state.result.root}
      path={state.result.local}
      rootLabel=""
      remote={{ crumbs: crumbsOf(file.rootLabel, file.root, file.path), onDownload: props.onDownload }}
    />
  );
}

interface Download {
  id: string;
  name: string;
  startedAt: number;
  received: number;
  total: number;
  result: RemoteFileDownloadResult | null;
}

/** 取到这台电脑：一次一份记在面板底下一条（最近那一份）；进度条在下载开始 DOWNLOAD_STRIP_DELAY_MS 之后才出现 */
function useDownloads(host: string): { start: (place: RemoteTreePlace, name: string) => void; strip: React.ReactNode } {
  const t = useT();
  const [current, setCurrent] = useState<Download | null>(null);
  const [, setTick] = useState(0);

  useEffect(
    () =>
      api.remoteFiles.onProgress((progress) =>
        setCurrent((item) => (item !== null && item.id === progress.downloadId ? { ...item, received: progress.received, total: progress.total } : item)),
      ),
    [],
  );

  const start = (place: RemoteTreePlace, name: string): void => {
    const id = crypto.randomUUID();
    setCurrent({ id, name, startedAt: Date.now(), received: 0, total: 0, result: null });
    window.setTimeout(() => setTick((value) => value + 1), DOWNLOAD_STRIP_DELAY_MS);
    void api.remoteFiles
      .download({ place, downloadId: id })
      .then((result) => setCurrent((item) => (item === null || item.id !== id ? item : result.state === "cancelled" && result.dismissed ? null : { ...item, result })))
      .catch(() => setCurrent((item) => (item === null || item.id !== id ? item : { ...item, result: { downloadId: id, state: "failed", failure: "offline", detail: "" } })));
  };

  let strip: React.ReactNode = null;
  if (current !== null && (current.result !== null || Date.now() - current.startedAt >= DOWNLOAD_STRIP_DELAY_MS)) {
    const result = current.result;
    const percent = current.total > 0 ? Math.floor((current.received / current.total) * 100) : 0;
    const text =
      result === null
        ? current.total > 0
          ? t.remoteFiles.downloading(current.name, percent)
          : t.remoteFiles.downloadingStart(current.name)
        : result.state === "done"
          ? t.remoteFiles.downloaded(current.name)
          : result.state === "cancelled"
            ? t.remoteFiles.downloadCancelled(current.name)
            : t.remoteFiles.downloadFailed(
                current.name,
                result.failure === "too-large" ? t.remoteFiles.downloadTooLarge(formatSize(REMOTE_FILE_DOWNLOAD_MAX_BYTES)) : t.remoteFiles.file[result.failure](host),
              );
    const dismiss = (): void => setCurrent(null);
    strip = (
      <div className="remote-download" data-state={result === null ? "running" : result.state} role="status">
        <div className="remote-download-text">
          <PanelLine danger={result?.state === "failed"}>{text}</PanelLine>
          {result === null && (
            <div className="remote-download-bar" aria-hidden="true">
              <span style={{ width: `${String(percent)}%` }} />
            </div>
          )}
        </div>
        <div className="file-preview-notice-actions row-trailing">
          {result === null ? (
            <button type="button" className="file-preview-notice-action" onClick={() => void api.remoteFiles.cancel(current.id)}>
              {t.remoteFiles.cancel}
            </button>
          ) : (
            <>
              {result.state === "done" && (
                <button type="button" className="file-preview-notice-action" onClick={() => void api.remoteFiles.reveal(current.id)}>
                  {t.remoteFiles.reveal}
                </button>
              )}
              <button type="button" className="file-preview-notice-action" onClick={dismiss}>
                {t.remoteFiles.dismiss}
              </button>
            </>
          )}
        </div>
      </div>
    );
  }
  return { start, strip };
}
