/**
 * 任务通知的纯策略层：只比较前后两份快照，决定该弹哪几条提醒。
 *
 * 为什么单独拆出来：通知最容易变成「每个状态变化都弹一次」的噪音。这里不碰 ArkUI、不碰
 * NotificationKit，只吃两份不可变快照，输出一组提醒；以后换平台（或在 Probe 里跑向量）
 * 不用改策略本身。
 *
 * 口径（与 Cherry Studio 的注意力策略对齐，但只取适合 Orbita 的部分）：
 * - 一条会话只占一个通知槽：同一条后面再来提醒，替换前面那条，不叠卡；
 * - `failed` 每出现一次都提醒；`waiting` 只在进入等待、或等待期间内容确实变了才提醒；
 * - `done` 只在「在跑 → 跑完」且 App 当时不在前台时提醒；
 * - 当前正看着的那条、且 App 在前台：不提醒；
 * - 断线期间不根据旧快照补发完成提醒；重连后的第一份快照只作为新基线。
 */
import { SessionSummary } from '../protocol/Wire';

/** 提醒种类 */
export class AttendKind {
  static readonly Done: string = 'done';
  static readonly Failed: string = 'failed';
  static readonly Waiting: string = 'waiting';
}

/** 一份参与比较的 App 快照 */
export interface AttendSnapshot {
  sessions: Map<string, SessionSummary>;
  order: string[];
  openId: string;
  /** App 是否在前台（可见） */
  visible: boolean;
  /** 这条 WebSocket 是否连着；断线快照不产生提醒 */
  connected: boolean;
}

/** 一条待发提醒 */
export interface AttendNotice {
  sessionId: string;
  kind: string;
  title: string;
  /** 会话摘要里的最后一句（可能为空） */
  line: string;
  at: number;
}

/**
 * 比较两份快照，返回这次该发的提醒。
 * `previous === null` / 上一次断线 / 本次断线：都只建立基线，不补发。
 */
export function diffAttend(previous: AttendSnapshot | null, next: AttendSnapshot): AttendNotice[] {
  const notices: AttendNotice[] = [];
  if (!next.connected || previous === null || !previous.connected) {
    return notices;
  }
  for (let i = 0; i < next.order.length; i += 1) {
    const id: string = next.order[i];
    const now: SessionSummary | undefined = next.sessions.get(id);
    if (now === undefined) {
      continue;
    }
    const before: SessionSummary | undefined = previous.sessions.get(id);
    const was: string = before === undefined ? 'idle' : before.state;
    const kind: string = noticeKind(before, now, was, next.visible);
    if (kind === '') {
      continue;
    }
    // 正看着这条、且 App 在前台：不用提醒
    if (next.visible && next.openId === id) {
      continue;
    }
    const notice: AttendNotice = {
      sessionId: id,
      kind: kind,
      title: now.title,
      line: now.lastLine === null ? '' : now.lastLine,
      at: now.updatedAt,
    };
    notices.push(notice);
  }
  return notices;
}

/** 一条会话这次算不算要提醒；'' = 不提醒 */
function noticeKind(before: SessionSummary | undefined, now: SessionSummary, was: string, visible: boolean): string {
  const is: string = now.state;
  if (is === 'failed' && was !== 'failed') {
    return AttendKind.Failed;
  }
  if (is === 'waiting') {
    if (was !== 'waiting') {
      return AttendKind.Waiting;
    }
    // 同一段等待里又来了新计划：updatedAt 前进且摘要变了，才算新的一次「等你」
    if (before !== undefined && now.updatedAt > before.updatedAt && now.lastLine !== before.lastLine) {
      return AttendKind.Waiting;
    }
    return '';
  }
  if (is === 'done' && was === 'running' && !visible) {
    // 完成只在后台提醒；前台由列表自己的状态变化表达
    return AttendKind.Done;
  }
  return '';
}
