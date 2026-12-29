/**
 * 共享着时状态键常显，不藏在悬停里：共享是隐私上的事实，得一眼看得见。
 * 没共享时菜单一句说清传什么，再列共享工作区：选中即共享（workspace-share-items.ts）。
 */
import { useState } from "react";
import { Icon, type IconName } from "./Icon";
import { IconButton } from "./IconButton";
import { Menu, type MenuItem } from "./Menu";
import { shareLocalLines, shareStateLine } from "./share-text.ts";
import { workspaceShareItems } from "./workspace-share-items.ts";
import { api } from "../api";
import { recheckRemoteConfig } from "../features/remote/config-recheck.ts";
import { useT } from "../locale.ts";
import type { RemoteSnapshot } from "@shared/remote-sessions";
import type { CloudComputer, CloudLinkView } from "@shared/remote-setup";

function stateIcon(link: CloudLinkView): { icon: IconName; color: string } {
  if (link.state === "failing") return { icon: "server-off", color: "var(--color-warning)" };
  if (link.rejectedSessions > 0 && link.state !== "pending-unlink") return { icon: "server", color: "var(--color-warning)" };
  if (link.state === "target-missing" || link.state === "pending-unlink") return { icon: "server-off", color: "var(--color-text-tertiary)" };
  if (link.state === "syncing") return { icon: "server", color: "var(--color-text-secondary)" };
  return { icon: "server", color: "var(--color-text-tertiary)" };
}

export function WorkspaceShare(props: {
  localWorkspaceId: string;
  /** null = 没开互联电脑功能，整个键不出现 */
  remote: RemoteSnapshot | null;
  link: CloudLinkView | undefined;
  /** 侧栏每分钟刷新的「现在」 */
  now: number;
  onOpenCloudSettings: () => void;
}) {
  const t = useT();
  const [computers, setComputers] = useState<CloudComputer[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 立即同步交出去了、还没回话：那一项说正在同步，再按不再发 */
  const [syncing, setSyncing] = useState(false);
  const [stopStep, setStopStep] = useState(false);
  if (props.remote === null) return null;
  const link = props.link;
  const local = props.localWorkspaceId;
  const rejected = link !== undefined && link.rejectedSessions > 0 && link.state !== "pending-unlink";

  const fail = (cause: unknown): void => {
    console.error("[share] 共享这一步没做成", cause);
    setNote(t.share.callFailed);
  };

  const syncNow = (): void => {
    if (syncing) return;
    setSyncing(true);
    void api.remoteSetup
      .syncNow({ localWorkspaceId: local })
      .catch(fail)
      .finally(() => setSyncing(false));
  };

  const share = (computer: Pick<CloudComputer, "id" | "name">, cloudWorkspaceId: string): void => {
    if (busy) return;
    setBusy(true);
    setNote(t.share.sharing);
    void api.remoteSetup
      .linkWorkspace({ localWorkspaceId: local, computerId: computer.id, cloudWorkspaceId })
      .then((result) => setNote(result.ok ? null : t.share.failed[result.failure](computer.name)))
      .catch(fail)
      .finally(() => setBusy(false));
  };

  const stop = (): void => {
    if (busy) return;
    setBusy(true);
    void api.remoteSetup
      .unlinkWorkspace({ localWorkspaceId: local })
      // 连不上时（deleted: false）状态变成 pending-unlink，菜单首行自己说「等连上再删」，不另加一句
      .then(() => {
        setStopStep(false);
        setNote(null);
      })
      .catch(fail)
      .finally(() => setBusy(false));
  };

  const noteItem: MenuItem[] = note === null ? [] : [{ id: "note", label: note, fact: true }];

  const linkedItems = (current: CloudLinkView): MenuItem[] => {
    const items: MenuItem[] = [
      { id: "to", label: t.share.sharedTo(current.computerName, current.cloudWorkspaceName), header: true },
      { id: "state", label: shareStateLine(current, props.now, t), fact: true },
    ];
    if (rejected) {
      items.push({ id: "rejected", label: t.share.rejected(current.rejectedSessions, current.computerName), fact: true });
    }
    for (const [index, line] of shareLocalLines(current, t).entries()) items.push({ id: `local-${String(index)}`, label: line, fact: true });
    if (current.state === "failing" && current.failure?.reason === "no-name") {
      items.push({ id: "name", label: t.share.chooseName, icon: "user", onSelect: props.onOpenCloudSettings });
    }
    if (current.state === "pending-unlink") return items;
    if (stopStep) {
      return [
        ...items,
        { id: "rule", label: "", rule: true },
        { id: "ask", label: t.share.stopAsk(current.computerName), fact: true },
        { id: "comments", label: t.share.commentsBack(current.computerName), fact: true },
        { id: "cancel", label: t.share.cancel, icon: "x", keepOpen: true, onSelect: () => setStopStep(false) },
        { id: "confirm", label: busy ? t.share.stopping : t.share.stopConfirm, icon: busy ? "loader-circle" : "trash-2", danger: true, keepOpen: true, disabled: busy, onSelect: stop },
        ...noteItem,
      ];
    }
    if (current.state !== "target-missing") {
      items.push({
        id: "sync",
        label: syncing ? t.share.syncingNow : t.share.syncNow,
        icon: syncing ? "loader-circle" : "refresh-cw",
        keepOpen: true,
        disabled: syncing,
        onSelect: syncNow,
      });
    }
    items.push({ id: "stop", label: t.share.stop, icon: "unlink", danger: true, keepOpen: true, onSelect: () => setStopStep(true) });
    return [...items, ...noteItem];
  };

  const look = link === undefined ? null : stateIcon(link);
  const tip =
    link === undefined
      ? t.share.action
      : t.share.statusTip(
          link.computerName,
          link.cloudWorkspaceName,
          rejected ? `${shareStateLine(link, props.now, t)} · ${t.share.rejected(link.rejectedSessions, link.computerName)}` : shareStateLine(link, props.now, t),
        );
  return (
    <Menu
      items={
        link === undefined
          ? workspaceShareItems({ targets: props.remote.workspaces, computers, busy, note, configUnreadable: props.remote.configUnreadable === true }, t, { share, openSettings: props.onOpenCloudSettings })
          : linkedItems(link)
      }
      align="end"
      placement="right"
      panelMinWidth={260}
      panelMaxWidth={320}
      onOpenChange={(open) => {
        if (open) recheckRemoteConfig();
        if (open && link === undefined) {
          // 快照里只有显示名，共享要互联电脑的 id：打开时现取一份设置
          void api.remoteSetup.get().then((settings) => setComputers(settings.computers)).catch(fail);
        }
        if (!open) {
          setNote(null);
          setStopStep(false);
        }
      }}
      trigger={({ open, toggle }) => (
        <IconButton
          label={tip}
          title={tip}
          size={20}
          ariaExpanded={open}
          className={link === undefined ? undefined : "ws-share-state"}
          onClick={toggle}
          style={{ borderRadius: "var(--radius-xs)", color: look?.color ?? "var(--color-text-tertiary)" }}
        >
          <Icon name={look?.icon ?? "server"} size={13} strokeWidth={1.8} />
        </IconButton>
      )}
    />
  );
}
