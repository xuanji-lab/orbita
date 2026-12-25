import type { SessionMeta } from "@shared/session";
import type { IconName } from "./Icon";
import { FEATURE_ICON } from "./feature-icons.ts";
import { CHAT_ICON, type RemoteChatTarget } from "../features/remote/remote-chat.ts";

/** 编排（bot）不在这里：它的记号是主智能体的头像 */
export type SessionKind = "chat" | "agent";

export function sessionKindOf(meta: Pick<SessionMeta, "kind">): SessionKind {
  return meta.kind === "chat" ? "chat" : "agent";
}

export function remoteSessionKindOf(target: Pick<RemoteChatTarget, "mirror">): SessionKind {
  return target.mirror?.chat === true ? "chat" : "agent";
}

/** 标题前与标签栏上的类别图标都从这里取 */
export function sessionKindIcon(kind: SessionKind): IconName {
  return kind === "chat" ? CHAT_ICON : FEATURE_ICON.taskRef;
}
