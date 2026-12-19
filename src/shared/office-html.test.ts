/**
 * Office 预览 HTML 净化的验收：离线自包含（无外部脚本 / 样式 / 图片 / iframe）、
 * 无事件属性与 javascript: URL、CSS 转义与 HTML 实体绕过、正常预览保真、净化幂等。
 *
 * 这份实现是字符串级的保守净化（理由见 shared/office-html.ts 顶注释）；下面的用例就是
 * 它的边界：每一条「删掉了什么」都配一条「留下了什么」，防止净化过度把正常表格也删掉。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  OFFICE_PREVIEW_CSP,
  officeCspMetaTag,
  officeHtmlHasStrictCsp,
  officeHtmlNetworkReferences,
  sanitizeOfficeHtml,
} from "./office-html.ts";

/** 一份接近真实 officecli 输出的 xlsx 片段（表格 / 内联样式 / data URI 图） */
const XLSX_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>report.xlsx</title>
<style>
body { font-family: 'Segoe UI', sans-serif; }
table { border-collapse: collapse; }
.cell { color: #333; }
</style>
</head>
<body>
<div class="sheet-tab" data-path="/Sheet1" data-sheet="0">Sheet1</div>
<table>
<tr><th class="row-header">1</th><td class="cell" data-path="/Sheet1/A1" style="background:#eef">季度报表</td></tr>
<tr><td data-path="/Sheet1/A2">42</td><td><img alt="logo" src="data:image/png;base64,iVBORw0KGgo="></td></tr>
</table>
</body>
</html>`;

describe("离线净化：脚本 / 框架 / 外部资源", () => {
  test("script 连内容删掉（含 importmap 与 CDN 依赖），PPT 不会再往外拉 three.js", () => {
    const html = `<!DOCTYPE html><html><head>
<script type="importmap">{"imports":{"three":"https://d.officecli.ai/assets/three.module.js"}}</script>
</head><body><script>steal()</script><p>Q3</p></body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(/<script/i.test(clean), false);
    assert.equal(clean.includes("officecli.ai"), false);
    assert.equal(clean.includes("steal()"), false);
    assert.match(clean, /Q3/);
  });

  test("iframe / object / embed / frame / link / base 删掉", () => {
    const html = `<html><head><link rel="stylesheet" href="https://evil/x.css"><base href="https://evil/"></head>
<body><iframe src="https://evil/frame"></iframe><object data="https://evil/o"></object><embed src="https://evil/e"><p>ok</p></body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(/<(iframe|object|embed|link|base)\b/i.test(clean), false);
    assert.equal(clean.includes("evil"), false);
    assert.match(clean, /ok/);
  });

  test("meta refresh 删掉（含 HTML 实体伪装的 http-equiv 与大小写）", () => {
    const html = `<html><head>
<meta http-equiv="refresh" content="0;url=https://evil/">
<META HTTP-EQUIV="re&#x66;resh" CONTENT="0;url=https://evil/2">
<meta charset="UTF-8">
</head><body>x</body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(/refresh/i.test(clean), false);
    assert.equal(clean.includes("evil"), false);
    assert.match(clean, /charset="UTF-8"/i);
  });

  test("未闭合的 script / style：从出现处截断（浏览器会把后面全当脚本 / 样式）", () => {
    const script = sanitizeOfficeHtml(`<html><body><p>before</p><script>alert(1)`).html;
    assert.equal(script.includes("alert(1)"), false);
    assert.match(script, /before/);

    const style = sanitizeOfficeHtml(`<html><body><p>before</p><style>@import url(https://evil/x.css)`).html;
    assert.equal(style.includes("evil"), false);
    assert.match(style, /before/);
  });
});

describe("属性净化：事件 / URL / 表单", () => {
  test("on* 事件属性：引号 / 无引号 / 大小写 / 引号后紧邻下一个属性都删干净", () => {
    const html = `<html><body>
<div onclick="steal()" onMouseOver='hover()' onfocus=bare() onerror>a</div>
<img src="data:image/png;base64,AA"onerror="alert(1)">
</body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(/\son[a-z]+\s*=/i.test(clean), false);
    assert.equal(clean.includes("steal()"), false);
    assert.equal(clean.includes("hover()"), false);
    assert.equal(clean.includes("bare()"), false);
    assert.equal(clean.includes("alert(1)"), false);
    assert.match(clean, /data:image\/png;base64,AA/);
  });

  test("javascript: / vbscript: / 实体与控制字符伪装 / 协议相对 / http 外链全部删属性", () => {
    const html = `<html><body>
<a href="javascript:alert(1)">a</a>
<a href="JaVaScRiPt:alert(2)">b</a>
<a href="jav&#x61;script:alert(3)">c</a>
<a href="javascript&#58;alert(4)">d</a>
<a href="https://evil/x">e</a>
<a href="//evil/y">f</a>
<img src="vbscript:msgbox(1)">
<img src="java\tscript:alert(5)">
<a href="data:text/html,<script>alert(6)</script>">g</a>
<a href="#anchor">ok</a>
</body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(/javascript/i.test(clean), false);
    assert.equal(/vbscript/i.test(clean), false);
    assert.equal(clean.includes("evil"), false);
    assert.match(clean, /href="#anchor"/);
    // 文本与元素本身还在（只删属性 / 危险值）
    for (const text of ["a", "b", "c", "d", "e", "f", "g"]) assert.match(clean, new RegExp(`>${text}<`));
  });

  test("srcset / srcdoc / form action 一律删（多 URL 清单与内联文档的解析太滑）", () => {
    const html = `<html><body><img src="data:image/png;base64,AA" srcset="https://evil/1x.png 1x">
<iframe srcdoc="<script>alert(1)</script>"></iframe>
<form action="https://evil/post"><button formaction="https://evil/2">go</button></form></body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(clean.includes("evil"), false);
    assert.equal(/srcset|srcdoc|formaction/i.test(clean), false);
    assert.equal(/<iframe/i.test(clean), false);
  });
});

describe("CSS：@import / 外部 url() / 转义与实体绕过", () => {
  test("style 块里的 @import 与外部 url()：整块丢弃，登记为不安全", () => {
    const css = `<html><head><style>@import "https://evil/a.css"; body{background:url(https://evil/b.png)}</style></head><body><p>x</p></body></html>`;
    const { html: clean } = sanitizeOfficeHtml(css);
    assert.equal(clean.includes("evil"), false);
    assert.equal(/<style>/i.test(clean), false);
    assert.match(clean, /x/);
  });

  test("CSS 转义：u\\72l( 与 @im\\70 ort 先解码再判断", () => {
    const escapedUrl = `<html><head><style>body{background:u\\72l(https://evil/x.png)}</style></head><body>x</body></html>`;
    assert.equal(sanitizeOfficeHtml(escapedUrl).html.includes("evil"), false);

    const escapedImport = `<html><head><style>@im\\70 ort "https://evil/x.css";</style></head><body>x</body></html>`;
    assert.equal(sanitizeOfficeHtml(escapedImport).html.includes("evil"), false);
  });

  test("style 属性：外部 url() / 实体伪装的 url( / 协议相对都丢掉整个属性", () => {
    const html = `<html><body>
<div id="a" style="background:url(//evil/a.png)">a</div>
<div id="b" style="background:&#117;rl(https://evil/b.png)">b</div>
<div id="c" style="color:#333">c</div>
</body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(clean.includes("evil"), false);
    assert.equal(/(id="[ab]"[^>]*style=)/i.test(clean), false);
    assert.match(clean, /id="c" style="color:#333"/);
  });

  test("scroll-behavior: smooth 不被当成 IE 的 behavior: 误杀（整份 PPT 样式曾被这样删掉）", () => {
    const html = `<html><head><style>.main{scroll-behavior:smooth;padding:20px}</style></head><body>x</body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.match(clean, /scroll-behavior:smooth/);
    assert.match(clean, /padding:20px/);
  });

  test("data: 的 @font-face / 背景图保留（离线资源不受影响）", () => {
    const html = `<html><head><style>
@font-face{font-family:x;src:url(data:font/woff2;base64,AAAA)}
body{background:url("data:image/png;base64,BBBB")}
</style></head><body>x</body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.match(clean, /@font-face/);
    assert.match(clean, /data:font\/woff2;base64,AAAA/);
    assert.match(clean, /data:image\/png;base64,BBBB/);
  });
});

describe("正常预览保真（P0-6）", () => {
  test("文字 / 表格 / 内联样式 / data URI 图片都保留，脚本一个不剩", () => {
    const { html: clean, networkReferences } = sanitizeOfficeHtml(XLSX_HTML);
    assert.equal(networkReferences, 0);
    assert.match(clean, /季度报表/);
    assert.equal((clean.match(/<td\b/g) ?? []).length, XLSX_HTML.match(/<td\b/g)?.length);
    assert.match(clean, /style="background:#eef"/);
    assert.match(clean, /\/Sheet1\/A1/);
    assert.match(clean, /data:image\/png;base64,iVBORw0KGgo=/);
    assert.match(clean, /border-collapse/);
    assert.equal(/<script/i.test(clean), false);
  });

  test("非 SVG 的自闭合元素保持自闭合，SVG 整块删、后面的兄弟节点留下", () => {
    const html = `<html><body><svg viewBox="0 0 10 10"><path d="M0 0 L10 10" /></svg><br/><p>KEEP</p></body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(/<svg|<path/i.test(clean), false);
    assert.match(clean, /<br\s*\/>/);
    assert.match(clean, /KEEP/);
  });
});

describe("CSP 注入不被 <head> 字面量破坏（验收 P0-4/P0-5）", () => {
  const cases: [string, string][] = [
    ["style 文本里的 <head>", `<html><body><style>.a::after{content:"<head>"}</style><p>ok</p></body></html>`],
    ["属性值里的 <head>", `<html><body><div title="<head>">x</div><p>ok</p></body></html>`],
    ["title 里的 <head>", `<html><head><title><head></title></head><body><p>ok</p></body></html>`],
    ["正文里的孤立 <head>", `<html><body><p><head></p><p>ok</p></body></html>`],
  ];
  for (const [label, dirty] of cases) {
    test(`${label}：严格 CSP 只有一条、在第一个标签位置，连续净化稳定`, () => {
      const once = sanitizeOfficeHtml(dirty).html;
      const twice = sanitizeOfficeHtml(once).html;
      assert.equal(twice, once);
      assert.equal((once.match(/Content-Security-Policy/gi) ?? []).length, 1);
      assert.equal(officeHtmlHasStrictCsp(once), true);
      const meta = once.search(/<meta\b/i);
      const htmlTag = once.search(/<html\b/i);
      assert.ok(meta !== -1 && (htmlTag === -1 || meta < htmlTag), "CSP meta 必须在文档最前（doc 开头 / doctype 后）");
    });
  }

  test("style 文本里的 `<head>` 原样保留（不能当标签改 CSS）", () => {
    const dirty = `<html><body><style>.a::after{content:"<head>"}</style><p>ok</p></body></html>`;
    assert.match(sanitizeOfficeHtml(dirty).html, /content:"<head>"/);
  });
});

describe("SVG / MathML 整段删除（验收第 3 轮 foreign content）", () => {
  test("svg / math 的 title / style 里藏的元素不会进入 DOM", () => {
    const html = `<html><body>
<svg><title><img src="https://evil.invalid/x.png" onerror="alert(1)"></title></svg>
<svg><style><img src="https://evil.invalid/x.png" onerror="alert(1)"></style></svg>
<math><title><img src="https://evil.invalid/x.png" onerror="alert(1)"></title></math>
<p>KEEP</p></body></html>`;
    const { html: clean, networkReferences } = sanitizeOfficeHtml(html);
    assert.equal(networkReferences, 0);
    assert.equal(/<svg|<math|<img|onerror|evil/i.test(clean), false);
    assert.match(clean, /KEEP/);
  });

  test("未闭合的 script / iframe / svg / math：从开标签处截断，不进 DOM", () => {
    const script = sanitizeOfficeHtml(`<html><body><p>before</p><svg><title><script>alert(1)</title></svg>`).html;
    assert.equal(/<svg|<script|alert/i.test(script), false);
    assert.match(script, /before/);

    const frame = sanitizeOfficeHtml(`<html><body><p>before</p><svg><title><iframe src="https://evil.invalid/frame"></title></svg>`).html;
    assert.equal(/<svg|<iframe|evil/i.test(frame), false);
    assert.match(frame, /before/);

    const unclosed = sanitizeOfficeHtml(`<html><body><p>before</p><math><title><img src="https://evil.invalid/x.png" onerror="alert(1)"></body></html>`).html;
    assert.equal(/<math|<img|evil/i.test(unclosed), false);
    assert.match(unclosed, /before/);
  });

  test("SMIL animate / set 随 svg 整块删掉（外链与事件一起消失）", () => {
    const html = `<html><body><svg><rect><animate attributeName="fill" values="url(https://evil.invalid/fill)"/><set attributeName="href" to="https://evil.invalid/x"/></rect></svg><p>KEEP</p></body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(/<svg|<animate|<set|evil/i.test(clean), false);
    assert.match(clean, /KEEP/);
  });

  test("data URI 的普通图片照旧保留（只删 svg/math 容器）", () => {
    const html = `<html><body><img alt="logo" src="data:image/png;base64,AA"><p>KEEP</p></body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.match(clean, /src="data:image\/png;base64,AA"/);
  });
});

describe("SVG / CSS 的隐藏 URL（验收 P0-4）", () => {
  test("SVG 整段删除；非 SVG 元素上的 presentation URL 仍按 URL 判", () => {
    const html = `<html><body><svg><rect fill="url(https://evil/fill)" filter="url(https://evil/f)"/></svg>
<div fill="url(https://evil/div)">a</div><div fill="red">b</div></body></html>`;
    const { html: clean, networkReferences } = sanitizeOfficeHtml(html);
    assert.equal(networkReferences, 0);
    assert.equal(/<svg|evil/i.test(clean), false);
    assert.match(clean, /fill="red"/);
  });

  test("CSS image-set / image() 的裸字符串 URL：整段样式拒绝", () => {
    const html = `<html><head><style>.a{background-image:image-set("https://evil/a.png" 1x)} .b{background:image("https://evil/b.png")}</style></head><body>x</body></html>`;
    const { html: clean, networkReferences } = sanitizeOfficeHtml(html);
    assert.equal(networkReferences, 0);
    assert.equal(clean.includes("evil"), false);
    assert.equal(/<style>/i.test(clean), false);
  });

  test("自检会数出原始 SVG / image-set 外链（不是净化后才为 0）", () => {
    const dirty = `<html><body><svg><rect fill="url(https://evil/f)"/></svg><style>.a{background:image-set("https://evil/a" 1x)}</style></body></html>`;
    assert.ok(officeHtmlNetworkReferences(dirty) >= 2);
  });
});

describe("重复属性 / style 开标签（验收 P0-5）", () => {
  test("meta 有两个 http-equiv（第一个为空）也整标签删，最后只剩严格 CSP", () => {
    const html = `<html><head><meta http-equiv="" http-equiv="Content-Security-Policy" content="default-src *"></head><body><p>ok</p></body></html>`;
    const { html: clean, networkReferences } = sanitizeOfficeHtml(html);
    assert.equal(networkReferences, 0);
    assert.equal(clean.includes("default-src *"), false);
    assert.equal((clean.match(/Content-Security-Policy/gi) ?? []).length, 1);
    assert.equal(officeHtmlHasStrictCsp(clean), true);
  });

  test("style 开标签的引号里有 >：按引号扫描，onerror 删、title 与 CSS 保留", () => {
    const html = `<html><head><style title="a>b" onerror="alert(1)">p{color:red}</style></head><body><p>ok</p></body></html>`;
    const { html: clean } = sanitizeOfficeHtml(html);
    assert.equal(/onerror/i.test(clean), false);
    assert.match(clean, /<style title="a>b">p\{color:red\}<\/style>/);
    assert.equal(sanitizeOfficeHtml(clean).html, clean);
  });
});

describe("CSP 与自检", () => {
  test("注入严格 CSP（无外链、无脚本、只放行 data: 与内联样式），且只注入一次", () => {
    const { html: clean } = sanitizeOfficeHtml(XLSX_HTML);
    assert.match(clean, /Content-Security-Policy/);
    assert.ok(clean.includes(OFFICE_PREVIEW_CSP));
    assert.equal((clean.match(/Content-Security-Policy/gi) ?? []).length, 1);
    assert.match(clean, /default-src 'none'/);
    assert.match(clean, /img-src data:/);
    assert.equal(clean.includes("blob:"), false);
    assert.equal(officeHtmlHasStrictCsp(clean), true);
    assert.equal(officeHtmlHasStrictCsp(XLSX_HTML), false);
    // 有 head：CSP 在 head 里、正文之前
    assert.ok(clean.indexOf("Content-Security-Policy") < clean.indexOf("<table"));
  });

  test("文件自带的宽 CSP 全删，外链/脚本照删，最终只留严格策略", () => {
    const hostile = `<html><head>
<meta http-equiv="Content-Security-Policy" content="default-src *; script-src *; img-src *">
<META HTTP-EQUIV="Content-Security-Policy" CONTENT="default-src *">
</head><body><script src="https://evil/x.js"></script><img src="https://evil/x.png"><p>ok</p></body></html>`;
    const { html: clean, networkReferences } = sanitizeOfficeHtml(hostile);
    assert.equal(networkReferences, 0);
    assert.equal(clean.includes("evil"), false);
    assert.equal(/<script/i.test(clean), false);
    assert.equal((clean.match(/Content-Security-Policy/gi) ?? []).length, 1);
    assert.ok(clean.includes(`content="${OFFICE_PREVIEW_CSP}"`));
    assert.equal(/default-src\s*\*/i.test(clean), false);
    // 自己注入的严格策略能被认出来（渲染层据此跳过重复注入）
    assert.equal(officeHtmlHasStrictCsp(clean), true);
  });

  test("宽 CSP 文档连续净化两遍：内容稳定，且不会积累 CSP", () => {
    const hostile = `<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body><p>x</p></body></html>`;
    const once = sanitizeOfficeHtml(hostile).html;
    const twice = sanitizeOfficeHtml(once).html;
    assert.equal(twice, once);
    assert.equal((twice.match(/Content-Security-Policy/gi) ?? []).length, 1);
  });

  test("净化幂等：同一份 HTML 过两遍结果一致", () => {
    const once = sanitizeOfficeHtml(XLSX_HTML).html;
    assert.equal(sanitizeOfficeHtml(once).html, once);
  });

  test("自检计数：原始 HTML 的外链会被数出来，净化后归零", () => {
    const dirty = `<html><body><img src="https://evil/x.png"><a href="//evil/y">y</a><style>@import "https://evil/z.css";</style></body></html>`;
    assert.ok(officeHtmlNetworkReferences(dirty) >= 3);
    assert.equal(officeHtmlNetworkReferences(sanitizeOfficeHtml(dirty).html), 0);
  });

  test("CSP meta 串与常量一致（主进程 / renderer 两边不漂移）", () => {
    assert.equal(officeCspMetaTag(), `<meta http-equiv="Content-Security-Policy" content="${OFFICE_PREVIEW_CSP}">`);
  });
});
