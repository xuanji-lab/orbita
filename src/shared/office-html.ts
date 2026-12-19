/**
 * Office 预览 HTML 的离线净化 —— **纯字符串模块**，主进程（进 renderer 之前）与
 * renderer（塞进 iframe 之前）共用同一份实现。
 *
 * 为什么需要它：`officecli view <file> html` 产出的是「能自己动的网页」——内联脚本、
 * `on*=` 属性、`meta refresh`，PPT 里还会从 CDN 拉 three.js / KaTeX（实测
 * deck-350.pptx 的 importmap 指向 `https://d.officecli.ai/...` 与 jsdelivr）。
 * iframe 的 sandbox 与 CSP 是第二道闸；第一道闸在这里：HTML **进 renderer 之前**
 * 就要把可执行入口与外部引用删干净，否则一份 8 MB 的文档照样会替文件作者发网络请求。
 *
 * 实现是**保守的字符串净化**（不引新依赖：Node 主进程没有 DOMParser，多引一个解析器
 * 就要为它承担升级与解析差异）。这里不追求还原 DOM，只保证「危险的东西一定不在」：
 *   1. 删 HTML 注释（条件注释一并删）；未闭合的注释截断（浏览器把后面全当注释）；
 *   2. 连内容删 `script` / `iframe` / `object` / `applet` / `frameset` / `noframes`；
 *   3. 未闭合的 `script` / `style` 从出现处截断（浏览器会把后面全当脚本 / 样式文本）；
 *   4. `style` 块与 `style` 属性里出现 `@import`、非 `data:` 的 `url()`、`expression()`
 *      或 `-moz-binding` 时**整块丢弃**（CSS 转义先解码再判断，防 `u\72l(` 这类绕过）；
 *   5. 逐个标签重写属性：`on*` 事件、`srcdoc`、`srcset` / `ping` 一律删；URL 属性只留
 *      `#片段` 与 `data:`（HTML 实体 / 控制字符先解码去掉，防 `jav&#x61;script:`）；
 *   6. 删 `base` / `link` / `embed` / `frame` 等标签与 `meta[http-equiv]`（只保留我们自己
 *      注入的 CSP——多条 CSP 取交集，别人注入的宽松策略不会放宽我们的）；
 *   7. 注入严格 CSP（`default-src 'none'` + 只放行 data: 图片 / 字体 / 媒体与内联样式）。
 *
 * `networkReferences` 是净化后的自检：调用方（主进程 `office:render`）看到它非零就必须
 * 结构化降级，不能把 HTML 发进 renderer——这是「净化器本身写错了」的最后一道网。
 */

/** 预览 iframe 的 CSP：断网、禁脚本、禁内嵌框架、禁表单提交 / base 改写 */
export const OFFICE_PREVIEW_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src data:; base-uri 'none'; form-action 'none'";

/** 注入用的 `<meta>`（主进程与 renderer 用同一串，避免两边策略漂移） */
export function officeCspMetaTag(): string {
  return `<meta http-equiv="Content-Security-Policy" content="${OFFICE_PREVIEW_CSP}">`;
}

/**
 * 连内容一起删掉的元素。
 *
 * `svg` / `math` 整段删：HTML 解析器在 foreign content 里不按 raw text 处理 `<title>` /
 * `<style>`，而我们的扫描器只按 HTML 语义跳过 raw text——验收第 2 轮用
 * `<svg><title><img onerror=…>` 打穿了（元素进了 DOM、事件属性还在）。预览用不到
 * 内联 SVG / MathML，保守地成对删掉；剩余的外壳标签与闭合标签由 DROPPED_TAGS 收尾。
 */
const REMOVED_WITH_CONTENT = ["script", "svg", "math", "iframe", "object", "applet", "frameset", "noframes"] as const;

/** 标签本身要删掉的元素（void / 外壳类；内容没有意义或会被浏览器忽略） */
const DROPPED_TAGS = new Set([
  "script",
  "svg",
  "math",
  "iframe",
  "frame",
  "frameset",
  "noframes",
  "object",
  "applet",
  "embed",
  "base",
  "link",
]);

/** 带 URL 的属性（值只允许 `#片段` 与 `data:`；其余一律删属性） */
const URL_ATTRIBUTES = new Set([
  "src",
  "href",
  "xlink:href",
  "poster",
  "action",
  "formaction",
  "data",
  "background",
  "lowsrc",
  "dynsrc",
  "ping",
  "manifest",
  "profile",
  "archive",
  "codebase",
  "classid",
  "usemap",
  "srcset",
  "imagesrcset",
  "icon",
]);

/**
 * SVG / CSS 的 presentation 属性：值里可以有 `url(#id)`，也可以有 `url(https://…)`。
 * 不能当普通 URL 属性处理（`fill="red"` / `fill="#fff"` 是合法颜色，不是外链），
 * 也不能放过（验收实测 `fill="url(https://evil/fill)"` 能发请求）。
 */
const CSS_URL_ATTRIBUTES = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "cursor",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
]);

/** 一个属性（名字保留原始大小写，判断时统一小写） */
interface HtmlAttribute {
  name: string;
  value: string | null;
}

/** raw text 元素：内容不是标记（不扫标签、不当 HTML 改），直到对应的闭合标签 */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "plaintext"]);

/** 扫到的一个起始标签（位置都是原文下标） */
interface StartTag {
  name: string;
  /** 名字之后、`>` 之前的原文（含结尾的 `/`） */
  rawAttributes: string;
  /** `<` 的位置 */
  start: number;
  /** `>` 之后的位置 */
  end: number;
  selfClosing: boolean;
  /** raw text 元素的正文范围；null = 不是 raw text（或未闭合） */
  raw: { contentEnd: number; afterClose: number } | null;
  /** 标签写到文档结尾都没闭合（浏览器会把整段 token 丢掉，不会变成元素） */
  unterminated: boolean;
}

/** 找 raw text 元素的闭合标签（HTML 允许 `</style foo>` 这种带垃圾属性的结束标签） */
function findRawTextEnd(html: string, from: number, name: string): { contentEnd: number; afterClose: number } | null {
  const lower = html.toLowerCase();
  const needle = `</${name}`;
  let index = lower.indexOf(needle, from);
  while (index !== -1) {
    const next = html[index + needle.length];
    if (next === undefined || /[\s/>]/.test(next)) {
      const close = html.indexOf(">", index + needle.length);
      if (close === -1) return null;
      return { contentEnd: index, afterClose: close + 1 };
    }
    index = lower.indexOf(needle, index + needle.length);
  }
  return null;
}

/**
 * 只遍历**真实起始标签**：跳过注释 / doctype / 闭合标签，并且跳过 raw text 元素
 * （style / title / textarea / xmp …）的正文——CSS 或标题里出现字面量 `<head>`、
 * `<b>` 不是标签，不能拿来定位、不能重写（验收 P0-4/P0-5 的 `<head>` 注入破坏就出在这里）。
 *
 * visitor 返回一个下标时，扫描器从那里继续（整段删除 svg / math 用：跳过被删的内容）。
 */
function forEachStartTag(html: string, visit: (tag: StartTag) => number | void): void {
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf("<", index);
    if (lt === -1) return;
    const next = html[lt + 1];
    if (next === undefined) return;
    if (next === "!") {
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        index = end === -1 ? html.length : end + 3;
        continue;
      }
      const gt = html.indexOf(">", lt + 2);
      index = gt === -1 ? html.length : gt + 1;
      continue;
    }
    if (next === "/" || next === "?") {
      const gt = html.indexOf(">", lt + 2);
      index = gt === -1 ? html.length : gt + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(next)) {
      index = lt + 1;
      continue;
    }
    let cursor = lt + 1;
    while (cursor < html.length && !/[\s/>]/.test(html[cursor] as string)) cursor += 1;
    const name = html.slice(lt + 1, cursor).toLowerCase();
    // 引号感知地找标签结尾：属性值里的 `>` 不是结束
    let quote = "";
    while (cursor < html.length) {
      const char = html[cursor] as string;
      if (quote !== "") {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === ">") {
        break;
      }
      cursor += 1;
    }
    if (cursor >= html.length) {
      // 标签到 EOF 都没闭合：浏览器会丢弃整个 token（不会建元素，也不会渲染正文）
      visit({
        name,
        rawAttributes: html.slice(lt + 1 + name.length),
        start: lt,
        end: html.length,
        selfClosing: false,
        raw: null,
        unterminated: true,
      });
      return;
    }
    const rawAttributes = html.slice(lt + 1 + name.length, cursor);
    const end = cursor + 1;
    let raw: StartTag["raw"] = null;
    if (RAW_TEXT_ELEMENTS.has(name)) {
      raw =
        name === "plaintext"
          ? { contentEnd: html.length, afterClose: html.length }
          : findRawTextEnd(html, end, name);
    }
    const skip = visit({ name, rawAttributes, start: lt, end, selfClosing: /\/\s*$/.test(rawAttributes), raw, unterminated: false });
    index = typeof skip === "number" ? skip : raw === null ? end : raw.afterClose;
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  colon: ":",
  tab: "\t",
  newline: "\n",
  sol: "/",
  bsol: "\\",
  lpar: "(",
  rpar: ")",
  period: ".",
  comma: ",",
  semi: ";",
};

/** 解 HTML 字符实体（数值 + 少量常用命名；浏览器认的比这多，多解只会让我们更严） */
export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#[xX]([0-9a-fA-F]+);?/g, (whole: string, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&#([0-9]+);?/g, (whole: string, digits: string) => {
      const code = Number.parseInt(digits, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);?/g, (whole: string, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? whole);
}

/** URL 判断用的规范形：解实体、去掉空白与控制字符、小写（`jav&#x09;ascript:` → `javascript:`） */
function normalizeUrl(value: string): string {
  return decodeHtmlEntities(value)
    .replace(/[\s\u0000-\u001f\u007f]+/g, "")
    .toLowerCase();
}

/** 值是不是离线安全的 URL（空 / `#片段` / `data:`；`<a href>` 只认 `#片段`） */
function isSafeUrlValue(element: string, attribute: string, value: string): boolean {
  const url = normalizeUrl(value);
  if (url === "" || url.startsWith("#")) return true;
  if (!url.startsWith("data:")) return false;
  // href 的 data: 只在 SVG <image> 上允许（`<use>` 只认片段；`<a>` 点一下就是导航）
  if ((attribute === "href" || attribute === "xlink:href") && element !== "image") return false;
  return true;
}

/** CSS 规范化（判断用）：去注释、解 CSS 转义、小写、去空白 */
function normalizeCss(css: string): string {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const decoded = withoutComments.replace(
    /\\(?:([0-9a-fA-F]{1,6})\s?|([\s\S]))/g,
    (_whole: string, hex: string | undefined, ch: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      return ch ?? "";
    },
  );
  return decoded.toLowerCase().replace(/[\s\u0000-\u001f]+/g, "");
}

/**
 * 一段 CSS 是否完全离线：没有 `@import`、没有非 `data:` 的 `url()`、没有脚本式属性。
 * CSS 转义先解码（`u\72l(` / `@im\70 ort`），否则大小写与转义两种绕过都能穿过去。
 */
export function cssIsOffline(css: string): boolean {
  const flat = normalizeCss(css);
  if (flat.includes("@import")) return false;
  if (flat.includes("expression(") || flat.includes("-moz-binding")) return false;
  // `behavior:` 是 IE 的脚本入口；不能写成 includes，否则 `scroll-behavior: smooth` 会被误杀
  if (/(?:^|[;{])-?(?:ms-)?behavior:/.test(flat)) return false;
  // `image-set("https://…" 1x)` 的 URL 是裸字符串，不是 url()；`image("…")` 同理。
  // 预览用不到这两个函数，保守地整段样式拒绝。
  if (flat.includes("image(") || flat.includes("image-set(")) return false;
  let index = flat.indexOf("url(");
  while (index !== -1) {
    const open = index + 4;
    const close = flat.indexOf(")", open);
    let value = close === -1 ? flat.slice(open) : flat.slice(open, close);
    if (value.startsWith('"') || value.startsWith("'")) value = value.slice(1);
    if (value.endsWith('"') || value.endsWith("'")) value = value.slice(0, -1);
    if (!value.startsWith("data:")) return false;
    index = flat.indexOf("url(", open);
  }
  return true;
}

/**
 * SVG / CSS presentation 属性的值：`url(#grad)`、`red`、`#fff` 都合法，只有
 * `url(data:…)` / `url(#…)` 以外的引用才是外链。`image-set(` / `image(` 直接拒。
 */
export function cssUrlValuesAreOffline(value: string): boolean {
  const flat = normalizeCss(decodeHtmlEntities(value));
  if (flat.includes("image(") || flat.includes("image-set(")) return false;
  let index = flat.indexOf("url(");
  while (index !== -1) {
    const open = index + 4;
    const close = flat.indexOf(")", open);
    let target = close === -1 ? flat.slice(open) : flat.slice(open, close);
    if (target.startsWith('"') || target.startsWith("'")) target = target.slice(1);
    if (target.endsWith('"') || target.endsWith("'")) target = target.slice(0, -1);
    if (!target.startsWith("#") && !target.startsWith("data:")) return false;
    index = flat.indexOf("url(", open);
  }
  return true;
}

/**
 * 属性串 → 属性表。手写扫描而不是一条大正则：HTML 允许 `"x"onerror=...`（引号后紧跟
 * 下一个属性名）这种写法，用「空白分隔」的正则会把 `onerror` 整段漏掉。
 */
function parseAttributes(source: string): HtmlAttribute[] {
  const out: HtmlAttribute[] = [];
  let index = 0;
  while (index < source.length) {
    while (index < source.length && /[\s/]/.test(source[index] as string)) index += 1;
    if (index >= source.length) break;
    const nameStart = index;
    while (index < source.length && !/[\s/>=]/.test(source[index] as string)) index += 1;
    const name = source.slice(nameStart, index);
    if (name === "") {
      index += 1;
      continue;
    }
    while (index < source.length && /\s/.test(source[index] as string)) index += 1;
    let value: string | null = null;
    if (source[index] === "=") {
      index += 1;
      while (index < source.length && /\s/.test(source[index] as string)) index += 1;
      const quote = source[index];
      if (quote === '"' || quote === "'") {
        index += 1;
        const end = source.indexOf(quote, index);
        value = end === -1 ? source.slice(index) : source.slice(index, end);
        index = end === -1 ? source.length : end + 1;
      } else {
        const valueStart = index;
        while (index < source.length && !/[\s>]/.test(source[index] as string)) index += 1;
        value = source.slice(valueStart, index);
      }
    }
    out.push({ name, value });
  }
  return out;
}

/** 属性表 → 标签里的属性串（统一双引号；值里的 `"` 转义成实体） */
function serializeAttributes(attributes: readonly HtmlAttribute[]): string {
  return attributes
    .map((attribute) =>
      attribute.value === null ? ` ${attribute.name}` : ` ${attribute.name}="${attribute.value.replace(/"/g, "&quot;")}"`,
    )
    .join("");
}

/** 合法的属性名（其余一律丢弃：避免把 `@click` / 带引号的名字重新写回标签里） */
function isPlainAttributeName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(name);
}

/**
 * 一个标签的属性表 → 净化后的属性串；返回 null 表示整个标签都要删（`meta refresh` 之类）。
 */
function cleanAttributes(element: string, attributes: readonly HtmlAttribute[]): string | null {
  if (element === "meta") {
    // **只要有任意 http-equiv 属性就整标签删**：重复属性（`http-equiv="" http-equiv="…"`）
    // 里只要第一个是空值，按「取第一个」的旧写法就会把宽 CSP 放过去。CSP 由我们最后统一注入。
    if (attributes.some((attribute) => attribute.name.toLowerCase() === "http-equiv")) return null;
  }
  const kept: HtmlAttribute[] = [];
  for (const attribute of attributes) {
    const name = attribute.name.toLowerCase();
    if (!isPlainAttributeName(attribute.name)) continue;
    // on* 事件（引号 / 空白 / 大小写 / 无值都覆盖）
    if (name.startsWith("on")) continue;
    // 内联文档：能塞进一整段带脚本的 HTML
    if (name === "srcdoc") continue;
    // 多 URL 清单 / 预连接：解析规则复杂，一律删（预览里用不上）
    if (name === "srcset" || name === "imagesrcset" || name === "ping") continue;
    // 表单提交是导航，不是渲染
    if (name === "action" || name === "formaction") continue;
    if (name === "style") {
      // 实体在 style 属性里会被 HTML 解析器解码（`&#117;rl(` → `url(`）；带 & 的可疑值直接丢
      if (attribute.value === null || attribute.value.includes("&")) continue;
      if (!cssIsOffline(attribute.value)) continue;
      kept.push({ name: attribute.name, value: attribute.value });
      continue;
    }
    if (CSS_URL_ATTRIBUTES.has(name)) {
      // fill="red" / url(#grad) 合法；url(https://…) 与 image-set(…) 不行
      if (attribute.value === null || !cssUrlValuesAreOffline(attribute.value)) continue;
      kept.push({ name: attribute.name, value: attribute.value });
      continue;
    }
    if (URL_ATTRIBUTES.has(name)) {
      if (attribute.value === null) continue;
      if (!isSafeUrlValue(element, name, attribute.value)) continue;
      kept.push({ name: attribute.name, value: attribute.value });
      continue;
    }
    kept.push({ name: attribute.name, value: attribute.value });
  }
  return serializeAttributes(kept);
}

/** 删注释；未闭合的注释截断（浏览器把后面全当注释） */
function stripComments(html: string): string {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const unclosed = withoutComments.indexOf("<!--");
  return unclosed === -1 ? withoutComments : withoutComments.slice(0, unclosed);
}

/** 连内容删掉元素（`<script>…</script>` 等）；大小写不敏感 */
function stripPairedElements(html: string): string {
  let out = html;
  for (const name of REMOVED_WITH_CONTENT) {
    out = out.replace(new RegExp(`<${name}\\b[\\s\\S]*?<\\/${name}\\s*>`, "gi"), "");
  }
  return out;
}

/**
 * 成对删除之后还剩下的 svg / math 开标签 = 未闭合（或畸形）：从开标签处截断。
 * 浏览器在 foreign content 里会把后面当成 SVG/MathML 子树，`<title>` / `<style>` 不再是
 * raw text，里面的 `<img onerror>` / `<script>` / `<iframe>` 会变成真元素；预览用不到
 * 内联 SVG / MathML，截断比猜命名空间稳。只认真实标签，CSS/标题里的字面量 `<svg>` 不动。
 */
function truncateUnclosedForeign(html: string): string {
  let cut = -1;
  forEachStartTag(html, (tag) => {
    if (cut !== -1) return html.length;
    if (tag.name !== "svg" && tag.name !== "math") return;
    const close = findRawTextEnd(html, tag.end, tag.name);
    if (close === null) {
      cut = tag.start;
      return html.length;
    }
    return close.afterClose;
  });
  return cut === -1 ? html : html.slice(0, cut);
}

/** `style` 块：开标签也按引号感知扫描 + 走 cleanAttributes（保留安全 id，删 on*）；
 *  CSS 不干净就整块删；没有闭合（或开标签写到一半）就从这里截断。 */
function sanitizeStyleBlocks(input: string): string {
  let out = "";
  let last = 0;
  let truncated = false;
  forEachStartTag(input, (tag) => {
    if (truncated || tag.name !== "style") return;
    out += input.slice(last, tag.start);
    if (tag.raw === null) {
      // 未闭合：标签后面全被浏览器当 CSS 文本，截断
      truncated = true;
      last = input.length;
      return;
    }
    const content = input.slice(tag.end, tag.raw.contentEnd);
    const cleaned = cleanAttributes("style", parseAttributes(tag.rawAttributes));
    if (cleaned !== null && cssIsOffline(content)) out += `<style${cleaned}>${content}</style>`;
    last = tag.raw.afterClose;
  });
  return truncated ? out : out + input.slice(last);
}

/**
 * 逐个起始标签重写：删危险标签、净化属性、保留自闭合（SVG 的 `<path/>` 不能变开标签）。
 * raw text 内容不碰（扫描器自己跳过），CSS 里的字面量 `<b>` / `<head>` 不会被当标签改。
 */
function rewriteTags(html: string): string {
  let out = "";
  let last = 0;
  let truncated = false;
  forEachStartTag(html, (tag) => {
    if (truncated) return;
    out += html.slice(last, tag.start);
    if (tag.unterminated) {
      // 与浏览器一致：丢到 EOF（malformed token 不建元素、不渲染）
      truncated = true;
      last = html.length;
      return;
    }
    if (tag.name === "script") {
      // 兜底：stripPairedElements 之后还剩下的 script（通常是未闭合的那一个）
      truncated = tag.raw === null;
      last = tag.raw === null ? html.length : tag.raw.afterClose;
      return;
    }
    if (DROPPED_TAGS.has(tag.name)) {
      last = tag.end;
      return;
    }
    const cleaned = cleanAttributes(tag.name, parseAttributes(tag.rawAttributes));
    if (cleaned === null) {
      last = tag.end;
      return;
    }
    out += `<${tag.name}${cleaned}${tag.selfClosing ? " /" : ""}>`;
    last = tag.end;
  });
  return truncated ? out : out + html.slice(last);
}

/** 删掉危险元素的残留闭合标签（内容已经被连块删掉了） */
function dropStrayClosingTags(html: string): string {
  let out = html;
  for (const name of DROPPED_TAGS) {
    out = out.replace(new RegExp(`<\\/${name}\\s*>`, "gi"), "");
  }
  return out;
}

/** 一个 meta 标签的属性表是不是我们那份严格 CSP */
function isStrictCspMeta(attributes: readonly HtmlAttribute[]): boolean {
  const httpEquiv = attributes.find((attribute) => attribute.name.toLowerCase() === "http-equiv");
  if (httpEquiv?.value == null || normalizeUrl(httpEquiv.value) !== "content-security-policy") return false;
  const content = attributes.find((attribute) => attribute.name.toLowerCase() === "content")?.value;
  const wanted = OFFICE_PREVIEW_CSP.replace(/\s+/g, " ").trim();
  return content != null && content.replace(/\s+/g, " ").trim() === wanted;
}

/** 在 doctype 之后 / 文档开头插入一段（本文件内的两个注入点共用，位置才稳定） */
function insertAtDocumentStart(html: string, fragment: string): string {
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype === null) return `${fragment}${html}`;
  const at = doctype.index + doctype[0].length;
  return `${html.slice(0, at)}${fragment}${html.slice(at)}`;
}

/** 文档里是否已经有**我们这份严格 CSP**（别人写的 CSP 不算；渲染层只认这一份） */
export function officeHtmlHasStrictCsp(html: string): boolean {
  let found = false;
  forEachStartTag(html, (tag) => {
    if (found || tag.name !== "meta" || tag.unterminated) return;
    if (isStrictCspMeta(parseAttributes(tag.rawAttributes))) found = true;
  });
  return found;
}

/** 文档里是否有指定 id 的元素（只认真实标签；`<title>` / 属性里的同名字面量不算） */
export function officeHtmlHasElementWithId(html: string, elementName: string, id: string): boolean {
  const wantedName = elementName.toLowerCase();
  let found = false;
  forEachStartTag(html, (tag) => {
    if (found || tag.name !== wantedName || tag.unterminated) return;
    const idAttribute = parseAttributes(tag.rawAttributes).find((attribute) => attribute.name.toLowerCase() === "id");
    if (idAttribute?.value === id) found = true;
  });
  return found;
}

/**
 * 在文档最前面（doctype 之后）注入 CSP。
 *
 * **不找 `<head>`**：`/<head>/` 会命中 style 文本、title、属性值与正文里的字面量，
 * 把 meta 注到 CSS 里（验收 P0-4 的真实 Electron 零 CSP、真发请求就是这么来的）。
 * 放在 doctype 之后 / 文档开头是解析器层面最稳的位置：before html / before head
 * 阶段遇到 meta 会隐式建出 head 并把它收进去，显式 `<head>` 有没有、写在哪都不影响。
 * 不加换行：连续净化两遍时上一遍的 meta 会被删掉再原样写回同一位置，内容才能幂等。
 */
export function injectOfficeCsp(html: string): string {
  return insertAtDocumentStart(html, officeCspMetaTag());
}

/**
 * 在严格 CSP meta 之后插入一段（预览外壳样式用）。
 * 没有 CSP 时退到文档开头。固定「CSP 在前、外壳样式在后」的相对顺序：
 * 连续两次 `officeDocumentHtml` 时，净化会把 CSP 删掉又注回 doctype 后，
 * 若外壳样式在前就会被弄到 CSP 前面，内容不再幂等。
 */
export function officeInsertAfterCsp(html: string, fragment: string): string {
  let at = -1;
  forEachStartTag(html, (tag) => {
    if (at !== -1 || tag.name !== "meta" || tag.unterminated) return;
    if (isStrictCspMeta(parseAttributes(tag.rawAttributes))) at = tag.end;
  });
  return at === -1
    ? insertAtDocumentStart(html, fragment)
    : `${html.slice(0, at)}${fragment}${html.slice(at)}`;
}

/**
 * 净化后的自检：还剩几处网络引用 / 可执行入口。
 * 正常输出应当是 0；非零时调用方必须拒绝（结构化降级），不能把 HTML 发进 renderer。
 */
export function officeHtmlNetworkReferences(html: string): number {
  let count = 0;
  forEachStartTag(html, (tag) => {
    if (tag.unterminated) {
      count += 1;
      return;
    }
    if (DROPPED_TAGS.has(tag.name)) {
      count += 1;
      return;
    }
    const attributes = parseAttributes(tag.rawAttributes);
    // meta：我们那份严格 CSP 本身是安全的（自检也会在已注入的文档上跑）；其余 http-equiv 都算
    if (tag.name === "meta") {
      const hasHttpEquiv = attributes.some((attribute) => attribute.name.toLowerCase() === "http-equiv");
      if (hasHttpEquiv && !isStrictCspMeta(attributes)) count += 1;
    }
    // style 的正文是 raw text，单独判；未闭合也算不安全
    if (tag.name === "style") {
      const content = tag.raw === null ? null : html.slice(tag.end, tag.raw.contentEnd);
      if (content === null || !cssIsOffline(content)) count += 1;
    }
    for (const attribute of attributes) {
      const attributeName = attribute.name.toLowerCase();
      if (attributeName === "srcdoc") {
        count += 1;
        continue;
      }
      if (attributeName === "style") {
        if (attribute.value === null || attribute.value.includes("&") || !cssIsOffline(attribute.value)) count += 1;
        continue;
      }
      if (CSS_URL_ATTRIBUTES.has(attributeName)) {
        if (attribute.value === null || !cssUrlValuesAreOffline(attribute.value)) count += 1;
        continue;
      }
      if (URL_ATTRIBUTES.has(attributeName)) {
        if (attribute.value === null || !isSafeUrlValue(tag.name, attributeName, attribute.value)) count += 1;
      }
    }
  });
  return count;
}

export interface OfficeSanitizedHtml {
  /** 净化后的整份文档（含注入的 CSP） */
  html: string;
  /** 净化后的残留网络引用数（> 0 时调用方必须拒绝，不得送进 renderer） */
  networkReferences: number;
}

/** officecli 的 HTML → 可安全塞进 sandbox iframe 的整份文档 */
export function sanitizeOfficeHtml(input: string): OfficeSanitizedHtml {
  let html = stripComments(input);
  html = stripPairedElements(html);
  html = truncateUnclosedForeign(html);
  html = sanitizeStyleBlocks(html);
  html = rewriteTags(html);
  html = dropStrayClosingTags(html);
  const networkReferences = officeHtmlNetworkReferences(html);
  return { html: injectOfficeCsp(html), networkReferences };
}
