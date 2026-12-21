/**
 * 「切到另一个标签」的统一闸门 —— 纯模块（无 React、无 IPC），`node --test` 直接可测。
 *
 * 为什么要有它：切走会让 DocxView / TexEditorPane 卸载，而它们的未保存内容只在内存里。
 * 切换前的两道闸有**先后与成败**：
 * 1. 当前 docx 先落盘（引擎把字收在文档模型里，卸载时只能 clearTimeout）；
 * 2. 再让 .tex 编辑器把脏改动存掉（盘上被外部改过时 flush 会返回 conflict）；
 * 两道都成功才允许 `apply`——建 / 复用新标签并 `setActivePath`。
 *
 * 2026-12 验收的 F1 就是闸门被绕开的形态：`openFile` 把「建标签 + 切过去」塞进 prepare，
 * prepare 里又调了只做 .tex 异步闸的 switchTo，而闸门函数自己随后**无条件**
 * `setActivePath`——.tex 的 flush 还没回来标签就切走了，CodeMirror 卸载，输入框里的字
 * 磁盘与 DOM 都没有了（main.tex 输入 TEXGATE1 → chmod 444 → 点 grid.xlsx，522 ms 内）。
 *
 * 所以规矩只有一条：**谁能改 activePath，谁就必须先 await 这个函数，`apply` 也只在这里
 * 被调用**。调用方不得「先 prepare / 先 setActivePath 再补一道闸」。
 */
export type SwitchGateResult =
  | { kind: "switched" }
  /** docx 没落盘（保真闸门 / 冲突 / 写盘失败）：提示由 docx 视图自己挂 */
  | { kind: "docx-blocked" }
  /** .tex 脏改动没能存掉：调用方提示「先处理冲突再切」 */
  | { kind: "tex-blocked"; outcome: "conflict" | "error" };

export interface SwitchGateInput {
  /** docx 的离场落盘：没有登记 / 不脏时 resolve `{ ok: true }` */
  flushDocx: () => Promise<{ ok: boolean }>;
  /** .tex 编辑器把手；没有编辑器（不是源码标签 / 已经卸载）时省略 */
  tex?: {
    isDirty: () => boolean;
    flush: () => Promise<"clean" | "saved" | "conflict" | "error">;
  };
  /** 两道闸都过了才执行：建 / 复用新标签 + setActivePath */
  apply: () => void;
}

/**
 * 依次等待两道闸，只有都成功才 `apply`。任一失败就**原地不动**（不 prepare、不切
 * `activePath`），当前文档 / 未保存状态 / 内存文本都保留。
 *
 * 不轮询、不 sleep：成败只认 flush 自己的结局（docx 的 `ok`、.tex 的 `FlushOutcome`）。
 */
export async function runSwitchGate(input: SwitchGateInput): Promise<SwitchGateResult> {
  const docx = await input.flushDocx();
  if (!docx.ok) return { kind: "docx-blocked" };
  const tex = input.tex;
  if (tex !== undefined && tex.isDirty()) {
    const outcome = await tex.flush();
    if (outcome !== "clean" && outcome !== "saved") return { kind: "tex-blocked", outcome };
  }
  input.apply();
  return { kind: "switched" };
}
