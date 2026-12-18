/**
 * 公式缓存补写的契约（主进程、formula-cache worker 与测试共用的那一份）。
 *
 * 为什么单独一层：扫描 / 写回必须跑在 worker 里（P0-1），但调用方（`office/service.ts`）
 * 只关心「补了几格 / 没缺 / 冲突 / 跳过」，不该 import 任何解压实现。类型与纯函数放这里，
 * 两个进程侧都只依赖它，不产生循环 import。
 */

/** 一次补缓存最多处理多少格（防病态工作簿把一次编辑拖成几分钟） */
export const MAX_CACHED_CELLS = 200;

/** 一格公式的坐标（表名 + A1 写法） */
export interface FormulaCellRef {
  sheet: string;
  cell: string;
}

/**
 * 扫描时的文件指纹。`sha256` 是内容指纹：只靠 mtime + size 会漏掉「同一毫秒、
 * 同样大小」的改写，P0-4 要求扫描到写回之间任何内容变化都拒绝写回。
 */
export interface FormulaCacheFingerprint {
  size: number;
  mtimeMs: number;
  sha256: string;
}

/** 扫描结论：缺哪些格（最多 maxCells 个）、总共缺多少、以及当时的文件指纹 */
export type FormulaCacheScan =
  | { kind: "missing"; cells: FormulaCellRef[]; total: number; fingerprint: FormulaCacheFingerprint }
  | { kind: "none" }
  /** 不是 zip / 超出 ZIP 预算 / 结构不支持：公式缓存是可选项，安静跳过 */
  | { kind: "skipped"; reason: string };

/** 写回结论：补上了几格，或为什么没写 */
export type FormulaCacheApply =
  | { kind: "patched"; patched: number; missing: number }
  | { kind: "none"; missing: number }
  | { kind: "conflict"; reason: string }
  | { kind: "skipped"; reason: string };

/**
 * 扫描 + 写回的执行体。生产实现是 worker（`cache-service.ts`）；测试也用它注入
 * 直接实现（`cache.ts`）来钉行为，不必每次都起线程。
 */
export interface FormulaCacheEngine {
  scan(path: string, maxCells?: number): Promise<FormulaCacheScan>;
  apply(
    path: string,
    fingerprint: FormulaCacheFingerprint,
    values: ReadonlyMap<string, string>,
    maxCells?: number,
  ): Promise<FormulaCacheApply>;
}

/** 数值文本才写进 `<v>`（字符串 / 日期结果让网格走占位，避免写错类型） */
export function isNumericValue(text: string): boolean {
  return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(text.trim());
}

/** 测试与调用方的键（sheet + 格） */
export function formulaCellKey(sheet: string, cell: string): string {
  return `${sheet}\u0000${cell}`;
}
