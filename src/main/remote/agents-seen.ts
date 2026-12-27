/**
 * 每台互联电脑上每种智能体「什么时候装上的」：探测只看得到文件的修改时刻，一更新就变晚。
 * 本机记着每台、每种最早看到的那个时刻，电脑卡上的行按它排，更新以后不换位置。
 * 看不到了（卸掉了）就忘掉，重新装上按新的时刻算。
 */
import { readFile } from "node:fs/promises";
import type { CloudAgentsFound, InstalledAgentId } from "../../shared/remote-setup.ts";
import { writeJsonAtomic } from "../atomic-write.ts";

const VERSION = 1;
const IDS: readonly InstalledAgentId[] = ["claude-code", "codex", "kimi", "antigravity", "orbita"];

type Seen = Partial<Record<InstalledAgentId, number>>;

/** 记着的与这次看到的合起来：这次在的取两者中早的，这次不在的忘掉 */
export function mergeInstalledAt(remembered: Seen, found: Seen, present: ReadonlySet<InstalledAgentId>): Seen {
  const out: Seen = {};
  for (const id of IDS) {
    if (!present.has(id)) continue;
    const before = remembered[id];
    const now = found[id];
    const at = before === undefined ? now : now === undefined ? before : Math.min(before, now);
    if (at !== undefined) out[id] = at;
  }
  return out;
}

/** 这次探测里在的那几种（copies 没看过时按 tools / claudePath 认） */
export function presentAgentsOf(agents: CloudAgentsFound, claudePath: string | null): Set<InstalledAgentId> {
  const present = new Set<InstalledAgentId>();
  if ((agents.copies?.["claude-code"]?.length ?? 0) > 0 || claudePath !== null) present.add("claude-code");
  for (const tool of agents.tools) present.add(tool);
  for (const id of ["codex", "kimi", "antigravity"] as const) if ((agents.copies?.[id]?.length ?? 0) > 0) present.add(id);
  if (agents.runner || agents.runnerOther === true) present.add("orbita");
  return present;
}

export class AgentsSeenStore {
  private readonly path: string | null;
  private loaded: Promise<Map<string, Seen>> | null = null;
  private writes: Promise<void> = Promise.resolve();

  constructor(path: string | null) {
    this.path = path;
  }

  private load(): Promise<Map<string, Seen>> {
    this.loaded ??= (async () => {
      const map = new Map<string, Seen>();
      if (this.path === null) return map;
      const raw: unknown = await readFile(this.path, "utf8")
        .then((text) => JSON.parse(text) as unknown)
        .catch(() => null);
      if (typeof raw !== "object" || raw === null || Reflect.get(raw, "version") !== VERSION) return map;
      const computers: unknown = Reflect.get(raw, "computers");
      if (typeof computers !== "object" || computers === null) return map;
      for (const [id, value] of Object.entries(computers)) {
        if (typeof value !== "object" || value === null) continue;
        const seen: Seen = {};
        for (const agent of IDS) {
          const at: unknown = Reflect.get(value, agent);
          if (typeof at === "number" && Number.isSafeInteger(at) && at >= 0) seen[agent] = at;
        }
        map.set(id, seen);
      }
      return map;
    })();
    return this.loaded;
  }

  /** 把这次探测看到的并进记着的，回合起来的那份（交给探测结果的 installedAt） */
  async seen(computerId: string, agents: CloudAgentsFound, claudePath: string | null): Promise<Seen> {
    const map = await this.load();
    const before = map.get(computerId) ?? {};
    const merged = mergeInstalledAt(before, agents.installedAt ?? {}, presentAgentsOf(agents, claudePath));
    if (JSON.stringify(merged) !== JSON.stringify(before)) {
      map.set(computerId, merged);
      if (this.path !== null) {
        const path = this.path;
        const value = { version: VERSION, computers: Object.fromEntries(map) };
        this.writes = this.writes.then(() => writeJsonAtomic(path, value)).catch((error: unknown) => {
          console.warn(`[remote] 智能体装上的时刻写不进去：${error instanceof Error ? error.message : String(error)}`);
        });
        await this.writes;
      }
    }
    return merged;
  }

  async forget(computerId: string): Promise<void> {
    const map = await this.load();
    if (!map.delete(computerId) || this.path === null) return;
    const path = this.path;
    const value = { version: VERSION, computers: Object.fromEntries(map) };
    this.writes = this.writes.then(() => writeJsonAtomic(path, value)).catch(() => undefined);
    await this.writes;
  }
}
