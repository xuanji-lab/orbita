import type { ChatShare } from "../../shared/session.ts";
import type { SessionStore } from "./store.ts";

/** session:set-chat-share 的数据面：坏载荷、不是聊天、工作区没在共享都拒，meta 一个字节不动 */
export async function setChatShare(
  store: Pick<SessionStore, "setChatShare">,
  currentLinkId: (localWorkspaceId: string) => Promise<string | null>,
  id: unknown,
  workspaceId: unknown,
): Promise<void> {
  if (typeof id !== "string" || id === "" || !(workspaceId === null || (typeof workspaceId === "string" && workspaceId !== ""))) {
    throw new Error("session:set-chat-share expects (id: string, workspaceId: string | null)");
  }
  let sharedTo: ChatShare | null = null;
  if (workspaceId !== null) {
    const linkId = await currentLinkId(workspaceId);
    if (linkId === null) throw new Error(`workspace ${workspaceId} is not shared`);
    sharedTo = { workspaceId, linkId };
  }
  if (!(await store.setChatShare(id, sharedTo))) throw new Error(`session ${id} is not a chat`);
}

/**
 * 前后那两次搬评论失败不拦改动：这里搬的只是让界面立刻看得到的那一份，副本真要删之前上传服务还会完整收一次（mirror.ts 的
 * removeTakingBack），收不全就不删
 */
export function warnCarry(error: unknown): void {
  console.warn(`[comments] 评论没跟着搬好：${error instanceof Error ? error.message : String(error)}`);
}

/**
 * session:set-chat-share 整个动作：拿出（或换到别处）之前、放进之后各调一次 onChatShare（评论跟着会话走）。
 * 收回时 meta 上记的 keepLocal 不再另调 onKeepLocal：一次动作只搬一次评论
 */
export async function changeChatShare(
  store: Pick<SessionStore, "setChatShare">,
  currentLinkId: (localWorkspaceId: string) => Promise<string | null>,
  onChatShare: ((id: string, workspaceId: string | null, phase: "before" | "after") => Promise<void>) | undefined,
  id: unknown,
  workspaceId: unknown,
): Promise<void> {
  const valid = typeof id === "string" && id !== "" && (workspaceId === null || (typeof workspaceId === "string" && workspaceId !== ""));
  if (valid) await onChatShare?.(id, workspaceId, "before").catch(warnCarry);
  await setChatShare(store, currentLinkId, id, workspaceId);
  if (valid) await onChatShare?.(id, workspaceId, "after").catch(warnCarry);
}
