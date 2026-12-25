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
