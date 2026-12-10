/**
 * 对话正文的轻量 Markdown（照桌面 `MarkdownBlock.tsx` 的语法面裁到第一版，不引第三方库）。
 *
 * 分两层，解析与画分开：
 * - `parseMarkdown(text): MdBlock[]` 是**纯函数**（不碰 ArkUI、不碰全局状态），块级语法拆完再拆行内，
 *   所以单测只要喂字符串、比对块表；以后要复用（比如清单预览、通知正文）也直接调它。
 * - `Markdown` 组件只负责把块表画成 ArkUI 原生组件（`Text` + `Span` + `Column` + `Scroll`），
 *   不写任何解析逻辑。
 *
 * 支持的语法（只这一批，别的原样当文字）：
 * - 标题 `#` / `##` / `###`（四级及以上、`#` 后没有空格，都当段落）
 * - 无序列表 `-` / `*` / `+`，有序列表 `1.` / `1)`；空行后仍是同类项时并回同一个列表（宽松列表），
 *   缩进两格以上的续行并进上一项
 * - 代码块 ``` 围栏（带语言名时显示在块头），行内代码 `` `...` ``
 * - 粗体 `**...**`、斜体 `*...*`、删除线 `~~...~~`、链接 `[文字](地址)`、水平线 `---` / `***` / `___`
 * - 引用块 `>`（左侧竖线 + 次级墨色，连续多行并成一块）
 * - GFM 管道表（表头 + `|---|:--:|` 分隔行 + 数据行；整表横向滚动，列宽固定不串行）
 * - 段落：段内的单个换行**保留成换行**（对话里人常拿换行排版，压成空格等于改人家原话）
 *
 * 链接**可点**：只认 `http://` / `https://`，交给系统浏览器（`startAbility` + `viewData`）；
 * 其它协议（`file:` / `javascript:` / 相对路径）一律不上样式也不打开。
 * 图片 `![alt](url)` 仍是**占位**：显示「图片：alt」，不加载真实图片（没走网络权限，也不该在这层偷偷拉图）。
 *
 * 没做（第一版刻意不做，别在渲染层偷偷补）：嵌套列表、粗体里再套行内代码、围栏代码块里再围栏；
 * 表格单元格里不嵌块级语法（只认行内标记，行内代码里的 `|` 也会被当分隔符），围栏代码块里不做查找高亮。
 *
 * 字色与底：行内代码照设计系统——等宽 + 灰底药丸 + 链接蓝（`Palette.chatLink`，与桌面
 * `--color-chat-link` 同值）；
 * 代码块照桌面 2026-11-22 的裁决——纸色底 + 发丝线，不用 muted 灰（灰块读起来像「你的消息」）。
 */
import { common, Want } from '@kit.AbilityKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { Copy, MONO, Metrics, TOUCH, lineHeight, paletteOf } from 'common';

/** 代码块的最大高度（vp）：超出纵向滚动，别把一条消息撑成一整屏 */
const CODE_MAX_HEIGHT: number = 320;
/** 代码块行高：设计系统 `--line-height-code-block`（1.55），代码是内容不是界面 */
const CODE_LINE_HEIGHT: number = Math.round(Metrics.fontSizeSm * 1.55);
/** 行内代码药丸的圆角（vp），照桌面 `border-radius: var(--radius-sm)` */
const PILL_RADIUS: number = 3;
/** 无序列表的点（vp）与列表记号的占位宽 */
const BULLET_SIDE: number = 3;
const BULLET_COLUMN: number = 14;
/** 有序列表的序号列宽（vp）：两位数也放得下 */
const NUMBER_COLUMN: number = 22;
/** 表格一列的最小 / 最大宽度（vp）：太窄读不出，太宽一屏只放得下一列 */
const TABLE_CELL_MIN: number = 76;
const TABLE_CELL_MAX: number = 220;
/** 表格单元格的左右内边距（vp） */
const TABLE_CELL_PAD: number = 8;

/** 块种类（字符串常量，ArkTS 不用 enum） */
export class BlockKind {
  static readonly Paragraph: string = 'paragraph';
  static readonly Heading1: string = 'h1';
  static readonly Heading2: string = 'h2';
  static readonly Heading3: string = 'h3';
  static readonly BulletList: string = 'ul';
  static readonly NumberList: string = 'ol';
  static readonly Code: string = 'code';
  static readonly Rule: string = 'hr';
  static readonly Quote: string = 'quote';
  static readonly Table: string = 'table';
}

/** 行内的一段同风格文字（段落 / 标题 / 列表项都由它拼出来） */
export interface MdSpan {
  text: string;
  bold: boolean;
  italic: boolean;
  /** 行内代码：等宽 + 灰底药丸 + 链接蓝 */
  code: boolean;
  /** 链接目标（'' = 不是链接）；只认 http(s)，见 `openLink` */
  href: string;
  /** 删除线 `~~...~~` */
  strike: boolean;
}

/** 表格的一格：原文 + 行内片段（格内只认行内标记，不认块级语法） */
export interface MdCell {
  text: string;
  spans: MdSpan[];
}

/** 列表的一项 */
export interface MdItem {
  /** 有序列表的序号（无序列表为 0，渲染时不用） */
  index: number;
  spans: MdSpan[];
}

/** 一个块（字段按 kind 取用，其余保持默认值） */
export interface MdBlock {
  kind: string;
  /** 段落 / 标题的行内片段 */
  spans: MdSpan[];
  /** 列表项 */
  items: MdItem[];
  /** 代码块的语言名（'' = 没标） */
  lang: string;
  /** 代码块的源码，原样（含换行） */
  code: string;
  /** 表格表头（kind = table 时用） */
  head: MdCell[];
  /** 表格数据行（kind = table 时用） */
  rows: MdCell[][];
}

function spanOf(text: string, href: string, bold: boolean, italic: boolean, code: boolean): MdSpan {
  const span: MdSpan = { text: text, href: href, bold: bold, italic: italic, code: code, strike: false };
  return span;
}

function strikeSpan(text: string): MdSpan {
  const span: MdSpan = { text: text, href: '', bold: false, italic: false, code: false, strike: true };
  return span;
}

function plainSpan(text: string): MdSpan {
  return spanOf(text, '', false, false, false);
}

function textBlock(kind: string, spans: MdSpan[]): MdBlock {
  const block: MdBlock = { kind: kind, spans: spans, items: [], lang: '', code: '', head: [], rows: [] };
  return block;
}

function listBlock(kind: string, items: MdItem[]): MdBlock {
  const block: MdBlock = { kind: kind, spans: [], items: items, lang: '', code: '', head: [], rows: [] };
  return block;
}

function codeBlock(lang: string, code: string): MdBlock {
  const block: MdBlock = { kind: BlockKind.Code, spans: [], items: [], lang: lang, code: code, head: [], rows: [] };
  return block;
}

function ruleBlock(): MdBlock {
  const block: MdBlock = { kind: BlockKind.Rule, spans: [], items: [], lang: '', code: '', head: [], rows: [] };
  return block;
}

function tableBlock(head: MdCell[], rows: MdCell[][]): MdBlock {
  const block: MdBlock = { kind: BlockKind.Table, spans: [], items: [], lang: '', code: '', head: head, rows: rows };
  return block;
}

/** 行首有几个 `#`（0 = 不是标题；`#` 后必须跟空格，`####` 及以上不算） */
function headingLevel(line: string): number {
  let count: number = 0;
  while (count < line.length && line.charAt(count) === '#') {
    count++;
  }
  if (count === 0 || count > 3) {
    return 0;
  }
  if (count >= line.length || line.charAt(count) !== ' ') {
    return 0;
  }
  return count;
}

/** 水平线：三个以上同一种 `-` / `*` / `_`，中间不许有别的东西 */
function isRule(line: string): boolean {
  if (line.length < 3) {
    return false;
  }
  const mark: string = line.charAt(0);
  if (mark !== '-' && mark !== '*' && mark !== '_') {
    return false;
  }
  for (let i = 1; i < line.length; i++) {
    if (line.charAt(i) !== mark) {
      return false;
    }
  }
  return true;
}

/** 行首连续数字的个数（有序列表的序号位数） */
function digitsEnd(line: string): number {
  let n: number = 0;
  while (n < line.length) {
    const ch: string = line.charAt(n);
    if (ch < '0' || ch > '9') {
      break;
    }
    n++;
  }
  return n;
}

/** 把行首的 1~9 位数字读成序号（不用 parseInt，省掉 ArkTS 那边的重载歧义） */
function numberAt(line: string, end: number): number {
  let value: number = 0;
  for (let i = 0; i < end; i++) {
    value = value * 10 + (line.charCodeAt(i) - 48);
  }
  return value;
}

/**
 * 列表项的文字（null = 这一行不是这种列表项）。
 * 有序：`1. x` / `1) x`；无序：`- x` / `* x` / `+ x`，标记后必须有空格。
 */
function listItemText(line: string, ordered: boolean): string | null {
  if (ordered) {
    const end: number = digitsEnd(line);
    if (end === 0 || end > 9 || end >= line.length) {
      return null;
    }
    const sep: string = line.charAt(end);
    if (sep !== '.' && sep !== ')') {
      return null;
    }
    if (line.charAt(end + 1) !== ' ') {
      return null;
    }
    const rest: string = line.substring(end + 2).trim();
    return rest === '' ? null : rest;
  }
  if (line.length < 3) {
    return null;
  }
  const mark: string = line.charAt(0);
  if (mark !== '-' && mark !== '*' && mark !== '+') {
    return null;
  }
  if (line.charAt(1) !== ' ') {
    return null;
  }
  const rest: string = line.substring(2).trim();
  return rest === '' ? null : rest;
}

/** 表格一格的原文 → 单元格（行内标记照常解析） */
function cellOf(raw: string): MdCell {
  const cell: MdCell = { text: raw, spans: parseInline(raw) };
  return cell;
}

/**
 * 拆一行的单元格：两端各一根 `|` 去掉，`\|` 当字面竖线；不处理代码里的 `|`（第一版够用）。
 */
function splitCells(line: string): string[] {
  let body: string = line.trim();
  if (body.startsWith('|')) {
    body = body.substring(1);
  }
  if (body.endsWith('|')) {
    body = body.substring(0, body.length - 1);
  }
  const cells: string[] = [];
  let current: string = '';
  let i: number = 0;
  while (i < body.length) {
    const ch: string = body.charAt(i);
    if (ch === '\\' && body.charAt(i + 1) === '|') {
      current += '|';
      i += 2;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  cells.push(current.trim());
  return cells;
}

/** 分隔行的一格：`-` / `:--` / `--:` / `:-:`；GFM 只要求至少一根短横（不把 3 根当门槛） */
function isSeparatorCell(cell: string): boolean {
  let s: string = cell.trim();
  if (s.startsWith(':')) {
    s = s.substring(1);
  }
  if (s.endsWith(':')) {
    s = s.substring(0, s.length - 1);
  }
  if (s.length < 1) {
    return false;
  }
  for (let i = 0; i < s.length; i++) {
    if (s.charAt(i) !== '-') {
      return false;
    }
  }
  return true;
}

/** 这一行是不是 GFM 表格的分隔行（表头下面那一行） */
function isTableSeparator(line: string): boolean {
  const trimmed: string = line.trim();
  if (trimmed.indexOf('|') < 0) {
    return false;
  }
  const cells: string[] = splitCells(trimmed);
  if (cells.length === 0) {
    return false;
  }
  for (let i = 0; i < cells.length; i++) {
    if (!isSeparatorCell(cells[i])) {
      return false;
    }
  }
  return true;
}

/** 引用块一行去掉 `>` 与紧跟的一个空格 */
function quoteLine(raw: string): string {
  const trimmed: string = raw.trim();
  let body: string = trimmed.substring(1);
  if (body.startsWith(' ')) {
    body = body.substring(1);
  }
  return body;
}

/** 估算一段文字的显示宽度（以字号为单位）：中文 / 全角按 1，空白 0.4，拉丁与数字 0.55 */
function visualLength(text: string): number {
  let width: number = 0;
  for (let i = 0; i < text.length; i++) {
    const code: number = text.charCodeAt(i);
    if (code >= 0x2e80) {
      width += 1;
    } else if (code === 0x20) {
      width += 0.4;
    } else {
      width += 0.55;
    }
  }
  return Math.ceil(width);
}

/** 链接只认 http / https（大小写不敏感）；其余一律不打开 */
export function isWebLink(href: string): boolean {
  const lower: string = href.trim().toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

/** 有序列表项的序号（不是有序项时返回 0） */
function listItemIndex(line: string): number {
  const end: number = digitsEnd(line);
  return end === 0 ? 0 : numberAt(line, end);
}

/** 找一个落单的 `*`（`**` 是粗体记号，跳过） */
function singleStarEnd(text: string, from: number): number {
  let i: number = from;
  while (i < text.length) {
    if (text.charAt(i) === '*') {
      if (text.charAt(i + 1) === '*' || text.charAt(i - 1) === '*') {
        i++;
        continue;
      }
      return i;
    }
    i++;
  }
  return -1;
}

/**
 * 行内解析：把一段文字拆成带风格的片段。
 * 先认行内代码（里面不再解析任何标记），再认粗体、斜体、链接；认不出来就当普通字。
 * 粗体里不套行内代码、链接里不放粗体——这一版不做嵌套，宁可少认也不要把标记当正文画出来。
 */
function parseInline(text: string): MdSpan[] {
  const spans: MdSpan[] = [];
  let buffer: string = '';
  let i: number = 0;

  while (i < text.length) {
    const ch: string = text.charAt(i);

    // 行内代码：`...`
    if (ch === '`') {
      const end: number = text.indexOf('`', i + 1);
      if (end > i + 1) {
        if (buffer !== '') {
          spans.push(plainSpan(buffer));
          buffer = '';
        }
        spans.push(spanOf(text.substring(i + 1, end), '', false, false, true));
        i = end + 1;
        continue;
      }
    }

    // 粗斜体：***...***（模型爱用；不认的话会漏一个落单的星号在正文里）
    if (ch === '*' && text.charAt(i + 1) === '*' && text.charAt(i + 2) === '*') {
      const end: number = text.indexOf('***', i + 3);
      if (end > i + 3) {
        if (buffer !== '') {
          spans.push(plainSpan(buffer));
          buffer = '';
        }
        spans.push(spanOf(text.substring(i + 3, end), '', true, true, false));
        i = end + 3;
        continue;
      }
    }

    // 粗体：**...**
    if (ch === '*' && text.charAt(i + 1) === '*') {
      const end: number = text.indexOf('**', i + 2);
      if (end > i + 2) {
        if (buffer !== '') {
          spans.push(plainSpan(buffer));
          buffer = '';
        }
        spans.push(spanOf(text.substring(i + 2, end), '', true, false, false));
        i = end + 2;
        continue;
      }
    }

    // 斜体：*...*
    if (ch === '*') {
      const end: number = singleStarEnd(text, i + 1);
      if (end > i + 1) {
        if (buffer !== '') {
          spans.push(plainSpan(buffer));
          buffer = '';
        }
        spans.push(spanOf(text.substring(i + 1, end), '', false, true, false));
        i = end + 1;
        continue;
      }
    }

    // 删除线：~~...~~
    if (ch === '~' && text.charAt(i + 1) === '~') {
      const end: number = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        if (buffer !== '') {
          spans.push(plainSpan(buffer));
          buffer = '';
        }
        spans.push(strikeSpan(text.substring(i + 2, end)));
        i = end + 2;
        continue;
      }
    }

    // 图片：![alt](url) —— 第一版不加载，只给占位文字（与桌面同一口径：图不上屏）
    if (ch === '!' && text.charAt(i + 1) === '[') {
      const middle: number = text.indexOf('](', i + 2);
      if (middle >= i + 2) {
        const end: number = text.indexOf(')', middle + 2);
        if (end > middle + 2) {
          const alt: string = text.substring(i + 2, middle).trim();
          const href: string = text.substring(middle + 2, end).trim();
          if (href !== '') {
            if (buffer !== '') {
              spans.push(plainSpan(buffer));
              buffer = '';
            }
            spans.push(plainSpan(alt !== '' ? `图片：${alt}` : '图片'));
            i = end + 1;
            continue;
          }
        }
      }
    }

    // 链接：[文字](地址)
    if (ch === '[') {
      const middle: number = text.indexOf('](', i + 1);
      if (middle > i + 1) {
        const end: number = text.indexOf(')', middle + 2);
        if (end > middle + 2) {
          const label: string = text.substring(i + 1, middle);
          const href: string = text.substring(middle + 2, end).trim();
          if (label !== '' && href !== '') {
            if (buffer !== '') {
              spans.push(plainSpan(buffer));
              buffer = '';
            }
            // 只把 http(s) 当链接：其余（file: / javascript: / 相对路径）只留标签文字，
            // 不上链接色、不挂点击（不打开任何非网页目标）
            spans.push(spanOf(label, isWebLink(href) ? href : '', false, false, false));
            i = end + 1;
            continue;
          }
        }
      }
    }

    buffer += ch;
    i++;
  }

  if (buffer !== '') {
    spans.push(plainSpan(buffer));
  }
  return spans;
}

/**
 * 把 Markdown 原文拆成块表。纯函数：同样的输入永远得到同样的块表，不读全局、不碰界面。
 * 空串得到空表（界面上一行都不画）。
 */
export function parseMarkdown(text: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  if (text === '') {
    return blocks;
  }
  const lines: string[] = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let i: number = 0;

  while (i < lines.length) {
    const trimmed: string = lines[i].trim();

    // 空行：块之间只做分隔
    if (trimmed === '') {
      i++;
      continue;
    }

    // 围栏代码块：整段原样收下，里面的标记一律不认
    if (trimmed.startsWith('```')) {
      const lang: string = trimmed.substring(3).trim();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        body.push(lines[i]);
        i++;
      }
      if (i < lines.length) {
        i++;
      }
      blocks.push(codeBlock(lang, body.join('\n')));
      continue;
    }

    // 标题
    const level: number = headingLevel(trimmed);
    if (level > 0) {
      const kind: string = level === 1 ? BlockKind.Heading1 : (level === 2 ? BlockKind.Heading2 : BlockKind.Heading3);
      blocks.push(textBlock(kind, parseInline(trimmed.substring(level).trim())));
      i++;
      continue;
    }

    // 水平线（要在列表前面判：`***` 同时也是无序列表的标记）
    if (isRule(trimmed)) {
      blocks.push(ruleBlock());
      i++;
      continue;
    }

    // 表格：表头行 + 分隔行 + 数据行（GFM 管道表）
    if (trimmed.indexOf('|') >= 0 && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const head: MdCell[] = [];
      const headRaw: string[] = splitCells(trimmed);
      for (let c = 0; c < headRaw.length; c++) {
        head.push(cellOf(headRaw[c]));
      }
      const rows: MdCell[][] = [];
      i += 2;
      while (i < lines.length) {
        const line: string = lines[i].trim();
        if (line === '' || line.indexOf('|') < 0) {
          break;
        }
        const raw: string[] = splitCells(line);
        const row: MdCell[] = [];
        for (let c = 0; c < head.length; c++) {
          row.push(cellOf(c < raw.length ? raw[c] : ''));
        }
        rows.push(row);
        i++;
      }
      blocks.push(tableBlock(head, rows));
      continue;
    }

    // 引用块：连续的 `>` 行并成一块（多行保留换行）
    if (trimmed.startsWith('>')) {
      const quoted: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoted.push(quoteLine(lines[i]));
        i++;
      }
      blocks.push(textBlock(BlockKind.Quote, parseInline(quoted.join('\n'))));
      continue;
    }

    // 列表：同类项并成一个块，空行后仍是同类项也并回来
    const bullet: string | null = listItemText(trimmed, false);
    const numbered: string | null = listItemText(trimmed, true);
    if (bullet !== null || numbered !== null) {
      const ordered: boolean = numbered !== null;
      const raws: string[] = [];
      const nums: number[] = [];
      let current: string = numbered !== null ? numbered : (bullet !== null ? bullet : '');
      let currentNumber: number = ordered ? listItemIndex(trimmed) : 0;
      let next: number = i + 1;
      while (next < lines.length) {
        const raw: string = lines[next];
        const line: string = raw.trim();
        const same: string | null = listItemText(line, ordered);
        if (same !== null) {
          raws.push(current);
          nums.push(currentNumber);
          current = same;
          currentNumber = ordered ? listItemIndex(line) : 0;
          next++;
          continue;
        }
        if (line === '') {
          // 宽松列表：跳过空行，后面还是同类项就继续这一个块
          let probe: number = next + 1;
          while (probe < lines.length && lines[probe].trim() === '') {
            probe++;
          }
          if (probe < lines.length && listItemText(lines[probe].trim(), ordered) !== null) {
            next = probe;
            continue;
          }
          break;
        }
        // 换成另一种列表：交给外层另起一块
        if (listItemText(line, !ordered) !== null) {
          break;
        }
        // 缩进两格以上的续行：并进上一项
        if (raw.startsWith('  ') || raw.startsWith('\t')) {
          current = `${current} ${line}`;
          next++;
          continue;
        }
        break;
      }
      raws.push(current);
      nums.push(currentNumber);
      i = next;
      const items: MdItem[] = [];
      for (let k = 0; k < raws.length; k++) {
        const item: MdItem = { index: nums[k], spans: parseInline(raws[k]) };
        items.push(item);
      }
      blocks.push(listBlock(ordered ? BlockKind.NumberList : BlockKind.BulletList, items));
      continue;
    }

    // 段落：一直收到下一个块的开头；段内换行保留（对话里换行就是排版）
    const para: string[] = [lines[i].trimEnd()];
    i++;
    while (i < lines.length) {
      const line: string = lines[i].trim();
      if (line === '' || line.startsWith('```') || headingLevel(line) > 0 || isRule(line) || line.startsWith('>')) {
        break;
      }
      if (listItemText(line, false) !== null || listItemText(line, true) !== null) {
        break;
      }
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        break;
      }
      para.push(lines[i].trimEnd());
      i++;
    }
    blocks.push(textBlock(BlockKind.Paragraph, parseInline(para.join('\n'))));
  }

  return blocks;
}

/**
 * 正文（assistant 回话、用户气泡）的 Markdown 渲染。
 *
 * 宽度交给外面：根 Column 不写死宽度，正文按父给的约束换行——用户消息是与助手正文同宽的
 * 左对齐纸签，助手正文在 720vp 限宽里铺满。代码块例外，
 * 它写 `width('100%')`，要在气泡里也拿到整行宽度做横向滚动。
 */
/** 渲染用的一段字：命中高亮把一段切成多段后，样式位仍跟原来的 span 走 */
interface RichSeg {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
  href: string;
  strike: boolean;
  hit: boolean;
}

function segOf(text: string, span: MdSpan, hit: boolean): RichSeg {
  const seg: RichSeg = {
    text: text,
    bold: span.bold,
    italic: span.italic,
    code: span.code,
    href: span.href,
    strike: span.strike,
    hit: hit,
  };
  return seg;
}

@Component
export struct Markdown {
  /** Markdown 原文（电脑侧存的就是这个） */
  @Prop @Watch('onTextChanged') text: string = '';
  @Prop dark: boolean = false;
  /** 会话内查找的查询词（'' = 不高亮）；只高亮行内文字，代码块原样不染 */
  @Prop highlight: string = '';
  /** 这一段是不是「当前命中那一条」（true 用警示色，其余命中用信息色） */
  @Prop hitStrong: boolean = false;

  /** 解析结果（只在原文变化时重算，不放在 build 里：复制状态一变会重跑整个 build） */
  @State blocks: MdBlock[] = [];
  /** 正在显示「已复制」的代码块（-1 = 没有） */
  @State copiedIndex: number = -1;
  private copyTimer: number = -1;

  aboutToAppear(): void {
    this.blocks = parseMarkdown(this.text);
  }

  aboutToDisappear(): void {
    if (this.copyTimer >= 0) {
      clearTimeout(this.copyTimer);
      this.copyTimer = -1;
    }
  }

  private onTextChanged(): void {
    this.blocks = parseMarkdown(this.text);
  }

  /** 行内代码的灰底药丸（颜色跟主题走，不写裸色） */
  private pillOf(): TextBackgroundStyle {
    const pill: TextBackgroundStyle = { color: paletteOf(this.dark).bgMuted, radius: PILL_RADIUS };
    return pill;
  }

  /** 命中高亮的底色（当前条用悬停底，其余命中同一种，只靠字色区分主次） */
  private hitPill(): TextBackgroundStyle {
    const pill: TextBackgroundStyle = { color: paletteOf(this.dark).bgHover, radius: PILL_RADIUS };
    return pill;
  }

  /**
   * 把一段 span 按查找词切成多段（大小写不敏感）；没有查找词就原样一段。
   * 只影响显示，不改 `blocks`（原文变化才重新解析）。
   */
  private segments(spans: MdSpan[]): RichSeg[] {
    const out: RichSeg[] = [];
    const needle: string = this.highlight.trim().toLowerCase();
    if (needle === '') {
      for (let i = 0; i < spans.length; i++) {
        out.push(segOf(spans[i].text, spans[i], false));
      }
      return out;
    }
    for (let i = 0; i < spans.length; i++) {
      const span: MdSpan = spans[i];
      if (span.text === '') {
        continue;
      }
      const lower: string = span.text.toLowerCase();
      let from: number = 0;
      let at: number = lower.indexOf(needle, from);
      if (at < 0) {
        out.push(segOf(span.text, span, false));
        continue;
      }
      while (at >= 0) {
        if (at > from) {
          out.push(segOf(span.text.substring(from, at), span, false));
        }
        out.push(segOf(span.text.substring(at, at + needle.length), span, true));
        from = at + needle.length;
        at = lower.indexOf(needle, from);
      }
      if (from < span.text.length) {
        out.push(segOf(span.text.substring(from), span, false));
      }
    }
    return out;
  }

  /**
   * 用系统浏览器打开链接：只放行 http / https（`isWebLink` 已挡掉 `file:` / `javascript:` / 相对路径），
   * 通过 `viewData` + `startAbility` 交给系统。失败只留一条日志，不弹提示、不把正文撑乱。
   */
  private async openLink(href: string): Promise<void> {
    if (!isWebLink(href)) {
      return;
    }
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: href,
      };
      await ctx.startAbility(want);
    } catch (cause) {
      console.warn(`markdown: 打不开链接 ${cause}`);
    }
  }

  /** 写剪贴板：成功后那颗键变「已复制」1.6 秒；失败就保持原样（不弹提示，别打断阅读） */
  private async copyCode(code: string, index: number): Promise<void> {
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, code);
      await pasteboard.getSystemPasteboard().setData(data);
      this.copiedIndex = index;
      if (this.copyTimer >= 0) {
        clearTimeout(this.copyTimer);
      }
      this.copyTimer = setTimeout(() => {
        this.copiedIndex = -1;
        this.copyTimer = -1;
      }, 1600);
    } catch (err) {
      // 写剪贴板失败极少见（系统服务没起来）；这里没有能做的事，保持原样
      console.warn(`markdown: 复制代码失败 ${err}`);
    }
  }

  /**
   * 一段带行内样式的文字。字号 / 行高按调用方给的档（标题按角色取档，正文 reading）。
   * 链接下划线 + 链接蓝，**可点**（只放行 http / https，走系统浏览器）；`leftBar` = 引用块的左侧竖线。
   */
  @Builder
  richText(spans: MdSpan[], size: number, kind: string, ink: string, weight: number, leftBar: boolean) {
    Text() {
      ForEach(this.segments(spans), (seg: RichSeg, index: number) => {
        if (seg.code) {
          Span(seg.text)
            .fontFamily(MONO)
            .fontColor(paletteOf(this.dark).chatLink)
            .textBackgroundStyle(this.pillOf())
        } else if (seg.href !== '') {
          Span(seg.text)
            .fontColor(paletteOf(this.dark).chatLink)
            .fontWeight(weight)
            .decoration({ type: TextDecorationType.Underline, color: paletteOf(this.dark).chatLink })
            .onClick(() => {
              this.openLink(seg.href);
            })
        } else if (seg.hit) {
          Span(seg.text)
            .fontColor(this.hitStrong ? paletteOf(this.dark).warning : paletteOf(this.dark).info)
            .fontWeight(Metrics.weightSemibold)
            .fontStyle(seg.italic ? FontStyle.Italic : FontStyle.Normal)
            .textBackgroundStyle(this.hitPill())
        } else if (seg.strike) {
          Span(seg.text)
            .fontColor(ink)
            .fontWeight(seg.bold ? Metrics.weightBold : weight)
            .fontStyle(seg.italic ? FontStyle.Italic : FontStyle.Normal)
            .decoration({ type: TextDecorationType.LineThrough, color: ink })
        } else {
          Span(seg.text)
            .fontColor(ink)
            .fontWeight(seg.bold ? Metrics.weightBold : weight)
            .fontStyle(seg.italic ? FontStyle.Italic : FontStyle.Normal)
        }
      }, (seg: RichSeg, index: number) => `${index}-${seg.hit ? 1 : 0}-${seg.text}`)
    }
    .fontSize(size)
    .lineHeight(lineHeight(size, kind))
    .fontColor(ink)
    .textAlign(TextAlign.Start)
    .copyOption(CopyOptions.LocalDevice)
    .border({ width: { left: leftBar ? 3 : 0 }, color: paletteOf(this.dark).borderStrong })
    .padding({ left: leftBar ? Metrics.s3 : 0 })
  }

  /** 标题：h1 xl / h2 lg / h3 base，靠字重与字号分档（设计系统 Type roles） */
  @Builder
  heading(block: MdBlock, size: number) {
    this.richText(block.spans, size, 'tight', paletteOf(this.dark).textPrimary, Metrics.weightSemibold, false)
  }

  /** 列表：记号与正文分两列，项内换行因此自动缩进在正文列里 */
  @Builder
  listView(block: MdBlock) {
    Column({ space: Metrics.s1 }) {
      ForEach(block.items, (item: MdItem) => {
        Row() {
          if (block.kind === BlockKind.NumberList) {
            Text(`${item.index}.`)
              .fontFamily(MONO)
              .fontSize(Metrics.fontSizeBase)
              .lineHeight(lineHeight(Metrics.fontSizeBase, 'reading'))
              .fontColor(paletteOf(this.dark).textSecondary)
              .width(NUMBER_COLUMN)
              .textAlign(TextAlign.End)
              .margin({ right: Metrics.s1 })
          } else {
            Column() {
              Circle({ width: BULLET_SIDE, height: BULLET_SIDE })
                .fill(paletteOf(this.dark).textSecondary)
            }
            .width(BULLET_COLUMN)
            .height(lineHeight(Metrics.fontSizeBase, 'reading'))
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)
            .margin({ right: Metrics.s1 })
          }
          this.richText(item.spans, Metrics.fontSizeBase, 'reading', paletteOf(this.dark).textPrimary,
            Metrics.weightRegular, false)
        }
        .alignItems(VerticalAlign.Top)
      }, (item: MdItem, index: number) => `${index}`)
    }
    .alignItems(HorizontalAlign.Start)
  }

  /**
   * 代码块：纸色底 + 发丝线（桌面 2026-11-22 的裁决），块头右侧「复制」。
   * 阅读顺序：外层纵向 Scroll 封顶 CODE_MAX_HEIGHT，内层横向 Scroll 让长行不换行；
   * 两个方向互不抢手势，长行不撑破气泡。
   */
  @Builder
  codeView(block: MdBlock, index: number) {
    Column() {
      Row({ space: Metrics.s2 }) {
        if (block.lang !== '') {
          Text(block.lang)
            .fontSize(Metrics.fontSizeXs)
            .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
        }
        Blank()
        Text(this.copiedIndex === index ? Copy.codeCopied : Copy.codeCopy)
          .fontSize(Metrics.fontSizeSm)
          .fontColor(this.copiedIndex === index ? paletteOf(this.dark).success : paletteOf(this.dark).textSecondary)
          .fontWeight(Metrics.weightMedium)
          .height(TOUCH)
          .padding({ left: Metrics.s2, right: Metrics.s2 })
          .textAlign(TextAlign.Center)
          .onClick(() => {
            this.copyCode(block.code, index);
          })
          .accessibilityText(Copy.codeCopy)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .padding({ left: Metrics.s3, right: Metrics.s1 })

      Scroll() {
        Scroll() {
          Text(block.code)
            .fontFamily(MONO)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(CODE_LINE_HEIGHT)
            .fontColor(paletteOf(this.dark).textPrimary)
            .textAlign(TextAlign.Start)
            .copyOption(CopyOptions.LocalDevice)
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
      }
      .scrollable(ScrollDirection.Vertical)
      .scrollBar(BarState.Auto)
      .width('100%')
      .constraintSize({ maxHeight: CODE_MAX_HEIGHT })
      .padding({ left: Metrics.s3, right: Metrics.s3, bottom: Metrics.s3 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .backgroundColor(paletteOf(this.dark).bgPanel)
    .border({ width: 1, color: paletteOf(this.dark).borderSubtle })
    .borderRadius(Metrics.radiusMd)
  }

  /**
   * 引用块：左侧竖线 + 次级墨色。竖线画在文字自身的左边框上（跟着多行内容一起长高），
   * 不另起一条高度猜不准的 Column。
   */
  @Builder
  quoteView(block: MdBlock) {
    this.richText(block.spans, Metrics.fontSizeBase, 'reading', paletteOf(this.dark).textSecondary,
      Metrics.weightRegular, true)
  }

  /** 表格一列的宽度（vp）：按这一列最长的一格估（中文按整字宽，拉丁按 0.55），夹在最小 / 最大之间 */
  private tableWidthOf(block: MdBlock, column: number): number {
    let widest: number = 4;
    if (column < block.head.length) {
      widest = Math.max(widest, visualLength(block.head[column].text));
    }
    for (let r = 0; r < block.rows.length; r++) {
      if (column < block.rows[r].length) {
        widest = Math.max(widest, visualLength(block.rows[r][column].text));
      }
    }
    const guessed: number = widest * Metrics.fontSizeBase + TABLE_CELL_PAD * 2;
    return Math.min(TABLE_CELL_MAX, Math.max(TABLE_CELL_MIN, guessed));
  }

  @Builder
  tableCell(cell: MdCell, width: number, head: boolean) {
    Column() {
      this.richText(cell.spans, Metrics.fontSizeBase, 'ui', paletteOf(this.dark).textPrimary,
        head ? Metrics.weightSemibold : Metrics.weightRegular, false)
    }
    .width(width)
    .padding({ left: TABLE_CELL_PAD, right: TABLE_CELL_PAD, top: Metrics.s1_5, bottom: Metrics.s1_5 })
    .alignItems(HorizontalAlign.Start)
  }

  /**
   * GFM 管道表：整表横向滚动（长表不撑破气泡），每列固定宽度（列与列不会串行）；
   * 表头铺一层浅底 + 一条下边线，数据行之间只画一条发丝上边线。单元格文字可选中复制。
   */
  @Builder
  tableView(block: MdBlock) {
    Scroll() {
      Column() {
        Row() {
          ForEach(block.head, (cell: MdCell, column: number) => {
            this.tableCell(cell, this.tableWidthOf(block, column), true)
          }, (cell: MdCell, column: number) => `h-${column}-${cell.text}`)
        }
        .alignItems(VerticalAlign.Top)
        .backgroundColor(paletteOf(this.dark).bgMuted)
        .borderRadius(Metrics.radiusSm)

        ForEach(block.rows, (row: MdCell[], rowIndex: number) => {
          Row() {
            ForEach(row, (cell: MdCell, column: number) => {
              this.tableCell(cell, this.tableWidthOf(block, column), false)
            }, (cell: MdCell, column: number) => `r${rowIndex}-${column}-${cell.text}`)
          }
          .alignItems(VerticalAlign.Top)
          .border({ width: { top: 1 }, color: paletteOf(this.dark).borderSubtle })
        }, (row: MdCell[], rowIndex: number) => `row-${rowIndex}`)
      }
      .alignItems(HorizontalAlign.Start)
    }
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Auto)
    .width('100%')
  }

  @Builder
  blockView(block: MdBlock, index: number) {
    if (block.kind === BlockKind.Heading1) {
      this.heading(block, Metrics.fontSizeXl)
    } else if (block.kind === BlockKind.Heading2) {
      this.heading(block, Metrics.fontSizeLg)
    } else if (block.kind === BlockKind.Heading3) {
      this.heading(block, Metrics.fontSizeBase)
    } else if (block.kind === BlockKind.BulletList || block.kind === BlockKind.NumberList) {
      this.listView(block)
    } else if (block.kind === BlockKind.Code) {
      this.codeView(block, index)
    } else if (block.kind === BlockKind.Rule) {
      Divider()
        .color(paletteOf(this.dark).borderSubtle)
        .strokeWidth(1)
    } else if (block.kind === BlockKind.Quote) {
      this.quoteView(block)
    } else if (block.kind === BlockKind.Table) {
      this.tableView(block)
    } else {
      this.richText(block.spans, Metrics.fontSizeBase, 'reading', paletteOf(this.dark).textPrimary,
        Metrics.weightRegular, false)
    }
  }

  build() {
    Column({ space: Metrics.s2 }) {
      ForEach(this.blocks, (block: MdBlock, index: number) => {
        this.blockView(block, index)
      }, (block: MdBlock, index: number) => `${index}-${block.kind}`)
    }
    .alignItems(HorizontalAlign.Start)
  }
}
