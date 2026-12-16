/**
 * Word 持续编辑时的文档历史收缩 —— 纯模块（无 React、无 IPC），`node --test` 直接可测。
 *
 * 为什么需要它：folio 的 `useDocumentHistory` 每 push 一条就把**整份 Document 模型**
 * 留在 undo 栈里（8,000 段样本一条约 14 MB），0.30.0 的默认上限是 100 条，且公开的
 * `DocxEditorRef` 没有 clear / trim 入口。持续共改 3 分钟 JS 堆从约 76 MB 涨到 1.46 GB，
 * 界面开始卡死（issue 的实测样本）。
 *
 * 按仓规给 folio 打了最小 patch（`patches/README.md`）：
 *  - `DocxEditorProps.historyMaxEntries`：编辑期的历史条数上限（本仓传 `DOCX_HISTORY_LIMIT`）；
 *  - `DocxEditorRef.trimHistory(keep)` / `getHistoryStats()`：只淘汰旧条目——不 reset、
 *    不 reload、不碰当前文档 / 选区 / 修订 / 未保存改动。
 *
 * 本模块只决定「什么时候收、收到几条」，执行由 `DocxView` 注入：
 *  - 保存**成功且已经干净** → 收缩到 `DOCX_HISTORY_SAVED_LIMIT`；
 *  - 保存失败 / 冲突 / 被保真闸门拦下 / 保存期间又改了 → 一条不动（那一段历史正是
 *    用户可能要回退的，见断言 P0-5）；
 *  - 空闲（`DOCX_HISTORY_IDLE_MS` 内没有文档改动）且没有待存改动 → 收到同一档。
 *    有未保存改动时空闲不收：等它落盘，避免用户刚想撤销就发现回不去（P0-3 / P0-5）。
 *
 * 上限取值按内存目标定：8,000 段样本一条约 14 MB，编辑期 10 条 ≈ 140 MB（断言 P0-2 的
 * 200 MB 以内），停手并保存后收到 3 条 ≈ 42 MB。Agent 写入与用户输入走同一个引擎历史，
 * 所以同一个上限同时约束两者。
 */

/** 编辑期的历史条数上限（`DocxEditor` 的 historyMaxEntries） */
export const DOCX_HISTORY_LIMIT = 10;
/** 保存成功 / 空闲之后保留的条数（近期 undo/redo 仍可用） */
export const DOCX_HISTORY_SAVED_LIMIT = 3;
/** 多久没有文档改动算「空闲」（毫秒） */
export const DOCX_HISTORY_IDLE_MS = 6000;

/** 收缩器要接的几个引擎事实（`DocxView` 注入；测试里注入一份假的） */
export interface DocxHistoryHost {
  /** 只淘汰旧条目（folio 的 trimHistory）；0 = 只留当前状态 */
  trim: (keep: number) => void;
  /** 现在 undo 栈里有多少条（取不到就是 0） */
  undoCount: () => number;
  /** 有没有没落盘的改动 */
  pending: () => boolean;
  /** 单调时钟（毫秒），测试注入固定值 */
  now: () => number;
}

export interface DocxHistoryTrim {
  /** 文档变了一次：空闲计时从这里重新起算 */
  noteEdit: () => void;
  /** 一次保存结束：成功且已经干净才收缩；返回这次是否真的淘汰了条目 */
  afterSave: (outcome: { ok: boolean }) => boolean;
  /** 定时调用：空闲够久且没有待存改动就收缩；返回这次是否真的淘汰了条目 */
  pollIdle: () => boolean;
}

export function createDocxHistoryTrim(host: DocxHistoryHost): DocxHistoryTrim {
  let lastEditAt = host.now();

  /** 只在确实超过目标条数时才调 trim（避免每次保存都触发一次 emit / 重渲染） */
  const trimTo = (keep: number): boolean => {
    if (host.undoCount() <= keep) return false;
    host.trim(keep);
    return true;
  };

  return {
    noteEdit: () => {
      lastEditAt = host.now();
    },
    afterSave: (outcome) => {
      if (!outcome.ok) return false;
      // 保存期间又改了：落盘的是改动发生前那一版，待存历史还可能要回退
      if (host.pending()) return false;
      return trimTo(DOCX_HISTORY_SAVED_LIMIT);
    },
    pollIdle: () => {
      if (host.pending()) return false;
      if (host.now() - lastEditAt < DOCX_HISTORY_IDLE_MS) return false;
      return trimTo(DOCX_HISTORY_SAVED_LIMIT);
    },
  };
}
