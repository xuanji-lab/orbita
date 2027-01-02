import type { CloudInviteCreateResult, CloudInviteWithdrawResult } from "../../../../shared/remote-setup.ts";
import { isNewPersonName } from "../../../../shared/remote-setup.ts";
import {
  isTeamName,
  pendingRemovals,
  teamComputerStatus,
  teamMemberRows,
  teamPowers,
  workspaceComputerChoices,
  type CloudTeam,
  type CloudTeams,
  type TeamComputer,
  type TeamFailure,
  type TeamInviteCreateResult,
  type TeamInviteWithdrawResult,
  type TeamMember,
  type TeamMemberRow,
  type TeamResult,
  type TeamRole,
} from "../../../../shared/remote-team.ts";

/** 一台电脑上改了一半的团队记录文件（files 是显示用的 ~/ 路径） */
export interface HalfChangedLine {
  computerId: string;
  computer: string;
  files: string[];
}

export interface PendingLine {
  personId: string;
  name: string;
  computers: string[];
}

/**
 * 一个团队块上有什么：
 * - invite：成员行末尾的邀请（管理员、可以邀请的人；团队要有电脑）；
 * - addComputer：最后一台电脑之后的「加电脑」，只给管理员；
 * - noComputer：还没有电脑时那一句；
 * - removeComputer：电脑展开后那一行去掉它——管理员去掉的是整个团队的（team），
 *   升级后还没连上过的那台照旧只从本机去掉（local），其余的人没有这一行；
 * - pending：还没删干净的移除，一人一句；
 * - halfChanged：团队记录在那台上只改了一半的电脑，一台一句
 */
export interface TeamBlockView {
  invite: boolean;
  addComputer: boolean;
  noComputer: boolean;
  removeComputer: "team" | "local" | null;
  pending: PendingLine[];
  halfChanged: HalfChangedLine[];
  /** 管理员才能改团队名；升级后还没连上过的团队先不改 */
  rename: boolean;
}

export function teamBlockOf(team: CloudTeam): TeamBlockView {
  const powers = teamPowers(team);
  return {
    invite: powers.mayInvite,
    addComputer: powers.mayManage,
    noComputer: team.computers.length === 0,
    removeComputer: team.provisional === true ? "local" : powers.mayManage ? "team" : null,
    pending: pendingRemovals(team).map((removal) => ({ personId: removal.personId, name: removal.name, computers: removal.computers.map((computer) => computer.name) })),
    halfChanged: team.computers.flatMap((computer) =>
      computer.halfChanged === undefined || computer.halfChanged.length === 0 ? [] : [{ computerId: computer.id, computer: computer.name, files: computer.halfChanged }],
    ),
    rename: powers.mayManage && team.provisional !== true,
  };
}

/** 改团队名：空的、全是空白的、太长的、和原来一样的都不存 */
export function teamRenameReady(draft: string, current: string): boolean {
  return isTeamName(draft) && draft.trim() !== current;
}

export type TeamRenameOutcome = { ok: true; teams: CloudTeams } | { ok: false; offline: boolean };

/** 存团队名；没存成（那边拒了、连不上、抛错）就报一句，名字留着原来的 */
export async function saveTeamName(source: { rename: (args: { teamId: string; name: string }) => Promise<TeamResult> }, teamId: string, draft: string, current: string): Promise<TeamRenameOutcome | null> {
  if (!teamRenameReady(draft, current)) return null;
  try {
    const result = await source.rename({ teamId, name: draft.trim() });
    return result.ok ? { ok: true, teams: result.teams } : { ok: false, offline: result.failure === "offline" };
  } catch {
    return { ok: false, offline: false };
  }
}

export const MEMBER_STRIP_MAX = 5;

/** 成员行收着时：我在最前，其余照团队里的先后，多出来的只报个数 */
export function memberStripOf(team: CloudTeam, max = MEMBER_STRIP_MAX): { shown: TeamMember[]; more: number } {
  const mine = team.members.filter((member) => member.id === team.me);
  const ordered = [...mine, ...team.members.filter((member) => member.id !== team.me)];
  const shown = ordered.slice(0, Math.max(0, max));
  return { shown, more: ordered.length - shown.length };
}

export type MemberAction = "role" | "remove";

export function memberActionsOf(row: TeamMemberRow): MemberAction[] {
  return [...(row.roles.length > 0 ? (["role"] as const) : []), ...(row.mayRemove ? (["remove"] as const) : [])];
}

/** 打开的成员行：我在最前 */
export function memberLinesOf(team: CloudTeam): TeamMemberRow[] {
  const rows = teamMemberRows(team);
  return [...rows.filter((row) => row.isMe), ...rows.filter((row) => !row.isMe)];
}

/** 改角色的选择：一问，选项是他现在之外的角色；选了之前「改好」按不下 */
export interface RolePickerView {
  choices: TeamRole[];
  confirm: boolean;
}

export function rolePickerOf(row: TeamMemberRow, picked: TeamRole | null): RolePickerView {
  return { choices: row.roles, confirm: picked !== null && row.roles.includes(picked) };
}

/** 邀请消息里写哪一台的地址与指纹：这次连上的第一台 */
export function inviteComputerOf(team: CloudTeam): TeamComputer | null {
  return team.computers.find((computer) => computer.localId !== null && teamComputerStatus(computer) === "online") ?? null;
}

/** 有队友的团队在前，只有我一个人的在后；各自按名字 */
export function orderedTeams(teams: CloudTeams): CloudTeams {
  const alone = (team: CloudTeam): number => (team.members.length > 1 ? 0 : 1);
  return { teams: [...teams.teams].sort((a, b) => alone(a) - alone(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)) };
}

/** 升级后还没连上过的团队，这台设备这会儿却连上了它的电脑：该同步一次，让它成为真的团队 */
export function provisionalReachedOf(teams: CloudTeams, reachable: (localId: string) => boolean): string[] {
  return teams.teams.filter((team) => team.provisional === true && team.computers.some((computer) => computer.localId !== null && reachable(computer.localId))).map((team) => team.id);
}

/** 邀请码没装到的那几台：按团队里的名字说 */
export function missedNamesOf(team: CloudTeam, missed: readonly string[]): string[] {
  return team.computers.filter((computer) => missed.includes(computer.id)).map((computer) => computer.name);
}

/** 这台设备上还没有它（加入时没连上、刚加进团队）：那一行只有名字和一句话 */
export function teamComputerWaiting(computer: TeamComputer): boolean {
  return computer.localId === null || teamComputerStatus(computer) === "not-set-up";
}

export function hoursLeftOf(expiresAt: number, now: number): number {
  return Math.max(0, Math.floor((expiresAt - now) / 3_600_000));
}

/** 团队里新建共享工作区：能用的电脑多于一台才问放在哪台 */
export type NewWorkspaceStep = { kind: "ask"; choices: TeamComputer[] } | { kind: "folder"; computer: TeamComputer } | { kind: "none" };

export function newWorkspaceStepOf(team: CloudTeam): NewWorkspaceStep {
  const choices = workspaceComputerChoices(team);
  const only = choices[0];
  if (only === undefined) return { kind: "none" };
  return choices.length === 1 ? { kind: "folder", computer: only } : { kind: "ask", choices };
}

export type TeamsPage = "loading" | "none" | "teams";

export function teamsPageOf(teams: CloudTeams | null): TeamsPage {
  if (teams === null) return "loading";
  return teams.teams.length === 0 ? "none" : "teams";
}

/** 刷新一次就能好的失败：我此刻的角色在别处被改了、团队还没连上过 */
export function failureNeedsSync(failure: TeamFailure): boolean {
  return failure === "not-manager" || failure === "not-allowed" || failure === "provisional";
}

/** 邀请那张单子照旧用单台的形状：码、这一份邀请、还开着的邀请；装不了码的照旧发不带码的邀请 */
export function teamInviteAsCloud(result: TeamInviteCreateResult): CloudInviteCreateResult {
  if (result.ok) return { ok: true, code: result.code, invite: { id: result.invite.id, expiresAt: result.invite.expiresAt }, invites: result.invites.map((each) => ({ id: each.id, expiresAt: each.expiresAt })) };
  return { ok: false, failure: cloudInviteFailureOf(result.failure), detail: result.detail };
}

export function teamWithdrawAsCloud(result: TeamInviteWithdrawResult): CloudInviteWithdrawResult {
  if (result.ok) return { ok: true, invites: result.invites.map((each) => ({ id: each.id, expiresAt: each.expiresAt })) };
  return { ok: false, failure: cloudInviteFailureOf(result.failure), detail: result.detail };
}

function cloudInviteFailureOf(failure: TeamFailure | "unsupported"): "unsupported" | "offline" | "not-allowed" | "not-found" | "invalid" {
  return failure === "unsupported" || failure === "offline" || failure === "not-allowed" || failure === "not-found" ? failure : "invalid";
}

/** 新建团队：团队名与我在团队里的名字都对了才能按「建好」 */
export function createTeamReady(name: string, myName: string): boolean {
  return isTeamName(name) && isNewPersonName(myName);
}
