/**
 * 同路径串行（docx 保存 / 导出共用一把锁）。
 *
 * 自动保存与 Ctrl+S 可能同时在途，导出的原子替换也可能撞上同一份文件；两条 rename
 * 交叉会让后写的输掉。按 realpath 排一条队列，后来的等前一个写完再判 hash。
 * Windows 上同一路径的盘符 / 目录大小写可能不同形，键统一小写。
 */
const pathQueues = new Map<string, Promise<unknown>>();

function keyOf(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

/** 用 `path` 的队列串行执行 `task`；前一条失败不拦住后一条 */
export function withDocxPathLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = keyOf(path);
  const previous = pathQueues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tail = next.catch(() => undefined);
  pathQueues.set(key, tail);
  void tail.then(() => {
    if (pathQueues.get(key) === tail) pathQueues.delete(key);
  });
  return next;
}
