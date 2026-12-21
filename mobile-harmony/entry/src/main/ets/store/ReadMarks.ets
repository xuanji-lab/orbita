/**
 * 「读到哪儿」的本地记录（未读点）：`sessionId → 已读到的 updatedAt`，存在 preferences 里。
 *
 * 为什么不是 SecureStore / Asset：这里没有任何秘密（谁读到哪一条），最坏的损失是多出或少掉一枚
 * 小圆点；而 Asset 是给设备私钥用的（见 `Credentials.ets` 顶部），把非敏感数据塞进去只会让那份
 * 凭据更难查。preferences 是应用私有目录里的 KV，`flush` 之后重启仍在。
 *
 * 不碰服务端协议：电脑只给 `updatedAt`，手机自己拿它和本地记下的位置比——**这条会话的改动晚于
 * 我读到的地方 = 未读**。没有「已读位置」这个线上字段，也不需要有。
 *
 * 三条口径：
 * 1. **第一次见到的会话不当未读**：`seed` 把它的基线定成现在的 `updatedAt`。否则装上 / 升级之后
 *    历史上每一条都会被点成未读，一枚点也就不再有信息量。
 * 2. **打开即已读，且一直跟着走**：`markRead` 只前进不后退；`trackOpen` 让正在看的那条随
 *    `updatedAt` 前进——否则关掉对话时清单上会反手冒出一个「未读」，而人刚刚就在看它。
 * 3. **在跑的不点**：`updatedAt` 每一帧都在动，点上它等于每行都点。状态饼已经在说它在动。
 *
 * 落盘节奏：打开会话后尾部一直在推 `updatedAt`，`markRead` 会被连着调；攒 800 ms 写一次，
 * 不每帧 `flush`。代价是最坏丢 800 ms 内的推进（多一枚点），可以接受。
 */
import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { SessionSummary } from 'common';

const DOMAIN: number = 0x0002;
const TAG: string = 'OrbitaRead';

/** preferences 文件名与键名 */
const STORE_NAME: string = 'orbita.read';
const KEY_MARKS: string = 'marks.v1';
/** 攒多久写一次盘 */
const FLUSH_GAP_MS: number = 800;
/** 文件的形状版本（将来换格式时用它分流；现在只认 1） */
const FILE_VERSION: number = 1;
/** 会话状态：在跑 */
const STATE_RUNNING: string = 'running';

/**
 * 盘上的一条。为什么不是 `{ [id]: at }`：ArkTS 不支持索引签名，
 * 而病历式的「一个 id 一条」在 JSON 里读回来也能逐条判，坏一条只丢一条。
 */
interface ReadMarkJson {
  id: string;
  at: number;
}

/** 整份文件 */
interface MarksJson {
  v: number;
  marks: ReadMarkJson[];
}

/** `JSON.parse` 之后的对象（逐字段 `typeof` 判，不认索引签名） */
interface RawMark {
  id?: Object;
  at?: Object;
}

interface RawMarks {
  v?: Object;
  marks?: Object;
}

function objectOf(value: Object | null | undefined): RawMarks | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as RawMarks;
}

/** 一条记录：id 非空字符串、at 是非负整数；坏的返回 null */
function markOf(value: Object): ReadMarkJson | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const raw = value as RawMark;
  const id = raw.id;
  const at = raw.at;
  if (typeof id !== 'string' || id === '') {
    return null;
  }
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    return null;
  }
  const mark: ReadMarkJson = { id: id as string, at: at as number };
  return mark;
}

function describe(cause: Object): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

export class ReadMarks {
  /** sessionId → 已读到的 updatedAt */
  private marks: Map<string, number> = new Map<string, number>();
  private store: preferences.Preferences | null = null;
  private flushTimer: number = -1;
  private dirty: boolean = false;

  /**
   * 读盘。读不出来（首次安装 / 系统 KV 不可用 / 形状不对）就当全没记录：
   * 界面不会因此报错，第一份清单由 `seed` 重新定基线。
   */
  async load(context: common.Context): Promise<void> {
    try {
      const options: preferences.Options = { name: STORE_NAME };
      const store = await preferences.getPreferences(context, options);
      this.store = store;
      const saved: preferences.ValueType = await store.get(KEY_MARKS, '');
      if (typeof saved === 'string' && (saved as string) !== '') {
        this.adopt(saved as string);
      }
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '已读记录没读到：%{public}s', describe(cause));
    }
  }

  /** 读到哪儿；没有记录回 -1（与 `updatedAt` 的 0 区分开：0 是「读到最早」） */
  readAtOf(id: string): number {
    const at = this.marks.get(id);
    return at === undefined ? -1 : at;
  }

  /** 打开 / 正在看：已读位置推到 `at`（只前进不后退，旧快照不会把已读打回去） */
  markRead(id: string, at: number): void {
    if (id === '' || at < 0) {
      return;
    }
    const current = this.marks.get(id);
    if (current !== undefined && current >= at) {
      return;
    }
    this.marks.set(id, at);
    this.persist();
  }

  /**
   * 清单里第一次出现的会话：基线定成它现在的 `updatedAt`（不把历史任务一口气点成未读）。
   * 已经记过的会话不动——它的更新正是「未读」要报的东西。
   */
  seed(rows: SessionSummary[]): void {
    let added: boolean = false;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!this.marks.has(row.id)) {
        this.marks.set(row.id, row.updatedAt);
        added = true;
      }
    }
    if (added) {
      this.persist();
    }
  }

  /** 正在看的那条：已读位置跟着它现在的 `updatedAt` 走（关掉时不会反手冒出一枚未读点） */
  trackOpen(rows: SessionSummary[], openId: string): void {
    if (openId === '') {
      return;
    }
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].id === openId) {
        this.markRead(openId, rows[i].updatedAt);
        return;
      }
    }
  }

  /** 未读：改动晚于读到的地方；在跑的不算（`updatedAt` 一直在动，饼已经在说它在跑） */
  isUnread(row: SessionSummary): boolean {
    if (row.state === STATE_RUNNING) {
      return false;
    }
    const at = this.marks.get(row.id);
    if (at === undefined) {
      return false;
    }
    return row.updatedAt > at;
  }

  // ———————————————————— 盘 ————————————————————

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
    const list = file.marks;
    if (!Array.isArray(list)) {
      return;
    }
    const items = list as Object[];
    for (let i = 0; i < items.length; i += 1) {
      const mark = markOf(items[i]);
      if (mark !== null) {
        this.marks.set(mark.id, mark.at);
      }
    }
  }

  /** 攒一下再写：连续 `markRead` 只落一次盘 */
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
    this.dirty = false;
    if (store === null) {
      return;
    }
    const file: MarksJson = { v: FILE_VERSION, marks: this.snapshot() };
    try {
      await store.put(KEY_MARKS, JSON.stringify(file));
      await store.flush();
    } catch (cause) {
      // 没写下去：留着 dirty，下一次改动再试（这一轮界面不受影响）
      this.dirty = true;
      hilog.warn(DOMAIN, TAG, '已读记录没写下去：%{public}s', describe(cause));
    }
  }

  private snapshot(): ReadMarkJson[] {
    const rows: ReadMarkJson[] = [];
    this.marks.forEach((at: number, id: string): void => {
      const mark: ReadMarkJson = { id, at };
      rows.push(mark);
    });
    return rows;
  }

  private forget(pending: Promise<void>): void {
    pending.then((): void => {
    }, (): void => {
    });
  }
}
