/**
 * 每条会话的界面记忆：输入草稿 + 聊天阅读位置（首版只在内存里，进程退出就丢）。
 *
 * 为什么是模块级单例、不挂在组件上：单栏 push 一次对话页就换一个 `ChatScreen` 实例（回清单再进来是新的），
 * 状态挂在实例里等于「一返回就没了」；平板双栏又是同一个实例换 props。两种形态共用同一张表最省事。
 *
 * 为什么首版不落盘：落盘要另管脏写节奏、配额与旧数据迁移（`store/ReadMarks.ets` 已经在做这类事）；
 * 草稿与阅读位置的收益是「切回来还在」，跨重启并不是必需。等确有需求再照 `ReadMarks` 那套补。
 *
 * 容量：各留最近碰过的 20 条（LRU），手机上的会话清单本来也只显示尾部一批；超出丢最久没碰的，
 * 不无限长。Map 里空串草稿直接删掉，别拿空值占一个名额。
 */

/** 每个 Map 最多记多少条会话（LRU） */
const CAP: number = 20;

/** 一条阅读位置 */
export interface ReadPos {
  /** 滚动偏移（vp）；-1 = 停在那时的底部（回来直接滚到底，不拿旧偏移去贴新内容） */
  y: number;
  /** 记下这一刻尾部有几条 */
  count: number;
  /** 记下这一刻最后一条的 id（尾部换过窗口时靠它判断能不能恢复） */
  lastId: string;
}

/** 一份全局共享的界面记忆（草稿 + 阅读位置） */
export class SessionMemory {
  private drafts: Map<string, string> = new Map();
  private draftOrder: string[] = [];
  private positions: Map<string, ReadPos> = new Map();
  private positionOrder: string[] = [];

  // —————————————————— 草稿 ——————————————————

  /** 这条会话的草稿（没有记录 = 空串） */
  draftOf(sessionId: string): string {
    if (sessionId === '') {
      return '';
    }
    const text: string | undefined = this.drafts.get(sessionId);
    return text === undefined ? '' : text;
  }

  /** 记下草稿；空串就是「这条会话没有草稿」（用户清空了输入框） */
  setDraft(sessionId: string, text: string): void {
    if (sessionId === '') {
      return;
    }
    if (text === '') {
      this.drafts.delete(sessionId);
      this.dropOrder(this.draftOrder, sessionId);
      return;
    }
    this.drafts.set(sessionId, text);
    this.touch(this.draftOrder, sessionId, (id: string): void => {
      this.drafts.delete(id);
    });
  }

  /** 那句已经发出去了：清掉这条会话的草稿 */
  clearDraft(sessionId: string): void {
    if (sessionId === '') {
      return;
    }
    this.drafts.delete(sessionId);
    this.dropOrder(this.draftOrder, sessionId);
  }

  // —————————————————— 阅读位置 ——————————————————

  /** 这条会话上次停在哪儿（没记录 = null） */
  posOf(sessionId: string): ReadPos | null {
    if (sessionId === '') {
      return null;
    }
    const pos: ReadPos | undefined = this.positions.get(sessionId);
    return pos === undefined ? null : pos;
  }

  setPos(sessionId: string, y: number, count: number, lastId: string): void {
    if (sessionId === '') {
      return;
    }
    const pos: ReadPos = { y: y, count: count, lastId: lastId };
    this.positions.set(sessionId, pos);
    this.touch(this.positionOrder, sessionId, (id: string): void => {
      this.positions.delete(id);
    });
  }

  // —————————————————— 内部：LRU ——————————————————

  /** 把 id 挪到最新一端，并把超出 CAP 的最旧一条交给 `drop` 删掉 */
  private touch(order: string[], sessionId: string, drop: (id: string) => void): void {
    this.dropOrder(order, sessionId);
    order.push(sessionId);
    while (order.length > CAP) {
      const oldest: string | undefined = order.shift();
      if (oldest !== undefined) {
        drop(oldest);
      }
    }
  }

  private dropOrder(order: string[], sessionId: string): void {
    const at: number = order.indexOf(sessionId);
    if (at >= 0) {
      order.splice(at, 1);
    }
  }
}

/** 全局唯一的一份：清单对话页里各处拿到的都是它 */
export const sessionMemory: SessionMemory = new SessionMemory();
