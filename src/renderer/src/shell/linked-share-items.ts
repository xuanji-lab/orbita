/**
 * 行菜单里「共享到互联电脑…」：把一条本机会话单独共享到一个共享工作区（不经本机工作区，关联键见 shared/cloud-mirror.ts 的
 * sessionLinkKey）。上传、停止共享、连不上时等连上再删，都与工作区共享同一条路（remote-setup:link-workspace / unlink-workspace）。
 * 这里只拼菜单项（纯函数，可测）；状态与副作用在 use-session-menu.ts。
 */
import { isStandaloneSession, sessionLinkKey } from "../../../shared/cloud-mirror.ts";
import { workspacesByTeam, type CloudTeams } from "../../../shared/remote-team.ts";
import type { RemoteSnapshot } from "@shared/remote-sessions";
import type { CloudComputer, CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import type { Messages } from "../messages-en.ts";
import type { MenuItem } from "./Menu";
import { shareHeldLine, shareStateLine } from "./share-text.ts";

export type LinkedShareStep = "linked-share" | "linked-stop";

/** 一个能放进去的共享工作区 */
export interface LinkedShareTarget {
  cloudWorkspaceId: string;
  name: string;
  /** 快照里的 host：本机给那台互联电脑起的名字 */
  host: string;
  /** 本机 remote.json 里那台的 id；设置还没取到是 null（那一项点不了） */
  computerId: string | null;
  /** 我在不止一个团队里时才有：它所在团队的名字 */
  teamName: string | null;
  offline: boolean;
  /** 我在那台上还没起名 */
  unnamed: boolean;
}

export interface LinkedShareState {
  /** 这条会话单独共享的那条关联（含停止共享中的）；没有 = 没单独共享 */
  link: CloudLinkView | undefined;
  targets: readonly LinkedShareTarget[];
  busy: boolean;
  note: string | null;
  now: number;
}

export interface LinkedShareActions {
  setStep: (step: LinkedShareStep | "main") => void;
  share: (target: LinkedShareTarget) => void;
  stop: () => void;
  /** 暂停着的（本机记着的停止共享读不出来）：用户确认照常共享 */
  resume: () => void;
  openSettings: () => void;
}

export function singleShareLink(meta: SessionMeta, links: readonly CloudLinkView[]): CloudLinkView | undefined {
  return links.find((link) => link.localWorkspaceId === sessionLinkKey(meta.id));
}

/**
 * 菜单里有没有这一项：
 * - 已单独共享着（含停止中的）→ 有（给「停止共享…」或说正在等连上再删）；
 * - 不能单独成一份副本的（子会话、幕后会话）→ 没有；
 * - 互联没配（快照 null）或还在读 → 没有；
 * - 所在的工作区共享着 → 没有（菜单里已有「留在本地… / 共享这条」）；
 * - 聊天、此刻有共享着的本机工作区 → 没有（「放进 … 并共享…」就是它的共享入口，不给第二条路）。
 */
export function linkedShareOffered(input: {
  meta: SessionMeta;
  remote: RemoteSnapshot | null | "loading";
  link: CloudLinkView | undefined;
  inSharedWorkspace: boolean;
  chatTargets: number;
}): boolean {
  const { meta } = input;
  if (input.link !== undefined) return true;
  if (!isStandaloneSession(meta)) return false;
  if (input.remote === null || input.remote === "loading") return false;
  if (input.inSharedWorkspace) return false;
  if (meta.kind === "chat" && input.chatTargets > 0) return false;
  return true;
}

/** 快照里的全部共享工作区（连不上的也列、灰掉），按互联电脑分组；不止一个团队时带上团队名 */
export function linkedShareTargets(
  snapshot: RemoteSnapshot,
  computers: readonly Pick<CloudComputer, "id" | "name">[] | null,
  teams: CloudTeams | null,
): LinkedShareTarget[] {
  const teamOf = new Map<string, string>();
  if (teams !== null && teams.teams.length > 1 && computers !== null) {
    for (const group of workspacesByTeam(teams, computers, snapshot.workspaces)) {
      if (group.team === null) continue;
      for (const item of group.workspaces) teamOf.set(item.workspace.id, group.team.name);
    }
  }
  const hosts = [...new Set(snapshot.workspaces.map((workspace) => workspace.host))];
  return hosts.flatMap((host) =>
    snapshot.workspaces
      .filter((workspace) => workspace.host === host)
      .map((workspace) => ({
        cloudWorkspaceId: workspace.id,
        name: workspace.name,
        host,
        computerId: computers?.find((computer) => computer.name === host || computer.id === host)?.id ?? null,
        teamName: teamOf.get(workspace.id) ?? null,
        offline: workspace.connection.status === "offline",
        unnamed: workspace.me === null,
      })),
  );
}

/** 主列表里的那一项：没共享 →「共享到互联电脑…」；共享着 →「停止共享…」；停止中 → 一行说等连上再删 */
export function linkedShareMainItems(state: LinkedShareState, t: Messages, actions: LinkedShareActions): MenuItem[] {
  const link = state.link;
  if (link === undefined) {
    return [{ id: "linked-share", label: t.linkedShare.action, icon: "server", keepOpen: true, onSelect: () => actions.setStep("linked-share") }];
  }
  if (link.state === "pending-unlink") return [{ id: "linked-pending", label: shareStateLine(link, state.now, t), fact: true }];
  const stop: MenuItem = { id: "linked-stop", label: t.share.stop, icon: "unlink", danger: true, keepOpen: true, onSelect: () => actions.setStep("linked-stop") };
  const heldLine = shareHeldLine(link, t);
  const held: MenuItem[] = heldLine === null ? [] : [{ id: "linked-held", label: heldLine, fact: true }];
  if (link.failure?.reason !== "local" || link.failure.cause !== "intents-unreadable") return [...held, stop];
  return [
    { id: "linked-paused", label: shareStateLine(link, state.now, t), fact: true },
    { id: "linked-resume", label: t.share.syncNow, icon: "refresh-cw", disabled: state.busy, onSelect: actions.resume },
    stop,
  ];
}

export function linkedShareStepItems(step: LinkedShareStep, state: LinkedShareState, t: Messages, actions: LinkedShareActions): MenuItem[] {
  const cancel: MenuItem = { id: "cancel", label: t.share.cancel, icon: "x", keepOpen: true, onSelect: () => actions.setStep("main") };
  const note: MenuItem[] = state.note === null ? [] : [{ id: "note", label: state.note, fact: true }];
  const link = state.link;
  if (step === "linked-stop") {
    if (link === undefined || link.state === "pending-unlink") return linkedShareMainItems(state, t, actions);
    return [
      { id: "to", label: t.share.sharedTo(link.computerName, link.cloudWorkspaceName), header: true },
      { id: "state", label: shareStateLine(link, state.now, t), fact: true },
      { id: "ask", label: t.share.stopAsk(link.computerName), fact: true },
      { id: "comments", label: t.share.commentsBackOne(link.computerName), fact: true },
      cancel,
      {
        id: "confirm",
        label: state.busy ? t.share.stopping : t.share.stopConfirm,
        icon: state.busy ? "loader-circle" : "trash-2",
        danger: true,
        keepOpen: true,
        disabled: state.busy,
        onSelect: actions.stop,
      },
      ...note,
    ];
  }
  if (link !== undefined) return linkedShareMainItems(state, t, actions);
  if (state.targets.length === 0) {
    return [
      { id: "none", label: t.share.noTargets, fact: true },
      cancel,
      { id: "settings", label: t.remoteChat.openCloudSettings, icon: "settings", onSelect: actions.openSettings },
    ];
  }
  const items: MenuItem[] = [
    { id: "title", label: t.share.action, header: true },
    { id: "fact", label: t.linkedShare.fact, fact: true },
    cancel,
    { id: "rule", label: "", rule: true },
    { id: "pick", label: t.share.pick, header: true },
  ];
  const hosts = [...new Set(state.targets.map((target) => target.host))];
  for (const host of hosts) {
    const group = state.targets.filter((target) => target.host === host);
    const teamName = group.find((target) => target.teamName !== null)?.teamName ?? null;
    items.push({ id: `h:${host}`, label: teamName === null ? host : `${host} · ${teamName}`, header: true });
    for (const target of group) {
      items.push({
        id: `w:${target.cloudWorkspaceId}`,
        label: target.name,
        icon: "server",
        hint: target.offline ? t.share.offline : target.unnamed ? t.share.needsName : undefined,
        disabled: target.offline || target.computerId === null || state.busy,
        keepOpen: !target.unnamed,
        onSelect: target.unnamed ? actions.openSettings : () => actions.share(target),
      });
    }
  }
  return [...items, ...note];
}
