/**
 * 档案书架的纯逻辑：书脊挑哪一档宽、书架怎么排、Shift + 滚轮一路翻时的冻结顺序、拖书脊进卡片区落在哪。
 * 设计见 design-file-shelf.md（2026-12-30 用户逐条确认）。只有数，没有 DOM。
 */
import { FILE_SHELF_MEMORY_CAP, type FileShelfMemory } from "../../../../shared/file-shelf.ts";

/** 书架最大宽：不挤占卡片 */
export const SHELF_MAX_WIDTH = 240;

export type SpineTierName = "spine" | "narrow" | "line";

export interface SpineTier {
  name: SpineTierName;
  /** 书脊宽 */
  width: number;
  /** 书脊之间的缝 */
  gap: number;
  /** 240 放得下几本 */
  fits: number;
}

/** 三档，从宽到窄：书脊 36 / 窄脊 20 / 一条线 6；按会话数挑放得下的最宽一档 */
export const SPINE_TIERS: readonly SpineTier[] = [
  { name: "spine", width: 36, gap: 4, fits: 6 },
  { name: "narrow", width: 20, gap: 4, fits: 10 },
  { name: "line", width: 6, gap: 2, fits: 30 },
];

const LINE_TIER = SPINE_TIERS[SPINE_TIERS.length - 1] as SpineTier;

export function spineTier(count: number): SpineTier {
  return SPINE_TIERS.find((tier) => count <= tier.fits) ?? LINE_TIER;
}

export interface ShelfLayout {
  tier: SpineTier;
  /** 摆出来几本 */
  shown: number;
  /** 超过 30 本时没摆出来的（书架末尾的「+N」）；没有为 0 */
  more: number;
  /** 书脊这一排的宽（不含「+N」） */
  width: number;
}

export function shelfLayout(count: number): ShelfLayout {
  const tier = spineTier(count);
  const shown = Math.min(Math.max(0, count), tier.fits);
  return {
    tier,
    shown,
    more: Math.max(0, count - shown),
    width: shown === 0 ? 0 : shown * tier.width + (shown - 1) * tier.gap,
  };
}

/** 第 index 本书脊的左缘（书架内坐标，0 = 离卡片最近的那本） */
export function spineLeft(tier: SpineTier, index: number): number {
  return index * (tier.width + tier.gap);
}

/** 书脊上只有一个状态标记，按优先级：等你 > 出错 > 在跑 > 未读 */
export type SpineMark = "waiting" | "failed" | "running" | "unread" | null;

export function spineMark(input: {
  waiting: boolean;
  failed: boolean;
  running: boolean;
  unread: boolean;
}): SpineMark {
  if (input.waiting) return "waiting";
  if (input.failed) return "failed";
  if (input.running) return "running";
  if (input.unread) return "unread";
  return null;
}

export interface ShelfCandidate {
  id: string;
  updatedAt: number;
}

/**
 * 书架上的会话，离卡片最近的在前：没打开的、没关闭的，按最近使用（recency）排，没记过的按 updatedAt。
 */
export function shelfOrder(input: {
  sessions: readonly ShelfCandidate[];
  open: ReadonlySet<string>;
  memory: FileShelfMemory;
}): string[] {
  const closed = new Set(input.memory.closed);
  const used = (session: ShelfCandidate): number => input.memory.recency[session.id] ?? session.updatedAt;
  return input.sessions
    .filter((session) => !input.open.has(session.id) && !closed.has(session.id))
    .sort((a, b) => used(b) - used(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((session) => session.id);
}

/**
 * 卡上的会话换了：换下来的插回书架最前面（比换上去的早 1 ms，换上去的那本在卡上，不在书架里），
 * 换上去的算用过、也不再算「关闭过」（再打开一次就回到书架）。
 */
export function rememberSwap(
  memory: FileShelfMemory,
  change: { left: readonly string[]; entered: readonly string[] },
  at: number,
): FileShelfMemory {
  if (change.left.length === 0 && change.entered.length === 0) return memory;
  const recency: Record<string, number> = { ...memory.recency };
  change.left.forEach((id, index) => {
    recency[id] = at - 1 - index;
  });
  for (const id of change.entered) recency[id] = at;
  const entered = new Set(change.entered);
  return trimMemory({ recency, closed: memory.closed.filter((id) => !entered.has(id)) });
}

/** 「关闭」：从书架里拿掉，不再显示 */
export function closeFromShelf(memory: FileShelfMemory, id: string): FileShelfMemory {
  if (memory.closed.includes(id)) return memory;
  return trimMemory({ recency: memory.recency, closed: [id, ...memory.closed] });
}

/** 不存在的会话（删了）不再记着 */
export function pruneMemory(memory: FileShelfMemory, existing: ReadonlySet<string>): FileShelfMemory {
  const recencyIds = Object.keys(memory.recency);
  const stale = recencyIds.some((id) => !existing.has(id)) || memory.closed.some((id) => !existing.has(id));
  if (!stale) return memory;
  return {
    recency: Object.fromEntries(Object.entries(memory.recency).filter(([id]) => existing.has(id))),
    closed: memory.closed.filter((id) => existing.has(id)),
  };
}

function trimMemory(memory: FileShelfMemory): FileShelfMemory {
  const entries = Object.entries(memory.recency);
  if (entries.length <= FILE_SHELF_MEMORY_CAP && memory.closed.length <= FILE_SHELF_MEMORY_CAP) return memory;
  entries.sort((a, b) => b[1] - a[1]);
  return {
    recency: Object.fromEntries(entries.slice(0, FILE_SHELF_MEMORY_CAP)),
    closed: memory.closed.slice(0, FILE_SHELF_MEMORY_CAP),
  };
}

/**
 * Shift + 滚轮一本本往后翻：开始翻的那一刻把「卡上这本 + 书架」冻成一条 list，之后只挪游标——
 * 所以能一路翻过去，不会在两本之间来回跳。卡上原来是空的新任务时 list 只有书架，游标从 -1 起。
 */
export interface ShelfFlip {
  list: readonly string[];
  /** 开始翻时卡上那本；null = 空的新任务 */
  origin: string | null;
  cursor: number;
}

export function startFlip(current: string | null, shelf: readonly string[]): ShelfFlip {
  if (current === null) return { list: [...shelf], origin: null, cursor: -1 };
  return { list: [current, ...shelf.filter((id) => id !== current)], origin: current, cursor: 0 };
}

/** 往后（+1）或往回（-1）翻一本，首尾相接；书架是空的就不动 */
export function stepFlip(flip: ShelfFlip, direction: 1 | -1): ShelfFlip {
  const count = flip.list.length;
  if (count === 0 || (count === 1 && flip.origin !== null)) return flip;
  const from = flip.cursor < 0 ? (direction === 1 ? -1 : 0) : flip.cursor;
  return { ...flip, cursor: (((from + direction) % count) + count) % count };
}

/** 此刻卡上那本 */
export function flipCard(flip: ShelfFlip): string | null {
  return flip.cursor < 0 ? flip.origin : (flip.list[flip.cursor] ?? flip.origin);
}

/** 翻的过程中书架显示什么：冻住的 list 去掉卡上那本，顺序不变 */
export function flipShelf(flip: ShelfFlip): string[] {
  const card = flipCard(flip);
  return flip.list.filter((id) => id !== card);
}

/**
 * 停下约 500 ms：最终停在哪本，哪本算用过；开始时卡上那本排在它后面（同 macOS Cmd+Tab）。
 * 中间翻过的几本不算用过，书架上的位置不变——所以重排后与冻结时看到的顺序一致，不跳。
 */
export function settleFlip(memory: FileShelfMemory, flip: ShelfFlip, at: number): FileShelfMemory {
  const card = flipCard(flip);
  if (card === flip.origin) return memory;
  return rememberSwap(memory, { left: flip.origin === null ? [] : [flip.origin], entered: card === null ? [] : [card] }, at);
}

/** 停下多久算翻完（书架这时才按最近使用重排） */
export const FLIP_SETTLE_MS = 500;
/** 触控板按横向累计量算一格 */
export const WHEEL_STEP_PX = 60;

/**
 * 滚轮 → 翻几本。一次就过一格的（鼠标滚轮一格 ≈ 100 px）算一本；触控板的小量累计，满 60 px 一本。
 * 返回剩下的累计量（换方向时清零，不让反向的手势先抵掉余量）。
 */
export function wheelSteps(accumulated: number, delta: number): { steps: number; rest: number } {
  if (delta === 0) return { steps: 0, rest: accumulated };
  if (Math.abs(delta) >= WHEEL_STEP_PX) return { steps: Math.sign(delta), rest: 0 };
  const base = Math.sign(accumulated) === Math.sign(delta) ? accumulated : 0;
  const total = base + delta;
  const steps = Math.trunc(total / WHEEL_STEP_PX) || 0;
  return { steps, rest: total - steps * WHEEL_STEP_PX };
}

/** 一次开几张卡 */
export const CARD_MAX = 3;

/**
 * 拖书脊进卡片区落在哪：不满三张时吸附到最近的那条缝（0 = 最左，count = 最右），已开的卡变窄让位；
 * 已经三张时换掉指针下面那张。seams = 屏上 count + 1 条缝相对卡片区左缘的 x。
 */
export type CardDrop = { kind: "insert"; slot: number } | { kind: "replace"; index: number };

export function cardDropTarget(input: { count: number; x: number; seams: readonly number[] }): CardDrop {
  const { count, x, seams } = input;
  if (count >= CARD_MAX) {
    for (let index = 0; index < count; index += 1) {
      if (x < (seams[index + 1] ?? Number.POSITIVE_INFINITY)) return { kind: "replace", index };
    }
    return { kind: "replace", index: count - 1 };
  }
  let best = 0;
  for (let index = 1; index <= count && index < seams.length; index += 1) {
    if (Math.abs((seams[index] ?? 0) - x) < Math.abs((seams[best] ?? 0) - x)) best = index;
  }
  return { kind: "insert", slot: best };
}

/**
 * 工作区的标签色：工作区自己记了颜色就用它，没有就按工作区顺序从固定的八色里取（色值在 tokens/colors.css）；不在任何工作区（星际空间）的会话没有颜色。
 * 颜色规则本身还没定（自动分配还是自己选），这里只是原型的取法。
 */
export const WORKSPACE_TAG_PALETTE: readonly string[] = [
  "var(--color-workspace-tag-1)",
  "var(--color-workspace-tag-2)",
  "var(--color-workspace-tag-3)",
  "var(--color-workspace-tag-4)",
  "var(--color-workspace-tag-5)",
  "var(--color-workspace-tag-6)",
  "var(--color-workspace-tag-7)",
  "var(--color-workspace-tag-8)",
];

export function workspaceTagColor(
  workspaces: readonly { id: string; color?: string }[],
  workspaceId: string | null | undefined,
): string | null {
  if (workspaceId === null || workspaceId === undefined) return null;
  const index = workspaces.findIndex((workspace) => workspace.id === workspaceId);
  if (index === -1) return null;
  return workspaces[index]?.color ?? WORKSPACE_TAG_PALETTE[index % WORKSPACE_TAG_PALETTE.length] ?? null;
}

/** 翻页动画的时长：点击约 280 ms，连续滚动时缩到约 160 ms 跟得上手，减少动态效果时 150 ms 交叉淡入淡出 */
export const TURN_MS = 280;
export const TURN_FAST_MS = 160;
export const TURN_REDUCED_MS = 150;
/** 悬停的书脊往左探出多少、停留多久出小卡 */
export const SPINE_PEEK_PX = 8;
export const SPINE_CARD_DELAY_MS = 400;
