import { FileTypeIcon } from "../../shell/FileTypeIcon";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { useT } from "../../locale.ts";
import type { WorkspaceFile } from "@shared/files";
import { formatAge, formatSize } from "./tree-view";
import type { WorkspaceFilesState } from "./useWorkspaceFiles.ts";
import {
  filterWorkspaceFiles,
  limitText,
  placeText,
  remainingCount,
  sourceTip,
  sourceTitle,
} from "./workspace-files-view.ts";

/** 出处按钮叠在整行按钮上面，而不是放进去：按钮里不能再套按钮 */
export function WorkspaceFileList(props: {
  state: WorkspaceFilesState;
  query: string;
  activePath: string | null;
  onOpen: (file: WorkspaceFile) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useT();
  const { data, loading, error } = props.state;
  if (error !== null && data === null) {
    return <PanelEmpty tone="danger">{`${t.files.scope.failed} ${error}`}</PanelEmpty>;
  }
  if (data === null) {
    return <PanelEmpty busy={loading}>{t.files.scope.searching}</PanelEmpty>;
  }
  const shown = filterWorkspaceFiles(data.files, props.query);
  const limit = limitText(data, t);
  const remaining = remainingCount(data);
  const now = Date.now();
  return (
    <>
      {limit !== null && (
        <PanelEmpty icon="info" className="files-recent-limit">
          {limit}
        </PanelEmpty>
      )}
      {data.files.length === 0 ? (
        <PanelEmpty icon="folder">{t.files.scope.empty}</PanelEmpty>
      ) : shown.length === 0 ? (
        <PanelEmpty icon="search">{t.files.scope.noMatch}</PanelEmpty>
      ) : (
        <ul className="files-recent-list" aria-label={t.files.scope.wholeWorkspace}>
          {shown.map((file) => (
            <li key={file.path} className="files-recent-row">
              <button
                type="button"
                className="files-recent-open"
                aria-selected={props.activePath === file.path}
                aria-label={file.name}
                title={`${file.path} · ${t.time.dateTime(file.modifiedAt)}`}
                onClick={() => props.onOpen(file)}
              />
              <span className="files-recent-icon">
                <FileTypeIcon name={file.name} kind="file" open={false} size={16} />
              </span>
              <span className="files-recent-line">
                <span className="files-recent-name">{file.name}</span>
                <span className="files-recent-note files-recent-age">{formatAge(file.modifiedAt, now, t)}</span>
              </span>
              <span className="files-recent-line">
                <span className="files-recent-note files-recent-place">
                  {placeText(file.place, t)} · {formatSize(file.size)}
                </span>
                {file.source !== null && (
                  <button
                    type="button"
                    className="quiet-control files-recent-source"
                    title={sourceTip(file.source, t)}
                    onClick={() => {
                      if (file.source !== null) props.onOpenSession(file.source.sessionId);
                    }}
                  >
                    {sourceTitle(file.source, t)}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {remaining > 0 && (
        <div className="files-recent-more">
          <button type="button" className="notice-exit" onClick={props.state.showMore} disabled={loading}>
            {t.files.scope.more}
          </button>
          <span className="files-recent-note">{t.files.scope.moreLeft(remaining)}</span>
        </div>
      )}
    </>
  );
}
