/**
 * 侧栏列表的滚动条位置（styles.css 的 .sidebar / .sidebar-list / .team-card，Sidebar.tsx 的拖宽热区）：
 * 从样式里读出数，按「有滚动条 / 没有」两种情况把几何算一遍。
 * 滑块在滚动条轨道里离轨道左缘 2px（Chromium 的细滚动条），macOS 浮层滚动条量出来是 0 宽。
 */
import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { readSource } from "../../../shared/source-text.test-util.ts";

const read = (path: string): string => readSource(new URL(path, import.meta.url));
const css = read("../styles.css");
const sidebar = read("./Sidebar.tsx");
const spacing = read("../../../../design-system/tokens/spacing.css");

const tokens = new Map<string, number>();
for (const match of spacing.matchAll(/(--space-[\w-]+):\s*(-?[\d.]+)px;/g)) tokens.set(match[1] ?? "", Number(match[2]));

function rule(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  ok(start >= 0, `styles.css 里没有 ${selector}`);
  return css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
}

function declaration(body: string, property: string): string {
  const match = new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`).exec(body);
  ok(match !== null, `没有 ${property}`);
  return (match[1] ?? "").trim();
}

/** calc 里只有 + − × 和括号、长度都是 px：把 var() 换成数再算 */
function evaluate(expression: string, vars: Record<string, number> = {}): number {
  const text = expression
    .replace(/var\((--[\w-]+)(?:,\s*([^)]+))?\)/g, (_, name: string, fallback: string | undefined) => {
      const value = vars[name] ?? tokens.get(name) ?? (fallback === undefined ? undefined : Number.parseFloat(fallback));
      ok(value !== undefined, `不认识 ${name}`);
      return `(${value})`;
    })
    .replace(/calc/g, "")
    .replace(/px/g, "");
  let at = 0;
  const peek = (): string => text.slice(at).trimStart()[0] ?? "";
  const take = (): string => {
    while (text[at] === " ") at += 1;
    return text[at++] ?? "";
  };
  const atom = (): number => {
    if (text.slice(at).trimStart().startsWith("min(")) {
      while (text[at] === " ") at += 1;
      at += 3;
      take();
      const values = [sum()];
      while (peek() === ",") {
        take();
        values.push(sum());
      }
      strictEqual(take(), ")");
      return Math.min(...values);
    }
    if (peek() === "(") {
      take();
      const value = sum();
      strictEqual(take(), ")");
      return value;
    }
    if (peek() === "-") {
      take();
      return -atom();
    }
    while (text[at] === " ") at += 1;
    const match = /^[\d.]+/.exec(text.slice(at));
    ok(match !== null, `算不了：${expression}`);
    at += match[0].length;
    return Number(match[0]);
  };
  const product = (): number => {
    let value = atom();
    while (peek() === "*") {
      take();
      value *= atom();
    }
    return value;
  };
  const sum = (): number => {
    let value = product();
    while (peek() === "+" || peek() === "-") value = take() === "+" ? value + product() : value - product();
    return value;
  };
  const value = sum();
  strictEqual(text.slice(at).trim(), "", `没算完：${expression}`);
  return value;
}

/** 按顶层空格切开简写（括号里的空格不算） */
function words(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let word = "";
  for (const char of value) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === " " && depth === 0) {
      if (word !== "") out.push(word);
      word = "";
    } else word += char;
  }
  if (word !== "") out.push(word);
  return out;
}

const WIDTH = 288;
const THUMB_INSET = 2;
const space = (name: string): number => tokens.get(name) ?? Number.NaN;
// 坐标以 .layer 左缘为 0：侧栏从 --space-3 起（两层之间的缝），内边距 --space-3，再往右是同样宽的缝，然后是对话面
const asideRight = space("--space-3") + WIDTH;
const contentLine = asideRight - space("--space-3");
const panelLeft = asideRight + space("--space-3");

function geometry(scrollbar: number) {
  const list = rule(".sidebar-list");
  const scrollRight = contentLine - evaluate(declaration(list, "margin-right"));
  const contentRight = scrollRight - scrollbar - evaluate(declaration(list, "padding-right"), { "--sidebar-scrollbar": scrollbar });
  const card = words(declaration(rule(".team-card"), "margin"));
  const cardRight = contentRight - evaluate(card[1] ?? "");
  return { scrollRight, contentRight, cardRight, thumbLeft: scrollRight - scrollbar + THUMB_INSET };
}

describe("侧栏滚动条落在侧栏右边的缝里（读样式算几何）", () => {
  it("有没有滚动条，内容右缘都停在侧栏内容线上：卡片不变宽、不挪，字不比没有滚动条时少", () => {
    for (const bar of [0, 10, 15]) {
      const g = geometry(bar);
      strictEqual(g.contentRight, contentLine, `滚动条 ${bar}px 时内容右缘挪了`);
      strictEqual(g.cardRight, geometry(0).cardRight, `滚动条 ${bar}px 时卡片右缘挪了`);
    }
  });

  it("滚动条在对话面左边，卡片右缘离滑块至少 --space-2", () => {
    const g = geometry(10);
    ok(g.scrollRight <= panelLeft, "滚动区伸到对话面上了");
    ok(g.thumbLeft - g.cardRight >= space("--space-2"), `卡片离滑块只有 ${g.thumbLeft - g.cardRight}px`);
  });

  it("侧栏的裁剪往外留够，滚动条不被裁", () => {
    const aside = rule(".sidebar");
    strictEqual(declaration(aside, "overflow"), "clip");
    ok(geometry(10).scrollRight - asideRight <= evaluate(declaration(aside, "overflow-clip-margin")), "滚动条伸出侧栏的部分会被裁掉");
    ok(!/overflow:\s*"hidden"/.test(sidebar.slice(sidebar.indexOf("<aside"), sidebar.indexOf("<aside") + 1200)), "aside 的行内样式又写回了 overflow: hidden");
  });

  it("拖宽热区与滚动条轨道一个像素都不共用：任何侧栏宽、任何滚动条宽，热区右缘都不过轨道左缘", () => {
    const left = /left: `(calc\(min\([^`]+\))`,/.exec(sidebar);
    ok(left !== null, "拖宽热区的位置换了写法，这条测试要跟着改");
    ok(left[1]?.includes("${listEdges.edges.gap}px"), "热区不再跟着量出来的滚动条宽让位");
    const zone = sidebar.slice(sidebar.indexOf("onPointerDown={startResize}"), sidebar.indexOf("onPointerDown={startResize}") + 900);
    const width = /\bwidth: "(var\(--space-[\w-]+\))"/.exec(zone);
    ok(width !== null, "热区宽度换了写法");
    const zoneWidth = evaluate(width[1] ?? "");
    ok(zoneWidth >= 4, `热区只剩 ${zoneWidth}px`);
    for (const sidebarWidth of [240, 288, 400]) {
      for (const bar of [0, 8, 10, 11, 12, 13, 15, 17]) {
        const expression = (left[1] ?? "").replaceAll("${width}", String(sidebarWidth)).replaceAll("${listEdges.edges.gap}", String(bar));
        const zoneLeft = evaluate(expression);
        const zoneRight = zoneLeft + zoneWidth;
        const asideEdge = space("--space-3") + sidebarWidth;
        const trackLeft = asideEdge + space("--space-3") - bar;
        ok(zoneRight <= trackLeft, `侧栏 ${sidebarWidth}、滚动条 ${bar}px：热区 [${zoneLeft}, ${zoneRight}) 压到轨道 [${trackLeft}, …) 上了`);
        ok(zoneRight <= asideEdge, `侧栏 ${sidebarWidth}、滚动条 ${bar}px：热区伸出侧栏外缘`);
        if (bar <= space("--space-3")) {
          strictEqual(zoneRight, asideEdge, `滚动条 ${bar}px 落在缝里时，热区贴着侧栏外缘`);
          ok(zoneLeft >= asideEdge - space("--space-3") + space("--space-2"), "热区压到卡片上了");
        }
      }
    }
  });

  it("每个页签都量滚动条宽、交给 .sidebar-list：不只编排页", () => {
    ok(sidebar.includes("const listEdges = useScrollEdges();"), "量滚动条宽又只在某些页签开");
    ok(sidebar.includes('className="scroll sidebar-list"'));
    ok(sidebar.includes('"--sidebar-scrollbar": `${listEdges.edges.gap}px`'), "--sidebar-scrollbar 不再无条件取量出来的宽");
  });
});
