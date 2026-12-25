import { LINE_ECHO_COUNT, lineVerdict, type LineBand } from "../../../../shared/remote-line.ts";
import type { CloudLineReport } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";

export const MEMBER_LINE_STALE_MS = 24 * 60 * 60 * 1000;

export interface MemberLineRow {
  kind: string;
  /** 量不出来（一次都没回来、换了线路还没量）是 null */
  ms: number | null;
  /** 没有数字时是 null：只画种类 */
  tone: LineBand | null;
  lost: string | null;
  /** 量过之后过了一天以上 */
  faded: boolean;
  /** 「N 天前」；不淡时是 null */
  stale: string | null;
}

/** 没报过的人回 null：什么都不画（不是「不知道」） */
export function memberLineRow(line: CloudLineReport | null | undefined, now: number, text: Messages["cloud"]["memberLine"]): MemberLineRow | null {
  if (line === null || line === undefined) return null;
  const kind = line.kind === "tailscale" && line.tailscale === "relayed" ? text.kind.tailscaleRelayed : text.kind[line.kind];
  const measured = line.medianMs !== null || line.lost !== null;
  const lost = line.lost ?? 0;
  const tone = measured
    ? lineVerdict({
        kind: line.kind,
        sent: LINE_ECHO_COUNT,
        failed: lost,
        medianMs: line.medianMs,
        slowestMs: null,
        tailscale: null,
      }).band
    : null;
  const age = now - line.at;
  const faded = age > MEMBER_LINE_STALE_MS;
  return {
    kind,
    ms: line.medianMs,
    tone,
    lost: lost > 0 ? text.lost(lost) : null,
    faded,
    stale: faded ? text.daysAgo(Math.floor(age / MEMBER_LINE_STALE_MS)) : null,
  };
}

/** 「电脑 ┄ Tailscale ┄ 服务器 · 86 毫秒」，后面接丢了几次、几天前 */
export function memberLineText(row: MemberLineRow, text: Messages["cloud"]["memberLine"], ms: (n: number) => string): string {
  const path = [text.device, row.kind, text.server].join(" ┄ ");
  const tail = [row.ms === null ? null : ms(Math.round(row.ms)), row.lost, row.stale].filter((part): part is string => part !== null);
  return [path, ...tail].join(" · ");
}
