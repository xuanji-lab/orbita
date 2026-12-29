/**
 * 会话 meta 旁的一份小记录（sessions/<id>.guard.json）：只记已发布的旧版（v0.1.20 及以前）不认识的几项。
 * 旧版每写一次 meta 都按自己的白名单重建整份、把这几项丢掉；其中「留在本地」丢了，回到新版就会把正文传上互联电脑。
 * 旧版不碰这个文件（它只认 .meta.json），所以 meta 里缺了、这里还记着的，按这里的补回去，下一次写 meta 时自然写回。
 *
 * 规矩（SessionStore.writeMeta 守着）：先写它、再写 meta，它写不成 meta 就不写。于是两次写之间崩了，盘上至多是
 * 「它新、meta 旧」：设「留在本地」时它已记着，清的时候 meta 还记着——两头都还是留在本地。
 * 读不出来（坏了、没权限）= 不知道：按留在本地读，不当「什么都没记」；也不拿它当删共享副本的理由（MirrorService 的 verdictOf）。
 * 不知道的时候它不被改写：不相干的 meta 写入不会把猜的「留在本地」写成值、也不会把只记在它里面的 openedRefs 盖掉；
 * 留在本地只由用户亲手定（写进 meta，连 false 一起），或等它又读得出来（SessionStore.writeMeta 每次写之前再读一次）。
 */
import type { SessionMeta } from "../../shared/session.ts";

const GUARDED = ["keepLocal", "openedRefs", "openedOnLinks", "kind", "sharedTo", "fromChat", "askOrbita"] as const;

export type MetaGuard = Readonly<Partial<Record<(typeof GUARDED)[number], unknown>>>;

export type GuardState = MetaGuard | "unknown";

/** 这份 meta 该配的记录；一项都没有回 null（不留文件） */
export function guardOf(meta: SessionMeta): MetaGuard | null {
  const guard: Partial<Record<(typeof GUARDED)[number], unknown>> = {};
  for (const field of GUARDED) if (meta[field] !== undefined) guard[field] = meta[field];
  return Object.keys(guard).length === 0 ? null : guard;
}

/** base 上换成 from 的这几项（from 是 base 与读出来的记录合并、校验过的那份） */
export function withGuardedFrom(base: SessionMeta, from: SessionMeta): SessionMeta {
  const picked: Pick<SessionMeta, (typeof GUARDED)[number]> = {
    keepLocal: from.keepLocal,
    openedRefs: from.openedRefs,
    openedOnLinks: from.openedOnLinks,
    kind: from.kind,
    sharedTo: from.sharedTo,
    fromChat: from.fromChat,
    askOrbita: from.askOrbita,
  };
  return { ...base, ...picked };
}

export function sameGuard(a: MetaGuard | null, b: MetaGuard | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function parseGuard(raw: unknown): GuardState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "unknown";
  const guard: Partial<Record<(typeof GUARDED)[number], unknown>> = {};
  for (const field of GUARDED) {
    const value: unknown = Reflect.get(raw, field);
    if (value !== undefined) guard[field] = value;
  }
  return guard;
}

/**
 * 盘上读出的 meta（parseSessionMeta 之前）补上记录里有、它缺的项。留在本地两边任一记着就算；
 * openedRefs 取并集（只增不减）。值照样过 parseSessionMeta 的校验
 */
export function withGuard(raw: unknown, guard: GuardState | undefined): unknown {
  if (guard === undefined || typeof raw !== "object" || raw === null) return raw;
  const merged: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (guard === "unknown") {
    merged["keepLocal"] ??= true;
    return merged;
  }
  for (const field of GUARDED) {
    const value = guard[field];
    if (value === undefined) continue;
    if (merged[field] === undefined) merged[field] = value;
    else if (field === "openedRefs" && Array.isArray(merged[field]) && Array.isArray(value)) merged[field] = [...(merged[field] as unknown[]), ...value];
  }
  return merged;
}
