/** 互联页上每一组（一个团队、还没加完、新建 / 粘贴那一组）各记着自己点开的那一张；组里一次只开一张 */
export type OpenCards = Readonly<Record<string, string>>;

export const START_GROUP = "start";
export const PROVISIONAL_GROUP = "provisional";
export const UNFINISHED_GROUP = "unfinished";

export function openOf(state: OpenCards, group: string): string | null {
  return state[group] ?? null;
}

export function isOpenAnywhere(state: OpenCards, key: string): boolean {
  return Object.values(state).includes(key);
}

export function openIn(state: OpenCards, group: string, key: string): OpenCards {
  return state[group] === key ? state : { ...state, [group]: key };
}

/** 只关这一组里的这一张：这一组此刻开着别的就不动 */
export function closeIn(state: OpenCards, group: string, key: string): OpenCards {
  if (state[group] !== key) return state;
  const next = { ...state };
  delete next[group];
  return next;
}

export function clearGroup(state: OpenCards, group: string): OpenCards {
  if (!(group in state)) return state;
  const next = { ...state };
  delete next[group];
  return next;
}

/** 一张卡不管开在哪一组都关上（加电脑那张换到别的团队时用） */
export function forgetCard(state: OpenCards, key: string): OpenCards {
  const kept = Object.entries(state).filter(([, each]) => each !== key);
  return kept.length === Object.keys(state).length ? state : Object.fromEntries(kept);
}

/** 卡没了（电脑去掉了），只清它那一组记着的那一项 */
export function keepLive(state: OpenCards, live: ReadonlySet<string>): OpenCards {
  const kept = Object.entries(state).filter(([, key]) => live.has(key));
  return kept.length === Object.keys(state).length ? state : Object.fromEntries(kept);
}
