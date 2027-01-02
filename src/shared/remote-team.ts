/**
 * 互联以团队为单位：一个团队有名字、成员、电脑。团队记录存在团队每台电脑的团队账号里（~/.orbita-shared/team.json），
 * 本机缓存一份（<配置目录>/remote-teams.json），连不上时照样显示。名册（成员、角色、名字、头像标记、钥匙）每台一样：
 * 合并只在互联电脑上的助手里做（一份实现），本机只把手里较新的那份交给落后的电脑。
 *
 * 一个账号至多装一个团队；同一台物理电脑经两个账号可以在两个团队里，两边不合并、不互相读。
 * 句子由 renderer 拼，这里只给枚举、数字与纯函数。
 */
import {
  isCloudComputerDraft,
  isNewPersonName,
  isPersonId,
  isProgressRunId,
  personNameProblem,
  type CloudComputer,
  type CloudComputerDraft,
  type CloudUnreachable,
} from "./remote-setup.ts";
import type { RemoteWorkspace } from "./remote-sessions.ts";

/** 今天的三种角色：管理员、可以邀请、成员。存在团队上，每台电脑一样 */
export type TeamRole = "manager" | "inviter" | "member";

export const TEAM_ROLES: readonly TeamRole[] = ["manager", "inviter", "member"];

export function isTeamRole(value: unknown): value is TeamRole {
  return value === "manager" || value === "inviter" || value === "member";
}

/** 由第一个写下团队记录的一方随机生成（迁移时：第一个碰到这台电脑的新版助手，在名册的锁里） */
export function isTeamId(value: unknown): value is string {
  return typeof value === "string" && /^tm-[0-9a-f]{16}$/.test(value);
}

/** 团队里一台电脑的 id，全队一样（本机 remote.json 里的 host id 是各设备自己的，不是它） */
export function isTeamComputerId(value: unknown): value is string {
  return typeof value === "string" && /^pc-[0-9a-f]{12}$/.test(value);
}

export const TEAM_NAME_MAX = 40;

export function isTeamName(value: unknown): value is string {
  return typeof value === "string" && personNameProblem(value) === null && [...value.trim()].length <= TEAM_NAME_MAX;
}

export interface TeamMember {
  /** 同一个人在这个团队的每台电脑上是同一个 id；在另一个团队里是另一个 id */
  id: string;
  name: string;
  role: TeamRole;
  /** 头像版本（16 位十六进制），没有头像是 null；图本身照旧经 remote-pictures 取 */
  picture: string | null;
  /** 团队记录里为他记着至少一把公钥 */
  hasKey: boolean;
}

/**
 * - online：这次同步连上了；
 * - offline：试过、没连上（reason 同 CloudProbe）；
 * - unknown：这次启动以来还没试过；
 * - not-set-up：这台设备上还没有这台电脑（加入时连不上它，或刚加进团队）：等任何一位队友的 Orbita 连上它把名册带过去，
 *   之后本机自己连得上，不用再要邀请码
 */
export type TeamContact =
  | { state: "online"; at: number }
  | { state: "offline"; at: number; reason: CloudUnreachable; lastOnlineAt: number | null }
  | { state: "unknown"; lastOnlineAt: number | null }
  | { state: "not-set-up" };

export interface TeamComputer {
  id: string;
  /** 加它的管理员起的名字，全队一样 */
  name: string;
  /** 团队在这台电脑上的系统账号；那台的助手自己报，旧记录没有是 null */
  account: string | null;
  /** 已知的地址（`账号@主机[:端口]`），第一条是加进来时用的 */
  addresses: string[];
  /** 本机 remote.json 里对应的那台的 id；本机还没有它是 null */
  localId: string | null;
  contact: TeamContact;
  /**
   * 本机这次运行里最近一次交团队记录给它时，助手说改了一半、没撤干净的文件（显示用的 ~/ 打头的路径）。
   * 之后交给它成了就清掉；缺席 = 没什么要说的
   */
  halfChanged?: string[];
}

/** 移除一个人：每台电脑上删他的钥匙与名册条目。pending = 还没删干净的电脑（连不上），下次有管理员的 Orbita 连上就删 */
export interface TeamRemoval {
  personId: string;
  name: string;
  removedAt: number;
  pending: string[];
}

/**
 * 两台电脑分开时同一项被改了两次：较晚的留下，较早的那次记在这里（不悄悄丢）。
 * field = team-name 时 personId 为 null。最多留最近 20 条
 */
export interface TeamConflict {
  personId: string | null;
  field: "name" | "role" | "picture" | "team-name";
  kept: string;
  lost: string;
  at: number;
}

export interface CloudTeam {
  /** provisional 的是 `pv-<本机 host id>`，其余是 isTeamId */
  id: string;
  name: string;
  /** 按名字排 */
  members: TeamMember[];
  /** 按加进团队的先后 */
  computers: TeamComputer[];
  /** 只有还没删干净的 */
  removals: TeamRemoval[];
  conflicts: TeamConflict[];
  /** 这台设备发出去、还开着的邀请（码本身不留） */
  invites: TeamInvite[];
  /** 我在这个团队里的 id；还没起名、被移除了是 null */
  me: string | null;
  /** 本机钟，最近一次从任何一台读到团队记录；从没读到过是 null */
  seenAt: number | null;
  /**
   * 升级前加的互联电脑、升级后还没连上过：本机按它自己拼出的一台电脑的团队（名字、成员取自本机记着的名册）。
   * 只接受 sync；连上后换成真的团队（同一台电脑，所有人得到同一个团队 id）
   */
  provisional?: true;
}

export interface CloudTeams {
  /** 按名字排 */
  teams: CloudTeam[];
}

export function provisionalTeamId(localHostId: string): string {
  return `pv-${localHostId}`;
}

export function isProvisionalTeamId(value: unknown): value is string {
  return typeof value === "string" && /^pv-[A-Za-z0-9_-]{1,64}$/.test(value);
}

function isAnyTeamId(value: unknown): value is string {
  return isTeamId(value) || isProvisionalTeamId(value);
}

/**
 * 互联电脑上这个账号装着什么（助手的 team-get 报的）：
 * - empty：什么都没有（新建的账号）；
 * - team：装着一个团队；
 * - legacy：升级前的名册，还没有团队记录（members = 名册里的人数）
 */
export type TeamAccountHolding = { kind: "empty" } | { kind: "team"; teamId: string; name: string; members: number } | { kind: "legacy"; members: number };

/**
 * 把这个账号加进 teamId 这个团队行不行：装着别的团队、或装着有人的旧名册（那是另一个已有的团队）就不行。
 * 加进自己团队已有的那台算 same（什么都不用做）
 */
export function accountFit(holding: TeamAccountHolding, teamId: string): "fits" | "same" | "other-team" {
  if (holding.kind === "empty") return "fits";
  if (holding.kind === "legacy") return holding.members === 0 ? "fits" : "other-team";
  return holding.teamId === teamId ? "same" : "other-team";
}

export function parseTeamAccountHolding(raw: unknown): TeamAccountHolding | null {
  if (typeof raw !== "object" || raw === null) return null;
  const kind: unknown = Reflect.get(raw, "kind");
  const members: unknown = Reflect.get(raw, "members");
  const count = typeof members === "number" && Number.isSafeInteger(members) && members >= 0 ? members : null;
  if (kind === "empty") return { kind };
  if (kind === "legacy" && count !== null) return { kind, members: count };
  const teamId: unknown = Reflect.get(raw, "teamId");
  const name: unknown = Reflect.get(raw, "name");
  if (kind === "team" && isTeamId(teamId) && typeof name === "string" && count !== null) return { kind, teamId, name: name.slice(0, TEAM_NAME_MAX * 2), members: count };
  return null;
}

// ---- IPC ----

export const remoteTeamChannels = {
  /** 本机缓存，不连网 */
  list: "remote-team:list",
  /** 连团队的每台电脑，把较新的名册带给落后的；不给 teamId = 全部 */
  sync: "remote-team:sync",
  /** 只在本机建一个还没有电脑的团队，我是管理员 */
  create: "remote-team:create",
  rename: "remote-team:rename",
  /** 加一台电脑之前问一句这个账号装着什么（brief 38 的那一步据它拒） */
  accountCheck: "remote-team:account-check",
  /** 代替单台的 addNamed：我用团队里的同一个 id；账号装着别的团队就拒（other-team），本机什么都不写 */
  addComputer: "remote-team:add-computer",
  /** 全队都不再用它；那台电脑上的账号与文件不动 */
  removeComputer: "remote-team:remove-computer",
  setRole: "remote-team:set-role",
  removeMember: "remote-team:remove-member",
  /** 一份码给整个团队：临时钥装到每台连得上的电脑 */
  inviteCreate: "remote-team:invite-create",
  inviteWithdraw: "remote-team:invite-withdraw",
  /** 被邀请方：码已 inviteHold、第一台已 inviteRedeem 之后，起一次名，团队的每台连得上的都加好 */
  join: "remote-team:join",
} as const;

/** 载荷是整份 CloudTeams */
export const remoteTeamPushChannels = {
  changed: "remote-team:changed",
} as const;

export interface TeamSyncArgs {
  teamId?: string;
}

export interface TeamCreateArgs {
  name: string;
  /** 我在这个团队里的名字 */
  myName: string;
}

export interface TeamRenameArgs {
  teamId: string;
  name: string;
}

export interface TeamAccountCheckArgs {
  teamId: string;
  draft: CloudComputerDraft;
}

export type TeamAccountCheckResult =
  | { ok: true; holding: TeamAccountHolding; fit: "fits" | "same" | "other-team" }
  /** config-damaged：本机 remote.json 在却读不出来，什么都没发给那台电脑 */
  | { ok: false; failure: "offline" | "not-found" | "invalid" | "config-damaged"; detail: string };

export interface TeamAddComputerArgs {
  teamId: string;
  draft: CloudComputerDraft;
  /** 同 CloudAddNamedArgs.run */
  run?: string;
}

export interface TeamComputerArgs {
  teamId: string;
  computerId: string;
}

export interface TeamSetRoleArgs {
  teamId: string;
  personId: string;
  role: TeamRole;
}

export interface TeamMemberArgs {
  teamId: string;
  personId: string;
}

export interface TeamInviteWithdrawArgs {
  teamId: string;
  /** TeamInvite.id */
  inviteId: string;
}

export interface TeamJoinArgs {
  /** 已经 inviteRedeem 过的那台（邀请里的地址） */
  draft: CloudComputerDraft;
  name: string;
  run?: string;
}

/**
 * - offline：团队一台都连不上（或要连的那台连不上），什么都没改；
 * - not-found：没有这个团队 / 电脑 / 人；
 * - not-manager / not-allowed：我此刻不是管理员 / 不能邀请（在别处被改了），刷新一次；
 * - last-manager：团队至少要一位管理员；self：不能移除自己；
 * - other-team：这个账号已经给另一个团队用了；duplicate：这台已经是这个团队的；
 * - provisional：升级后还没连上过，先 sync；taken：名字在团队里被人用了；
 * - removed：我已经被移出这个团队；invalid：其余（detail 是原话）
 * - config-damaged：本机的 remote.json 在却读不出来，不往上面写，也就什么都没发给那台电脑；修好或移走它再来
 */
export type TeamFailure =
  | "offline"
  | "not-found"
  | "not-manager"
  | "not-allowed"
  | "last-manager"
  | "self"
  | "other-team"
  | "duplicate"
  | "provisional"
  | "taken"
  | "removed"
  | "config-damaged"
  | "invalid";

export type TeamResult = { ok: true; teams: CloudTeams } | { ok: false; failure: TeamFailure; detail: string };

/** config-damaged：本机 remote.json 在却读不出来，团队账一个字节没写 */
export type TeamCreateResult = { ok: true; teams: CloudTeams; teamId: string } | { ok: false; failure: "invalid" | "config-damaged"; detail: string };

export type TeamAddComputerResult =
  | { ok: true; teams: CloudTeams; computerId: string; localId: string }
  | { ok: false; failure: TeamFailure; detail: string };

/** 删干净了的电脑 / 还没删的电脑（连不上），都是团队电脑 id */
export type TeamRemoveMemberResult =
  /** noKey = 删过了、可那台上没找到对方的钥匙（什么都没删）；对方要是另有能连上的钥匙，照样能连 */
  | { ok: true; teams: CloudTeams; done: string[]; pending: string[]; noKey: string[] }
  | { ok: false; failure: TeamFailure; detail: string };

export interface TeamInvite {
  /** 本机生成，32 位十六进制 */
  id: string;
  /** 各台里最早的那个到期时刻 */
  expiresAt: number;
  /** 装上了临时钥的电脑 */
  computers: string[];
}

/**
 * computerId / localId：邀请消息里写哪一台的地址与指纹（第一台连得上的），界面照旧用它拼邀请消息。
 * missed = 这次没连上、没装临时钥的；被邀请方加入后由名册同步带过去，不用另发码
 */
export type TeamInviteCreateResult =
  | { ok: true; code: string; invite: TeamInvite; computerId: string; localId: string; missed: string[]; invites: TeamInvite[] }
  | { ok: false; failure: TeamFailure | "unsupported"; detail: string };

export type TeamInviteWithdrawResult = { ok: true; invites: TeamInvite[] } | { ok: false; failure: TeamFailure; detail: string };

/**
 * 每台电脑这次加入的结果：joined = 能用了；waiting = 这次连不上或临时钥不在那边，
 * 等队友的 Orbita 把名册带过去之后自己能用（不用再要码）
 */
export interface TeamJoinComputer {
  computerId: string;
  outcome: "joined" | "waiting";
}

/** used：同一份码在团队的另一台上先被别人用了（两边同时来、事后才知道），这边的加入已经撤掉 */
export type TeamJoinResult =
  | { ok: true; teams: CloudTeams; teamId: string; computers: TeamJoinComputer[] }
  | { ok: false; failure: TeamFailure | "used"; detail: string };

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

export function isTeamSyncArgs(value: unknown): value is TeamSyncArgs {
  if (value === undefined) return true;
  if (!isObject(value)) return false;
  const teamId: unknown = Reflect.get(value, "teamId");
  return teamId === undefined || isAnyTeamId(teamId);
}

export function isTeamCreateArgs(value: unknown): value is TeamCreateArgs {
  return isObject(value) && isTeamName(Reflect.get(value, "name")) && isNewPersonName(Reflect.get(value, "myName"));
}

export function isTeamRenameArgs(value: unknown): value is TeamRenameArgs {
  return isObject(value) && isAnyTeamId(Reflect.get(value, "teamId")) && isTeamName(Reflect.get(value, "name"));
}

export function isTeamAccountCheckArgs(value: unknown): value is TeamAccountCheckArgs {
  return isObject(value) && isAnyTeamId(Reflect.get(value, "teamId")) && isCloudComputerDraft(Reflect.get(value, "draft"));
}

export function isTeamAddComputerArgs(value: unknown): value is TeamAddComputerArgs {
  if (!isObject(value)) return false;
  const run: unknown = Reflect.get(value, "run");
  return isAnyTeamId(Reflect.get(value, "teamId")) && isCloudComputerDraft(Reflect.get(value, "draft")) && (run === undefined || isProgressRunId(run));
}

export function isTeamComputerArgs(value: unknown): value is TeamComputerArgs {
  return isObject(value) && isAnyTeamId(Reflect.get(value, "teamId")) && isTeamComputerId(Reflect.get(value, "computerId"));
}

export function isTeamSetRoleArgs(value: unknown): value is TeamSetRoleArgs {
  return isObject(value) && isAnyTeamId(Reflect.get(value, "teamId")) && isPersonId(Reflect.get(value, "personId")) && isTeamRole(Reflect.get(value, "role"));
}

export function isTeamMemberArgs(value: unknown): value is TeamMemberArgs {
  return isObject(value) && isAnyTeamId(Reflect.get(value, "teamId")) && isPersonId(Reflect.get(value, "personId"));
}

export function isTeamInviteWithdrawArgs(value: unknown): value is TeamInviteWithdrawArgs {
  if (!isObject(value)) return false;
  const inviteId: unknown = Reflect.get(value, "inviteId");
  return isAnyTeamId(Reflect.get(value, "teamId")) && typeof inviteId === "string" && /^[0-9a-f]{32}$/.test(inviteId);
}

export function isTeamJoinArgs(value: unknown): value is TeamJoinArgs {
  if (!isObject(value)) return false;
  const run: unknown = Reflect.get(value, "run");
  return isCloudComputerDraft(Reflect.get(value, "draft")) && isNewPersonName(Reflect.get(value, "name")) && (run === undefined || isProgressRunId(run));
}

// ---- 页面用的纯函数（brief 39 只依赖这些） ----

export function memberOf(team: CloudTeam, personId: string | null): TeamMember | null {
  if (personId === null) return null;
  return team.members.find((member) => member.id === personId) ?? null;
}

export function myRole(team: CloudTeam): TeamRole | null {
  return memberOf(team, team.me)?.role ?? null;
}

export interface TeamPowers {
  /** 管理员与「可以邀请」的人；团队还没有电脑时不能邀请（码要装到电脑上） */
  mayInvite: boolean;
  /** 改角色、移除人、加 / 去掉电脑、改团队名 */
  mayManage: boolean;
}

export function teamPowers(team: CloudTeam): TeamPowers {
  const role = myRole(team);
  const real = team.provisional !== true;
  return {
    mayInvite: real && team.computers.length > 0 && (role === "manager" || role === "inviter"),
    mayManage: real && role === "manager",
  };
}

export function managerCount(team: CloudTeam): number {
  return team.members.filter((member) => member.role === "manager").length;
}

export interface TeamMemberRow {
  member: TeamMember;
  isMe: boolean;
  /** 我能把他改成的角色（不含他现在的）；不能改是空 */
  roles: TeamRole[];
  mayRemove: boolean;
}

/**
 * 管理员看别人：可以改角色、可以移除；唯一的管理员那一行两样都没有（不是灰着，是没有）。
 * 看自己的那一行：什么动作都没有（不能移除自己；自己降级会让唯一的管理员消失，交给别人来改）
 */
export function teamMemberRows(team: CloudTeam): TeamMemberRow[] {
  const manage = teamPowers(team).mayManage;
  const lastManager = managerCount(team) <= 1;
  return team.members.map((member) => {
    const isMe = member.id === team.me;
    const locked = !manage || isMe || (member.role === "manager" && lastManager);
    return {
      member,
      isMe,
      roles: locked ? [] : TEAM_ROLES.filter((role) => role !== member.role),
      mayRemove: !locked,
    };
  });
}

export interface RemovalProgress {
  finished: boolean;
  /** 还没删干净的电脑（团队里还在的） */
  pending: TeamComputer[];
}

/** 不在 removals 里 = 删完了（或从没移除过） */
export function removalProgress(team: CloudTeam, personId: string): RemovalProgress {
  const removal = team.removals.find((each) => each.personId === personId);
  if (removal === undefined) return { finished: true, pending: [] };
  const pending = team.computers.filter((computer) => removal.pending.includes(computer.id));
  return { finished: pending.length === 0, pending };
}

export interface PendingRemoval {
  personId: string;
  name: string;
  computers: TeamComputer[];
}

/** 团队块上那一句「X 上还没删干净」：只列没完成的 */
export function pendingRemovals(team: CloudTeam): PendingRemoval[] {
  const out: PendingRemoval[] = [];
  for (const removal of team.removals) {
    const progress = removalProgress(team, removal.personId);
    if (!progress.finished) out.push({ personId: removal.personId, name: removal.name, computers: progress.pending });
  }
  return out;
}

/** 每台电脑那一行要说的；unreachable 的那一句只在那一行说，不挡别的 */
export type TeamComputerStatus = "online" | "offline" | "unknown" | "not-set-up";

export function teamComputerStatus(computer: TeamComputer): TeamComputerStatus {
  return computer.contact.state;
}

/** 本机 host id → 它所在的团队与团队里的那台电脑 */
export function teamOfLocalComputer(teams: CloudTeams, localId: string): { team: CloudTeam; computer: TeamComputer } | null {
  for (const team of teams.teams) {
    const computer = team.computers.find((each) => each.localId === localId);
    if (computer !== undefined) return { team, computer };
  }
  return null;
}

export interface TeamWorkspaceItem {
  workspace: RemoteWorkspace;
  /** 工作区所在的那台（团队的名字）；本机认不出属于哪个团队时是 null */
  computer: TeamComputer | null;
}

export interface TeamWorkspaceGroup {
  /** null = 认不出团队的那些（照旧按电脑列，不该出现，出现了也不丢） */
  team: CloudTeam | null;
  workspaces: TeamWorkspaceItem[];
}

/**
 * 侧栏：互联 › 团队 › 工作区。工作区快照里的 host 是本机给那台起的名字（CloudComputer.name），先换成本机 id 再找团队。
 * 团队按 teams 的先后，没有工作区的团队也列（空着）；工作区保持快照里的先后。一个工作区只进一个团队
 */
export function workspacesByTeam(teams: CloudTeams, computers: readonly Pick<CloudComputer, "id" | "name">[], workspaces: readonly RemoteWorkspace[]): TeamWorkspaceGroup[] {
  const groups: TeamWorkspaceGroup[] = teams.teams.map((team) => ({ team, workspaces: [] }));
  const loose: TeamWorkspaceItem[] = [];
  for (const workspace of workspaces) {
    const local = computers.find((computer) => computer.name === workspace.host || computer.id === workspace.host);
    const found = local === undefined ? null : teamOfLocalComputer(teams, local.id);
    const group = found === null ? undefined : groups.find((each) => each.team === found.team);
    if (found === null || group === undefined) loose.push({ workspace, computer: null });
    else group.workspaces.push({ workspace, computer: found.computer });
  }
  return loose.length === 0 ? groups : [...groups, { team: null, workspaces: loose }];
}

/** 新建共享工作区时要不要问「放在哪台」：团队里能用的电脑多于一台才问 */
export function workspaceComputerChoices(team: CloudTeam): TeamComputer[] {
  return team.computers.filter((computer) => computer.localId !== null);
}

/** 迁移：升级前的一台互联电脑成了只有它一台的团队，团队名取它的名字 */
export function migratedTeamName(computerName: string): string {
  return [...computerName.trim()].slice(0, TEAM_NAME_MAX).join("");
}
