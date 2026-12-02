/**
 * 改动对照（PdfDiffReview）的纯逻辑：什么时候要重做「备份改前 PDF + 重编出改后 PDF」。
 *
 * 独立成模块的理由同 editor-collab.ts：组件连着 IPC，`node --test` 加载不了。
 */

/**
 * 「备份 + 重编」这一步的键：**只看文件，不看是哪一块**。
 *
 * 备份拿的是盘上「当前项目 PDF」，重编会把它换成改后版。按块重做时，切到第二块会把第一次
 * 重编出来的**改后** PDF 再备份一次当「改前」——左右两版成了同一版，红色永远搜不到
 * （2026-12 Mac 验收，8 块满载时看到）；每切一块还要再等一次编译，面板整块闪空。
 * 同一轮的各块都在同一份改前 / 改后 PDF 里，换块只换两版的查询。
 */
export function diffPrepKey(ctx: { path: string }, _hunk: { id: string }): string {
  return ctx.path;
}
