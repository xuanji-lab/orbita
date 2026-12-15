/**
 * docx 盘上监听的**生命周期**：一次 mount 开一次 watch，卸载时收掉它。
 *
 * 竞态（2026-12-15 定位）：`api.docx.watch` 是 invoke，主进程 handler 里要先 await
 * 白名单（`resolveFileRoots`）与 realpath 才把条目登记进 `DocxWatchers`。旧实现
 * `void api.docx.watch(...)` 不等它，cleanup 紧接着 `api.docx.unwatch(...)`：这条
 * unwatch 在条目还不存在时到达，`entries.get(key)` 拿到 undefined 直接返回，什么都没删；
 * 随后 watch 落地登记——于是每卸载一次就漏一个**永远不会收**的 watcher（且每 1.5 s
 * 读一遍文件）。React StrictMode 的双 mount 必然触发一次；生产里快速开关标签也会。
 * watchId 只能保证「旧 mount 的 unwatch 不拆新 mount」，管不了「unwatch 早于 watch」。
 *
 * 所以收监听必须排在**本次** watch 落地之后；本次 watch 失败也要发一次 unwatch
 * （主进程可能已经登记完、在后续步骤才抛错——宁可多一条空 unwatch，不能漏）。
 * 这个模块不碰 React / electron，`node --test` 直接用 deferred promise 测时序。
 */

export interface DocxWatchHandle {
  /** 这一次 mount 的监听 id；旧 mount 的 unwatch 靠它不误拆新 mount */
  readonly watchId: string;
  /**
   * 收掉这一次监听。**可以立刻调用**（哪怕 watch 还在途）：它会等 watch 有了结果
   * 之后再发 unwatch。重复调用共用同一个 promise，只发一次 unwatch。
   */
  dispose: () => Promise<void>;
}

export interface DocxWatchLifecycleOptions {
  /** 测试注入固定 id；默认每次 mount 一个 uuid */
  watchId?: string;
  watch: (watchId: string) => Promise<void>;
  unwatch: (watchId: string) => Promise<void>;
}

export function startDocxWatch(options: DocxWatchLifecycleOptions): DocxWatchHandle {
  const watchId = options.watchId ?? crypto.randomUUID();
  /** watch 的结局（成功 / 失败都算有结果）：dispose 等的是它，而不是「成功」 */
  const registered = (async (): Promise<void> => {
    try {
      await options.watch(watchId);
    } catch {
      // 注册失败（白名单、不是 docx、窗口已经没了）：主进程可能什么都没登记。
      // dispose 仍会发一次 unwatch，由主进程按「没有这一条」忽略。
    }
  })();

  let disposed: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    disposed ??= registered.then(async () => {
      try {
        await options.unwatch(watchId);
      } catch {
        // 窗口 / 通道已经没了：没有可收的监听
      }
    });
    return disposed;
  };

  return { watchId, dispose };
}
