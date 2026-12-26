/**
 * 页面与侧栏取团队、改团队只经这一处。形状同 remoteTeamChannels（每个通道一个方法）加上 changed 的推送；
 * 主进程的 remote-team:* 接上之后，这里换成 api.remoteTeam，页面不动。
 * 现在背后是本机拼的一份（team-standin.ts）：连接、钥匙、邀请仍走今天单台的 remoteSetup 通道。
 */
import { useEffect, useSyncExternalStore } from "react";
import type { CloudComputer } from "@shared/remote-setup";
import type {
  CloudTeams,
  TeamComputerArgs,
  TeamContact,
  TeamCreateArgs,
  TeamCreateResult,
  TeamAddComputerArgs,
  TeamAddComputerResult,
  TeamInviteCreateResult,
  TeamInviteWithdrawArgs,
  TeamInviteWithdrawResult,
  TeamJoinArgs,
  TeamJoinResult,
  TeamMemberArgs,
  TeamRemoveMemberResult,
  TeamRenameArgs,
  TeamResult,
  TeamSetRoleArgs,
  TeamSyncArgs,
  TeamInvite,
} from "@shared/remote-team";
import { sameSshAddress } from "@shared/remote-setup";
import { api } from "../../api";
import {
  computerAttached,
  computerRemoved,
  createdTeams,
  joinedTeams,
  memberRemoved,
  reconciledTeams,
  renamedTeams,
  roleSet,
  sortTeams,
  standInTeams,
  withContacts,
} from "./team-standin.ts";

export interface TeamInviteCreateArgs {
  teamId: string;
}

export interface TeamSource {
  list: () => Promise<CloudTeams>;
  sync: (args?: TeamSyncArgs) => Promise<TeamResult>;
  create: (args: TeamCreateArgs) => Promise<TeamCreateResult>;
  rename: (args: TeamRenameArgs) => Promise<TeamResult>;
  addComputer: (args: TeamAddComputerArgs) => Promise<TeamAddComputerResult>;
  removeComputer: (args: TeamComputerArgs) => Promise<TeamResult>;
  setRole: (args: TeamSetRoleArgs) => Promise<TeamResult>;
  removeMember: (args: TeamMemberArgs) => Promise<TeamRemoveMemberResult>;
  inviteCreate: (args: TeamInviteCreateArgs) => Promise<TeamInviteCreateResult>;
  inviteWithdraw: (args: TeamInviteWithdrawArgs) => Promise<TeamInviteWithdrawResult>;
  join: (args: TeamJoinArgs) => Promise<TeamJoinResult>;
  onChanged: (listener: (teams: CloudTeams) => void) => () => void;
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function standInSource(): TeamSource {
  let teams: CloudTeams | null = null;
  let fixture = false;
  let started: Promise<CloudTeams> | null = null;
  const listeners = new Set<(teams: CloudTeams) => void>();
  const publish = (next: CloudTeams): CloudTeams => {
    teams = next;
    for (const listener of listeners) listener(next);
    return next;
  };
  const computers = (): Promise<CloudComputer[]> => api.remoteSetup.get().then((settings) => settings.computers);
  const load = async (): Promise<CloudTeams> => {
    if (started === null) {
      started = Promise.all([computers(), api.remote.list().catch(() => null)]).then(([list, snapshot]) => {
        fixture = snapshot?.fixture === true;
        return standInTeams(list, fixture, Date.now());
      });
    }
    const first = await started;
    return reconciledTeams(teams ?? first, await computers());
  };
  const current = async (): Promise<CloudTeams> => teams ?? publish(await load());
  const contactOf = async (localId: string): Promise<TeamContact> => {
    const probe = await api.remoteSetup.probe({ id: localId, automatic: true }).catch(() => null);
    const at = Date.now();
    if (probe !== null && probe.reachable) return { state: "online", at };
    return { state: "offline", at, reason: probe === null || probe.reachable ? "unknown" : probe.reason, lastOnlineAt: null };
  };
  const inviteLocal = async (teamId: string): Promise<{ teamComputer: string; localId: string } | null> => {
    const team = (await current()).teams.find((each) => each.id === teamId);
    const found = team?.computers.find((computer) => computer.localId !== null && computer.contact.state === "online");
    return found === undefined || found.localId === null ? null : { teamComputer: found.id, localId: found.localId };
  };
  const invitesOf = (teamId: string, invites: TeamInvite[]): void => {
    if (teams === null) return;
    publish(sortTeams(teams.teams.map((team) => (team.id === teamId ? { ...team, invites } : team))));
  };
  return {
    list: async () => publish(await load()),
    sync: async (args) => {
      const now = await current();
      const targets = now.teams.filter((team) => args?.teamId === undefined || team.id === args.teamId);
      const locals = targets.flatMap((team) => team.computers.flatMap((computer) => (computer.localId === null ? [] : [computer.localId])));
      const contacts = new Map(await Promise.all(locals.map(async (id) => [id, await contactOf(id)] as const)));
      return { ok: true, teams: publish(withContacts(await current(), contacts, Date.now())) };
    },
    create: async (args) => {
      const teamId = `tm-${randomHex(8)}`;
      return { ok: true, teamId, teams: publish(createdTeams(await current(), { ...args, teamId, meId: randomHex(16) })) };
    },
    rename: async (args) => {
      const result = renamedTeams(await current(), args.teamId, args.name);
      return result.ok ? { ok: true, teams: publish(result.teams) } : result;
    },
    addComputer: async (args) => {
      const local = (await computers()).find((computer) => sameSshAddress(computer.ssh, args.draft.ssh));
      if (local === undefined) return { ok: false, failure: "not-found", detail: "" };
      const result = computerAttached(reconciledTeams(await current(), await computers()), args.teamId, local, Date.now());
      return result.ok ? { ok: true, teams: publish(result.teams), computerId: result.computerId ?? "", localId: local.id } : result;
    },
    removeComputer: async (args) => {
      const team = (await current()).teams.find((each) => each.id === args.teamId);
      const localId = team?.computers.find((computer) => computer.id === args.computerId)?.localId ?? null;
      const result = computerRemoved(await current(), args.teamId, args.computerId);
      if (!result.ok) return result;
      publish(result.teams);
      if (localId !== null) await api.remoteSetup.remove(localId).catch(() => undefined);
      return { ok: true, teams: publish(reconciledTeams(result.teams, await computers())) };
    },
    setRole: async (args) => {
      const result = roleSet(await current(), args.teamId, args.personId, args.role);
      return result.ok ? { ok: true, teams: publish(result.teams) } : result;
    },
    removeMember: async (args) => {
      const result = memberRemoved(await current(), args.teamId, args.personId, Date.now());
      return result.ok ? { ...result, teams: publish(result.teams) } : result;
    },
    inviteCreate: async (args) => {
      const local = await inviteLocal(args.teamId);
      if (local === null) return { ok: false, failure: "offline", detail: "" };
      const made = await api.remoteSetup.inviteCreate({ computerId: local.localId });
      if (!made.ok) return made.failure === "unsupported" ? { ok: false, failure: "unsupported", detail: made.detail } : { ok: false, failure: "invalid", detail: made.detail };
      const team = (await current()).teams.find((each) => each.id === args.teamId);
      const missed = team?.computers.filter((computer) => computer.id !== local.teamComputer).map((computer) => computer.id) ?? [];
      const invites = made.invites.map((invite) => ({ ...invite, computers: [local.teamComputer] }));
      invitesOf(args.teamId, invites);
      return { ok: true, code: made.code, invite: { ...made.invite, computers: [local.teamComputer] }, computerId: local.teamComputer, localId: local.localId, missed, invites };
    },
    inviteWithdraw: async (args) => {
      const local = await inviteLocal(args.teamId);
      if (local === null) return { ok: false, failure: "offline", detail: "" };
      const result = await api.remoteSetup.inviteWithdraw({ computerId: local.localId, inviteId: args.inviteId });
      if (!result.ok) return { ok: false, failure: "invalid", detail: "" };
      const invites = result.invites.map((invite) => ({ ...invite, computers: [local.teamComputer] }));
      invitesOf(args.teamId, invites);
      return { ok: true, invites };
    },
    join: async (args) => {
      const local = (await computers()).find((computer) => sameSshAddress(computer.ssh, args.draft.ssh));
      if (local === undefined) return { ok: false, failure: "not-found", detail: "" };
      const meId = local.me?.id ?? randomHex(16);
      const result = joinedTeams(reconciledTeams(await current(), await computers()), local, args.name, meId, fixture, Date.now());
      return { ok: true, teams: publish(result.teams), teamId: result.teamId, computers: result.computers };
    },
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const teamSource: TeamSource = standInSource();

let shown: CloudTeams | null = null;
let subscribed = false;
const watchers = new Set<() => void>();

function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

/** 第一个订阅者读一次本机缓存、再连一遍团队的电脑；之后跟着推送换 */
export function useTeams(): CloudTeams | null {
  useEffect(() => {
    if (subscribed) return;
    subscribed = true;
    teamSource.onChanged((next) => {
      shown = next;
      for (const watcher of watchers) watcher();
    });
    void teamSource
      .list()
      .then(() => teamSource.sync())
      .catch(() => undefined);
  }, []);
  return useSyncExternalStore(subscribe, () => shown);
}
