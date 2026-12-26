import { ipcRenderer } from "electron";
import {
  remoteTeamChannels,
  remoteTeamPushChannels,
  type CloudTeams,
  type TeamAccountCheckArgs,
  type TeamAccountCheckResult,
  type TeamAddComputerArgs,
  type TeamAddComputerResult,
  type TeamComputerArgs,
  type TeamCreateArgs,
  type TeamCreateResult,
  type TeamInviteCreateResult,
  type TeamInviteWithdrawArgs,
  type TeamInviteWithdrawResult,
  type TeamJoinArgs,
  type TeamJoinResult,
  type TeamMemberArgs,
  type TeamRemoveMemberResult,
  type TeamRenameArgs,
  type TeamResult,
  type TeamSetRoleArgs,
  type TeamSyncArgs,
} from "../../shared/remote-team.ts";

export const remoteTeamApi = {
  list: (): Promise<CloudTeams> => ipcRenderer.invoke(remoteTeamChannels.list),
  sync: (args: TeamSyncArgs = {}): Promise<TeamResult> => ipcRenderer.invoke(remoteTeamChannels.sync, args),
  create: (args: TeamCreateArgs): Promise<TeamCreateResult> => ipcRenderer.invoke(remoteTeamChannels.create, args),
  rename: (args: TeamRenameArgs): Promise<TeamResult> => ipcRenderer.invoke(remoteTeamChannels.rename, args),
  accountCheck: (args: TeamAccountCheckArgs): Promise<TeamAccountCheckResult> => ipcRenderer.invoke(remoteTeamChannels.accountCheck, args),
  addComputer: (args: TeamAddComputerArgs): Promise<TeamAddComputerResult> => ipcRenderer.invoke(remoteTeamChannels.addComputer, args),
  removeComputer: (args: TeamComputerArgs): Promise<TeamResult> => ipcRenderer.invoke(remoteTeamChannels.removeComputer, args),
  setRole: (args: TeamSetRoleArgs): Promise<TeamResult> => ipcRenderer.invoke(remoteTeamChannels.setRole, args),
  removeMember: (args: TeamMemberArgs): Promise<TeamRemoveMemberResult> => ipcRenderer.invoke(remoteTeamChannels.removeMember, args),
  inviteCreate: (args: { teamId: string }): Promise<TeamInviteCreateResult> => ipcRenderer.invoke(remoteTeamChannels.inviteCreate, args),
  inviteWithdraw: (args: TeamInviteWithdrawArgs): Promise<TeamInviteWithdrawResult> => ipcRenderer.invoke(remoteTeamChannels.inviteWithdraw, args),
  join: (args: TeamJoinArgs): Promise<TeamJoinResult> => ipcRenderer.invoke(remoteTeamChannels.join, args),
  onChanged: (listener: (teams: CloudTeams) => void): (() => void) => {
    const handler = (_event: unknown, teams: CloudTeams): void => listener(teams);
    ipcRenderer.on(remoteTeamPushChannels.changed, handler);
    return () => ipcRenderer.removeListener(remoteTeamPushChannels.changed, handler);
  },
};
