/**
 * 行尾的「多久没动了」与对话里的时分，口径照安卓端 `mobile/src/model/time.ts`
 * （与桌面 `sessionAgeLabel` 同一套：1 分钟内刚刚；1 小时内 N 分钟；同一日历日 N 小时；
 * 隔 1 个日历日昨天；2–7 天 N 天；更早写 MM-DD，跨年写 YYYY-MM-DD）。
 */
import { Copy } from './Copy';

const DAY_MS: number = 24 * 60 * 60 * 1000;

function calendarDay(at: number): number {
  const date: Date = new Date(at);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function ageLabel(at: number, now: number): string {
  const minutes: number = Math.floor((now - at) / 60000);
  if (minutes < 1) {
    return Copy.timeNow;
  }
  if (minutes < 60) {
    return Copy.minutes(minutes);
  }
  const gap: number = calendarDay(now) - calendarDay(at);
  if (gap <= 0) {
    return Copy.hours(Math.floor(minutes / 60));
  }
  if (gap === 1) {
    return Copy.yesterday;
  }
  if (gap <= 7) {
    return Copy.days(gap);
  }
  const date: Date = new Date(at);
  const monthDay: string = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return date.getFullYear() === new Date(now).getFullYear() ? monthDay : `${date.getFullYear()}-${monthDay}`;
}

/** 时:分（对话里用户消息下面的时间、断线时的「最后同步」） */
export function clockOf(at: number): string {
  const date: Date = new Date(at);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}
