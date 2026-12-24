/**
 * 本地工作区组头的「共享到互联电脑」（主人侧，2026-12-19）。上传与状态在主进程（main/remote/mirror.ts），这里只管：
 * - 没共享：悬停组头才出的一颗键（在 .ws-head-acts 里），菜单先讲清传什么、这一下会传多少条（本机现算，
 *   含几条归档的）、谁看得到、怎么撤，再列可选的共享工作区（按互联电脑分组；连不上的置灰；还没起名的带去设置起名）。
 *   选中一个共享工作区即共享——条数在选之前就摆在眼前。
 * - 共享着：常显的状态键（不藏在悬停里——共享是隐私上的事实，得一眼看得见），菜单里是状态、立即同步、停止共享
 *   （菜单内两段式确认，先讲后果：云端副本删掉，别人已经看过的收不回）。
 * 句子都在 messages 的 share 块；状态用图标 + 文字，不只靠颜色。
 */
import { useState } from "react";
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
  /** 侧栏的共享工作区快照（可选的目标从这里来）；null = 没开互联电脑功能，整个键不出现 */
  remote: RemoteSnapshot | null;
  link: CloudLinkView | undefined;
  /** 本机全部会话的 meta（「将上传多少条」按它现算） */
  sessions: readonly SessionMeta[];
  /** 侧栏的「现在」（每分钟刷新）：「多久前同步」按它算 */
  now: number;
  onOpenCloudSettings: () => void;
}) {
  const t = useT();
  const [computers, setComputers] = useState<CloudComputer[]>([]);
  /** 菜单里的一句反馈（正在共享 / 失败原因 / 停止共享时连不上）；菜单关了清掉 */
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopStep, setStopStep] = useState(false);
  if (props.remote === null) return null;
  const link = props.link;
  const local = props.localWorkspaceId;
  /** 有被拒收的任务（暂时跳过的）：状态键转警示色，菜单多一行说明 */
  const rejected = link !== undefined && link.rejectedSessions > 0 && link.state !== "pending-unlink";

  const fail = (cause: unknown): void => setNote(cause instanceof Error ? cause.message : String(cause));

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
        { id: "cancel", label: t.share.cancel, icon: "x", keepOpen: true, onSelect: () => setStopStep(false) },
        { id: "confirm", label: t.share.stopConfirm, icon: "trash-2", danger: true, keepOpen: true, disabled: busy, onSelect: stop },
        ...noteItem,
      ];
    }
    if (current.state !== "target-missing") {
      items.push({
        id: "sync",
        label: t.share.syncNow,
        icon: "refresh-cw",
        keepOpen: true,
        onSelect: () => void api.remoteSetup.syncNow({ localWorkspaceId: local }).catch(fail),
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
          // 共享要互联电脑的 id（快照里只有显示名）：打开时现取一份设置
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
