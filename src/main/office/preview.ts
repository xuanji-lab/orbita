/**
 * `office:render` 的出口闸门 —— **纯模块**（不 import electron，`node --test` 直接加载）：
 * 先把 OfficeCLI 的 HTML 过一遍体积上限与离线净化，再决定它能不能进 renderer。
 *
 * 两件事都只回事实 / 原因码，句子由 renderer 按界面语言拼：
 *   - 体积：按 **UTF-8 原始字节**算（`Buffer.byteLength`），上限见共享常量；
 *   - 安全：净化后仍有网络引用就拒绝（`preview-unsafe`），不把 HTML 悄悄发进 iframe。
 *
 * 上限判断放在净化**之前**：OfficeCLI 的输出是先读进主进程的，净化再省内存也来不及；
 * 超过上限的文档连净化都不做，直接降级。
 */
import {
  OFFICE_HTML_MAX_BYTES,
  type OfficeRenderResult,
} from "../../shared/office.ts";
import { sanitizeOfficeHtml } from "../../shared/office-html.ts";

const BYTES_PER_MEGABYTE = 1024 * 1024;

/** 渲染结果 → 可以送进 renderer 的结果（大小 / 安全两道闸） */
export function prepareOfficePreview(rendered: OfficeRenderResult): OfficeRenderResult {
  if (rendered.kind !== "html") return rendered;
  const limitMegabytes = Math.round(OFFICE_HTML_MAX_BYTES / BYTES_PER_MEGABYTE);
  const bytes = Buffer.byteLength(rendered.html, "utf8");
  if (bytes > OFFICE_HTML_MAX_BYTES) {
    return {
      kind: "unavailable",
      failure: {
        code: "html-too-large",
        // 刚超一点也要说成「9 MB 超过 8 MB」，不能四舍五入成「8 MB 超过 8 MB」
        megabytes: Math.max(limitMegabytes + 1, Math.ceil(bytes / BYTES_PER_MEGABYTE)),
        limitMegabytes,
      },
    };
  }
  const sanitized = sanitizeOfficeHtml(rendered.html);
  if (sanitized.networkReferences > 0) {
    return { kind: "unavailable", failure: { code: "preview-unsafe", references: sanitized.networkReferences } };
  }
  // 净化可能把文档变大（属性值补引号：`<b a=b>` → `<b a="b">`，8 MB 的输入能变成 10 MB+），
  // 所以**净化后必须再量一次字节**，否则超限的 srcdoc 还是能进 renderer。
  const sanitizedBytes = Buffer.byteLength(sanitized.html, "utf8");
  if (sanitizedBytes > OFFICE_HTML_MAX_BYTES) {
    return {
      kind: "unavailable",
      failure: {
        code: "html-too-large",
        megabytes: Math.max(limitMegabytes + 1, Math.ceil(sanitizedBytes / BYTES_PER_MEGABYTE)),
        limitMegabytes,
      },
    };
  }
  return { ...rendered, html: sanitized.html };
}
