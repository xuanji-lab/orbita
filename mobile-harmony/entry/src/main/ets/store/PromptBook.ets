/**
 * 提示词收藏（输入台左侧那颗书签）：常用的几句自己存下来，点一下插回输入框。
 *
 * 落盘在 preferences（`orbita.prompts`）里的应用私有 JSON，进程退出后再进来还在。
 * - 最多 20 条（LRU）：再存一条就挤掉最久没存 / 没用的那条；同一个词再存一次只挪到最前，不重复占位；
 * - 空串、纯空白、超长的（`TEXT_MAX`）不入表；两端空白存的时候就去掉；
 * - 读盘失败 / 形状不对 / 版本不认识 → 当没有收藏（输入台照常可用），不弹错、不崩；
 * - 只记正文：不写日志内容（提示词可能是私事），`hilog` 只说「没读到 / 没写下去」。
 *
 * 为什么不是 SecureStore / Asset：这里没有秘密（用户自己的短句），Asset 是给设备私钥用的
 * （见 `Credentials.ets` 顶部）；preferences 是应用私有目录，`flush` 之后重启仍在。
 *
 * 读盘是懒的：第一次打开面板才 `load(context)`（对比 `SessionMemory` 在启动时读——那张表
 * 每个会话都要用，这张表多数人一次也不开）。
 */
import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0002;
const TAG: string = 'OrbitaPrompts';

const STORE_NAME: string = 'orbita.prompts';
const KEY_PROMPTS: string = 'prompts.v1';
/** 最多存几条 */
const CAP: number = 20;
/** 单条上限（字）：比对话输入上限短，收藏夹里放一整篇没人会去读 */
const TEXT_MAX: number = 2000;
/** 文件的形状版本 */
const FILE_VERSION: number = 1;

/** `save` 的三种结果（界面据此说一句，不靠布尔丢了原因） */
export const PROMPT_SAVED: string = 'saved';
export const PROMPT_DUPLICATE: string = 'duplicate';
export const PROMPT_EMPTY: string = 'empty';

interface PromptsJson {
  v: number;
  prompts: string[];
}

interface RawPrompts {
  v?: Object;
  prompts?: Object;
}

function describe(cause: Object): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

/** 一条收藏正不正常：非空、不全是空白、不超长；两端空白去掉 */
function promptOf(value: Object): string {
  if (typeof value !== 'string') {
    return '';
  }
  const text: string = (value as string).trim();
  if (text === '' || text.length > TEXT_MAX) {
    return '';
  }
  return text;
}

export class PromptBook {
  /** 最近存 / 用的在前；最多 CAP 条 */
  private prompts: string[] = [];
  private store: preferences.Preferences | null = null;
  private loaded: boolean = false;
  /** 正在读盘时第二次进来的调用等它，不各读一遍 */
  private pending: Promise<void> | null = null;

  /** 读盘；读不出来（首次安装 / KV 不可用 / 形状不对）就当没有收藏。重复调用只读第一次 */
  async load(context: common.Context): Promise<void> {
    if (this.loaded) {
      return;
    }
    if (this.pending !== null) {
      await this.pending;
      return;
    }
    const reading: Promise<void> = this.read(context);
    this.pending = reading;
    await reading;
    this.pending = null;
    this.loaded = true;
  }

  /** 当前收藏（最近存的在前）的副本：界面拿它铺列表，不直接持有内部数组 */
  list(): string[] {
    return this.prompts.slice();
  }

  /** 存一条：去过重、挪到最前、截到 CAP，然后落盘；返回 `PROMPT_*` */
  save(value: string): string {
    const text: string = promptOf(value);
    if (text === '') {
      return PROMPT_EMPTY;
    }
    const next: string[] = [text];
    let duplicate: boolean = false;
    for (let i = 0; i < this.prompts.length && next.length < CAP; i += 1) {
      if (this.prompts[i] === text) {
        duplicate = true;
        continue;
      }
      next.push(this.prompts[i]);
    }
    this.prompts = next;
    this.persist();
    return duplicate ? PROMPT_DUPLICATE : PROMPT_SAVED;
  }

  /** 删一条（按正文全等）：没有这一条就什么都不做 */
  remove(value: string): void {
    const text: string = promptOf(value);
    if (text === '') {
      return;
    }
    const next: string[] = [];
    for (let i = 0; i < this.prompts.length; i += 1) {
      if (this.prompts[i] !== text) {
        next.push(this.prompts[i]);
      }
    }
    if (next.length === this.prompts.length) {
      return;
    }
    this.prompts = next;
    this.persist();
  }

  /** 清空（清空这一下也落盘，别下次开又回来） */
  clear(): void {
    if (this.prompts.length === 0) {
      return;
    }
    this.prompts = [];
    this.persist();
  }

  // —————————————————— 内部 ——————————————————

  private async read(context: common.Context): Promise<void> {
    let text: string = '';
    try {
      const options: preferences.Options = { name: STORE_NAME };
      const store = await preferences.getPreferences(context, options);
      this.store = store;
      const saved: preferences.ValueType = await store.get(KEY_PROMPTS, '');
      if (typeof saved === 'string') {
        text = saved as string;
      }
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '提示词收藏没读到：%{public}s', describe(cause));
    }
    if (text !== '') {
      this.adopt(text);
    }
  }

  /** 读回盘上的那批：逐条判、逐条去重，坏一条只丢一条 */
  private adopt(text: string): void {
    let parsed: Object;
    try {
      parsed = JSON.parse(text) as Object;
    } catch (cause) {
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    const raw = parsed as RawPrompts;
    if (typeof raw.v !== 'number' || (raw.v as number) !== FILE_VERSION) {
      return;
    }
    if (!Array.isArray(raw.prompts)) {
      return;
    }
    const items = raw.prompts as Object[];
    const next: string[] = [];
    for (let i = 0; i < items.length && next.length < CAP; i += 1) {
      const prompt: string = promptOf(items[i]);
      if (prompt === '') {
        continue;
      }
      let seen: boolean = false;
      for (let j = 0; j < next.length; j += 1) {
        if (next[j] === prompt) {
          seen = true;
          break;
        }
      }
      if (!seen) {
        next.push(prompt);
      }
    }
    this.prompts = next;
  }

  private persist(): void {
    const store = this.store;
    if (store === null) {
      // 盘没打开（读盘失败 / 还没读完）：这次不写，内存里照常可用
      return;
    }
    const file: PromptsJson = { v: FILE_VERSION, prompts: this.prompts.slice() };
    const pending: Promise<void> = this.write(store, file);
    pending.then((): void => {
    }, (): void => {
    });
  }

  private async write(store: preferences.Preferences, file: PromptsJson): Promise<void> {
    try {
      await store.put(KEY_PROMPTS, JSON.stringify(file));
      await store.flush();
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '提示词收藏没写下去：%{public}s', describe(cause));
    }
  }
}

/** 全局唯一的一份：对话页打开面板时读它，存 / 删 / 清都走它 */
export const promptBook: PromptBook = new PromptBook();
