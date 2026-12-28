/**
 * ORBITA_REMOTE_FIXTURE 下的团队（不连网、不写盘）：两个团队，名字是编的。
 * - 「Orbit Lab」在 gpubox 与 labbox 上；labbox 这时连不上；Kai 被移除了，labbox 上还没删干净。
 * - 「Night Shift」也在 labbox 上，但是另一个账号（orbita-night），成员另是一拨人；我在两个团队里是两个 id。
 * - 设置页 fixture 里其余的互联电脑是升级前加的、还没连上过（provisional），各自一台电脑的团队。
 */
import { randomBytes } from "node:crypto";
import { encodeInviteCode, teamInviteTag } from "../../shared/invite-code.ts";
import {
  accountFit,
  provisionalTeamId,
  type CloudTeam,
  type CloudTeams,
  type TeamAccountCheckResult,
  type TeamAddComputerResult,
  type TeamComputer,
  type TeamCreateResult,
  type TeamInviteCreateResult,
  type TeamInviteWithdrawResult,
  type TeamJoinResult,
  type TeamMember,
  type TeamRemoveMemberResult,
  type TeamResult,
  type TeamRole,
} from "../../shared/remote-team.ts";
import type { CloudComputer, CloudComputerDraft } from "../../shared/remote-setup.ts";
import { fixturePersonId } from "./fixture.ts";
import { provisionalComputerId } from "./team-store.ts";

const HOUR_MS = 3_600_000;
export const FIXTURE_TEAM_ONE = "tm-0f0f0f0f0f0f0001";
export const FIXTURE_TEAM_TWO = "tm-0f0f0f0f0f0f0002";
const GPU = "pc-0f0f0f0f0001";
const LAB = "pc-0f0f0f0f0002";
const NIGHT_LAB = "pc-0f0f0f0f0003";
/** 「Night Shift」在 labbox 上的那个账号在本机的 id（设置页的 fixture 里没有它：那份名单是按旧的一台一个账号列的） */
export const FIXTURE_NIGHT_LOCAL_ID = "labbox-night";

function member(seed: string, name: string, role: TeamRole, hasKey = true): TeamMember {
  return { id: fixturePersonId(seed), name, role, picture: null, hasKey };
}

function byName<T extends { name: string; id: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export class TeamFixture {
  private teams: CloudTeam[];
  private readonly onChanged: (teams: CloudTeams) => void;

  constructor(computers: readonly Pick<CloudComputer, "id" | "name" | "ssh">[], onChanged: (teams: CloudTeams) => void = () => undefined, now: number = Date.now()) {
    this.onChanged = onChanged;
    const online = { state: "online" as const, at: now };
    const lab: TeamComputer = { id: LAB, name: "labbox", account: "dev", addresses: ["dev@labbox"], localId: "labbox", contact: { state: "offline", at: now, reason: "timeout", lastOnlineAt: now - 3 * HOUR_MS } };
    this.teams = [
      {
        id: FIXTURE_TEAM_ONE,
        name: "Orbit Lab",
        members: byName([member("me", "Alex Lin", "manager"), member("sam", "Sam Lee", "inviter"), member("zhou", "周航", "member"), member("jordan", "jordan", "member", false)]),
        computers: [{ id: GPU, name: "gpubox", account: "dev", addresses: ["dev@100.64.0.10"], localId: "gpubox", contact: online }, lab],
        removals: [{ personId: fixturePersonId("kai"), name: "Kai", removedAt: now - HOUR_MS, pending: [LAB] }],
        conflicts: [],
        invites: [{ id: "0f".repeat(16), expiresAt: now + 20 * HOUR_MS, computers: [GPU] }],
        me: fixturePersonId("me"),
        seenAt: now,
      },
      {
        id: FIXTURE_TEAM_TWO,
        name: "Night Shift",
        members: byName([member("me-night", "Alex Lin", "member"), member("lena", "Lena", "manager"), member("theo", "Theo", "member")]),
        computers: [{ id: NIGHT_LAB, name: "labbox", account: "orbita-night", addresses: ["orbita-night@labbox"], localId: FIXTURE_NIGHT_LOCAL_ID, contact: online }],
        removals: [],
        conflicts: [],
        invites: [],
        me: fixturePersonId("me-night"),
        seenAt: now,
      },
      ...computers
        .filter((computer) => computer.id !== "gpubox" && computer.id !== "labbox")
        .map(
          (computer): CloudTeam => ({
            id: provisionalTeamId(computer.id),
            name: computer.name,
            members: [member("me", "Alex Lin", "manager")],
            computers: [{ id: provisionalComputerId(computer.id), name: computer.name, account: null, addresses: [computer.ssh], localId: computer.id, contact: { state: "unknown", lastOnlineAt: null } }],
            removals: [],
            conflicts: [],
            invites: [],
            me: fixturePersonId("me"),
            seenAt: null,
            provisional: true,
          }),
        ),
    ];
  }

  list(): CloudTeams {
    return { teams: byName(this.teams) };
  }

  private changed(): CloudTeams {
    const teams = this.list();
    this.onChanged(teams);
    return teams;
  }

  private find(teamId: string): CloudTeam | null {
    return this.teams.find((team) => team.id === teamId) ?? null;
  }

  private replace(next: CloudTeam): void {
    this.teams = this.teams.map((team) => (team.id === next.id ? next : team));
  }

  private manage(teamId: string): { ok: true; team: CloudTeam } | { ok: false; failure: "not-found" | "provisional" | "not-manager"; detail: string } {
    const team = this.find(teamId);
    if (team === null) return { ok: false, failure: "not-found", detail: `no team ${teamId}` };
    if (team.provisional === true) return { ok: false, failure: "provisional", detail: "sync this team first" };
    if (team.members.find((each) => each.id === team.me)?.role !== "manager") return { ok: false, failure: "not-manager", detail: "you are not a manager of this team" };
    return { ok: true, team };
  }

  /** provisional 的连上了：成了真的团队（同一个本机 id） */
  sync(teamId?: string): TeamResult {
    const now = Date.now();
    this.teams = this.teams.map((team) => {
      if (team.provisional !== true || (teamId !== undefined && team.id !== teamId)) return team;
      const { provisional: _provisional, ...rest } = team;
      const local = team.computers[0]?.localId ?? "";
      const hex = Buffer.from(local).toString("hex").padEnd(16, "0").slice(0, 16);
      return { ...rest, id: `tm-${hex}`, seenAt: now, computers: team.computers.map((c) => ({ ...c, contact: { state: "online" as const, at: now } })) };
    });
    return { ok: true, teams: this.changed() };
  }

  create(name: string, myName: string): TeamCreateResult {
    const id = `tm-${randomBytes(8).toString("hex")}`;
    const me = randomBytes(16).toString("hex");
    this.teams.push({ id, name, members: [{ id: me, name: myName, role: "manager", picture: null, hasKey: true }], computers: [], removals: [], conflicts: [], invites: [], me, seenAt: null });
    return { ok: true, teams: this.changed(), teamId: id };
  }

  rename(teamId: string, name: string): TeamResult {
    const checked = this.manage(teamId);
    if (!checked.ok) return checked;
    this.replace({ ...checked.team, name });
    return { ok: true, teams: this.changed() };
  }

  setRole(teamId: string, personId: string, role: TeamRole): TeamResult {
    const checked = this.manage(teamId);
    if (!checked.ok) return checked;
    const team = checked.team;
    const target = team.members.find((each) => each.id === personId);
    if (target === undefined) return { ok: false, failure: "not-found", detail: "no such member" };
    if (target.role === "manager" && role !== "manager" && team.members.filter((each) => each.role === "manager").length <= 1) {
      return { ok: false, failure: "last-manager", detail: "a team needs at least one manager" };
    }
    this.replace({ ...team, members: team.members.map((each) => (each.id === personId ? { ...each, role } : each)) });
    return { ok: true, teams: this.changed() };
  }

  /** 连不上的电脑记成还没删干净 */
  removeMember(teamId: string, personId: string): TeamRemoveMemberResult {
    const checked = this.manage(teamId);
    if (!checked.ok) return checked;
    const team = checked.team;
    if (personId === team.me) return { ok: false, failure: "self", detail: "you cannot remove yourself" };
    const target = team.members.find((each) => each.id === personId);
    if (target === undefined) return { ok: false, failure: "not-found", detail: "no such member" };
    const pending = team.computers.filter((c) => c.contact.state !== "online").map((c) => c.id);
    const done = team.computers.filter((c) => c.contact.state === "online").map((c) => c.id);
    this.replace({
      ...team,
      members: team.members.filter((each) => each.id !== personId),
      removals: pending.length === 0 ? team.removals : [...team.removals, { personId, name: target.name, removedAt: Date.now(), pending }],
    });
    return { ok: true, teams: this.changed(), done, pending, noKey: target.hasKey ? [] : done };
  }

  removeComputer(teamId: string, computerId: string): TeamResult {
    const checked = this.manage(teamId);
    if (!checked.ok) return checked;
    if (checked.team.computers.length <= 1) return { ok: false, failure: "invalid", detail: "a team keeps at least one computer" };
    const team = checked.team;
    this.replace({
      ...team,
      computers: team.computers.filter((c) => c.id !== computerId),
      removals: team.removals.map((r) => ({ ...r, pending: r.pending.filter((id) => id !== computerId) })).filter((r) => r.pending.length > 0),
    });
    return { ok: true, teams: this.changed() };
  }

  /** 地址里带 night 的账号装着「Night Shift」 */
  accountCheck(teamId: string, draft: CloudComputerDraft): TeamAccountCheckResult {
    const holding = draft.ssh.includes("night")
      ? { kind: "team" as const, teamId: FIXTURE_TEAM_TWO, name: "Night Shift", members: 3 }
      : { kind: "empty" as const };
    return { ok: true, holding, fit: accountFit(holding, teamId) };
  }

  addComputer(teamId: string, draft: CloudComputerDraft): TeamAddComputerResult {
    const checked = this.manage(teamId);
    if (!checked.ok) return checked;
    const fit = this.accountCheck(teamId, draft);
    if (fit.ok && fit.fit === "other-team") return { ok: false, failure: "other-team", detail: "this account already holds another team: Night Shift" };
    const id = `pc-${randomBytes(6).toString("hex")}`;
    const localId = `cloud-${randomBytes(6).toString("hex")}`;
    const computer: TeamComputer = { id, name: draft.name, account: draft.ssh.split("@")[0] ?? null, addresses: [draft.ssh], localId, contact: { state: "online", at: Date.now() } };
    this.replace({ ...checked.team, computers: [...checked.team.computers, computer] });
    return { ok: true, teams: this.changed(), computerId: id, localId };
  }

  inviteCreate(teamId: string): TeamInviteCreateResult {
    const team = this.find(teamId);
    if (team === null) return { ok: false, failure: "not-found", detail: `no team ${teamId}` };
    if (team.provisional === true) return { ok: false, failure: "provisional", detail: "sync this team first" };
    const role = team.members.find((each) => each.id === team.me)?.role;
    if (role !== "manager" && role !== "inviter") return { ok: false, failure: "not-allowed", detail: "only managers and people allowed to invite" };
    const reached = team.computers.filter((c) => c.contact.state === "online" && c.localId !== null);
    const first = reached[0];
    if (first === undefined || first.localId === null) return { ok: false, failure: "offline", detail: "no computer of this team could be reached" };
    const expiresAt = Math.floor((Date.now() + 24 * HOUR_MS) / 1000) * 1000;
    const invite = { id: randomBytes(16).toString("hex"), expiresAt, computers: reached.map((c) => c.id) };
    const invites = [...team.invites, invite];
    this.replace({ ...team, invites });
    const code = encodeInviteCode({ secret: new Uint8Array(randomBytes(16)), expiresAt, team: teamInviteTag(team.id) });
    return { ok: true, code, invite, computerId: first.id, localId: first.localId, missed: team.computers.filter((c) => !reached.includes(c)).map((c) => c.id), invites };
  }

  inviteWithdraw(teamId: string, inviteId: string): TeamInviteWithdrawResult {
    const team = this.find(teamId);
    if (team === null) return { ok: false, failure: "not-found", detail: `no team ${teamId}` };
    const invites = team.invites.filter((each) => each.id !== inviteId);
    this.replace({ ...team, invites });
    this.changed();
    return { ok: true, invites };
  }

  /** 加入一个两台电脑的团队：第一台（邀请里那台）能用，另一台这次连不上、等队友的 Orbita 带过去 */
  join(draft: CloudComputerDraft, name: string): TeamJoinResult {
    const id = `tm-${randomBytes(8).toString("hex")}`;
    const me = randomBytes(16).toString("hex");
    const now = Date.now();
    const first: TeamComputer = { id: `pc-${randomBytes(6).toString("hex")}`, name: draft.name, account: draft.ssh.split("@")[0] ?? null, addresses: [draft.ssh], localId: `cloud-${randomBytes(6).toString("hex")}`, contact: { state: "online", at: now } };
    const second: TeamComputer = { id: `pc-${randomBytes(6).toString("hex")}`, name: "teambox-2", account: "orbita-team", addresses: ["orbita-team@teambox-2"], localId: null, contact: { state: "not-set-up" } };
    this.teams.push({
      id,
      name: "Invite Team",
      members: byName([{ id: me, name, role: "member", picture: null, hasKey: true }, member("noor", "Noor", "manager")]),
      computers: [first, second],
      removals: [],
      conflicts: [],
      invites: [],
      me,
      seenAt: now,
    });
    return {
      ok: true,
      teams: this.changed(),
      teamId: id,
      computers: [
        { computerId: first.id, outcome: "joined" },
        { computerId: second.id, outcome: "waiting" },
      ],
    };
  }
}
