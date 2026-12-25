/** 「将上传多少条」在本机按上传侧同一条规矩（isMirroredSession）数，不连互联电脑。 */
import { isMirroredSession } from "../../../shared/cloud-mirror.ts";
import type { CloudLinkView } from "../../../shared/remote-setup.ts";
import type { SessionMeta } from "../../../shared/session.ts";
import type { Messages } from "../messages-en.ts";
import { sessionAgeLabel } from "./relative-time.ts";

/** 拼「…同步」的规矩在文案表里，与读的一侧镜像行同一套 */
export function shareStateLine(link: CloudLinkView, now: number, t: Messages): string {
  switch (link.state) {
    case "synced": {
      if (link.syncedAt === null) return t.share.state.syncedNever;
      const age = sessionAgeLabel(link.syncedAt, now, t);
      // 有被拒收的任务时不说「已是最新」：拒收的那几条下一行讲
      return link.rejectedSessions > 0 ? t.share.state.syncedExcept(age) : t.share.state.synced(age);
    }
    case "syncing":
      return t.share.state.syncing(link.pendingSessions);
    case "failing":
      return t.share.state.failing(t.share.reason[link.failure?.reason ?? "helper"](link.computerName));
    default:
      return t.share.state[link.state](link.computerName);
  }
}

export function sharePreview(sessions: readonly SessionMeta[], localWorkspaceId: string, t: Messages): string {
  // 还没共享：没有关联，放进来的聊天恒不算（它们只认放进来时的那一次关联）
  const uploaded = sessions.filter((meta) => isMirroredSession(meta, localWorkspaceId, null));
  return t.share.preview(uploaded.length, uploaded.filter((meta) => meta.archived).length);
}
