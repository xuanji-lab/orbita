/**
 * 生成 entry/src/main/ets/ui/Icons.gen.ets：把 app 用到的 lucide 图标从图标源目录转成 ArkUI 能画的
 * 元素表（tag + 几何属性 + 路径 d），照安卓端 `mobile/scripts/gen-icons.ts` 的做法，输出改成 ArkTS。
 *
 * 图标源（与桌面同一份 lucide-static@1.33.0，viewBox 一律 0 0 24 24）：
 * 1. `design-system/assets/icons/lucide/<name>.svg`（设计系统真源）；
 * 2. 设计系统里还没有的，放 `mobile-harmony/assets/icons/<name>.svg`（目前只有 laptop / wifi-off /
 *    circle-stop 三个，逐个从 origin/feat/mobile-android 的同一版文件拷来，不动 #570 的目录）。
 *
 * 重跑：在 `mobile-harmony/` 下 `node scripts/gen-icons.mjs`（只读文件、只写这一个 .ets，不进 app 构建）。
 * 新加图标：把名字加进 ICONS，确认源目录里有那个 svg，再跑一次。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const DESIGN_ICONS = join(REPO, 'design-system', 'assets', 'icons', 'lucide');
const LOCAL_ICONS = join(HERE, '..', 'assets', 'icons');
const OUT = join(HERE, '..', 'entry', 'src', 'main', 'ets', 'ui', 'Icons.gen.ets');

/** 这一版 app 用到的图标（都用得上，少一个都会画不出来） */
const ICONS = [
  'arrow-up',
  'bot',
  'chevron-down',
  'chevron-left',
  'chevron-right',
  'chevron-up',
  'circle-stop',
  'clock',
  'folder',
  'folder-open',
  'laptop',
  'list',
  'search',
  'triangle-alert',
  'wifi-off',
  'x',
];

const TAGS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse']);
const NUMERIC = new Set(['cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'width', 'height']);

function sourceOf(name) {
  const design = join(DESIGN_ICONS, `${name}.svg`);
  if (existsSync(design)) return design;
  const local = join(LOCAL_ICONS, `${name}.svg`);
  if (existsSync(local)) return local;
  throw new Error(`找不到图标 ${name}.svg（设计系统与 mobile-harmony/assets/icons 都没有）`);
}

function parsePoints(raw) {
  return raw
    .trim()
    .split(/\s+/)
    .filter((pair) => pair !== '')
    .map((pair) => pair.split(',').map((value) => Number(value)));
}

function parseIcon(svg, name) {
  const body = svg.replace(/<svg[^>]*>/, '').replace(/<\/svg>/, '').replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  for (const match of body.matchAll(/<(\w+)([^>]*?)\/?>/g)) {
    const tag = match[1] ?? '';
    if (!TAGS.has(tag)) {
      if (tag.startsWith('/')) continue;
      throw new Error(`${name}.svg 里有渲染器不认识的元素 <${tag}>`);
    }
    const el = { tag };
    for (const attr of (match[2] ?? '').matchAll(/([\w-]+)="([^"]*)"/g)) {
      const key = attr[1] ?? '';
      const value = attr[2] ?? '';
      if (key === 'd') el.d = value;
      else if (key === 'points') el.points = parsePoints(value);
      else if (NUMERIC.has(key)) el[key] = Number(value);
      else if (key === 'fill' && value !== 'none') el.fill = value;
    }
    out.push(el);
  }
  return out;
}

function literal(el) {
  const parts = [`tag: '${el.tag}'`];
  if (el.d !== undefined) parts.push(`d: '${el.d.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
  for (const key of ['cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height']) {
    if (el[key] !== undefined) parts.push(`${key}: ${el[key]}`);
  }
  if (el.points !== undefined) parts.push(`points: ${JSON.stringify(el.points)}`);
  if (el.fill !== undefined) parts.push(`fill: '${el.fill}'`);
  return `  { ${parts.join(', ')} },`;
}

function build() {
  const table = ICONS.map((name) => ({ name, elements: parseIcon(readFileSync(sourceOf(name), 'utf8'), name) }));
  const lines = [];
  lines.push('// 由 mobile-harmony/scripts/gen-icons.mjs 生成，**不要手改**。');
  lines.push('// 源：design-system/assets/icons/lucide/（lucide-static@1.33.0）+ mobile-harmony/assets/icons/ 里补的三个。');
  lines.push('// 重跑：在 mobile-harmony/ 下 node scripts/gen-icons.mjs');
  lines.push('');
  lines.push('/** 一个 SVG 图元：tag 决定画什么，其余字段是按 viewBox 0 0 24 24 的坐标 */');
  lines.push('export interface IconElement {');
  lines.push('  tag: string;');
  lines.push('  d?: string;');
  lines.push('  cx?: number;');
  lines.push('  cy?: number;');
  lines.push('  r?: number;');
  lines.push('  rx?: number;');
  lines.push('  ry?: number;');
  lines.push('  x?: number;');
  lines.push('  y?: number;');
  lines.push('  x1?: number;');
  lines.push('  y1?: number;');
  lines.push('  x2?: number;');
  lines.push('  y2?: number;');
  lines.push('  width?: number;');
  lines.push('  height?: number;');
  lines.push('  points?: number[][];');
  lines.push('  fill?: string;');
  lines.push('}');
  lines.push('');
  for (const entry of table) {
    const constant = entry.name.toUpperCase().replace(/-/g, '_');
    lines.push(`const ${constant}: IconElement[] = [`);
    for (const el of entry.elements) lines.push(literal(el));
    lines.push('];');
    lines.push('');
  }
  lines.push('/** 按名字取图元表；名字不认识就回空表（画出来是空的，不会崩） */');
  lines.push('export function iconElements(name: string): IconElement[] {');
  for (const entry of table) {
    const constant = entry.name.toUpperCase().replace(/-/g, '_');
    lines.push(`  if (name === '${entry.name}') {`);
    lines.push(`    return ${constant};`);
    lines.push('  }');
  }
  lines.push('  return [];');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

writeFileSync(OUT, build());
console.log(`写好了 ${OUT}（${ICONS.length} 个图标）`);
