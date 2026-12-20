/**
 * 文档面板导出的失败文案。
 *
 * `doc:export-doc` 抛上来的 message 会被 Electron 包一层
 * `Error invoking remote method 'doc:export-doc': Error: …`，所以**必须在
 * `ipcErrorText` 剥掉包装之后**再比原因码——直接比 `cause.message` 的前缀永远不命中
 * （2026-12-20 独立验收抓到的死代码）。原因码只有主进程给的 `docx-invalid:<reason>`，
 * 其余错误照旧原样展示。
 */
import { ipcErrorText } from "../../utils/ipc-error.ts";

export function docExportErrorMessage(cause: unknown, invalidDocx: string): string {
  const text = ipcErrorText(cause);
  return text.startsWith("docx-invalid:") ? invalidDocx : text;
}
