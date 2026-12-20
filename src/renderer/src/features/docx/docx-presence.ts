/**
 * docx「打开中」的 renderer 生命周期：把 React 的挂载 / 卸载收敛成主进程登记表的
 * 开 / 关，并且**对 StrictMode 安全**。
 *
 * 为什么需要这一层（2026-12-20 独立验收）：
 * - `main.tsx` 无条件 `<StrictMode>`，dev 下 effect 会「挂载 → 卸载 → 再挂载」；
 *   如果挂载时登记、卸载时立即解除，「再挂载」那一次不再登记，最后登记表是关的——
 *   导出锁在 dev / 验收实例里完全不生效。
 * - 页面刷新 / renderer 崩溃时卸载清理根本不会跑，主进程按导航 / 进程消失兜底清
 *   （见 `main/docx/ipc.ts`），这里只负责正常卸载的那一半。
 *
 * 做法：
 * 1. 按路径维护「持有者计数 + 已声明的状态」；
 * 2. 声明真正发送前先过一条**按路径串行**的队列，开 / 关不会乱序（A 路径的
 *    present(true) 没落地时 present(false) 不会抢先）；
 * 3. 最后一个持有者释放后**延迟**再声明关闭：StrictMode 的再挂载发生在同一轮提交里，
 *    会在这个窗口内取消关闭；真实卸载 / 换标签则照常关闭。
 *
 * 这一层不碰文件，只调 `window.orbita.docx.present`（只动主进程登记表）。
 */
export interface DocxPresenceSender {
  present: (path: string, present: boolean) => Promise<unknown> | unknown;
}

export interface DocxPresenceOptions {
  /** 最后一个持有者释放后等多久再声明关闭（StrictMode 再挂载的窗口）；默认 60ms */
  releaseDelayMs?: number;
  /** 测试注入 */
  schedule?: (task: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancel?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface DocxPresence {
  /** 声明「这份开着」；返回的函数是释放（重复调用只算一次） */
  retain: (path: string) => () => void;
  /** 当前是否声明为打开（诊断 / 测试用） */
  isOpen: (path: string) => boolean;
}

interface Entry {
  holders: number;
  /** 上一次已入队的状态：true = 已声明打开，false = 已声明关闭 */
  announced: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createDocxPresence(sender: DocxPresenceSender, options: DocxPresenceOptions = {}): DocxPresence {
  const delay = options.releaseDelayMs ?? 60;
  const schedule = options.schedule ?? ((task, ms) => setTimeout(task, ms));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle));

  const entries = new Map<string, Entry>();
  /** 每条路径一条串行链：保证 present(true) / present(false) 的发送顺序 */
  const chains = new Map<string, Promise<unknown>>();

  const send = (path: string, present: boolean): void => {
    const previous = chains.get(path) ?? Promise.resolve();
    const next = previous.then(() => sender.present(path, present)).catch(() => undefined);
    chains.set(path, next);
    void next.then(() => {
      if (chains.get(path) === next) chains.delete(path);
    });
  };

  const announce = (path: string, entry: Entry, present: boolean): void => {
    if (entry.announced === present) return;
    entry.announced = present;
    send(path, present);
  };

  const retain = (path: string): (() => void) => {
    let entry = entries.get(path);
    if (entry === undefined) {
      entry = { holders: 0, announced: false, timer: null };
      entries.set(path, entry);
    }
    entry.holders += 1;
    // StrictMode 的再挂载会走到这里：取消上一轮排的关闭
    if (entry.timer !== null) {
      cancel(entry.timer);
      entry.timer = null;
    }
    announce(path, entry, true);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = entries.get(path);
      if (current === undefined) return;
      current.holders = Math.max(0, current.holders - 1);
      if (current.holders > 0) return;
      if (current.timer !== null) cancel(current.timer);
      current.timer = schedule(() => {
        const latest = entries.get(path);
        if (latest === undefined || latest.holders > 0) return;
        latest.timer = null;
        announce(path, latest, false);
        // 关掉之后没有持有者：把表项也收掉，长会话里不会随看过的文件数长大。
        // 再 retain 会新建一条（announced 从 false 开始，重新声明打开）。
        if (latest.holders === 0) entries.delete(path);
      }, delay);
    };
  };

  return {
    retain,
    isOpen: (path: string) => {
      const entry = entries.get(path);
      return entry !== undefined && entry.holders > 0;
    },
  };
}
