/**
 * remote-team:*：入参在这里校验一遍（当不可信），交给 TeamService；fixture 开着时换成 TeamFixture（不连网、不写盘）。
 * 真实一支启动后过一会儿同步一次，之后每 5 分钟一次：把较新的名册带给落后的电脑、收拾没删完的移除。
 */
import { BrowserWindow, ipcMain } from "electron";
import {
  isTeamAccountCheckArgs,
  isTeamAddComputerArgs,
  isTeamComputerArgs,
  isTeamCreateArgs,
  isTeamInviteWithdrawArgs,
  isTeamJoinArgs,
  isTeamMemberArgs,
  isTeamRenameArgs,
  isTeamSetRoleArgs,
  isTeamSyncArgs,
  remoteTeamChannels,
  remoteTeamPushChannels,
  type CloudTeams,
  type TeamAccountCheckResult,
  type TeamAddComputerResult,
  type TeamCreateResult,
  type TeamInviteCreateResult,
  type TeamInviteWithdrawResult,
  type TeamJoinResult,
  type TeamRemoveMemberResult,
  type TeamResult,
} from "../../shared/remote-team.ts";
import type { TeamFixture } from "./team-fixture.ts";
import type { TeamService } from "./team-service.ts";

const TEAM_OFF = "teams are not available";
const FIRST_SYNC_MS = 15_000;
const SYNC_EVERY_MS = 5 * 60_000;

export function broadcastTeams(teams: CloudTeams): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(remoteTeamPushChannels.changed, teams);
  }
}

function isInviteCreateArgs(value: unknown): value is { teamId: string } {
  return isTeamSyncArgs(value) && typeof value === "object" && value !== null && typeof Reflect.get(value, "teamId") === "string";
}

export function registerRemoteTeamIpc(service: TeamService | null, fixture: TeamFixture | null): void {
  const off = { ok: false as const, failure: "offline" as const, detail: TEAM_OFF };
  ipcMain.handle(remoteTeamChannels.list, async (): Promise<CloudTeams> => (fixture !== null ? fixture.list() : service === null ? { teams: [] } : service.list()));
  ipcMain.handle(remoteTeamChannels.sync, async (_e, raw: unknown): Promise<TeamResult> => {
    if (!isTeamSyncArgs(raw)) throw new Error("invalid team sync args");
    const teamId = raw?.teamId;
    return fixture !== null ? fixture.sync(teamId) : service === null ? off : service.sync(teamId);
  });
  ipcMain.handle(remoteTeamChannels.create, async (_e, raw: unknown): Promise<TeamCreateResult> => {
    if (!isTeamCreateArgs(raw)) throw new Error("invalid team create args");
    if (fixture !== null) return fixture.create(raw.name.trim(), raw.myName.trim());
    return service === null ? { ok: false, failure: "invalid", detail: TEAM_OFF } : service.create(raw.name, raw.myName);
  });
  ipcMain.handle(remoteTeamChannels.rename, async (_e, raw: unknown): Promise<TeamResult> => {
    if (!isTeamRenameArgs(raw)) throw new Error("invalid team rename args");
    return fixture !== null ? fixture.rename(raw.teamId, raw.name.trim()) : service === null ? off : service.rename(raw.teamId, raw.name);
  });
  ipcMain.handle(remoteTeamChannels.accountCheck, async (_e, raw: unknown): Promise<TeamAccountCheckResult> => {
    if (!isTeamAccountCheckArgs(raw)) throw new Error("invalid team account-check args");
    return fixture !== null ? fixture.accountCheck(raw.teamId, raw.draft) : service === null ? off : service.accountCheck(raw.teamId, raw.draft);
  });
  ipcMain.handle(remoteTeamChannels.addComputer, async (_e, raw: unknown): Promise<TeamAddComputerResult> => {
    if (!isTeamAddComputerArgs(raw)) throw new Error("invalid team add-computer args");
    return fixture !== null ? fixture.addComputer(raw.teamId, raw.draft) : service === null ? off : service.addComputer(raw.teamId, raw.draft);
  });
  ipcMain.handle(remoteTeamChannels.removeComputer, async (_e, raw: unknown): Promise<TeamResult> => {
    if (!isTeamComputerArgs(raw)) throw new Error("invalid team remove-computer args");
    return fixture !== null ? fixture.removeComputer(raw.teamId, raw.computerId) : service === null ? off : service.removeComputer(raw.teamId, raw.computerId);
  });
  ipcMain.handle(remoteTeamChannels.setRole, async (_e, raw: unknown): Promise<TeamResult> => {
    if (!isTeamSetRoleArgs(raw)) throw new Error("invalid team set-role args");
    return fixture !== null ? fixture.setRole(raw.teamId, raw.personId, raw.role) : service === null ? off : service.setRole(raw.teamId, raw.personId, raw.role);
  });
  ipcMain.handle(remoteTeamChannels.removeMember, async (_e, raw: unknown): Promise<TeamRemoveMemberResult> => {
    if (!isTeamMemberArgs(raw)) throw new Error("invalid team remove-member args");
    return fixture !== null ? fixture.removeMember(raw.teamId, raw.personId) : service === null ? off : service.removeMember(raw.teamId, raw.personId);
  });
  ipcMain.handle(remoteTeamChannels.inviteCreate, async (_e, raw: unknown): Promise<TeamInviteCreateResult> => {
    if (!isInviteCreateArgs(raw)) throw new Error("invalid team invite-create args");
    return fixture !== null ? fixture.inviteCreate(raw.teamId) : service === null ? off : service.inviteCreate(raw.teamId);
  });
  ipcMain.handle(remoteTeamChannels.inviteWithdraw, async (_e, raw: unknown): Promise<TeamInviteWithdrawResult> => {
    if (!isTeamInviteWithdrawArgs(raw)) throw new Error("invalid team invite-withdraw args");
    return fixture !== null ? fixture.inviteWithdraw(raw.teamId, raw.inviteId) : service === null ? off : service.inviteWithdraw(raw.teamId, raw.inviteId);
  });
  ipcMain.handle(remoteTeamChannels.join, async (_e, raw: unknown): Promise<TeamJoinResult> => {
    if (!isTeamJoinArgs(raw)) throw new Error("invalid team join args");
    return fixture !== null ? fixture.join(raw.draft, raw.name.trim()) : service === null ? off : service.join(raw.draft, raw.name);
  });
  if (service !== null && fixture === null) {
    const tick = (): void => void service.sync().catch((error: unknown) => console.warn(`[remote] 团队同步失败：${error instanceof Error ? error.message : String(error)}`));
    setTimeout(tick, FIRST_SYNC_MS).unref();
    setInterval(tick, SYNC_EVERY_MS).unref();
  }
}
