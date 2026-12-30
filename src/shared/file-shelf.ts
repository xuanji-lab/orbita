/**
 * 档案书架的记忆（最近使用 + 关闭过的）。原型里只活在内存；落进设置（重启后顺序还在）是下一步。
 * - recency：会话 id → 最近一次被用过（换上卡 / 从卡上换下）的时间；书架按它从近到远排，没记过的按 updatedAt。
 * - closed：在书架上点过「关闭」的会话，不再摆上书架；会话本身还在侧栏里，再打开一次就回来。
 */
export interface FileShelfMemory {
  recency: Readonly<Record<string, number>>;
  closed: readonly string[];
}

/** 记多少条：再多的会话按 updatedAt 排也够用，设置文件不因它一直长 */
export const FILE_SHELF_MEMORY_CAP = 500;

export const EMPTY_FILE_SHELF_MEMORY: FileShelfMemory = { recency: {}, closed: [] };

function isId(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= 200;
}

/** 解析盘上的值：坏条目逐条丢，整块不是对象就当没有（缺席 = 空记忆） */
export function parseFileShelfMemory(raw: unknown): FileShelfMemory | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as { recency?: unknown; closed?: unknown };
  const entries: [string, number][] = [];
  if (typeof value.recency === "object" && value.recency !== null && !Array.isArray(value.recency)) {
    for (const [id, at] of Object.entries(value.recency)) {
      if (isId(id) && typeof at === "number" && Number.isFinite(at) && at > 0) entries.push([id, at]);
    }
  }
  entries.sort((a, b) => b[1] - a[1]);
  const closed: string[] = [];
  if (Array.isArray(value.closed)) {
    for (const id of value.closed) {
      if (isId(id) && !closed.includes(id)) closed.push(id);
    }
  }
  return {
    recency: Object.fromEntries(entries.slice(0, FILE_SHELF_MEMORY_CAP)),
    closed: closed.slice(0, FILE_SHELF_MEMORY_CAP),
  };
}
