/**
 * 「这份 docx 现在正开着」的登记表（主进程侧）。
 *
 * 为什么主进程也要有一份：导出的原子替换与编辑器的自动保存走的是两个入口，导出若把
 * 用户正在编辑的那份覆盖掉，编辑器手里还是旧内容，下一次保存就是一次冲突；更糟的是
 * 用户会以为屏幕上那份就是磁盘那份。所以导出前先问这里——命中就结构化拒绝，
 * 原文件一个字节都不动。
 *
 * 归属按 `webContents.id` 记（同一个路径可能被两个窗口同时打开）：窗口销毁时清掉
 * 它名下的全部登记，renderer 崩溃 / 重载不会把路径永久锁成「打开中」。
 * 键按同一套路径口径归一（`sameDocxPath` 的字符串口径），不需要碰文件系统。
 */
/** 路径键 → 打开它的窗口 id 集合 */
const owners = new Map<string, Set<number>>();

function keyOf(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** renderer 打开了一份文档（同一窗口重复打开只记一次） */
export function markDocxOpen(owner: number, path: string): void {
  const key = keyOf(path);
  const set = owners.get(key) ?? new Set<number>();
  set.add(owner);
  owners.set(key, set);
}

/** renderer 关掉了这份文档（窗口销毁时也会走 clearDocxOwner） */
export function markDocxClosed(owner: number, path: string): void {
  const key = keyOf(path);
  const set = owners.get(key);
  if (set === undefined) return;
  set.delete(owner);
  if (set.size === 0) owners.delete(key);
}

/** 窗口没了：它名下所有「打开中」登记一起清掉 */
export function clearDocxOwner(owner: number): void {
  for (const [key, set] of [...owners.entries()]) {
    set.delete(owner);
    if (set.size === 0) owners.delete(key);
  }
}

/**
 * 这条 `did-start-navigation` 是否意味着**旧页面的编辑器已经不在了**：
 * 主框架的非 in-place 导航（刷新 / HMR 全量重载）才算；页内 hash / pushState 不算。
 * 抽成纯函数是为了能直接测这条判据（ipc.ts 本身 import electron）。
 */
export function shouldClearOnNavigation(isInPlace: boolean, isMainFrame: boolean): boolean {
  return isMainFrame && !isInPlace;
}

/** 这份文档此刻是否开在应用内（导出 / 覆盖前的路径锁判据） */
export function isDocxOpenInApp(path: string): boolean {
  const set = owners.get(keyOf(path));
  return set !== undefined && set.size > 0;
}

/** 当前登记的全部路径（诊断 / 测试；顺序不保证） */
export function openDocxPaths(): string[] {
  return [...owners.entries()].filter(([, set]) => set.size > 0).map(([key]) => key);
}

/** 测试用：清空登记表（生产路径只有 clearDocxOwner） */
export function resetDocxOpenRegistry(): void {
  owners.clear();
}
