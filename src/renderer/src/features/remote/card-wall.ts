/** 同 card-wall.css 里 .pv-cards.large 的 minmax(240px, 1fr) */
export const WALL_MIN_COLUMN = 240;

/**
 * 和 repeat(auto-fill, minmax(240px, 1fr)) 同一笔账，只看墙有多宽。
 * 不读算出来的 grid-template-columns：点开的卡放在第 3、4 列时，那两列是它自己撑出来的，数出来永远是 4。
 */
export function wallColumnsFor(width: number, gap: number, minColumn = WALL_MIN_COLUMN): number {
  if (!(width > 0) || !(minColumn > 0)) return 1;
  const g = Math.max(0, gap);
  return Math.max(1, Math.floor((width + g) / (minColumn + g) + 1e-6));
}

export interface OpenCell {
  /** 从 1 起，同 CSS grid 的线号 */
  column: number;
  columnSpan: number;
  row: number;
  rowSpan: number;
}

export function openCellOf(index: number, columns: number, rows = 1): OpenCell {
  const cols = Math.max(1, Math.floor(columns));
  const span = Math.min(2, cols);
  const at = Math.max(0, Math.floor(index));
  return { column: Math.min(at % cols, cols - span) + 1, columnSpan: span, row: Math.floor(at / cols) + 1, rowSpan: Math.max(1, Math.floor(rows)) };
}

/** 点开的卡占的那几行：前 span − 1 行和别的行一样高，最后一行补齐到卡的内容那么高（至少一行高） */
export interface OpenRows {
  span: number;
  last: number;
}

/**
 * 点开的卡不在里面滚，也不按整行往上凑：卡多高，它占的那几行加起来就多高。
 * 旁边没点开的卡照旧一行一张、对得齐；最后一行比别的行高出来的那一截不到一张卡，下面的卡紧贴着点开的卡。
 */
export function openRowsOf(contentHeight: number, rowHeight: number, gap: number): OpenRows {
  if (!(rowHeight > 0)) return { span: 1, last: Math.max(0, Math.ceil(contentHeight)) };
  const g = Math.max(0, gap);
  const height = Math.max(rowHeight, Math.ceil(contentHeight));
  const span = Math.max(1, Math.floor((height + g) / (rowHeight + g) + 1e-6));
  return { span, last: height - (span - 1) * (rowHeight + g) };
}

/** 墙的显式行：点开的卡上面的行与它占的前几行同高，最后一行是 last；再往下的行由 grid-auto-rows 给 */
export function wallTemplateRowsOf(openRow: number, rows: OpenRows, rowHeight: string): string {
  const plain = Math.max(0, Math.floor(openRow) - 1) + rows.span - 1;
  const last = `${String(rows.last)}px`;
  return plain > 0 ? `repeat(${String(plain)}, ${rowHeight}) ${last}` : last;
}

export interface Span {
  top: number;
  bottom: number;
}

export const REVEAL_MARGIN = 12;

/**
 * 墙重排后（右栏开合、窗口变宽变窄）点开的那张要还在眼前，人接着做下一步。
 * 卡头和轮到的那一行都在视野里就不动；不然挪最少的距离，放不下时卡头优先。正数往下滚。
 */
export function revealScrollOf(view: Span, head: Span, focus: Span | null, margin = REVEAL_MARGIN): number {
  const top = head.top;
  const bottom = Math.max(head.bottom, focus?.bottom ?? head.bottom);
  if (top >= view.top && bottom <= view.bottom) return 0;
  if (top < view.top) return top - margin - view.top;
  const keepHead = top - margin - view.top;
  return Math.max(0, Math.min(bottom + margin - view.bottom, keepHead));
}

export interface RevealMemory {
  step: string | null;
  height: number;
  /** 上次自动滚过以后，人自己滚过页面 */
  hand: boolean;
}

export type RevealEvent =
  | { kind: "open"; step: string | null; height: number }
  | { kind: "hand" }
  | { kind: "grow"; step: string | null; height: number };

/** 换成下一步是新的一步：人滚过也让人看到它。高度不变就不滚，人在框里打字时不会被拽走 */
export function revealOnEvent(memory: RevealMemory, event: RevealEvent): { memory: RevealMemory; reveal: boolean } {
  if (event.kind === "hand") return { memory: { ...memory, hand: true }, reveal: false };
  const next = { step: event.step, height: event.height, hand: memory.hand };
  if (event.kind === "open") return { memory: { ...next, hand: false }, reveal: true };
  if (event.step === null) return { memory: next, reveal: false };
  if (event.step !== memory.step) return { memory: { ...next, hand: false }, reveal: true };
  if (Math.abs(event.height - memory.height) < 1) return { memory: next, reveal: false };
  return { memory: next, reveal: !memory.hand };
}

const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "]);

/** 键盘滚页面：框里打字、按钮上按空格是在操作那个东西，不算 */
export function scrollKeyIsHand(key: string, target: "editable" | "button" | "other"): boolean {
  if (!SCROLL_KEYS.has(key) || target === "editable") return false;
  return !(target === "button" && key === " ");
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Flip {
  dx: number;
  dy: number;
  sx: number;
  sy: number;
}

export function flipOf(before: Box, after: Box): Flip | null {
  if (after.width <= 0 || after.height <= 0) return null;
  const flip = { dx: before.left - after.left, dy: before.top - after.top, sx: before.width / after.width, sy: before.height / after.height };
  const still = Math.abs(flip.dx) < 1 && Math.abs(flip.dy) < 1 && Math.abs(flip.sx - 1) < 0.01 && Math.abs(flip.sy - 1) < 0.01;
  return still ? null : flip;
}

export function resizedOf(flip: Flip): boolean {
  return Math.abs(flip.sx - 1) >= 0.01 || Math.abs(flip.sy - 1) >= 0.01;
}

export const WALL_MOTION_MS = 240;

export function wallMotionMs(reducedMotion: boolean): number {
  return reducedMotion ? 0 : WALL_MOTION_MS;
}

/** 刚加完的那台接着量线路，所以开在「线路」；别处送来登录一个智能体的开在「智能体」；其余时候先给详情（地址、去掉它） */
export type CardTab = "lines" | "details" | "agents";

export function cardTabOf(opened: "line" | "agents" | null): CardTab {
  return opened === "line" ? "lines" : opened === "agents" ? "agents" : "details";
}
