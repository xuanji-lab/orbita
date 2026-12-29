/**
 * 互联电脑上引用了本机会话、把它开给队友的那几条（meta.openedOnLinks 的 by，`<电脑 id>/<会话 id>`）：删除回执丢了、
 * 在别的电脑上删的，本机都听不到。这里按同步结果对账：一台上一直没有那条，持续 graceMs 之后才不再因它而开。
 *
 * 「没有」按那一条自己答：每轮同步顺带把在等的这几条逐条问助手（list 的 probe），助手说 gone 才算没有，
 * 与那台有多少会话、名单到没到上限无关；说在、说读不出（在盘上却打不开、还认不出归哪）、没答的一次都打断。
 * 老助手不答 probe：退回只认列全了的名单（成功、没到上限、列出了工作区、unlisted 没截断）里没有它。
 * 没同步上（连不上、助手报错）、一个工作区都没列出来的一次什么都不算，那一台上的计时也从头来过。
 * 刚起的会话在第一行落盘之前也答不出在，graceMs 盖过这类空档。
 */
import type { SessionMeta } from "../../shared/session.ts";
import type { HostListed } from "./service.ts";
import { PROBE_MAX } from "./source.ts";

export interface LinkedReferrerSweepDeps {
  metas: () => Promise<readonly SessionMeta[]>;
  forget: (referrer: string) => Promise<void>;
  graceMs?: number;
}

const GRACE_MS = 10 * 60_000;

export class LinkedReferrerSweep {
  private readonly deps: Required<LinkedReferrerSweepDeps>;
  /** 引用者 → 头一次答「没有」的那一轮开始的时刻 */
  private readonly absentSince = new Map<string, number>();
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: LinkedReferrerSweepDeps) {
    this.deps = { graceMs: GRACE_MS, ...deps };
  }

  /** 每台在等的引用者会话 id（键 = 电脑 id），每台至多 PROBE_MAX 条 */
  async waitingOn(): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const key of await this.referrers()) {
      const cut = key.lastIndexOf("/");
      if (cut <= 0) continue;
      const ids = out.get(key.slice(0, cut)) ?? [];
      ids.push(key.slice(cut + 1));
      out.set(key.slice(0, cut), ids);
    }
    for (const [hostId, ids] of out) out.set(hostId, ids.sort().slice(0, PROBE_MAX));
    return out;
  }

  /** 一轮同步：同步上了的那几台与没同步上的那几台（failed，电脑 id）；按到的先后一轮一轮地对 */
  observe(listed: readonly HostListed[], at: number, failed: readonly string[] = []): Promise<void> {
    this.queue = this.queue
      .then(() => this.check(listed, at, failed))
      .catch((error: unknown) => console.warn(`[remote] 对账互联电脑上的引用者失败：${error instanceof Error ? error.message : String(error)}`));
    return this.queue;
  }

  private async referrers(): Promise<Set<string>> {
    return new Set((await this.deps.metas()).flatMap((meta) => (meta.openedOnLinks ?? []).flatMap((entry) => entry.by)));
  }

  private async check(listed: readonly HostListed[], at: number, failed: readonly string[]): Promise<void> {
    const referrers = await this.referrers();
    for (const key of [...this.absentSince.keys()]) {
      if (!referrers.has(key) || failed.some((hostId) => key.startsWith(`${hostId}/`))) this.absentSince.delete(key);
    }
    for (const { hostId, listing, unlisted, probed } of listed) {
      const prefix = `${hostId}/`;
      const mine = [...referrers].filter((key) => key.startsWith(prefix));
      if (mine.length === 0) continue;
      if (listing.length === 0) {
        for (const key of mine) this.absentSince.delete(key);
        continue;
      }
      const complete = listing.every((workspace) => !workspace.capped) && !unlisted.more;
      const present = new Set([...listing.flatMap((workspace) => workspace.sessions), ...unlisted.ids]);
      for (const key of mine) {
        const id = key.slice(prefix.length);
        const answer = probed?.get(id);
        const absent = !present.has(id) && (answer === undefined ? complete : answer === "gone");
        if (!absent) {
          this.absentSince.delete(key);
          continue;
        }
        const since = this.absentSince.get(key) ?? at;
        this.absentSince.set(key, since);
        if (at - since < this.deps.graceMs) continue;
        await this.deps.forget(key);
        this.absentSince.delete(key);
      }
    }
  }
}
