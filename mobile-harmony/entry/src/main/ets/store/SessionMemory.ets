/**
 * 每条会话的界面记忆：输入草稿 + 聊天阅读位置。
 *
 * 为什么是模块级单例、不挂在组件上：单栏 push 一次对话页就换一个 `ChatScreen` 实例（回清单再进来是新的），
 * 状态挂在实例里等于「一返回就没了」；平板双栏又是同一个实例换 props。两种形态共用同一张表最省事。
 *
 * 落盘（2026-12-09 起）：preferences（`orbita.memory`）里的应用私有 JSON，进程退出后再进来还在。
 * - 读接口保持同步（`draftOf` / `posOf`），界面照旧（`ui/ChatScreen.ets` 不用改取值时机）；
 * - 启动时由 `pages/Index.ets` 先 `load(context)`，读到之前读接口返回空，读到之后再重放一次界面；
 * - 写接口也保持同步（`setDraft` / `setPos`），内部攒 500 ms 落一次盘——每敲一字都写盘既伤盘又卡；
 * - 回后台（`EntryAbility.onBackground` → 页面）调 `save()` 立刻落一次，进程被系统回收也不丢最后几笔。
 *
 * 为什么不用 Asset：这里没有秘密（草稿与滚动位置），Asset 是给设备私钥用的（见 `Credentials.ets`）；
 * preferences 是应用私有目录，`flush` 之后重启仍在，最坏的损失只是丢一份草稿。
 *
 * 坏数据口径：形状不对 / 版本不认识 / 某一条字段不对 → 那一条不认（整份读不出来就当全空），
 * 界面不会因此报错；将来换格式靠 `v` 分流。
 *
 * 容量：各留最近碰过的 20 条（LRU），手机上的会话清单本来也只显示尾部一批；超出丢最久没碰的，
 * 不无限长。Map 里空串草稿直接删掉，别拿空值占一个名额。
 */
import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0002;
const TAG: string = 'OrbitaMemory';

/** preferences 文件名与键名 */
const STORE_NAME: string = 'orbita.memory';
const KEY_MEMORY: string = 'memory.v1';
/** 每个 Map 最多记多少条会话（LRU） */
const CAP: number = 20;
/** 攒多久写一次盘（连续输入 / 滚动只落一次） */
const FLUSH_GAP_MS: number = 500;
/** 文件的形状版本（将来换格式时用它分流；现在只认 1） */
const FILE_VERSION: number = 1;

/** 一条阅读位置 */
export interface ReadPos {
  /** 滚动偏移（vp）；-1 = 停在那时的底部（回来直接滚到底，不拿旧偏移去贴新内容） */
  y: number;
  /** 记下这一刻尾部有几条 */
  count: number;
  /** 记下这一刻最后一条的 id（尾部换过窗口时靠它判断能不能恢复） */
  lastId: string;
}

/** 盘上的一条草稿 */
interface DraftJson {
  id: string;
  text: string;
}

/** 盘上的一条阅读位置 */
interface PosJson {
  id: string;
  y: number;
  count: number;
  lastId: string;
}

/** 整份文件 */
interface MemoryJson {
  v: number;
  drafts: DraftJson[];
  positions: PosJson[];
}

/** `JSON.parse` 之后的对象（逐字段 `typeof` 判，不认索引签名） */
interface RawDraft {
  id?: Object;
  text?: Object;
}

interface RawPos {
  id?: Object;
  y?: Object;
  count?: Object;
  lastId?: Object;
}

interface RawMemory {
  v?: Object;
  drafts?: Object;
  positions?: Object;
}

function objectOf(value: Object | null | undefined): RawMemory | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as RawMemory;
}

function describe(cause: Object): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

/** 一条草稿：id 非空、text 非空字符串；坏的返回 null */
function draftOfJson(value: Object): DraftJson | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const raw = value as RawDraft;
  const id = raw.id;
  const text = raw.text;
  if (typeof id !== 'string' || (id as string) === '') {
    return null;
  }
  if (typeof text !== 'string' || (text as string) === '') {
    return null;
  }
  const draft: DraftJson = { id: id as string, text: text as string };
  return draft;
}

/**
 * 一条阅读位置：y 是 -1 或 >= -1 的有限数（写侧 `yOffset` 会带小数，读出时取整），
 * count 非负整数，lastId 字串（可以是空串）；坏的返回 null。
 */
function posOfJson(value: Object): PosJson | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const raw = value as RawPos;
  const id = raw.id;
  const y = raw.y;
  const count = raw.count;
  const lastId = raw.lastId;
  if (typeof id !== 'string' || (id as string) === '') {
    return null;
  }
  if (typeof y !== 'number' || !Number.isFinite(y as number) || (y as number) < -1) {
    return null;
  }
  if (typeof count !== 'number' || !Number.isSafeInteger(count as number) || (count as number) < 0) {
    return null;
  }
  if (typeof lastId !== 'string') {
    return null;
  }
  const pos: PosJson = {
    id: id as string,
    y: Math.round(y as number),
    count: count as number,
    lastId: lastId as string,
  };
  return pos;
}

/** 一份全局共享的界面记忆（草稿 + 阅读位置） */
export class SessionMemory {
  private drafts: Map<string, string> = new Map<string, string>();
  private draftOrder: string[] = [];
  private positions: Map<string, ReadPos> = new Map<string, ReadPos>();
  private positionOrder: string[] = [];
  private store: preferences.Preferences | null = null;
  private flushTimer: number = -1;
  private dirty: boolean = false;
  private loaded: boolean = false;
  /** 读盘完成时要通知的界面（对话页可能比读盘先建出来） */
  private readyListeners: (() => void)[] = [];

  // —————————————————— 盘 ——————————————————

  /**
   * 读盘。读不出来（首次安装 / 系统 KV 不可用 / 形状不对）就当全没记录：
   * 界面不会因此报错，草稿与阅读位置只是没有而已。
   * 重复调用只读第一次。
   */
  async load(context: common.Context): Promise<void> {
    if (this.loaded) {
      return;
    }
    let text: string = '';
    try {
      const options: preferences.Options = { name: STORE_NAME };
      const store = await preferences.getPreferences(context, options);
      this.store = store;
      const saved: preferences.ValueType = await store.get(KEY_MEMORY, '');
      if (typeof saved === 'string') {
        text = saved as string;
      }
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '界面记忆没读到：%{public}s', describe(cause));
    }
    if (text !== '') {
      this.adopt(text);
    }
    this.trim(this.draftOrder, (id: string): void => {
      this.drafts.delete(id);
    });
    this.trim(this.positionOrder, (id: string): void => {
      this.positions.delete(id);
    });
    if (this.dirty) {
      // 读盘前已经写过（用户在几毫秒里就开始打字）：那一次没盘可写，读完补一次
      this.persist();
    }
    this.loaded = true;
    const listeners = this.readyListeners.slice();
    this.readyListeners = [];
    for (let i = 0; i < listeners.length; i += 1) {
      try {
        listeners[i]();
      } catch (cause) {
        hilog.warn(DOMAIN, TAG, '读盘回调出错：%{public}s', describe(cause));
      }
    }
  }

  /** 读盘完成时回调一次；已经读完就立刻回调（对话页用来补上比读盘早到的那一次绑定） */
  onLoaded(callback: () => void): void {
    if (this.loaded) {
      callback();
      return;
    }
    this.readyListeners.push(callback);
  }

  /** 立刻落一次盘（回后台 / 退出前）；没有改动就什么都不做 */
  async save(): Promise<void> {
    if (this.flushTimer !== -1) {
      clearTimeout(this.flushTimer);
      this.flushTimer = -1;
    }
    await this.flush();
  }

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
      if (this.drafts.delete(sessionId)) {
        this.dropOrder(this.draftOrder, sessionId);
        this.persist();
      }
      return;
    }
    const current: string | undefined = this.drafts.get(sessionId);
    if (current !== undefined && current === text) {
      return;
    }
    this.drafts.set(sessionId, text);
    this.touch(this.draftOrder, sessionId, (id: string): void => {
      this.drafts.delete(id);
    });
    this.persist();
  }

  /** 那句已经发出去了：清掉这条会话的草稿 */
  clearDraft(sessionId: string): void {
    if (sessionId === '') {
      return;
    }
    if (this.drafts.delete(sessionId)) {
      this.dropOrder(this.draftOrder, sessionId);
      this.persist();
    }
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
    const current: ReadPos | undefined = this.positions.get(sessionId);
    if (current !== undefined && current.y === y && current.count === count && current.lastId === lastId) {
      return;
    }
    const pos: ReadPos = { y: y, count: count, lastId: lastId };
    this.positions.set(sessionId, pos);
    this.touch(this.positionOrder, sessionId, (id: string): void => {
      this.positions.delete(id);
    });
    this.persist();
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

  /** 超出 CAP 时丢掉最旧的几条（读盘合并后可能比 CAP 多一条） */
  private trim(order: string[], drop: (id: string) => void): void {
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

  // —————————————————— 内部：盘 ——————————————————

  /** 把盘上那份并进内存：同一条已经有的（读盘前就写过）不覆盖，避免把新输入盖回旧值 */
  private adopt(text: string): void {
    let parsed: Object;
    try {
      parsed = JSON.parse(text) as Object;
    } catch (cause) {
      return;
    }
    const file = objectOf(parsed);
    if (file === null) {
      return;
    }
    const version = file.v;
    if (typeof version !== 'number' || (version as number) !== FILE_VERSION) {
      return;
    }
    const draftList = file.drafts;
    if (Array.isArray(draftList)) {
      const items = draftList as Object[];
      const from: number = items.length > CAP ? items.length - CAP : 0;
      for (let i = from; i < items.length; i += 1) {
        const draft = draftOfJson(items[i]);
        if (draft === null || this.drafts.has(draft.id)) {
          continue;
        }
        this.drafts.set(draft.id, draft.text);
        this.draftOrder.push(draft.id);
      }
    }
    const posList = file.positions;
    if (Array.isArray(posList)) {
      const items = posList as Object[];
      const from: number = items.length > CAP ? items.length - CAP : 0;
      for (let i = from; i < items.length; i += 1) {
        const row = posOfJson(items[i]);
        if (row === null || this.positions.has(row.id)) {
          continue;
        }
        const pos: ReadPos = { y: row.y, count: row.count, lastId: row.lastId };
        this.positions.set(row.id, pos);
        this.positionOrder.push(row.id);
      }
    }
  }

  /** 攒一下再写：连续输入 / 滚动只落一次盘 */
  private persist(): void {
    this.dirty = true;
    if (this.flushTimer !== -1) {
      return;
    }
    this.flushTimer = setTimeout((): void => {
      this.flushTimer = -1;
      this.forget(this.flush());
    }, FLUSH_GAP_MS);
  }

  private async flush(): Promise<void> {
    if (!this.dirty) {
      return;
    }
    const store = this.store;
    if (store === null) {
      // 盘没打开（读盘失败）：这次不写，等下次读盘/重开；内存里的记忆照常可用
      return;
    }
    this.dirty = false;
    const file: MemoryJson = { v: FILE_VERSION, drafts: this.draftSnapshot(), positions: this.posSnapshot() };
    try {
      await store.put(KEY_MEMORY, JSON.stringify(file));
      await store.flush();
    } catch (cause) {
      // 没写下去：留着 dirty，下一次改动再试（这一轮界面不受影响）
      this.dirty = true;
      hilog.warn(DOMAIN, TAG, '界面记忆没写下去：%{public}s', describe(cause));
    }
  }

  /** 按 LRU 顺序写（最旧的在前）：读回来时按同一顺序重建，丢最旧的口径不变 */
  private draftSnapshot(): DraftJson[] {
    const rows: DraftJson[] = [];
    for (let i = 0; i < this.draftOrder.length; i += 1) {
      const text: string | undefined = this.drafts.get(this.draftOrder[i]);
      if (text !== undefined && text !== '') {
        const row: DraftJson = { id: this.draftOrder[i], text: text };
        rows.push(row);
      }
    }
    return rows;
  }

  private posSnapshot(): PosJson[] {
    const rows: PosJson[] = [];
    for (let i = 0; i < this.positionOrder.length; i += 1) {
      const pos: ReadPos | undefined = this.positions.get(this.positionOrder[i]);
      if (pos !== undefined) {
        const row: PosJson = { id: this.positionOrder[i], y: pos.y, count: pos.count, lastId: pos.lastId };
        rows.push(row);
      }
    }
    return rows;
  }

  private forget(pending: Promise<void>): void {
    pending.then((): void => {
    }, (): void => {
    });
  }
}

/** 全局唯一的一份：清单对话页里各处拿到的都是它 */
export const sessionMemory: SessionMemory = new SessionMemory();
