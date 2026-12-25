/**
 * 一条会话的菜单：侧栏那一行的「⋮」与顶栏标题后的下拉是同一份定义、两个入口。
 * 这里只拼菜单项（纯函数，可测）；状态与副作用在 use-session-menu.ts。
 */
import { referredByLink } from "../../../shared/cloud-mirror.ts";
import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import type { Messages } from "../messages-en.ts";
import type { MenuItem } from "./Menu";
import type { ChatSession } from "../features/chat/useChatSession";
import type { RemoteChatTarget } from "../features/remote/remote-chat.ts";
import { chatShareMainItems, chatShareStepItems, chatShareTargets, type ChatShareActions, type ChatShareStep, type ChatShareTarget } from "../features/chat/chat-share.ts";
import { copySessionIdItem } from "./session-id-copy.ts";

export type SessionMenuStep = "main" | "move" | "delete" | "archive" | "keep-local" | ChatShareStep;

export type SessionMenuOps = Pick<ChatSession, "pinSession" | "exportSession" | "removeSession" | "archiveSession" | "setSessionKeepLocal">;

/** 所在的工作区共享着 → 「留在本地 / 共享这条」；聊天 → 放进共享工作区 / 转成那里的任务 */
export interface SessionMenuScope {
  shared?: boolean | undefined;
  chatShare?: { targets: readonly ChatShareTarget[]; onToTask: (chatId: string, workspaceId: string) => void } | undefined;
  /** 被共享着的会话引用、开给了同伴（自己不在共享着的工作区里）→ 也给「留在本地」 */
  referred?: boolean | undefined;
}

export interface SessionMenuInput {
  meta: SessionMeta;
  t: Messages;
  step: SessionMenuStep;
  setStep: (step: SessionMenuStep) => void;
  idCopied: boolean;
  onCopyId: (id: string) => void;
  /** 只有根会话、且所在工作区共享着才有「共享与否」 */
  shareable: boolean;
  /** 经引用开给同伴的：「留在本地」那一步说的是引用的事，不提评论（这类副本本来不带私人评论） */
  referred: boolean;
  localComments: number;
  childCount: number;
  workbenchFiles: number | null;
  chatTargets: readonly ChatShareTarget[];
  chatActions: ChatShareActions;
  workspaces: readonly Workspace[];
  moveIds: readonly string[];
  onMove: (ids: readonly string[], target: string | null) => void;
  ops: SessionMenuOps;
  /** null = 这个标题不能改（编排主智能体的常驻对话） */
  onRename: (() => void) | null;
  enterDeleteStep: () => void;
  exitDeleteStep: () => void;
}

/** 被共享着的会话引用、开给了同伴的会话 id（停止共享中的关联不算） */
export function referredSessionIds(sessions: readonly SessionMeta[], links: readonly CloudLinkView[]): ReadonlySet<string> {
  const byLink = referredByLink(
    sessions,
    links.map((link) => ({ localWorkspaceId: link.localWorkspaceId, linkId: link.linkId, pendingUnlink: link.state === "pending-unlink" })),
  );
  return new Set([...byLink.values()].flatMap((ids) => [...ids]));
}

/** 顶栏与侧栏同一个口径：聊天看共享着的工作区，任务看自己所在的工作区是否共享着；两者都看是否经引用开给了同伴 */
export function sessionMenuScope(
  meta: SessionMeta,
  links: readonly CloudLinkView[],
  workspaces: readonly Workspace[],
  onToTask: (chatId: string, workspaceId: string) => void,
  sessions: readonly SessionMeta[],
): SessionMenuScope {
  const referred = referredSessionIds(sessions, links).has(meta.id);
  if (meta.kind === "chat") return { chatShare: { targets: chatShareTargets(links, workspaces), onToTask }, referred };
  return { shared: links.some((link) => link.localWorkspaceId === meta.workspaceId), referred };
}

/**
 * 「移到…」的目标清单（行菜单与多选条共用）：无工作区（回到 TASKS）+ 全部工作区。
 * current = 打勾的那一项；undefined = 不打勾（批量时一批可能来自不同工作区）。
 * 迁移会连工作目录一起换（session:move），在跑的跳过——由调用方的 onMove 报告。
 */
export function moveTargetItems(
  t: Messages,
  workspaces: readonly Workspace[],
  ids: readonly string[],
  current: string | null | undefined,
  onMove: (ids: readonly string[], target: string | null) => void,
): MenuItem[] {
  return [
    { id: "move-header", label: t.sidebar.moveHeader, header: true },
    {
      id: "none",
      label: t.sidebar.noWorkspaceTarget,
      icon: "folder",
      checked: current === null,
      onSelect: () => onMove(ids, null),
    },
    ...workspaces.map((workspace): MenuItem => ({
      id: workspace.id,
      label: workspace.name,
      icon: "folder" as const,
      checked: current === workspace.id,
      onSelect: () => onMove(ids, workspace.id),
    })),
  ];
}

/**
 * 两处破坏性/有去处的动作仍然是两段式——删除要确认，转移要选目标——都靠 `keepOpen`
 * 把菜单原地换成第二组项，「先讲后果再动作」不因为换了容器就省掉。
 */
export function sessionMenuItems(input: SessionMenuInput): MenuItem[] {
  const { meta, t, step, ops } = input;
  if (step === "delete") {
    const { childCount, workbenchFiles } = input;
    return [
      { id: "cancel", label: t.common.cancel, icon: "x", keepOpen: true, onSelect: input.exitDeleteStep },
      {
        id: "confirm",
        label: t.sidebar.deletePermanently,
        // 子会话数摆在文件数前面——它更容易被忽略，也是删除唯一会连带删掉别的会话的后果。
        // 走 hint 而不是拼进 label：菜单最宽 240px，全称放不下会被 ellipsis 吃掉
        ...(childCount === 0 && workbenchFiles === null
          ? {}
          : {
              hint: [
                childCount > 0 ? t.sidebar.deleteHintSub(childCount) : null,
                workbenchFiles === null ? null : t.sidebar.deleteHintFiles(workbenchFiles),
              ]
                .filter((part): part is string => part !== null)
                .join(" · "),
            }),
        icon: "trash-2",
        danger: true,
        onSelect: () => ops.removeSession(meta.id),
      },
    ];
  }
  if (step === "archive") {
    // 不带 danger：归档不是破坏性动作，只是换个地方放
    return [
      { id: "cancel", label: t.common.cancel, icon: "x", keepOpen: true, onSelect: () => input.setStep("main") },
      {
        id: "confirm",
        label: meta.kind === "chat" ? t.sidebar.archiveChat : t.sidebar.archiveTask,
        icon: "archive",
        onSelect: () => ops.archiveSession(meta.id, true),
      },
    ];
  }
  if (step === "keep-local") {
    // 先把收不回来的那半句说在前面（事实行），不带 danger——本机什么都不丢
    return [
      { id: "fact", label: input.referred ? t.sidebar.referredKeepLocalFact : t.sidebar.keepLocalFact, fact: true },
      ...(input.referred ? [] : [{ id: "comments", label: t.sidebar.keepLocalComments, fact: true }]),
      { id: "cancel", label: t.common.cancel, icon: "x", keepOpen: true, onSelect: () => input.setStep("main") },
      {
        id: "confirm",
        label: t.sidebar.keepLocalConfirm,
        icon: "lock",
        onSelect: () => ops.setSessionKeepLocal(meta.id, true),
      },
    ];
  }
  if (step === "chat-share" || step === "chat-to-task" || step === "chat-keep-local") {
    return chatShareStepItems(step, input.chatTargets, t, input.chatActions);
  }
  if (step === "move") {
    // 批量时不打勾：一批里可能来自不同工作区
    return moveTargetItems(t, input.workspaces, input.moveIds, input.moveIds.length > 1 ? undefined : meta.workspaceId, input.onMove);
  }
  const rename = input.onRename;
  return [
    ...(rename === null ? [] : [{ id: "rename", label: t.common.rename, icon: "pencil-line" as const, onSelect: rename }]),
    {
      id: "pin",
      label: meta.pinned ? t.sidebar.unpin : t.sidebar.pin,
      icon: meta.pinned ? "pin-off" : "pin",
      onSelect: () => ops.pinSession(meta.id, !meta.pinned),
    },
    // Star / Unstar 不在这儿——它已经是行上的标记（一次点击，不必开菜单）
    ...(meta.kind === "chat"
      ? []
      : [
          {
            id: "move",
            label: input.moveIds.length > 1 ? t.sidebar.moveCount(input.moveIds.length) : t.sidebar.moveTo,
            icon: "folder" as const,
            keepOpen: true,
            onSelect: () => input.setStep("move"),
          },
        ]),
    {
      id: "export",
      label: t.sidebar.exportMarkdown,
      icon: "download",
      onSelect: () => ops.exportSession(meta.id),
    },
    copySessionIdItem(meta.id, input.idCopied, t, input.onCopyId),
    ...chatShareMainItems(meta, input.chatTargets, t, input.chatActions),
    // 共享这条不确认（一步）：同取消归档，是一次恢复；留在本地两段式（说清已看到的收不回）
    ...(input.referred
      ? [{ id: "keep-local", label: t.sidebar.keepLocal, icon: "lock" as const, keepOpen: true, onSelect: () => input.setStep("keep-local") }]
      : !input.shareable
      ? []
      : meta.keepLocal === true
        ? [{ id: "share-this", label: input.localComments > 0 ? t.sidebar.shareThisComments(input.localComments) : t.sidebar.shareThis, icon: "server" as const, onSelect: () => ops.setSessionKeepLocal(meta.id, false) }]
        : [{ id: "keep-local", label: t.sidebar.keepLocal, icon: "lock" as const, keepOpen: true, onSelect: () => input.setStep("keep-local") }]),
    // Unarchive 一步（它本身就是一次恢复）；Archive 两段式（它把会话从主列表拿走）
    meta.archived
      ? {
          id: "archive",
          label: t.sidebar.unarchive,
          icon: "archive-restore" as const,
          onSelect: () => ops.archiveSession(meta.id, false),
        }
      : {
          id: "archive",
          label: t.sidebar.archive,
          icon: "archive" as const,
          keepOpen: true,
          onSelect: () => input.setStep("archive"),
        },
    {
      id: "delete",
      label: meta.kind === "chat" ? t.sidebar.deleteChat : t.sidebar.deleteTask,
      icon: "trash-2",
      danger: true,
      keepOpen: true,
      onSelect: input.enterDeleteStep,
    },
  ];
}

/** 别人的会话（只读）：能做的只有复制 id——不改名、不归档、不删 */
export function remoteSessionMenuItems(sessionId: string, copied: boolean, t: Messages, onCopy: (id: string) => void): MenuItem[] {
  return [copySessionIdItem(sessionId, copied, t, onCopy)];
}

export type SessionKind = "chat" | "agent";

/** 标题后的类别标签，用模式切换上的同一组词；编排（bot）没有——页头已有主智能体头像 */
export function sessionKindLabel(kind: SessionKind | null, t: Messages): string | null {
  if (kind === null) return null;
  return kind === "chat" ? t.sidebar.chatMode : t.sidebar.agentMode;
}

/** 本机会话的类别：聊天 / 其余都是智能体任务 */
export function sessionKindOf(meta: Pick<SessionMeta, "kind">): SessionKind {
  return meta.kind === "chat" ? "chat" : "agent";
}

/** 顶栏标题后的下拉装的是哪条会话的菜单：本机的 = 侧栏那一行的同一份；别人的 = 只读 */
export type TitleMenuSpec =
  | {
      kind: "local";
      meta: SessionMeta;
      session: ChatSession;
      scope: SessionMenuScope;
      onMove: (ids: readonly string[], target: string | null) => void;
    }
  | { kind: "remote"; sessionId: string };

/** 互联电脑上 / 队友的会话：只能复制 id；还没发第一句的没有 id 可复制，不挂下拉 */
export function remoteTitleOf(target: Pick<RemoteChatTarget, "sessionId" | "isNew" | "mirror">): { menu: TitleMenuSpec | undefined; kind: SessionKind } {
  return {
    menu: target.isNew ? undefined : { kind: "remote", sessionId: target.sessionId },
    kind: target.mirror?.chat === true ? "chat" : "agent",
  };
}
