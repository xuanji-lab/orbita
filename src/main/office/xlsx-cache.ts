/**
 * 批写之后补公式缓存值（2026-11-14 验收 B9）——主进程侧的编排。
 *
 * 现象：`edit_office` 改 C4 89→66 后，网格里 E4（`=C4*D4`）与 E7（`=SUM(E2:E6)`）变空；
 * 渲染视图（OfficeCLI）是 660 与正确合计。字节层原因：officecli 重算后只写公式不写缓存——
 * `<c r="E4"><f>C4*D4</f></c>`，没动过的 E2/E3 仍是 `<v>597</v>`。ExcelJS 读公式格时
 * 用缓存值当显示值（与 Excel 打开时的行为一致），没有缓存就没有文字。
 *
 * 修法（选了「补写 XML」而不是「网格显示占位」）：写批次成功之后，扫工作表 XML 里
 * **有 `<f>` 没有 `<v>`** 的格，问 officecli 要它们的计算值（一次 `batch get`，officecli
 * 读公式格时会求值），把 `<v>` 插回对应 `<c>` 里，再用原子写落盘。
 * 只改动这些格、只发生在写批次之后；没有缺缓存的格时不 spawn、不写盘。
 *
 * **实做全在 formula-cache worker**（`src/main/xlsx/cache.ts`）：主进程只发起 scan /
 * 取一次值 / 发 apply，解压、扫 XML、重打包、算哈希都不在主线程（50 MB 工作簿下主线程
 * 停顿小于 200 ms）。worker 超时 / 崩溃只让这次补缓存失败，编辑本身的成功不受影响。
 *
 * 为什么不让 officecli 自己重算一遍：实测 `set` 同一个公式会写回缓存，但会让**依赖它的
 * 其它公式**再次丢缓存（链式），修完再扫一轮可能又有新的——与其多轮猜，直接按「谁缺就补谁」
 * 一次写清。数值结果之外的（字符串 / 日期格式化的结果）不补，网格那边显示 `—` 占位。
 */
import { formulaCacheWorker } from "../xlsx/cache-service.ts";
import type { FormulaCacheEngine, FormulaCellRef } from "../xlsx/cache-types.ts";

export {
  formulaCellKey,
  isNumericValue,
  MAX_CACHED_CELLS,
  type FormulaCacheApply,
  type FormulaCacheEngine,
  type FormulaCacheFingerprint,
  type FormulaCacheScan,
  type FormulaCellRef,
} from "../xlsx/cache-types.ts";

/** 一次补缓存的结论（调用方只看它，不碰 worker 细节） */
export interface FormulaCacheFillResult {
  kind: "patched" | "none" | "conflict" | "skipped" | "failed";
  patched: number;
  missing: number;
  reason?: string;
}

export interface FillFormulaCachesOptions {
  maxCells?: number;
  /** 测试注入；生产走进程内单例 worker */
  engine?: FormulaCacheEngine;
}

/**
 * 补写缺失的公式缓存值（两阶段）。
 *
 * `readValues` 由调用方给（生产是 officecli 的 get 批次；测试直接给 Map）。
 * **没有缺缓存的格时不调用 readValues、不写盘**；扫描 / 写回的指纹不一致时拒绝写回。
 * 任何异常（worker 超时、崩溃、取值失败）都落成 `kind:"failed"`，不向上抛。
 */
export async function fillMissingFormulaCaches(
  path: string,
  readValues: (cells: readonly FormulaCellRef[]) => Promise<Map<string, string>>,
  options: FillFormulaCachesOptions = {},
): Promise<FormulaCacheFillResult> {
  const engine = options.engine ?? formulaCacheWorker();
  try {
    const scan = await engine.scan(path, options.maxCells);
    if (scan.kind === "skipped") return { kind: "skipped", patched: 0, missing: 0, reason: scan.reason };
    if (scan.kind === "none") return { kind: "none", patched: 0, missing: 0 };

    const values = await readValues(scan.cells.map(({ sheet, cell }) => ({ sheet, cell })));
    if (values.size === 0) return { kind: "none", patched: 0, missing: scan.total };

    const applied = await engine.apply(path, scan.fingerprint, values, options.maxCells);
    switch (applied.kind) {
      case "patched":
        return { kind: "patched", patched: applied.patched, missing: applied.missing };
      case "none":
        return { kind: "none", patched: 0, missing: applied.missing };
      case "conflict":
        return { kind: "conflict", patched: 0, missing: scan.total, reason: applied.reason };
      case "skipped":
        return { kind: "skipped", patched: 0, missing: scan.total, reason: applied.reason };
    }
  } catch (cause) {
    return {
      kind: "failed",
      patched: 0,
      missing: 0,
      reason: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
