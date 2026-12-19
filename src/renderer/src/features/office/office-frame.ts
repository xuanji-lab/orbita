/**
 * Office 预览的纯函数半边（可被 `node --test` 直接加载）。
 *
 * **为什么要改 HTML**：`view html` 的输出是「能自己动的网页」——内联脚本
 * （切工作表、缩放幻灯片）、`onclick=` 属性、PPT 里嵌的 importmap（three.js 走 CDN）。
 * 主进程已经在 `office:render` 出口做过一遍离线净化（`shared/office-html.ts`）；这里
 * 再走同一份实现，是因为 iframe 是本仓唯一执行外来文档的地方，**两道闸都是真的闸**：
 *   1. 删脚本 / iframe / object / embed / meta refresh 与 `on*=` 属性；
 *   2. 只留 `#片段` 与 `data:` 的 URL，CSS 里删 `@import` 与非 data: 的 `url()`；
 *   3. 注入一条只放行内联样式与 data: 图片 / 字体的 CSP（`default-src 'none'`）——
 *      断网渲染，也断掉「文件里的内容往外发请求」这条路；
 *   4. 注入自己的样式：隐藏 OfficeCLI 自带的外壳（侧栏 / 标题 / 页码），把 pptx 的
 *      幻灯片按面板宽度等比缩放（原脚本负责这件事，脚本删掉后要补回来）。
 *
 * 我们自己的交互（点单元格出标注、切工作表）**在父窗口里**对 `contentDocument`
 * 挂监听——iframe 用 `sandbox="allow-same-origin"`（不给 allow-scripts），所以里面
 * 一行脚本都跑不起来，而父窗口仍能读到 `[data-path]`。
 */
import type { OfficeFormat } from "@shared/office";
import {
  injectOfficeCsp,
  officeHtmlHasElementWithId,
  officeHtmlHasStrictCsp,
  officeInsertAfterCsp,
  sanitizeOfficeHtml,
} from "../../../../shared/office-html.ts";

/** pptx 幻灯片的固定设计宽度：`--slide-design-w: 960pt` = 1280 CSS px（OfficeCLI 的输出常量） */
export const PPTX_DESIGN_WIDTH = 1280;

/** 预览外壳样式块的 id（净化会保留它；连续两次改造靠它去重） */
export const OFFICE_SHELL_STYLE_ID = "orbita-office-shell";

/** html 里的脚本整段删掉（含 `type="importmap"` 与模块脚本） */
export function stripScripts(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "");
}

/** 摘掉所有 `on…="…"` / `on…='…'` 事件属性（`onclick` / `onkeydown` …） */
export function stripEventAttributes(html: string): string {
  return html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
}

/**
 * 注入 CSP。只有「我们这份严格策略」已存在时才跳过：别人写的 CSP（哪怕只写了
 * default-src 'none'）不算数，否则宽策略可以借「已有 CSP」躯壳活下来。
 * 插入点用共享的 doctype 后 / 文档开头，**不再用正则找 `<head>`**（style / title /
 * 属性里的字面量 `<head>` 会把 meta 注到 CSS 里，等于没有 CSP）。
 */
export function withContentSecurityPolicy(html: string): string {
  if (officeHtmlHasStrictCsp(html)) return html;
  return injectOfficeCsp(html);
}

/**
 * 我们自己的样式：隐藏 OfficeCLI 的外壳、给点击目标一个「可标注」的光标，
 * 并给 pptx 一个按面板宽度的缩放。
 *
 * `zoom` 是 Chromium 支持的非标准属性，但它**参与布局**（元素与其占位一起缩放），
 * 比 transform 更适合「整页等比缩小后滚动」——OfficeCLI 原脚本用的也是分辨率无关的
 * 缩放思路，这里只是用 CSS 补回脚本删掉的那一半。
 */
export function officeShellStyle(format: OfficeFormat, width: number, accent: string): string {
  const shell = [
    ".file-title{display:none!important}",
    ".sidebar,.sidebar-toggle,.toggle-zone,.page-counter{display:none!important}",
    ".slide-label{display:none!important}",
    "[data-path]{cursor:pointer}",
    `[data-path].office-picked{outline:2px solid ${accent};outline-offset:-2px}`,
  ];
  if (format === "pptx") {
    // 留出 .main 的左右内边距与滚动条：按整宽算会正好多出一条横向滚动条
    const factor = Math.max(0.2, Math.min(1, (width - 28) / PPTX_DESIGN_WIDTH));
    shell.push(`.main{padding:12px 8px!important;gap:16px!important}`);
    shell.push(`.slide{zoom:${factor.toFixed(4)}}`);
  }
  return `<style id="${OFFICE_SHELL_STYLE_ID}">${shell.join("\n")}</style>`;
}

/**
 * officecli 的 HTML + 我们的沙箱化改造 → 塞进 iframe 的整份文档。
 * `width` 是 iframe 的可见宽度（CSS px）；accent 取自设计系统的当前主题（不写死颜色）。
 *
 * 净化与「按宽度注入外壳样式」分开：宽度随面板拖动一直在变，重算样式不该把 8 MB
 * 的文档重新净化一遍（OfficePreview 按原文缓存净化结果，这里只接已净化的 HTML）。
 */
export function officeDocumentHtml(input: {
  html: string;
  format: OfficeFormat;
  width: number;
  accent: string;
}): string {
  return officePreviewDocument({
    sanitizedHtml: sanitizeOfficeHtml(input.html).html,
    format: input.format,
    width: input.width,
    accent: input.accent,
  });
}

/** 已净化的 HTML + 外壳样式 + CSP（OfficePreview 的宽 / 色变化只走这里） */
export function officePreviewDocument(input: {
  sanitizedHtml: string;
  format: OfficeFormat;
  width: number;
  accent: string;
}): string {
  // 已有外壳样式（连续两次 officeDocumentHtml）就不再插，否则 `<style>` 1→2
  const base = officeHtmlHasElementWithId(input.sanitizedHtml, "style", OFFICE_SHELL_STYLE_ID)
    ? input.sanitizedHtml
    : officeInsertAfterCsp(input.sanitizedHtml, officeShellStyle(input.format, input.width, input.accent));
  return withContentSecurityPolicy(base);
}

/** 被点元素的一句值预览（chip 正文 / 引用正文）：压平空白、截到 80 字 */
export function officeValuePreview(text: string | null | undefined): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  return Array.from(flat).slice(0, 80).join("");
}
