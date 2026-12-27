import { useCallback, useRef, useState } from "react";
import type { CloudComputer } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelIconButton } from "../../shell/RightPanel";
import { useT } from "../../locale.ts";
import { attachBlockText, attachChoiceOf, attachFailureText, type ShownWorkspace } from "./attached-dirs.ts";
import { cloudFolderItems, nextHome, parentDir, type CloudFolderView } from "./cloud-folder-menu.ts";
import { fetchCloudFolder } from "./cloud-folder-fetch.ts";

export type FolderPending = { kind: "attach"; dir: string } | { kind: "detach"; dir: string } | null;

export interface FolderEdits {
  pending: FolderPending;
  error: string | null;
  attach: (dir: string) => void;
  detach: (dir: string) => void;
}

/** 附加 / 移除共享工作区的文件夹：与本地工作区的附加文件夹同一种做法，结果回到快照里 */
export function useFolderEdits(workspace: { host: string; id: string }, onChanged: () => void): FolderEdits {
  const t = useT();
  const [pending, setPending] = useState<FolderPending>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (kind: "attach" | "detach", dir: string): void => {
    setError(null);
    setPending({ kind, dir });
    const call = kind === "attach" ? api.remoteSetup.attachDir : api.remoteSetup.detachDir;
    void call({ host: workspace.host, workspaceId: workspace.id, dir })
      .then((result) => (result.ok ? onChanged() : setError(attachFailureText(result.failure, workspace.host, t))))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setPending(null));
  };
  return { pending, error, attach: (dir) => run("attach", dir), detach: (dir) => run("detach", dir) };
}

/** 页头的「+」：在互联电脑上一层层选一个文件夹附加进来 */
export function AttachFolderButton(props: { workspace: ShownWorkspace; edits: FolderEdits }) {
  const t = useT();
  const { workspace, edits } = props;
  const [computer, setComputer] = useState<CloudComputer | null | "loading">("loading");
  const [folder, setFolder] = useState<CloudFolderView | null>(null);
  const folderRef = useRef<CloudFolderView | null>(null);
  folderRef.current = folder;

  /** first：打开菜单时的起点（工作区旁边）。它在家目录外面就直接从家目录开始，不先给一句拒绝 */
  const openFolder = (target: CloudComputer, path: string | null, first = false): void => {
    setFolder((current) => ({ computer: target, path, listing: null, home: current?.computer.id === target.id ? (current.home ?? null) : null }));
    void fetchCloudFolder(target, path).then((result) => {
      const still = folderRef.current;
      if (first && path !== null && !result.listing.ok && result.listing.failure === "outside-home" && still?.computer.id === target.id && still.path === path) {
        openFolder(target, null);
        return;
      }
      setFolder((current) =>
        current !== null && current.computer.id === target.id && current.path === path
          ? { computer: target, ...result, home: nextHome(current.home ?? null, path, result.listing) }
          : current,
      );
    });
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
        if (found !== null && found.me !== null) openFolder(found, parentDir(workspace.dir), true);
      })
      .catch(() => setComputer(null));
  };
  const onOpenChange = useCallback((open: boolean) => openChangeRef.current(open), []);

  const choose = (dir: string): void => {
    setFolder(null);
    edits.attach(dir);
  };

  let items: MenuItem[];
  if (folder !== null) {
    const target = folder.computer;
    items = cloudFolderItems(folder, t, {
      open: (next) => openFolder(target, next),
      choose,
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

  return (
    <Menu
      items={items}
      align="end"
      searchable={folder !== null}
      searchPlaceholder={t.cloud.filter}
      onOpenChange={onOpenChange}
      panelMinWidth={260}
      trigger={({ toggle }) => (
        <PanelIconButton title={t.files.attach} onClick={toggle} disabled={edits.pending !== null}>
          <Icon name="plus" size={16} strokeWidth={2} />
        </PanelIconButton>
      )}
    />
  );
}
