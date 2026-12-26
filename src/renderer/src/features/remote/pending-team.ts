/**
 * 没加完的那台是从哪个团队开始加的：按地址记在这台电脑上（localStorage）。
 * add = 在团队里按「加电脑」或新建团队之后加的；join = 贴的是团队邀请（还不知道是哪个团队）。
 */
import { sameSshAddress } from "../../../../shared/remote-setup.ts";

export type PendingTeam = { kind: "add"; teamId: string } | { kind: "join" };

export interface PendingTeamStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY = "orbita.pending-team.v1";
const MAX_ENTRIES = 50;

function browserStorage(): PendingTeamStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function isPendingTeam(value: unknown): value is PendingTeam {
  if (typeof value !== "object" || value === null) return false;
  const kind: unknown = Reflect.get(value, "kind");
  if (kind === "join") return true;
  return kind === "add" && typeof Reflect.get(value, "teamId") === "string";
}

function readAll(storage: PendingTeamStorage | null): [string, PendingTeam][] {
  if (storage === null) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "null");
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry: unknown): [string, PendingTeam][] =>
      Array.isArray(entry) && typeof entry[0] === "string" && isPendingTeam(entry[1]) ? [[entry[0], entry[1]]] : [],
    );
  } catch {
    return [];
  }
}

function writeAll(storage: PendingTeamStorage, entries: [string, PendingTeam][]): void {
  storage.setItem(KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
}

export function pendingTeamOf(ssh: string, storage: PendingTeamStorage | null = browserStorage()): PendingTeam | null {
  return readAll(storage).find(([each]) => sameSshAddress(each, ssh))?.[1] ?? null;
}

export function setPendingTeam(ssh: string, team: PendingTeam, storage: PendingTeamStorage | null = browserStorage()): void {
  if (storage === null) return;
  writeAll(storage, [...readAll(storage).filter(([each]) => !sameSshAddress(each, ssh)), [ssh, team]]);
}

export function forgetPendingTeam(ssh: string, storage: PendingTeamStorage | null = browserStorage()): void {
  if (storage === null) return;
  const all = readAll(storage);
  const kept = all.filter(([each]) => !sameSshAddress(each, ssh));
  if (kept.length !== all.length) writeAll(storage, kept);
}

/**
 * 卡接着加时走哪条路：记着的团队还在就回到那个团队里；团队没了就照一台一台加。
 * join 的团队还不知道是哪个，卡留在「还没加完」里，接着加时照团队邀请走。
 */
export function resumeTeamOf(team: PendingTeam | null, teamIds: readonly string[]): { team: { id: string } | null; teamJoin: boolean } {
  if (team === null) return { team: null, teamJoin: false };
  if (team.kind === "join") return { team: null, teamJoin: true };
  return teamIds.includes(team.teamId) ? { team: { id: team.teamId }, teamJoin: false } : { team: null, teamJoin: false };
}
