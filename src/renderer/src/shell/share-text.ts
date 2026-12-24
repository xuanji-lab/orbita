/**
 * 「共享到互联电脑」那颗键上的两句话（纯函数，WorkspaceShare 用；抽出来是为了能测——那两处中文拼法出过错）：
 * - 共享状态的一句（菜单首行与状态键的悬停说明共用）；
 * - 共享之前「将上传多少条」：本机按上传侧同一条规矩（isMirroredSession）数，不连互联电脑。
 */
import { isMirroredSession } from "../../../shared/cloud-mirror.ts";
import type { CloudLinkView } from "../../../shared/remote-setup.ts";
import type { SessionMeta } from "../../../shared/session.ts";
import type { Messages } from "../messages-en.ts";
import { sessionAgeLabel } from "./relative-time.ts";

/**
 * 状态的一句话。「多久前同步」用侧栏行尾那套短写法（sessionAgeLabel：3 小时 / 昨天 / 12-10），
 * 拼「…同步」的规矩在文案表里（中文：时长补「前」，昨天直接接，日期空一格），与读的一侧镜像行同一套
 */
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

/** 共享这个本地工作区会上传几条、其中几条是归档的（本机现算） */
export function sharePreview(sessions: readonly SessionMeta[], localWorkspaceId: string, t: Messages): string {
  const uploaded = sessions.filter((meta) => isMirroredSession(meta, localWorkspaceId));
  return t.share.preview(uploaded.length, uploaded.filter((meta) => meta.archived).length);
}
