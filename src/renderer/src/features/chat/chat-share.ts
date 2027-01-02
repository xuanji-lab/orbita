import type { CloudLinkView } from "@shared/remote-setup";
import type { SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import type { Messages } from "../../messages-en.ts";
import type { MenuItem } from "../../shell/Menu";

/** 一个此刻共享着的本机工作区：聊天能放进去，也能转成它里面的任务 */
export interface ChatShareTarget {
  workspaceId: string;
  name: string;
  linkId: string;
}

/** 正在停止共享的不算；本机已经没有的工作区不列 */
export function chatShareTargets(links: readonly CloudLinkView[], workspaces: readonly Workspace[]): ChatShareTarget[] {
  return links.flatMap((link) => {
    if (link.state === "pending-unlink") return [];
    const workspace = workspaces.find((item) => item.id === link.localWorkspaceId);
    return workspace === undefined ? [] : [{ workspaceId: workspace.id, name: workspace.name, linkId: link.linkId }];
  });
}

/**
 * 这条聊天此刻共享在哪个工作区。记着的关联已经不是现在那次（停止共享过）= 没共享：
 * 上传侧同一个判断（shared/cloud-mirror.ts 的 copyLinksOf 认的也是这一次关联），界面不画一个其实不再成立的记号
 */
export function chatSharedIn(meta: SessionMeta, targets: readonly ChatShareTarget[]): ChatShareTarget | null {
  const shared = meta.sharedTo;
  if (meta.kind !== "chat" || shared === undefined) return null;
  return targets.find((target) => target.workspaceId === shared.workspaceId && target.linkId === shared.linkId) ?? null;
}

export type ChatShareStep = "chat-share" | "chat-to-task" | "chat-keep-local";

export interface ChatShareActions {
  setStep: (step: ChatShareStep | "main") => void;
  share: (workspaceId: string | null) => void;
  toTask: (workspaceId: string) => void;
}

/** 行菜单主列表里的那几项：没共享时「放进…并共享」「转成任务接着做」，共享着时「留在本地…」 */
export function chatShareMainItems(meta: SessionMeta, targets: readonly ChatShareTarget[], t: Messages, actions: ChatShareActions): MenuItem[] {
  if (meta.kind !== "chat" || targets.length === 0) return [];
  if (chatSharedIn(meta, targets) !== null) {
    return [{ id: "chat-keep-local", label: t.sidebar.keepLocal, icon: "lock", keepOpen: true, onSelect: () => actions.setStep("chat-keep-local") }];
  }
  const only = targets.length === 1 ? targets[0] : undefined;
  return [
    {
      id: "chat-share",
      label: only === undefined ? t.sidebar.chatShareIntoMany : t.sidebar.chatShareInto(only.name),
      icon: "server",
      keepOpen: true,
      onSelect: () => actions.setStep("chat-share"),
    },
    only === undefined
      ? { id: "chat-to-task", label: t.sidebar.chatToTaskMany, icon: "corner-up-right", keepOpen: true, onSelect: () => actions.setStep("chat-to-task") }
      : { id: "chat-to-task", label: t.sidebar.chatToTask, hint: only.name, icon: "corner-up-right", onSelect: () => actions.toTask(only.workspaceId) },
  ];
}

/** 第二步：先把后果说在前面（事实行），再给每个共享工作区一项 */
export function chatShareStepItems(step: ChatShareStep, targets: readonly ChatShareTarget[], t: Messages, actions: ChatShareActions): MenuItem[] {
  const cancel: MenuItem = { id: "cancel", label: t.common.cancel, icon: "x", keepOpen: true, onSelect: () => actions.setStep("main") };
  if (step === "chat-keep-local") {
    return [
      { id: "fact", label: t.sidebar.chatKeepLocalFact, fact: true },
      cancel,
      { id: "confirm", label: t.sidebar.keepLocalConfirm, icon: "lock", onSelect: () => actions.share(null) },
    ];
  }
  if (step === "chat-share") {
    return [
      { id: "fact", label: t.sidebar.chatShareFact, fact: true },
      cancel,
      ...targets.map((target): MenuItem => ({
        id: `share-${target.workspaceId}`,
        label: t.sidebar.chatShareConfirm(target.name),
        icon: "server",
        onSelect: () => actions.share(target.workspaceId),
      })),
    ];
  }
  return [
    { id: "fact", label: t.sidebar.chatToTaskFact, fact: true },
    cancel,
    ...targets.map((target): MenuItem => ({
      id: `to-task-${target.workspaceId}`,
      label: target.name,
      icon: "folder",
      onSelect: () => actions.toTask(target.workspaceId),
    })),
  ];
}
