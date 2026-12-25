import { useEffect, useState } from "react";
import { api } from "../api";
import { childSessions, rootSessions, type SessionMeta } from "@shared/session";
import type { ChatSession } from "../features/chat/useChatSession";
import { chatSharedIn, type ChatShareActions, type ChatShareTarget } from "../features/chat/chat-share.ts";
import type { MenuItem } from "./Menu";
import { COPIED_FEEDBACK_MS } from "./session-id-copy.ts";
import { sessionMenuItems, type SessionMenuScope, type SessionMenuStep } from "./session-menu-items.ts";
import { useT } from "../locale.ts";

/** 「已复制」的对勾停一会儿再退回「复制会话 id」 */
function useCopiedFlag(): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return [copied, () => setCopied(true)];
}

function copyToClipboard(id: string): void {
  void navigator.clipboard.writeText(id);
}

/**
 * 会话菜单的状态与副作用：第几步、复制反馈、删除确认要说的工作台文件数、「共享这条」要说的评论数。
 * 侧栏每一行挂一份，菜单项由 sessionMenuItems 拼。
 */
export function useSessionMenu(props: {
  meta: SessionMeta;
  session: ChatSession;
  moveIds: readonly string[];
  onMove: (ids: readonly string[], target: string | null) => void;
  scope: SessionMenuScope;
  onRename: () => void;
  handoff?: { blockedOf: (chatId: string) => string | null; start: (chatId: string) => void } | undefined;
}): {
  items: MenuItem[];
  /** 点菜单键时先调它（open = 点之前菜单是否开着），再 toggle */
  beforeToggle: (open: boolean) => void;
  localOnly: boolean;
  chatShared: ChatShareTarget | null;
  /** 经引用开给同伴：行尾的「经引用」与菜单里的「留在本地」都按它 */
  referred: boolean;
} {
  const t = useT();
  const { meta, session, scope } = props;
  const [step, setStep] = useState<SessionMenuStep>("main");
  const [idCopied, markCopied] = useCopiedFlag();
  const shareable = scope.shared === true && rootSessions([meta]).length === 1;
  const localOnly = shareable && meta.keepLocal === true;
  const chatTargets = scope.chatShare?.targets ?? [];
  const chatShared = chatSharedIn(meta, chatTargets);
  const referred = !shareable && chatShared === null && scope.referred === true;
  const chatActions: ChatShareActions = {
    setStep,
    share: (workspaceId) => session.setChatShare(meta.id, workspaceId),
    toTask: (workspaceId) => scope.chatShare?.onToTask(meta.id, workspaceId),
  };
  const [localComments, setLocalComments] = useState(0);
  /** 删除确认步要说的「工作台里有几个文件」；null = 没拉到或里面没文件 */
  const [workbenchFiles, setWorkbenchFiles] = useState<number | null>(null);
  const childCount = childSessions(session.sessions, meta.id).length;
  /** 进删除确认步：异步拉工作台文件数，到了再补进文案——拉取不阻塞菜单，一次 stat 失败也不该堵住删除 */
  const enterDeleteStep = (): void => {
    setStep("delete");
    setWorkbenchFiles(null);
    api.session
      .workbenchStat(meta.id)
      .then((stat) => {
        if (stat.exists && stat.fileCount > 0) setWorkbenchFiles(stat.fileCount);
      })
      .catch(() => undefined);
  };
  const exitDeleteStep = (): void => {
    setStep("main");
    setWorkbenchFiles(null);
  };
  const items = sessionMenuItems({
    meta,
    t,
    step,
    setStep,
    idCopied,
    onCopyId: (id) => {
      copyToClipboard(id);
      markCopied();
    },
    shareable,
    referred,
    localComments,
    childCount,
    workbenchFiles,
    chatTargets,
    chatActions,
    workspaces: session.workspaces,
    moveIds: props.moveIds,
    onMove: props.onMove,
    ops: session,
    onRename: props.onRename,
    handoff:
      props.handoff === undefined
        ? null
        : { blocked: props.handoff.blockedOf(meta.id), onSelect: () => props.handoff?.start(meta.id) },
    enterDeleteStep,
    exitDeleteStep,
  });
  const beforeToggle = (open: boolean): void => {
    exitDeleteStep();
    if (!open && localOnly) void api.localComments.count([meta.id]).then(setLocalComments).catch(() => setLocalComments(0));
  };
  return { items, beforeToggle, localOnly, chatShared, referred };
}
