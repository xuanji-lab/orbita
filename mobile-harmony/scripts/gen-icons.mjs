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
  'arrow-down',
  'arrow-up',
  'bell-off',
  'bot',
  'chevron-down',
  'chevron-left',
  'chevron-right',
  'chevron-up',
  'check',
  'circle-stop',
  'clock',
  'folder',
  'folder-open',
  'laptop',
  'list',
  'search',
  'settings',
  'triangle-alert',
  'undo-2',
  'wifi-off',
  'x',
];

const TAGS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse']);
const NUMERIC = new Set(['cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'width', 'height']);

/** 每个 path 命令的参数个数（SVG 1.1） */
const ARITY = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

/**
 * 把 SVG 的隐式命令简写展开成显式命令。
 *
 * lucide 爱写 `m21 21-4.34-4.34`（moveto 后紧跟的坐标对按 lineto 续），但 ArkUI 的
 * Path.commands 只认显式命令字母，隐式那一段会被丢掉——search 的手柄、triangle-alert
 * 的底边就是这么没的（画出来只剩一个空圆）。生成时逐组补上命令字母。
 */
function normalizePath(d) {
  const tokens = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) ?? [];
  const parts = [];
  let i = 0;
  while (i < tokens.length) {
    const cmd = tokens[i];
    i += 1;
    const arity = ARITY[cmd.toUpperCase()];
    if (arity === undefined) throw new Error(`不认识的 path 命令 ${cmd}：${d}`);
    if (arity === 0) {
      parts.push(cmd);
      continue;
    }
    const args = [];
    while (i < tokens.length && !/[a-zA-Z]/.test(tokens[i])) {
      args.push(tokens[i]);
      i += 1;
    }
    if (args.length === 0 || args.length % arity !== 0) {
      throw new Error(`path 参数个数不对（${cmd} 有 ${args.length} 个）：${d}`);
    }
    for (let n = 0; n < args.length; n += arity) {
      // 同一命令的后续坐标组：M 变 L、m 变 l，其余重复自身
      const next = n === 0 ? cmd : cmd === 'M' ? 'L' : cmd === 'm' ? 'l' : cmd;
      parts.push(`${next} ${args.slice(n, n + arity).join(' ')}`);
    }
  }
  return parts.join(' ');
}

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
      if (key === 'd') el.d = normalizePath(value);
      else if (key === 'points') el.points = parsePoints(value);
      else if (NUMERIC.has(key)) el[key] = Number(value);
      else if (key === 'fill' && value !== 'none') el.fill = value;
    }
    // <circle> 统一转成等价 <path>（两段绝对弧），与其余图元走同一条 Path 渲染路径：
    // Circle 组件 + position() 在 Stack 里不参与布局，和 24×24 坐标系的缩放叠在一起时
    // 会出怪（search 的圆画出来了、圆里的手柄却没画）。
    if (tag === 'circle' && el.r !== undefined) {
      const cx = el.cx ?? 0;
      const cy = el.cy ?? 0;
      const r = el.r;
      out.push({ tag: 'path', d: `M ${cx - r} ${cy} a ${r} ${r} 0 1 0 ${r * 2} 0 a ${r} ${r} 0 1 0 ${-r * 2} 0` });
      continue;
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

/**
 * 合并子路径时把每段的首个指令改成绝对指令。
 *
 * 一个 SVG 图标的多个 `<path>` 会被拼成一条 commands，而每段 `<path>` 自己的起点是 (0,0)：
 * 所以段首的 `m19 12` 等价于绝对 `M 19 12`。拼在一起后若还留着小写 m，它就变成相对
 * **上一段终点** 的位移（arrow-down 的箭头会画到画布外、x 的第二笔也会跑掉）。
 * 段首指令相对原点就是绝对坐标，统一大写不改变几何。
 */
function absoluteStart(d) {
  if (d === '') return d;
  const first = d.charAt(0);
  const upper = first.toUpperCase();
  return first === upper ? d : upper + d.slice(1);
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
    // 合并成一条 path：Shape 只接受静态子节点（不能用 ForEach），
    // 而多子节点又要按 viewPort 缩放，唯一稳的写法是单条 commands + viewPort。
    const merged = entry.elements
      .map((el) => absoluteStart(el.d ?? ''))
      .filter((d) => d !== '')
      .join(' ')
      .replace(/'/g, "\\'");
    lines.push(`const ${constant}: string = '${merged}';`);
    lines.push('');
  }
  lines.push('/** 按名字取合并后的 path；名字不认识就回空串（画出来是空的，不会崩） */');
  lines.push('export function iconPath(name: string): string {');
  for (const entry of table) {
    const constant = entry.name.toUpperCase().replace(/-/g, '_');
    lines.push(`  if (name === '${entry.name}') {`);
    lines.push(`    return ${constant};`);
    lines.push('  }');
  }
  lines.push("  return '';");
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

writeFileSync(OUT, build());
console.log(`写好了 ${OUT}（${ICONS.length} 个图标）`);
