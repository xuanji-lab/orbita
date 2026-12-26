import { useCallback, useRef, useState } from "react";
import type { RemoteWorkspace } from "@shared/remote-sessions";
import type { CloudComputer } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelGroupHead, PanelIconButton, PanelLine, PanelTitle, RightPanelFrame } from "../../shell/RightPanel";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { useT } from "../../locale.ts";
import { attachBlockText, attachChoiceOf, attachedRowView, attachFailureText, folderName, type ShownWorkspace } from "./attached-dirs.ts";
import { cloudFolderItems, parentDir, type CloudFolderView } from "./cloud-folder-menu.ts";
import { fetchCloudFolder } from "./cloud-folder-fetch.ts";
import "./folders.css";

type Pending = { kind: "attach"; dir: string } | { kind: "detach"; dir: string } | null;

/** 放在文件面板的位置、页头「+」附加、行上移除：与本地工作区的附加文件夹同一个地方、同一种做法 */
export function RemoteFolders(props: { workspace: ShownWorkspace; onChanged: () => void }) {
  const t = useT();
  const { workspace } = props;
  const [computer, setComputer] = useState<CloudComputer | null | "loading">("loading");
  const [folder, setFolder] = useState<CloudFolderView | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [error, setError] = useState<string | null>(null);

  const openFolder = (target: CloudComputer, path: string | null): void => {
    setFolder({ computer: target, path, listing: null });
    void fetchCloudFolder(target, path).then((result) =>
      setFolder((current) => (current !== null && current.computer.id === target.id && current.path === path ? { computer: target, ...result } : current)),
    );
  };

  const attach = (dir: string): void => {
    setFolder(null);
    setError(null);
    setPending({ kind: "attach", dir });
    void api.remoteSetup
      .attachDir({ host: workspace.host, workspaceId: workspace.id, dir })
      .then((result) => (result.ok ? props.onChanged() : setError(attachFailureText(result.failure, workspace.host, t))))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setPending(null));
  };

  const detach = (dir: string): void => {
    setError(null);
    setPending({ kind: "detach", dir });
    void api.remoteSetup
      .detachDir({ host: workspace.host, workspaceId: workspace.id, dir })
      .then((result) => (result.ok ? props.onChanged() : setError(attachFailureText(result.failure, workspace.host, t))))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setPending(null));
  };

  // Menu 把 onOpenChange 放进 effect 依赖：回调换了会把菜单拨回第一步，所以给稳定的那个
  const openChangeRef = useRef<(open: boolean) => void>(() => undefined);
  openChangeRef.current = (open: boolean): void => {
    if (!open) {
      setFolder(null);
      return;
    }
    setComputer("loading");
    void api.remoteSetup
      .get()
      .then((settings) => {
        const found = settings.computers.find((candidate) => candidate.name === workspace.host) ?? null;
        setComputer(found);
        if (found !== null && found.me !== null) openFolder(found, parentDir(workspace.dir));
      })
      .catch(() => setComputer(null));
  };
  const onOpenChange = useCallback((open: boolean) => openChangeRef.current(open), []);

  let items: MenuItem[];
  if (folder !== null) {
    const target = folder.computer;
    items = cloudFolderItems(folder, t, {
      open: (next) => openFolder(target, next),
      choose: attach,
      chooseBlock: (here) => attachBlockText(attachChoiceOf(here, workspace), t),
      registered: "noted",
    });
  } else if (computer === "loading") {
    items = [{ id: "loading", label: t.cloud.checking, icon: "loader-circle", fact: true }];
  } else if (computer === null || computer.me === null) {
    items = [{ id: "no-name", label: t.remoteFolders.noName(workspace.host), icon: "triangle-alert", fact: true }];
  } else {
    items = [{ id: "loading", label: t.cloud.loadingDirs, icon: "loader-circle", fact: true }];
  }

  const busy = pending !== null;
  return (
    <RightPanelFrame
      contentKey="remote-folders"
      header={<PanelTitle icon={FEATURE_ICON.files} title={t.files.title} />}
      headerExtra={
        workspace.me !== null && (
          <Menu
            items={items}
            align="end"
            searchable={folder !== null}
            searchPlaceholder={t.cloud.filter}
            onOpenChange={onOpenChange}
            panelMinWidth={260}
            trigger={({ toggle }) => (
              <PanelIconButton title={t.files.attach} onClick={toggle} disabled={busy}>
                <Icon name="plus" size={16} strokeWidth={2} />
              </PanelIconButton>
            )}
          />
        )
      }
    >
      <div className="remote-folders">
        <PanelGroupHead label={t.files.workspace} detail={workspace.name} />
        <FolderRow name={folderName(workspace.dir)} path={workspace.dir} problem={workspace.missing === true ? t.remoteFolders.mainMissing : null} />
        <PanelGroupHead label={t.files.attached} detail={workspace.attached.length > 0 ? String(workspace.attached.length) : undefined} />
        {workspace.attached.map((entry) => {
          const view = attachedRowView(entry, workspace.me, t);
          const removing = pending?.kind === "detach" && pending.dir === entry.dir;
          return (
            <FolderRow
              key={entry.dir}
              name={view.name}
              path={view.path}
              who={view.who}
              problem={view.problem}
              action={
                <button type="button" className="file-detach-btn" title={t.files.detachTip} disabled={busy} onClick={() => detach(entry.dir)}>
                  <Icon name="unlink" size={10} />
                  {removing ? t.remoteFolders.removing : t.files.detach}
                </button>
              }
            />
          );
        })}
        {pending?.kind === "attach" && <FolderRow name={folderName(pending.dir)} path={pending.dir} who={t.remoteFolders.attaching(folderName(pending.dir))} problem={null} />}
        {workspace.attached.length === 0 && pending?.kind !== "attach" && (
          <div className="remote-folders-line">
            <PanelLine>{t.remoteFolders.empty}</PanelLine>
          </div>
        )}
        {error !== null && (
          <div className="remote-folders-line">
            <PanelLine danger>{error}</PanelLine>
          </div>
        )}
        <div className="remote-folders-foot">
          <PanelLine>{t.remoteFolders.team}</PanelLine>
          <PanelLine>{t.remoteChat.localPanelHint(workspace.host)}</PanelLine>
        </div>
      </div>
    </RightPanelFrame>
  );
}

function FolderRow(props: { name: string; path: string; who?: string; problem: string | null; action?: React.ReactNode }) {
  return (
    <div className="remote-folder-row" data-problem={props.problem === null ? undefined : "true"}>
      <Icon name={props.problem === null ? "folder" : "triangle-alert"} size={14} strokeWidth={1.8} className="remote-folder-glyph" />
      <div className="remote-folder-text">
        <span className="remote-folder-head">
          <span className="remote-folder-name" title={props.name}>{props.name}</span>
          {props.who !== undefined && <span className="remote-folder-who" title={props.who}>{props.who}</span>}
        </span>
        <span className="remote-folder-path" title={props.path}>
          <span className="remote-folder-path-inner">{props.path}</span>
        </span>
        {props.problem !== null && <span className="remote-folder-problem">{props.problem}</span>}
      </div>
      {props.action}
    </div>
  );
}
