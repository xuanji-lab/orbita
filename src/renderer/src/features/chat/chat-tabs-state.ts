/**
 * ChatView 标签与横向分栏的纯状态。查看槽仍由 useSessionView 持有，这里只记
 * 「哪枚标签对应哪条会话」，不复制运行态，也不落盘（本次运行内的工作面）。
 */
export interface ChatTab {
  /** 查看槽的稳定键；新任务拿到会话 id 后也不换，草稿因此留在原标签 */
  key: string;
  sessionId: string | null;
}

export interface ChatTabOpenAttempt {
  key: string;
  sessionId: string | null;
  viewedId: string | null;
  retryToken: number;
}

/**
 * 每个额外标签一个打开闸门：同目标、同用户激活票号只尝试一次。失败不会每次渲染
 * 隐式重试；用户再点标签会抬高 retryToken，于是同一目标也获得一次新尝试。
 */
export function createChatTabOpenGate(): (
  input: ChatTabOpenAttempt,
  openSession: (id: string) => Promise<boolean>,
) => Promise<boolean> {
  let lastAttempt: string | null = null;
  return async (input, openSession) => {
    if (input.sessionId === null || input.viewedId === input.sessionId) return false;
    const attempt = `${input.key}:${input.sessionId}:${input.retryToken}`;
    if (attempt === lastAttempt) return false;
    lastAttempt = attempt;
    return openSession(input.sessionId);
  };
}

export const CHAT_TAB_OPEN_LIMIT = 50;

export interface ChatTabSessionChoice {
  id: string;
  title: string;
}

/** 默认最近 50；有搜索词时搜全部标题，但仍只给前 50 条命中，避免近 2000 行一次入 DOM。 */
export function chatTabOpenChoices<T extends ChatTabSessionChoice>(
  sessions: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  const candidates = q === "" ? sessions : sessions.filter((meta) => meta.title.toLowerCase().includes(q));
  return candidates.slice(0, CHAT_TAB_OPEN_LIMIT);
}

export type ChatColumnCount = 1 | 2;
export const MAIN_CHAT_TAB = "main";
export const CHAT_COLUMN_MIN_WIDTH = 480;

/** 标签在双列轨道中的归属；单列时全部归第 0 轨。 */
export function chatTabTrackIndex(index: number, columns: ChatColumnCount): 0 | 1 {
  return columns === 2 && index % 2 === 1 ? 1 : 0;
}

/** 把一枚标签移到目标轨末尾；列数、其它标签的相对顺序与 key 都保留。 */
export function moveChatTabToTrack(
  tabs: readonly ChatTab[],
  key: string,
  target: 0 | 1,
  columns: ChatColumnCount,
): ChatTab[] {
  if (columns === 1 || !tabs.some((tab) => tab.key === key)) return [...tabs];
  const moved = tabs.find((tab) => tab.key === key);
  if (moved === undefined) return [...tabs];
  const rest = tabs.filter((tab) => tab.key !== key);
  // 目标轨占的是奇偶位置，不是连续区间；找它能占的最后一个插入点。
  let insertAt = 0;
  for (let index = 0; index <= rest.length; index += 1) {
    if (chatTabTrackIndex(index, columns) === target) insertAt = index;
  }
  return [...rest.slice(0, insertAt), moved, ...rest.slice(insertAt)];
}

/** A 方案的活动列归属短线：跟内容横滚同一套几何，列出视口就不画。 */
export function chatTabColumnMarker(input: {
  index: number;
  scrollLeft: number;
  viewportWidth: number;
  columnWidth: number;
}): { left: number; width: number } | null {
  const columnLeft = input.index * input.columnWidth - input.scrollLeft;
  const columnRight = columnLeft + input.columnWidth;
  if (columnRight <= 0 || columnLeft >= input.viewportWidth || input.columnWidth <= 16) return null;
  const left = Math.max(8, columnLeft + 8);
  const right = Math.min(input.viewportWidth - 8, columnRight - 8);
  const width = Math.min(32, right - left);
  return width > 0 ? { left, width } : null;
}

export function initialChatTabs(sessionId: string | null = null): ChatTab[] {
  return [{ key: MAIN_CHAT_TAB, sessionId }];
}

export interface ChatTabSelection {
  tabs: ChatTab[];
  activeKey: string;
}

/** 打开已有会话：同一枚 key 或同一条会话已经在标签里时只激活，不开重复标签。 */
export function openChatTab(
  tabs: readonly ChatTab[],
  candidate: ChatTab,
): ChatTabSelection {
  const found = tabs.find(
    (tab) => tab.key === candidate.key || (candidate.sessionId !== null && tab.sessionId === candidate.sessionId),
  );
  if (found !== undefined) return { tabs: [...tabs], activeKey: found.key };
  return { tabs: [...tabs, candidate], activeKey: candidate.key };
}

export interface ChatTabCloseResult extends ChatTabSelection {
  /** 最后一枚也要可关：标签保留为空的新任务，由调用方 reset 对应查看槽 */
  resetKey: string | null;
}

/** 关闭激活标签时右邻优先、否则左邻；关后台标签不改变激活归属。 */
export function closeChatTab(
  tabs: readonly ChatTab[],
  closedKey: string,
  activeKey: string,
): ChatTabCloseResult {
  const index = tabs.findIndex((tab) => tab.key === closedKey);
  if (index === -1) return { tabs: [...tabs], activeKey, resetKey: null };
  if (tabs.length === 1) {
    return { tabs: [{ key: closedKey, sessionId: null }], activeKey: closedKey, resetKey: closedKey };
  }
  const next = tabs.filter((tab) => tab.key !== closedKey);
  const neighbor = activeKey === closedKey ? (tabs[index + 1] ?? tabs[index - 1]) : undefined;
  return { tabs: next, activeKey: neighbor?.key ?? activeKey, resetKey: null };
}

/** 首句发出拿到真 id、或 App 从侧栏切了会话：原位同步，不换查看槽 key。 */
export function syncChatTabSession(
  tabs: readonly ChatTab[],
  key: string,
  sessionId: string | null,
): ChatTab[] {
  const index = tabs.findIndex((tab) => tab.key === key);
  if (index === -1 || tabs[index]?.sessionId === sessionId) return [...tabs];
  return tabs.map((tab) => (tab.key === key ? { ...tab, sessionId } : tab));
}

/** 每列先保可读宽度，剩余空间平分；窄窗宁可溢出横滚，不把两列挤成两条缝。 */
export function chatColumnWidth(viewportWidth: number, columns: ChatColumnCount): number {
  const viewport = Math.max(0, viewportWidth);
  return Math.max(CHAT_COLUMN_MIN_WIDTH, Math.floor(viewport / columns));
}

/** 只挂载视口内的重型 ChatView；查看槽组件仍在视口外保持挂载以保草稿与模型。 */
export function visibleChatTabRange(input: {
  count: number;
  scrollLeft: number;
  viewportWidth: number;
  columnWidth: number;
  columns: ChatColumnCount;
  /** 激活列始终占一个挂载位；浏览其它列时它可以在视口外，但不能被 cap 卸掉。 */
  activeIndex?: number;
}): { start: number; end: number } {
  const { count, columnWidth, columns } = input;
  const active = input.activeIndex;
  if (count <= 0) return { start: 0, end: 0 };
  if (input.viewportWidth <= 0) {
    if (active === undefined || active < 0 || active >= count) return { start: 0, end: Math.min(count, columns) };
    const end = active + 1;
    return { start: Math.max(0, end - columns), end };
  }
  const left = Math.max(0, input.scrollLeft);
  const start = Math.min(count - 1, Math.floor(left / columnWidth));
  const end = Math.min(count, start + columns, Math.max(start + 1, Math.ceil((left + input.viewportWidth) / columnWidth)));
  if (active === undefined || active < 0 || active >= count || (active >= start && active < end)) {
    return { start, end };
  }
  if (active < start) return { start: active, end: Math.min(count, active + columns) };
  const activeEnd = active + 1;
  return { start: Math.max(0, activeEnd - columns), end: activeEnd };
}

/** 标签激活后把它完整滚进视野；已经完整可见就不抢滚动位置。 */
export function revealChatColumn(input: {
  index: number;
  scrollLeft: number;
  viewportWidth: number;
  columnWidth: number;
}): number | null {
  const left = input.index * input.columnWidth;
  const right = left + input.columnWidth;
  if (left < input.scrollLeft) return left;
  if (right > input.scrollLeft + input.viewportWidth) {
    return Math.max(0, right - input.viewportWidth);
  }
  return null;
}
