/**
 * 互联电脑上引用了本机会话、把它开给队友的那几条（meta.openedOnLinks 的 by，`<电脑 id>/<会话 id>`）：删除回执丢了、
 * 在别的电脑上删的，本机都听不到。这里按同步结果对账：一台的会话列全了（成功、没到上限、列出了工作区）而里面一直没有那条，
 * 持续 graceMs 之后才不再因它而开。没同步上（连不上、助手报错）、没列全、一个工作区都没列出来的一次什么都不算，
 * 那一台上的计时也从头来过：那一次没看成，算不上「一直没有」。
 * 助手说在盘上、只是读不出或还认不出归哪的（unlisted）不算没有，同样打断。老助手不说这些：刚起的会话在第一行落盘之前、
 * 一时读不出来的会话也列不出来，graceMs 盖过这类空档。
 */
import type { SessionMeta } from "../../shared/session.ts";
import type { HostListed } from "./service.ts";

export interface LinkedReferrerSweepDeps {
  metas: () => Promise<readonly SessionMeta[]>;
  forget: (referrer: string) => Promise<void>;
  graceMs?: number;
}

const GRACE_MS = 10 * 60_000;

export class LinkedReferrerSweep {
  private readonly deps: Required<LinkedReferrerSweepDeps>;
  /** 引用者 → 头一次在列全了的同步里没看到它的时刻（那一轮开始的时刻） */
  private readonly absentSince = new Map<string, number>();
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: LinkedReferrerSweepDeps) {
    this.deps = { graceMs: GRACE_MS, ...deps };
  }

  /** 一轮同步：同步上了的那几台与没同步上的那几台（failed，电脑 id）；按到的先后一轮一轮地对 */
  observe(listed: readonly HostListed[], at: number, failed: readonly string[] = []): Promise<void> {
    this.queue = this.queue
      .then(() => this.check(listed, at, failed))
      .catch((error: unknown) => console.warn(`[remote] 对账互联电脑上的引用者失败：${error instanceof Error ? error.message : String(error)}`));
    return this.queue;
  }

  private async check(listed: readonly HostListed[], at: number, failed: readonly string[]): Promise<void> {
    const referrers = new Set((await this.deps.metas()).flatMap((meta) => (meta.openedOnLinks ?? []).flatMap((entry) => entry.by)));
    for (const key of [...this.absentSince.keys()]) {
      if (!referrers.has(key) || failed.some((hostId) => key.startsWith(`${hostId}/`))) this.absentSince.delete(key);
    }
    for (const { hostId, listing, unlisted } of listed) {
      const prefix = `${hostId}/`;
      const mine = [...referrers].filter((key) => key.startsWith(prefix));
      if (mine.length === 0) continue;
      const complete = listing.length > 0 && listing.every((workspace) => !workspace.capped) && !unlisted.more;
      if (!complete) {
        for (const key of mine) this.absentSince.delete(key);
        continue;
      }
      const present = new Set([...listing.flatMap((workspace) => workspace.sessions), ...unlisted.ids]);
      for (const key of mine) {
        if (present.has(key.slice(prefix.length))) {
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
