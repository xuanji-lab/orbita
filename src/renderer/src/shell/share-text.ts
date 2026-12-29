import type { CloudLinkView } from "../../../shared/remote-setup.ts";
import type { Messages } from "../messages-en.ts";
import { sessionAgeLabel } from "./relative-time.ts";

function failureText(link: CloudLinkView, t: Messages): string {
  const failure = link.failure;
  if (failure?.reason === "local") return t.share.localReason[failure.cause];
  return t.share.reason[failure?.reason ?? "helper"](link.computerName);
}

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
      if (link.failure?.reason === "local" && link.failure.cause === "intents-unreadable") return t.share.state.paused;
      return t.share.state.failing(failureText(link, t));
    case "pending-unlink": {
      const reason = link.failure?.reason;
      if (reason === undefined || reason === "offline") return t.share.state["pending-unlink"](link.computerName);
      if (reason === "damaged") return t.share.state.unlinkDamaged(link.computerName);
      return t.share.state.unlinkFailing(link.computerName, failureText(link, t));
    }
    default:
      return t.share.state[link.state](link.computerName);
  }
}
