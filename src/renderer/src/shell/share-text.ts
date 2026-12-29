import type { CloudLinkView } from "../../../shared/remote-setup.ts";
import type { RemoteSessionEditResult } from "../../../shared/remote-sessions.ts";
import type { Messages } from "../messages-en.ts";
import { sessionAgeLabel } from "./relative-time.ts";

/** 助手说得出的那份记录（相对 ~/.orbita-shared）给人看的样子：到那台电脑上就是这个路径 */
export function sharedRecordPath(file: string): string {
  return `~/.orbita-shared/${file}`;
}

function failureText(link: CloudLinkView, t: Messages): string {
  const failure = link.failure;
  if (failure?.reason === "local") return t.share.localReason[failure.cause];
  return t.share.reason[failure?.reason ?? "helper"](link.computerName);
}

/** 拼「…同步」的规矩在文案表里，与读的一侧镜像行同一套 */
export function shareStateLine(link: CloudLinkView, now: number, t: Messages): string {
  const damagedFile = link.failure?.reason === "damaged" && link.failure.file !== undefined ? sharedRecordPath(link.failure.file) : null;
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
      if (damagedFile !== null) return t.share.state.damagedFile(link.computerName, damagedFile);
      return t.share.state.failing(failureText(link, t));
    case "pending-unlink": {
      const reason = link.failure?.reason;
      if (reason === undefined || reason === "offline") return t.share.state["pending-unlink"](link.computerName);
      if (damagedFile !== null) return t.share.state.unlinkDamagedFile(link.computerName, damagedFile);
      if (reason === "damaged") return t.share.state.unlinkDamaged(link.computerName);
      return t.share.state.unlinkFailing(link.computerName, failureText(link, t));
    }
    default:
      return t.share.state[link.state](link.computerName);
  }
}

/** 有因本机读不出来的会话记录而留在那边的副本 / 产出时的那一行（菜单里同「拒收」那一行）；没有回 null */
export function shareHeldLine(link: CloudLinkView, t: Messages): string | null {
  const ids = link.heldBy ?? [];
  const first = ids[0];
  if (first === undefined) return null;
  return t.share.held(link.computerName, `sessions/${first.slice(0, 8)}….meta.json`, ids.length - 1);
}

/** 本机日志读不出来、这条会话先不传的那一行（与 shareHeldLine 同一处、排在它后面）；没有回 null */
export function shareSkippedLine(link: CloudLinkView, t: Messages): string | null {
  const ids = link.unreadableLogs ?? [];
  const first = ids[0];
  if (first === undefined) return null;
  return t.share.skipped(`sessions/${first.slice(0, 8)}….jsonl`, ids.length - 1);
}

/** 读不出来而留着、先不传的那几行，留着的在前：两个菜单都经它 */
export function shareLocalLines(link: CloudLinkView, t: Messages): string[] {
  return [shareHeldLine(link, t), shareSkippedLine(link, t)].filter((line): line is string => line !== null);
}

/** 改名 / 删掉互联会话没做成的那一句：那边一份记录读不出来、又说得出是哪份时点名它 */
export function sessionFailedLine(result: Extract<RemoteSessionEditResult, { ok: false }>, computer: string, t: Messages): string {
  if (result.failure === "unreadable" && result.file !== undefined) return t.linkedEdit.sessionFailed.unreadableFile(computer, sharedRecordPath(result.file));
  return t.linkedEdit.sessionFailed[result.failure](computer);
}
