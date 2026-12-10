/**
 * 最近搜索词（搜索页空输入时列出来，点一下即搜）。
 *
 * 落盘在 preferences（`orbita.search`）里的应用私有 JSON，进程退出后再进来还在。
 * - 最多 5 条，LRU：同一个词再搜一次就挪到最前，多的从尾部丢；
 * - `list()` 按「最近搜过的在前」返回，界面直接铺；
 * - 空串、纯空白不入表；同一个词只留一条（不区分大小写）；
 * - 不写日志正文：`hilog` 只说「没读到 / 没写下去」，不带查询词（搜索词可能包含隐私）。
 *
 * 读盘失败就当没有历史（搜索照常可用），写盘失败下次再试，不影响当前这一屏。
 */
import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0002;
const TAG: string = 'OrbitaRecentSearch';

const STORE_NAME: string = 'orbita.search';
const KEY_RECENT: string = 'recent.v1';
/** 最多记几个搜索词 */
const CAP: number = 5;
/** 查询词上限（与契约 `MOBILE_LIMITS.searchQuery` 同口径，太长的不入表） */
const TERM_MAX: number = 64;
/** 文件的形状版本 */
const FILE_VERSION: number = 1;

interface RecentJson {
  v: number;
  terms: string[];
}

interface RawRecent {
  v?: Object;
  terms?: Object;
}

function describe(cause: Object): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

/** 一个词正不正常：非空、不全是空白、不超长（不在这里 trim 掉两端以外的东西） */
function termOf(value: Object): string {
  if (typeof value !== 'string') {
    return '';
  }
  const text: string = (value as string).trim();
  if (text === '' || text.length > TERM_MAX) {
    return '';
  }
  return text;
}

export class RecentSearch {
  /** 最近搜过的在前；最多 CAP 条 */
  private terms: string[] = [];
  private store: preferences.Preferences | null = null;
  private loaded: boolean = false;

  /** 读盘；读不出来（首次安装 / KV 不可用 / 形状不对）就当没有历史。重复调用只读第一次 */
  async load(context: common.Context): Promise<void> {
    if (this.loaded) {
      return;
    }
    let text: string = '';
    try {
      const options: preferences.Options = { name: STORE_NAME };
      const store = await preferences.getPreferences(context, options);
      this.store = store;
      const saved: preferences.ValueType = await store.get(KEY_RECENT, '');
      if (typeof saved === 'string') {
        text = saved as string;
      }
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '最近搜索没读到：%{public}s', describe(cause));
    }
    if (text !== '') {
      this.adopt(text);
    }
    this.loaded = true;
  }

  /** 当前历史（最近搜过的在前）的副本：界面拿它铺列表，不直接持有内部数组 */
  list(): string[] {
    return this.terms.slice();
  }

  /** 记一个词：去过重、挪到最前、截到 CAP，然后落盘 */
  record(value: string): void {
    const term: string = termOf(value);
    if (term === '') {
      return;
    }
    const lower: string = term.toLowerCase();
    const next: string[] = [term];
    for (let i = 0; i < this.terms.length && next.length < CAP; i++) {
      if (this.terms[i].toLowerCase() !== lower) {
        next.push(this.terms[i]);
      }
    }
    this.terms = next;
    this.persist();
  }

  /** 清空历史（清空这一下也落盘，别下次开又回来） */
  clear(): void {
    if (this.terms.length === 0) {
      return;
    }
    this.terms = [];
    this.persist();
  }

  // —————————————————— 内部 ——————————————————

  private adopt(text: string): void {
    const prior: string[] = this.terms.slice();
    let parsed: Object;
    try {
      parsed = JSON.parse(text) as Object;
    } catch (cause) {
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    const raw = parsed as RawRecent;
    if (typeof raw.v !== 'number' || (raw.v as number) !== FILE_VERSION) {
      return;
    }
    if (!Array.isArray(raw.terms)) {
      return;
    }
    const items = raw.terms as Object[];
    const next: string[] = [];
    for (let i = 0; i < items.length && next.length < CAP; i++) {
      const term: string = termOf(items[i]);
      if (term === '') {
        continue;
      }
      const lower: string = term.toLowerCase();
      let seen: boolean = false;
      for (let j = 0; j < next.length; j++) {
        if (next[j].toLowerCase() === lower) {
          seen = true;
          break;
        }
      }
      if (!seen) {
        next.push(term);
      }
    }
    // 读盘前已经搜过的（极早的一次）：排在盘上那批后面补进来，不拿旧盘盖掉
    for (let i = 0; i < prior.length && next.length < CAP; i++) {
      const lower: string = prior[i].toLowerCase();
      let seen: boolean = false;
      for (let j = 0; j < next.length; j++) {
        if (next[j].toLowerCase() === lower) {
          seen = true;
          break;
        }
      }
      if (!seen) {
        next.push(prior[i]);
      }
    }
    this.terms = next;
  }
  private persist(): void {
    const store = this.store;
    if (store === null) {
      // 盘没打开（读盘失败 / 还没读完）：这次不写，内存里照常可用
      return;
    }
    const file: RecentJson = { v: FILE_VERSION, terms: this.terms.slice() };
    this.flush(store, file);
  }

  /** 落一次盘（调用方不等；失败只留日志，下次改动再试） */
  private flush(store: preferences.Preferences, file: RecentJson): void {
    const pending: Promise<void> = this.write(store, file);
    pending.then((): void => {
    }, (): void => {
    });
  }

  private async write(store: preferences.Preferences, file: RecentJson): Promise<void> {
    try {
      await store.put(KEY_RECENT, JSON.stringify(file));
      await store.flush();
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '最近搜索没写下去：%{public}s', describe(cause));
    }
  }
}

/** 全局唯一的一份：搜索页与根页面拿到的都是它 */
export const recentSearch: RecentSearch = new RecentSearch();
