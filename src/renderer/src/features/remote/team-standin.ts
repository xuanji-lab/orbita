/**
 * 主进程的团队一侧（remote-team:* 的 handler）落地之前，页面靠这一份在本机拼团队：
 * 升级前的每台互联电脑先成为只有它一台的团队（provisional），连上以后换成真的团队。
 * 合成数据（ORBITA_REMOTE_FIXTURE）下另外排两个团队给页面用。整份在真的 handler 接上后删掉。
 */
import type { CloudComputer, CloudMember } from "../../../../shared/remote-setup.ts";
import {
  managerCount,
  migratedTeamName,
  provisionalTeamId,
  type CloudTeam,
  type CloudTeams,
  type TeamComputer,
  type TeamContact,
  type TeamFailure,
  type TeamJoinComputer,
  type TeamMember,
  type TeamRole,
} from "../../../../shared/remote-team.ts";

function hex(seed: string, length: number): string {
  let out = "";
  for (let round = 0; out.length < length; round++) {
    let h = (0x811c9dc5 ^ round) >>> 0;
    for (const ch of seed) {
      h ^= ch.codePointAt(0) ?? 0;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, "0");
  }
  return out.slice(0, length);
}

export function teamComputerIdOf(localId: string): string {
  return `pc-${hex(`pc:${localId}`, 12)}`;
}

function realTeamIdOf(seed: string): string {
  return `tm-${hex(`tm:${seed}`, 16)}`;
}

export function roleOfMember(member: Pick<CloudMember, "manager" | "mayInvite">): TeamRole {
  return member.manager ? "manager" : member.mayInvite ? "inviter" : "member";
}

function teamMemberOf(member: CloudMember): TeamMember {
  return { id: member.id, name: member.name, role: roleOfMember(member), picture: null, hasKey: member.hasKey };
}

function byName<T extends { name: string }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name));
}

function accountOf(ssh: string): string | null {
  const at = ssh.indexOf("@");
  return at > 0 ? ssh.slice(0, at) : null;
}

export const FIXTURE_WAITING_COMPUTER = "nightbox";

function waitingComputer(seed: string): TeamComputer {
  return { id: teamComputerIdOf(seed), name: FIXTURE_WAITING_COMPUTER, account: null, addresses: [], localId: null, contact: { state: "not-set-up" } };
}

function teamComputerOf(computer: CloudComputer, contact: TeamContact): TeamComputer {
  return { id: teamComputerIdOf(computer.id), name: computer.name, account: accountOf(computer.ssh), addresses: [computer.ssh], localId: computer.id, contact };
}

function firstContact(computer: CloudComputer): TeamContact {
  return { state: "unknown", lastOnlineAt: computer.roster?.seenAt ?? null };
}

/** 升级前的一台互联电脑：名字、成员、我都取自本机记着的那份 */
export function migratedTeamOf(computer: CloudComputer): CloudTeam {
  const people = computer.roster?.people ?? [];
  const me = computer.me !== null && people.some((person) => person.id === computer.me?.id) ? computer.me.id : null;
  return {
    id: provisionalTeamId(computer.id),
    name: migratedTeamName(computer.name),
    members: byName(people.map(teamMemberOf)),
    computers: [teamComputerOf(computer, firstContact(computer))],
    removals: [],
    conflicts: [],
    invites: [],
    me,
    seenAt: computer.roster?.seenAt ?? null,
    provisional: true,
  };
}

/** 连上过一次：同一台电脑得到同一个团队 id */
export function realisedTeamOf(team: CloudTeam, now: number): CloudTeam {
  if (team.provisional !== true) return team;
  const { provisional: _dropped, ...rest } = team;
  return { ...rest, id: realTeamIdOf(team.id), seenAt: now };
}

function fixtureTeams(computers: readonly CloudComputer[], now: number): { teams: CloudTeam[]; used: Set<string> } {
  const find = (id: string): CloudComputer | undefined => computers.find((computer) => computer.id === id);
  const gpubox = find("gpubox");
  const labbox = find("labbox");
  const gpuLab = find("gpu-lab");
  const macMini = find("mac-mini");
  if (gpubox === undefined || labbox === undefined) return { teams: [], used: new Set() };
  const used = new Set<string>();
  const teams: CloudTeam[] = [];
  const people = gpubox.roster?.people ?? [];
  const leaving = people.at(-1);
  const stay = people.filter((person) => person !== leaving);
  const firstComputers = [gpubox, ...(gpuLab === undefined ? [] : [gpuLab])];
  firstComputers.forEach((computer) => used.add(computer.id));
  const away = waitingComputer(`fixture:${FIXTURE_WAITING_COMPUTER}`);
  teams.push({
    id: realTeamIdOf("fixture-generative"),
    name: "生成模型组",
    members: byName(stay.map(teamMemberOf)),
    computers: [...firstComputers.map((computer) => teamComputerOf(computer, firstContact(computer))), away],
    removals: leaving === undefined ? [] : [{ personId: leaving.id, name: leaving.name, removedAt: now - 3_600_000, pending: [away.id] }],
    conflicts: [],
    invites: [],
    me: gpubox.me?.id ?? null,
    seenAt: now,
  });
  const secondComputers = [labbox, ...(macMini === undefined ? [] : [macMini])];
  secondComputers.forEach((computer) => used.add(computer.id));
  const me = macMini?.me?.id ?? null;
  teams.push({
    id: realTeamIdOf("fixture-orbita"),
    name: "设计组",
    members: byName((labbox.roster?.people ?? []).map(teamMemberOf)),
    computers: secondComputers.map((computer) => teamComputerOf(computer, firstContact(computer))),
    removals: [],
    conflicts: [],
    invites: [],
    me,
    seenAt: now,
  });
  return { teams, used };
}

export function sortTeams(teams: readonly CloudTeam[]): CloudTeams {
  return { teams: byName(teams) };
}

export function standInTeams(computers: readonly CloudComputer[], fixture: boolean, now: number): CloudTeams {
  const scripted = fixture ? fixtureTeams(computers, now) : { teams: [], used: new Set<string>() };
  const migrated = computers.filter((computer) => !scripted.used.has(computer.id)).map(migratedTeamOf);
  return sortTeams([...scripted.teams, ...migrated]);
}

/** 本机配置变了（加了 / 去掉一台）：新的那台先成为它自己的团队，没了的那台从团队里拿掉 */
export function reconciledTeams(current: CloudTeams, computers: readonly CloudComputer[]): CloudTeams {
  const known = new Set(computers.map((computer) => computer.id));
  const kept = current.teams
    .map((team) => ({ ...team, computers: team.computers.filter((computer) => computer.localId === null || known.has(computer.localId)) }))
    .filter((team) => team.provisional !== true || team.computers.length > 0);
  const placed = new Set(kept.flatMap((team) => team.computers.map((computer) => computer.localId)));
  const added = computers.filter((computer) => !placed.has(computer.id)).map(migratedTeamOf);
  return sortTeams([...kept, ...added]);
}

/** 连上了：名册带过去；我是管理员时，那几台上没删完的移除就此删完 */
export function withContacts(current: CloudTeams, contacts: ReadonlyMap<string, TeamContact>, now: number): CloudTeams {
  return sortTeams(
    current.teams.map((team) => {
      const computers = team.computers.map((computer) => {
        const contact = computer.localId === null ? undefined : contacts.get(computer.localId);
        return contact === undefined ? computer : { ...computer, contact };
      });
      const reached = new Set(computers.filter((computer) => computer.contact.state === "online").map((computer) => computer.id));
      const removals =
        myRoleIn(team) === "manager"
          ? team.removals.map((removal) => ({ ...removal, pending: removal.pending.filter((id) => !reached.has(id)) })).filter((removal) => removal.pending.length > 0)
          : team.removals;
      const next = { ...team, computers, removals };
      return computers.some((computer) => computer.contact.state === "online") ? realisedTeamOf(next, now) : next;
    }),
  );
}

type Change = { ok: true; teams: CloudTeams } | { ok: false; failure: TeamFailure; detail: string };

function change(current: CloudTeams, teamId: string, edit: (team: CloudTeam) => CloudTeam | TeamFailure): Change {
  const team = current.teams.find((each) => each.id === teamId);
  if (team === undefined) return { ok: false, failure: "not-found", detail: "" };
  if (team.provisional === true) return { ok: false, failure: "provisional", detail: "" };
  const next = edit(team);
  if (typeof next === "string") return { ok: false, failure: next, detail: "" };
  return { ok: true, teams: sortTeams(current.teams.map((each) => (each.id === teamId ? next : each))) };
}

function myRoleIn(team: CloudTeam): TeamRole | null {
  return team.members.find((member) => member.id === team.me)?.role ?? null;
}

export function createdTeams(current: CloudTeams, args: { name: string; myName: string; teamId: string; meId: string }): CloudTeams {
  const team: CloudTeam = {
    id: args.teamId,
    name: args.name.trim(),
    members: [{ id: args.meId, name: args.myName.trim(), role: "manager", picture: null, hasKey: true }],
    computers: [],
    removals: [],
    conflicts: [],
    invites: [],
    me: args.meId,
    seenAt: null,
  };
  return sortTeams([...current.teams, team]);
}

export function renamedTeams(current: CloudTeams, teamId: string, name: string): Change {
  return change(current, teamId, (team) => (myRoleIn(team) === "manager" ? { ...team, name: name.trim() } : "not-manager"));
}

export function roleSet(current: CloudTeams, teamId: string, personId: string, role: TeamRole): Change {
  return change(current, teamId, (team) => {
    if (myRoleIn(team) !== "manager") return "not-manager";
    const target = team.members.find((member) => member.id === personId);
    if (target === undefined) return "not-found";
    if (target.role === "manager" && role !== "manager" && managerCount(team) <= 1) return "last-manager";
    return { ...team, members: team.members.map((member) => (member.id === personId ? { ...member, role } : member)) };
  });
}

/** 这次连上的删干净；连不上的记进 removals，等下次有管理员的 Orbita 连上 */
export function memberRemoved(
  current: CloudTeams,
  teamId: string,
  personId: string,
  now: number,
): { ok: true; teams: CloudTeams; done: string[]; pending: string[] } | { ok: false; failure: TeamFailure; detail: string } {
  let done: string[] = [];
  let pending: string[] = [];
  const result = change(current, teamId, (team) => {
    if (myRoleIn(team) !== "manager") return "not-manager";
    if (personId === team.me) return "self";
    const target = team.members.find((member) => member.id === personId);
    if (target === undefined) return "not-found";
    if (target.role === "manager" && managerCount(team) <= 1) return "last-manager";
    done = team.computers.filter((computer) => computer.contact.state === "online").map((computer) => computer.id);
    pending = team.computers.filter((computer) => computer.contact.state !== "online").map((computer) => computer.id);
    return {
      ...team,
      members: team.members.filter((member) => member.id !== personId),
      removals: pending.length === 0 ? team.removals : [...team.removals, { personId, name: target.name, removedAt: now, pending }],
    };
  });
  return result.ok ? { ok: true, teams: result.teams, done, pending } : result;
}

export function computerRemoved(current: CloudTeams, teamId: string, computerId: string): Change {
  return change(current, teamId, (team) => {
    if (myRoleIn(team) !== "manager") return "not-manager";
    if (!team.computers.some((computer) => computer.id === computerId)) return "not-found";
    return {
      ...team,
      computers: team.computers.filter((computer) => computer.id !== computerId),
      removals: team.removals.map((removal) => ({ ...removal, pending: removal.pending.filter((id) => id !== computerId) })).filter((removal) => removal.pending.length > 0),
    };
  });
}

/** 加电脑那一串在本机存下了这台：把它从它自己的那个临时团队挪进 teamId */
export function computerAttached(current: CloudTeams, teamId: string, computer: CloudComputer, now: number): Change & { computerId?: string } {
  const without = { teams: current.teams.filter((team) => !(team.provisional === true && team.computers.some((each) => each.localId === computer.id))) };
  const result = change(without, teamId, (team) => {
    if (myRoleIn(team) !== "manager") return "not-manager";
    if (team.computers.some((each) => each.localId === computer.id)) return "duplicate";
    return { ...team, computers: [...team.computers, teamComputerOf(computer, { state: "online", at: now })] };
  });
  return result.ok ? { ...result, computerId: teamComputerIdOf(computer.id) } : result;
}


/**
 * 被邀请方起好名、第一台存进本机之后：它所在的团队带着每台电脑一起出来。
 * 合成数据里这个团队还有一台这台设备没连上的，等队友的 Orbita 把名册带过去
 */
export function joinedTeams(
  current: CloudTeams,
  computer: CloudComputer,
  myName: string,
  meId: string,
  fixture: boolean,
  now: number,
): { teams: CloudTeams; teamId: string; computers: TeamJoinComputer[] } {
  const existing = current.teams.find((team) => team.computers.some((each) => each.localId === computer.id));
  const others = existing === undefined ? current.teams : current.teams.filter((team) => team !== existing);
  const joined = teamComputerOf(computer, { state: "online", at: now });
  const waiting: TeamComputer[] = fixture ? [waitingComputer(`${computer.id}:${FIXTURE_WAITING_COMPUTER}`)] : [];
  const people = (computer.roster?.people ?? []).map(teamMemberOf).filter((member) => member.id !== meId);
  const team: CloudTeam = {
    id: realTeamIdOf(`joined:${computer.id}`),
    name: migratedTeamName(computer.name),
    members: byName([...people, { id: meId, name: myName, role: "member", picture: null, hasKey: true }]),
    computers: [joined, ...waiting],
    removals: [],
    conflicts: [],
    invites: [],
    me: meId,
    seenAt: now,
  };
  return {
    teams: sortTeams([...others, team]),
    teamId: team.id,
    computers: team.computers.map((each) => ({ computerId: each.id, outcome: each.localId === null ? "waiting" : "joined" })),
  };
}
