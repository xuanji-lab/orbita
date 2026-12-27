/**
 * 共享着时状态键常显，不藏在悬停里：共享是隐私上的事实，得一眼看得见。
 * 没共享时菜单先讲清传多少条、谁看得到，再列共享工作区：选中即共享。
 */
import { useState } from "react";
import { isMirroredSession } from "../../../shared/cloud-mirror.ts";
import { Icon, type IconName } from "./Icon";
import { IconButton } from "./IconButton";
import { Menu, type MenuItem } from "./Menu";
import { sharePreview, shareStateLine } from "./share-text.ts";
import { api } from "../api";
import { useT } from "../locale.ts";
import type { RemoteSnapshot } from "@shared/remote-sessions";
import type { CloudComputer, CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";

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
  sessions: readonly SessionMeta[];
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
  const [commentCount, setCommentCount] = useState(0);
  if (props.remote === null) return null;
  const link = props.link;
  const local = props.localWorkspaceId;
  const rejected = link !== undefined && link.rejectedSessions > 0 && link.state !== "pending-unlink";

  const fail = (cause: unknown): void => setNote(cause instanceof Error ? cause.message : String(cause));

  const syncNow = (): void => {
    if (syncing) return;
    setSyncing(true);
    void api.remoteSetup
      .syncNow({ localWorkspaceId: local })
      .catch(fail)
      .finally(() => setSyncing(false));
  };

  const share = (computer: CloudComputer, cloudWorkspaceId: string): void => {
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

  const pickItems = (): MenuItem[] => {
    const targets = props.remote?.workspaces ?? [];
    if (targets.length === 0) return [{ id: "none", label: t.share.noTargets, fact: true }];
    const items: MenuItem[] = [{ id: "pick", label: t.share.pick, header: true }];
    const hosts = [...new Set(targets.map((w) => w.host))];
    for (const host of hosts) {
      const computer = computers.find((c) => c.name === host);
      items.push({ id: `h:${host}`, label: host, header: true });
      for (const target of targets.filter((w) => w.host === host)) {
        const offline = target.connection.status === "offline";
        const unnamed = target.me === null;
        items.push({
          id: `w:${target.id}`,
          label: target.name,
          icon: "server",
          hint: offline ? t.share.offline : unnamed ? t.share.needsName : undefined,
          disabled: offline || computer === undefined || busy,
          keepOpen: !unnamed,
          onSelect: unnamed ? props.onOpenCloudSettings : () => computer !== undefined && share(computer, target.id),
        });
      }
    }
    return items;
  };

  const unsharedItems = (): MenuItem[] => [
    { id: "title", label: t.share.title, header: true },
    { id: "what", label: t.share.what, fact: true },
    { id: "count", label: sharePreview(props.sessions, local, t), fact: true },
    ...(commentCount > 0 ? [{ id: "comments", label: t.share.commentsGo(commentCount), fact: true }] : []),
    { id: "not", label: t.share.notWhat, fact: true },
    { id: "who", label: t.share.who, fact: true },
    { id: "undo", label: t.share.undo, fact: true },
    { id: "rule", label: "", rule: true },
    ...pickItems(),
    ...noteItem,
  ];

  const linkedItems = (current: CloudLinkView): MenuItem[] => {
    const items: MenuItem[] = [
      { id: "to", label: t.share.sharedTo(current.computerName, current.cloudWorkspaceName), header: true },
      { id: "state", label: shareStateLine(current, props.now, t), fact: true },
    ];
    if (rejected) {
      items.push({ id: "rejected", label: t.share.rejected(current.rejectedSessions, current.computerName), fact: true });
    }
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
      items={link === undefined ? unsharedItems() : linkedItems(link)}
      align="end"
      placement="right"
      panelMinWidth={260}
      panelMaxWidth={320}
      onOpenChange={(open) => {
        if (open && link === undefined) {
          // 快照里只有显示名，共享要互联电脑的 id：打开时现取一份设置
          void api.remoteSetup.get().then((settings) => setComputers(settings.computers)).catch(fail);
          const ids = props.sessions.filter((meta) => isMirroredSession(meta, local, null)).map((meta) => meta.id);
          void api.localComments.count(ids).then(setCommentCount).catch(() => setCommentCount(0));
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
