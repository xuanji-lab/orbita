import type { SessionMeta } from "@shared/session";
import type { AppMode } from "@shared/settings";
import type { IconName } from "./Icon";
import { FEATURE_ICON } from "./feature-icons.ts";
import { CHAT_ICON, type RemoteChatTarget } from "../features/remote/remote-chat.ts";

/** 编排（bot）不在这里：它的记号是主智能体的头像 */
export type SessionKind = "chat" | "agent";

export function sessionKindOf(meta: Pick<SessionMeta, "kind">): SessionKind {
  return meta.kind === "chat" ? "chat" : "agent";
}

/** 切形态时主对话区开着的互联 / 队友会话留不留：只留与新形态同类的（聊天形态只摆聊天，任务与编排只摆任务） */
export function remoteStaysOnMode(target: Pick<RemoteChatTarget, "mirror">, next: AppMode): boolean {
  return (remoteSessionKindOf(target) === "chat") === (next === "chat");
}

export function remoteSessionKindOf(target: Pick<RemoteChatTarget, "mirror">): SessionKind {
  return target.mirror?.chat === true ? "chat" : "agent";
}

/** 标题前与标签栏上的类别图标都从这里取 */
export function sessionKindIcon(kind: SessionKind): IconName {
  return kind === "chat" ? CHAT_ICON : FEATURE_ICON.taskRef;
}
