/**
 * PDF 预览的纯函数：页面适宽缩放、引用在文本层上的定位、
 * 高亮矩形的按行合并。PdfView.tsx 连 pdf.js 与 DOM，这里不碰——`node --test` 直接可测。
 */
import {
  findQuote,
  indexPageText,
  normalizeQuote,
  sourceSpan,
  type PageTextIndex,
  type PdfCitation,
  type SourceSpan,
} from "../../../../shared/pdf-quote.ts";

/** 页面四周留白（px）：页与面板边缘、页与页之间 */
export const PDF_PAGE_GAP = 12;

/** 缩放上下限：再小字就糊成一片，再大一页要横向滚好几屏 */
const SCALE_MIN = 0.25;
const SCALE_MAX = 4;

/** 适宽缩放：页宽（pt，scale 1 的视口宽）撑满可用宽度，两侧各留一个间隙 */
export function fitScale(containerWidth: number, pageWidth: number): number {
  if (!(containerWidth > 0) || !(pageWidth > 0)) return 1;
  const raw = (containerWidth - PDF_PAGE_GAP * 2) / pageWidth;
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, raw));
}

/**
 * 引用在本页文本层上的源区间。先信记录里的偏移（同版本 pdf.js 下归一化串逐字相同）——
 * 偏移处的归一化文字与引文对得上才用；对不上（文件改过、pdf.js 升级）就在本页按原文
 * 重搜。`items` 是文本层的条目串（TextLayer.textContentItemsStr，与 DOM span 一一对应）。
 */
export function locateCitation(items: readonly string[], citation: PdfCitation): SourceSpan | null {
  const index = indexPageText(items.map((str) => ({ str })));
  const want = normalizeQuote(citation.text);
  if (index.norm.slice(citation.start, citation.end) === want) {
    return sourceSpan(index, citation.start, citation.end);
  }
  const hit = findQuote([index], citation.text);
  if (hit.kind !== "exact" && hit.kind !== "approximate") return null;
  return sourceSpan(index, hit.start, hit.end);
}

/** 相对页面左上角的矩形（px） */
export interface PageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 同一行的碎矩形合并成一条：pdf.js 的文本层一个条目一个 span，一行里常有好几段，
 * 逐段画会在字间留缝、叠加处颜色加深。判同行：纵向重叠超过较矮者的一半；
 * 只合并横向相接或相隔不超过一个行高的段（双栏的左右两栏不会被连成一条）。
 */
export function mergeLineRects(rects: readonly PageRect[]): PageRect[] {
  const out: PageRect[] = [];
  for (const rect of rects) {
    if (!(rect.width > 0) || !(rect.height > 0)) continue;
    let merged: PageRect = { ...rect };
    // 新段可能把此前两段连起来（先右后左地到达），所以并入后继续找，直到没有可并的
    for (let i = 0; i < out.length; ) {
      const other = out[i]!;
      const overlap =
        Math.min(other.top + other.height, merged.top + merged.height) - Math.max(other.top, merged.top);
      const sameLine = overlap > Math.min(other.height, merged.height) / 2;
      // 双向间隙：谁在左都一样量；重叠时为负
      const gap = Math.max(merged.left - (other.left + other.width), other.left - (merged.left + merged.width));
      if (sameLine && gap <= Math.max(other.height, merged.height)) {
        const left = Math.min(other.left, merged.left);
        const top = Math.min(other.top, merged.top);
        const right = Math.max(other.left + other.width, merged.left + merged.width);
        const bottom = Math.max(other.top + other.height, merged.top + merged.height);
        merged = { left, top, width: right - left, height: bottom - top };
        out.splice(i, 1);
        i = 0;
        continue;
      }
      i += 1;
    }
    out.push(merged);
  }
  return out.sort((a, b) => a.top - b.top || a.left - b.left);
}

/**
 * SyncTeX 落点 → 渲染坐标（CSS px）。契约里的矩形是 PDF 点（1/72 英寸、左上原点），
 * 页面元素按 `fitScale` 缩放渲染，scale = 1 时 1 点正好是 1 CSS px（pdf.js 的
 * viewport(width, height) 就是页面点尺寸），所以这里只乘缩放、不换单位。
 * 返回的就是覆盖层的 inline style —— 不要把 scale 乘两遍（PdfPage 的
 * `--total-scale-factor` 只喂给文本层，不作用于这个覆盖元素）。
 */
export function syncRectStyle(
  rect: { left: number; top: number; width: number; height: number },
  scale: number,
): { left: number; top: number; width: number; height: number } {
  return {
    left: rect.left * scale,
    top: rect.top * scale,
    width: rect.width * scale,
    height: rect.height * scale,
  };
}

/**
 * 页面上的一次点击（视口 client 坐标）→ PDF 点（左上原点）。
 * `page` 是那一页的 getBoundingClientRect()，`scale` 是它的渲染缩放。
 * 页面外 / 缩放为 0 时回 null：那种点击不该拿去反查（synctex 会用最近的记录
 * 给一个看似正确的答案，比没反应更误导）。
 */
export function clickToPdfPoint(
  page: { left: number; top: number; width: number; height: number },
  scale: number,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  if (!(scale > 0) || !(page.width > 0) || !(page.height > 0)) return null;
  const x = (clientX - page.left) / scale;
  const y = (clientY - page.top) / scale;
  if (x < 0 || y < 0 || x > page.width / scale || y > page.height / scale) return null;
  return { x, y };
}

/* ------------------------------------------------------------------------- *
 * 缩放 · 翻页 · 搜索 · 缩略图偏好（L2）
 *
 * 这一层的约定：**一切以「页在滚动内容里的几何」算**，不读 DOM。理由是同一份
 * 数字要回答四个问题——当前在第几页、跳页该滚到哪、Ctrl+滚轮之后页面高了多少、
 * 缩略图点哪一张——四个地方各自量一遍 DOM 迟早会分叉。缩放比例、页间间隙、
 * 顶部留白是唯一输入，节点位置由它们派生。
 * ------------------------------------------------------------------------- */

/** 缩放档：适宽 / 适页 / 自定义百分比 */
export type PdfZoomMode = "fit-width" | "fit-page" | "custom";

/**
 * 100% 的基准：CSS px per PDF pt。96 dpi ÷ 72 pt/in = 4/3，与 pdf.js 自己的
 * CSS_UNITS 同一个数——否则「100%」在阅读器里会与其它 PDF 阅读器差一截。
 */
export const PDF_ZOOM_UNIT = 4 / 3;

/** 自定义缩放的区间与步长（Ctrl+滚轮与 ± 键共用） */
export const PDF_PERCENT_MIN = 50;
export const PDF_PERCENT_MAX = 400;
export const PDF_PERCENT_STEP = 10;

/**
 * 一页在滚动内容里的位置。**top 以第一页的顶端为 0，由 DOM 实测**（PdfView 读
 * `.pdf-page` 的 offsetTop / offsetHeight）。
 *
 * 为什么不是「页高 × 缩放」算出来的：fit-width 的比例是逐页的实数（45.3%），
 * 页高乘出来带小数，87 页累加能差出 40 像素——跳页时算出的 scrollTop 落在
 * 上一页末尾附近，页码就显示成前一页（真机实测 88 → 87）。浏览器排版完的
 * offsetTop 是最终事实，纯函数只负责在它上面做判断。
 */
export interface PageBox {
  /** 第一页顶端为 0 */
  top: number;
  height: number;
}

export function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 100;
  return Math.min(PDF_PERCENT_MAX, Math.max(PDF_PERCENT_MIN, Math.round(percent)));
}

/** 缩放比例 → 界面上的百分比（四舍五入） */
export function percentOfScale(scale: number): number {
  return Math.round((scale / PDF_ZOOM_UNIT) * 100);
}

/** 百分比 → 缩放比例（先夹区间：界面里的数字与真正画的尺寸必须同一个值） */
export function scaleOfPercent(percent: number): number {
  return (clampPercent(percent) / 100) * PDF_ZOOM_UNIT;
}

/** 一次 ± 一档（Ctrl+滚轮一格、点一次 ± 都是它）；到头就停在端点，不回绕 */
export function stepPercent(percent: number, direction: 1 | -1): number {
  return clampPercent(clampPercent(percent) + direction * PDF_PERCENT_STEP);
}

/**
 * 适页：把文档里**最大的一页**（宽与高分别取最大）整个塞进可用区域。
 *
 * 不用「每页自己的尺寸」：混排尺寸的 PDF（封面、插页）会让每页宽度各不相同，
 * 滚动时页面左右跳。取一页作参考，所有页同一个比例。
 */
export function fitPageScale(
  containerWidth: number,
  containerHeight: number,
  pageWidth: number,
  pageHeight: number,
): number {
  if (!(containerWidth > 0) || !(containerHeight > 0) || !(pageWidth > 0) || !(pageHeight > 0)) return 1;
  const raw = Math.min(
    (containerWidth - PDF_PAGE_GAP * 2) / pageWidth,
    (containerHeight - PDF_PAGE_GAP * 2) / pageHeight,
  );
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, raw));
}

/**
 * scrollTop → 当前页（1 基）。取「顶边已经越过**参考线**」的最后一页。
 *
 * `lead` 是参考线在视口内的高度（调用方传视口高度的 1/4）。为什么不是精确的视口
 * 上沿：搜索命中与引用高亮会被滚到「视口上部三分之一」，那时目标页的顶端其实在
 * 视口上沿之下几十像素，视口顶部还是上一页的下边缘——按上沿判会把页码显示成上一页
 * （实测：跳到第 100 页、命中在页首，页码却停在 99）。四分之一处是阅读时真正的
 * 「视线落点」，与 PDF.js 自己的做法一致。
 *
 * 1 像素的容差吃掉亚像素滚动位置（触控板 / 高 DPI 上 scrollTop 可以带小数）。
 */
export function currentPageOf(boxes: readonly PageBox[], scrollTop: number, lead = 0): number {
  let current = 1;
  for (let index = 0; index < boxes.length; index += 1) {
    if ((boxes[index]?.top ?? 0) <= scrollTop + lead + 1) current = index + 1;
    else break;
  }
  return current;
}

/** 跳到第 page 页时该设的 scrollTop（第一页顶端为 0）；越界夹到首尾 */
export function scrollTopForPage(boxes: readonly PageBox[], page: number, offset = 0): number {
  if (boxes.length === 0) return 0;
  const index = Math.min(boxes.length - 1, Math.max(0, Math.round(page) - 1));
  return Math.max(0, (boxes[index]?.top ?? 0) - offset);
}

/**
 * 一跳（引用 / SyncTeX 落点）这一拍该做什么——PdfView 里两种跳转共用这一条裁决。
 *
 * 为什么需要它：跳转到达时，面板可能刚被这一下点击创建（PDF 从「没开」变成「开着」，
 * 源码右键定位也会把 PDF 标签拉出来），文档还在解析、收件区还没量到宽度——这时
 * 页元素是 0 高，`scrollIntoView` / 按比例算落点都静默落空，而 effect 的依赖只有
 * token 与 status，之后不会再跑，跳转就永远丢了（2026-11 验收：第一次点引用停在页 1、
 * scrollTop 0，第二次才跳对；SyncTeX 正向查找同病——目标在第 2 页时落点框画在视口外，
 * scrollTop 恒为 0）。所以：
 * - `wait`：还差排版（文档没 ready / 目标页还是 0 高 / 滚动层没高度 / 页尺寸没量到）
 *   ——把这一跳挂着，等下一次依赖变化（尺寸、缩放、状态）再做；
 * - `scroll`：现在就滚。引用跳转的落点是 `PdfPage` 报回来的（onHighlight），SyncTeX
 *   的落点是按该页实测比例算出的矩形；两边都把 token 记成 applied，之后的重排
 *   （改窗口、缩放、拖分栏）不再抢滚动条——否则一次缩放就把人从原文甩到页首；
 * - `idle`：没有跳转，或这一跳已经落地。
 */
export type PdfJumpAction = "idle" | "wait" | "scroll";

export function jumpAction(input: {
  /** 本次渲染请求的跳转 token（null = 没有） */
  jumpToken: number | null;
  /** 已经落地的那一跳（null = 还没落过） */
  appliedToken: number | null;
  /** 落点现在能不能算：文档 ready、目标页与滚动层都有尺寸、页尺寸已知 */
  ready: boolean;
}): PdfJumpAction {
  if (input.jumpToken === null) return "idle";
  if (input.jumpToken === input.appliedToken) return "idle";
  return input.ready ? "scroll" : "wait";
}

/**
 * 落点锚（PdfView 的 syncAnchorRef）收到的事件。
 *
 * 为什么要它：「重排停在落点那里」需要一个位置，但**落点**只在用户没有表达新位置时
 * 才算数。此前只清了滚轮与按下指针，于是「落点在第 2 页 → 页码输入改 1 → 改窗口」
 * 会被重排拉回第 2 页（2026-12 独立验收 P3）——页码输入等显式跳页也是用户的新意图；
 * 键盘（PageUp / 方向键 / 空格 / Home / End）滚走同理（2026-12 Mac 验收）。
 */
export type PdfAnchorEvent =
  | { kind: "landed"; page: number; at: number }
  | { kind: "navigated" }
  | { kind: "user-scrolled" };

/**
 * 落点锚：落点在第 `page` 页、页内 `at`（0–1，按页高的比例）处。
 *
 * 记「点」不记「页」：落点把目标放在视口上部三分之一，若只记页，重排后停在页首——
 * 1900×1000 落点后改一次窗口再改回，落点那一行掉出视口（2026-12 Mac 验收）。
 * 比例与缩放无关：适宽 / 适页、改窗口之后同一个比例还是同一行字。
 */
export interface PdfSyncAnchor {
  page: number;
  at: number;
}

/**
 * 落点锚的下一个值。只有落地记点（`landed`）；任何导航（页码输入、上一页 / 下一页、
 * 缩略图、搜索命中、引用跳转）与用户自己滚走（不论滚轮、拖滚动条、键盘还是将来新加的
 * 滚动入口——见 scrollCause）都作废成 null，重排随后退回「当前页」。
 */
export function nextSyncAnchor(event: PdfAnchorEvent): PdfSyncAnchor | null {
  if (event.kind !== "landed") return null;
  return { page: event.page, at: Math.min(1, Math.max(0, Number.isFinite(event.at) ? event.at : 0)) };
}

/**
 * 重排后让落点那一点回到视口上部三分之一（与落点时 scrollPageRectIntoView 同一条几何）。
 * `viewport` 是滚动层的可见高度；越界夹到 0。
 */
export function scrollTopForAnchor(boxes: readonly PageBox[], anchor: PdfSyncAnchor, viewport: number): number {
  if (boxes.length === 0) return 0;
  const index = Math.min(boxes.length - 1, Math.max(0, Math.round(anchor.page) - 1));
  const box = boxes[index];
  if (box === undefined) return 0;
  return Math.max(0, box.top + anchor.at * box.height - viewport / 3);
}

/** 滚动层在某一刻的几何：scrollTop 与决定它可滚范围的三条尺寸 */
export interface ScrollSnapshot {
  top: number;
  scrollHeight: number;
  clientHeight: number;
  clientWidth: number;
}

/**
 * 一次 scroll 事件是谁滚的。
 *
 * - `programmatic`：我们自己设的 scrollTop（落点、跳页、重排、搜索精调）——事件里的位置
 *   就是最后一次程序化设置留下的位置（±1px 取整误差），且滚动层尺寸没变。
 * - `layout`：滚动层尺寸变了（改窗口、拖分栏、缩放重排），浏览器把 scrollTop 夹进新范围
 *   发出的事件。不是用户的意图，不能作废落点锚——重排随后会把位置摆回落点。
 * - `user`：其余一切。不枚举输入设备：滚轮、拖滚动条、触控板、PageUp / PageDown / 方向键 /
 *   空格 / Home / End，以及将来新加的滚动入口都落在这里（以前只认 wheel 与 pointerdown，
 *   键盘翻页滚走后改窗口会被拉回落点页——2026-12 Mac 验收）。
 *
 * `expected` 是上一次程序化设置后的快照（已被一次 scroll 事件消费就传 null），`lastSeen`
 * 是上一次 scroll 事件或程序化设置时的快照；两者都没有时没有比较基准，按 `layout` 算。
 */
export function scrollCause(
  now: ScrollSnapshot,
  expected: ScrollSnapshot | null,
  lastSeen: ScrollSnapshot | null,
): "programmatic" | "layout" | "user" {
  const sameBox = (a: ScrollSnapshot, b: ScrollSnapshot): boolean =>
    Math.abs(a.scrollHeight - b.scrollHeight) <= 1 &&
    Math.abs(a.clientHeight - b.clientHeight) <= 1 &&
    Math.abs(a.clientWidth - b.clientWidth) <= 1;
  if (expected !== null && sameBox(now, expected) && Math.abs(now.top - expected.top) <= 1) return "programmatic";
  const base = expected ?? lastSeen;
  if (base === null || !sameBox(now, base)) return "layout";
  return "user";
}

/* ------------------------------------------------------------------------- *
 * 改动对照（PdfDiffReview）里的两版 PDF：按正文版心适宽 + 两版联动滚动
 * ------------------------------------------------------------------------- */

/** 一页上正文的水平范围（PDF 点，左上原点） */
export interface TextBlock {
  left: number;
  width: number;
}

/**
 * 正文版心：页上所有文字条目的水平并集。整页适宽时页边距也占宽度——article 11pt 的版心只有
 * 页宽的 56%，434px 的右栏里正文字号只剩 7.5px（2026-12 Mac 验收量的）；按版心适宽，同一栏宽
 * 正文能到 13px。宽度为 0 / 不是数的条目（空串、换行标记）不算；越出页面的部分夹回页内。
 * 一条可用的都没有（扫描件、纯图片页）回 null，调用方退回整页适宽。
 */
export function textBlockOf(items: readonly { x: number; width: number }[], pageWidth: number): TextBlock | null {
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    if (!Number.isFinite(item.x) || !Number.isFinite(item.width) || item.width <= 0) continue;
    left = Math.min(left, Math.max(0, item.x));
    right = Math.max(right, Math.min(pageWidth, item.x + item.width));
  }
  if (!(right > left)) return null;
  return { left, width: right - left };
}

/**
 * 按版心适宽的缩放：版心撑满可用宽度（两侧各留间隙），但**不超过 100%**——宽面板里上下叠放
 * 时版心撑满会把正文放到 20px 以上，一条带子只剩两三行；100% 是正常阅读的大小。
 * 没有版心按整页适宽（同样不超过 100%）。
 */
export function fitTextScale(containerWidth: number, block: TextBlock | null, pageWidth: number): number {
  const fit = fitScale(containerWidth, block === null ? pageWidth : block.width);
  return Math.min(fit, PDF_ZOOM_UNIT);
}

/**
 * 两版联动：一版被用户滚了 `source - sourceLast`，另一版跟着滚同样的距离。按差值而不是按绝对
 * 位置对齐：两版的被改那一句各自停在视口上部三分之一，起点本来就不同；跟着滚同样的距离，
 * 两句始终停在同一高度。
 */
export function linkedScrollTop(source: number, sourceLast: number, target: number): number {
  return Math.max(0, target + (source - sourceLast));
}

/**
 * PDF 打开（或换文件 / 重载）时查找框里放什么：带着查询打开的（改动对照的两版 PDF）放那句
 * 查询，文档就绪后走同一条搜索跳到第一处命中；其余一律清空。
 *
 * 以前加载时无条件清空，`initialQuery` 只活到组件第一次渲染——对照的两版 PDF 永远停在
 * 第 1 页、没有红绿高亮（2026-12 Mac 验收：8 块满载时每一块都看不到被改的那一段）。
 */
export function findQueryOnOpen(initialQuery: string | undefined): string {
  return initialQuery ?? "";
}

/** 一页里的一处命中：归一化串上的 [start, end)（与引用高亮同一把尺子） */
export interface PdfMatch {
  start: number;
  end: number;
}

/** 单页命中上限：坏文档里搜一个字母会有上万处，画出来只会把页面糊住 */
const MAX_MATCHES_PER_PAGE = 500;

/**
 * 一页里的所有命中。**大小写、空白、标点都不敏感**：查询与页面文本走同一套
 * `normalizeQuote`（只留字母/数字/组合符，NFKC + 小写），所以「Double  Buffering」
 * 能命中跨行断开的 "double buf-fering"，中文里的全角空格也不会挡路。
 * 归一化后为空的查询（纯标点）直接回空，不做「匹配一切」。
 */
export function searchPageItems(items: readonly string[], query: string): PdfMatch[] {
  return searchIndex(indexPageText(items.map((str) => ({ str }))), query);
}

/** 同上，但对着已经建好的页索引搜（搜索语料只建一次，查询换一个不该重建索引） */
export function searchIndex(index: PageTextIndex, query: string): PdfMatch[] {
  const want = normalizeQuote(query);
  if (want === "") return [];
  const out: PdfMatch[] = [];
  let from = 0;
  while (out.length < MAX_MATCHES_PER_PAGE) {
    const at = index.norm.indexOf(want, from);
    if (at < 0) break;
    out.push({ start: at, end: at + want.length });
    // 不重叠推进：搜 "aa" 在 "aaaa" 里命中两处，不是三处
    from = at + want.length;
  }
  return out;
}

/**
 * 搜索落定后默认选中哪一处：从读者正在看的那一页往后找第一处命中，找不到再从头来。
 * 全篇从第一页开始选会让「搜一个术语」的人被拽回封面。
 */
export function firstMatchFrom(counts: readonly number[], page: number): number {
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total === 0) return -1;
  const start = Math.min(Math.max(1, Math.round(page)), Math.max(1, counts.length));
  let index = 0;
  for (let p = 0; p < counts.length; p += 1) {
    const count = counts[p] ?? 0;
    if (p >= start - 1 && count > 0) return index;
    index += count;
  }
  return 0;
}

/** 每页命中数（界面上的 n/m 与页旁小计都从它派生） */
export function matchCounts(perPage: readonly (readonly PdfMatch[])[]): number[] {
  return perPage.map((matches) => matches.length);
}

/**
 * 在**全局命中序号**上移动一步。`current = -1` 表示还没有选中（刚搜完）：
 * 往下走取第一处，往上走取最后一处（与浏览器查找一致）。
 */
export function stepMatch(current: number, total: number, direction: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return direction === 1 ? 0 : total - 1;
  const next = current + direction;
  if (next < 0) return total - 1;
  if (next >= total) return 0;
  return next;
}

/**
 * 全局第 index 处命中落在哪一页的第几处（都从 0/1 起）。`counts` 是每页命中数。
 * 越界回 null——搜索语料与页面文本层可能不同步（文件刚被重写），调用方据此
 * 放弃这一处高亮，而不是画到别的页上。
 */
export function locateMatch(
  counts: readonly number[],
  index: number,
): { page: number; ordinal: number } | null {
  if (index < 0) return null;
  let remaining = index;
  for (let page = 0; page < counts.length; page += 1) {
    const count = counts[page] ?? 0;
    if (remaining < count) return { page: page + 1, ordinal: remaining };
    remaining -= count;
  }
  return null;
}

/* ------------------------------------------------------------------------- *
 * 预览偏好：缩放档与缩略图侧栏的收起状态要跨标签、跨重启记住
 * ------------------------------------------------------------------------- */

export interface PdfViewPrefs {
  zoom: PdfZoomMode;
  /** 自定义档的百分比（适宽/适页时也记着，切回来就是上一次的值） */
  percent: number;
  /** 缩略图侧栏是否展开 */
  thumbnails: boolean;
}

/** localStorage 键。**渲染层本地偏好**：与哪台机器无关、不进 settings.json */
export const PDF_PREFS_KEY = "orbita.pdf.view";

export const DEFAULT_PDF_PREFS: PdfViewPrefs = { zoom: "fit-width", percent: 100, thumbnails: false };

/** 存储里的脏值逐项退回默认：一个坏掉的 percent 不该让预览打不开 */
export function parsePdfPrefs(raw: string | null): PdfViewPrefs {
  if (raw === null) return { ...DEFAULT_PDF_PREFS };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_PDF_PREFS };
  }
  if (typeof value !== "object" || value === null) return { ...DEFAULT_PDF_PREFS };
  const record = value as Record<string, unknown>;
  const zoom = record["zoom"];
  return {
    zoom: zoom === "fit-width" || zoom === "fit-page" || zoom === "custom" ? zoom : DEFAULT_PDF_PREFS.zoom,
    percent:
      typeof record["percent"] === "number" ? clampPercent(record["percent"]) : DEFAULT_PDF_PREFS.percent,
    thumbnails: record["thumbnails"] === true,
  };
}

export function serializePdfPrefs(prefs: PdfViewPrefs): string {
  return JSON.stringify({ zoom: prefs.zoom, percent: clampPercent(prefs.percent), thumbnails: prefs.thumbnails });
}
